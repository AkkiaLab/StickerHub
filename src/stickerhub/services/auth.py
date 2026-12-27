"""Web 账号、会话、个人 Sync Token 与 Telegram 绑定码。

所有令牌与绑定码在数据库中只保存 SHA-256 哈希；密码使用 Argon2id 哈希。
"""

import asyncio
import logging
import re
import secrets
import sqlite3
import time
from pathlib import Path

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

from stickerhub.core.errors import UserFacingError
from stickerhub.core.models import SyncTokenInfo, WebUser
from stickerhub.services.database import connect, initialize_database, new_hub_id
from stickerhub.utils.tokens import hash_token, new_human_code, new_url_token

logger = logging.getLogger(__name__)

SESSION_TTL_SECONDS = 7 * 24 * 3600
SYNC_TOKEN_PREFIX = "shst_"
WEB_BIND_CODE_PREFIX = "W"
WEB_BIND_CODE_RANDOM_LENGTH = 10
MEDIA_SIGNING_SECRET_NAME = "media_signing_key"
# last_used_at 写入节流，避免侧边栏每次拉取都写库
_SYNC_TOKEN_TOUCH_INTERVAL = 60

USERNAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_.-]{2,31}$")
PASSWORD_MIN_LENGTH = 8
PASSWORD_MAX_LENGTH = 128


def normalize_username(username: str) -> str:
    return username.strip().lower()


def validate_credentials(username: str, password: str) -> str:
    """校验用户名与密码格式，返回归一化后的用户名。"""
    normalized = normalize_username(username)
    if not USERNAME_PATTERN.fullmatch(normalized):
        raise UserFacingError("用户名需为 3-32 位小写字母、数字或 _ . -，且以字母或数字开头")
    if not PASSWORD_MIN_LENGTH <= len(password) <= PASSWORD_MAX_LENGTH:
        raise UserFacingError(f"密码长度需为 {PASSWORD_MIN_LENGTH}-{PASSWORD_MAX_LENGTH} 位")
    return normalized


def is_web_bind_code(code: str) -> bool:
    normalized = code.strip().upper()
    return (
        normalized.startswith(WEB_BIND_CODE_PREFIX)
        and len(normalized) == len(WEB_BIND_CODE_PREFIX) + WEB_BIND_CODE_RANDOM_LENGTH
    )


