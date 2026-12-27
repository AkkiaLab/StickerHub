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


def test_restore_is_byte_exact(env) -> None:
    app, home = env
    original = asar_path(app).read_bytes()
    lark.cmd_install(opts(app, home))
    assert lark.cmd_restore(opts(app, home)) == "restored"
    assert asar_path(app).read_bytes() == original
    assert json.loads((home / "state.json").read_text())["installed"] is False
    assert lark.cmd_restore(opts(app, home)) == "noop"


def test_restore_strips_only_own_block_when_other_plugin_added_later(env) -> None:
    app, home = env
    lark.cmd_install(opts(app, home))
    path = asar_path(app)
    js = lark.injected_js(path.read_bytes())
    other = b"\n;\n/* LARK_INLINE_EMOJI_START */\nvar other=1;\n/* LARK_INLINE_EMOJI_END */\n"
    path.write_bytes(lark.replace_injected_js(path.read_bytes(), js + other))
    lark.cmd_restore(opts(app, home))
    restored = lark.injected_js(path.read_bytes())
    assert lark.MARKER_START not in restored
    assert restored == ORIGINAL_JS + other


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
    assert status["sidebarVersion"] == "1.0.0"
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
