"""飞书侧边栏「最近使用」按账号同步。

同步语义（多设备、可离线）：

- 每个账号每条记录（``entry_id``）一行，分别保存最近一次使用时间 ``used_at`` 与最近一次移除时间
  ``removed_at``（毫秒，客户端上报）。合并时两者各自取较大值，因此同一批事件按任意顺序、
  重复上报多少次，结果都相同。
- ``used_at > removed_at`` 时记录可见；否则视为已移除（墓碑）。其他设备带着旧的本地缓存合并上传时，
  旧的使用时间比不过墓碑，已移除的条目不会被加回来。
- 客户端时间戳不得晚于服务端当前时间（超出的按当前时间截断），
  避免时钟超前的设备让某条记录永远置顶或永远无法移除。
- 同一操作可能因响应丢失而重试：每条记录分别记住最近处理过的 ``SEEN_MAX`` 个原始时间戳，
  已处理过的操作直接忽略，沿用首次生效时间，不会因为按更晚的接收时刻重新截断而盖过其他设备之后的操作。
- 可见记录只保留最近 ``RECENT_MAX`` 条；墓碑保留 ``TOMBSTONE_TTL_MS`` 内最近的 ``TOMBSTONE_MAX`` 条，
  每个账号的行数因此有固定上限。

贴纸包「最近发送」时间（侧边栏按它排序底栏与分区）与最近使用一起同步，存在同一张表里：
``entry_key`` 为 ``pack:<包 ID>`` 或 ``larkpack:<stickerSetId>``，只用 ``used_at`` 与 ``used_seen``，
合并、截断与重试规则同上；最近使用的查询与截断不包含这些行，包记录单独保留最近 ``PACK_USE_MAX`` 个。

飞书侧边栏 Emoji 的「最近使用」复用同一套合并规则，但存在单独的 ``recent_emojis`` 表
（``table`` / ``entry_pattern`` 构造参数），记录 ID 为飞书 Emoji key，见 ``RECENT_EMOJI_ID_PATTERN``。
"""

import asyncio
import json
import re
import sqlite3
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

from stickerhub.core.models import PackUse, RecentRemoval, RecentSticker
from stickerhub.services.database import connect, initialize_database

# 与侧边栏 sidebar.js 的 RECENT_MAX 保持一致
RECENT_MAX = 40
TOMBSTONE_MAX = 200
TOMBSTONE_TTL_MS = 90 * 24 * 3600 * 1000
NATIVE_PREFIX = "native:"
# 与侧边栏一致：http(s) / blob: 预览地址最长 2048；原生贴纸的持久缩略图（data:image base64）最长 16 KB
URL_PREVIEW_MAX_LENGTH = 2048
PREVIEW_MAX_LENGTH = 16384
DIMENSION_MAX = 10000
# 每条记录记住最近处理过的原始时间戳个数（分别针对使用与移除），用于识别重试
SEEN_MAX = 8

RECENT_ENTRY_ID_PATTERN = r"^(?:[0-9]{1,18}:[0-9]{1,18}|native:[A-Za-z0-9_-]{1,128})$"
_ENTRY_ID_RE = re.compile(RECENT_ENTRY_ID_PATTERN)
# 与侧边栏 PACK_USE_ID_RE / PACK_USE_MAX 一致
PACK_USE_ID_PATTERN = r"^(?:pack:[0-9]{1,18}|larkpack:[A-Za-z0-9_-]{1,64})$"
_PACK_USE_ID_RE = re.compile(PACK_USE_ID_PATTERN)
PACK_USE_MAX = 100
# Emoji 最近使用：记录 ID 为飞书 Emoji key（原生如 SMILE，企业自定义为数字串），不含冒号，
# 因此不会与包记录前缀冲突；上限与侧边栏 EMOJI_RECENT_MAX 一致
RECENT_EMOJI_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"
RECENT_EMOJI_TABLE = "recent_emojis"
RECENT_EMOJI_MAX = 40
_TABLES = frozenset({"recent_stickers", RECENT_EMOJI_TABLE})
# 包记录与最近使用共用一张表，按前缀区分（最近使用的 entry_key 只会以数字或 native: 开头）
_IS_PACK_ROW = "(entry_key GLOB 'pack:*' OR entry_key GLOB 'larkpack:*')"
# 与侧边栏 nativePreview（safeThumb || safePreview）一致：只保存 png / jpeg / webp 的 base64 缩略图，
# 或 http(s) / blob: 地址；svg 等可含脚本的 data: 内容一律不保存
_URL_PREVIEW_RE = re.compile(r"^(?:https?:|blob:)", re.IGNORECASE)
_THUMB_PREVIEW_RE = re.compile(r"^data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$")


def is_valid_entry_id(entry_id: str) -> bool:
    return bool(_ENTRY_ID_RE.fullmatch(entry_id))


def is_valid_pack_use_id(pack_id: str) -> bool:
    return bool(_PACK_USE_ID_RE.fullmatch(pack_id))


