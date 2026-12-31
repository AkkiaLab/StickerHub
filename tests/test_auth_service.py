import asyncio
import sqlite3
from pathlib import Path

import pytest
from argon2 import PasswordHasher

from stickerhub.core.errors import UserFacingError
from stickerhub.services.auth import (
    MAX_SYNC_TOKENS_PER_USER,
    SYNC_TOKEN_PREFIX,
    AuthService,
    is_web_bind_code,
    normalize_user_code,
    validate_credentials,
)
from stickerhub.utils.media_signing import media_expiry, sign_media, verify_media_signature
from stickerhub.utils.rate_limit import SlidingWindowRateLimiter

# 以下账号、密码与令牌均为虚构测试数据
_FAST_HASHER = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1)


def _auth(tmp_path: Path, registration: bool = True, poll_interval: int = 0) -> AuthService:
    return AuthService(
        str(tmp_path / "stickerhub.db"),
        registration_enabled=registration,
        password_hasher=_FAST_HASHER,
        device_poll_interval=poll_interval,
    )


def test_register_login_and_password_is_hashed(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("Alice_01", "fake-password-1")
        assert user.username == "alice_01" and user.role == "user"

        assert await auth.authenticate("ALICE_01", "fake-password-1") is not None
        assert await auth.authenticate("alice_01", "wrong-password") is None
        assert await auth.authenticate("nobody", "fake-password-1") is None

        with pytest.raises(UserFacingError, match="已被占用"):
            await auth.register("alice_01", "fake-password-2")

    asyncio.run(_flow())
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        stored = conn.execute("SELECT password_hash FROM users").fetchone()[0]
    assert stored.startswith("$argon2id$") and "fake-password-1" not in stored


def test_registration_disabled(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path, registration=False)
        await auth.initialize()
        with pytest.raises(UserFacingError, match="未开放注册"):
            await auth.register("alice", "fake-password-1")

    asyncio.run(_flow())


def test_credentials_validation() -> None:
    with pytest.raises(UserFacingError):
        validate_credentials("ab", "fake-password-1")
    with pytest.raises(UserFacingError):
        validate_credentials("alice", "short")
    with pytest.raises(UserFacingError):
        validate_credentials("al ice", "fake-password-1")
    assert validate_credentials(" Bob.x ", "fake-password-1") == "bob.x"


def test_ensure_admin_is_idempotent_and_keeps_password(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path, registration=False)
        await auth.initialize()
        await auth.ensure_admin("admin", "fake-admin-pass")
        await auth.ensure_admin("admin", "another-fake-pass")
        user = await auth.authenticate("admin", "fake-admin-pass")
        assert user is not None and user.role == "admin"
        assert await auth.authenticate("admin", "another-fake-pass") is None

    asyncio.run(_flow())


def test_inactive_user_cannot_login_or_use_session(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        session = await auth.create_session(user.user_id)
        token, _ = await auth.issue_sync_token(user.user_id)
        with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
            conn.execute("UPDATE users SET is_active = 0")
        assert await auth.authenticate("alice", "fake-password-1") is None
        assert await auth.get_session_user(session) is None
        assert await auth.get_sync_token_user(token) is None

    asyncio.run(_flow())


def test_session_lifecycle_and_expiry(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        session = await auth.create_session(user.user_id)
        found = await auth.get_session_user(session)
        assert found is not None and found.user_id == user.user_id

        await auth.delete_session(session)
        assert await auth.get_session_user(session) is None

        expired = await auth.create_session(user.user_id)
        with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
            conn.execute("UPDATE web_sessions SET expires_at = 0")
        assert await auth.get_session_user(expired) is None

    asyncio.run(_flow())
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        hashes = [row[0] for row in conn.execute("SELECT token_hash FROM web_sessions")]
    assert all(len(value) == 64 for value in hashes)


def test_sync_tokens_are_per_device(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        other = await auth.register("bob", "fake-password-2")
        assert await auth.list_sync_tokens(user.user_id) == []

        first, info = await auth.issue_sync_token(user.user_id, " 办公室\nMac ")
        assert first.startswith(SYNC_TOKEN_PREFIX) and first not in info.token_hint
        assert info.label == "办公室 Mac" and info.source == "manual"
        found = await auth.get_sync_token_user(first)
        assert found is not None and found.user_id == user.user_id
        [listed] = await auth.list_sync_tokens(user.user_id)
        assert listed.token_id == info.token_id and listed.last_used_at is not None

        # 第二台设备不会踢掉第一台
        second, info2 = await auth.issue_sync_token(user.user_id, "家里 Mac")
        assert await auth.get_sync_token_user(first) is not None
        assert await auth.get_sync_token_user(second) is not None
        tokens = await auth.list_sync_tokens(user.user_id)
        assert [t.token_id for t in tokens] == [info2.token_id, info.token_id]

        # 只能吊销自己的令牌，且按条吊销
        assert await auth.revoke_sync_token(other.user_id, info.token_id) is False
        assert await auth.revoke_sync_token(user.user_id, info.token_id) is True
        assert await auth.get_sync_token_user(first) is None
        assert await auth.get_sync_token_user(second) is not None
        assert await auth.revoke_sync_token(user.user_id, info.token_id) is False

        assert await auth.revoke_sync_token_by_value(second) is True
        assert await auth.get_sync_token_user(second) is None
        assert await auth.get_sync_token_user("not-a-token") is None

    asyncio.run(_flow())


def test_sync_tokens_capped_per_user(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        for _ in range(MAX_SYNC_TOKENS_PER_USER):
            await auth.issue_sync_token(user.user_id)
        with pytest.raises(UserFacingError):
            await auth.issue_sync_token(user.user_id)

    asyncio.run(_flow())


def test_web_bind_code_format_and_replacement(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        code, expires_at = await auth.create_web_bind_code(user.user_id)
        assert is_web_bind_code(code) and is_web_bind_code(code.lower())
        assert expires_at > 0
        await auth.create_web_bind_code(user.user_id)
        with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
            assert conn.execute("SELECT COUNT(*) FROM web_bind_codes").fetchone()[0] == 1

    asyncio.run(_flow())
    # 旧的 8 位十六进制魔法字符串不会被识别为 Web 绑定码
    assert not is_web_bind_code("A1B2C3D4")


def test_media_signing_key_is_persisted(tmp_path: Path) -> None:
    async def _flow() -> tuple[bytes, bytes]:
        auth = _auth(tmp_path)
        await auth.initialize()
        first = await auth.get_media_signing_key()
        second = await _auth(tmp_path).get_media_signing_key()
        return first, second

    first, second = asyncio.run(_flow())
    assert first == second and len(first) == 32


def test_media_signature() -> None:
    key = b"k" * 32
    exp = media_expiry(1000, 3600)
    assert exp >= 1000 + 3600
    sig = sign_media(key, 1, 2, exp)
    assert verify_media_signature(key, 1, 2, exp, sig, now=1000)
    assert not verify_media_signature(key, 9, 2, exp, sig, now=1000)
    assert not verify_media_signature(key, 1, 3, exp, sig, now=1000)
    assert not verify_media_signature(key, 1, 2, exp, sig, now=exp + 1)
    assert not verify_media_signature(b"x" * 32, 1, 2, exp, sig, now=1000)


def test_rate_limiter_window() -> None:
    now = [0.0]
    limiter = SlidingWindowRateLimiter(2, 10, clock=lambda: now[0])
    assert limiter.hit("a") is None
    assert limiter.hit("a") is None
    assert limiter.hit("a") is not None
    assert limiter.hit("b") is None
    now[0] = 10.5
    assert limiter.hit("a") is None


def test_rate_limiter_bounds_key_count() -> None:
    limiter = SlidingWindowRateLimiter(1, 60, clock=lambda: 0.0, max_keys=10)
    for index in range(50):
        limiter.hit(f"k{index}")
    assert len(limiter._hits) <= 10  # pylint: disable=protected-access


def test_normalize_user_code() -> None:
    assert normalize_user_code(" abcd-efgh ") == "ABCDEFGH"
    assert normalize_user_code("ABCD EFGH") == "ABCDEFGH"
    assert normalize_user_code("ABCD-EFG") is None
    # 去混淆字符表不含 0 / O / 1 / I / L
    assert normalize_user_code("ABCD-EFG0") is None
    assert normalize_user_code("") is None


def test_device_flow_approve_then_single_consume(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        started = await auth.start_device_auth("飞书侧边栏 · macOS")
        assert len(started.user_code) == 9 and started.user_code[4] == "-"
        assert started.expires_in == 300

        assert (await auth.poll_device_auth(started.device_code)).status == "pending"
        assert await auth.lookup_device_auth(started.user_code.lower()) == "飞书侧边栏 · macOS"
        assert await auth.approve_device_auth(user.user_id, started.user_code, "办公室 Mac")
        # 已批准的确认码不能再次批准或拒绝
        assert not await auth.approve_device_auth(user.user_id, started.user_code)
        assert not await auth.deny_device_auth(started.user_code)
        assert await auth.lookup_device_auth(started.user_code) is None

        result = await auth.poll_device_auth(started.device_code)
        assert result.status == "approved" and result.token and result.info
        assert result.info.label == "办公室 Mac" and result.info.source == "device"
        found = await auth.get_sync_token_user(result.token)
        assert found is not None and found.user_id == user.user_id
        # 令牌只发一次：再次轮询视为过期
        again = await auth.poll_device_auth(started.device_code)
        assert again.status == "expired" and again.token is None

    asyncio.run(_flow())
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        row = conn.execute(
            "SELECT device_code_hash, user_code_hash, status FROM device_auth_requests"
        ).fetchone()
    # 库里只有哈希
    assert len(row[0]) == 64 and len(row[1]) == 64 and row[2] == "consumed"


def test_device_flow_deny_unknown_and_expired(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")

        denied = await auth.start_device_auth()
        assert await auth.lookup_device_auth(denied.user_code) == "飞书侧边栏"
        assert await auth.deny_device_auth(denied.user_code)
        assert (await auth.poll_device_auth(denied.device_code)).status == "denied"
        assert (await auth.poll_device_auth(denied.device_code)).status == "expired"

        assert (await auth.poll_device_auth("unknown-device-code")).status == "expired"
        assert (await auth.poll_device_auth("x" * 200)).status == "expired"
        assert not await auth.approve_device_auth(user.user_id, "ABCD-EFGH")
        assert not await auth.approve_device_auth(user.user_id, "bad")

        expired = await auth.start_device_auth()
        with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
            conn.execute("UPDATE device_auth_requests SET expires_at = 0")
        assert not await auth.approve_device_auth(user.user_id, expired.user_code)
        assert (await auth.poll_device_auth(expired.device_code)).status == "expired"

    asyncio.run(_flow())


def test_device_flow_approved_but_expired_is_not_consumed(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        started = await auth.start_device_auth()
        assert await auth.approve_device_auth(user.user_id, started.user_code)
        with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
            conn.execute("UPDATE device_auth_requests SET expires_at = 0")
        assert (await auth.poll_device_auth(started.device_code)).status == "expired"
        assert await auth.list_sync_tokens(user.user_id) == []

    asyncio.run(_flow())


def test_device_flow_slow_down_and_fast_poll_limit(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path, poll_interval=5)
        await auth.initialize()
        started = await auth.start_device_auth()
        assert (await auth.poll_device_auth(started.device_code)).status == "pending"
        statuses = [(await auth.poll_device_auth(started.device_code)).status for _ in range(20)]
        assert statuses[:19] == ["slow_down"] * 19
        # 连续过快轮询到上限后请求作废
        assert statuses[19] == "expired"
        assert (await auth.poll_device_auth(started.device_code)).status == "expired"

    asyncio.run(_flow())


def test_device_flow_respects_device_cap(tmp_path: Path) -> None:
    async def _flow() -> None:
        auth = _auth(tmp_path)
        await auth.initialize()
        user = await auth.register("alice", "fake-password-1")
        started = await auth.start_device_auth()
        assert await auth.approve_device_auth(user.user_id, started.user_code)
        for _ in range(MAX_SYNC_TOKENS_PER_USER):
            await auth.issue_sync_token(user.user_id)
        # 批准后到轮询之间设备数已满：不签发，请求保持 approved，吊销一台后可继续领取
        with pytest.raises(UserFacingError):
            await auth.poll_device_auth(started.device_code)
        [newest, *_] = await auth.list_sync_tokens(user.user_id)
        await auth.revoke_sync_token(user.user_id, newest.token_id)
        assert (await auth.poll_device_auth(started.device_code)).status == "approved"

        blocked = await auth.start_device_auth()
        with pytest.raises(UserFacingError):
            await auth.approve_device_auth(user.user_id, blocked.user_code)

    asyncio.run(_flow())
