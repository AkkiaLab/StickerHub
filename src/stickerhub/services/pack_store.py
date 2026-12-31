"""贴纸包与贴纸条目的 SQLite 持久化。"""

import asyncio
import sqlite3
import time
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from stickerhub.core.models import MediaFile, PackDetail, PackItemView, PackSummary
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
            with self._connect() as conn:
                # 进程重启会中断进行中的 Web 重新同步任务，避免状态永远停在 running
                conn.execute(
                    "UPDATE packs SET last_sync_status = 'interrupted' "
                    "WHERE last_sync_status = 'running'"
                )
                conn.commit()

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
        """写入贴纸条目；用户维护的 is_disabled 在更新时保持不变。

        已有条目的 feishu_image_key 以数据库当前值为准，同步只能填补空缺：侧边栏可能在同步
        进行中上报或覆盖了 key，同步开始时读到的旧值（或后台补传的结果）不能把它改回去。
        需要覆盖 key 时走 set_item_feishu_key。
        """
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
                        feishu_image_key = COALESCE(
                            pack_items.feishu_image_key, excluded.feishu_image_key
                        ),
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

    async def get_pack_detail(
        self, user_id: int, pack_id: int, include_disabled: bool = True
    ) -> PackDetail | None:
        """获取包详情与条目（不含来源包已移除的条目），不属于该账号时返回 None。"""
        summary = await self.get_pack(user_id, pack_id)
        if summary is None:
            return None
        items = await self._list_item_views(pack_id, include_disabled)
        return PackDetail(summary=summary, items=items)

    async def list_enabled_pack_details(self, user_id: int) -> list[PackDetail]:
        """飞书侧边栏同步用：启用的包及其未屏蔽、未移除且有本地素材的条目。"""
        details: list[PackDetail] = []
        for summary in await self.list_packs(user_id):
            if not summary.is_enabled:
                continue
            items = await self._list_item_views(summary.pack_id, include_disabled=False)
            details.append(PackDetail(summary=summary, items=[i for i in items if i.has_file]))
        return details

    async def update_pack(
        self,
        user_id: int,
        pack_id: int,
        is_enabled: bool | None = None,
        display_name: str | None = None,
        clear_display_name: bool = False,
    ) -> bool:
        assignments: list[str] = []
        params: list[object] = []
        if is_enabled is not None:
            assignments.append("is_enabled = ?")
            params.append(int(is_enabled))
        if clear_display_name:
            assignments.append("display_name = NULL")
        elif display_name is not None:
            assignments.append("display_name = ?")
            params.append(display_name)
        now = int(time.time())
        assignments.append("updated_at = ?")
        params.append(now)
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    f"UPDATE packs SET {', '.join(assignments)} WHERE id = ? AND user_id = ?",
                    (*params, pack_id, user_id),
                )
                conn.commit()
        return cursor.rowcount > 0

    async def reorder_packs(self, user_id: int, pack_ids: list[int]) -> bool:
        """按给定顺序重排账号的全部贴纸包；列表须恰好包含账号名下全部包，否则不改动。"""
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                owned = {
                    int(row["id"])
                    for row in conn.execute(
                        "SELECT id FROM packs WHERE user_id = ?", (user_id,)
                    ).fetchall()
                }
                if len(pack_ids) != len(owned) or set(pack_ids) != owned:
                    return False
                conn.executemany(
                    "UPDATE packs SET sort_order = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                    [(index, now, pack_id, user_id) for index, pack_id in enumerate(pack_ids)],
                )
                conn.commit()
        return True

    async def delete_pack(self, user_id: int, pack_id: int) -> list[str] | None:
        """删除贴纸包及条目，返回需清理的本地素材相对路径；不属于该账号时返回 None。"""
        async with self._lock:
            with self._connect() as conn:
                owned = conn.execute(
                    "SELECT 1 FROM packs WHERE id = ? AND user_id = ?", (pack_id, user_id)
                ).fetchone()
                if not owned:
                    return None
                paths = [
                    str(row["file_path"])
                    for row in conn.execute(
                        "SELECT file_path FROM pack_items WHERE pack_id = ? "
                        "AND file_path IS NOT NULL",
                        (pack_id,),
                    ).fetchall()
                ]
                conn.execute("DELETE FROM pack_items WHERE pack_id = ?", (pack_id,))
                conn.execute("DELETE FROM packs WHERE id = ? AND user_id = ?", (pack_id, user_id))
                conn.commit()
        return paths

    async def set_item_disabled(
        self, user_id: int, pack_id: int, item_id: int, is_disabled: bool
    ) -> bool:
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    """
                    UPDATE pack_items SET is_disabled = ?, updated_at = ?
                    WHERE id = ? AND pack_id = ?
                        AND pack_id IN (SELECT id FROM packs WHERE user_id = ?)
                    """,
                    (int(is_disabled), now, item_id, pack_id, user_id),
                )
                conn.commit()
        return cursor.rowcount > 0

    async def set_item_feishu_key(self, user_id: int, item_id: int, image_key: str) -> bool:
        """缓存侧边栏上传得到的飞书 key；只更新账号名下、侧边栏可见（启用包内未屏蔽未移除）的条目。"""
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    """
                    UPDATE pack_items SET feishu_image_key = ?, updated_at = ?
                    WHERE id = ? AND is_removed = 0 AND is_disabled = 0
                        AND file_path IS NOT NULL
                        AND pack_id IN (SELECT id FROM packs WHERE user_id = ? AND is_enabled = 1)
                    """,
                    (image_key, now, item_id, user_id),
                )
                conn.commit()
        return cursor.rowcount > 0

    async def get_item_media(self, user_id: int, item_id: int) -> MediaFile | None:
        """返回账号名下条目的本地素材（来源包已移除的条目不提供）。"""
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT i.file_path, i.mime_type FROM pack_items AS i
                    JOIN packs AS p ON p.id = i.pack_id
                    WHERE i.id = ? AND p.user_id = ? AND i.is_removed = 0
                        AND i.file_path IS NOT NULL
                    """,
                    (item_id, user_id),
                ).fetchone()
        if not row:
            return None
        return MediaFile(
            path=str(row["file_path"]),
            mime_type=str(row["mime_type"] or "application/octet-stream"),
        )

    async def set_sync_status(self, user_id: int, pack_id: int, status: str) -> None:
        async with self._lock:
            with self._connect() as conn:
                conn.execute(
                    "UPDATE packs SET last_sync_status = ? WHERE id = ? AND user_id = ?",
                    (status, pack_id, user_id),
                )
                conn.commit()

    async def _list_item_views(self, pack_id: int, include_disabled: bool) -> list[PackItemView]:
        query = "SELECT * FROM pack_items WHERE pack_id = ? AND is_removed = 0"
        if not include_disabled:
            query += " AND is_disabled = 0"
        query += " ORDER BY position, id"
        async with self._lock:
            with self._connect() as conn:
                rows = conn.execute(query, (pack_id,)).fetchall()
        return [_row_to_item_view(row) for row in rows]

    def _connect(self) -> sqlite3.Connection:
        return connect(self._db_path)


_SUMMARY_SELECT = """
SELECT
    p.id, p.tg_set_name, p.tg_title, p.display_name, p.is_enabled,
    p.last_sync_status, p.last_synced_at, p.sort_order,
    COUNT(i.id) AS item_count,
    (
        SELECT c.id FROM pack_items AS c
        WHERE c.pack_id = p.id AND c.is_removed = 0 AND c.is_disabled = 0
            AND c.file_path IS NOT NULL
        ORDER BY c.position, c.id LIMIT 1
    ) AS cover_item_id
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
        sort_order=int(row["sort_order"]),
        cover_item_id=row["cover_item_id"],
    )


def _row_to_item_view(row: sqlite3.Row) -> PackItemView:
    return PackItemView(
        item_id=int(row["id"]),
        emoji=str(row["emoji"]),
        position=int(row["position"]),
        mime_type=row["mime_type"],
        width=row["width"],
        height=row["height"],
        is_animated=bool(row["is_animated"]),
        feishu_image_key=row["feishu_image_key"],
        is_disabled=bool(row["is_disabled"]),
        has_file=bool(row["file_path"]),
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
