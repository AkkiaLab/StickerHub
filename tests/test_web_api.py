import asyncio
import hashlib
import sqlite3
import struct
import subprocess
import sys
import threading
from dataclasses import dataclass
from pathlib import Path

import pytest
from argon2 import PasswordHasher
from fastapi.testclient import TestClient

from stickerhub.adapters.lark_sidebar_bundle import LarkSidebarBundle, load_lark_sidebar_bundle
from stickerhub.adapters.web_app import RateLimits, WebConfig, create_web_app
from stickerhub.core.errors import PackBusyError
from stickerhub.core.models import RemoteSticker, RemoteStickerPack, StickerAsset
from stickerhub.services.auth import AuthService
from stickerhub.services.binding import BindingService, BindingStore
from stickerhub.services.pack_library import PackLibraryService, default_sticker_storage_dir
from stickerhub.services.pack_store import PackItemRecord, PackStore
from stickerhub.utils.rate_limit import SlidingWindowRateLimiter

# 以下域名、账号、贴纸包与 image_key 均为虚构测试数据
BASE_URL = "https://sticker.example.test"
SIDEBAR_ORIGIN = "https://sidebar.example.test"
_FAST_HASHER = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1)


def _png(width: int, height: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + ihdr + b"\x00" * 4


class IdentityNormalizer:
    async def normalize(self, asset: StickerAsset) -> StickerAsset:
        return asset


class FakePackSource:
    def __init__(self) -> None:
        self.calls: list[str] = []

    async def fetch_pack(self, set_name: str) -> RemoteStickerPack:
        self.calls.append(set_name)

        async def _fetch() -> StickerAsset:
            return StickerAsset(
                source_platform="telegram",
                source_user_id="web",
                media_kind="image",
                mime_type="image/png",
                file_name="new.png",
                content=_png(64, 64),
            )

        return RemoteStickerPack(
            set_name=set_name,
            title="Fake Title",
            stickers=[RemoteSticker("uniq_new", "file_new", "🆕", 64, 64, False, _fetch)],
        )


@dataclass
class Env:
    client: TestClient
    db_path: Path
    auth: AuthService
    library: PackLibraryService
    source: FakePackSource
    storage: Path


async def _add_pack(
    store: PackStore, storage: Path, user_id: int, set_name: str, count: int = 2
) -> tuple[int, list[int]]:
    pack_id, _ = await store.upsert_pack(user_id, set_name, f"{set_name} title")
    for index in range(count):
        relative = f"{user_id}/{set_name}/item{index}.png"
        path = storage / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(_png(32, 32))
        await store.upsert_item(
            pack_id,
            PackItemRecord(
                tg_file_unique_id=f"{set_name}_u{index}",
                tg_file_id=f"{set_name}_f{index}",
                emoji="😀",
                position=index,
                file_path=relative,
                mime_type="image/png",
                file_size=10,
                width=32,
                height=32,
                is_animated=index == 1,
                feishu_image_key=f"img_fake_{set_name}_{index}",
            ),
        )
    with sqlite3.connect(store._db_path) as conn:  # pylint: disable=protected-access
        ids = [
            int(row[0])
            for row in conn.execute(
                "SELECT id FROM pack_items WHERE pack_id = ? ORDER BY position", (pack_id,)
            )
        ]
    return pack_id, ids


def _build(
    tmp_path: Path,
    registration: bool = True,
    limits: RateLimits | None = None,
    batch_size: int = 10,
    lark_sidebar: LarkSidebarBundle | None = None,
) -> Env:
    db_path = tmp_path / "data" / "stickerhub.db"
    storage = default_sticker_storage_dir(str(db_path))
    auth = AuthService(
        str(db_path), registration_enabled=registration, password_hasher=_FAST_HASHER
    )
    binding = BindingService(store=BindingStore(str(db_path)))
    library = PackLibraryService(
        store=PackStore(str(db_path)),
        binding_service=binding,
        normalizer=IdentityNormalizer(),
        storage_dir=storage,
        batch_size=batch_size,
    )
    source = FakePackSource()

    async def _init() -> bytes:
        await auth.initialize()
        await binding.initialize()
        await library.initialize()
        return await auth.get_media_signing_key()

    key = asyncio.run(_init())
    app = create_web_app(
        auth=auth,
        binding=binding,
        packs=library,
        media_signing_key=key,
        config=WebConfig(base_url=BASE_URL, cors_allowed_origins=[SIDEBAR_ORIGIN]),
        pack_source=source,
        rate_limits=limits,
        lark_sidebar=lark_sidebar,
    )
    client = TestClient(app, base_url=BASE_URL)
    return Env(client, db_path, auth, library, source, storage)


def _register(client: TestClient, username: str = "alice") -> int:
    resp = client.post("/api/auth/register", json={"username": username, "password": "fake-pass-1"})
    assert resp.status_code == 201, resp.text
    return int(resp.json()["user"]["id"])


def _seed(env: Env, user_id: int, set_name: str = "fake_pack") -> tuple[int, list[int]]:
    store = PackStore(str(env.db_path))
    return asyncio.run(_add_pack(store, env.storage, user_id, set_name))


def test_health_and_meta(tmp_path: Path) -> None:
    env = _build(tmp_path, registration=False)
    assert env.client.get("/api/health").json() == {"status": "ok"}
    assert env.client.get("/api/meta").json()["registration_enabled"] is False
    resp = env.client.post("/api/auth/register", json={"username": "alice", "password": "x" * 9})
    assert resp.status_code == 403


def test_register_login_logout_and_cookie_flags(tmp_path: Path) -> None:
    env = _build(tmp_path)
    resp = env.client.post(
        "/api/auth/register", json={"username": "Alice", "password": "fake-pass-1"}
    )
    cookie = resp.headers["set-cookie"].lower()
    assert "httponly" in cookie and "secure" in cookie and "samesite=lax" in cookie
    assert env.client.get("/api/me").json()["user"]["username"] == "alice"

    env.client.post("/api/auth/logout")
    assert env.client.get("/api/me").status_code == 401

    bad = env.client.post("/api/auth/login", json={"username": "alice", "password": "wrong-pass"})
    assert bad.status_code == 401
    ok = env.client.post("/api/auth/login", json={"username": "alice", "password": "fake-pass-1"})
    assert ok.status_code == 200 and env.client.get("/api/me").status_code == 200
    assert env.client.get("/api/me").headers["cache-control"] == "no-store"


def test_register_validation_error(tmp_path: Path) -> None:
    env = _build(tmp_path)
    resp = env.client.post("/api/auth/register", json={"username": "a", "password": "fake-pass-1"})
    assert resp.status_code == 400 and "用户名" in resp.json()["detail"]


def test_login_rate_limited(tmp_path: Path) -> None:
    limits = RateLimits(login_user=SlidingWindowRateLimiter(2, 60))
    env = _build(tmp_path, limits=limits)
    _register(env.client)
    for _ in range(2):
        env.client.post("/api/auth/login", json={"username": "alice", "password": "wrong-pass"})
    resp = env.client.post("/api/auth/login", json={"username": "alice", "password": "fake-pass-1"})
    assert resp.status_code == 429 and "retry-after" in resp.headers


def test_cross_site_writes_are_rejected(tmp_path: Path) -> None:
    env = _build(tmp_path)
    _register(env.client)
    evil = env.client.post("/api/sync-token", headers={"Origin": "https://evil.example.test"})
    assert evil.status_code == 403
    fetch_meta = env.client.post("/api/sync-token", headers={"Sec-Fetch-Site": "cross-site"})
    assert fetch_meta.status_code == 403
    same = env.client.post("/api/sync-token", headers={"Origin": BASE_URL})
    assert same.status_code == 201


def test_oversized_body_rejected(tmp_path: Path) -> None:
    env = _build(tmp_path)
    resp = env.client.post(
        "/api/auth/login",
        content=b"{" + b" " * (70 * 1024) + b"}",
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code == 413


def test_management_requires_session(tmp_path: Path) -> None:
    env = _build(tmp_path)
    for method, path in [
        ("get", "/api/packs"),
        ("get", "/api/packs/1"),
        ("post", "/api/telegram/bind-code"),
        ("get", "/api/sync-token"),
        ("post", "/api/sync-token"),
    ]:
        assert getattr(env.client, method)(path).status_code == 401, path


def test_pack_management_flow(tmp_path: Path) -> None:
    env = _build(tmp_path)
    user_id = _register(env.client)
    first, items = _seed(env, user_id, "pack_a")
    second, _ = _seed(env, user_id, "pack_b")

    packs = env.client.get("/api/packs").json()["packs"]
    assert [p["id"] for p in packs] == [first, second]
    assert packs[0]["item_count"] == 2 and packs[0]["cover_url"].startswith(BASE_URL)

    resp = env.client.patch(f"/api/packs/{first}", json={"display_name": " 我的分组 "})
    assert resp.json()["pack"]["name"] == "我的分组"
    resp = env.client.patch(f"/api/packs/{first}", json={"display_name": None})
    assert resp.json()["pack"]["display_name"] is None
    resp = env.client.patch(f"/api/packs/{first}", json={"display_name": "x" * 65})
    assert resp.status_code == 422

    assert env.client.put("/api/packs/order", json={"pack_ids": [second]}).status_code == 400
    assert env.client.put("/api/packs/order", json={"pack_ids": [second, first]}).status_code == 204
    assert [p["id"] for p in env.client.get("/api/packs").json()["packs"]] == [second, first]

    resp = env.client.patch(f"/api/packs/{first}/items/{items[0]}", json={"is_disabled": True})
    assert resp.status_code == 204
    detail = env.client.get(f"/api/packs/{first}").json()["pack"]
    assert [i["is_disabled"] for i in detail["items"]] == [True, False]
    assert detail["items"][1]["is_animated"] is True

    assert env.client.delete(f"/api/packs/{first}").status_code == 204
    assert env.client.get(f"/api/packs/{first}").status_code == 404
    assert not (env.storage / f"{user_id}/pack_a/item0.png").exists()


def test_user_isolation(tmp_path: Path) -> None:
    env = _build(tmp_path)
    alice_id = _register(env.client, "alice")
    pack_id, items = _seed(env, alice_id)
    env.client.post("/api/auth/logout")
    _register(env.client, "bob")

    assert env.client.get("/api/packs").json()["packs"] == []
    assert env.client.get(f"/api/packs/{pack_id}").status_code == 404
    assert env.client.patch(f"/api/packs/{pack_id}", json={"is_enabled": False}).status_code == 404
    assert env.client.delete(f"/api/packs/{pack_id}").status_code == 404
    assert env.client.post(f"/api/packs/{pack_id}/resync").status_code == 404
    resp = env.client.patch(f"/api/packs/{pack_id}/items/{items[0]}", json={"is_disabled": True})
    assert resp.status_code == 404
    assert env.client.put("/api/packs/order", json={"pack_ids": [pack_id]}).status_code == 400
    # 会话访问素材也按账号隔离
    assert env.client.get(f"/api/media/{items[0]}").status_code == 404


def test_sync_token_and_sidebar_sync(tmp_path: Path) -> None:
    env = _build(tmp_path)
    user_id = _register(env.client)
    enabled, items = _seed(env, user_id, "pack_a")
    disabled, _ = _seed(env, user_id, "pack_b")
    env.client.patch(f"/api/packs/{disabled}", json={"is_enabled": False})
    env.client.patch(f"/api/packs/{enabled}/items/{items[0]}", json={"is_disabled": True})

    assert env.client.get("/api/sync-token").json() == {"token": None}
    issued = env.client.post("/api/sync-token").json()
    token = issued["plaintext"]
    assert token not in str(env.client.get("/api/sync-token").json())

    sync = TestClient(env.client.app, base_url=BASE_URL)
    assert sync.get("/api/sync/packs").status_code == 401
    resp = sync.get("/api/sync/packs", headers={"Authorization": f"Bearer {token}"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["version"] == 1
    assert body["lark_sidebar"] is None
    assert [p["id"] for p in body["packs"]] == [enabled]
    [item] = body["packs"][0]["items"]
    assert item["id"] == items[1]
    assert item["feishu_image_key"] == "img_fake_pack_a_1"
    assert item["width"] == 32 and item["is_animated"] is True
    assert "is_disabled" not in item

    # 签名 URL 无需 Cookie 或 Authorization 即可加载素材
    media = sync.get(item["url"].removeprefix(BASE_URL))
    assert media.status_code == 200 and media.headers["content-type"] == "image/png"
    assert media.headers["x-content-type-options"] == "nosniff"
    tampered = item["url"].removeprefix(BASE_URL).replace("sig=", "sig=0")
    assert sync.get(tampered).status_code == 401

    # Sync Token 不能访问管理接口
    assert sync.get("/api/packs", headers={"Authorization": f"Bearer {token}"}).status_code == 401

    env.client.post("/api/sync-token")  # 轮换
    rotated = sync.get("/api/sync/packs", headers={"Authorization": f"Bearer {token}"})
    assert rotated.status_code == 401
    env.client.delete("/api/sync-token")
    assert env.client.delete("/api/sync-token").status_code == 404


def test_cors_only_for_allowed_origin_on_sync_paths(tmp_path: Path) -> None:
    env = _build(tmp_path)
    preflight = env.client.options(
        "/api/sync/packs",
        headers={"Origin": SIDEBAR_ORIGIN, "Access-Control-Request-Method": "GET"},
    )
    assert preflight.status_code == 204
    assert preflight.headers["access-control-allow-origin"] == SIDEBAR_ORIGIN
    assert "access-control-allow-credentials" not in preflight.headers

    denied = env.client.options(
        "/api/sync/packs",
        headers={"Origin": "https://evil.example.test", "Access-Control-Request-Method": "GET"},
    )
    assert denied.status_code == 403
    assert "access-control-allow-origin" not in denied.headers

    mgmt = env.client.get("/api/packs", headers={"Origin": SIDEBAR_ORIGIN})
    assert "access-control-allow-origin" not in mgmt.headers


def test_telegram_bind_code_and_unbind(tmp_path: Path) -> None:
    env = _build(tmp_path)
    _register(env.client)
    resp = env.client.post("/api/telegram/bind-code")
    assert resp.status_code == 201
    code = resp.json()["code"]
    assert resp.json()["command"] == f"/bind {code}"

    binding = BindingService(store=BindingStore(str(env.db_path)))
    reply = asyncio.run(binding.handle_bind_command("telegram", "tg_fake_1", code))
    assert reply.startswith("绑定成功")
    assert env.client.get("/api/telegram/binding").json() == {"bound": True, "user_id": "tg_fake_1"}
    assert env.client.get("/api/me").json()["telegram"]["bound"] is True

    assert env.client.delete("/api/telegram/binding").status_code == 204
    assert env.client.get("/api/telegram/binding").json()["bound"] is False
    assert env.client.delete("/api/telegram/binding").status_code == 404


def test_resync_runs_in_background(tmp_path: Path) -> None:
    env = _build(tmp_path)
    user_id = _register(env.client)
    pack_id, _ = _seed(env, user_id, "pack_a")

    with env.client:
        resp = env.client.post(f"/api/packs/{pack_id}/resync")
        assert resp.status_code == 202
        for _ in range(50):
            status = env.client.get(f"/api/packs/{pack_id}").json()["pack"]["last_sync_status"]
            if status != "running":
                break
            asyncio.run(asyncio.sleep(0.02))
    assert env.source.calls == ["pack_a"]
    detail = env.client.get(f"/api/packs/{pack_id}").json()["pack"]
    assert detail["last_sync_status"] == "ok"
    # 来源包中只剩新贴纸：旧条目被标记移除，新条目入库
    assert [i["emoji"] for i in detail["items"]] == ["🆕"]


def test_static_mount_point(tmp_path: Path) -> None:
    static_dir = tmp_path / "web"
    static_dir.mkdir()
    (static_dir / "index.html").write_text("<html>console</html>", encoding="utf-8")
    env = _build(tmp_path)
    app = create_web_app(
        auth=env.auth,
        binding=BindingService(store=BindingStore(str(env.db_path))),
        packs=env.library,
        media_signing_key=b"k" * 32,
        config=WebConfig(base_url=BASE_URL, static_dir=str(static_dir)),
    )
    client = TestClient(app, base_url=BASE_URL)
    assert "console" in client.get("/").text
    assert client.get("/api/health").json() == {"status": "ok"}
    assert client.post("/api/packs/1/resync").status_code == 401


@pytest.mark.parametrize("path", ["/api/media/1", "/api/media/1?u=1&exp=1&sig=bad"])
def test_media_requires_auth(tmp_path: Path, path: str) -> None:
    env = _build(tmp_path)
    assert TestClient(env.client.app, base_url=BASE_URL).get(path).status_code == 401


def test_interrupted_resync_status_reset_on_startup(tmp_path: Path) -> None:
    env = _build(tmp_path)
    user_id = _register(env.client)
    pack_id, _ = _seed(env, user_id)
    asyncio.run(env.library.mark_sync_running(user_id, pack_id))
    asyncio.run(PackStore(str(env.db_path)).ensure_initialized())
    status = env.client.get(f"/api/packs/{pack_id}").json()["pack"]["last_sync_status"]
    assert status == "interrupted"


def test_delete_during_telegram_sync_returns_409(tmp_path: Path) -> None:
    """Telegram 入口同步途中，Web 删除同一包应返回 409，同步完成后数据与磁盘一致。"""
    env = _build(tmp_path, batch_size=2)
    user_id = _register(env.client)
    code = env.client.post("/api/telegram/bind-code").json()["code"]
    binding = BindingService(store=BindingStore(str(env.db_path)))
    assert asyncio.run(binding.handle_bind_command("telegram", "tg_fake_1", code)).startswith(
        "绑定成功"
    )

    second_batch_started = threading.Event()
    release = threading.Event()

    def _sticker(index: int) -> RemoteSticker:
        async def _fetch() -> StickerAsset:
            if index >= 2:
                second_batch_started.set()
                while not release.is_set():
                    await asyncio.sleep(0.01)
            return StickerAsset("telegram", "tg_fake_1", "image", "image/png", "a.png", _png(8, 8))

        return RemoteSticker(f"u{index}", f"f{index}", "😀", 8, 8, False, _fetch)

    remote = RemoteStickerPack("tg_pack", "TG Pack", [_sticker(i) for i in range(3)])
    with env.client:
        future = env.client.portal.start_task_soon(
            env.library.sync_pack, "telegram", "tg_fake_1", remote
        )
        try:
            assert second_batch_started.wait(5)
            [pack] = env.client.get("/api/packs").json()["packs"]
            resp = env.client.delete(f"/api/packs/{pack['id']}")
            assert resp.status_code == 409 and "正在同步" in resp.json()["detail"]
            assert env.client.post(f"/api/packs/{pack['id']}/resync").status_code == 409
        finally:
            release.set()
        result = future.result(timeout=5)

        assert result.status == "ok" and result.added == 3
        assert env.client.get(f"/api/packs/{pack['id']}").json()["pack"]["item_count"] == 3
        # 同步结束后删除成功，数据库与磁盘均不残留
        assert env.client.delete(f"/api/packs/{pack['id']}").status_code == 204
    with sqlite3.connect(env.db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM pack_items").fetchone()[0] == 0
    assert not list(env.storage.rglob("*.png"))
    assert user_id > 0


def test_identity_merge_during_sync_keeps_delete_and_resync_busy(tmp_path: Path) -> None:
    """未绑定 Web 的 TG 账号同步途中完成 Web 绑定（包转给新 user_id，pack_id 不变），
    控制台删除与重新同步仍返回 409；同步结束后删除无残留。"""
    env = _build(tmp_path, batch_size=2)
    _register(env.client)

    third_started = threading.Event()
    release = threading.Event()

    def _sticker(index: int) -> RemoteSticker:
        async def _fetch() -> StickerAsset:
            if index == 2:
                third_started.set()
                while not release.is_set():
                    await asyncio.sleep(0.01)
            return StickerAsset("telegram", "tg_fake_2", "image", "image/png", "a.png", _png(8, 8))

        return RemoteSticker(f"m{index}", f"mf{index}", "😀", 8, 8, False, _fetch)

    remote = RemoteStickerPack("merge_pack", "Merge Pack", [_sticker(i) for i in range(3)])
    with env.client:
        future = env.client.portal.start_task_soon(
            env.library.sync_pack, "telegram", "tg_fake_2", remote
        )
        try:
            assert third_started.wait(5)
            _bind_and_assert_busy(env)
        finally:
            # 断言失败时也放行下载，避免后台同步任务挂起测试
            release.set()
        result = future.result(timeout=5)
        assert result.status == "ok" and result.added == 3
        [pack] = env.client.get("/api/packs").json()["packs"]
        assert env.client.delete(f"/api/packs/{pack['id']}").status_code == 204
    with sqlite3.connect(env.db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM pack_items").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM packs").fetchone()[0] == 0
    assert not list(env.storage.rglob("*.png"))


def _bind_and_assert_busy(env: Env) -> None:
    code = env.client.post("/api/telegram/bind-code").json()["code"]
    binding = BindingService(store=BindingStore(str(env.db_path)))
    reply = asyncio.run(binding.handle_bind_command("telegram", "tg_fake_2", code))
    assert reply.startswith("绑定成功"), reply

    [pack] = env.client.get("/api/packs").json()["packs"]
    deleted = env.client.delete(f"/api/packs/{pack['id']}")
    assert deleted.status_code == 409 and "正在同步" in deleted.json()["detail"]
    assert env.client.post(f"/api/packs/{pack['id']}/resync").status_code == 409


def test_relogin_during_real_delete_cleanup_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """真实删除流程：DB 已删、文件清理未完成时，同账号同名包从 Telegram 重登被拒；
    清理完成后重登成功，素材完整可读。"""
    env = _build(tmp_path)
    user_id = _register(env.client)
    code = env.client.post("/api/telegram/bind-code").json()["code"]
    binding = BindingService(store=BindingStore(str(env.db_path)))
    assert asyncio.run(binding.handle_bind_command("telegram", "tg_fake_1", code)).startswith(
        "绑定成功"
    )

    def _remote() -> RemoteStickerPack:
        def _sticker(index: int) -> RemoteSticker:
            async def _fetch() -> StickerAsset:
                content = _png(8 + index, 8)
                return StickerAsset("telegram", "tg_fake_1", "image", "image/png", "a.png", content)

            return RemoteSticker(f"u{index}", f"f{index}", "😀", 8, 8, False, _fetch)

        return RemoteStickerPack("tg_pack", "TG Pack", [_sticker(i) for i in range(3)])

    cleanup_started = threading.Event()
    release_cleanup = threading.Event()
    original_remove = env.library._remove_file  # pylint: disable=protected-access

    def _paused_remove(relative_path: str) -> None:
        # 在 to_thread 的工作线程中执行，阻塞不会卡住事件循环
        cleanup_started.set()
        assert release_cleanup.wait(5)
        original_remove(relative_path)

    async def _flow() -> None:
        first = await env.library.sync_pack("telegram", "tg_fake_1", _remote())
        assert first.status == "ok" and first.added == 3

        monkeypatch.setattr(env.library, "_remove_file", _paused_remove)
        delete_task = asyncio.create_task(env.library.delete_pack(user_id, first.pack_id))
        assert await asyncio.to_thread(cleanup_started.wait, 5)
        # 此时包记录已提交删除，若按 pack_id 互斥，新登记会拿到新 ID 绕过
        assert await env.library.get_user_pack_detail(user_id, first.pack_id) is None
        with pytest.raises(PackBusyError, match="正在删除"):
            await env.library.sync_pack("telegram", "tg_fake_1", _remote())
        assert env.library.is_pack_busy(user_id, "TG_PACK")

        release_cleanup.set()
        assert await delete_task is True
        assert not env.library.is_pack_busy(user_id, "tg_pack")
        monkeypatch.setattr(env.library, "_remove_file", original_remove)

        second = await env.library.sync_pack("telegram", "tg_fake_1", _remote())
        assert second.status == "ok" and second.added == 3 and second.pack_id != first.pack_id

    asyncio.run(_flow())

    detail = env.client.get("/api/packs").json()["packs"][0]
    assert detail["item_count"] == 3
    items = env.client.get(f"/api/packs/{detail['id']}").json()["pack"]["items"]
    for index, item in enumerate(items):
        media = env.client.get(item["url"].removeprefix(BASE_URL))
        assert media.status_code == 200 and media.content == _png(8 + index, 8)
    assert len(list(env.storage.rglob("*.png"))) == 3


# ---- 飞书侧边栏补丁包 ----

ROOT = Path(__file__).resolve().parent.parent


def _bundle(tmp_path: Path) -> LarkSidebarBundle:
    out = tmp_path / "lark-sidebar"
    subprocess.run(
        [sys.executable, str(ROOT / "lark_sidebar" / "build_bundle.py"), "--out", str(out)],
        check=True,
        capture_output=True,
    )
    bundle = load_lark_sidebar_bundle(str(out))
    assert bundle is not None
    return bundle


def test_lark_sidebar_endpoints_are_public_and_match_manifest(tmp_path: Path) -> None:
    bundle = _bundle(tmp_path)
    env = _build(tmp_path, lark_sidebar=bundle)
    anon = TestClient(env.client.app, base_url=BASE_URL)

    meta = anon.get("/api/lark-sidebar")
    assert meta.status_code == 200
    assert meta.json() == {
        "version": bundle.version,
        "file": bundle.file_name,
        "size": bundle.size,
        "sha256": bundle.sha256,
    }
    assert meta.headers["cache-control"] == "no-store"

    download = anon.get("/api/lark-sidebar/download")
    assert download.status_code == 200
    assert download.headers["content-type"] == "application/gzip"
    assert bundle.file_name in download.headers["content-disposition"]
    assert hashlib.sha256(download.content).hexdigest() == bundle.sha256

    installer = anon.get("/api/lark-sidebar/install.sh")
    assert installer.status_code == 200
    assert installer.text.startswith("#!/bin/sh")
    assert installer.headers["content-type"].startswith("text/plain")
    # 补丁包与安装脚本不含任何实例地址
    assert BASE_URL.encode() not in download.content
    assert BASE_URL not in installer.text

    # 不开放跨域
    cross = anon.get("/api/lark-sidebar", headers={"Origin": SIDEBAR_ORIGIN})
    assert "access-control-allow-origin" not in cross.headers


def test_sync_packs_reports_bundled_sidebar_version(tmp_path: Path) -> None:
    bundle = _bundle(tmp_path)
    env = _build(tmp_path, lark_sidebar=bundle)
    _register(env.client)
    token = env.client.post("/api/sync-token").json()["plaintext"]
    body = env.client.get("/api/sync/packs", headers={"Authorization": f"Bearer {token}"}).json()
    assert body["lark_sidebar"] == {"version": bundle.version}


def test_lark_sidebar_hot_update_endpoints(tmp_path: Path) -> None:
    bundle = _bundle(tmp_path)
    env = _build(tmp_path, lark_sidebar=bundle)
    anon = TestClient(env.client.app, base_url=BASE_URL)

    meta = anon.get("/api/lark-sidebar/hot")
    assert meta.status_code == 200
    assert meta.json() == {
        "protocol": bundle.hot_protocol,
        "version": bundle.version,
        "size": bundle.sidebar_size,
        "sha256": bundle.sidebar_sha256,
    }
    assert meta.headers["cache-control"] == "no-store"

    script = anon.get(f"/api/lark-sidebar/sidebar.js?v={bundle.version}")
    assert script.status_code == 200
    assert script.headers["content-type"] == "text/javascript; charset=utf-8"
    assert script.headers["cache-control"] == "no-store"
    assert len(script.content) == bundle.sidebar_size
    assert hashlib.sha256(script.content).hexdigest() == bundle.sidebar_sha256
    assert f"var STICKERHUB_LARK_VERSION = '{bundle.version}';" in script.text
    # 与公开源码一致，不含实例地址；不开放跨域
    assert BASE_URL not in script.text
    cross = anon.get("/api/lark-sidebar/hot", headers={"Origin": SIDEBAR_ORIGIN})
    assert "access-control-allow-origin" not in cross.headers


def test_lark_sidebar_hot_update_rate_limited(tmp_path: Path) -> None:
    limits = RateLimits(sidebar_hot_ip=SlidingWindowRateLimiter(2, 60))
    env = _build(tmp_path, limits=limits, lark_sidebar=_bundle(tmp_path))
    assert env.client.get("/api/lark-sidebar/hot").status_code == 200
    assert env.client.get("/api/lark-sidebar/sidebar.js").status_code == 200
    assert env.client.get("/api/lark-sidebar/hot").status_code == 429
    # 与补丁包下载分开计数
    assert env.client.get("/api/lark-sidebar").status_code == 200


def test_lark_sidebar_endpoints_404_without_bundle(tmp_path: Path) -> None:
    env = _build(tmp_path)
    for path in (
        "/api/lark-sidebar",
        "/api/lark-sidebar/download",
        "/api/lark-sidebar/install.sh",
        "/api/lark-sidebar/hot",
        "/api/lark-sidebar/sidebar.js",
    ):
        assert env.client.get(path).status_code == 404


def test_lark_sidebar_download_rate_limited(tmp_path: Path) -> None:
    limits = RateLimits(sidebar_download_ip=SlidingWindowRateLimiter(2, 60))
    env = _build(tmp_path, limits=limits, lark_sidebar=_bundle(tmp_path))
    assert env.client.get("/api/lark-sidebar").status_code == 200
    assert env.client.get("/api/lark-sidebar/download").status_code == 200
    assert env.client.get("/api/lark-sidebar/install.sh").status_code == 429


def _sync_token(env: Env) -> str:
    return str(env.client.post("/api/sync-token").json()["plaintext"])


def _item_key(env: Env, item_id: int) -> str | None:
    with sqlite3.connect(env.db_path) as conn:
        row = conn.execute("SELECT feishu_image_key FROM pack_items WHERE id = ?", (item_id,))
        return row.fetchone()[0]


def test_sidebar_reports_feishu_key(tmp_path: Path) -> None:
    env = _build(tmp_path)
    user_id = _register(env.client)
    _, items = _seed(env, user_id, "pack_a")
    token = _sync_token(env)
    # 侧边栏请求：独立客户端、无会话 Cookie；飞书 file:// 页面的写请求不带可校验的 Origin
    sidebar = TestClient(env.client.app, base_url=BASE_URL)
    headers = {"Authorization": f"Bearer {token}", "Sec-Fetch-Site": "cross-site"}
    url = f"/api/sync/items/{items[0]}/feishu-key"

    resp = sidebar.put(url, json={"image_key": "img_v3_fake_client_key"}, headers=headers)
    assert resp.status_code == 204
    assert _item_key(env, items[0]) == "img_v3_fake_client_key"
    synced = sidebar.get("/api/sync/packs", headers=headers).json()["packs"][0]["items"][0]
    assert synced["feishu_image_key"] == "img_v3_fake_client_key"

    # 覆盖上报（key 失效后重新上传）
    resp = sidebar.put(url, json={"image_key": "img_v3_fake_client_key2"}, headers=headers)
    assert resp.status_code == 204 and _item_key(env, items[0]) == "img_v3_fake_client_key2"


@pytest.mark.parametrize(
    "image_key", ["", "a" * 129, "img v3", "img_v3/../x", '"img_v3_x"', "img_v3_中"]
)
def test_sidebar_feishu_key_rejects_invalid_format(tmp_path: Path, image_key: str) -> None:
    env = _build(tmp_path)
    user_id = _register(env.client)
    _, items = _seed(env, user_id, "pack_a")
    token = _sync_token(env)
    resp = env.client.put(
        f"/api/sync/items/{items[0]}/feishu-key",
        json={"image_key": image_key},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 422
    assert _item_key(env, items[0]) == "img_fake_pack_a_0"


def test_sidebar_feishu_key_requires_sync_token(tmp_path: Path) -> None:
    env = _build(tmp_path)
    user_id = _register(env.client)
    _, items = _seed(env, user_id, "pack_a")
    url = f"/api/sync/items/{items[0]}/feishu-key"
    body = {"image_key": "img_v3_fake"}
    anon = TestClient(env.client.app, base_url=BASE_URL)

    assert anon.put(url, json=body).status_code == 401
    assert anon.put(url, json=body, headers={"Authorization": "Bearer bogus"}).status_code == 401
    # 会话 Cookie 不能代替 Sync Token
    assert env.client.put(url, json=body).status_code == 401
    # 无 Bearer 的跨站写请求仍按原规则拒绝
    cross = anon.put(url, json=body, headers={"Origin": "https://evil.example.test"})
    assert cross.status_code == 403
    assert _item_key(env, items[0]) == "img_fake_pack_a_0"


def test_sidebar_feishu_key_is_scoped_to_visible_items_of_owner(tmp_path: Path) -> None:
    env = _build(tmp_path)
    alice = _register(env.client, "alice")
    pack_a, items_a = _seed(env, alice, "pack_a")
    hidden_pack, hidden_items = _seed(env, alice, "pack_hidden")
    env.client.patch(f"/api/packs/{hidden_pack}", json={"is_enabled": False})
    env.client.patch(f"/api/packs/{pack_a}/items/{items_a[1]}", json={"is_disabled": True})
    alice_token = _sync_token(env)

    bob_client = TestClient(env.client.app, base_url=BASE_URL)
    bob = _register(bob_client, "bob")
    _, items_b = _seed(env, bob, "pack_b")

    headers = {"Authorization": f"Bearer {alice_token}"}
    body = {"image_key": "img_v3_fake_attack"}
    for item_id in (items_b[0], items_a[1], hidden_items[0], 999999):
        resp = env.client.put(f"/api/sync/items/{item_id}/feishu-key", json=body, headers=headers)
        assert resp.status_code == 404, item_id
        assert resp.json() == {"detail": "贴纸不存在"}
    assert _item_key(env, items_b[0]) == "img_fake_pack_b_0"
    assert _item_key(env, items_a[1]) == "img_fake_pack_a_1"
    assert _item_key(env, hidden_items[0]) == "img_fake_pack_hidden_0"


def test_sidebar_feishu_key_rate_limited_by_sync_token(tmp_path: Path) -> None:
    limits = RateLimits(sync_token=SlidingWindowRateLimiter(2, 60))
    env = _build(tmp_path, limits=limits)
    user_id = _register(env.client)
    _, items = _seed(env, user_id, "pack_a")
    headers = {"Authorization": f"Bearer {_sync_token(env)}"}
    url = f"/api/sync/items/{items[0]}/feishu-key"
    codes = [
        env.client.put(url, json={"image_key": f"img_v3_k{i}"}, headers=headers).status_code
        for i in range(3)
    ]
    assert codes == [204, 204, 429]


def test_cors_preflight_allows_feishu_key_put(tmp_path: Path) -> None:
    env = _build(tmp_path)
    preflight = env.client.options(
        "/api/sync/items/1/feishu-key",
        headers={"Origin": SIDEBAR_ORIGIN, "Access-Control-Request-Method": "PUT"},
    )
    assert preflight.status_code == 204
    assert "PUT" in preflight.headers["access-control-allow-methods"]
    assert "Content-Type" in preflight.headers["access-control-allow-headers"]


def test_oversized_bearer_sync_write_still_rejected(tmp_path: Path) -> None:
    env = _build(tmp_path)
    resp = env.client.put(
        "/api/sync/items/1/feishu-key",
        content=b"x" * (70 * 1024),
        headers={"Authorization": "Bearer fake", "Content-Type": "application/json"},
    )
    assert resp.status_code == 413
