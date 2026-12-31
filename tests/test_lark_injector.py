"""lark_sidebar/stickerhub_lark.py 注入 CLI 的单测：在临时目录中构造假的 Lark.app 与 asar。"""

import hashlib
import importlib.util
import json
import plistlib
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
_SPEC = importlib.util.spec_from_file_location(
    "stickerhub_lark", ROOT / "lark_sidebar" / "stickerhub_lark.py"
)
lark = importlib.util.module_from_spec(_SPEC)
sys.modules["stickerhub_lark"] = lark
_SPEC.loader.exec_module(lark)

ORIGINAL_JS = b"window.__lark_preload = 1;\n"


def make_asar(files: dict[str, bytes], with_integrity: bool = True) -> bytes:
    header: dict = {"files": {}}
    body = bytearray()
    for name, content in files.items():
        node: dict = {"size": len(content), "offset": str(len(body))}
        if with_integrity:
            node["integrity"] = lark.integrity_of(content)
        parts = name.split("/")
        cursor = header
        for part in parts[:-1]:
            cursor = cursor["files"].setdefault(part, {"files": {}})
        cursor["files"][parts[-1]] = node
        body += content
    raw = json.dumps(header).encode()
    pad = (4 - len(raw) % 4) % 4
    payload = struct.pack("<I", len(raw)) + raw + b"\x00" * pad
    pickle = struct.pack("<I", len(payload)) + payload
    return struct.pack("<I", 4) + struct.pack("<I", len(pickle)) + pickle + bytes(body)


def make_app(base: Path, version: str = "147.0.7727.149", js: bytes = ORIGINAL_JS) -> Path:
    app = base / "Lark.app"
    contents = app / "Contents"
    webcontent = (
        contents / "Frameworks/Lark Framework.framework/Versions" / version / "Resources/webcontent"
    )
    webcontent.mkdir(parents=True, exist_ok=True)
    (contents / "MacOS").mkdir(exist_ok=True)
    (contents / "MacOS" / "Lark").write_bytes(b"binary-" + version.encode())
    with open(contents / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleVersion": version, "CFBundleExecutable": "Lark"}, f)
    asar = make_asar(
        {"lark-api-injected.js": js, "other/data.json": b'{"a": 1}', "readme.txt": b"hello"}
    )
    (webcontent / "lark-api.asar").write_bytes(asar)
    return app


def asar_path(app: Path) -> Path:
    return next(app.glob("Contents/Frameworks/*/Versions/*/Resources/webcontent/lark-api.asar"))


def opts(app: Path, home: Path, **kwargs) -> "lark.Options":
    return lark.Options(app=str(app), home=str(home), no_restart=True, **kwargs)


@pytest.fixture(name="env")
def _env(tmp_path: Path):
    app = make_app(tmp_path)
    return app, tmp_path / "home"


def test_asar_roundtrip_preserves_other_files_and_integrity() -> None:
    data = make_asar({"lark-api-injected.js": b"a", "x/y.bin": b"\x00\x01"})
    out = lark.replace_injected_js(data, b"abc")
    _, entries, files = lark.read_asar(out)
    assert files[("lark-api-injected.js",)] == b"abc"
    assert files[("x", "y.bin")] == b"\x00\x01"
    node = dict(entries)[("lark-api-injected.js",)]
    assert node["integrity"]["hash"] == hashlib.sha256(b"abc").hexdigest()


def test_parse_header_rejects_garbage() -> None:
    with pytest.raises(lark.CliError):
        lark.parse_header(b"short")


def test_install_backs_up_and_injects(env, capsys) -> None:
    app, home = env
    original = asar_path(app).read_bytes()
    assert lark.cmd_install(opts(app, home, server="https://sticker.example.com/")) == "injected"

    js = lark.injected_js(asar_path(app).read_bytes())
    assert js.startswith(ORIGINAL_JS)
    assert js.count(lark.MARKER_START) == 1
    assert b'"defaultServer": "https://sticker.example.com"' in js
    assert lark.CONFIG_PLACEHOLDER.encode() not in js
    lark_app = lark.locate(str(app))
    assert Path(lark.Home(str(home)).backup_file(lark_app.key)).read_bytes() == original
    state = json.loads((home / "state.json").read_text())
    assert state["installed"] is True and state["server"] == "https://sticker.example.com"
    assert "token" not in json.dumps(state).lower()
    assert "已备份原版" in capsys.readouterr().out


def test_install_twice_updates_block_and_keeps_backup(env) -> None:
    app, home = env
    original = asar_path(app).read_bytes()
    lark.cmd_install(opts(app, home))
    lark.cmd_install(opts(app, home, server="https://b.example.com"))
    js = lark.injected_js(asar_path(app).read_bytes())
    assert js.count(lark.MARKER_START) == 1
    assert b"https://b.example.com" in js
    key = lark.locate(str(app)).key
    assert Path(lark.Home(str(home)).backup_file(key)).read_bytes() == original


def test_install_keeps_server_from_previous_state(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home, server="https://a.example.com"))
    lark.cmd_install(opts(app, home))
    assert b"https://a.example.com" in lark.injected_js(asar_path(app).read_bytes())


