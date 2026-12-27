"""贴纸包与贴纸条目的 SQLite 持久化。"""

import asyncio
import sqlite3
import time
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from stickerhub.core.models import PackSummary
from stickerhub.services.database import connect, initialize_database


@dataclass(slots=True)
class PackItemRecord:
    tg_file_unique_id: str
    tg_file_id: str
    emoji: str
    position: int
    file_path: str | None
    mime_type: str | None
    file_size: int | None
    width: int | None
    height: int | None
    is_animated: bool
    feishu_image_key: str | None
    is_disabled: bool = False
    is_removed: bool = False


class PackStore:
    def __init__(self, db_path: str) -> None:
        self._db_path = Path(db_path)
        self._lock = asyncio.Lock()

    async def ensure_initialized(self) -> None:
        async with self._lock:
            initialize_database(self._db_path)

    async def upsert_pack(self, user_id: int, set_name: str, title: str) -> tuple[int, bool]:
        """登记贴纸包（已存在时只刷新来源标题），返回 (pack_id, 是否新建)。"""
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT id FROM packs WHERE user_id = ? AND tg_set_name = ?",
                    (user_id, set_name),
                ).fetchone()
                if row:
                    conn.execute(
                        "UPDATE packs SET tg_title = ?, updated_at = ? WHERE id = ?",
                        (title, now, int(row["id"])),
                    )
                    conn.commit()
                    return int(row["id"]), False

                next_order = conn.execute(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM packs WHERE user_id = ?",
                    (user_id,),
                ).fetchone()[0]
                cursor = conn.execute(
                    """
                    INSERT INTO packs (
                        user_id, tg_set_name, tg_title, sort_order, is_enabled,
                        created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, 1, ?, ?)
                    """,
                    (user_id, set_name, title, int(next_order), now, now),
                )
                conn.commit()
                return int(cursor.lastrowid or 0), True

    async def get_items(self, pack_id: int) -> dict[str, PackItemRecord]:
        async with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT * FROM pack_items WHERE pack_id = ?",
                    (pack_id,),
                ).fetchall()
        return {str(row["tg_file_unique_id"]): _row_to_item(row) for row in rows}

    async def upsert_item(self, pack_id: int, item: PackItemRecord) -> None:
        """写入贴纸条目；用户维护的 is_disabled 在更新时保持不变。"""
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO pack_items (
                        pack_id, tg_file_unique_id, tg_file_id, emoji, position,
                        file_path, mime_type, file_size, width, height, is_animated,
                        feishu_image_key, is_disabled, is_removed, created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(pack_id, tg_file_unique_id) DO UPDATE SET
                        tg_file_id = excluded.tg_file_id,
                        emoji = excluded.emoji,
                        position = excluded.position,
                        file_path = excluded.file_path,
                        mime_type = excluded.mime_type,
                        file_size = excluded.file_size,
                        width = excluded.width,
                        height = excluded.height,
                        is_animated = excluded.is_animated,
                        feishu_image_key = excluded.feishu_image_key,
                        is_removed = excluded.is_removed,
                        updated_at = excluded.updated_at
                    """,
                    (
                        pack_id,
                        item.tg_file_unique_id,
                        item.tg_file_id,
                        item.emoji,
                        item.position,
                        item.file_path,
                        item.mime_type,
                        item.file_size,
                        item.width,
                        item.height,
                        int(item.is_animated),
                        item.feishu_image_key,
                        int(item.is_disabled),
                        int(item.is_removed),
                        now,
                        now,
                    ),
                )
                conn.commit()

    async def mark_removed_except(self, pack_id: int, keep_unique_ids: Iterable[str]) -> int:
        """把来源包中已不存在的条目标记为移除（保留记录与本地素材），返回新标记数量。"""
        keep = set(keep_unique_ids)
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT tg_file_unique_id FROM pack_items WHERE pack_id = ? AND is_removed = 0",
                    (pack_id,),
                ).fetchall()
                to_remove = [
                    str(row["tg_file_unique_id"])
                    for row in rows
                    if str(row["tg_file_unique_id"]) not in keep
                ]
                conn.executemany(
                    """
                    UPDATE pack_items SET is_removed = 1, updated_at = ?
                    WHERE pack_id = ? AND tg_file_unique_id = ?
                    """,
                    [(now, pack_id, unique_id) for unique_id in to_remove],
                )
                conn.commit()
        return len(to_remove)

    async def finish_sync(self, pack_id: int, status: str) -> None:
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    UPDATE packs
                    SET last_sync_status = ?, last_synced_at = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (status, now, now, pack_id),
                )
                conn.commit()

    async def list_packs(self, user_id: int) -> list[PackSummary]:
        async with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    f"{_SUMMARY_SELECT} WHERE p.user_id = ? GROUP BY p.id "
                    "ORDER BY p.sort_order, p.id",
                    (user_id,),
                ).fetchall()
        return [_row_to_summary(row) for row in rows]

    async def get_pack(self, user_id: int, pack_id: int) -> PackSummary | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    f"{_SUMMARY_SELECT} WHERE p.user_id = ? AND p.id = ? GROUP BY p.id",
                    (user_id, pack_id),
                ).fetchone()
        return _row_to_summary(row) if row else None

    async def find_pack_by_set_name(self, user_id: int, set_name: str) -> PackSummary | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    f"{_SUMMARY_SELECT} WHERE p.user_id = ? AND p.tg_set_name = ? GROUP BY p.id",
                    (user_id, set_name),
                ).fetchone()
        return _row_to_summary(row) if row else None

    def _connect(self) -> sqlite3.Connection:
        return connect(self._db_path)


_SUMMARY_SELECT = """
SELECT
    p.id, p.tg_set_name, p.tg_title, p.display_name, p.is_enabled,
    p.last_sync_status, p.last_synced_at,
    COUNT(i.id) AS item_count
FROM packs AS p
LEFT JOIN pack_items AS i ON i.pack_id = p.id AND i.is_removed = 0
"""


def _row_to_summary(row: sqlite3.Row) -> PackSummary:
    return PackSummary(
        pack_id=int(row["id"]),
        set_name=str(row["tg_set_name"]),
        title=str(row["tg_title"]),
        display_name=row["display_name"],
        item_count=int(row["item_count"]),
        is_enabled=bool(row["is_enabled"]),
        last_sync_status=row["last_sync_status"],
        last_synced_at=row["last_synced_at"],
    )


def _row_to_item(row: sqlite3.Row) -> PackItemRecord:
    return PackItemRecord(
        tg_file_unique_id=str(row["tg_file_unique_id"]),
        tg_file_id=str(row["tg_file_id"]),
        emoji=str(row["emoji"]),
        position=int(row["position"]),
        file_path=row["file_path"],
        mime_type=row["mime_type"],
        file_size=row["file_size"],
        width=row["width"],
        height=row["height"],
        is_animated=bool(row["is_animated"]),
        feishu_image_key=row["feishu_image_key"],
        is_disabled=bool(row["is_disabled"]),
        is_removed=bool(row["is_removed"]),
    )
