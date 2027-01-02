"""飞书行内 Emoji 包：后端从 Emoji 市场同步清单与图片，存入本库，下发给飞书侧边栏。

- 来源：Emoji 市场的 ``registry.json``（默认为 lark-inline-emoji-market，可由 ``EMOJI_MARKET_REGISTRY_URL`` 改）
  列出各包与包文件地址，包文件给出分组与条目（key、名称、图片 key）。解析逻辑兼容该市场的两种包格式：
  分组内嵌对象条目（``groups[].items[] = {key, label, imageKey}``），以及扁平数组条目
  （``items[] = [key, label, imageKey, 分组下标]``）。
- 安全边界：包文件地址只接受与 registry 同源的 https 地址；图片地址只由包里的 CDN 前缀与图片 key 拼出，
  前缀必须是 https 且主机属于 ``IMAGE_HOST_SUFFIXES``（飞书 CDN），图片 key 只允许安全字符；
  不跟随重定向；JSON 与图片都有大小上限，图片按文件头识别格式（png / gif / webp / jpeg），其余丢弃。
- 可重跑：包按来源标识 upsert，管理员调整过的启用状态与排序不被覆盖；条目按 (包, key) upsert，
  来源里已不存在的条目标记移除；图片以内容哈希命名，已下载且图片 key 未变的条目不重复下载，
  下载失败的条目不下发，下次同步重试。
- 可观测：单条图片下载失败记录原因（HTTP 状态、超时、网络错误、超限、格式无法识别、地址不合法），
  逐条写入日志（每包有上限）并按原因汇总；同步汇总按逐包状态统计，任一包失败或缺图时不报 ``ok``，
  并给出缺图包数与缺图条目数。
- 可增删：管理员删除的包留墓碑（``is_deleted``），全量同步跳过；同步时显式指定该包即恢复。
- 侧边栏只访问本后端：图片经 ``/api/emoji-media`` 签名地址下发，客户端不直接访问第三方 CDN 或 GitHub。
  同步得到的清单与图片只存在运行时数据目录，不进入代码仓库。
"""

import asyncio
import hashlib
import json
import logging
import re
import sqlite3
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx

from stickerhub.core.errors import UserFacingError
from stickerhub.services.database import connect, initialize_database

logger = logging.getLogger(__name__)

DEFAULT_MARKET_REGISTRY_URL = (
    "https://raw.githubusercontent.com/Juns-g/lark-inline-emoji-market/main/registry.json"
)
DEFAULT_REACTION_CDN_BASE = "https://sf3-cn.feishucdn.com/obj/lark-reaction-cn/"
DEFAULT_STATIC_CDN_BASE = "https://s3-imfile.feishucdn.com/static-resource/v1/"
# 图片只从这些主机（及其子域）下载
IMAGE_HOST_SUFFIXES = ("feishucdn.com",)
MAX_JSON_BYTES = 2 * 1024 * 1024
MAX_IMAGE_BYTES = 1024 * 1024
MAX_PACKS = 100
MAX_ITEMS_PER_PACK = 2000
NAME_MAX_LENGTH = 64
DESCRIPTION_MAX_LENGTH = 300
DOWNLOAD_CONCURRENCY = 8
# 每个包逐条记录下载失败原因的日志行数上限，超出部分只进按原因汇总的那一行
MAX_FAILURE_LOG_LINES_PER_PACK = 20
FETCH_TIMEOUT_SECONDS = 20.0

PACK_ID_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"
EMOJI_KEY_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"
_PACK_ID_RE = re.compile(PACK_ID_PATTERN)
_EMOJI_KEY_RE = re.compile(EMOJI_KEY_PATTERN)
_IMAGE_KEY_RE = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$")
_IMAGE_FILE_RE = re.compile(r"\.(?:png|jpe?g|gif|webp)$", re.IGNORECASE)
_SHA256_RE = re.compile(r"^[0-9a-f]{16,64}$")
_EXTENSIONS = {"image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/jpeg": "jpg"}

# 下载函数：(url, 最大字节数) → 内容；超限、非 2xx 或网络错误时抛异常
Fetcher = Callable[[str, int], Awaitable[bytes]]


class EmojiSyncBusyError(UserFacingError):
    """已有 Emoji 同步在进行。"""