class AuthService:
    def __init__(
        self,
        db_path: str,
        registration_enabled: bool = False,
        bind_code_ttl_seconds: int = 600,
        session_ttl_seconds: int = SESSION_TTL_SECONDS,
        password_hasher: PasswordHasher | None = None,
    ) -> None:
        self._db_path = Path(db_path)
        self._lock = asyncio.Lock()
        self.registration_enabled = registration_enabled
        self._bind_code_ttl_seconds = bind_code_ttl_seconds
        self._session_ttl_seconds = session_ttl_seconds
        self._hasher = password_hasher or PasswordHasher()
        # 用户不存在时也做一次等价的哈希校验，避免通过响应耗时枚举用户名
        self._dummy_hash = self._hasher.hash(secrets.token_urlsafe(16))

    @property
    def session_ttl_seconds(self) -> int:
        return self._session_ttl_seconds

    async def initialize(self) -> None:
        async with self._lock:
            initialize_database(self._db_path)

    # ---- 账号 ----

    async def ensure_admin(self, username: str, password: str) -> None:
        """按配置创建初始管理员；账号已存在时不改动其密码与角色。"""
        normalized = validate_credentials(username, password)
        if await self._find_user_row(normalized):
            logger.info("初始管理员已存在，跳过创建: username=%s", normalized)
            return
        await self._create_user(normalized, password, role="admin")
        logger.info("已创建初始管理员: username=%s", normalized)

    async def register(self, username: str, password: str) -> WebUser:
        if not self.registration_enabled:
            raise UserFacingError("当前未开放注册")
        normalized = validate_credentials(username, password)
        return await self._create_user(normalized, password, role="user")

    async def authenticate(self, username: str, password: str) -> WebUser | None:
        normalized = normalize_username(username)
        if len(password) > PASSWORD_MAX_LENGTH:
            return None
        row = await self._find_user_row(normalized)
        stored_hash = str(row["password_hash"]) if row and row["password_hash"] else None
        valid = await asyncio.to_thread(self._verify_password, stored_hash, password)
        if not row or not valid or not int(row["is_active"]):
            return None
        if stored_hash and self._hasher.check_needs_rehash(stored_hash):
            new_hash = await asyncio.to_thread(self._hasher.hash, password)
            await self._update_password_hash(int(row["id"]), new_hash)
        return _row_to_user(row)

    async def get_user(self, user_id: int) -> WebUser | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT * FROM users WHERE id = ? AND is_active = 1 AND username IS NOT NULL",
                    (user_id,),
                ).fetchone()
        return _row_to_user(row) if row else None

    # ---- 会话 ----

    async def create_session(self, user_id: int) -> str:
        token = new_url_token()
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                conn.execute("DELETE FROM web_sessions WHERE expires_at < ?", (now,))
                conn.execute(
                    """
                    INSERT INTO web_sessions (token_hash, user_id, created_at, expires_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (hash_token(token), user_id, now, now + self._session_ttl_seconds),
                )
                conn.commit()
        return token

    async def get_session_user(self, token: str) -> WebUser | None:
        if not token:
            return None
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT u.* FROM web_sessions AS s
                    JOIN users AS u ON u.id = s.user_id
                    WHERE s.token_hash = ? AND s.expires_at >= ?
                        AND u.is_active = 1 AND u.username IS NOT NULL
                    """,
                    (hash_token(token), now),
                ).fetchone()
        return _row_to_user(row) if row else None

    async def delete_session(self, token: str) -> None:
        if not token:
            return
        async with self._lock:
            with self._connect() as conn:
                conn.execute("DELETE FROM web_sessions WHERE token_hash = ?", (hash_token(token),))
                conn.commit()

    # ---- Sync Token ----

    async def get_sync_token_info(self, user_id: int) -> SyncTokenInfo | None:
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT token_hint, created_at, last_used_at FROM sync_tokens "
                    "WHERE user_id = ?",
                    (user_id,),
                ).fetchone()
        if not row:
            return None
        return SyncTokenInfo(
            token_hint=str(row["token_hint"]),
            created_at=int(row["created_at"]),
            last_used_at=row["last_used_at"],
        )

    async def issue_sync_token(self, user_id: int) -> tuple[str, SyncTokenInfo]:
        """签发或轮换个人 Sync Token，旧令牌立即失效；明文只在此返回一次。"""
        token = SYNC_TOKEN_PREFIX + new_url_token()
        hint = f"{token[: len(SYNC_TOKEN_PREFIX) + 4]}…{token[-4:]}"
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO sync_tokens (user_id, token_hash, token_hint, created_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(user_id) DO UPDATE SET
                        token_hash = excluded.token_hash,
                        token_hint = excluded.token_hint,
                        created_at = excluded.created_at,
                        last_used_at = NULL
                    """,
                    (user_id, hash_token(token), hint, now),
                )
                conn.commit()
        logger.info("已签发 Sync Token: user_id=%s", user_id)
        return token, SyncTokenInfo(token_hint=hint, created_at=now, last_used_at=None)

    async def revoke_sync_token(self, user_id: int) -> bool:
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute("DELETE FROM sync_tokens WHERE user_id = ?", (user_id,))
                conn.commit()
        if cursor.rowcount:
            logger.info("已吊销 Sync Token: user_id=%s", user_id)
        return cursor.rowcount > 0

    async def get_sync_token_user(self, token: str) -> WebUser | None:
        if not token.startswith(SYNC_TOKEN_PREFIX):
            return None
        now = int(time.time())
        token_hash = hash_token(token)
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT u.*, t.last_used_at AS token_last_used_at FROM sync_tokens AS t
                    JOIN users AS u ON u.id = t.user_id
                    WHERE t.token_hash = ? AND u.is_active = 1 AND u.username IS NOT NULL
                    """,
                    (token_hash,),
                ).fetchone()
                if not row:
                    return None
                last_used = row["token_last_used_at"]
                if last_used is None or now - int(last_used) >= _SYNC_TOKEN_TOUCH_INTERVAL:
                    conn.execute(
                        "UPDATE sync_tokens SET last_used_at = ? WHERE token_hash = ?",
                        (now, token_hash),
                    )
                    conn.commit()
        return _row_to_user(row)

    # ---- Telegram 绑定码 ----

    async def create_web_bind_code(self, user_id: int) -> tuple[str, int]:
        """生成一次性 Telegram 绑定码，旧的未使用绑定码随之作废。返回 (绑定码, 过期时间)。"""
        code = WEB_BIND_CODE_PREFIX + new_human_code(WEB_BIND_CODE_RANDOM_LENGTH)
        now = int(time.time())
        expires_at = now + self._bind_code_ttl_seconds
        async with self._lock:
            with self._connect() as conn:
                conn.execute(
                    "DELETE FROM web_bind_codes WHERE user_id = ? OR expires_at < ?",
                    (user_id, now),
                )
                conn.execute(
                    """
                    INSERT INTO web_bind_codes (code_hash, user_id, expires_at, created_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (hash_token(code), user_id, expires_at, now),
                )
                conn.commit()
        logger.info("已生成 Web 绑定码: user_id=%s expires_at=%s", user_id, expires_at)
        return code, expires_at

    # ---- 服务端密钥 ----

    async def get_media_signing_key(self) -> bytes:
        """素材签名 URL 使用的 HMAC 密钥：首次使用时随机生成并持久化在库中。"""
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)
                    ON CONFLICT(name) DO NOTHING
                    """,
                    (MEDIA_SIGNING_SECRET_NAME, secrets.token_hex(32), now),
                )
                conn.commit()
                row = conn.execute(
                    "SELECT value FROM app_secrets WHERE name = ?",
                    (MEDIA_SIGNING_SECRET_NAME,),
                ).fetchone()
        return bytes.fromhex(str(row["value"]))

    # ---- 内部 ----

    async def _create_user(self, username: str, password: str, role: str) -> WebUser:
        password_hash = await asyncio.to_thread(self._hasher.hash, password)
        now = int(time.time())
        hub_id = new_hub_id()
        async with self._lock:
            with self._connect() as conn:
                try:
                    cursor = conn.execute(
                        """
                        INSERT INTO users (
                            hub_id, username, password_hash, role, is_active,
                            created_at, updated_at
                        )
                        VALUES (?, ?, ?, ?, 1, ?, ?)
                        """,
                        (hub_id, username, password_hash, role, now, now),
                    )
                except sqlite3.IntegrityError as exc:
                    raise UserFacingError("用户名已被占用") from exc
                conn.commit()
                user_id = int(cursor.lastrowid or 0)
        logger.info("已创建 Web 账号: user_id=%s role=%s", user_id, role)
        return WebUser(user_id=user_id, username=username, role=role, hub_id=hub_id)

    async def _find_user_row(self, username: str) -> sqlite3.Row | None:
        async with self._lock:
            with self._connect() as conn:
                row: sqlite3.Row | None = conn.execute(
                    "SELECT * FROM users WHERE username = ?",
                    (username,),
                ).fetchone()
        return row

    async def _update_password_hash(self, user_id: int, password_hash: str) -> None:
        async with self._lock:
            with self._connect() as conn:
                conn.execute(
                    "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                    (password_hash, int(time.time()), user_id),
                )
                conn.commit()

    def _verify_password(self, stored_hash: str | None, password: str) -> bool:
        try:
            return self._hasher.verify(stored_hash or self._dummy_hash, password) and bool(
                stored_hash
            )
        except (VerifyMismatchError, VerificationError, InvalidHashError):
            return False

    def _connect(self) -> sqlite3.Connection:
        return connect(self._db_path)


def _row_to_user(row: sqlite3.Row) -> WebUser:
    return WebUser(
        user_id=int(row["id"]),
        username=str(row["username"]),
        role=str(row["role"]),
        hub_id=str(row["hub_id"]),
    )
