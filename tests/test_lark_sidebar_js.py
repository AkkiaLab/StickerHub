"""运行 lark_sidebar/sidebar.js 的纯逻辑单测（node --test）。"""

import shutil
import subprocess
from pathlib import Path

import pytest

TEST_FILE = Path(__file__).resolve().parent / "lark_sidebar" / "sidebar.test.cjs"


@pytest.mark.skipif(shutil.which("node") is None, reason="需要 node（>=18）")
def test_sidebar_logic() -> None:
    result = subprocess.run(
        ["node", "--test", str(TEST_FILE)], capture_output=True, text=True, check=False, timeout=120
    )
    assert result.returncode == 0, result.stdout + result.stderr
