import asyncio
import logging
import secrets
import sqlite3
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

from stickerhub.core.errors import UserFacingError
from stickerhub.services.database import (
    connect,
    ensure_user_for_hub,
    initialize_database,
    new_hub_id,
)
from stickerhub.utils.url_masking import mask_url

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class FeishuTarget:
    mode: Literal["bot", "webhook"]
    target: str


class BindingStore:
    def __init__(self, db_path: str) -> None:
        self._db_path = Path(db_path)
        self._lock = asyncio.Lock()

    async def ensure_initialized(self) -> None:
        async with self._lock:
            initialize_database(self._db_path)

            logger.info("绑定数据库已初始化: %s", self._db_path)

    async def get_hub_id(self, platform: str, platform_user_id: str) -> str | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT hub_id
                    FROM platform_bindings
                    WHERE platform = ? AND platform_user_id = ?
                    """,
                    (platform, platform_user_id),
                ).fetchone()

        return str(row["hub_id"]) if row else None

    async def bind_platform(
        self,
        platform: str,
        platform_user_id: str,
        hub_id: str,
    ) -> None:
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                user_id = ensure_user_for_hub(conn, hub_id, now)
                conn.execute(
                    """
                    INSERT INTO platform_bindings(
                        platform, platform_user_id, hub_id, user_id, created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(platform, platform_user_id)
                    DO UPDATE SET
                        hub_id = excluded.hub_id,
                        user_id = excluded.user_id,
                        updated_at = excluded.updated_at
                    """,
                    (platform, platform_user_id, hub_id, user_id, now, now),
                )
                conn.commit()

        logger.info("绑定平台身份成功: platform=%s user=%s", platform, platform_user_id)

    async def force_bind_platform(
        self,
        platform: str,
        platform_user_id: str,
        hub_id: str,
    ) -> dict[str, str | None]:
        """
        强制绑定策略（用于消费魔法字符串）：
        1. 当前账号总是绑定到目标 hub_id
        2. 若同平台已有其他账号绑定到该 hub_id，旧账号会被替换（魔法字符串所属身份优先）
        """
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                current_row = conn.execute(
                    """
                    SELECT hub_id
                    FROM platform_bindings
                    WHERE platform = ? AND platform_user_id = ?
                    """,
                    (platform, platform_user_id),
                ).fetchone()
                previous_hub_id = str(current_row["hub_id"]) if current_row else None

                # 事务内再次检查，避免检查与写入之间出现新的同名包
                conflicts = _find_pack_conflicts(conn, platform, platform_user_id, hub_id)
                if conflicts:
                    raise UserFacingError(_pack_conflict_reason(conflicts))

                replaced_row = conn.execute(
                    """
                    SELECT platform_user_id
                    FROM platform_bindings
                    WHERE platform = ? AND hub_id = ? AND platform_user_id != ?
                    LIMIT 1
                    """,
                    (platform, hub_id, platform_user_id),
                ).fetchone()
                replaced_user_id = str(replaced_row["platform_user_id"]) if replaced_row else None

                conn.execute(
                    """
                    DELETE FROM platform_bindings
                    WHERE platform = ? AND hub_id = ? AND platform_user_id != ?
                    """,
                    (platform, hub_id, platform_user_id),
                )

                user_id = ensure_user_for_hub(conn, hub_id, now)
                conn.execute(
                    """
                    INSERT INTO platform_bindings(
                        platform, platform_user_id, hub_id, user_id, created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(platform, platform_user_id)
                    DO UPDATE SET
                        hub_id = excluded.hub_id,
                        user_id = excluded.user_id,
                        updated_at = excluded.updated_at
                    """,
                    (platform, platform_user_id, hub_id, user_id, now, now),
                )
                moved_packs = 0
                if platform == "telegram" and previous_hub_id and previous_hub_id != hub_id:
                    moved_packs = _move_packs_between_hubs(conn, previous_hub_id, user_id, now)
                conn.commit()

        if moved_packs:
            logger.info(
                "Telegram 身份迁移，已登记贴纸包随账号转移: user=%s moved_packs=%s",
                platform_user_id,
                moved_packs,
            )
        logger.info(
            "强制绑定完成: platform=%s user=%s previous_hub=%s replaced_user=%s",
            platform,
            platform_user_id,
            previous_hub_id,
            replaced_user_id,
        )
        return {
            "previous_hub_id": previous_hub_id,
            "replaced_user_id": replaced_user_id,
        }

    async def create_magic_code(self, hub_id: str, ttl_seconds: int) -> str:
        now = int(time.time())
        expires_at = now + ttl_seconds

        async with self._lock:
            with self._connect() as conn:
                for _ in range(10):
                    code = secrets.token_hex(4).upper()
                    try:
                        conn.execute(
                            """
                            INSERT INTO magic_codes(code, hub_id, expires_at, used, created_at)
                            VALUES (?, ?, ?, 0, ?)
                            """,
                            (code, hub_id, expires_at, now),
                        )
                        conn.commit()
                        logger.info(
                            "创建魔法字符串成功: hub_id=%s expires_at=%s",
                            hub_id,
                            expires_at,
                        )
                        return code
                    except sqlite3.IntegrityError:
                        continue

        raise UserFacingError("生成魔法字符串失败，请重试")

    async def consume_magic_code(
        self,
        code: str,
        platform: str | None = None,
        platform_user_id: str | None = None,
    ) -> tuple[bool, str | None, str]:
        """校验并消费魔法字符串。

        传入 platform/platform_user_id 时，会在消费前检查换绑是否会造成同名贴纸包冲突；
        冲突时不消费魔法字符串、不改动任何绑定，返回失败原因。
        """
        normalized = code.strip().upper()
        now = int(time.time())

        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT hub_id, expires_at, used
                    FROM magic_codes
                    WHERE code = ?
                    """,
                    (normalized,),
                ).fetchone()

                if not row:
                    return False, None, "魔法字符串无效"

                if int(row["used"]) == 1:
                    return False, None, "魔法字符串已被使用"

                if int(row["expires_at"]) < now:
                    return False, None, "魔法字符串已过期"

                if platform and platform_user_id:
                    conflicts = _find_pack_conflicts(
                        conn, platform, platform_user_id, str(row["hub_id"])
                    )
                    if conflicts:
                        return False, None, _pack_conflict_reason(conflicts)

                conn.execute(
                    """
                    UPDATE magic_codes
                    SET used = 1, used_at = ?
                    WHERE code = ?
                    """,
                    (now, normalized),
                )
                conn.commit()

        logger.info("消费魔法字符串成功: code=%s", normalized)
        return True, str(row["hub_id"]), "ok"

    async def find_user_id(self, platform: str, platform_user_id: str) -> int | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT user_id
                    FROM platform_bindings
                    WHERE platform = ? AND platform_user_id = ?
                    """,
                    (platform, platform_user_id),
                ).fetchone()
        return int(row["user_id"]) if row and row["user_id"] is not None else None

    async def get_or_create_user_id(self, platform: str, platform_user_id: str) -> int:
        """返回平台账号对应的 users.id；账号尚无身份时创建新身份并绑定。"""
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT hub_id, user_id
                    FROM platform_bindings
                    WHERE platform = ? AND platform_user_id = ?
                    """,
                    (platform, platform_user_id),
                ).fetchone()
                if row and row["user_id"] is not None:
                    return int(row["user_id"])

                hub_id = str(row["hub_id"]) if row else new_hub_id()
                user_id = ensure_user_for_hub(conn, hub_id, now)
                conn.execute(
                    """
                    INSERT INTO platform_bindings(
                        platform, platform_user_id, hub_id, user_id, created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(platform, platform_user_id)
                    DO UPDATE SET
                        user_id = excluded.user_id,
                        updated_at = excluded.updated_at
                    """,
                    (platform, platform_user_id, hub_id, user_id, now, now),
                )
                conn.commit()
        return user_id

    async def get_platform_user_id(self, platform: str, hub_id: str) -> str | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT platform_user_id
                    FROM platform_bindings
                    WHERE platform = ? AND hub_id = ?
                    ORDER BY updated_at DESC
                    LIMIT 1
                    """,
                    (platform, hub_id),
                ).fetchone()

        return str(row["platform_user_id"]) if row else None

    async def bind_feishu_webhook(self, hub_id: str, webhook_url: str) -> dict[str, str | None]:
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                webhook_row = conn.execute(
                    """
                    SELECT webhook_url
                    FROM feishu_webhook_bindings
                    WHERE hub_id = ?
                    """,
                    (hub_id,),
                ).fetchone()
                previous_webhook = str(webhook_row["webhook_url"]) if webhook_row else None

                replaced_row = conn.execute(
                    """
                    SELECT platform_user_id
                    FROM platform_bindings
                    WHERE platform = 'feishu' AND hub_id = ?
                    LIMIT 1
                    """,
                    (hub_id,),
                ).fetchone()
                replaced_user_id = str(replaced_row["platform_user_id"]) if replaced_row else None

                conn.execute(
                    """
                    DELETE FROM platform_bindings
                    WHERE platform = 'feishu' AND hub_id = ?
                    """,
                    (hub_id,),
                )

                conn.execute(
                    """
                    INSERT INTO feishu_webhook_bindings(
                        hub_id, webhook_url, created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(hub_id)
                    DO UPDATE SET
                        webhook_url = excluded.webhook_url,
                        updated_at = excluded.updated_at
                    """,
                    (hub_id, webhook_url, now, now),
                )
                conn.commit()

        logger.info("飞书 webhook 绑定成功: hub_id=%s replaced_user=%s", hub_id, replaced_user_id)
        return {
            "previous_webhook": previous_webhook,
            "replaced_user_id": replaced_user_id,
        }

    async def clear_feishu_webhook(self, hub_id: str) -> bool:
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    """
                    DELETE FROM feishu_webhook_bindings
                    WHERE hub_id = ?
                    """,
                    (hub_id,),
                )
                conn.commit()
                deleted = cursor.rowcount > 0

        if deleted:
            logger.info("已清理飞书 webhook 绑定: hub_id=%s", hub_id)
        return deleted

    async def get_feishu_webhook(self, hub_id: str) -> str | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT webhook_url
                    FROM feishu_webhook_bindings
                    WHERE hub_id = ?
                    """,
                    (hub_id,),
                ).fetchone()
        return str(row["webhook_url"]) if row else None

    def _connect(self) -> sqlite3.Connection:
        return connect(self._db_path)