def _safe_preview(url: str) -> str:
    if len(url) <= PREVIEW_MAX_LENGTH and _THUMB_PREVIEW_RE.fullmatch(url):
        return url
    value = url.strip()
    if len(value) <= URL_PREVIEW_MAX_LENGTH and _URL_PREVIEW_RE.match(value):
        return value
    return ""


def _dimension(value: int) -> int:
    return value if 0 < value <= DIMENSION_MAX else 0


def _load_seen(raw: str) -> list[int]:
    try:
        values = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(values, list):
        return []
    return [v for v in values if isinstance(v, int) and not isinstance(v, bool)][-SEEN_MAX:]


def _remember(seen: list[int], value: int) -> list[int]:
    return [*seen, value][-SEEN_MAX:]


@dataclass(slots=True)
class _Row:
    width: int = 0
    height: int = 0
    preview: str = ""
    used_at: int = 0
    removed_at: int = 0
    used_seen: list[int] = field(default_factory=list)
    removed_seen: list[int] = field(default_factory=list)


class RecentStickerService:
    def __init__(
        self,
        db_path: str,
        clock: Callable[[], float] = time.time,
        max_entries: int = RECENT_MAX,
        table: str = "recent_stickers",
        entry_pattern: str = RECENT_ENTRY_ID_PATTERN,
    ) -> None:
        if table not in _TABLES:
            raise ValueError(f"未知的最近使用表: {table}")
        self._db_path = Path(db_path)
        self._clock = clock
        self._max_entries = max_entries
        # 表名只来自上面的固定白名单，拼进 SQL 是安全的
        self._table = table
        self._entry_re = re.compile(entry_pattern)
        self._lock = asyncio.Lock()

    def is_valid_entry(self, entry_id: str) -> bool:
        return bool(self._entry_re.fullmatch(entry_id))

    @property
    def max_entries(self) -> int:
        return self._max_entries

    def now_ms(self) -> int:
        return int(self._clock() * 1000)

    async def initialize(self) -> None:
        async with self._lock:
            initialize_database(self._db_path)

    async def list_recent(self, user_id: int) -> list[RecentSticker]:
        async with self._lock:
            with connect(self._db_path) as conn:
                return self._select(conn, user_id)

    async def list_pack_uses(self, user_id: int) -> list[PackUse]:
        async with self._lock:
            with connect(self._db_path) as conn:
                return self._select_packs(conn, user_id)

    async def merge(
        self,
        user_id: int,
        uses: Iterable[RecentSticker],
        removals: Iterable[RecentRemoval],
        pack_uses: Iterable[PackUse] = (),
    ) -> list[RecentSticker]:
        """合并一批使用 / 移除事件与贴纸包发送时间，返回合并后的最近使用可见列表（按使用时间倒序）。

        调用方负责校验 entry_id / pack_id 格式；不合法的在这里被忽略，不会写入。
        """
        now_ms = self.now_ms()
        async with self._lock:
            with connect(self._db_path) as conn:
                for use in uses:
                    if not self.is_valid_entry(use.entry_id):
                        continue
                    self._upsert_use(conn, user_id, use, now_ms)
                for removal in removals:
                    if not self.is_valid_entry(removal.entry_id):
                        continue
                    self._upsert_removal(conn, user_id, removal, now_ms)
                for pack_use in pack_uses:
                    if not is_valid_pack_use_id(pack_use.pack_id):
                        continue
                    self._upsert_use(
                        conn,
                        user_id,
                        RecentSticker(entry_id=pack_use.pack_id, used_at=pack_use.used_at),
                        now_ms,
                    )
                self._prune(conn, user_id, now_ms)
                conn.commit()
                return self._select(conn, user_id)

    def _load_row(self, conn: sqlite3.Connection, user_id: int, entry_id: str) -> _Row | None:
        row = conn.execute(
            f"""
            SELECT width, height, preview, used_at, removed_at, used_seen, removed_seen
            FROM {self._table} WHERE user_id = ? AND entry_key = ?
            """,
            (user_id, entry_id),
        ).fetchone()
        if row is None:
            return None
        return _Row(
            width=int(row["width"]),
            height=int(row["height"]),
            preview=str(row["preview"]),
            used_at=int(row["used_at"]),
            removed_at=int(row["removed_at"]),
            used_seen=_load_seen(str(row["used_seen"])),
            removed_seen=_load_seen(str(row["removed_seen"])),
        )

    def _save_row(
        self, conn: sqlite3.Connection, user_id: int, entry_id: str, row: _Row, now_ms: int
    ) -> None:
        conn.execute(
            f"""
            INSERT INTO {self._table} (
                user_id, entry_key, width, height, preview, used_at, removed_at,
                used_seen, removed_seen, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, entry_key) DO UPDATE SET
                width = excluded.width,
                height = excluded.height,
                preview = excluded.preview,
                used_at = excluded.used_at,
                removed_at = excluded.removed_at,
                used_seen = excluded.used_seen,
                removed_seen = excluded.removed_seen,
                updated_at = excluded.updated_at
            """,
            (
                user_id,
                entry_id,
                row.width,
                row.height,
                row.preview,
                row.used_at,
                row.removed_at,
                json.dumps(row.used_seen),
                json.dumps(row.removed_seen),
                now_ms,
            ),
        )

    def _upsert_use(
        self, conn: sqlite3.Connection, user_id: int, use: RecentSticker, now_ms: int
    ) -> None:
        row = self._load_row(conn, user_id, use.entry_id) or _Row()
        raw = use.used_at
        # 同一操作重试（原始时间戳已处理过）：沿用首次生效时间，不再按本次接收时刻重新截断
        if raw in row.used_seen:
            return
        used_at = max(0, min(raw, now_ms))
        if used_at > row.used_at:
            row.used_at = used_at
            if use.entry_id.startswith(NATIVE_PREFIX):
                # 尺寸与预览只在本次使用更新、且有值时覆盖
                row.width = _dimension(use.width) or row.width
                row.height = _dimension(use.height) or row.height
                row.preview = _safe_preview(use.preview) or row.preview
        row.used_seen = _remember(row.used_seen, raw)
        self._save_row(conn, user_id, use.entry_id, row, now_ms)

    def _upsert_removal(
        self, conn: sqlite3.Connection, user_id: int, removal: RecentRemoval, now_ms: int
    ) -> None:
        row = self._load_row(conn, user_id, removal.entry_id) or _Row()
        raw = removal.removed_at
        if raw in row.removed_seen:
            return
        row.removed_at = max(row.removed_at, max(0, min(raw, now_ms)))
        row.removed_seen = _remember(row.removed_seen, raw)
        self._save_row(conn, user_id, removal.entry_id, row, now_ms)

    def _prune(self, conn: sqlite3.Connection, user_id: int, now_ms: int) -> None:
        # 超出上限的旧可见记录直接删除：即使旧缓存再次上报，它也排不进前 RECENT_MAX 条
        conn.execute(
            f"""
            DELETE FROM {self._table}
            WHERE user_id = ? AND used_at > removed_at AND NOT {_IS_PACK_ROW} AND entry_key NOT IN (
                SELECT entry_key FROM {self._table}
                WHERE user_id = ? AND used_at > removed_at AND NOT {_IS_PACK_ROW}
                ORDER BY used_at DESC, entry_key
                LIMIT ?
            )
            """,
            (user_id, user_id, self._max_entries),
        )
        conn.execute(
            f"""
            DELETE FROM {self._table}
            WHERE user_id = ? AND used_at <= removed_at AND NOT {_IS_PACK_ROW} AND (
                removed_at < ? OR entry_key NOT IN (
                    SELECT entry_key FROM {self._table}
                    WHERE user_id = ? AND used_at <= removed_at AND NOT {_IS_PACK_ROW}
                    ORDER BY removed_at DESC, entry_key
                    LIMIT ?
                )
            )
            """,
            (user_id, now_ms - TOMBSTONE_TTL_MS, user_id, TOMBSTONE_MAX),
        )
        # 贴纸包记录只保留最近发送的 PACK_USE_MAX 个
        conn.execute(
            f"""
            DELETE FROM {self._table}
            WHERE user_id = ? AND {_IS_PACK_ROW} AND entry_key NOT IN (
                SELECT entry_key FROM {self._table}
                WHERE user_id = ? AND {_IS_PACK_ROW}
                ORDER BY used_at DESC, entry_key
                LIMIT ?
            )
            """,
            (user_id, user_id, PACK_USE_MAX),
        )

    def _select_packs(self, conn: sqlite3.Connection, user_id: int) -> list[PackUse]:
        rows = conn.execute(
            f"""
            SELECT entry_key, used_at FROM {self._table}
            WHERE user_id = ? AND used_at > 0 AND {_IS_PACK_ROW}
            ORDER BY used_at DESC, entry_key
            LIMIT ?
            """,
            (user_id, PACK_USE_MAX),
        ).fetchall()
        return [PackUse(pack_id=str(row["entry_key"]), used_at=int(row["used_at"])) for row in rows]

    def _select(self, conn: sqlite3.Connection, user_id: int) -> list[RecentSticker]:
        rows = conn.execute(
            f"""
            SELECT entry_key, used_at, width, height, preview FROM {self._table}
            WHERE user_id = ? AND used_at > removed_at AND NOT {_IS_PACK_ROW}
            ORDER BY used_at DESC, entry_key
            LIMIT ?
            """,
            (user_id, self._max_entries),
        ).fetchall()
        return [
            RecentSticker(
                entry_id=str(row["entry_key"]),
                used_at=int(row["used_at"]),
                width=int(row["width"]),
                height=int(row["height"]),
                preview=str(row["preview"]),
            )
            for row in rows
        ]
