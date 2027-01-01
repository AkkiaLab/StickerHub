import asyncio
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from argon2 import PasswordHasher
from fastapi.testclient import TestClient
from test_emoji_packs import REGISTRY, FakeMarket, _png

from stickerhub.adapters.web_app import WebConfig, create_web_app
from stickerhub.services.auth import AuthService
from stickerhub.services.binding import BindingService, BindingStore
from stickerhub.services.emoji_packs import EmojiPackService
from stickerhub.services.pack_library import PackLibraryService, default_sticker_storage_dir
from stickerhub.services.pack_store import PackStore
from stickerhub.services.recent_stickers import (
    RECENT_EMOJI_ID_PATTERN,
    RECENT_EMOJI_TABLE,
    RecentStickerService,
)
from stickerhub.utils.media_signing import sign_media

# 以下域名、账号、Emoji 包与 key 均为虚构测试数据
BASE_URL = "https://sticker.example.test"
_FAST_HASHER = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1)


class _Identity:
    async def normalize(self, asset):
        return asset


@dataclass
class Env:
    client: TestClient
    emoji: EmojiPackService
    auth: AuthService
    recents: RecentStickerService
    emoji_recents: RecentStickerService


def _build(tmp_path: Path, sync: bool = True, auto_sync: bool = False) -> Env:
    db_path = tmp_path / "data" / "stickerhub.db"
    auth = AuthService(str(db_path), registration_enabled=True, password_hasher=_FAST_HASHER)
    binding = BindingService(store=BindingStore(str(db_path)))
    library = PackLibraryService(
        store=PackStore(str(db_path)),
        binding_service=binding,
        normalizer=_Identity(),
        storage_dir=default_sticker_storage_dir(str(db_path)),
    )
    market = FakeMarket()
    emoji = EmojiPackService(str(db_path), fetch=market.fetch, registry_url=REGISTRY)
    recents = RecentStickerService(str(db_path))
    emoji_recents = RecentStickerService(
        str(db_path), table=RECENT_EMOJI_TABLE, entry_pattern=RECENT_EMOJI_ID_PATTERN
    )

    async def _init() -> bytes:
        await auth.initialize()
        await binding.initialize()
        await library.initialize()
        await emoji.initialize()
        await recents.initialize()
        await auth.ensure_admin("root", "fake-admin-pass")
        if sync:
            await emoji.sync()
        return await auth.get_media_signing_key()

    key = asyncio.run(_init())
    app = create_web_app(
        auth=auth,
        binding=binding,
        packs=library,
        media_signing_key=key,
        config=WebConfig(base_url=BASE_URL),
        recents=recents,
        emoji=emoji,
        emoji_recents=emoji_recents,
        emoji_auto_sync=auto_sync,
    )
    return Env(TestClient(app, base_url=BASE_URL), emoji, auth, recents, emoji_recents)


def _user_headers(env: Env, username: str = "alice") -> dict[str, str]:
    client = env.client
    resp = client.post("/api/auth/register", json={"username": username, "password": "fake-pass-1"})
    assert resp.status_code == 201, resp.text
    token = client.post("/api/sync-tokens", json={}).json()["plaintext"]
    client.post("/api/auth/logout")
    return {"Authorization": f"Bearer {token}", "Sec-Fetch-Site": "cross-site"}


def _admin_client(env: Env) -> TestClient:
    client = TestClient(env.client.app, base_url=BASE_URL)
    resp = client.post("/api/auth/login", json={"username": "root", "password": "fake-admin-pass"})
    assert resp.status_code == 200, resp.text
    return client