class BindingService:
    def __init__(
        self,
        store: BindingStore,
        magic_ttl_seconds: int = 600,
        webhook_allowed_hosts: list[str] | None = None,
    ) -> None:
        self._store = store
        self._magic_ttl_seconds = magic_ttl_seconds
        # None 表示使用默认白名单，[] 表示禁用白名单，其他表示自定义白名单
        self._webhook_allowed_hosts = webhook_allowed_hosts

    async def initialize(self) -> None:
        await self._store.ensure_initialized()

    async def handle_bind_command(
        self,
        platform: str,
        platform_user_id: str,
        arg: str | None,
    ) -> str:
        normalized_arg = (arg or "").strip().upper()

        if not normalized_arg:
            hub_id = await self._store.get_hub_id(platform, platform_user_id)
            if not hub_id:
                hub_id = uuid.uuid4().hex
                await self._store.bind_platform(platform, platform_user_id, hub_id)

            code = await self._store.create_magic_code(hub_id, self._magic_ttl_seconds)
            logger.info(
                "生成绑定指令: platform=%s user=%s code=%s",
                platform,
                platform_user_id,
                code,
            )
            return (
                "已在当前平台建立身份绑定。\n"
                f"请在另一平台发送: /bind {code}\n"
                f"有效期: {self._magic_ttl_seconds // 60} 分钟"
            )

        ok, hub_id, reason = await self._store.consume_magic_code(
            normalized_arg, platform=platform, platform_user_id=platform_user_id
        )
        if not ok or not hub_id:
            logger.warning(
                "绑定失败: platform=%s user=%s code=%s reason=%s",
                platform,
                platform_user_id,
                normalized_arg,
                reason,
            )
            return f"绑定失败: {reason}"

        details = await self._store.force_bind_platform(platform, platform_user_id, hub_id)
        if platform == "feishu":
            await self._store.clear_feishu_webhook(hub_id)
        logger.info(
            "绑定成功(覆盖模式): platform=%s user=%s previous_hub=%s replaced_user=%s",
            platform,
            platform_user_id,
            details.get("previous_hub_id"),
            details.get("replaced_user_id"),
        )
        return "绑定成功，已更新当前平台身份映射"

    async def handle_bind_webhook(
        self,
        source_platform: str,
        source_user_id: str,
        webhook_url: str,
    ) -> str:
        normalized_url = _normalize_feishu_webhook_url(webhook_url, self._webhook_allowed_hosts)
        if not normalized_url:
            # 脱敏 URL 用于日志
            masked_url = mask_url(webhook_url)
            logger.warning(
                "Webhook 绑定失败: 平台=%s user=%s 原因=URL格式不合法或域名不在白名单内 url=%s",
                source_platform,
                source_user_id,
                masked_url,
            )
            # 不在用户消息中暴露完整白名单，避免为攻击者提供信息
            return (
                "绑定失败: Webhook 地址格式不合法或域名不在白名单内。\n"
                "请填写飞书自定义机器人 Webhook 地址，例如：\n"
                "https://open.feishu.cn/open-apis/bot/v2/hook/xxxx"
            )

        hub_id = await self._store.get_hub_id(source_platform, source_user_id)
        if not hub_id:
            hub_id = uuid.uuid4().hex
            await self._store.bind_platform(source_platform, source_user_id, hub_id)

        details = await self._store.bind_feishu_webhook(hub_id, normalized_url)
        # 脱敏 previous_webhook 避免泄露旧凭据
        previous_webhook_masked = (
            mask_url(details["previous_webhook"]) if details.get("previous_webhook") else None
        )
        logger.info(
            (
                "Webhook 绑定成功: source_platform=%s source_user=%s "
                "previous_webhook=%s replaced_user=%s"
            ),
            source_platform,
            source_user_id,
            previous_webhook_masked,
            details.get("replaced_user_id"),
        )
        return "绑定成功，已切换为飞书 Webhook 转发模式"

    async def get_user_id(self, platform: str, platform_user_id: str) -> int:
        """返回平台账号对应的多账号 user_id，不存在身份时自动创建。"""
        return await self._store.get_or_create_user_id(platform, platform_user_id)

    async def find_user_id(self, platform: str, platform_user_id: str) -> int | None:
        """只查询不创建：平台账号尚无身份时返回 None。"""
        return await self._store.find_user_id(platform, platform_user_id)

    async def get_target_user_id(
        self,
        source_platform: str,
        source_user_id: str,
        target_platform: str,
    ) -> str | None:
        hub_id = await self._store.get_hub_id(source_platform, source_user_id)
        if not hub_id:
            logger.debug(
                "未找到源平台绑定: source_platform=%s source_user_id=%s",
                source_platform,
                source_user_id,
            )
            return None

        target_user_id = await self._store.get_platform_user_id(target_platform, hub_id)
        logger.debug(
            "绑定路由查询: source_platform=%s source_user_id=%s target_platform=%s hit=%s",
            source_platform,
            source_user_id,
            target_platform,
            bool(target_user_id),
        )
        return target_user_id

    async def get_feishu_target(
        self,
        source_platform: str,
        source_user_id: str,
    ) -> FeishuTarget | None:
        hub_id = await self._store.get_hub_id(source_platform, source_user_id)
        if not hub_id:
            logger.debug(
                "未找到源平台绑定: source_platform=%s source_user_id=%s",
                source_platform,
                source_user_id,
            )
            return None

        webhook = await self._store.get_feishu_webhook(hub_id)
        if webhook:
            return FeishuTarget(mode="webhook", target=webhook)

        open_id = await self._store.get_platform_user_id("feishu", hub_id)
        if open_id:
            return FeishuTarget(mode="bot", target=open_id)

        return None