@dataclass(slots=True, frozen=True)
class EmojiEntry:
    key: str
    label: str
    image_key: str
    group_id: str
    group_name: str
    position: int


@dataclass(slots=True, frozen=True)
class MarketPack:
    id: str
    name: str
    description: str
    scope: str
    version: str
    pack_url: str
    sha256: str
    order: int


@dataclass(slots=True)
class ParsedPack:
    entries: list[EmojiEntry]
    static_base: str
    reaction_base: str


@dataclass(slots=True)
class EmojiItemView:
    item_id: int
    key: str
    label: str
    group_id: str
    group_name: str


@dataclass(slots=True)
class EmojiPackView:
    pack_id: str
    name: str
    description: str
    scope: str
    sort_order: int
    is_enabled: bool
    is_deleted: bool
    last_sync_status: str
    synced_at: int | None
    item_count: int
    ready_count: int
    items: list[EmojiItemView] = field(default_factory=list)


@dataclass(slots=True)
class EmojiPackSyncReport:
    pack_id: str
    status: str
    items: int = 0
    downloaded: int = 0
    failed_images: int = 0
    removed: int = 0
    error: str = ""
    # 下载失败原因 → 条目数
    failure_reasons: dict[str, int] = field(default_factory=dict)


@dataclass(slots=True)
class EmojiSyncResult:
    started_at: int
    finished_at: int = 0
    status: str = "running"
    error: str = ""
    packs: list[EmojiPackSyncReport] = field(default_factory=list)
    # 有条目缺图（partial）的包数与缺图条目总数
    incomplete_packs: int = 0
    missing_items: int = 0


# ---- 解析（纯函数，便于单测） ----


def _text(value: Any, max_length: int) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())[:max_length]


def _https_base(value: Any, default: str) -> str:
    """CDN 前缀：只接受 https、主机属于飞书 CDN 且以 / 结尾的地址，否则用默认前缀。"""
    if not isinstance(value, str) or not value.endswith("/"):
        return default
    return value if is_allowed_image_url(value) else default


def is_allowed_image_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port:
        return False
    return any(host == s or host.endswith("." + s) for s in IMAGE_HOST_SUFFIXES)


def image_url_for(image_key: str, static_base: str, reaction_base: str) -> str | None:
    """按图片 key 拼下载地址：带图片扩展名的是反应表情文件，其余是静态资源 key。"""
    if not _IMAGE_KEY_RE.fullmatch(image_key) or ".." in image_key:
        return None
    base = reaction_base if _IMAGE_FILE_RE.search(image_key) else static_base
    url = base + image_key
    return url if is_allowed_image_url(url) else None


def parse_registry(raw: bytes, registry_url: str) -> list[MarketPack]:
    """解析市场 registry：包文件地址解析为绝对地址，只保留与 registry 同源的 https 地址。"""
    data = json.loads(raw)
    if not isinstance(data, dict) or not isinstance(data.get("packs"), list):
        raise ValueError("registry 格式不正确")
    origin = urlparse(registry_url)
    packs: list[MarketPack] = []
    seen: set[str] = set()
    for order, item in enumerate(data["packs"][:MAX_PACKS]):
        if not isinstance(item, dict):
            continue
        pack_id = item.get("id")
        pack_url = item.get("packUrl")
        if not isinstance(pack_id, str) or not _PACK_ID_RE.fullmatch(pack_id) or pack_id in seen:
            continue
        if not isinstance(pack_url, str) or not pack_url:
            continue
        resolved = urljoin(registry_url, pack_url)
        target = urlparse(resolved)
        if target.scheme != "https" or (target.scheme, target.netloc) != (
            origin.scheme,
            origin.netloc,
        ):
            continue
        sha = item.get("sha256")
        seen.add(pack_id)
        packs.append(
            MarketPack(
                id=pack_id,
                name=_text(item.get("name"), NAME_MAX_LENGTH) or pack_id,
                description=_text(item.get("description"), DESCRIPTION_MAX_LENGTH),
                scope="tenant" if item.get("scope") == "tenant" else "public",
                version=_text(item.get("version"), 64),
                pack_url=resolved,
                sha256=sha.lower() if isinstance(sha, str) and _SHA256_RE.fullmatch(sha) else "",
                order=order,
            )
        )
    return packs