def test_hot_update_switch_is_persisted_and_written_to_config(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home, server="https://a.example.com"))
    js = lark.injected_js(asar_path(app).read_bytes())
    assert b'"hotUpdate"' not in js
    assert json.loads((home / "state.json").read_text())["hotUpdate"] is True

    lark.cmd_install(opts(app, home, hot_update=False))
    assert b'"hotUpdate": false' in lark.injected_js(asar_path(app).read_bytes())
    assert lark.cmd_status(opts(app, home))["hotUpdate"] is False

    # 重注沿用上次的选择，显式 --hot-update 才重新开启
    lark.cmd_reinject(opts(app, home))
    assert b'"hotUpdate": false' in lark.injected_js(asar_path(app).read_bytes())
    lark.cmd_install(opts(app, home, hot_update=True))
    assert b'"hotUpdate"' not in lark.injected_js(asar_path(app).read_bytes())


def test_parse_args_hot_update_flags() -> None:
    assert lark.parse_args(["install"])[1].hot_update is None
    assert lark.parse_args(["install", "--no-hot-update"])[1].hot_update is False
    assert lark.parse_args(["reinject", "--hot-update"])[1].hot_update is True
    with pytest.raises(SystemExit):
        lark.parse_args(["install", "--hot-update", "--no-hot-update"])


def test_restore_is_byte_exact(env) -> None:
    app, home = env
    original = asar_path(app).read_bytes()
    lark.cmd_install(opts(app, home))
    assert lark.cmd_restore(opts(app, home)) == "restored"
    assert asar_path(app).read_bytes() == original
    assert json.loads((home / "state.json").read_text())["installed"] is False
    assert lark.cmd_restore(opts(app, home)) == "noop"


@pytest.mark.parametrize(
    "plugin",
    [
        b"\n;\n/* LARK_INLINE_EMOJI_START */\nvar other=1;\n/* LARK_INLINE_EMOJI_END */\n",
        # 不在已知标记表中的第三方改动同样必须保留
        b"\n;\nwindow.__unknown_plugin = 1;\n",
    ],
)
def test_restore_keeps_changes_made_after_install(env, plugin: bytes) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    path = asar_path(app)
    js = lark.injected_js(path.read_bytes())
    path.write_bytes(lark.replace_injected_js(path.read_bytes(), js + plugin))
    lark.cmd_restore(opts(app, home))
    restored = lark.injected_js(path.read_bytes())
    assert lark.MARKER_START not in restored
    assert restored == ORIGINAL_JS + plugin