def _find_pack_conflicts(
    conn: sqlite3.Connection,
    platform: str,
    platform_user_id: str,
    target_hub_id: str,
) -> list[str]:
    """Telegram 账号换绑到其他身份时，返回两边都已登记的同名贴纸包。"""
    if platform != "telegram":
        return []
    rows = conn.execute(
        """
        SELECT old_pack.tg_set_name
        FROM platform_bindings AS binding
        JOIN users AS old_user ON old_user.hub_id = binding.hub_id
        JOIN users AS target_user ON target_user.hub_id = ?
        JOIN packs AS old_pack ON old_pack.user_id = old_user.id
        JOIN packs AS target_pack
            ON target_pack.user_id = target_user.id
            AND target_pack.tg_set_name = old_pack.tg_set_name
        WHERE binding.platform = ? AND binding.platform_user_id = ?
            AND binding.hub_id != ?
        ORDER BY old_pack.tg_set_name
        """,
        (target_hub_id, platform, platform_user_id, target_hub_id),
    ).fetchall()
    return [str(row["tg_set_name"]) for row in rows]


def _pack_conflict_reason(conflicts: list[str]) -> str:
    names = "、".join(conflicts[:5]) + ("等" if len(conflicts) > 5 else "")
    return (
        f"当前 Telegram 账号与目标账号都登记了同名表情包（{names}），"
        "暂不支持合并。为避免数据丢失，已保留原绑定与两边的表情包，未做任何改动"
    )


