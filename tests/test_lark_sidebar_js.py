"""运行 lark_sidebar/sidebar.js 的单测与卸载约定检查（node --test）。"""

import shutil
import subprocess
from pathlib import Path

import pytest

TEST_DIR = Path(__file__).resolve().parent / "lark_sidebar"
# 纯逻辑单测、卸载约定静态检查、卸载约定运行时检查
TEST_FILES = ("sidebar.test.cjs", "effects_lint.test.cjs", "dispose.test.cjs")


@pytest.mark.skipif(shutil.which("node") is None, reason="需要 node（>=18）")
@pytest.mark.parametrize("name", TEST_FILES)
def test_sidebar_js(name: str) -> None:
    result = subprocess.run(
        ["node", "--test", str(TEST_DIR / name)],
        capture_output=True,
        text=True,
        check=False,
        timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr
