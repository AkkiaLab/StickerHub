#!/usr/bin/env python3
"""StickerHub 飞书（Lark）macOS 侧边栏注入工具。

把 ``sidebar.js`` 以独立标记块追加到飞书 ``lark-api.asar`` 内的
``lark-api-injected.js``，首次注入前按字节备份原版 asar，支持飞书更新后一键重注与还原。

asar 读写与 quarantine 处理参考 Juns-g/lark-inline-emoji（tools/asar_patch.py），
MIT License, Copyright (c) 2026 Juns. https://github.com/Juns-g/lark-inline-emoji

用法：
  python3 stickerhub_lark.py status
  python3 stickerhub_lark.py install [--server https://sticker.example.com] [--no-hot-update]
  python3 stickerhub_lark.py reinject      # 飞书更新后按上次的设置重新注入
  python3 stickerhub_lark.py restore       # 还原原版 lark-api.asar
  python3 stickerhub_lark.py watch install|status|uninstall
                                            # 可选：飞书升级导致补丁失效时弹系统通知提醒重注
通用选项：--app /Applications/Lark.app  --no-restart  --dry-run
install / reinject 加 --watch 时注入成功后顺带启用升级提醒。

只依赖 Python 3 标准库，不修改 Contents/Info.plist。升级提醒是只读的 LaunchAgent：
只读取飞书 App 判断补丁是否还在，不会自动重注或修改飞书。
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import plistlib
import re
import stat
import struct
import subprocess
import sys
import time
from dataclasses import dataclass
from urllib.parse import urlsplit

VERSION = "1.8.13"
HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_JS = os.path.join(HERE, "sidebar.js")
DEFAULT_HOME = os.path.expanduser("~/.stickerhub-lark")
DEFAULT_LAUNCH_AGENTS = os.path.expanduser("~/Library/LaunchAgents")

BLOCK_SIZE = 4 * 1024 * 1024
MARKER_START = b"/* STICKERHUB_LARK_START */"
MARKER_END = b"/* STICKERHUB_LARK_END */\n"
SEPARATOR = b"\n;\n"
CONFIG_PLACEHOLDER = "/*__STICKERHUB_LARK_CONFIG__*/null"
# 已知的其他插件标记：仅用于 status 展示；还原时是否整包回滚只看 asar 是否仍是本工具写入的结果
OTHER_MARKERS = {
    "lark-inline-emoji": b"/* LARK_INLINE_EMOJI_START */",
    "lark-emoji-kit": b"/* LARK_EMOJI_KIT_START */",
}
# P0 PoC 的注入标记：与正式版共存会重复挂载面板，要求先用 PoC 工具还原
POC_MARKER = b"/* STICKERHUB_POC_START */"
# 飞书预加载脚本缓冲区约 704 KiB，留出余量
MAX_INJECTED_JS_BYTES = 640 * 1024
INJECTED_PATH = ("lark-api-injected.js",)
QUARANTINE = "com.apple.quarantine"
LARK_BUNDLE_ID = "com.electron.lark"
APP_CANDIDATES = (
    "/Applications/Lark.app",
    "/Applications/Feishu.app",
    "/Applications/飞书.app",
    "~/Applications/Lark.app",
    "~/Applications/Feishu.app",
    "~/Applications/飞书.app",
)


class CliError(Exception):
    """面向用户的错误，main 中打印后以非零码退出。"""


# ---------------------------------------------------------------- asar


def parse_header(data: bytes) -> tuple[dict, int]:
    """返回 (header, 文件区起始偏移)。"""
    if len(data) < 16:
        raise CliError("lark-api.asar 格式无效（文件过短）")
    pickle_size = struct.unpack("<I", data[4:8])[0]
    json_size = struct.unpack("<I", data[12:16])[0]
    try:
        header = json.loads(data[16 : 16 + json_size].decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise CliError(f"lark-api.asar 头部无法解析：{exc}") from exc
    return header, 8 + pickle_size


def collect_entries(header: dict) -> list[tuple[tuple[str, ...], dict]]:
    out: list[tuple[tuple[str, ...], dict]] = []

    def walk(node: dict, path: tuple[str, ...]) -> None:
        if "files" in node:
            for name, child in node["files"].items():
                walk(child, path + (name,))
        else:
            out.append((path, node))

    walk(header, ())
    return out


def read_asar(data: bytes) -> tuple[dict, list, dict[tuple[str, ...], bytes]]:
    header, base = parse_header(data)
    entries = collect_entries(header)
    files: dict[tuple[str, ...], bytes] = {}
    for path, node in entries:
        if node.get("unpacked") or node.get("link"):
            continue
        offset = int(node["offset"])
        files[path] = data[base + offset : base + offset + int(node["size"])]
    return header, entries, files


def integrity_of(content: bytes) -> dict:
    return {
        "algorithm": "SHA256",
        "hash": hashlib.sha256(content).hexdigest(),
        "blockSize": BLOCK_SIZE,
        "blocks": [
            hashlib.sha256(content[i : i + BLOCK_SIZE]).hexdigest()
            for i in range(0, len(content), BLOCK_SIZE)
        ],
    }


def build_asar(header: dict, entries: list, files: dict[tuple[str, ...], bytes]) -> bytes:
    body = bytearray()
    for path, node in sorted(entries, key=lambda e: int(e[1].get("offset", 0))):
        if node.get("unpacked") or node.get("link"):
            continue
        content = files[path]
        node["offset"] = str(len(body))
        node["size"] = len(content)
        if "integrity" in node:
            node["integrity"] = integrity_of(content)
        body += content
    header_json = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    padding = (4 - len(header_json) % 4) % 4
    payload = struct.pack("<I", len(header_json)) + header_json + b"\x00" * padding
    pickle = struct.pack("<I", len(payload)) + payload
    return struct.pack("<I", 4) + struct.pack("<I", len(pickle)) + pickle + bytes(body)


def injected_js(asar_bytes: bytes) -> bytes | None:
    _, _, files = read_asar(asar_bytes)
    return files.get(INJECTED_PATH)


def asar_fingerprint(asar_bytes: bytes) -> str:
    """asar 的内容指纹：全部条目的路径、元数据（不含偏移/大小/校验块）与内容哈希。

    重建 asar 时头部序列化可能与原文件不同，字节级 sha256 无法比较「内容是否一致」，故用此指纹。
    """
    _, entries, files = read_asar(asar_bytes)
    items = []
    for path, node in entries:
        meta = {k: v for k, v in node.items() if k not in ("offset", "size", "integrity")}
        content = files.get(path)
        items.append([list(path), meta, sha256_bytes(content) if content is not None else None])
    items.sort(key=lambda item: item[0])
    raw = json.dumps(items, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def stripped_baseline(asar_bytes: bytes) -> bytes:
    """当前 asar 去掉本工具标记块后的基线（未注入时即原字节）。"""
    js = injected_js(asar_bytes)
    if js is None or (MARKER_START not in js and MARKER_END not in js):
        return asar_bytes
    return replace_injected_js(asar_bytes, strip_own(js))


def replace_injected_js(asar_bytes: bytes, new_js: bytes) -> bytes:
    header, entries, files = read_asar(asar_bytes)
    if INJECTED_PATH not in files:
        raise CliError("asar 中没有 lark-api-injected.js，飞书版本结构可能已变化，已中止")
    files = dict(files)
    files[INJECTED_PATH] = new_js
    return build_asar(header, entries, files)


# ---------------------------------------------------------------- injection block


def strip_own(content: bytes) -> bytes:
    """剥离本工具的全部标记块（含前置分隔符），其他内容保持不变。

    标记不成对（只有开始或结束标记、或结束标记先出现）时无法确定边界，抛出 CliError 中止。
    """
    while True:
        start = content.find(MARKER_START)
        if start == -1:
            if MARKER_END in content:
                raise CliError("lark-api-injected.js 中侧边栏标记不完整（缺少开始标记），已中止")
            return content
        end = content.find(MARKER_END, start)
        if end == -1 or MARKER_END in content[:start]:
            raise CliError("lark-api-injected.js 中侧边栏标记不完整，无法安全剥离，已中止")
        cut = start - len(SEPARATOR) if content[:start].endswith(SEPARATOR) else start
        content = content[:cut] + content[end + len(MARKER_END) :]


def embedded_version(content: bytes) -> str | None:
    match = re.search(rb"STICKERHUB_LARK_VERSION = '([^']+)'", content)
    return match.group(1).decode() if match and MARKER_START in content else None


def normalize_server(url: str | None) -> str:
    """校验并规范化后端地址：仅允许 http(s)，去掉末尾斜杠；不允许路径、查询与账号信息。"""
    if not url:
        return ""
    value = url.strip().rstrip("/")
    parts = urlsplit(value)
    if parts.scheme not in ("https", "http") or not parts.hostname:
        raise CliError(f"后端地址无效：{url!r}（示例：https://sticker.example.com）")
    if parts.username or parts.password or parts.query or parts.fragment or parts.path:
        raise CliError(f"后端地址只填协议与主机（可带端口），不要带路径或参数：{url!r}")
    return value


def build_block(js_source: str, server: str, hot_update: bool = True) -> bytes:
    if CONFIG_PLACEHOLDER not in js_source:
        raise CliError("sidebar.js 缺少配置占位符，脚本文件可能被改坏，已中止")
    config_obj: dict = {"defaultServer": server, "injector": VERSION}
    if not hot_update:
        # 本地安全开关：侧边栏只运行注入的内置版本，设置页不能再开启热更新
        config_obj["hotUpdate"] = False
    config = json.dumps(config_obj, ensure_ascii=False)
    # 防止 JSON 中的 </script> 等序列提前结束脚本上下文
    config = config.replace("</", "<\\/")
    js = js_source.replace(CONFIG_PLACEHOLDER, config, 1).encode("utf-8")
    wrapped = (
        b";(function () {\n  try {\n"
        + js
        + b'\n  } catch (e) { try { console.error("[StickerHub]", e); } catch (_) {} }\n})();\n'
    )
    return MARKER_START + b"\n" + wrapped + MARKER_END


def inject(current: bytes, block: bytes) -> bytes:
    combined = strip_own(current) + SEPARATOR + block
    if len(combined) > MAX_INJECTED_JS_BYTES:
        raise CliError(
            f"拒绝写入：合并后 lark-api-injected.js 为 {len(combined)} 字节，"
            f"超过安全上限 {MAX_INJECTED_JS_BYTES}"
        )
    return combined


# ---------------------------------------------------------------- app discovery


@dataclass
class LarkApp:
    app: str
    version: str
    build: str
    asar: str
    key: str


def detect_app(explicit: str | None) -> str:
    if explicit:
        return os.path.abspath(os.path.expanduser(explicit))
    for candidate in APP_CANDIDATES:
        path = os.path.expanduser(candidate)
        if os.path.isdir(os.path.join(path, "Contents/Frameworks/Lark Framework.framework")):
            return path
    raise CliError("没找到飞书 App，请用 --app 指定，例如 --app /Applications/Lark.app")


def _version_tuple(name: str) -> list[int]:
    return [int(x) for x in name.split(".")]


def find_webcontent(app: str) -> tuple[str, str]:
    versions_dir = os.path.join(app, "Contents/Frameworks/Lark Framework.framework/Versions")
    if not os.path.isdir(versions_dir):
        raise CliError(f"找不到 Lark Framework：{versions_dir}")
    versions = [d for d in os.listdir(versions_dir) if re.fullmatch(r"\d+(\.\d+)*", d)]
    for version in sorted(versions, key=_version_tuple, reverse=True):
        webcontent = os.path.join(versions_dir, version, "Resources/webcontent")
        if os.path.isfile(os.path.join(webcontent, "lark-api.asar")):
            return version, webcontent
    raise CliError(f"找不到 webcontent/lark-api.asar：{app}")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str) -> str:
    with open(path, "rb") as f:
        return sha256_bytes(f.read())


def locate(app_arg: str | None) -> LarkApp:
    app = detect_app(app_arg)
    version, webcontent = find_webcontent(app)
    build = exe_name = ""
    try:
        with open(os.path.join(app, "Contents/Info.plist"), "rb") as f:
            plist = plistlib.load(f)
        build = str(plist.get("CFBundleVersion") or "")
        exe_name = str(plist.get("CFBundleExecutable") or "")
    except (OSError, plistlib.InvalidFileException):
        pass
    exe = os.path.join(app, "Contents/MacOS", exe_name) if exe_name else ""
    exe_sha = sha256_file(exe)[:12] if exe and os.path.isfile(exe) else "nohash"
    key = f"{version}_{(build or '0').replace('/', '_')}_{exe_sha}"
    return LarkApp(app, version, build, os.path.join(webcontent, "lark-api.asar"), key)


# ---------------------------------------------------------------- macOS helpers


def is_macos() -> bool:
    return sys.platform == "darwin"


def has_quarantine(path: str) -> bool:
    if not is_macos() or not os.path.lexists(path):
        return False
    try:
        result = subprocess.run(
            ["xattr", "-ps", QUARANTINE, path], capture_output=True, timeout=5, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


def gatekeeper_paths(lark: LarkApp) -> list[str]:
    framework = os.path.join(lark.app, "Contents/Frameworks/Lark Framework.framework")
    paths = [
        lark.app,
        os.path.join(lark.app, "Contents/Info.plist"),
        framework,
        os.path.join(framework, "Versions", lark.version),
        os.path.join(framework, "Versions", lark.version, "Lark Framework"),
        lark.asar,
    ]
    macos_dir = os.path.join(lark.app, "Contents/MacOS")
    if os.path.isdir(macos_dir):
        paths += [os.path.join(macos_dir, n) for n in sorted(os.listdir(macos_dir))]
    return [p for p in paths if os.path.lexists(p)]


def ensure_unquarantined(lark: LarkApp) -> None:
    """改包前去掉 quarantine，否则 Gatekeeper 会提示「飞书已损坏」。"""
    if not [p for p in gatekeeper_paths(lark) if has_quarantine(p)]:
        return
    subprocess.run(
        ["xattr", "-drs", QUARANTINE, lark.app], capture_output=True, timeout=120, check=False
    )
    left = [p for p in gatekeeper_paths(lark) if has_quarantine(p)]
    if left:
        raise CliError(
            "拒绝修改：以下路径仍带 com.apple.quarantine，改包会触发「飞书已损坏」：\n  "
            + "\n  ".join(left[:5])
            + f'\n请先执行：xattr -dr com.apple.quarantine "{lark.app}"'
            "（终端需要「App 管理」权限，必要时加 sudo）"
        )


def atomic_write(target: str, data: bytes) -> None:
    mode = None
    try:
        mode = stat.S_IMODE(os.stat(target).st_mode)
    except OSError:
        pass
    tmp = target + ".stickerhub.tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(data)
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, target)
    except PermissionError as exc:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise CliError(
            f"没有写入权限（{exc}）。请在「系统设置 → 隐私与安全性 → App 管理」中"
            "为当前终端授权，然后在 Mac 本机终端（不要用 SSH）重新执行。"
        ) from exc
    if has_quarantine(target):
        subprocess.run(["xattr", "-d", QUARANTINE, target], capture_output=True, check=False)
    if sha256_file(target) != sha256_bytes(data):
        raise CliError(f"写入后校验失败：{target}")


def quit_lark() -> None:
    if not is_macos():
        return
    subprocess.run(
        ["osascript", "-e", f'tell application id "{LARK_BUNDLE_ID}" to quit'],
        capture_output=True,
        check=False,
    )
    for name in ("Feishu", "Lark", "飞书"):
        subprocess.run(["pkill", "-x", name], capture_output=True, check=False)
    time.sleep(2)


def open_lark(app: str) -> None:
    if is_macos():
        subprocess.run(["open", "-a", app], capture_output=True, check=False)


def codesign_ok(app: str) -> bool | None:
    if not is_macos():
        return None
    try:
        result = subprocess.run(
            ["codesign", "--verify", app], capture_output=True, timeout=30, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return result.returncode == 0


# ---------------------------------------------------------------- backups & state

RESTORE_SH = r"""#!/bin/sh
# StickerHub：不依赖 Python，按字节还原原版 lark-api.asar。
# 仅当当前 asar 与本工具上次写入的结果完全一致时才整包回滚，避免覆盖之后的其他改动。
set -e
APP=%(app)s
ASAR=%(asar)s
BAK=%(bak)s
SHA=%(sha)s
INSTALLED=%(installed)s
RESTORED=%(restored)s
if [ -z "$INSTALLED" ]; then
  echo "安装侧边栏前 lark-api.asar 已与备份不同（有其他插件或改动），不能整包覆盖，已中止。"
  echo "请改用 python3 stickerhub_lark.py restore，只移除侧边栏。"
  exit 1
