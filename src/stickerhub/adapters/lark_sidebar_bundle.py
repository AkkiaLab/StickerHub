"""读取镜像内置的飞书 macOS 侧边栏补丁包（由 lark_sidebar/build_bundle.py 生成）。

目录结构：manifest.json、stickerhub-lark-sidebar-<版本>.tar.gz、install.sh 与 sidebar.js
（已安装的侧边栏经热更新拉取的脚本原文）。启动时按 manifest 校验文件名、大小与 SHA-256，
任何一项不符都不对外提供下载。
"""

import hashlib
import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger(__name__)

MANIFEST_NAME = "manifest.json"
INSTALLER_NAME = "install.sh"
SIDEBAR_NAME = "sidebar.js"
_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_FILE_RE = re.compile(r"^stickerhub-lark-sidebar-\d+\.\d+\.\d+\.tar\.gz$")


@dataclass(frozen=True, slots=True)
class LarkSidebarBundle:
    version: str
    file_name: str
    size: int
    sha256: str
    archive_path: Path
    installer_path: Path
    sidebar_path: Path
    sidebar_size: int
    sidebar_sha256: str
    hot_protocol: int


def load_lark_sidebar_bundle(directory: str) -> LarkSidebarBundle | None:
    """校验并加载补丁包；目录为空、缺失或校验失败时返回 None 并记录原因。"""
    if not directory:
        return None
    root = Path(directory)
    try:
        manifest = json.loads((root / MANIFEST_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("飞书侧边栏补丁包不可用，无法读取 manifest: dir=%s error=%s", root, exc)
        return None
    if not isinstance(manifest, dict):
        logger.warning("飞书侧边栏补丁包不可用，manifest 不是对象: dir=%s", root)
        return None

    version = str(manifest.get("version", ""))
    file_name = str(manifest.get("file", ""))
    sha256 = str(manifest.get("sha256", "")).lower()
    installer_sha256 = str(manifest.get("installer_sha256", "")).lower()
    size = manifest.get("size")
    sidebar_sha256 = str(manifest.get("sidebar_sha256", "")).lower()
    sidebar_size = manifest.get("sidebar_size")
    hot_protocol = manifest.get("hot_protocol")
    if (
        not _VERSION_RE.fullmatch(version)
        or file_name != f"stickerhub-lark-sidebar-{version}.tar.gz"
        or not _FILE_RE.fullmatch(file_name)
        or not _SHA256_RE.fullmatch(sha256)
        or not _SHA256_RE.fullmatch(installer_sha256)
        or not isinstance(size, int)
        or not _SHA256_RE.fullmatch(sidebar_sha256)
        or not isinstance(sidebar_size, int)
        or not isinstance(hot_protocol, int)
        or isinstance(hot_protocol, bool)
        or hot_protocol < 1
    ):
        logger.warning("飞书侧边栏补丁包不可用，manifest 字段无效: dir=%s", root)
        return None

    archive = root / file_name
    installer = root / INSTALLER_NAME
    sidebar = root / SIDEBAR_NAME
    try:
        archive_bytes = archive.read_bytes()
        installer_bytes = installer.read_bytes()
        sidebar_bytes = sidebar.read_bytes()
    except OSError as exc:
        logger.warning("飞书侧边栏补丁包不可用，文件缺失: dir=%s error=%s", root, exc)
        return None
    if len(archive_bytes) != size or hashlib.sha256(archive_bytes).hexdigest() != sha256:
        logger.warning("飞书侧边栏补丁包不可用，补丁包校验失败: file=%s", archive)
        return None
    if hashlib.sha256(installer_bytes).hexdigest() != installer_sha256:
        logger.warning("飞书侧边栏补丁包不可用，安装脚本校验失败: file=%s", installer)
        return None
    if (
        len(sidebar_bytes) != sidebar_size
        or hashlib.sha256(sidebar_bytes).hexdigest() != sidebar_sha256
    ):
        logger.warning("飞书侧边栏补丁包不可用，侧边栏脚本校验失败: file=%s", sidebar)
        return None

    logger.info("已加载飞书侧边栏补丁包: version=%s sha256=%s", version, sha256[:16])
    return LarkSidebarBundle(
        version=version,
        file_name=file_name,
        size=size,
        sha256=sha256,
        archive_path=archive,
        installer_path=installer,
        sidebar_path=sidebar,
        sidebar_size=sidebar_size,
        sidebar_sha256=sidebar_sha256,
        hot_protocol=hot_protocol,
    )