def parse_pack(raw: bytes) -> ParsedPack:
    """解析包文件的分组与条目；不合法的条目跳过，同一 key 只保留第一次出现。"""
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("包文件格式不正确")
    groups_raw = data.get("groups") if isinstance(data.get("groups"), list) else []
    groups: list[tuple[str, str]] = []
    rows: list[tuple[Any, Any, Any, int]] = []
    for index, group in enumerate(groups_raw):
        if not isinstance(group, dict):
            groups.append(("", ""))
            continue
        gid = _text(group.get("id"), NAME_MAX_LENGTH)
        gname = _text(group.get("name"), NAME_MAX_LENGTH) or gid
        groups.append((gid, gname))
        for entry in group.get("items") or []:
            if isinstance(entry, dict):
                rows.append((entry.get("key"), entry.get("label"), entry.get("imageKey"), index))
    for entry in data.get("items") if isinstance(data.get("items"), list) else []:
        if isinstance(entry, list) and len(entry) >= 3:
            gidx = entry[3] if len(entry) > 3 and isinstance(entry[3], int) else -1
            rows.append((entry[0], entry[1], entry[2], gidx))
        elif isinstance(entry, dict):
            rows.append((entry.get("key"), entry.get("label"), entry.get("imageKey"), -1))
    entries: list[EmojiEntry] = []
    seen: set[str] = set()
    for key, label, image_key, gidx in rows:
        if len(entries) >= MAX_ITEMS_PER_PACK:
            break
        if not isinstance(key, str) or not _EMOJI_KEY_RE.fullmatch(key) or key in seen:
            continue
        if not isinstance(image_key, str) or not _IMAGE_KEY_RE.fullmatch(image_key):
            continue
        gid, gname = groups[gidx] if 0 <= gidx < len(groups) else ("", "")
        seen.add(key)
        entries.append(
            EmojiEntry(
                key=key,
                label=_text(label, NAME_MAX_LENGTH) or key,
                image_key=image_key,
                group_id=gid,
                group_name=gname,
                position=len(entries),
            )
        )
    return ParsedPack(
        entries=entries,
        static_base=_https_base(data.get("cdnBase"), DEFAULT_STATIC_CDN_BASE),
        reaction_base=_https_base(data.get("reactionCdnBase"), DEFAULT_REACTION_CDN_BASE),
    )


