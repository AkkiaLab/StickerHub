"""Web 账号、会话、多设备 Sync Token、浏览器一键登录（Device Flow）与 Telegram 绑定码。

所有令牌、绑定码、设备码与确认码在数据库中只保存 SHA-256 哈希；密码使用 Argon2id 哈希。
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
from stickerhub.core.models import DeviceAuthStart, DevicePollResult, SyncTokenInfo, WebUser
from stickerhub.services.database import connect, initialize_database, new_hub_id
from stickerhub.utils.tokens import HUMAN_ALPHABET, hash_token, new_human_code, new_url_token

logger = logging.getLogger(__name__)

SESSION_TTL_SECONDS = 7 * 24 * 3600
SYNC_TOKEN_PREFIX = "shst_"
WEB_BIND_CODE_PREFIX = "W"
WEB_BIND_CODE_RANDOM_LENGTH = 10
MEDIA_SIGNING_SECRET_NAME = "media_signing_key"
# last_used_at 写入节流，避免侧边栏每次拉取都写库
_SYNC_TOKEN_TOUCH_INTERVAL = 60
# 每个账号最多同时保留的设备令牌数，防止反复一键登录无限堆积
MAX_SYNC_TOKENS_PER_USER = 20
DEVICE_LABEL_MAX_LENGTH = 64
DEFAULT_DEVICE_LABEL = "飞书侧边栏"
TOKEN_SOURCE_MANUAL = "manual"
TOKEN_SOURCE_DEVICE = "device"

# 浏览器一键登录（类 OAuth 2.0 Device Authorization Grant，RFC 8628）
DEVICE_AUTH_TTL_SECONDS = 300
DEVICE_POLL_INTERVAL_SECONDS = 5
DEVICE_USER_CODE_LENGTH = 8
DEVICE_MAX_FAST_POLLS = 20
DEVICE_STATUS_PENDING = "pending"
DEVICE_STATUS_SLOW_DOWN = "slow_down"
DEVICE_STATUS_DENIED = "denied"
DEVICE_STATUS_EXPIRED = "expired"
DEVICE_STATUS_APPROVED = "approved"

_TOKEN_COLUMNS = "id, token_hint, label, source, created_at, last_used_at"
_TOKEN_COLUMNS_T = (
    "t.id AS token_id, t.token_hint AS token_hint, t.label AS token_label, "
    "t.source AS token_source, t.created_at AS token_created_at, "
    "t.last_used_at AS token_last_used_at"
)
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")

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


def normalize_device_label(label: str) -> str:
    """设备名只做展示：去掉控制字符、折叠空白并截断。"""
    cleaned = " ".join(_CONTROL_CHARS.sub(" ", label or "").split())
    return cleaned[:DEVICE_LABEL_MAX_LENGTH]


def normalize_user_code(code: str) -> str | None:
    """确认码忽略大小写、空白与连字符；格式不符时返回 None。"""
    normalized = re.sub(r"[\s-]", "", code or "").upper()
    if len(normalized) != DEVICE_USER_CODE_LENGTH or any(
        ch not in HUMAN_ALPHABET for ch in normalized
    ):
        return None
    return normalized


def format_user_code(code: str) -> str:
    half = len(code) // 2
    return f"{code[:half]}-{code[half:]}"


def _user_code_hash(code: str) -> str | None:
    normalized = normalize_user_code(code)
    return hash_token(normalized) if normalized else None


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
        device_ttl_seconds: int = DEVICE_AUTH_TTL_SECONDS,
        device_poll_interval: int = DEVICE_POLL_INTERVAL_SECONDS,
    ) -> None:
        self._db_path = Path(db_path)
        self._lock = asyncio.Lock()
        self.registration_enabled = registration_enabled
        self._bind_code_ttl_seconds = bind_code_ttl_seconds
        self._session_ttl_seconds = session_ttl_seconds
        self._device_ttl_seconds = device_ttl_seconds
        self._device_poll_interval = device_poll_interval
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

    # ---- Sync Token（每台设备一条） ----

    async def list_sync_tokens(self, user_id: int) -> list[SyncTokenInfo]:
        async with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    f"SELECT {_TOKEN_COLUMNS} FROM sync_tokens WHERE user_id = ? "
                    "ORDER BY created_at DESC, id DESC",
                    (user_id,),
                ).fetchall()
        return [_row_to_token_info(row) for row in rows]

    async def issue_sync_token(
        self, user_id: int, label: str = "", source: str = TOKEN_SOURCE_MANUAL
    ) -> tuple[str, SyncTokenInfo]:
        """为一台新设备签发 Sync Token，不影响账号下其他设备；明文只在此返回一次。"""
        async with self._lock:
            with self._connect() as conn:
                result = self._insert_sync_token(conn, user_id, label, source, int(time.time()))
                conn.commit()
        logger.info("已签发 Sync Token: user_id=%s token_id=%s", user_id, result[1].token_id)
        return result

    async def revoke_sync_token(self, user_id: int, token_id: int) -> bool:
        """按设备吊销；只能吊销自己账号下的令牌。"""
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    "DELETE FROM sync_tokens WHERE id = ? AND user_id = ?", (token_id, user_id)
                )
                conn.commit()
        if cursor.rowcount:
            logger.info("已吊销 Sync Token: user_id=%s token_id=%s", user_id, token_id)
        return cursor.rowcount > 0

    async def revoke_sync_token_by_value(self, token: str) -> bool:
        """侧边栏「退出登录」：凭令牌本身吊销自己。"""
        if not token.startswith(SYNC_TOKEN_PREFIX):
            return False
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    "DELETE FROM sync_tokens WHERE token_hash = ?", (hash_token(token),)
                )
                conn.commit()
        return cursor.rowcount > 0

    async def get_sync_token_user(self, token: str) -> WebUser | None:
        session = await self.get_sync_token_session(token)
        return session[0] if session else None

    async def get_sync_token_session(self, token: str) -> tuple[WebUser, SyncTokenInfo] | None:
        """校验 Sync Token，返回所属账号与该设备令牌的信息。"""
        if not token.startswith(SYNC_TOKEN_PREFIX):
            return None
        now = int(time.time())
        token_hash = hash_token(token)
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    f"""
                    SELECT u.*, {_TOKEN_COLUMNS_T} FROM sync_tokens AS t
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
                        "UPDATE sync_tokens SET last_used_at = ? WHERE id = ?",
                        (now, row["token_id"]),
                    )
                    conn.commit()
        info = SyncTokenInfo(
            token_id=int(row["token_id"]),
            token_hint=str(row["token_hint"]),
            label=str(row["token_label"]),
            source=str(row["token_source"]),
            created_at=int(row["token_created_at"]),
            last_used_at=row["token_last_used_at"],
        )
        return _row_to_user(row), info

    def _insert_sync_token(
        self, conn: sqlite3.Connection, user_id: int, label: str, source: str, now: int
    ) -> tuple[str, SyncTokenInfo]:
        self._ensure_token_capacity(conn, user_id)
        token = SYNC_TOKEN_PREFIX + new_url_token()
        hint = f"{token[: len(SYNC_TOKEN_PREFIX) + 4]}…{token[-4:]}"
        clean_label = normalize_device_label(label)
        cursor = conn.execute(
            """
            INSERT INTO sync_tokens (user_id, token_hash, token_hint, label, source, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (user_id, hash_token(token), hint, clean_label, source, now),
        )
        info = SyncTokenInfo(
            token_id=int(cursor.lastrowid or 0),
            token_hint=hint,
            label=clean_label,
            source=source,
            created_at=now,
            last_used_at=None,
        )
        return token, info

    @staticmethod
    def _ensure_token_capacity(conn: sqlite3.Connection, user_id: int) -> None:
        count = conn.execute(
            "SELECT COUNT(*) FROM sync_tokens WHERE user_id = ?", (user_id,)
        ).fetchone()[0]
        if count >= MAX_SYNC_TOKENS_PER_USER:
            raise UserFacingError(
                f"每个账号最多保留 {MAX_SYNC_TOKENS_PER_USER} 台设备，请先在 Web 控制台吊销不用的设备"
            )

    # ---- 浏览器一键登录（Device Flow） ----

    async def start_device_auth(self, client_label: str = "") -> DeviceAuthStart:
        """侧边栏匿名发起授权请求；库中只保存设备码与确认码的哈希。"""
        now = int(time.time())
        device_code = new_url_token()
        label = normalize_device_label(client_label) or DEFAULT_DEVICE_LABEL
        async with self._lock:
            with self._connect() as conn:
                conn.execute("DELETE FROM device_auth_requests WHERE expires_at < ?", (now,))
                for _ in range(5):
                    user_code = new_human_code(DEVICE_USER_CODE_LENGTH)
                    try:
                        conn.execute(
                            """
                            INSERT INTO device_auth_requests (
                                device_code_hash, user_code_hash, status, client_label,
                                expires_at, created_at
                            )
                            VALUES (?, ?, 'pending', ?, ?, ?)
                            """,
                            (
                                hash_token(device_code),
                                hash_token(user_code),
                                label,
                                now + self._device_ttl_seconds,
                                now,
                            ),
                        )
                        break
                    except sqlite3.IntegrityError:
                        continue
                else:  # pragma: no cover - 8 位确认码空间约 8.5e11，连续 5 次撞码几乎不可能
                    raise RuntimeError("无法生成唯一的确认码")
                conn.commit()
        logger.info("已发起浏览器一键登录: expires_in=%s", self._device_ttl_seconds)
        return DeviceAuthStart(
            device_code=device_code,
            user_code=format_user_code(user_code),
            expires_in=self._device_ttl_seconds,
            interval=self._device_poll_interval,
        )

    async def lookup_device_auth(self, user_code: str) -> str | None:
        """确认页展示用：返回待授权请求的设备名，确认码无效或已处理时返回 None。"""
        code_hash = _user_code_hash(user_code)
        if code_hash is None:
            return None
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT client_label FROM device_auth_requests
                    WHERE user_code_hash = ? AND status = 'pending' AND expires_at >= ?
                    """,
                    (code_hash, now),
                ).fetchone()
        return str(row["client_label"]) if row else None

    async def approve_device_auth(self, user_id: int, user_code: str, label: str = "") -> bool:
        """已登录的浏览器批准授权：只改状态并绑定账号，令牌在侧边栏轮询时才签发。"""
        code_hash = _user_code_hash(user_code)
        if code_hash is None:
            return False
        now = int(time.time())
        clean_label = normalize_device_label(label)
        async with self._lock:
            with self._connect() as conn:
                self._ensure_token_capacity(conn, user_id)
                cursor = conn.execute(
                    """
                    UPDATE device_auth_requests
                    SET status = 'approved', user_id = ?,
                        client_label = CASE WHEN ? != '' THEN ? ELSE client_label END
                    WHERE user_code_hash = ? AND status = 'pending' AND expires_at >= ?
                    """,
                    (user_id, clean_label, clean_label, code_hash, now),
                )
                conn.commit()
        if cursor.rowcount:
            logger.info("浏览器一键登录已批准: user_id=%s", user_id)
        return cursor.rowcount == 1

    async def deny_device_auth(self, user_code: str) -> bool:
        code_hash = _user_code_hash(user_code)
        if code_hash is None:
            return False
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    """
                    UPDATE device_auth_requests SET status = 'denied'
                    WHERE user_code_hash = ? AND status = 'pending' AND expires_at >= ?
                    """,
                    (code_hash, now),
                )
                conn.commit()
        return cursor.rowcount == 1

    async def poll_device_auth(self, device_code: str) -> DevicePollResult:
        """侧边栏轮询。批准后的第一次轮询原子地标记 consumed 并现场签发令牌，此后一律视为过期。"""
        if not device_code or len(device_code) > 128:
            return DevicePollResult(status=DEVICE_STATUS_EXPIRED)
        device_hash = hash_token(device_code)
        now = int(time.time())
        async with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT * FROM device_auth_requests WHERE device_code_hash = ?",
                    (device_hash,),
                ).fetchone()
                if row is None or int(row["expires_at"]) < now or row["status"] == "consumed":
                    return DevicePollResult(status=DEVICE_STATUS_EXPIRED)
                if row["status"] == "denied":
                    conn.execute(
                        "DELETE FROM device_auth_requests WHERE device_code_hash = ?",
                        (device_hash,),
                    )
                    conn.commit()
                    return DevicePollResult(status=DEVICE_STATUS_DENIED)

                last_polled = row["last_polled_at"]
                # 允许 1 秒抖动；过快的轮询累计到上限后作废该请求
                too_fast = (
                    last_polled is not None
                    and now - int(last_polled) < self._device_poll_interval - 1
                )
                if too_fast:
                    attempts = int(row["failed_attempts"]) + 1
                    if attempts >= DEVICE_MAX_FAST_POLLS:
                        conn.execute(
                            "DELETE FROM device_auth_requests WHERE device_code_hash = ?",
                            (device_hash,),
                        )
                        conn.commit()
                        return DevicePollResult(status=DEVICE_STATUS_EXPIRED)
                    conn.execute(
                        "UPDATE device_auth_requests SET failed_attempts = ?, last_polled_at = ? "
                        "WHERE device_code_hash = ?",
                        (attempts, now, device_hash),
                    )
                    conn.commit()
                    return DevicePollResult(status=DEVICE_STATUS_SLOW_DOWN)

                if row["status"] != "approved":
                    conn.execute(
                        "UPDATE device_auth_requests SET last_polled_at = ? "
                        "WHERE device_code_hash = ?",
                        (now, device_hash),
                    )
                    conn.commit()
                    return DevicePollResult(status=DEVICE_STATUS_PENDING)

                # 单条条件更新保证只有一次轮询能拿到令牌；与签发在同一事务内，失败时一起回滚
                consumed = conn.execute(
                    """
                    UPDATE device_auth_requests SET status = 'consumed', last_polled_at = ?
                    WHERE device_code_hash = ? AND status = 'approved' AND expires_at >= ?
                    """,
                    (now, device_hash, now),
                )
                if consumed.rowcount != 1:
                    conn.rollback()
                    return DevicePollResult(status=DEVICE_STATUS_EXPIRED)
                user_id = int(row["user_id"])
                try:
                    token, info = self._insert_sync_token(
                        conn, user_id, str(row["client_label"]), TOKEN_SOURCE_DEVICE, now
                    )
                except UserFacingError:
                    conn.rollback()
                    raise
                conn.commit()
        logger.info(
            "浏览器一键登录已签发 Sync Token: user_id=%s token_id=%s", user_id, info.token_id
        )
        return DevicePollResult(status=DEVICE_STATUS_APPROVED, token=token, info=info)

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


def _row_to_token_info(row: sqlite3.Row) -> SyncTokenInfo:
    return SyncTokenInfo(
        token_id=int(row["id"]),
        token_hint=str(row["token_hint"]),
        label=str(row["label"]),
        source=str(row["source"]),
        created_at=int(row["created_at"]),
        last_used_at=row["last_used_at"],
    )


def _row_to_user(row: sqlite3.Row) -> WebUser:
    return WebUser(
        user_id=int(row["id"]),
        username=str(row["username"]),
        role=str(row["role"]),
        hub_id=str(row["hub_id"]),
    )
