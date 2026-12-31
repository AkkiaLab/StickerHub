"""飞书侧边栏补丁包：打包（build_bundle.py）、服务端加载校验与 install.sh 安装流程。"""

import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest

from stickerhub.adapters.lark_sidebar_bundle import load_lark_sidebar_bundle

ROOT = Path(__file__).resolve().parent.parent
_SPEC = importlib.util.spec_from_file_location(
    "stickerhub_lark_build", ROOT / "lark_sidebar" / "build_bundle.py"
)
build_bundle = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(build_bundle)

# 以下后端地址均为虚构测试数据
SERVER = "https://sticker.example.test"


def _build(out: Path) -> dict:
    return build_bundle.build(str(out))


def test_build_is_deterministic_and_manifest_matches(tmp_path: Path) -> None:
    first = _build(tmp_path / "a")
    second = _build(tmp_path / "b")
    assert first == second
    name = first["file"]
    assert (tmp_path / "a" / name).read_bytes() == (tmp_path / "b" / name).read_bytes()

    data = (tmp_path / "a" / name).read_bytes()
    assert first["sha256"] == hashlib.sha256(data).hexdigest()
    assert first["size"] == len(data)
    assert json.loads((tmp_path / "a" / "manifest.json").read_text()) == first
    assert (tmp_path / "a" / f"{name}.sha256").read_text() == f"{first['sha256']}  {name}\n"
    installer = (tmp_path / "a" / "install.sh").read_bytes()
    assert first["installer_sha256"] == hashlib.sha256(installer).hexdigest()


def test_bundle_contents_and_version(tmp_path: Path) -> None:
    manifest = _build(tmp_path)
    version = manifest["version"]
    js = (ROOT / "lark_sidebar" / "sidebar.js").read_text(encoding="utf-8")
    assert f"var STICKERHUB_LARK_VERSION = '{version}';" in js
    with tarfile.open(tmp_path / manifest["file"]) as tar:
        members = {m.name: m for m in tar.getmembers()}
        prefix = f"stickerhub-lark-sidebar-{version}"
        assert set(members) == {
            prefix,
            f"{prefix}/stickerhub_lark.py",
            f"{prefix}/sidebar.js",
            f"{prefix}/install.sh",
            f"{prefix}/LICENSE",
        }
        for member in members.values():
            assert member.uid == 0 and member.gid == 0 and member.mtime == build_bundle.FIXED_MTIME
        assert members[f"{prefix}/stickerhub_lark.py"].mode == 0o755
        assert members[f"{prefix}/sidebar.js"].mode == 0o644
        extracted = tar.extractfile(f"{prefix}/sidebar.js")
        assert extracted is not None and extracted.read() == js.encode("utf-8")


def test_build_rejects_version_mismatch(monkeypatch: pytest.MonkeyPatch) -> None:
    real = build_bundle._read_text  # pylint: disable=protected-access

    def fake(path: str) -> str:
        text = real(path)
        if path.endswith("sidebar.js"):
            return text.replace("STICKERHUB_LARK_VERSION = '", "STICKERHUB_LARK_VERSION = '9")
        return text

    monkeypatch.setattr(build_bundle, "_read_text", fake)
    with pytest.raises(build_bundle.BuildError, match="版本不一致"):
        build_bundle.bundle_version()


# ---- 服务端加载 ----


def test_loader_accepts_valid_bundle(tmp_path: Path) -> None:
    manifest = _build(tmp_path)
    bundle = load_lark_sidebar_bundle(str(tmp_path))
    assert bundle is not None
    assert bundle.version == manifest["version"]
    assert bundle.sha256 == manifest["sha256"]
    assert bundle.archive_path == tmp_path / manifest["file"]


def test_loader_disabled_or_missing(tmp_path: Path) -> None:
    assert load_lark_sidebar_bundle("") is None
    assert load_lark_sidebar_bundle(str(tmp_path / "missing")) is None


def test_loader_rejects_tampered_files(tmp_path: Path) -> None:
    manifest = _build(tmp_path)
    archive = tmp_path / manifest["file"]
    original = archive.read_bytes()
    archive.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
    assert load_lark_sidebar_bundle(str(tmp_path)) is None

    archive.write_bytes(original)
    (tmp_path / "install.sh").write_text("#!/bin/sh\necho tampered\n")
    assert load_lark_sidebar_bundle(str(tmp_path)) is None


@pytest.mark.parametrize(
    "changes",
    [
        {"version": "1.0"},
        {"file": "../../etc/passwd"},
        {"sha256": "zz"},
        {"size": "123"},
    ],
)
def test_loader_rejects_invalid_manifest(tmp_path: Path, changes: dict) -> None:
    manifest = _build(tmp_path)
    manifest.update(changes)
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    assert load_lark_sidebar_bundle(str(tmp_path)) is None


# ---- install.sh ----

