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
from stickerhub.services.auth import is_web_bind_code
from stickerhub.services.database import (
    connect,
    ensure_user_for_hub,
    initialize_database,
    new_hub_id,
)
from stickerhub.utils.tokens import hash_token
from stickerhub.utils.url_masking import mask_url

logger = logging.getLogger(__name__)

WEB_ACCOUNT_REBIND_REASON = (
    "当前账号已关联 Web 账号，不能再通过魔法字符串换绑到其他身份。"
    "如需绑定飞书，请在当前平台发送 /bind 生成魔法字符串，再到飞书执行 /bind <code>"
)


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

                if previous_hub_id and previous_hub_id != hub_id:
                    if _is_web_account_hub(conn, previous_hub_id):
                        raise UserFacingError(WEB_ACCOUNT_REBIND_REASON)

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
                    current_hub = _get_hub_id(conn, platform, platform_user_id)
                    if (
                        current_hub
                        and current_hub != str(row["hub_id"])
                        and _is_web_account_hub(conn, current_hub)
                    ):
                        return False, None, WEB_ACCOUNT_REBIND_REASON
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

    async def consume_web_bind_code(self, code: str, platform: str, platform_user_id: str) -> str:
        """消费 Web 绑定码，把当前平台账号（连同其原有身份下的绑定与贴纸包）并入 Web 账号。

        失败时不消费绑定码、不改动任何数据，并抛出 UserFacingError 说明原因。
        """
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                code_row = conn.execute(
                    """
                    SELECT c.user_id, c.expires_at, c.used_at, u.hub_id
                    FROM web_bind_codes AS c
                    JOIN users AS u ON u.id = c.user_id
                    WHERE c.code_hash = ? AND u.is_active = 1 AND u.username IS NOT NULL
                    """,
                    (hash_token(code.strip().upper()),),
                ).fetchone()
                if not code_row:
                    raise UserFacingError("绑定码无效")
                if code_row["used_at"] is not None:
                    raise UserFacingError("绑定码已被使用")
                if int(code_row["expires_at"]) < now:
                    raise UserFacingError("绑定码已过期")

                web_user_id = int(code_row["user_id"])
                web_hub_id = str(code_row["hub_id"])
                current_hub = _get_hub_id(conn, platform, platform_user_id)
                if current_hub == web_hub_id:
                    _mark_web_bind_code_used(conn, code, now)
                    conn.commit()
                    return "当前账号已绑定该 Web 账号，无需重复绑定"

                other = conn.execute(
                    """
                    SELECT platform_user_id FROM platform_bindings
                    WHERE platform = ? AND hub_id = ?
                    LIMIT 1
                    """,
                    (platform, web_hub_id),
                ).fetchone()
                if other:
                    raise UserFacingError(
                        "该 Web 账号已绑定其他账号，请先在 Web 控制台解除绑定后再试"
                    )

                if current_hub is None:
                    conn.execute(
                        """
                        INSERT INTO platform_bindings(
                            platform, platform_user_id, hub_id, user_id, created_at, updated_at
                        )
                        VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (platform, platform_user_id, web_hub_id, web_user_id, now, now),
                    )
                    moved_packs = 0
                else:
                    if _is_web_account_hub(conn, current_hub):
                        raise UserFacingError(
                            "当前账号已绑定其他 Web 账号，请先在原 Web 账号中解除绑定"
                        )
                    conflicts = _find_pack_conflicts(conn, platform, platform_user_id, web_hub_id)
                    if conflicts:
                        raise UserFacingError(_pack_conflict_reason(conflicts))
                    moved_packs = _merge_hub_into(
                        conn, current_hub, web_hub_id, web_user_id, platform, now
                    )

                _mark_web_bind_code_used(conn, code, now)
                conn.commit()

        logger.info(
            "Web 账号绑定成功: platform=%s user=%s web_user_id=%s moved_packs=%s",
            platform,
            platform_user_id,
            web_user_id,
            moved_packs,
        )
        return "绑定成功，当前账号已关联 Web 账号"

    async def get_platform_user_id_for_user(self, user_id: int, platform: str) -> str | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT b.platform_user_id FROM platform_bindings AS b
                    JOIN users AS u ON u.hub_id = b.hub_id
                    WHERE u.id = ? AND b.platform = ?
                    ORDER BY b.updated_at DESC
                    LIMIT 1
                    """,
                    (user_id, platform),
                ).fetchone()
        return str(row["platform_user_id"]) if row else None

    async def unbind_platform_for_user(self, user_id: int, platform: str) -> bool:
        """解除 Web 账号与指定平台账号的绑定；贴纸包仍归属 Web 账号。"""
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    """
                    DELETE FROM platform_bindings
                    WHERE platform = ?
                        AND hub_id = (SELECT hub_id FROM users WHERE id = ?)
                    """,
                    (platform, user_id),
                )
                conn.commit()
        if cursor.rowcount:
            logger.info("已解除平台绑定: platform=%s user_id=%s", platform, user_id)
        return cursor.rowcount > 0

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

        if is_web_bind_code(normalized_arg):
            if platform != "telegram":
                return "绑定失败: Web 绑定码仅支持在 Telegram 机器人中使用"
            try:
                return await self._store.consume_web_bind_code(
                    normalized_arg, platform, platform_user_id
                )
            except UserFacingError as exc:
                logger.warning(
                    "Web 绑定失败: platform=%s user=%s reason=%s", platform, platform_user_id, exc
                )
                return f"绑定失败: {exc}"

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

    async def get_platform_user_id_for_user(self, user_id: int, platform: str) -> str | None:
        """查询 Web 账号绑定的平台账号 ID，未绑定时返回 None。"""
        return await self._store.get_platform_user_id_for_user(user_id, platform)

    async def unbind_platform_for_user(self, user_id: int, platform: str) -> bool:
        return await self._store.unbind_platform_for_user(user_id, platform)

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