fi
got=$(shasum -a 256 "$BAK" | cut -d' ' -f1)
[ "$got" = "$SHA" ] || { echo "备份校验失败（$got != $SHA），已中止"; exit 1; }
cur=$(shasum -a 256 "$ASAR" | cut -d' ' -f1)
if [ "$cur" = "$SHA" ]; then echo "当前已是原版 lark-api.asar，无需还原"; exit 0; fi
if [ "$cur" != "$INSTALLED" ]; then
  echo "当前 lark-api.asar 在安装侧边栏后又被改动（其他插件或飞书更新），已中止。"
  echo "请改用 python3 stickerhub_lark.py restore，只移除侧边栏。"
  exit 1
fi
osascript -e 'tell application id "com.electron.lark" to quit' >/dev/null 2>&1 || true
pkill -x Feishu >/dev/null 2>&1 || true; pkill -x Lark >/dev/null 2>&1 || true
sleep 2
cp "$BAK" "$ASAR.stickerhub.tmp" && mv -f "$ASAR.stickerhub.tmp" "$ASAR"
now=$(shasum -a 256 "$ASAR" | cut -d' ' -f1)
[ "$now" = "$SHA" ] || { echo "还原后校验不一致，请重装飞书"; exit 1; }
echo "已还原原版 lark-api.asar：$ASAR"
# 记录主动还原，升级提醒与 status 据此不再提示重注；下次 install / reinject 时清除
: > "$RESTORED" 2>/dev/null || true
open -a "$APP"
"""


def shell_quote(value: str) -> str:
    return "'" + value.replace("'", "'\\''") + "'"


class Home:
    """本地状态目录：备份与上次安装设置（不保存 Sync Token）。"""

    def __init__(self, root: str) -> None:
        self.root = root

    def backup_dir(self, key: str) -> str:
        return os.path.join(self.root, "backup", key)

    def backup_file(self, key: str) -> str:
        return os.path.join(self.backup_dir(key), "lark-api.asar")

    @property
    def restored_marker(self) -> str:
        """restore.sh 成功还原后写入的标记文件（restore.sh 不依赖 Python，无法改 state.json）。"""
        return os.path.join(self.root, "restored-by-script")

    def is_installed(self, state: dict) -> bool:
        """有安装记录且没有被 restore / restore.sh 主动还原。"""
        return bool(state.get("installed")) and not os.path.exists(self.restored_marker)

    def clear_restored(self) -> None:
        try:
            os.remove(self.restored_marker)
        except FileNotFoundError:
            pass

    @property
    def state_file(self) -> str:
        return os.path.join(self.root, "state.json")

    def load_state(self) -> dict:
        try:
            with open(self.state_file, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def save_state(self, state: dict) -> None:
        os.makedirs(self.root, mode=0o700, exist_ok=True)
        tmp = self.state_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp, self.state_file)

    def write_backup(self, lark: LarkApp, data: bytes) -> str:
        directory = self.backup_dir(lark.key)
        os.makedirs(directory, mode=0o700, exist_ok=True)
        bak = self.backup_file(lark.key)
        with open(bak, "wb") as f:
            f.write(data)
        sha = sha256_bytes(data)
        if sha256_file(bak) != sha:
            raise CliError(f"备份写入校验失败：{bak}")
        meta = {
            "app": lark.app,
            "version": lark.version,
            "build": lark.build,
            "asar": lark.asar,
            "sha256": sha,
            "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
        }
        self._write_meta(lark.key, meta)
        return sha

    def _write_meta(self, key: str, meta: dict) -> None:
        with open(os.path.join(self.backup_dir(key), "meta.json"), "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)

    def record_install(self, lark: LarkApp, installed: bytes, baseline_matches: bool) -> None:
        """记录本次写入后的 asar 指纹，并据此生成 restore.sh（没有备份时跳过）。

        只有注入前的基线（去掉本工具标记块后）与备份内容一致时才记录 installedSha256；
        否则清空该字段，restore 与 restore.sh 都不会整包覆盖，避免删掉安装后的外部改动。
        """
        meta = self.backup_meta(lark.key)
        if not meta.get("sha256") or not os.path.isfile(self.backup_file(lark.key)):
            return
        meta["installedSha256"] = sha256_bytes(installed) if baseline_matches else ""
        meta["baselineMatchesBackup"] = baseline_matches
        self._write_meta(lark.key, meta)
        script = os.path.join(self.backup_dir(lark.key), "restore.sh")
        with open(script, "w", encoding="utf-8") as f:
            f.write(
                RESTORE_SH
                % {
                    "app": shell_quote(lark.app),
                    "asar": shell_quote(lark.asar),
                    "bak": shell_quote(self.backup_file(lark.key)),
                    "sha": shell_quote(meta["sha256"]),
                    "installed": shell_quote(meta["installedSha256"]),
                    "restored": shell_quote(self.restored_marker),
                }
            )
        os.chmod(script, 0o755)

    def backup_meta(self, key: str) -> dict:
        try:
            with open(os.path.join(self.backup_dir(key), "meta.json"), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}


# ---------------------------------------------------------------- commands


@dataclass
class Options:
    app: str | None = None
    server: str | None = None
    js: str | None = None
    home: str = DEFAULT_HOME
    no_restart: bool = False
    dry_run: bool = False
    action: str | None = None
    watch: bool = False
    launch_agents_dir: str = DEFAULT_LAUNCH_AGENTS
    # None 表示沿用上次安装的选择（默认开启）
    hot_update: bool | None = None


def _read(path: str) -> bytes:
    with open(path, "rb") as f:
        return f.read()


def full_restore_backup(home: Home, lark: LarkApp, data: bytes) -> tuple[bytes | None, str]:
    """整包还原判定（status 与 restore 共用）：可整包还原时返回 (备份字节, "")，否则 (None, 原因)。

    必须同时满足：当前包含侧边栏标记；备份文件存在且 sha256 与记录一致；
    最近一次注入前的基线与备份一致（baselineMatchesBackup 为 true 且 installedSha256 非空）；
    当前包与那次写入结果逐字节一致；当前包去掉侧边栏后与备份内容指纹一致。
    """
    js = injected_js(data) or b""
    if MARKER_START not in js:
        return None, "当前 lark-api.asar 不含侧边栏标记"
    bak = home.backup_file(lark.key)
    if not os.path.isfile(bak):
        return None, "找不到对应版本的原版备份"
    backup = _read(bak)
    meta = home.backup_meta(lark.key)
    if not meta.get("sha256") or meta["sha256"] != sha256_bytes(backup):
        return None, "备份 sha256 与记录不一致"
    if meta.get("baselineMatchesBackup") is not True or not meta.get("installedSha256"):
        return None, "无法确认安装前的基线与备份一致"
    if meta["installedSha256"] != sha256_bytes(data):
        return None, "当前 lark-api.asar 在安装侧边栏后又被改动"
    try:
        if asar_fingerprint(stripped_baseline(data)) != asar_fingerprint(backup):
            return None, "当前包去掉侧边栏后与备份内容不一致"
    except (CliError, ValueError, KeyError, struct.error):
        return None, "备份或当前包无法解析"
    return backup, ""


def target_app(opts: Options, state: dict) -> str | None:
    """确定要操作的飞书 App：显式 --app 优先，其次沿用上次安装的目标，都没有时自动探测。

    已记录的目标不存在时直接报错，不回退到自动探测，避免改写另一份飞书。
    """
    if opts.app:
        return opts.app
    recorded = state.get("app")
    if not recorded:
        return None
    if not os.path.isdir(recorded):
        raise CliError(
            f"上次安装的飞书 App 已不存在：{recorded}。"
            "请用 --app 指定要操作的飞书 App 路径，例如 --app /Applications/Lark.app"
        )
    return recorded


def _version_key(value: object) -> tuple[int, ...] | None:
    if not isinstance(value, str) or not re.fullmatch(r"\d+\.\d+\.\d+", value):
        return None
    return tuple(int(x) for x in value.split("."))


def newer_tool_recorded(state: dict) -> str | None:
    """上次安装所用的注入工具版本比当前新时返回该版本，否则 None。"""
    recorded = _version_key(state.get("toolVersion"))
    current = _version_key(VERSION)
    if recorded is None or current is None or recorded <= current:
        return None
    return str(state["toolVersion"])


def cmd_status(opts: Options) -> dict:
    home = Home(opts.home)
    state = home.load_state()
    lark = locate(target_app(opts, state))
    data = _read(lark.asar)
    js = injected_js(data) or b""
    patched = MARKER_START in js
    result = {
        "app": lark.app,
        "version": lark.version,
        "build": lark.build,
        "asar": lark.asar,
        "asarSha256": sha256_bytes(data),
        "patched": patched,
        "sidebarVersion": embedded_version(js),
        "server": state.get("server") or None,
        "hotUpdate": state.get("hotUpdate") is not False,
        "toolVersion": VERSION,
        "lastToolVersion": state.get("toolVersion") or None,
        "lastToolPath": state.get("toolPath") or None,
        "otherPlugins": [n for n, m in OTHER_MARKERS.items() if m in js],
        "pocPatched": POC_MARKER in js,
        "backup": (
            home.backup_file(lark.key) if os.path.isfile(home.backup_file(lark.key)) else None
        ),
        "needsReinject": home.is_installed(state) and not patched,
        "fullRestoreAvailable": full_restore_backup(home, lark, data)[0] is not None,
        "codesignValid": codesign_ok(lark.app),
        "quarantine": [p for p in gatekeeper_paths(lark) if has_quarantine(p)],
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result


def _do_inject(opts: Options, server: str) -> str:
    home = Home(opts.home)
    lark = locate(target_app(opts, home.load_state()))
    js_path = opts.js or DEFAULT_JS
    if not os.path.isfile(js_path):
        raise CliError(f"找不到侧边栏脚本：{js_path}")
    with open(js_path, encoding="utf-8") as f:
        js_source = f.read()
    data = _read(lark.asar)
    current = injected_js(data)
    if current is None:
        raise CliError("asar 中没有 lark-api-injected.js，飞书版本结构可能已变化，已中止")
    if POC_MARKER in current:
        raise CliError(
            "检测到 P0 PoC 注入仍在（STICKERHUB_POC）。请先用 PoC 工具执行 "
            "`python3 shpoc.py restore` 还原，再安装正式版侧边栏。"
        )
    hot_update = opts.hot_update
    if hot_update is None:
        hot_update = home.load_state().get("hotUpdate") is not False
    combined = inject(current, build_block(js_source, server, hot_update))
    out = replace_injected_js(data, combined)
    if MARKER_START not in (injected_js(out) or b""):
        raise CliError("自检失败：重建后的 asar 不含侧边栏标记，已中止")
    if opts.dry_run:
        print(f"dry-run：将写入 {lark.asar}（注入脚本 {len(combined)} 字节），未改动任何文件")
        return "dry-run"

    baseline_fp = asar_fingerprint(stripped_baseline(data))
    has_backup = os.path.isfile(home.backup_file(lark.key))
    if MARKER_START in current:
        print("检测到已注入的侧边栏，更新为当前版本脚本（保留原有备份）。")
        if not has_backup:
            print("警告：找不到对应版本的原版备份；restore 时将改用「剥离标记」方式还原。")
    elif not has_backup or sha256_file(home.backup_file(lark.key)) != sha256_bytes(data):
        sha = home.write_backup(lark, data)
        print(f"已备份原版 lark-api.asar → {home.backup_dir(lark.key)}（sha256 {sha[:16]}）")

    ensure_unquarantined(lark)
    if not opts.no_restart:
        quit_lark()
    baseline_matches = False
    if os.path.isfile(home.backup_file(lark.key)):
        baseline_matches = asar_fingerprint(_read(home.backup_file(lark.key))) == baseline_fp
        if not baseline_matches:
            print(
                "注意：注入前的 lark-api.asar 与原版备份不一致（安装后有其他插件或改动），"
                "之后 restore 只会剥离侧边栏标记块，不会整包覆盖。"
            )
    atomic_write(lark.asar, out)
    home.record_install(lark, out, baseline_matches)
    state = home.load_state()
    state.update(
        {
            "installed": True,
            "server": server,
            "app": lark.app,
            "lastVersion": lark.version,
            "lastKey": lark.key,
            "toolVersion": VERSION,
            "toolPath": os.path.abspath(__file__),
            "hotUpdate": hot_update,
            "updatedAt": datetime.datetime.now().isoformat(timespec="seconds"),
        }
    )
    home.save_state(state)
    home.clear_restored()
    print(f"已注入侧边栏 → {lark.asar}（lark-api-injected.js {len(combined)} 字节）")
    print(
        f"还原：python3 {shell_quote(os.path.abspath(__file__))} restore"
        f"，或无需 Python：sh {shell_quote(os.path.join(home.backup_dir(lark.key), 'restore.sh'))}"
    )
    if not opts.no_restart:
        open_lark(lark.app)
        if is_macos():
            print(
                "已重启飞书。打开任一聊天，点输入框工具栏的表情按钮，在表情面板底部的 StickerHub 栏使用贴纸。"
            )
    return "injected"


def cmd_install(opts: Options) -> str:
    state = Home(opts.home).load_state()
    server = normalize_server(opts.server) if opts.server else state.get("server", "")
    newer = newer_tool_recorded(state)
    if newer:
        print(
            f"注意：上次安装使用的是更新的 v{newer}（{state.get('toolPath')}），"
            f"本次将以 v{VERSION} 覆盖安装。"
        )
    return _do_inject(opts, server)


def cmd_reinject(opts: Options) -> str:
    home = Home(opts.home)
    state = home.load_state()
    if not state.get("installed"):
        raise CliError("还没有安装记录，请先执行 install")
    newer = newer_tool_recorded(state)
    if newer:
        raise CliError(
            f"上次安装使用的是更新的 v{newer}，当前脚本是 v{VERSION}，重注会降级侧边栏。"
            f"请改用上次安装所用的脚本：python3 {shell_quote(str(state.get('toolPath')))} reinject"
        )
    server = normalize_server(opts.server) if opts.server else state.get("server", "")
    lark = locate(target_app(opts, state))
    if state.get("lastKey") and state["lastKey"] != lark.key:
        print(f"检测到飞书已更新：{state.get('lastVersion')} → {lark.version}，重新注入。")
    return _do_inject(opts, server)


def cmd_restore(opts: Options) -> str:
    home = Home(opts.home)
    lark = locate(target_app(opts, home.load_state()))
    data = _read(lark.asar)
    js = injected_js(data) or b""
    if MARKER_START not in js:
        print("当前 lark-api.asar 不含侧边栏标记，无需还原（飞书可能已更新或已还原）。")
        return "noop"
    out = None
    how = ""
    backup, reason = full_restore_backup(home, lark, data)
    if backup is not None:
        out = backup
        how = f"按字节还原备份 {home.backup_file(lark.key)}"
    else:
        print(f"{reason}，只剥离侧边栏标记块。")
    if out is None:
        out = replace_injected_js(data, strip_own(js))
        how = "剥离侧边栏标记块并重建 asar"
    if opts.dry_run:
        print(f"dry-run：将{how}，未改动任何文件")
        return "dry-run"
    ensure_unquarantined(lark)
    if not opts.no_restart:
        quit_lark()
    atomic_write(lark.asar, out)
    state = home.load_state()
    if state:
        state["installed"] = False
        home.save_state(state)
    print(f"已还原：{how}")
    if not opts.no_restart:
        open_lark(lark.app)
    return "restored"


# ---------------------------------------------------------------- upgrade reminder (LaunchAgent)

WATCH_LABEL = "io.github.akkialab.stickerhub-lark-watch"
WATCH_ACTIONS = ("install", "status", "uninstall", "check")
# 兜底的定时检查间隔（秒）；Info.plist 变化时 launchd 也会立即触发一次
WATCH_INTERVAL = 6 * 3600
WATCH_THROTTLE = 60
NOTIFY_TITLE = "StickerHub 飞书贴纸"


def watch_plist_path(launch_agents_dir: str) -> str:
    return os.path.join(launch_agents_dir, WATCH_LABEL + ".plist")


def watch_python() -> str:
    """LaunchAgent 使用的解释器：优先系统自带 /usr/bin/python3，路径不随 Python 升级变化。"""
    return "/usr/bin/python3" if os.path.isfile("/usr/bin/python3") else sys.executable


def build_watch_plist(tool: str, home: str, app: str, python: str) -> bytes:
    """生成升级提醒 LaunchAgent 的 plist。

    只运行 ``watch check``（只读检查）；监听 Info.plist 变化并定时兜底，不常驻、不写飞书 App。
    """
    args = [python, tool, "watch", "check", "--app", app]
    if home != DEFAULT_HOME:
        args += ["--home", home]
    doc = {
        "Label": WATCH_LABEL,
        "ProgramArguments": args,
        "WatchPaths": [os.path.join(app, "Contents/Info.plist")],
        "StartInterval": WATCH_INTERVAL,
        "RunAtLoad": True,
        "ThrottleInterval": WATCH_THROTTLE,
        "ProcessType": "Background",
        "LowPriorityIO": True,
        "Nice": 10,
    }
    return plistlib.dumps(doc, sort_keys=False)


def watch_state_file(home: str) -> str:
    return os.path.join(home, "watch.json")


def load_watch_state(home: str) -> dict:
    try:
        with open(watch_state_file(home), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_watch_state(home: str, state: dict) -> None:
    os.makedirs(home, mode=0o700, exist_ok=True)
    tmp = watch_state_file(home) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, watch_state_file(home))


def launchctl(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["launchctl", *args], capture_output=True, text=True, timeout=30, check=False
    )


def notify(title: str, message: str) -> bool:
    """发送 macOS 系统通知；文本经 argv 传入 AppleScript，不拼接进脚本源码。"""
    if not is_macos():
        return False
    try:
        result = subprocess.run(
            [
                "osascript",
                "-e",
                "on run argv",
                "-e",
                "display notification (item 2 of argv) with title (item 1 of argv)",
                "-e",
                "end run",
                title,
                message,
            ],
            capture_output=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


def _gui_domain() -> str:
    return f"gui/{os.getuid()}"


def watch_check(opts: Options) -> str:
    """只读检查一次：已安装侧边栏但当前 asar 不含标记时提醒重注，同一飞书版本只提醒一次。

    只读取 Info.plist、可执行文件与 lark-api.asar，唯一的写入是 ~/.stickerhub-lark/watch.json；
    --dry-run 时只输出判断结果，不发通知、不写入任何文件。
    """
    home = Home(opts.home)
    state = home.load_state()
    watch = load_watch_state(opts.home)
    now = datetime.datetime.now().isoformat(timespec="seconds")
    result = "ok"
    try:
        if not home.is_installed(state):
            result = "not-installed"
        else:
            lark = locate(target_app(opts, state))
            js = injected_js(_read(lark.asar)) or b""
            if MARKER_START in js:
                watch["notifiedKey"] = ""
                result = "patched"
            elif watch.get("notifiedKey") == lark.key:
                result = "already-notified"
            elif opts.dry_run:
                result = "would-notify"
            else:
                tool = state.get("toolPath") or os.path.abspath(__file__)
                sent = notify(
                    NOTIFY_TITLE,
                    f"飞书已更新到 {lark.version}，贴纸补丁已失效。"
                    f"请在终端执行 python3 {tool} reinject 重新注入。",
                )
                if sent:
                    watch["notifiedKey"] = lark.key
                result = "notified" if sent else "notify-failed"
    except (CliError, OSError, ValueError, KeyError, struct.error):
        # 飞书正在更新（文件写到一半）或 App 被移走时静默跳过，下次触发再检查
        result = "unreadable"
    if opts.dry_run:
        print(f"dry-run：检查结果 {result}，未发送通知、未写入任何文件")
        return result
    watch.update({"lastCheckAt": now, "lastResult": result})
    save_watch_state(opts.home, watch)
    return result


def watch_install(opts: Options) -> str:
    if not is_macos():
        raise CliError("升级提醒基于 macOS LaunchAgent，只支持 macOS")
    state = Home(opts.home).load_state()
    lark = locate(target_app(opts, state))
    tool = os.path.abspath(__file__)
    plist = build_watch_plist(tool, opts.home, lark.app, watch_python())
    path = watch_plist_path(opts.launch_agents_dir)
    if opts.dry_run:
        print(f"dry-run：将写入 {path} 并加载 LaunchAgent，未改动任何文件")
        return "dry-run"
    os.makedirs(opts.launch_agents_dir, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(plist)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    launchctl(["bootout", f"{_gui_domain()}/{WATCH_LABEL}"])
    result = launchctl(["bootstrap", _gui_domain(), path])
    if result.returncode != 0:
        raise CliError(
            f"已写入 {path}，但 launchctl 加载失败：{(result.stderr or '').strip()}。"
            f"可稍后执行 launchctl bootstrap {_gui_domain()} {shell_quote(path)}"
        )
    print(f"已启用飞书升级提醒（LaunchAgent {WATCH_LABEL}）：{path}")
    print(
        "飞书更新导致贴纸补丁失效时会弹出系统通知提醒重注；只读检查，不会自动修改飞书。"
        f"关闭：python3 {shell_quote(tool)} watch uninstall"
    )
    return "installed"


def watch_uninstall(opts: Options) -> str:
    path = watch_plist_path(opts.launch_agents_dir)
    exists = os.path.isfile(path)
    if opts.dry_run:
        print(f"dry-run：将卸载 LaunchAgent {WATCH_LABEL}" + (f" 并删除 {path}" if exists else ""))
        return "dry-run"
    if is_macos():
        target = f"{_gui_domain()}/{WATCH_LABEL}"
        result = launchctl(["bootout", target])
        # bootout 对未加载的服务同样返回非零，只有确认仍在加载时才算失败
        if result.returncode != 0 and launchctl(["print", target]).returncode == 0:
            raise CliError(
                f"launchctl 卸载失败（退出码 {result.returncode}）："
                f"{(result.stderr or '').strip()}。LaunchAgent 仍在运行，已保留 {path}；"
                "请稍后重试 watch uninstall，或执行 "
                f"launchctl bootout {target} 后再重试"
            )
    if exists:
        os.remove(path)
        print(f"已关闭飞书升级提醒并删除 {path}")
        return "uninstalled"
    print("未启用飞书升级提醒，无需卸载")
    return "noop"


def watch_status(opts: Options) -> dict:
    path = watch_plist_path(opts.launch_agents_dir)
    plist: dict = {}
    if os.path.isfile(path):
        try:
            with open(path, "rb") as f:
                plist = plistlib.load(f)
        except (OSError, plistlib.InvalidFileException, ValueError):
            plist = {}
    args = plist.get("ProgramArguments") or []
    tool = args[1] if len(args) > 1 else None
    loaded = None
    if is_macos():
        loaded = launchctl(["print", f"{_gui_domain()}/{WATCH_LABEL}"]).returncode == 0
    watch = load_watch_state(opts.home)
    result = {
        "enabled": os.path.isfile(path),
        "plist": path if os.path.isfile(path) else None,
        "loaded": loaded,
        "toolPath": tool,
        "toolExists": bool(tool) and os.path.isfile(tool),
        "lastCheckAt": watch.get("lastCheckAt"),
        "lastResult": watch.get("lastResult"),
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result


def cmd_watch(opts: Options) -> object:
    handlers = {
        "install": watch_install,
        "status": watch_status,
        "uninstall": watch_uninstall,
        "check": watch_check,
    }
    if opts.action not in handlers:
        raise CliError("用法：watch install|status|uninstall|check")
    return handlers[opts.action](opts)


def _install_with_watch(inject_cmd):
    def run(opts: Options) -> str:
        result = inject_cmd(opts)
        if opts.watch and result == "injected":
            watch_install(opts)
        return result

    return run


COMMANDS = {
    "status": cmd_status,
    "install": _install_with_watch(cmd_install),
    "reinject": _install_with_watch(cmd_reinject),
    "restore": cmd_restore,
    "watch": cmd_watch,
}


def parse_args(argv: list[str] | None = None) -> tuple[str, Options]:
    parser = argparse.ArgumentParser(description="StickerHub 飞书 macOS 侧边栏注入工具")
    parser.add_argument("command", choices=sorted(COMMANDS))
    parser.add_argument(
        "action",
        nargs="?",
        choices=WATCH_ACTIONS,
        help="watch 的子命令：install 启用升级提醒、status 查看、uninstall 关闭、check 检查一次",
    )
    parser.add_argument(
        "--app",
        help="飞书 App 路径；默认沿用上次安装的 App，首次安装时自动探测 /Applications/Lark.app 等",
    )
    parser.add_argument(
        "--server", help="侧边栏默认后端地址（仅协议+主机），也可在侧边栏设置中修改"
    )
    parser.add_argument("--js", help="侧边栏脚本路径，默认同目录 sidebar.js")
    parser.add_argument("--home", default=DEFAULT_HOME, help=argparse.SUPPRESS)
    parser.add_argument(
        "--launch-agents-dir", default=DEFAULT_LAUNCH_AGENTS, help=argparse.SUPPRESS
    )
    parser.add_argument(
        "--watch",
        action="store_true",
        help="install / reinject 成功后启用飞书升级提醒（只读 LaunchAgent，可用 watch uninstall 关闭）",
    )
    parser.add_argument("--no-restart", action="store_true", help="不自动退出/重启飞书")
    parser.add_argument("--dry-run", action="store_true", help="只检查，不写入任何文件")
    hot = parser.add_mutually_exclusive_group()
    hot.add_argument(
        "--no-hot-update",
        dest="hot_update",
        action="store_false",
        default=None,
        help="关闭渲染层热更新（安全模式）：只运行本次注入的侧边栏版本，之后的重注沿用该选择",
    )
    hot.add_argument(
        "--hot-update",
        dest="hot_update",
        action="store_true",
        help="重新开启渲染层热更新（默认开启）",
    )
    parser.add_argument("--version", action="version", version=VERSION)
    ns = parser.parse_args(argv)
    if ns.command == "watch" and not ns.action:
        parser.error("watch 需要子命令：install、status、uninstall 或 check")
    if ns.command != "watch" and ns.action:
        parser.error(f"{ns.command} 不接受子命令 {ns.action}")
    return ns.command, Options(
        app=ns.app,
        server=ns.server,
        js=ns.js,
        home=ns.home,
        no_restart=ns.no_restart,
        dry_run=ns.dry_run,
        action=ns.action,
        watch=ns.watch,
        launch_agents_dir=ns.launch_agents_dir,
        hot_update=ns.hot_update,
    )


def main(argv: list[str] | None = None) -> int:
    command, opts = parse_args(argv)
    try:
        COMMANDS[command](opts)
    except CliError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
