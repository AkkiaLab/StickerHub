"""飞书侧边栏一键上传诊断：服务层、迁移与 Web 接口（鉴权、越权、大小与条数上限、删除与清理）。"""

import asyncio
import json
import sqlite3
import time
from pathlib import Path

import pytest
from argon2 import PasswordHasher
from fastapi.testclient import TestClient

from stickerhub.adapters.web_app import (
    DIAGNOSTICS_MAX_BODY_BYTES,
    RateLimits,
    WebConfig,
    create_web_app,
)
from stickerhub.core.errors import DiagnosticsQuotaError, DiagnosticsTooLargeError
from stickerhub.services.auth import AuthService
from stickerhub.services.binding import BindingService, BindingStore
from stickerhub.services.database import SCHEMA_VERSION, connect, initialize_database
from stickerhub.services.diagnostics import (
    DiagnosticsService,
    normalize_diagnostic_code,
    redact_text,
    redact_value,
)
from stickerhub.services.pack_library import PackLibraryService, default_sticker_storage_dir
from stickerhub.services.pack_store import PackStore
from stickerhub.utils.rate_limit import SlidingWindowRateLimiter

# 以下域名、账号、令牌与诊断内容均为虚构测试数据
BASE_URL = "https://sticker.example.test"
ADMIN_TOKEN = "fake-admin-token-for-tests-0123456789abcdef"
_FAST_HASHER = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1)


class _Identity:
    async def normalize(self, asset):  # type: ignore[no-untyped-def]
        return asset


def _build(
    tmp_path: Path,
    admin_token: str = ADMIN_TOKEN,
    service: DiagnosticsService | None = None,
    enabled: bool = True,
    limits: RateLimits | None = None,
) -> tuple[TestClient, AuthService, DiagnosticsService, Path]:
    db_path = tmp_path / "data" / "stickerhub.db"
    auth = AuthService(str(db_path), registration_enabled=True, password_hasher=_FAST_HASHER)
    binding = BindingService(store=BindingStore(str(db_path)))
    library = PackLibraryService(
        store=PackStore(str(db_path)),
        binding_service=binding,
        normalizer=_Identity(),
        storage_dir=default_sticker_storage_dir(str(db_path)),
    )
    diagnostics = service or DiagnosticsService(str(db_path))

    async def _init() -> bytes:
        await auth.initialize()
        await binding.initialize()
        await library.initialize()
        await diagnostics.initialize()
        return await auth.get_media_signing_key()

    key = asyncio.run(_init())
    app = create_web_app(
        auth=auth,
        binding=binding,
        packs=library,
        media_signing_key=key,
        config=WebConfig(base_url=BASE_URL),
        rate_limits=limits,
        diagnostics=diagnostics if enabled else None,
        diagnostics_admin_token=admin_token,
    )
    return TestClient(app, base_url=BASE_URL), auth, diagnostics, db_path


def _user_token(client: TestClient, username: str) -> str:
    resp = client.post("/api/auth/register", json={"username": username, "password": "fake-pass-1"})
    assert resp.status_code == 201, resp.text
    resp = client.post("/api/sync-tokens", json={"label": f"{username}-mac"})
    assert resp.status_code == 201, resp.text
    client.post("/api/auth/logout")
    client.cookies.clear()
    return str(resp.json()["plaintext"])


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _upload(client: TestClient, token: str, **extra: object) -> dict:
    body = {"diagnostics": {"version": "1.7.2", "probe": {"ok": True}}, "sidebar_version": "1.7.2"}
    body.update(extra)
    resp = client.post("/api/sync/diagnostics", json=body, headers=_bearer(token))
    assert resp.status_code == 201, resp.text
    return resp.json()


# ---- 迁移 ----


def _make_v4_db_with_recents(db_path: Path) -> None:
    """停留在 schema v4（AKKIA-810）的库：已有最近使用记录，没有 diagnostic_reports。"""
    initialize_database(db_path)
    with sqlite3.connect(db_path) as conn:
        conn.executescript(
            """
            DROP TABLE diagnostic_reports;
            INSERT INTO users (id, hub_id, username, created_at, updated_at)
            VALUES (301, 'hub_v4_a', 'alice', 1, 1);
            INSERT INTO recent_stickers (user_id, entry_key, used_at, updated_at)
            VALUES (301, '1:2', 1000, 1000), (301, 'native:img_v3_fake', 2000, 2000);
            PRAGMA user_version = 4;
            """
        )