_CURL_SHIM = """#!/bin/sh
# 测试替身：把对后端的请求映射到本地补丁包目录
echo "$@" >> "$SHIM_LOG"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    http*) url=$1; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */api/lark-sidebar) cp "$BUNDLE_DIR/manifest.json" "$out" ;;
  */api/lark-sidebar/download) cp "$BUNDLE_DIR/$BUNDLE_FILE" "$out" ;;
  *) exit 22 ;;
esac
"""

_SHASUM_SHIM = """#!/bin/sh
# 测试替身：shasum -a 256 <file>
exec python3 -c 'import hashlib,sys; p=sys.argv[1]; \
print(hashlib.sha256(open(p,"rb").read()).hexdigest() + "  " + p)' "$3"
"""


@pytest.fixture()
def installer_env(tmp_path: Path) -> dict:
    if shutil.which("sh") is None or shutil.which("tar") is None:
        pytest.skip("需要 sh 与 tar")
    bundle_dir = tmp_path / "bundle"
    manifest = _build(bundle_dir)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in (
        ("curl", _CURL_SHIM),
        ("shasum", _SHASUM_SHIM),
        ("uname", "#!/bin/sh\necho Darwin\n"),
    ):
        path = bin_dir / name
        path.write_text(body)
        path.chmod(0o755)
    python_dir = str(Path(sys.executable).parent)
    home = tmp_path / "home"
    home.mkdir()
    env = {
        "PATH": os.pathsep.join([str(bin_dir), python_dir, os.environ.get("PATH", "")]),
        "HOME": str(home),
        "SHIM_LOG": str(tmp_path / "curl.log"),
        "BUNDLE_DIR": str(bundle_dir),
        "BUNDLE_FILE": manifest["file"],
    }
    return {
        "env": env,
        "home": home,
        "manifest": manifest,
        "bundle_dir": bundle_dir,
        "bin": bin_dir,
    }


def _run_installer(ctx: dict, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["sh", str(ctx["bundle_dir"] / "install.sh"), *args],
        env=ctx["env"],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def test_installer_downloads_verifies_and_runs_injector(installer_env: dict) -> None:
    app = installer_env["home"] / ".stickerhub-lark" / "app"
    app.mkdir(parents=True)
    (app / "stale.txt").write_text("old version")

    # 追加参数原样传给注入工具：--help 让注入工具只打印用法后退出
    result = _run_installer(installer_env, "--server", SERVER + "/", "--help")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "StickerHub 飞书 macOS 侧边栏注入工具" in result.stdout
    assert installer_env["manifest"]["sha256"] in result.stdout
    assert (app / "stickerhub_lark.py").is_file() and (app / "sidebar.js").is_file()
    assert not (app / "stale.txt").exists()
    leftovers = [p.name for p in app.parent.iterdir() if p.name != "app"]
    assert leftovers == []
    log = Path(installer_env["env"]["SHIM_LOG"]).read_text()
    assert f"{SERVER}/api/lark-sidebar " in log and f"{SERVER}/api/lark-sidebar/download" in log


@pytest.mark.parametrize(
    "server", ["", "ftp://sticker.example.test", "https://a;id", "https://a$(id)", "https://a/x"]
)
def test_installer_rejects_bad_server(installer_env: dict, server: str) -> None:
    args = ["--server", server] if server else []
    result = _run_installer(installer_env, *args)
    assert result.returncode == 1
    assert not Path(installer_env["env"]["SHIM_LOG"]).exists()


def test_installer_rejects_checksum_mismatch(installer_env: dict) -> None:
    manifest_path = installer_env["bundle_dir"] / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["sha256"] = "0" * 64
    manifest_path.write_text(json.dumps(manifest))
    result = _run_installer(installer_env, "--server", SERVER)
    assert result.returncode == 1
    assert "校验失败" in result.stderr
    assert not (installer_env["home"] / ".stickerhub-lark" / "app").exists()


def test_installer_rejects_malformed_manifest(installer_env: dict) -> None:
    manifest_path = installer_env["bundle_dir"] / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["version"] = "1.0.0; touch pwned"
    manifest_path.write_text(json.dumps(manifest))
    result = _run_installer(installer_env, "--server", SERVER)
    assert result.returncode == 1
    assert "格式无效" in result.stderr


def test_installer_requires_macos(installer_env: dict) -> None:
    (installer_env["bin"] / "uname").write_text("#!/bin/sh\necho Linux\n")
    result = _run_installer(installer_env, "--server", SERVER)
    assert result.returncode == 1
    assert "macOS" in result.stderr


def test_installer_in_bundle_matches_source(tmp_path: Path) -> None:
    manifest = _build(tmp_path)
    with tarfile.open(tmp_path / manifest["file"]) as tar:
        member = tar.extractfile(f"stickerhub-lark-sidebar-{manifest['version']}/install.sh")
        assert member is not None
        packed = io.BytesIO(member.read()).getvalue()
    assert packed == (ROOT / "lark_sidebar" / "install.sh").read_bytes()