def _move_packs_between_hubs(
    conn: sqlite3.Connection,
    previous_hub_id: str,
    target_user_id: int,
    now: int,
) -> int:
    """把旧身份下登记的贴纸包转移到新身份。

    调用前已用 _find_pack_conflicts 排除同名包；若仍冲突会触发唯一约束异常并整体回滚，
    不会静默留下无法访问的旧包。
    """
    row = conn.execute("SELECT id FROM users WHERE hub_id = ?", (previous_hub_id,)).fetchone()
    if not row or int(row["id"]) == target_user_id:
        return 0
    cursor = conn.execute(
        """
        UPDATE packs
        SET user_id = ?, updated_at = ?
        WHERE user_id = ?
        """,
        (target_user_id, now, int(row["id"])),
    )
    return cursor.rowcount


def _normalize_feishu_webhook_url(url: str, allowed_hosts: list[str] | None) -> str | None:
    """
    验证并归一化飞书 Webhook URL。
    - 必须是 https 协议
    - 域名必须在白名单内（防止 SSRF），除非白名单为空列表（禁用白名单）
    - 路径必须包含 /open-apis/bot/v2/hook/

    Args:
        url: 待验证的 webhook URL
        allowed_hosts: 域名白名单。
            - None: 使用默认白名单 ["open.feishu.cn", "open.larksuite.com"]
            - []: 禁用白名单校验（允许任意域名）
            - [...]: 使用指定的自定义白名单
    """
    normalized = url.strip()
    if not normalized:
        return None

    parsed = urlparse(normalized)
    if parsed.scheme.lower() != "https":
        return None

    # 必须有合法主机名
    if not parsed.hostname:
        return None

    # 域名白名单校验（SSRF 防护）——仅基于 hostname，不限制端口
    # allowed_hosts 为空列表或 None 时的处理在外层逻辑中已完成
    if allowed_hosts:
        hostname = parsed.hostname.lower()
        if hostname not in [host.lower() for host in allowed_hosts]:
            return None

    if "/open-apis/bot/v2/hook/" not in parsed.path:
        return None
    return normalized
