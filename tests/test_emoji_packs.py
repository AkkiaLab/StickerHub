import asyncio
import hashlib
import json
import logging
import struct
from pathlib import Path

import httpx
import pytest

from stickerhub.adapters.web_app import _emoji_sync_json
from stickerhub.services import emoji_packs
from stickerhub.services.database import connect
from stickerhub.services.emoji_packs import (
    DEFAULT_REACTION_CDN_BASE,
    DEFAULT_STATIC_CDN_BASE,
    EmojiPackService,
    EmojiSyncBusyError,
    image_url_for,
    parse_pack,
    parse_registry,
    sniff_image,
)

# 以下市场地址、包、Emoji key 与图片 key 均为虚构测试数据
REGISTRY = "https://market.example.test/repo/main/registry.json"
REACTION = "https://sf3-cn.feishucdn.com/obj/lark-reaction-cn/"
STATIC = "https://s3-imfile.feishucdn.com/static-resource/v1/"


def _png(seed: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", 8, 8, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + ihdr + bytes([seed]) * 4


def _official_pack() -> dict:
    return {
        "id": "fake-official",
        "reactionCdnBase": REACTION,
        "groups": [
            {
                "id": "faces",
                "name": "笑脸",
                "items": [
                    {"key": "FAKE_SMILE", "label": "微笑", "imageKey": "emoji_fake_smile.png"},
                    {"key": "FAKE_LAUGH", "label": "大笑", "imageKey": "emoji_fake_laugh.png"},
                ],
            }
        ],
    }


def _tenant_pack() -> dict:
    return {
        "id": "fake-tenant",
        "cdnBase": STATIC,
        "reactionCdnBase": REACTION,
        "groups": [{"id": "cats", "name": "猫猫", "count": 2}],
        "items": [
            ["7000000000000000001", "猫猫点头", "v3_fake_cat_nod", 0],
            ["7000000000000000002", "猫猫摇头", "v3_fake_cat_shake", 0],
        ],
    }


class FakeMarket:
    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.calls: list[str] = []
        self.set_pack("fake-official", _official_pack())
        self.set_pack("fake-tenant", _tenant_pack(), scope="tenant")
        for i, key in enumerate(("emoji_fake_smile.png", "emoji_fake_laugh.png")):
            self.files[REACTION + key] = _png(i)
        for i, key in enumerate(("v3_fake_cat_nod", "v3_fake_cat_shake")):
            self.files[STATIC + key] = _png(10 + i)

    def set_pack(self, pack_id: str, data: dict, scope: str = "public") -> None:
        raw = json.dumps(data).encode()
        self.files[f"https://market.example.test/repo/main/packs/{pack_id}.json"] = raw
        registry = json.loads(self.files.get(REGISTRY, b'{"packs": []}'))
        registry["packs"] = [p for p in registry["packs"] if p["id"] != pack_id]
        registry["packs"].append(
            {
                "id": pack_id,
                "name": f"{pack_id} 名称",
                "scope": scope,
                "packUrl": f"packs/{pack_id}.json",
                "sha256": hashlib.sha256(raw).hexdigest(),
            }
        )
        self.files[REGISTRY] = json.dumps(registry).encode()

    async def fetch(self, url: str, max_bytes: int) -> bytes:
        self.calls.append(url)
        if url not in self.files:
            raise ValueError("HTTP 404")
        data = self.files[url]
        if len(data) > max_bytes:
            raise ValueError("too large")
        return data


def _service(tmp_path: Path, market: FakeMarket) -> EmojiPackService:
    service = EmojiPackService(str(tmp_path / "data" / "stickerhub.db"), fetch=market.fetch)
    service._registry_url = REGISTRY  # pylint: disable=protected-access
    asyncio.run(service.initialize())
    return service


def _sync(service: EmojiPackService, pack_ids: list[str] | None = None):
    return asyncio.run(service.sync(pack_ids))


def _ready(service: EmojiPackService) -> dict[str, list[str]]:
    packs = asyncio.run(service.list_packs(include_items=True, for_sync=True))
    return {p.pack_id: [i.key for i in p.items] for p in packs}


def test_parse_registry_keeps_only_same_origin_https_packs() -> None:
    raw = json.dumps(
        {
            "packs": [
                {"id": "ok", "name": "好", "packUrl": "packs/ok.json", "scope": "tenant"},
                {"id": "evil", "packUrl": "https://evil.example.test/p.json"},
                {"id": "http", "packUrl": "http://market.example.test/p.json"},
                {"id": "../bad", "packUrl": "packs/bad.json"},
                {"id": "ok", "packUrl": "packs/dup.json"},
                {"id": "nourl"},
            ]
        }
    ).encode()
    packs = parse_registry(raw, REGISTRY)
    assert [p.id for p in packs] == ["ok"]
    assert packs[0].pack_url == "https://market.example.test/repo/main/packs/ok.json"
    assert packs[0].scope == "tenant" and packs[0].name == "好"
    with pytest.raises(ValueError):
        parse_registry(b"[]", REGISTRY)


def test_parse_pack_supports_both_formats_and_skips_bad_items() -> None:
    official = parse_pack(json.dumps(_official_pack()).encode())
    assert [(e.key, e.label, e.group_name) for e in official.entries] == [
        ("FAKE_SMILE", "微笑", "笑脸"),
        ("FAKE_LAUGH", "大笑", "笑脸"),
    ]
    data = _tenant_pack()
    data["cdnBase"] = "https://evil.example.test/"
    data["items"] += [
        ["bad key", "空格", "v3_x", 0],
        ["7000000000000000001", "重复", "v3_dup", 0],
        ["7000000000000000003", "坏图片", "../../etc/passwd", 0],
        ["7000000000000000004", "", "v3_fake_nolabel", 9],
    ]
    tenant = parse_pack(json.dumps(data).encode())
    assert [e.key for e in tenant.entries] == [
        "7000000000000000001",
        "7000000000000000002",
        "7000000000000000004",
    ]
    assert tenant.entries[0].group_id == "cats"
    # 没有名称时用 key，分组下标越界时不归组
    assert tenant.entries[2].label == "7000000000000000004" and tenant.entries[2].group_id == ""
    # 非飞书 CDN 的前缀一律换回默认前缀
    assert tenant.static_base == DEFAULT_STATIC_CDN_BASE
    assert tenant.reaction_base == REACTION


def test_image_url_for_picks_cdn_and_rejects_unsafe_keys() -> None:
    assert image_url_for("emoji_a.png", STATIC, REACTION) == REACTION + "emoji_a.png"
    assert image_url_for("v3_abc", STATIC, REACTION) == STATIC + "v3_abc"
    assert image_url_for("a/../b.png", STATIC, REACTION) is None
    assert image_url_for("..png", STATIC, DEFAULT_REACTION_CDN_BASE) is None
    assert image_url_for("v3_abc", "https://evil.example.test/", REACTION) is None
    assert image_url_for("v3_abc", "https://feishucdn.com.evil.test/", REACTION) is None


def test_sniff_image() -> None:
    assert sniff_image(_png(1)) == "image/png"
    assert sniff_image(b"GIF89a....") == "image/gif"
    assert sniff_image(b"RIFF\x00\x00\x00\x00WEBPVP8 ") == "image/webp"
    assert sniff_image(b"\xff\xd8\xff\xe0") == "image/jpeg"
    assert sniff_image(b"<svg onload=alert(1)>") is None


def test_sync_stores_packs_items_and_images(tmp_path: Path) -> None:
    market = FakeMarket()
    service = _service(tmp_path, market)
    result = _sync(service)
    assert result.status == "ok"
    assert [(p.pack_id, p.status, p.items, p.downloaded) for p in result.packs] == [
        ("fake-official", "ok", 2, 2),
        ("fake-tenant", "ok", 2, 2),
    ]
    assert _ready(service) == {
        "fake-official": ["FAKE_SMILE", "FAKE_LAUGH"],
        "fake-tenant": ["7000000000000000001", "7000000000000000002"],
    }
    packs = asyncio.run(service.list_packs())
    assert [p.scope for p in packs] == ["public", "tenant"]
    item_id = asyncio.run(service.list_packs(include_items=True, for_sync=True))[0].items[0].item_id
    path, mime = asyncio.run(service.resolve_media(item_id))
    assert mime == "image/png" and path.read_bytes() == _png(0)


def test_resync_is_idempotent_and_tracks_upstream_changes(tmp_path: Path) -> None:
    market = FakeMarket()
    service = _service(tmp_path, market)
    _sync(service)
    market.calls.clear()
    again = _sync(service)
    # 图片已就绪且 key 未变：只读 registry 与包文件，不再下载图片
    assert all(p.downloaded == 0 for p in again.packs)
    assert all(".json" in url for url in market.calls)

    data = _official_pack()
    data["groups"][0]["items"] = [
        {"key": "FAKE_SMILE", "label": "微笑 v2", "imageKey": "emoji_fake_smile_v2.png"}
    ]
    market.files[REACTION + "emoji_fake_smile_v2.png"] = _png(7)
    market.set_pack("fake-official", data)
    report = next(p for p in _sync(service).packs if p.pack_id == "fake-official")
    assert (report.downloaded, report.removed) == (1, 1)
    assert _ready(service)["fake-official"] == ["FAKE_SMILE"]
    view = asyncio.run(service.list_packs(include_items=True, for_sync=True))[0]
    assert view.items[0].label == "微笑 v2"
    path, _ = asyncio.run(service.resolve_media(view.items[0].item_id))
    assert path.read_bytes() == _png(7)


def test_failed_images_are_hidden_and_retried(tmp_path: Path) -> None:
    market = FakeMarket()
    del market.files[STATIC + "v3_fake_cat_shake"]
    market.files[STATIC + "v3_fake_cat_nod"] = b"<html>not an image</html>"
    service = _service(tmp_path, market)
    report = _sync(service).packs[1]
    assert (report.status, report.failed_images) == ("partial", 2)
    assert "fake-tenant" not in _ready(service)
    market.files[STATIC + "v3_fake_cat_nod"] = _png(10)
    market.files[STATIC + "v3_fake_cat_shake"] = _png(11)
    assert _sync(service).packs[1].status == "ok"
    assert len(_ready(service)["fake-tenant"]) == 2


def test_missing_images_make_summary_partial_and_log_reasons(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    market = FakeMarket()
    del market.files[STATIC + "v3_fake_cat_shake"]
    market.files[STATIC + "v3_fake_cat_nod"] = b"<html>not an image</html>"
    service = _service(tmp_path, market)
    with caplog.at_level(logging.INFO, logger="stickerhub.services.emoji_packs"):
        result = _sync(service)
    # 没有包整体失败，但有包缺图：汇总不得报 ok
    assert [p.status for p in result.packs] == ["ok", "partial"]
    assert result.status == "partial"
    assert (result.incomplete_packs, result.missing_items) == (1, 2)
    assert result.packs[1].failure_reasons == {"HTTP 404": 1, "图片格式无法识别": 1}
    messages = [r.getMessage() for r in caplog.records]
    assert any(
        "key=7000000000000000002" in m and "image_key=v3_fake_cat_shake" in m and "HTTP 404" in m
        for m in messages
    )
    assert any("key=7000000000000000001" in m and "图片格式无法识别" in m for m in messages)
    summary = next(r for r in caplog.records if "同步完成" in r.getMessage())
    assert summary.levelno == logging.WARNING
    assert "status=partial" in summary.getMessage()
    assert "incomplete_packs=1 missing_items=2" in summary.getMessage()

    # 下一轮同步补齐缺失条目后汇总恢复 ok
    market.files[STATIC + "v3_fake_cat_nod"] = _png(10)
    market.files[STATIC + "v3_fake_cat_shake"] = _png(11)
    again = _sync(service)
    assert (again.status, again.incomplete_packs, again.missing_items) == ("ok", 0, 0)
    assert again.packs[1].failure_reasons == {}


def test_download_failure_reasons_keep_only_category_for_network_and_unknown_errors(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    market = FakeMarket()
    original = market.fetch
    # 虚构的内部主机名标记：异常原文不得进入日志、原因汇总或管理接口
    marker = "fake-internal-marker.example.invalid"

    async def flaky_fetch(url: str, max_bytes: int) -> bytes:
        if url.endswith("v3_fake_cat_nod"):
            raise httpx.ReadTimeout("")
        if url.endswith("v3_fake_cat_shake"):
            raise httpx.ProxyError(f"proxy says: {marker}")
        if url.endswith("emoji_fake_laugh.png"):
            raise RuntimeError(f"unexpected: {marker}")
        return await original(url, max_bytes)

    monkeypatch.setattr(emoji_packs, "MAX_FAILURE_LOG_LINES_PER_PACK", 1)
    service = _service(tmp_path, market)
    service._fetch = flaky_fetch  # pylint: disable=protected-access
    with caplog.at_level(logging.WARNING, logger="stickerhub.services.emoji_packs"):
        result = _sync(service)
    assert result.status == "partial" and result.missing_items == 3
    assert result.packs[0].failure_reasons == {"其他错误(RuntimeError)": 1}
    assert result.packs[1].failure_reasons == {
        "超时(ReadTimeout)": 1,
        "网络错误(ProxyError)": 1,
    }
    messages = [r.getMessage() for r in caplog.records]
    # 逐条日志受每包上限约束，按原因汇总的一行仍给出全部原因
    assert sum("Emoji 图片下载失败" in m for m in messages) == 2
    assert any(
        "Emoji 包缺图: pack=fake-tenant missing=2" in m and "仅逐条记录前 1 条" in m
        for m in messages
    )
    assert not any(marker in m for m in messages)
    assert marker not in json.dumps(_emoji_sync_json(result), ensure_ascii=False)


def test_checksum_mismatch_and_registry_failure(tmp_path: Path) -> None:
    market = FakeMarket()
    market.files["https://market.example.test/repo/main/packs/fake-tenant.json"] += b" "
    service = _service(tmp_path, market)
    result = _sync(service)
    assert result.status == "partial"
    assert result.packs[1].status == "failed" and "校验和" in result.packs[1].error
    del market.files[REGISTRY]
    failed = _sync(service)
    assert failed.status == "failed" and "registry" in failed.error


def test_admin_settings_survive_resync_and_delete_is_tombstoned(tmp_path: Path) -> None:
    market = FakeMarket()
    service = _service(tmp_path, market)
    _sync(service)
    assert asyncio.run(service.update_pack("fake-official", is_enabled=False, sort_order=9))
    _sync(service)
    packs = {p.pack_id: p for p in asyncio.run(service.list_packs())}
    assert packs["fake-official"].is_enabled is False and packs["fake-official"].sort_order == 9
    assert list(_ready(service)) == ["fake-tenant"]
    hidden_item = None
    with connect(tmp_path / "data" / "stickerhub.db") as conn:
        hidden_item = conn.execute(
            "SELECT id FROM emoji_items WHERE pack_id = 'fake-official'"
        ).fetchone()[0]
    assert asyncio.run(service.resolve_media(hidden_item)) is None

    assert asyncio.run(service.delete_pack("fake-tenant"))
    assert not asyncio.run(service.delete_pack("fake-tenant"))
    assert not asyncio.run(service.update_pack("fake-tenant", is_enabled=True))
    result = _sync(service)
    assert ("fake-tenant", "skipped_deleted") in [(p.pack_id, p.status) for p in result.packs]
    assert "fake-tenant" not in _ready(service)
    # 显式指定同步即恢复
    restored = _sync(service, ["fake-tenant", "fake-missing"])
    assert [(p.pack_id, p.status) for p in restored.packs] == [
        ("fake-tenant", "ok"),
        ("fake-missing", "not_in_market"),
    ]
    assert len(_ready(service)["fake-tenant"]) == 2


def test_concurrent_sync_is_rejected(tmp_path: Path) -> None:
    market = FakeMarket()
    service = _service(tmp_path, market)
    gate = asyncio.Event()
    original = market.fetch

    async def slow_fetch(url: str, max_bytes: int) -> bytes:
        await gate.wait()
        return await original(url, max_bytes)

    service._fetch = slow_fetch  # pylint: disable=protected-access

    async def run() -> None:
        first = asyncio.create_task(service.sync())
        await asyncio.sleep(0)
        assert service.syncing
        with pytest.raises(EmojiSyncBusyError):
            await service.sync()
        gate.set()
        assert (await first).status == "ok"

    asyncio.run(run())