def _assert_both_tables_usable(db_path: Path, expected_recents: int) -> None:
    with connect(db_path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        assert (
            conn.execute("SELECT COUNT(*) FROM recent_stickers WHERE user_id = 301").fetchone()[0]
            == expected_recents
        )
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(diagnostic_reports)")}
        assert {"code", "user_id", "token_id", "size", "content", "created_at"} <= columns
        conn.execute(
            "INSERT INTO diagnostic_reports (code, user_id, size, content, created_at) "
            "VALUES ('ABCDEFGH', 301, 2, '{}', 1)"
        )
        conn.execute(
            "INSERT INTO recent_stickers (user_id, entry_key, used_at, updated_at) "
            "VALUES (301, '3:4', 3000, 3000)"
        )
        conn.rollback()


def test_v4_database_with_recents_migrates_to_v5(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    _make_v4_db_with_recents(db_path)
    initialize_database(db_path)
    assert list(tmp_path.glob("stickerhub.db.bak-v4-*")), "迁移前应备份"
    _assert_both_tables_usable(db_path, expected_recents=2)
    initialize_database(db_path)  # 重复初始化幂等，不再备份
    assert len(list(tmp_path.glob("stickerhub.db.bak-*"))) == 1
    _assert_both_tables_usable(db_path, expected_recents=2)


def test_v3_database_upgrades_through_v4_to_v5(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    initialize_database(db_path)
    with sqlite3.connect(db_path) as conn:
        conn.executescript(
            """
            DROP TABLE diagnostic_reports;
            DROP TABLE recent_stickers;
            INSERT INTO users (id, hub_id, username, created_at, updated_at)
            VALUES (301, 'hub_v3_a', 'alice', 1, 1);
            PRAGMA user_version = 3;
            """
        )
    initialize_database(db_path)
    initialize_database(db_path)
    assert len(list(tmp_path.glob("stickerhub.db.bak-v3-*"))) == 1
    _assert_both_tables_usable(db_path, expected_recents=0)


# ---- 服务层 ----


def test_redaction_removes_tokens_and_cookies_but_keeps_urls() -> None:
    text = (
        "token=shst_FAKEabc123_-xyz Authorization: Bearer fakeBearerValue123 "
        "cookie: sid=fake; other=1\nurl https://sticker.example.test/api/media/1?u=1&sig=fake end "
        "own=my-own-fake-secret-value"
    )
    out = redact_text(text, ["my-own-fake-secret-value"])
    assert "shst_FAKE" not in out and "fakeBearerValue123" not in out
    assert "sid=fake" not in out
    assert "my-own-fake-secret-value" not in out
    # 图片地址（含查询参数）是排查信息，原样保留
    assert "https://sticker.example.test/api/media/1?u=1&sig=fake" in out
    nested = redact_value({"a": ["shst_FAKE1234567"], "shst_KEYNAME": 1, "n": 3})
    assert nested == {"a": ["shst_[REDACTED]"], "shst_[REDACTED]": 1, "n": 3}


def test_code_normalization() -> None:
    assert normalize_diagnostic_code("abcd-efgh") == "ABCDEFGH"
    assert normalize_diagnostic_code(" ABCD EFGH ") == "ABCDEFGH"
    assert normalize_diagnostic_code("ABCD-EFG0") is None  # 0 不在字母表
    assert normalize_diagnostic_code("ABC") is None


def test_service_size_and_count_limits(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    service = DiagnosticsService(str(db_path), max_bytes=2048, max_per_user=2)

    async def _run() -> None:
        await service.initialize()
        with connect(db_path) as conn:
            conn.execute(
                "INSERT INTO users (hub_id, created_at, updated_at) VALUES ('hub_fake', 0, 0)"
            )
            conn.commit()
        with pytest.raises(DiagnosticsTooLargeError):
            await service.upload(1, {"runtimeProbe": ["x" * 1000] * 5})
        await service.upload(1, {"n": 1})
        await service.upload(1, {"n": 2})
        with pytest.raises(DiagnosticsQuotaError):
            await service.upload(1, {"n": 3})
        assert len(await service.list_for_user(1)) == 2

    asyncio.run(_run())


def test_service_purges_expired_reports(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    service = DiagnosticsService(str(db_path), retention_seconds=100)

    async def _run() -> None:
        await service.initialize()
        with connect(db_path) as conn:
            conn.execute(
                "INSERT INTO users (hub_id, created_at, updated_at) VALUES ('hub_fake', 0, 0)"
            )
            conn.commit()
        now = int(time.time())
        old = await service.upload(1, {"n": 1}, now=now - 500)
        kept = await service.upload(1, {"n": 2}, now=now - 50)  # 上传时顺带清理过期记录
        assert await service.get(old.code) is None
        assert await service.purge_expired(now) == 0
        assert await service.get(kept.code) is not None
        assert await service.purge_expired(now + 100) == 1
        assert await service.get(kept.code) is None

    asyncio.run(_run())


# ---- Web：用户侧 ----


def test_upload_requires_valid_sync_token(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path)
    body = {"diagnostics": {"a": 1}}
    assert client.post("/api/sync/diagnostics", json=body).status_code == 401
    resp = client.post("/api/sync/diagnostics", json=body, headers=_bearer("shst_fake_invalid"))
    assert resp.status_code == 401
    # 管理令牌不能当 Sync Token 用
    assert (
        client.post("/api/sync/diagnostics", json=body, headers=_bearer(ADMIN_TOKEN)).status_code
        == 401
    )
    # 会话 Cookie 也不能上传
    client.post("/api/auth/register", json={"username": "alice", "password": "fake-pass-1"})
    assert client.post("/api/sync/diagnostics", json=body).status_code == 401


def test_upload_list_and_delete_own(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path)
    token = _user_token(client, "alice")
    data = _upload(
        client,
        token,
        diagnostics={"version": "1.7.2", "probe": {"ok": True}, "runtimeProbe": {"note": token}},
        console={"lines": 3, "input": 1, "result": 1, "error": 1},
    )
    code = data["code"]
    assert len(code) == 9 and code[4] == "-"
    assert data["device_label"] == "alice-mac" and data["sidebar_version"] == "1.7.2"
    assert data["expires_at"] - data["created_at"] == 7 * 24 * 3600

    listed = client.get("/api/sync/diagnostics", headers=_bearer(token)).json()
    assert [d["code"] for d in listed["diagnostics"]] == [code]
    assert "content" not in listed["diagnostics"][0] and "user" not in listed["diagnostics"][0]

    # 管理端可读到兜底脱敏后的内容
    report = client.get(f"/api/admin/diagnostics/{code}", headers=_bearer(ADMIN_TOKEN)).json()
    # 不在白名单的分区（probe）被丢弃；白名单分区里的令牌被兜底脱敏
    assert "probe" not in report["content"]["diagnostics"]
    assert report["content"]["diagnostics"]["runtimeProbe"] == {"note": "shst_[REDACTED]"}
    assert report["content"]["console"]["lines"] == 3 and report["content"]["console"]["error"] == 1
    assert token not in json.dumps(report)

    # 编号大小写与连字符不敏感
    resp = client.delete(f"/api/sync/diagnostics/{code.lower()}", headers=_bearer(token))
    assert resp.status_code == 204
    assert client.get("/api/sync/diagnostics", headers=_bearer(token)).json()["diagnostics"] == []
    resp = client.delete(f"/api/sync/diagnostics/{code}", headers=_bearer(token))
    assert resp.status_code == 404


def test_user_cannot_list_or_delete_others_diagnostics(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path)
    alice = _user_token(client, "alice")
    bob = _user_token(client, "bob")
    code = _upload(client, alice)["code"]

    assert client.get("/api/sync/diagnostics", headers=_bearer(bob)).json()["diagnostics"] == []
    assert client.delete(f"/api/sync/diagnostics/{code}", headers=_bearer(bob)).status_code == 404
    # 用户侧没有按编号读取内容的接口；管理端接口不认 Sync Token
    assert client.get(f"/api/admin/diagnostics/{code}", headers=_bearer(bob)).status_code == 401
    assert client.get(f"/api/admin/diagnostics/{code}", headers=_bearer(alice)).status_code == 401
    assert (
        len(client.get("/api/sync/diagnostics", headers=_bearer(alice)).json()["diagnostics"]) == 1
    )


def test_upload_size_limits(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path)
    token = _user_token(client, "alice")
    # 入库内容超过单条上限
    big = {"diagnostics": {"toolbarButtons": ["x" * 1500] * 200}}
    resp = client.post("/api/sync/diagnostics", json=big, headers=_bearer(token))
    assert resp.status_code == 413 and "过大" in resp.json()["detail"]
    # 请求体超过上传接口上限，在中间件直接拒绝
    huge = {"diagnostics": {"blob": "x" * DIAGNOSTICS_MAX_BODY_BYTES}}
    resp = client.post("/api/sync/diagnostics", json=huge, headers=_bearer(token))
    assert resp.status_code == 413 and resp.json()["detail"] == "请求体过大"
    # 其他接口仍沿用 64 KB 上限
    resp = client.put(
        "/api/sync/items/1/feishu-key",
        content=b"x" * (100 * 1024),
        headers={**_bearer(token), "Content-Type": "application/json"},
    )
    assert resp.status_code == 413
    # diagnostics 必须是对象
    resp = client.post("/api/sync/diagnostics", json={"diagnostics": []}, headers=_bearer(token))
    assert resp.status_code == 422


def test_upload_count_limit(tmp_path: Path) -> None:
    db_path = tmp_path / "data" / "stickerhub.db"
    client, *_ = _build(tmp_path, service=DiagnosticsService(str(db_path), max_per_user=2))
    alice = _user_token(client, "alice")
    bob = _user_token(client, "bob")
    first = _upload(client, alice)["code"]
    _upload(client, alice)
    resp = client.post("/api/sync/diagnostics", json={"diagnostics": {}}, headers=_bearer(alice))
    assert resp.status_code == 409 and "上限" in resp.json()["detail"]
    _upload(client, bob)  # 按账号计数
    client.delete(f"/api/sync/diagnostics/{first}", headers=_bearer(alice))
    _upload(client, alice)


def test_upload_rate_limited(tmp_path: Path) -> None:
    limits = RateLimits(diagnostics_upload_user=SlidingWindowRateLimiter(1, 600))
    client, *_ = _build(tmp_path, limits=limits)
    token = _user_token(client, "alice")
    _upload(client, token)
    resp = client.post("/api/sync/diagnostics", json={"diagnostics": {}}, headers=_bearer(token))
    assert resp.status_code == 429


def test_upload_disabled_returns_404(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path, enabled=False)
    token = _user_token(client, "alice")
    resp = client.post("/api/sync/diagnostics", json={"diagnostics": {}}, headers=_bearer(token))
    assert resp.status_code == 404


def test_invalid_sidebar_version_is_dropped(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path)
    token = _user_token(client, "alice")
    assert _upload(client, token, sidebar_version="<script>")["sidebar_version"] == ""


# ---- Web：管理端 ----


def test_admin_requires_admin_token(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path)
    token = _user_token(client, "alice")
    code = _upload(client, token)["code"]
    paths = ["/api/admin/diagnostics", f"/api/admin/diagnostics/{code}"]
    for path in paths:
        assert client.get(path).status_code == 401
        assert client.get(path, headers=_bearer("wrong-" + ADMIN_TOKEN)).status_code == 401
        assert client.get(path, headers=_bearer(token)).status_code == 401
    assert (
        client.delete(f"/api/admin/diagnostics/{code}", headers=_bearer(token)).status_code == 401
    )
    resp = client.delete("/api/admin/diagnostics", params={"before": 2**31}, headers=_bearer(token))
    assert resp.status_code == 401
    # 会话 Cookie（即使是管理员）也不能访问
    client.post("/api/auth/register", json={"username": "carol", "password": "fake-pass-1"})
    assert client.get("/api/admin/diagnostics").status_code == 401
    # 管理令牌不能访问用户同步接口与会话接口
    assert client.get("/api/sync/diagnostics", headers=_bearer(ADMIN_TOKEN)).status_code == 401
    client.cookies.clear()
    assert client.get("/api/me", headers=_bearer(ADMIN_TOKEN)).status_code == 401
    assert len(client.get(paths[0], headers=_bearer(ADMIN_TOKEN)).json()["diagnostics"]) == 1


def test_admin_endpoints_absent_without_token(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path, admin_token="")
    assert client.get("/api/admin/diagnostics", headers=_bearer("")).status_code == 404
    assert client.get("/api/admin/diagnostics", headers=_bearer(ADMIN_TOKEN)).status_code == 404


def test_admin_rate_limited(tmp_path: Path) -> None:
    limits = RateLimits(diagnostics_admin_ip=SlidingWindowRateLimiter(2, 60))
    client, *_ = _build(tmp_path, limits=limits)
    for _ in range(2):
        client.get("/api/admin/diagnostics", headers=_bearer("wrong"))
    resp = client.get("/api/admin/diagnostics", headers=_bearer(ADMIN_TOKEN))
    assert resp.status_code == 429


def test_admin_list_read_delete_and_purge(tmp_path: Path) -> None:
    client, _auth, _service, db_path = _build(tmp_path)
    alice = _user_token(client, "alice")
    bob = _user_token(client, "bob")
    a1 = _upload(client, alice)["code"]
    b1 = _upload(client, bob)["code"]
    a2 = _upload(client, alice)["code"]
    admin = _bearer(ADMIN_TOKEN)

    listed = client.get("/api/admin/diagnostics", headers=admin).json()["diagnostics"]
    assert {d["code"] for d in listed} == {a1, a2, b1}
    owners = {d["code"]: d["user"]["username"] for d in listed}
    assert owners[a1] == "alice" and owners[b1] == "bob"
    assert all("content" not in d for d in listed)

    report = client.get(f"/api/admin/diagnostics/{b1}", headers=admin).json()
    assert report["user"]["username"] == "bob" and report["content"]["console"] is None
    assert client.get("/api/admin/diagnostics/ZZZZ-ZZZZ", headers=admin).status_code == 404
    assert client.get("/api/admin/diagnostics/bad", headers=admin).status_code == 404

    assert client.delete(f"/api/admin/diagnostics/{b1}", headers=admin).status_code == 204
    assert client.delete(f"/api/admin/diagnostics/{b1}", headers=admin).status_code == 404

    # 把 a1 改成较早上传，按时间批量清理只删它
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "UPDATE diagnostic_reports SET created_at = created_at - 3600 WHERE code = ?",
            (a1.replace("-", ""),),
        )
    before = int(time.time()) - 60
    resp = client.delete("/api/admin/diagnostics", params={"before": before}, headers=admin)
    assert resp.status_code == 200 and resp.json() == {"deleted": 1}
    left = client.get("/api/admin/diagnostics", headers=admin).json()["diagnostics"]
    assert [d["code"] for d in left] == [a2]
    # before 必填
    assert client.delete("/api/admin/diagnostics", headers=admin).status_code == 422


def test_expired_reports_hidden_after_retention(tmp_path: Path) -> None:
    db_path = tmp_path / "data" / "stickerhub.db"
    client, *_ = _build(tmp_path, service=DiagnosticsService(str(db_path), retention_seconds=60))
    token = _user_token(client, "alice")
    code = _upload(client, token)["code"]
    with sqlite3.connect(db_path) as conn:
        conn.execute("UPDATE diagnostic_reports SET created_at = created_at - 120")
    assert client.get("/api/sync/diagnostics", headers=_bearer(token)).json()["diagnostics"] == []
    resp = client.get(f"/api/admin/diagnostics/{code}", headers=_bearer(ADMIN_TOKEN))
    assert resp.status_code == 404


def test_periodic_purge_runs_on_startup(tmp_path: Path) -> None:
    db_path = tmp_path / "data" / "stickerhub.db"
    client, *_ = _build(tmp_path, service=DiagnosticsService(str(db_path), retention_seconds=60))
    token = _user_token(client, "alice")
    _upload(client, token)
    with sqlite3.connect(db_path) as conn:
        conn.execute("UPDATE diagnostic_reports SET created_at = created_at - 120")
    with client:  # 进入 lifespan，启动定期清理
        for _ in range(50):
            with sqlite3.connect(db_path) as conn:
                if not conn.execute("SELECT COUNT(*) FROM diagnostic_reports").fetchone()[0]:
                    break
            time.sleep(0.02)
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM diagnostic_reports").fetchone()[0] == 0


# ---- 回归：自由文本（聊天正文、控制台代码与输出）不入库 ----

FAKE_CHAT = "虚构聊天正文：明天下午三点在会议室见"


@pytest.mark.parametrize(
    "console",
    [
        f"› copy(document.body.innerText)\n← {FAKE_CHAT}",
        [FAKE_CHAT],
        {"lines": 1, "text": FAKE_CHAT},
        {"lines": FAKE_CHAT},
    ],
)
def test_console_free_text_is_rejected(tmp_path: Path, console: object) -> None:
    client, _auth, _service, db_path = _build(tmp_path)
    token = _user_token(client, "alice")
    body = {"diagnostics": {"version": "1.7.2"}, "console": console}
    resp = client.post("/api/sync/diagnostics", json=body, headers=_bearer(token))
    assert resp.status_code == 422
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM diagnostic_reports").fetchone()[0] == 0


def test_unknown_fields_and_sections_never_reach_admin_readback(tmp_path: Path) -> None:
    client, _auth, _service, db_path = _build(tmp_path)
    token = _user_token(client, "alice")
    # 顶层多余字段整体拒绝
    resp = client.post(
        "/api/sync/diagnostics",
        json={"diagnostics": {}, "chat": FAKE_CHAT},
        headers=_bearer(token),
    )
    assert resp.status_code == 422
    # 侧边栏形态的载荷：白名单外的分区（如控制台原文、聊天记录）在入库前被丢弃
    payload = {
        "diagnostics": {
            "version": "1.7.2",
            "viewport": {"width": 800, "height": 600, "dpr": 2},
            "consoleText": FAKE_CHAT,
            "messages": [{"text": FAKE_CHAT}],
        },
        "console": {"lines": 2, "input": 1, "result": 1},
        "sidebar_version": "1.7.2",
    }
    code = client.post("/api/sync/diagnostics", json=payload, headers=_bearer(token)).json()["code"]
    report = client.get(f"/api/admin/diagnostics/{code}", headers=_bearer(ADMIN_TOKEN)).json()
    assert set(report["content"]["diagnostics"]) == {"version", "viewport"}
    assert report["content"]["console"] == {
        "lines": 2,
        "dropped": 0,
        "input": 1,
        "result": 1,
        "info": 0,
        "log": 0,
        "warn": 0,
        "error": 0,
        "csp_blocked": False,
    }
    assert FAKE_CHAT not in json.dumps(report, ensure_ascii=False)
    with sqlite3.connect(db_path) as conn:
        stored = conn.execute("SELECT content FROM diagnostic_reports").fetchone()[0]
    assert FAKE_CHAT not in stored


def test_overlong_strings_are_truncated(tmp_path: Path) -> None:
    client, *_ = _build(tmp_path)
    token = _user_token(client, "alice")
    code = _upload(client, token, diagnostics={"runtimeProbe": {"csp": "x" * 5000}})["code"]
    report = client.get(f"/api/admin/diagnostics/{code}", headers=_bearer(ADMIN_TOKEN)).json()
    assert len(report["content"]["diagnostics"]["runtimeProbe"]["csp"]) == 2000


def test_sticker_panel_strings_are_kept_whole_through_admin_read(tmp_path: Path) -> None:
    """stickerPanel 里的完整图片地址不截断（其他分区照常截断到 2000），管理接口读回含末尾参数。"""
    client, *_ = _build(tmp_path)
    token = _user_token(client, "alice")
    long_url = "lark-fictional://resource/img_v3_fictional?" + "p" * 2000 + "&play=loop"
    data = _upload(
        client,
        token,
        diagnostics={
            "stickerPanel": {
                "gif": {"native": [{"src": long_url}], "data": {"image": [{"k": long_url}]}}
            },
            "runtimeProbe": {"note": long_url},
        },
    )
    report = client.get(
        f"/api/admin/diagnostics/{data['code']}", headers=_bearer(ADMIN_TOKEN)
    ).json()
    diag = report["content"]["diagnostics"]
    assert diag["stickerPanel"]["gif"]["native"][0]["src"] == long_url
    assert diag["stickerPanel"]["gif"]["data"]["image"][0]["k"].endswith("&play=loop")
    assert len(diag["runtimeProbe"]["note"]) == 2000