def test_sidebar_lists_emoji_packs_with_signed_image_urls(tmp_path: Path) -> None:
    env = _build(tmp_path)
    headers = _user_headers(env)
    sidebar = TestClient(env.client.app, base_url=BASE_URL)
    body = sidebar.get("/api/sync/emoji-packs", headers=headers).json()
    assert body["version"] == 1 and body["revision"] > 0
    assert [p["id"] for p in body["packs"]] == ["fake-official", "fake-tenant"]
    official = body["packs"][0]
    assert official["groups"] == [{"id": "faces", "name": "笑脸"}]
    first = official["items"][0]
    assert (first["key"], first["label"], first["group"]) == ("FAKE_SMILE", "微笑", "faces")
    assert first["url"].startswith(BASE_URL + "/api/emoji-media/")
    # 签名地址不带 Cookie 与 Authorization 也能加载
    anon = TestClient(env.client.app, base_url=BASE_URL)
    resp = anon.get(first["url"].removeprefix(BASE_URL))
    assert resp.status_code == 200 and resp.content == _png(0)
    assert resp.headers["content-type"] == "image/png"
    assert "sandbox" in resp.headers["content-security-policy"]
    # 篡改签名、过期或未签名一律 401
    parsed = urlparse(first["url"])
    query = parse_qs(parsed.query)
    bad = f"{parsed.path}?u={query['u'][0]}&exp={query['exp'][0]}&sig={'0' * 64}"
    assert anon.get(bad).status_code == 401
    expired = f"{parsed.path}?u={query['u'][0]}&exp={int(time.time()) - 10}&sig={query['sig'][0]}"
    assert anon.get(expired).status_code == 401
    assert anon.get(parsed.path).status_code == 401
    # 同一账号、同一过期时间的贴纸素材签名不能用于 Emoji 图片（消息前缀不同）
    key = asyncio.run(env.auth.get_media_signing_key())
    item_id = int(parsed.path.rsplit("/", 1)[1])
    sticker_sig = sign_media(key, int(query["u"][0]), item_id, int(query["exp"][0]))
    forged = f"{parsed.path}?u={query['u'][0]}&exp={query['exp'][0]}&sig={sticker_sig}"
    assert anon.get(forged).status_code == 401
    # 签名绑定账号：换成其他账号 ID 失效
    assert (
        anon.get(f"{parsed.path}?u=999&exp={query['exp'][0]}&sig={query['sig'][0]}").status_code
        == 401
    )
    # 无 Sync Token 不能列出
    assert anon.get("/api/sync/emoji-packs").status_code == 401


def test_disabled_pack_is_hidden_from_sidebar_and_media(tmp_path: Path) -> None:
    env = _build(tmp_path)
    headers = _user_headers(env)
    items = env.client.get("/api/sync/emoji-packs", headers=headers).json()["packs"][1]["items"]
    admin = _admin_client(env)
    assert (
        admin.patch("/api/admin/emoji-packs/fake-tenant", json={"is_enabled": False}).status_code
        == 204
    )
    body = env.client.get("/api/sync/emoji-packs", headers=headers).json()
    assert [p["id"] for p in body["packs"]] == ["fake-official"]
    assert env.client.get(items[0]["url"].removeprefix(BASE_URL)).status_code == 404


def test_admin_endpoints_require_admin_session(tmp_path: Path) -> None:
    env = _build(tmp_path, sync=False)
    headers = _user_headers(env)
    anon = TestClient(env.client.app, base_url=BASE_URL)
    assert anon.get("/api/admin/emoji-packs").status_code == 401
    # Sync Token 不能访问管理接口
    assert anon.get("/api/admin/emoji-packs", headers=headers).status_code == 401
    user = TestClient(env.client.app, base_url=BASE_URL)
    user.post("/api/auth/login", json={"username": "alice", "password": "fake-pass-1"})
    assert user.get("/api/admin/emoji-packs").status_code == 403
    assert user.post("/api/admin/emoji-packs/sync", json={}).status_code == 403
    assert user.delete("/api/admin/emoji-packs/fake-tenant").status_code == 403


def test_admin_sync_update_and_delete(tmp_path: Path) -> None:
    env = _build(tmp_path, sync=False)
    admin = _admin_client(env)
    assert admin.get("/api/admin/emoji-packs").json() == {
        "syncing": False,
        "last_sync": None,
        "packs": [],
    }
    # 跨站写请求照常拒绝
    cross = admin.post(
        "/api/admin/emoji-packs/sync", json={}, headers={"Origin": "https://evil.example.test"}
    )
    assert cross.status_code == 403
    with admin:
        assert admin.post("/api/admin/emoji-packs/sync", json={}).status_code == 202
        for _ in range(100):
            state = admin.get("/api/admin/emoji-packs").json()
            if not state["syncing"] and state["last_sync"]:
                break
            time.sleep(0.02)
    assert state["last_sync"]["status"] == "ok"
    assert [(p["id"], p["ready_count"]) for p in state["packs"]] == [
        ("fake-official", 2),
        ("fake-tenant", 2),
    ]
    assert (
        admin.patch("/api/admin/emoji-packs/fake-official", json={"sort_order": 5}).status_code
        == 204
    )
    assert admin.patch("/api/admin/emoji-packs/nope", json={"is_enabled": False}).status_code == 404
    assert (
        admin.patch("/api/admin/emoji-packs/fake-official", json={"name": "x"}).status_code == 422
    )
    assert admin.delete("/api/admin/emoji-packs/fake-tenant").status_code == 204
    assert admin.delete("/api/admin/emoji-packs/fake-tenant").status_code == 404
    packs = admin.get("/api/admin/emoji-packs").json()["packs"]
    assert [(p["id"], p["is_deleted"], p["item_count"]) for p in packs] == [
        ("fake-tenant", True, 0),
        ("fake-official", False, 2),
    ]
    assert admin.post("/api/admin/emoji-packs/sync", json={"pack_ids": ["../x"]}).status_code == 422