def sniff_image(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    return None


def default_emoji_storage_dir(db_path: str) -> Path:
    return Path(db_path).parent / "emoji"


def httpx_fetcher(timeout: float = FETCH_TIMEOUT_SECONDS) -> Fetcher:
    """生产用下载函数：不跟随重定向，按流读取并在超过上限时中止。"""

    async def _fetch(url: str, max_bytes: int) -> bytes:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
            async with client.stream("GET", url) as resp:
                if resp.status_code != 200:
                    raise ValueError(f"HTTP {resp.status_code}")
                chunks: list[bytes] = []
                total = 0
                async for chunk in resp.aiter_bytes():
                    total += len(chunk)
                    if total > max_bytes:
                        raise ValueError("内容超过大小上限")
                    chunks.append(chunk)
                return b"".join(chunks)

    return _fetch


# ---- 服务 ----


class EmojiPackService:
    def __init__(
        self,
        db_path: str,
        fetch: Fetcher,
        registry_url: str = DEFAULT_MARKET_REGISTRY_URL,
        storage_dir: Path | None = None,
        clock: Callable[[], float] = time.time,
        concurrency: int = DOWNLOAD_CONCURRENCY,
    ) -> None:
        self._db_path = Path(db_path)
        self._fetch = fetch
        self._registry_url = registry_url
        self._storage = storage_dir or default_emoji_storage_dir(db_path)
        self._clock = clock
        self._concurrency = max(1, concurrency)
        self._lock = asyncio.Lock()
        self._sync_lock = asyncio.Lock()
        self.last_sync: EmojiSyncResult | None = None

    @property
    def syncing(self) -> bool:
        return self._sync_lock.locked()

    async def initialize(self) -> None:
        async with self._lock:
            initialize_database(self._db_path)

    async def has_packs(self) -> bool:
        async with self._lock:
            with connect(self._db_path) as conn:
                return conn.execute("SELECT 1 FROM emoji_packs LIMIT 1").fetchone() is not None

    # -- 同步

    async def sync(self, pack_ids: list[str] | None = None) -> EmojiSyncResult:
        """同步市场里的包；pack_ids 为空时同步全部未删除的包，指定时只同步这些包（并恢复已删除的）。"""
        if self._sync_lock.locked():
            raise EmojiSyncBusyError("Emoji 包正在同步，请稍后再试")
        async with self._sync_lock:
            result = EmojiSyncResult(started_at=int(self._clock()))
            self.last_sync = result
            try:
                raw = await self._fetch(self._registry_url, MAX_JSON_BYTES)
                market = parse_registry(raw, self._registry_url)
            except Exception as exc:  # noqa: BLE001
                result.status = "failed"
                result.error = f"读取 registry 失败: {_failure_reason(exc)}"
                result.finished_at = int(self._clock())
                logger.warning("Emoji 市场同步失败: %s", result.error)
                return result
            wanted: set[str] = set(pack_ids or [])
            deleted = await self._deleted_pack_ids()
            for pack in market:
                if wanted and pack.id not in wanted:
                    continue
                if not wanted and pack.id in deleted:
                    result.packs.append(EmojiPackSyncReport(pack.id, "skipped_deleted"))
                    continue
                result.packs.append(await self._sync_pack(pack))
            if wanted:
                found = {p.id for p in market}
                for missing in sorted(wanted - found):
                    result.packs.append(EmojiPackSyncReport(missing, "not_in_market"))
            failed = [p for p in result.packs if p.status == "failed"]
            incomplete = [p for p in result.packs if p.status == "partial" or p.failed_images]
            result.incomplete_packs = len(incomplete)
            result.missing_items = sum(p.failed_images for p in incomplete)
            result.status = "partial" if failed or incomplete else "ok"
            result.finished_at = int(self._clock())
            log = logger.warning if result.status != "ok" else logger.info
            log(
                "Emoji 市场同步完成: status=%s packs=%s failed=%s incomplete_packs=%s "
                "missing_items=%s",
                result.status,
                len(result.packs),
                len(failed),
                result.incomplete_packs,
                result.missing_items,
            )
            return result

    async def _sync_pack(self, pack: MarketPack) -> EmojiPackSyncReport:
        report = EmojiPackSyncReport(pack.id, "ok")
        try:
            raw = await self._fetch(pack.pack_url, MAX_JSON_BYTES)
            if pack.sha256 and not hashlib.sha256(raw).hexdigest().startswith(pack.sha256):
                raise ValueError("包文件校验和不符")
            parsed = parse_pack(raw)
        except Exception as exc:  # noqa: BLE001
            report.status = "failed"
            report.error = _failure_reason(exc)
            logger.warning("Emoji 包同步失败: pack=%s reason=%s", pack.id, report.error)
            await self._mark_pack_failed(pack, report.error)
            return report

        existing = await self._upsert_pack_and_items(pack, parsed)
        report.items = len(parsed.entries)
        semaphore = asyncio.Semaphore(self._concurrency)

        failures: list[tuple[EmojiEntry, str]] = []

        async def _download(entry: EmojiEntry) -> tuple[EmojiEntry, str, str, int] | None:
            url = image_url_for(entry.image_key, parsed.static_base, parsed.reaction_base)
            if url is None:
                failures.append((entry, "图片地址不合法"))
                return None
            async with semaphore:
                try:
                    data = await self._fetch(url, MAX_IMAGE_BYTES)
                except Exception as exc:  # noqa: BLE001
                    failures.append((entry, _failure_reason(exc)))
                    return None
            mime = sniff_image(data)
            if mime is None:
                failures.append((entry, "图片格式无法识别"))
                return None
            digest = hashlib.sha256(data).hexdigest()
            relative = f"{digest[:2]}/{digest}.{_EXTENSIONS[mime]}"
            path = self._storage / relative
            if not path.exists():
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(path.suffix + ".tmp")
                tmp.write_bytes(data)
                tmp.replace(path)
            return entry, relative, mime, len(data)

        todo = [e for e in parsed.entries if self._needs_download(existing.get(e.key), e)]
        results = await asyncio.gather(*(_download(e) for e in todo))
        saved = [r for r in results if r is not None]
        report.downloaded = len(saved)
        report.failed_images = len(todo) - len(saved)
        _log_image_failures(pack.id, failures, report)
        report.removed = await self._finish_pack(pack, parsed, saved, report)
        return report

    def _needs_download(self, row: sqlite3.Row | None, entry: EmojiEntry) -> bool:
        if row is None or not row["file_path"] or str(row["image_key"]) != entry.image_key:
            return True
        return not (self._storage / str(row["file_path"])).is_file()

    async def _deleted_pack_ids(self) -> set[str]:
        async with self._lock:
            with connect(self._db_path) as conn:
                rows = conn.execute("SELECT id FROM emoji_packs WHERE is_deleted = 1").fetchall()
                return {str(r["id"]) for r in rows}

    async def _mark_pack_failed(self, pack: MarketPack, error: str) -> None:
        now = int(self._clock())
        async with self._lock:
            with connect(self._db_path) as conn:
                conn.execute(
                    "UPDATE emoji_packs SET last_sync_status = ?, updated_at = ? WHERE id = ?",
                    (f"failed: {error}"[:200], now, pack.id),
                )
                conn.commit()

    async def _upsert_pack_and_items(
        self, pack: MarketPack, parsed: ParsedPack
    ) -> dict[str, sqlite3.Row]:
        """写入包元信息（保留管理员的启用与排序设置），返回本包已有条目（按 key）。"""
        now = int(self._clock())
        async with self._lock:
            with connect(self._db_path) as conn:
                row = conn.execute("SELECT id FROM emoji_packs WHERE id = ?", (pack.id,)).fetchone()
                if row is None:
                    max_order = conn.execute(
                        "SELECT COALESCE(MAX(sort_order), -1) FROM emoji_packs"
                    ).fetchone()[0]
                    conn.execute(
                        """
                        INSERT INTO emoji_packs (
                            id, name, description, scope, source_version, sort_order,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            pack.id,
                            pack.name,
                            pack.description,
                            pack.scope,
                            pack.version,
                            int(max_order) + 1,
                            now,
                            now,
                        ),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE emoji_packs SET name = ?, description = ?, scope = ?,
                            source_version = ?, is_deleted = 0, updated_at = ?
                        WHERE id = ?
                        """,
                        (pack.name, pack.description, pack.scope, pack.version, now, pack.id),
                    )
                rows = conn.execute(
                    "SELECT emoji_key, image_key, file_path FROM emoji_items WHERE pack_id = ?",
                    (pack.id,),
                ).fetchall()
                conn.commit()
                return {str(r["emoji_key"]): r for r in rows}

    async def _finish_pack(
        self,
        pack: MarketPack,
        parsed: ParsedPack,
        saved: list[tuple[EmojiEntry, str, str, int]],
        report: EmojiPackSyncReport,
    ) -> int:
        now = int(self._clock())
        files = {entry.key: (relative, mime, size) for entry, relative, mime, size in saved}
        keys = [e.key for e in parsed.entries]
        async with self._lock:
            with connect(self._db_path) as conn:
                for entry in parsed.entries:
                    file_info = files.get(entry.key)
                    conn.execute(
                        """
                        INSERT INTO emoji_items (
                            pack_id, emoji_key, label, group_id, group_name, position, image_key,
                            file_path, mime_type, file_size, is_removed, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
                        ON CONFLICT(pack_id, emoji_key) DO UPDATE SET
                            label = excluded.label,
                            group_id = excluded.group_id,
                            group_name = excluded.group_name,
                            position = excluded.position,
                            file_path = CASE
                                WHEN excluded.file_path IS NOT NULL THEN excluded.file_path
                                WHEN emoji_items.image_key = excluded.image_key
                                    THEN emoji_items.file_path
                                ELSE NULL END,
                            mime_type = CASE
                                WHEN excluded.file_path IS NOT NULL THEN excluded.mime_type
                                WHEN emoji_items.image_key = excluded.image_key
                                    THEN emoji_items.mime_type
                                ELSE NULL END,
                            file_size = CASE
                                WHEN excluded.file_path IS NOT NULL THEN excluded.file_size
                                WHEN emoji_items.image_key = excluded.image_key
                                    THEN emoji_items.file_size
                                ELSE NULL END,
                            image_key = excluded.image_key,
                            is_removed = 0,
                            updated_at = excluded.updated_at
                        """,
                        (
                            pack.id,
                            entry.key,
                            entry.label,
                            entry.group_id,
                            entry.group_name,
                            entry.position,
                            entry.image_key,
                            file_info[0] if file_info else None,
                            file_info[1] if file_info else None,
                            file_info[2] if file_info else None,
                            now,
                            now,
                        ),
                    )
                placeholders = ",".join("?" for _ in keys) or "''"
                removed = conn.execute(
                    f"""
                    UPDATE emoji_items SET is_removed = 1, updated_at = ?
                    WHERE pack_id = ? AND is_removed = 0 AND emoji_key NOT IN ({placeholders})
                    """,
                    (now, pack.id, *keys),
                ).rowcount
                status = "partial" if report.failed_images else "ok"
                report.status = status
                conn.execute(
                    """
                    UPDATE emoji_packs SET last_sync_status = ?, synced_at = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (status, now, now, pack.id),
                )
                conn.commit()
                return int(removed)

    # -- 查询与管理

    async def list_packs(
        self, include_items: bool = False, for_sync: bool = False
    ) -> list[EmojiPackView]:
        """管理端（for_sync=False）列出全部包（含停用与已删除，不含条目）；
        侧边栏（for_sync=True）只列出启用且未删除的包，以及其中图片已就绪的条目。"""
        async with self._lock:
            with connect(self._db_path) as conn:
                where = "WHERE p.is_enabled = 1 AND p.is_deleted = 0" if for_sync else ""
                rows = conn.execute(
                    f"""
                    SELECT p.*,
                        (SELECT COUNT(*) FROM emoji_items i
                         WHERE i.pack_id = p.id AND i.is_removed = 0) AS item_count,
                        (SELECT COUNT(*) FROM emoji_items i
                         WHERE i.pack_id = p.id AND i.is_removed = 0
                           AND i.file_path IS NOT NULL) AS ready_count
                    FROM emoji_packs p {where}
                    ORDER BY p.sort_order, p.id
                    """
                ).fetchall()
                packs = [_pack_view(r) for r in rows]
                if include_items:
                    for view in packs:
                        view.items = [
                            EmojiItemView(
                                item_id=int(r["id"]),
                                key=str(r["emoji_key"]),
                                label=str(r["label"]),
                                group_id=str(r["group_id"]),
                                group_name=str(r["group_name"]),
                            )
                            for r in conn.execute(
                                """
                                SELECT id, emoji_key, label, group_id, group_name
                                FROM emoji_items
                                WHERE pack_id = ? AND is_removed = 0 AND file_path IS NOT NULL
                                ORDER BY position, id
                                """,
                                (view.pack_id,),
                            ).fetchall()
                        ]
                return [p for p in packs if not for_sync or p.items or not include_items]

    async def revision(self) -> int:
        """侧边栏缓存用的版本号：任一包或条目变化后变大。"""
        async with self._lock:
            with connect(self._db_path) as conn:
                row = conn.execute(
                    """
                    SELECT MAX(
                        COALESCE((SELECT MAX(updated_at) FROM emoji_packs), 0),
                        COALESCE((SELECT MAX(updated_at) FROM emoji_items), 0)
                    )
                    """
                ).fetchone()
                return int(row[0] or 0)

    async def update_pack(
        self, pack_id: str, is_enabled: bool | None = None, sort_order: int | None = None
    ) -> bool:
        now = int(self._clock())
        async with self._lock:
            with connect(self._db_path) as conn:
                row = conn.execute(
                    "SELECT is_enabled, sort_order FROM emoji_packs "
                    "WHERE id = ? AND is_deleted = 0",
                    (pack_id,),
                ).fetchone()
                if row is None:
                    return False
                conn.execute(
                    "UPDATE emoji_packs SET is_enabled = ?, sort_order = ?, updated_at = ? "
                    "WHERE id = ?",
                    (
                        int(row["is_enabled"]) if is_enabled is None else int(is_enabled),
                        int(row["sort_order"]) if sort_order is None else sort_order,
                        now,
                        pack_id,
                    ),
                )
                conn.commit()
                return True

    async def delete_pack(self, pack_id: str) -> bool:
        """删除包：删掉条目并留下墓碑，全量同步不再加回；图片文件可能被其他包共用，不在这里删除。"""
        now = int(self._clock())
        async with self._lock:
            with connect(self._db_path) as conn:
                cur = conn.execute(
                    "UPDATE emoji_packs SET is_deleted = 1, updated_at = ? "
                    "WHERE id = ? AND is_deleted = 0",
                    (now, pack_id),
                )
                if cur.rowcount == 0:
                    return False
                conn.execute("DELETE FROM emoji_items WHERE pack_id = ?", (pack_id,))
                conn.commit()
                return True

    async def resolve_media(self, item_id: int) -> tuple[Path, str] | None:
        """图片文件：条目未移除、所在包启用且未删除、文件存在时返回 (路径, MIME)。"""
        async with self._lock:
            with connect(self._db_path) as conn:
                row = conn.execute(
                    """
                    SELECT i.file_path, i.mime_type FROM emoji_items i
                    JOIN emoji_packs p ON p.id = i.pack_id
                    WHERE i.id = ? AND i.is_removed = 0 AND i.file_path IS NOT NULL
                      AND p.is_enabled = 1 AND p.is_deleted = 0
                    """,
                    (item_id,),
                ).fetchone()
        if row is None:
            return None
        root = self._storage.resolve()
        path = (root / str(row["file_path"])).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            return None
        return path, str(row["mime_type"] or "")


def _pack_view(row: sqlite3.Row) -> EmojiPackView:
    return EmojiPackView(
        pack_id=str(row["id"]),
        name=str(row["name"]),
        description=str(row["description"]),
        scope=str(row["scope"]),
        sort_order=int(row["sort_order"]),
        is_enabled=bool(row["is_enabled"]),
        is_deleted=bool(row["is_deleted"]),
        last_sync_status=str(row["last_sync_status"]),
        synced_at=int(row["synced_at"]) if row["synced_at"] is not None else None,
        item_count=int(row["item_count"]),
        ready_count=int(row["ready_count"]),
    )


# 本模块自己抛出的受控失败原因；只有这些原文会进入日志与管理接口
_CONTROLLED_REASONS = frozenset(
    {"内容超过大小上限", "包文件校验和不符", "包文件格式不正确", "registry 格式不正确"}
)
_HTTP_STATUS_REASON_RE = re.compile(r"^HTTP \d{3}$")


def _failure_reason(exc: BaseException) -> str:
    """失败原因只保留受控文本：HTTP 状态、超限与校验类原因用原文；超时、网络与其他异常只记类别与类型，
    不带异常原文（代理等中间环节返回的说明可能含内部主机名）。"""
    name = type(exc).__name__
    if isinstance(exc, (httpx.TimeoutException, asyncio.TimeoutError)):
        return f"超时({name})"
    if isinstance(exc, httpx.HTTPError):
        return f"网络错误({name})"
    if isinstance(exc, json.JSONDecodeError):
        return "JSON 解析失败"
    if isinstance(exc, ValueError):
        message = str(exc)
        if message in _CONTROLLED_REASONS or _HTTP_STATUS_REASON_RE.fullmatch(message):
            return message
    return f"其他错误({name})"


def _log_image_failures(
    pack_id: str, failures: list[tuple[EmojiEntry, str]], report: EmojiPackSyncReport
) -> None:
    """逐条记录下载失败的条目与原因（每包最多 MAX_FAILURE_LOG_LINES_PER_PACK 行），再按原因汇总一行。"""
    if not failures:
        return
    reasons: dict[str, int] = {}
    for index, (entry, reason) in enumerate(failures):
        reasons[reason] = reasons.get(reason, 0) + 1
        if index < MAX_FAILURE_LOG_LINES_PER_PACK:
            logger.warning(
                "Emoji 图片下载失败: pack=%s key=%s image_key=%s reason=%s",
                pack_id,
                entry.key,
                entry.image_key,
                reason,
            )
    report.failure_reasons = reasons
    logger.warning(
        "Emoji 包缺图: pack=%s missing=%s reasons=%s%s",
        pack_id,
        len(failures),
        json.dumps(reasons, ensure_ascii=False),
        (
            f" (仅逐条记录前 {MAX_FAILURE_LOG_LINES_PER_PACK} 条)"
            if len(failures) > MAX_FAILURE_LOG_LINES_PER_PACK
            else ""
        ),
    )