def test_restore_keeps_other_asar_files_changed_after_install(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    path = asar_path(app)
    header, entries, files = lark.read_asar(path.read_bytes())
    files = dict(files)
    files[("readme.txt",)] = b"changed by someone else"
    path.write_bytes(lark.build_asar(header, entries, files))
    lark.cmd_restore(opts(app, home))
    _, _, after = lark.read_asar(path.read_bytes())
    assert after[("readme.txt",)] == b"changed by someone else"
    assert after[("lark-api-injected.js",)] == ORIGINAL_JS


def test_restore_aborts_on_incomplete_marker(tmp_path: Path) -> None:
    app = make_app(tmp_path, js=ORIGINAL_JS + b"/* STICKERHUB_LARK_START */\nvar half = 1;\n")
    before = asar_path(app).read_bytes()
    with pytest.raises(lark.CliError, match="标记不完整"):
        lark.cmd_restore(opts(app, tmp_path / "home"))
    assert asar_path(app).read_bytes() == before


def test_install_aborts_on_orphan_end_marker(tmp_path: Path) -> None:
    app = make_app(tmp_path, js=ORIGINAL_JS + b"/* STICKERHUB_LARK_END */\n")
    before = asar_path(app).read_bytes()
    with pytest.raises(lark.CliError, match="标记不完整"):
        lark.cmd_install(opts(app, tmp_path / "home"))
    assert asar_path(app).read_bytes() == before


def _restore_sh_env(tmp_path: Path) -> dict:
    stubs = tmp_path / "stubs"
    stubs.mkdir()
    for name in ("osascript", "pkill", "open", "sleep"):
        stub = stubs / name
        stub.write_text("#!/bin/sh\nexit 0\n")
        stub.chmod(0o755)
    return {"PATH": f"{stubs}:/usr/bin:/bin"}


@pytest.mark.skipif(shutil.which("shasum") is None, reason="需要 shasum")
def test_restore_sh_restores_only_unmodified_install(env, tmp_path: Path) -> None:
    app, home = env
    original = asar_path(app).read_bytes()
    lark.cmd_install(opts(app, home))
    key = lark.locate(str(app)).key
    script = Path(lark.Home(str(home)).backup_dir(key)) / "restore.sh"
    meta = json.loads((script.parent / "meta.json").read_text())
    assert meta["installedSha256"] == hashlib.sha256(asar_path(app).read_bytes()).hexdigest()

    env_vars = _restore_sh_env(tmp_path)
    path = asar_path(app)
    js = lark.injected_js(path.read_bytes())
    path.write_bytes(lark.replace_injected_js(path.read_bytes(), js + b"\n;\nvar later=1;\n"))
    modified = path.read_bytes()
    result = subprocess.run(
        ["sh", str(script)], capture_output=True, text=True, env=env_vars, check=False
    )
    assert result.returncode == 1
    assert "又被改动" in result.stdout
    assert path.read_bytes() == modified

    lark.cmd_restore(opts(app, home))  # 剥离标记，保留 later
    baseline = path.read_bytes()
    assert b"var later=1;" in lark.injected_js(baseline)
    lark.cmd_install(opts(app, home))  # 重新安装：以当前包为新的原版备份并更新安装指纹
    result = subprocess.run(
        ["sh", str(script)], capture_output=True, text=True, env=env_vars, check=False
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert path.read_bytes() == baseline
    assert baseline != original


def test_restore_without_backup_strips_block(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    shutil.rmtree(home / "backup")
    lark.cmd_restore(opts(app, home))
    assert lark.injected_js(asar_path(app).read_bytes()) == ORIGINAL_JS


def test_reinject_after_lark_update(tmp_path: Path, capsys) -> None:
    home = tmp_path / "home"
    app = make_app(tmp_path, version="147.0.1.1")
    lark.cmd_install(opts(app, home, server="https://sticker.example.com"))
    # 模拟飞书更新：新版本目录、全新且未注入的 asar
    shutil.rmtree(app)
    app = make_app(tmp_path, version="148.0.0.1")
    status = lark.cmd_status(opts(app, home))
    assert status["patched"] is False and status["needsReinject"] is True

    new_original = asar_path(app).read_bytes()
    assert lark.cmd_reinject(lark.Options(home=str(home), no_restart=True)) == "injected"
    js = lark.injected_js(asar_path(app).read_bytes())
    assert lark.MARKER_START in js and b"https://sticker.example.com" in js
    assert "飞书已更新" in capsys.readouterr().out
    key = lark.locate(str(app)).key
    assert Path(lark.Home(str(home)).backup_file(key)).read_bytes() == new_original
    lark.cmd_restore(opts(app, home))
    assert asar_path(app).read_bytes() == new_original


def test_reinject_requires_previous_install(env) -> None:
    app, home = env
    with pytest.raises(lark.CliError, match="install"):
        lark.cmd_reinject(opts(app, home))


def test_status_reports_versions(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home, server="https://sticker.example.com"))
    status = lark.cmd_status(opts(app, home))
    assert status["patched"] is True
    assert status["sidebarVersion"] == lark.VERSION
    assert status["server"] == "https://sticker.example.com"
    assert status["backup"] and status["needsReinject"] is False


def test_dry_run_writes_nothing(env) -> None:
    app, home = env
    original = asar_path(app).read_bytes()
    assert lark.cmd_install(opts(app, home, dry_run=True)) == "dry-run"
    assert asar_path(app).read_bytes() == original
    assert not home.exists()


def test_refuses_when_poc_still_injected(tmp_path: Path) -> None:
    app = make_app(
        tmp_path, js=ORIGINAL_JS + b"/* STICKERHUB_POC_START */x/* STICKERHUB_POC_END */\n"
    )
    with pytest.raises(lark.CliError, match="shpoc.py restore"):
        lark.cmd_install(opts(app, tmp_path / "home"))


def test_refuses_oversized_injection(env, tmp_path: Path) -> None:
    app, home = env
    big = tmp_path / "big.js"
    big.write_text(lark.CONFIG_PLACEHOLDER + ";//" + "x" * lark.MAX_INJECTED_JS_BYTES)
    original = asar_path(app).read_bytes()
    with pytest.raises(lark.CliError, match="安全上限"):
        lark.cmd_install(opts(app, home, js=str(big)))
    assert asar_path(app).read_bytes() == original


def test_refuses_script_without_placeholder(env, tmp_path: Path) -> None:
    app, home = env
    js = tmp_path / "bad.js"
    js.write_text("var a = 1;")
    with pytest.raises(lark.CliError, match="占位符"):
        lark.cmd_install(opts(app, home, js=str(js)))


@pytest.mark.parametrize(
    "value",
    [
        "ftp://x.example.com",
        "https://x.example.com/api",
        "https://u:p@x.example.com",
        "x.example.com",
    ],
)
def test_normalize_server_rejects_invalid(value: str) -> None:
    with pytest.raises(lark.CliError):
        lark.normalize_server(value)


def test_normalize_server_accepts_host_and_port() -> None:
    assert lark.normalize_server(" http://127.0.0.1:8080/ ") == "http://127.0.0.1:8080"
    assert lark.normalize_server("") == ""


def test_build_block_escapes_script_terminators() -> None:
    block = lark.build_block(lark.CONFIG_PLACEHOLDER, "https://a.example.com")
    assert block.startswith(lark.MARKER_START) and block.endswith(lark.MARKER_END)
    assert b"</" not in block


def test_find_webcontent_picks_newest_version(tmp_path: Path) -> None:
    app = make_app(tmp_path, version="9.0.0")
    make_app(tmp_path, version="10.0.0")
    version, _ = lark.find_webcontent(str(app))
    assert version == "10.0.0"


def test_missing_app_reports_error(tmp_path: Path, capsys) -> None:
    code = lark.main(["status", "--app", str(tmp_path / "Nope.app"), "--home", str(tmp_path)])
    assert code == 1
    assert "找不到 Lark Framework" in capsys.readouterr().err


@pytest.mark.skipif(shutil.which("node") is None, reason="需要 node")
def test_injected_block_is_valid_js_and_boots_safely(env, tmp_path: Path) -> None:
    app, home = env
    lark.cmd_install(opts(app, home, server="https://sticker.example.com"))
    js = lark.injected_js(asar_path(app).read_bytes())
    script = tmp_path / "injected.js"
    script.write_bytes(js)
    runner = tmp_path / "run.cjs"
    runner.write_text(
        "const vm = require('node:vm');\n"
        "const fs = require('node:fs');\n"
        "const ctx = { window: {}, console };\n"
        "vm.runInNewContext(fs.readFileSync(process.argv[2], 'utf8'), ctx);\n"
        "if (ctx.window.__lark_preload !== 1) throw new Error('original preload lost');\n"
        "console.log('ok');\n"
    )
    result = subprocess.run(
        ["node", str(runner), str(script)], capture_output=True, text=True, check=False
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "ok"


# ---- 外部改动后同版本重注，再还原：两个入口都不得删除外部改动 ----


def _append_unknown_plugin(path: Path) -> None:
    data = path.read_bytes()
    js = lark.injected_js(data)
    path.write_bytes(lark.replace_injected_js(data, js + b"\n;\nwindow.__unknown_plugin = 1;\n"))


def _modify_other_file(path: Path) -> None:
    header, entries, files = lark.read_asar(path.read_bytes())
    files = dict(files)
    files[("readme.txt",)] = b"changed by someone else"
    path.write_bytes(lark.build_asar(header, entries, files))


def _assert_external_changes_kept(path: Path, change: str) -> None:
    _, _, files = lark.read_asar(path.read_bytes())
    js = files[("lark-api-injected.js",)]
    assert lark.MARKER_START not in js
    if change == "plugin":
        assert js == ORIGINAL_JS + b"\n;\nwindow.__unknown_plugin = 1;\n"
        assert files[("readme.txt",)] == b"hello"
    else:
        assert js == ORIGINAL_JS
        assert files[("readme.txt",)] == b"changed by someone else"
    assert files[("other", "data.json")] == b'{"a": 1}'


@pytest.mark.parametrize("change", ["plugin", "other-file"])
def test_python_restore_after_external_change_and_reinject(env, change: str, capsys) -> None:
    app, home = env
    path = asar_path(app)
    lark.cmd_install(opts(app, home))
    (_append_unknown_plugin if change == "plugin" else _modify_other_file)(path)
    assert lark.cmd_reinject(opts(app, home)) == "injected"
    assert "与原版备份不一致" in capsys.readouterr().out
    key = lark.locate(str(app)).key
    meta = lark.Home(str(home)).backup_meta(key)
    assert meta["installedSha256"] == "" and meta["baselineMatchesBackup"] is False
    assert lark.cmd_status(opts(app, home))["fullRestoreAvailable"] is False

    assert lark.cmd_restore(opts(app, home)) == "restored"
    assert "只剥离侧边栏标记块" in capsys.readouterr().out
    _assert_external_changes_kept(path, change)


@pytest.mark.skipif(shutil.which("shasum") is None, reason="需要 shasum")
@pytest.mark.parametrize("change", ["plugin", "other-file"])
def test_restore_sh_after_external_change_and_reinject(env, tmp_path: Path, change: str) -> None:
    app, home = env
    path = asar_path(app)
    lark.cmd_install(opts(app, home))
    (_append_unknown_plugin if change == "plugin" else _modify_other_file)(path)
    lark.cmd_reinject(opts(app, home))
    reinjected = path.read_bytes()
    script = Path(lark.Home(str(home)).backup_dir(lark.locate(str(app)).key)) / "restore.sh"
    result = subprocess.run(
        ["sh", str(script)],
        capture_output=True,
        text=True,
        env=_restore_sh_env(tmp_path),
        check=False,
    )
    assert result.returncode == 1
    assert "不能整包覆盖" in result.stdout
    assert path.read_bytes() == reinjected

    lark.cmd_restore(opts(app, home))
    _assert_external_changes_kept(path, change)


def test_same_version_reinject_without_changes_keeps_full_restore(env) -> None:
    app, home = env
    original = asar_path(app).read_bytes()
    lark.cmd_install(opts(app, home))
    lark.cmd_reinject(opts(app, home, server="https://b.example.com"))
    assert lark.cmd_status(opts(app, home))["fullRestoreAvailable"] is True
    lark.cmd_restore(opts(app, home))
    assert asar_path(app).read_bytes() == original


def test_restore_falls_back_for_legacy_meta_without_baseline_flag(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    key = lark.locate(str(app)).key
    meta_path = Path(lark.Home(str(home)).backup_dir(key)) / "meta.json"
    meta = json.loads(meta_path.read_text())
    meta.pop("baselineMatchesBackup")
    meta_path.write_text(json.dumps(meta))
    _append_unknown_plugin(asar_path(app))
    lark.cmd_restore(opts(app, home))
    _assert_external_changes_kept(asar_path(app), "plugin")


def test_asar_fingerprint_ignores_layout_but_not_content() -> None:
    a = make_asar({"lark-api-injected.js": b"x", "b.txt": b"1"})
    rebuilt = lark.replace_injected_js(a, b"x")
    assert lark.asar_fingerprint(a) == lark.asar_fingerprint(rebuilt)
    assert lark.asar_fingerprint(a) != lark.asar_fingerprint(lark.replace_injected_js(a, b"y"))


# ---- status 与 restore 共用整包还原判定，口径一致 ----


def _backup_paths(app: Path, home: Path) -> tuple[Path, Path]:
    directory = Path(lark.Home(str(home)).backup_dir(lark.locate(str(app)).key))
    return directory / "lark-api.asar", directory / "meta.json"


def _break_missing_backup(app: Path, home: Path) -> None:
    _backup_paths(app, home)[0].unlink()  # 保留 meta


def _break_corrupt_backup(app: Path, home: Path) -> None:
    bak, _ = _backup_paths(app, home)
    bak.write_bytes(bak.read_bytes() + b"tampered")


def _break_legacy_meta(app: Path, home: Path) -> None:
    _, meta_path = _backup_paths(app, home)
    meta = json.loads(meta_path.read_text())
    meta.pop("baselineMatchesBackup")
    meta_path.write_text(json.dumps(meta))


def _break_installed_fingerprint(app: Path, home: Path) -> None:
    del home
    _append_unknown_plugin(asar_path(app))


def _break_baseline_fingerprint(app: Path, home: Path) -> None:
    # 安装指纹仍匹配当前包，但基线与备份内容不同（例如备份被替换为另一份合法 asar）
    bak, meta_path = _backup_paths(app, home)
    other = make_asar({"lark-api-injected.js": b"other", "readme.txt": b"x"})
    bak.write_bytes(other)
    meta = json.loads(meta_path.read_text())
    meta["sha256"] = hashlib.sha256(other).hexdigest()
    meta_path.write_text(json.dumps(meta))


@pytest.mark.parametrize(
    "breaker",
    [
        _break_missing_backup,
        _break_corrupt_backup,
        _break_legacy_meta,
        _break_installed_fingerprint,
        _break_baseline_fingerprint,
    ],
)
def test_status_and_restore_agree_when_full_restore_unavailable(env, breaker, capsys) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    assert lark.cmd_status(opts(app, home))["fullRestoreAvailable"] is True
    breaker(app, home)
    before = asar_path(app).read_bytes()
    status = lark.cmd_status(opts(app, home))
    assert status["fullRestoreAvailable"] is False
    capsys.readouterr()

    lark.cmd_restore(opts(app, home))
    assert "只剥离侧边栏标记块" in capsys.readouterr().out
    after = lark.injected_js(asar_path(app).read_bytes())
    assert after == lark.strip_own(lark.injected_js(before))
    assert lark.MARKER_START not in after


def test_status_full_restore_false_when_not_patched(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    lark.cmd_restore(opts(app, home))
    assert lark.cmd_status(opts(app, home))["fullRestoreAvailable"] is False


# ---- 多份飞书 App：未指定 --app 时沿用上次安装的目标 ----


@pytest.fixture(name="two_apps")
def _two_apps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    default = make_app(tmp_path / "default")
    custom = make_app(tmp_path / "custom")
    # 让自动探测只会找到 default，模拟 /Applications 下的另一份飞书
    monkeypatch.setattr(lark, "APP_CANDIDATES", (str(default),))
    return default, custom, tmp_path / "home"


def _asar_of(app: Path) -> Path:
    versions = app / "Contents/Frameworks/Lark Framework.framework/Versions"
    return next(versions.glob("*/Resources/webcontent/lark-api.asar"))


def _no_app(home: Path, **kwargs) -> "lark.Options":
    return lark.Options(app=None, home=str(home), no_restart=True, **kwargs)


def test_update_without_app_keeps_recorded_target(two_apps) -> None:
    default, custom, home = two_apps
    default_before = _asar_of(default).read_bytes()
    lark.cmd_install(opts(custom, home, server="https://sticker.example.com"))

    # 一行安装脚本更新时不带 --app
    assert lark.cmd_install(_no_app(home)) == "injected"
    assert _asar_of(default).read_bytes() == default_before
    assert lark.MARKER_START in lark.injected_js(_asar_of(custom).read_bytes())
    state = lark.Home(str(home)).load_state()
    assert state["app"] == str(custom)
    assert state["server"] == "https://sticker.example.com"

    status = lark.cmd_status(_no_app(home))
    assert status["app"] == str(custom) and status["patched"] is True

    assert lark.cmd_restore(_no_app(home)) == "restored"
    assert lark.MARKER_START not in lark.injected_js(_asar_of(custom).read_bytes())
    assert _asar_of(default).read_bytes() == default_before
    # 还原后状态仍指向原目标
    assert lark.cmd_status(_no_app(home))["app"] == str(custom)


def test_explicit_app_overrides_recorded_target(two_apps) -> None:
    default, custom, home = two_apps
    lark.cmd_install(opts(custom, home))
    lark.cmd_install(opts(default, home))
    assert lark.Home(str(home)).load_state()["app"] == str(default)
    assert lark.MARKER_START in lark.injected_js(_asar_of(default).read_bytes())


def test_missing_recorded_target_is_reported(two_apps) -> None:
    default, custom, home = two_apps
    default_before = _asar_of(default).read_bytes()
    lark.cmd_install(opts(custom, home))
    shutil.rmtree(custom)
    for command in (lark.cmd_install, lark.cmd_reinject, lark.cmd_status, lark.cmd_restore):
        with pytest.raises(lark.CliError, match="已不存在.*--app"):
            command(_no_app(home))
    assert _asar_of(default).read_bytes() == default_before


def test_install_records_tool_version_and_path(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    state = lark.Home(str(home)).load_state()
    assert state["toolVersion"] == lark.VERSION
    assert state["toolPath"] == str(Path(lark.__file__).resolve())
    status = lark.cmd_status(opts(app, home))
    assert status["lastToolVersion"] == lark.VERSION


def test_reinject_refuses_to_downgrade_with_older_tool(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    store = lark.Home(str(home))
    state = store.load_state()
    state.update(
        {"toolVersion": "99.0.0", "toolPath": "/Users/x/.stickerhub-lark/app/stickerhub_lark.py"}
    )
    store.save_state(state)
    with pytest.raises(lark.CliError, match="99.0.0.*stickerhub_lark.py"):
        lark.cmd_reinject(opts(app, home))
    # install 允许显式降级覆盖，只提示
    assert lark.cmd_install(opts(app, home)) == "injected"


# ---------------------------------------------------------------- upgrade reminder (watch)


@pytest.fixture(name="watch_env")
def _watch_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    app = make_app(tmp_path)
    home = tmp_path / "home"
    agents = tmp_path / "LaunchAgents"
    calls: dict[str, list] = {"launchctl": [], "notify": []}

    def fake_launchctl(args):
        calls["launchctl"].append(args)
        return subprocess.CompletedProcess(args, 0, "", "")

    def fake_notify(title, message):
        calls["notify"].append((title, message))
        return True

    monkeypatch.setattr(lark, "is_macos", lambda: True)
    monkeypatch.setattr(lark, "launchctl", fake_launchctl)
    monkeypatch.setattr(lark, "notify", fake_notify)
    monkeypatch.setattr(lark, "quit_lark", lambda: None)
    monkeypatch.setattr(lark, "open_lark", lambda _app: None)
    monkeypatch.setattr(lark, "has_quarantine", lambda _path: False)
    monkeypatch.setattr(lark, "codesign_ok", lambda _app: None)
    return app, home, agents, calls


def watch_opts(app: Path, home: Path, agents: Path, action: str, **kwargs) -> "lark.Options":
    return lark.Options(
        app=str(app),
        home=str(home),
        no_restart=True,
        action=action,
        launch_agents_dir=str(agents),
        **kwargs,
    )


def simulate_lark_update(app: Path, version: str = "148.0.0.1") -> None:
    """飞书自更新：换掉 Info.plist / 可执行文件并带来一份未注入的新 asar。"""
    shutil.rmtree(app)
    make_app(app.parent, version=version)


def test_watch_plist_is_readonly_check_with_triggers(tmp_path: Path) -> None:
    raw = lark.build_watch_plist(
        "/x/stickerhub_lark.py", lark.DEFAULT_HOME, "/Applications/Lark.app", "/usr/bin/python3"
    )
    doc = plistlib.loads(raw)
    assert doc["Label"] == lark.WATCH_LABEL
    assert doc["ProgramArguments"] == [
        "/usr/bin/python3",
        "/x/stickerhub_lark.py",
        "watch",
        "check",
        "--app",
        "/Applications/Lark.app",
    ]
    assert doc["WatchPaths"] == ["/Applications/Lark.app/Contents/Info.plist"]
    assert doc["StartInterval"] == lark.WATCH_INTERVAL and doc["RunAtLoad"] is True
    assert "KeepAlive" not in doc
    custom = plistlib.loads(
        lark.build_watch_plist("/x/t.py", str(tmp_path / "h"), "/A.app", "/usr/bin/python3")
    )
    assert custom["ProgramArguments"][-2:] == ["--home", str(tmp_path / "h")]


def test_watch_install_status_uninstall(watch_env, capsys) -> None:
    app, home, agents, calls = watch_env
    asar_before = asar_path(app).read_bytes()
    assert lark.watch_install(watch_opts(app, home, agents, "install")) == "installed"
    plist_file = agents / f"{lark.WATCH_LABEL}.plist"
    doc = plistlib.loads(plist_file.read_bytes())
    assert doc["ProgramArguments"][2:4] == ["watch", "check"]
    assert doc["ProgramArguments"][1] == str(ROOT / "lark_sidebar" / "stickerhub_lark.py")
    assert [c[0] for c in calls["launchctl"]] == ["bootout", "bootstrap"]
    assert calls["launchctl"][1][2] == str(plist_file)
    # 启用提醒不改动飞书 App
    assert asar_path(app).read_bytes() == asar_before

    capsys.readouterr()
    status = lark.watch_status(watch_opts(app, home, agents, "status"))
    assert status["enabled"] is True and status["loaded"] is True and status["toolExists"]

    assert lark.watch_uninstall(watch_opts(app, home, agents, "uninstall")) == "uninstalled"
    assert not plist_file.exists()
    assert calls["launchctl"][-1][0] == "bootout"
    assert lark.watch_uninstall(watch_opts(app, home, agents, "uninstall")) == "noop"


def test_watch_install_dry_run_and_non_macos(watch_env, monkeypatch: pytest.MonkeyPatch) -> None:
    app, home, agents, calls = watch_env
    assert lark.watch_install(watch_opts(app, home, agents, "install", dry_run=True)) == "dry-run"
    assert not agents.exists() and not calls["launchctl"]
    monkeypatch.setattr(lark, "is_macos", lambda: False)
    with pytest.raises(lark.CliError, match="只支持 macOS"):
        lark.watch_install(watch_opts(app, home, agents, "install"))


def test_watch_install_reports_launchctl_failure(
    watch_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, home, agents, _ = watch_env
    monkeypatch.setattr(
        lark,
        "launchctl",
        lambda args: subprocess.CompletedProcess(args, 5, "", "Bootstrap failed: 5"),
    )
    with pytest.raises(lark.CliError, match="launchctl 加载失败"):
        lark.watch_install(watch_opts(app, home, agents, "install"))


def test_watch_check_notifies_once_per_lark_version(watch_env) -> None:
    app, home, agents, calls = watch_env
    check = watch_opts(app, home, agents, "check")
    assert lark.watch_check(check) == "not-installed"

    lark.cmd_install(opts(app, home))
    assert lark.watch_check(check) == "patched"
    assert not calls["notify"]

    simulate_lark_update(app)
    before = asar_path(app).read_bytes()
    assert lark.watch_check(check) == "notified"
    assert len(calls["notify"]) == 1
    title, message = calls["notify"][0]
    assert title == lark.NOTIFY_TITLE and "148.0.0.1" in message and "reinject" in message
    # 只读：检查与提醒都不改动飞书 App
    assert asar_path(app).read_bytes() == before
    assert lark.watch_check(check) == "already-notified"
    assert len(calls["notify"]) == 1

    # 重注后清除去重记录，下次飞书更新再提醒
    lark.cmd_reinject(opts(app, home))
    assert lark.watch_check(check) == "patched"
    simulate_lark_update(app, version="149.0.0.1")
    assert lark.watch_check(check) == "notified"
    assert len(calls["notify"]) == 2
    state = json.loads((home / "watch.json").read_text())
    assert state["lastResult"] == "notified" and state["lastCheckAt"]


def test_watch_check_retries_when_notification_fails(
    watch_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, home, agents, _ = watch_env
    lark.cmd_install(opts(app, home))
    simulate_lark_update(app)
    monkeypatch.setattr(lark, "notify", lambda _t, _m: False)
    check = watch_opts(app, home, agents, "check")
    assert lark.watch_check(check) == "notify-failed"
    monkeypatch.setattr(lark, "notify", lambda _t, _m: True)
    assert lark.watch_check(check) == "notified"


def test_watch_check_skips_after_restore_and_unreadable_asar(watch_env) -> None:
    app, home, agents, calls = watch_env
    check = watch_opts(app, home, agents, "check")
    lark.cmd_install(opts(app, home))
    asar_path(app).write_bytes(b"half-written")
    assert lark.watch_check(check) == "unreadable"
    shutil.rmtree(app)
    assert lark.watch_check(check) == "unreadable"
    make_app(app.parent)
    lark.cmd_install(opts(app, home))
    lark.cmd_restore(opts(app, home))
    assert lark.watch_check(check) == "not-installed"
    assert not calls["notify"]


def test_install_with_watch_flag_enables_reminder(watch_env) -> None:
    app, home, agents, _ = watch_env
    install = lark.COMMANDS["install"]
    assert install(watch_opts(app, home, agents, None, dry_run=True, watch=True)) == "dry-run"
    assert not (agents / f"{lark.WATCH_LABEL}.plist").exists()
    assert install(watch_opts(app, home, agents, None, watch=True)) == "injected"
    assert (agents / f"{lark.WATCH_LABEL}.plist").is_file()


def test_parse_args_watch_actions(capsys) -> None:
    command, parsed = lark.parse_args(["watch", "status"])
    assert command == "watch" and parsed.action == "status"
    command, parsed = lark.parse_args(["install", "--watch"])
    assert command == "install" and parsed.watch is True and parsed.action is None
    for argv in (["watch"], ["install", "status"], ["watch", "bogus"]):
        with pytest.raises(SystemExit):
            lark.parse_args(argv)
    capsys.readouterr()


def test_notify_passes_text_as_arguments(monkeypatch: pytest.MonkeyPatch) -> None:
    seen = {}

    def fake_run(cmd, **_kwargs):
        seen["cmd"] = cmd
        return subprocess.CompletedProcess(cmd, 0, b"", b"")

    monkeypatch.setattr(lark, "is_macos", lambda: True)
    monkeypatch.setattr(lark.subprocess, "run", fake_run)
    message = 'a" & do shell script "x'
    assert lark.notify("t", message) is True
    assert seen["cmd"][-2:] == ["t", message]
    assert all(message not in part for part in seen["cmd"][:-2])


def test_watch_check_dry_run_has_no_side_effects(watch_env, capsys) -> None:
    app, home, agents, calls = watch_env
    empty = agents.parent / "empty-home"
    assert lark.watch_check(watch_opts(app, empty, agents, "check", dry_run=True)) == (
        "not-installed"
    )
    assert not empty.exists()

    lark.cmd_install(opts(app, home))
    simulate_lark_update(app)
    before = (home / "watch.json").read_bytes() if (home / "watch.json").exists() else None
    dry = watch_opts(app, home, agents, "check", dry_run=True)
    assert lark.watch_check(dry) == "would-notify"
    assert not calls["notify"]
    after = (home / "watch.json").read_bytes() if (home / "watch.json").exists() else None
    assert after == before
    assert "dry-run" in capsys.readouterr().out
    # 试运行没有消耗去重机会，正式检查仍会提醒
    assert lark.watch_check(watch_opts(app, home, agents, "check")) == "notified"


def test_watch_uninstall_keeps_plist_when_still_loaded(
    watch_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, home, agents, _ = watch_env
    lark.watch_install(watch_opts(app, home, agents, "install"))
    plist_file = agents / f"{lark.WATCH_LABEL}.plist"
    monkeypatch.setattr(
        lark,
        "launchctl",
        lambda args: subprocess.CompletedProcess(
            args, 5 if args[0] == "bootout" else 0, "", "Boot-out failed: 5"
        ),
    )
    with pytest.raises(lark.CliError, match="仍在运行"):
        lark.watch_uninstall(watch_opts(app, home, agents, "uninstall"))
    assert plist_file.is_file()


def test_watch_uninstall_when_not_loaded(watch_env, monkeypatch: pytest.MonkeyPatch) -> None:
    app, home, agents, _ = watch_env
    lark.watch_install(watch_opts(app, home, agents, "install"))
    # 服务未加载：bootout 与 print 都返回非零，仍应删除 plist
    monkeypatch.setattr(
        lark, "launchctl", lambda args: subprocess.CompletedProcess(args, 113, "", "not found")
    )
    assert lark.watch_uninstall(watch_opts(app, home, agents, "uninstall")) == "uninstalled"
    assert not (agents / f"{lark.WATCH_LABEL}.plist").exists()


@pytest.mark.skipif(shutil.which("shasum") is None, reason="需要 shasum")
def test_watch_check_silent_after_restore_sh(watch_env, tmp_path: Path) -> None:
    app, home, agents, calls = watch_env
    original = asar_path(app).read_bytes()
    lark.cmd_install(opts(app, home))
    key = lark.locate(str(app)).key
    script = Path(lark.Home(str(home)).backup_dir(key)) / "restore.sh"
    run = subprocess.run(
        ["sh", str(script)], env=_restore_sh_env(tmp_path), capture_output=True, check=False
    )
    assert run.returncode == 0, run.stdout.decode() + run.stderr.decode()
    assert asar_path(app).read_bytes() == original
    check = watch_opts(app, home, agents, "check")
    assert lark.watch_check(check) == "not-installed"
    assert not calls["notify"]
    status = lark.cmd_status(opts(app, home))
    assert status["needsReinject"] is False
    # 重新注入后清除还原标记，之后飞书更新照常提醒
    lark.cmd_install(opts(app, home))
    assert not Path(lark.Home(str(home)).restored_marker).exists()
    simulate_lark_update(app)
    assert lark.watch_check(check) == "notified"
