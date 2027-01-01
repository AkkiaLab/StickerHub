#!/usr/bin/env python3
"""把飞书 macOS 侧边栏注入工具打包成可分发的补丁包。

产物（写入 --out 目录）：
  stickerhub-lark-sidebar-<版本>.tar.gz   注入工具、侧边栏脚本与许可证
  stickerhub-lark-sidebar-<版本>.tar.gz.sha256   shasum -a 256 -c 可直接校验
  install.sh                              下载、校验并安装补丁包的引导脚本
  sidebar.js                              侧边栏脚本原文，供已安装的侧边栏热更新拉取
  manifest.json                           版本、文件名、大小与 SHA-256（含 sidebar.js 与热更新协议版本）

打包是确定性的（固定 mtime、属主与权限，gzip 不写时间戳），同一份源码多次构建得到相同字节。
Docker 镜像构建时执行本脚本，发版 workflow 从镜像中取出同一份产物上传到 GitHub Release。

用法：python3 lark_sidebar/build_bundle.py --out dist/lark-sidebar
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import sys
import tarfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
BUNDLE_NAME = "stickerhub-lark-sidebar"
MANIFEST_NAME = "manifest.json"
INSTALLER_NAME = "install.sh"
SIDEBAR_NAME = "sidebar.js"
MANIFEST_SCHEMA = 1
# 包内文件：(源路径, 包内文件名, 权限)
BUNDLE_FILES = (
    (os.path.join(HERE, "stickerhub_lark.py"), "stickerhub_lark.py", 0o755),
    (os.path.join(HERE, "sidebar.js"), "sidebar.js", 0o644),
    (os.path.join(HERE, INSTALLER_NAME), INSTALLER_NAME, 0o755),
    (os.path.join(REPO_ROOT, "LICENSE"), "LICENSE", 0o644),
    # 第三方代码与数据的来源和许可（sidebar.js 内置的拼音表等）
    (os.path.join(REPO_ROOT, "NOTICE"), "NOTICE", 0o644),
)
# 2020-01-01T00:00:00Z，避免 tar 中出现构建时间
FIXED_MTIME = 1577836800
VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
_PY_VERSION_RE = re.compile(r'^VERSION = "([^"]+)"$', re.M)
_JS_VERSION_RE = re.compile(r"^var STICKERHUB_LARK_VERSION = '([^']+)';$", re.M)
_JS_HOT_PROTOCOL_RE = re.compile(r"^var STICKERHUB_LARK_HOT_PROTOCOL = (\d+);$", re.M)


class BuildError(Exception):
    """打包前置检查失败。"""


def _read_text(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return f.read()


def bundle_version() -> str:
    """注入工具与侧边栏脚本的版本号必须一致，作为补丁包版本。"""
    py = _PY_VERSION_RE.search(_read_text(os.path.join(HERE, "stickerhub_lark.py")))
    js = _JS_VERSION_RE.search(_read_text(os.path.join(HERE, "sidebar.js")))
    if not py or not js:
        raise BuildError(
            "找不到 stickerhub_lark.py 的 VERSION 或 sidebar.js 的 STICKERHUB_LARK_VERSION"
        )
    if py.group(1) != js.group(1):
        raise BuildError(f"版本不一致：stickerhub_lark.py={py.group(1)} sidebar.js={js.group(1)}")
    if not VERSION_RE.fullmatch(py.group(1)):
        raise BuildError(f"版本号必须是 X.Y.Z：{py.group(1)}")
    return py.group(1)


def hot_protocol() -> int:
    """sidebar.js 声明的热更新协议版本（内置 Loader 只执行协议一致的远程脚本）。"""
    match = _JS_HOT_PROTOCOL_RE.search(_read_text(os.path.join(HERE, SIDEBAR_NAME)))
    if not match:
        raise BuildError("找不到 sidebar.js 的 STICKERHUB_LARK_HOT_PROTOCOL")
    return int(match.group(1))


def build_tarball(version: str) -> bytes:
    prefix = f"{BUNDLE_NAME}-{version}"
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tar:
        directory = tarfile.TarInfo(prefix)
        directory.type = tarfile.DIRTYPE
        directory.mode = 0o755
        directory.mtime = FIXED_MTIME
        tar.addfile(directory)
        for src, name, mode in BUNDLE_FILES:
            with open(src, "rb") as f:
                data = f.read()
            info = tarfile.TarInfo(f"{prefix}/{name}")
            info.size = len(data)
            info.mode = mode
            info.mtime = FIXED_MTIME
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            tar.addfile(info, io.BytesIO(data))
    out = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=0, compresslevel=9) as gz:
        gz.write(raw.getvalue())
    return out.getvalue()


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build(out_dir: str) -> dict:
    version = bundle_version()
    tarball = build_tarball(version)
    with open(os.path.join(HERE, INSTALLER_NAME), "rb") as f:
        installer = f.read()
    with open(os.path.join(HERE, SIDEBAR_NAME), "rb") as f:
        sidebar = f.read()
    file_name = f"{BUNDLE_NAME}-{version}.tar.gz"
    manifest = {
        "schema": MANIFEST_SCHEMA,
        "name": BUNDLE_NAME,
        "version": version,
        "file": file_name,
        "size": len(tarball),
        "sha256": sha256_hex(tarball),
        "installer_sha256": sha256_hex(installer),
        "sidebar_size": len(sidebar),
        "sidebar_sha256": sha256_hex(sidebar),
        "hot_protocol": hot_protocol(),
    }
    os.makedirs(out_dir, exist_ok=True)
    _write(os.path.join(out_dir, file_name), tarball)
    _write(
        os.path.join(out_dir, file_name + ".sha256"),
        f"{manifest['sha256']}  {file_name}\n".encode(),
    )
    _write(os.path.join(out_dir, INSTALLER_NAME), installer)
    _write(os.path.join(out_dir, SIDEBAR_NAME), sidebar)
    _write(
        os.path.join(out_dir, MANIFEST_NAME),
        (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )
    return manifest


def _write(path: str, data: bytes) -> None:
    with open(path, "wb") as f:
        f.write(data)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="打包 StickerHub 飞书 macOS 侧边栏补丁")
    parser.add_argument("--out", required=True, help="产物输出目录")
    args = parser.parse_args(argv)
    try:
        manifest = build(args.out)
    except BuildError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    print(f"已生成 {manifest['file']}（{manifest['size']} 字节，sha256 {manifest['sha256']}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