def _get_hub_id(conn: sqlite3.Connection, platform: str, platform_user_id: str) -> str | None:
    row = conn.execute(
        "SELECT hub_id FROM platform_bindings WHERE platform = ? AND platform_user_id = ?",
        (platform, platform_user_id),
    ).fetchone()
    return str(row["hub_id"]) if row else None


def _is_web_account_hub(conn: sqlite3.Connection, hub_id: str) -> bool:
    row = conn.execute("SELECT username FROM users WHERE hub_id = ?", (hub_id,)).fetchone()
    return bool(row and row["username"])


def _mark_web_bind_code_used(conn: sqlite3.Connection, code: str, now: int) -> None:
    conn.execute(
        "UPDATE web_bind_codes SET used_at = ? WHERE code_hash = ?",
        (now, hash_token(code.strip().upper())),
    )


def _merge_hub_into(
    conn: sqlite3.Connection,
    source_hub_id: str,
    target_hub_id: str,
    target_user_id: int,
    platform: str,
    now: int,
) -> int:
    """把旧身份并入 Web 账号：平台绑定、飞书绑定（目标没有时）与贴纸包一并转移。

    飞书机器人绑定与 Webhook 绑定互斥：Web 账号已有任一飞书绑定时以 Web 账号为准，
    旧身份的飞书绑定被丢弃。返回转移的贴纸包数量。
    """
    target_has_feishu = (
        conn.execute(
            "SELECT 1 FROM platform_bindings WHERE platform = 'feishu' AND hub_id = ?",
            (target_hub_id,),
        ).fetchone()
        is not None
        or conn.execute(
            "SELECT 1 FROM feishu_webhook_bindings WHERE hub_id = ?", (target_hub_id,)
        ).fetchone()
        is not None
    )
    if target_has_feishu:
        conn.execute(
            "DELETE FROM platform_bindings WHERE platform = 'feishu' AND hub_id = ?",
            (source_hub_id,),
        )
        conn.execute("DELETE FROM feishu_webhook_bindings WHERE hub_id = ?", (source_hub_id,))
    else:
        conn.execute(
            "UPDATE feishu_webhook_bindings SET hub_id = ?, updated_at = ? WHERE hub_id = ?",
            (target_hub_id, now, source_hub_id),
        )
    # 目标身份下同平台的其他账号已在调用方排除，这里整体迁移旧身份的全部平台绑定
    conn.execute(
        """
        DELETE FROM platform_bindings
        WHERE hub_id = ? AND platform != ? AND platform IN (
            SELECT platform FROM platform_bindings WHERE hub_id = ?
        )
        """,
        (source_hub_id, platform, target_hub_id),
    )
    conn.execute(
        """
        UPDATE platform_bindings
        SET hub_id = ?, user_id = ?, updated_at = ?
        WHERE hub_id = ?
        """,
        (target_hub_id, target_user_id, now, source_hub_id),
    )
    return _move_packs_between_hubs(conn, source_hub_id, target_user_id, now)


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