def test_recent_emoji_sync_is_separate_from_sticker_recents(tmp_path: Path) -> None:
    env = _build(tmp_path, sync=False)
    headers = _user_headers(env)
    now = int(time.time() * 1000)
    client = env.client
    resp = client.post(
        "/api/sync/recent-emoji",
        json={
            "used": [
                {"id": "FAKE_SMILE", "used_at": now - 10},
                {"id": "7000000000000000001", "used_at": now},
            ]
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert [i["id"] for i in body["items"]] == ["7000000000000000001", "FAKE_SMILE"]
    assert "packs" not in body and body["max"] == 40
    # 另一台设备读到同样的列表；移除后不再出现
    assert [
        i["id"] for i in client.get("/api/sync/recent-emoji", headers=headers).json()["items"]
    ] == [
        "7000000000000000001",
        "FAKE_SMILE",
    ]
    removed = client.post(
        "/api/sync/recent-emoji",
        json={"removed": [{"id": "FAKE_SMILE", "removed_at": now + 1}]},
        headers=headers,
    ).json()
    assert [i["id"] for i in removed["items"]] == ["7000000000000000001"]
    # 与贴纸最近使用互不影响
    assert client.get("/api/sync/recent", headers=headers).json()["items"] == []
    # 其他账号看不到
    other = _user_headers(env, "bob")
    assert client.get("/api/sync/recent-emoji", headers=other).json()["items"] == []


@pytest.mark.parametrize(
    "body",
    [
        {"used": [{"id": "native:SMILE", "used_at": 1}]},
        {"used": [{"id": "1:2", "used_at": 1}]},
        {"used": [{"id": "x" * 65, "used_at": 1}]},
        {"used": [{"id": "SMILE", "used_at": 0}]},
        {"packs": []},
    ],
)
def test_recent_emoji_rejects_invalid_body(tmp_path: Path, body: dict) -> None:
    env = _build(tmp_path, sync=False)
    headers = _user_headers(env)
    assert env.client.post("/api/sync/recent-emoji", json=body, headers=headers).status_code == 422


def test_emoji_endpoints_absent_when_disabled(tmp_path: Path) -> None:
    env = _build(tmp_path, sync=False)
    app = create_web_app(
        auth=env.auth,
        binding=BindingService(store=BindingStore(str(tmp_path / "data" / "stickerhub.db"))),
        packs=PackLibraryService(
            store=PackStore(str(tmp_path / "data" / "stickerhub.db")),
            binding_service=BindingService(
                store=BindingStore(str(tmp_path / "data" / "stickerhub.db"))
            ),
            normalizer=_Identity(),
            storage_dir=tmp_path / "s",
        ),
        media_signing_key=b"k" * 32,
        config=WebConfig(base_url=BASE_URL),
    )
    client = TestClient(app, base_url=BASE_URL)
    headers = _user_headers(
        Env(client, env.emoji, env.auth, env.recents, env.emoji_recents), "carol"
    )
    assert client.get("/api/sync/emoji-packs", headers=headers).status_code == 404
    assert client.get("/api/sync/recent-emoji", headers=headers).status_code == 404


def test_auto_sync_on_startup_only_when_empty(tmp_path: Path) -> None:
    env = _build(tmp_path, sync=False, auto_sync=True)
    with env.client:
        for _ in range(100):
            if env.emoji.last_sync and not env.emoji.syncing:
                break
            time.sleep(0.02)
    assert env.emoji.last_sync is not None and env.emoji.last_sync.status == "ok"
    # 库里已有包：再次启动不自动同步
    env.emoji.last_sync = None
    with env.client:
        time.sleep(0.05)
    assert env.emoji.last_sync is None
