"""飞书开放平台故障（tenant_access_token 403 / 请求超时）下 Telegram 侧收录的回归测试。

以下账号、贴纸包、凭据与 image_key 均为虚构测试数据。
"""

import asyncio
import functools
import sqlite3
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from stickerhub.adapters import feishu_sender as feishu_sender_module
from stickerhub.adapters import telegram_source
from stickerhub.adapters.feishu_sender import FeishuSender
from stickerhub.adapters.telegram_source import (
    PACK_CALLBACK_PREFIX,
    _format_relay_failure,
    build_telegram_application,
)
from stickerhub.core.errors import GENERIC_USER_ERROR_HINT, UserFacingError
from stickerhub.core.models import RemoteSticker, RemoteStickerPack, StickerAsset
from stickerhub.services.binding import BindingService, BindingStore
from stickerhub.services.pack_library import PackLibraryService, default_sticker_storage_dir
from stickerhub.services.pack_store import PackStore
from stickerhub.services.relay import RelayStickerUseCase

TOKEN_PATH = "/open-apis/auth/v3/tenant_access_token/internal"
UPLOAD_PATH = "/open-apis/im/v1/images"
SEND_PATH = "/open-apis/im/v1/messages"


class FeishuStub:
    """可切换状态的飞书开放平台桩：ok / forbidden（403 空响应体）/ timeout。"""

    def __init__(self, state: str) -> None:
        self.state = state
        self.paths: list[str] = []
        self._uploads = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.paths.append(request.url.path)
        if request.url.path == TOKEN_PATH:
            if self.state == "forbidden":
                return httpx.Response(403, content=b"")
            if self.state == "timeout":
                raise httpx.ReadTimeout("模拟飞书请求超时", request=request)
            return httpx.Response(
                200, json={"code": 0, "tenant_access_token": "t-fake-tenant-token"}
            )
        if request.url.path == UPLOAD_PATH:
            self._uploads += 1
            return httpx.Response(
                200, json={"code": 0, "data": {"image_key": f"img_fake_{self._uploads}"}}
            )
        if request.url.path == SEND_PATH:
            return httpx.Response(200, json={"code": 0, "data": {}})
        return httpx.Response(404)

    def count(self, path: str) -> int:
        return self.paths.count(path)


@pytest.fixture
def feishu(monkeypatch: pytest.MonkeyPatch) -> Callable[[str], FeishuStub]:
    """让 FeishuSender 内部创建的 httpx 客户端走桩传输层。"""

    def _install(state: str) -> FeishuStub:
        stub = FeishuStub(state)
        real_client = httpx.AsyncClient
        monkeypatch.setattr(
            feishu_sender_module.httpx,
            "AsyncClient",
            functools.partial(real_client, transport=httpx.MockTransport(stub.handler)),
        )
        return stub

    return _install


def _sender() -> FeishuSender:
    return FeishuSender(app_id="cli_fake_app_id", app_secret="fake_app_secret")


# ---- 单张贴纸消息：转发失败不阻断原图回复与整包入口 ----


class IdentityNormalizer:
    async def normalize(self, asset: StickerAsset) -> StickerAsset:
        return asset


class BoundBinding:
    """模拟已绑定飞书机器人的 Telegram 账号。"""

    async def get_feishu_target(self, source_platform: str, source_user_id: str) -> Any:
        return SimpleNamespace(mode="bot", target="ou_fake_open_id")


class FakeBot:
    def __init__(self) -> None:
        self.sticker_set = SimpleNamespace(
            name="fake_set_1",
            title="虚构包",
            stickers=[SimpleNamespace(file_unique_id=f"u{i}") for i in range(3)],
        )

    async def get_sticker_set(self, name: str) -> SimpleNamespace:
        assert name == self.sticker_set.name
        return self.sticker_set


class FakeLibrary:
    async def find_pack_by_set_name(self, source_platform, source_user_id, set_name):
        return None


class FakeMessage:
    def __init__(self, sticker: SimpleNamespace | None) -> None:
        self.sticker = sticker
        self.texts: list[tuple[str, Any]] = []
        self.photos: list[str] = []

    async def reply_text(self, text: str, reply_markup: Any = None) -> None:
        self.texts.append((text, reply_markup))

    async def reply_photo(self, photo: bytes, filename: str, caption: str) -> None:
        self.photos.append(filename)

    async def reply_document(self, document: bytes, filename: str, caption: str) -> None:
        self.photos.append(filename)


def _asset() -> StickerAsset:
    return StickerAsset(
        source_platform="telegram",
        source_user_id="100",
        media_kind="image",
        mime_type="image/png",
        file_name="u0.png",
        content=b"fake-png",
    )


def _handle_message(
    monkeypatch: pytest.MonkeyPatch, sticker: SimpleNamespace | None, library: Any = None
) -> FakeMessage:
    relay = RelayStickerUseCase(
        normalizer=IdentityNormalizer(),
        target_sender=_sender(),
        binding_service=BoundBinding(),  # type: ignore[arg-type]
    )

    async def _fake_extract(message: Any, context: Any) -> StickerAsset:
        return _asset()

    monkeypatch.setattr(telegram_source, "_extract_asset", _fake_extract)
    application = build_telegram_application(
        token="123456:FAKE-TOKEN-FOR-TEST",
        on_asset=relay.relay,
        on_bind=lambda user, arg: asyncio.sleep(0, result=""),  # type: ignore[arg-type]
        pack_library=library,
    )
    callback = next(
        handler.callback
        for handler in application.handlers[0]
        if getattr(handler.callback, "__name__", "") == "handle_message"
    )
    message = FakeMessage(sticker)
    update = SimpleNamespace(message=message, effective_user=SimpleNamespace(id=100))
    asyncio.run(callback(update, SimpleNamespace(bot=FakeBot())))
    return message


def _sticker() -> SimpleNamespace:
    return SimpleNamespace(file_unique_id="u0", set_name="fake_set_1")


@pytest.mark.parametrize("state", ["forbidden", "timeout"])
def test_sticker_message_keeps_collect_entry_when_feishu_down(
    monkeypatch: pytest.MonkeyPatch, feishu: Callable[[str], FeishuStub], state: str
) -> None:
    stub = feishu(state)
    message = _handle_message(monkeypatch, _sticker(), FakeLibrary())

    assert stub.count(TOKEN_PATH) == 1 and stub.count(SEND_PATH) == 0
    assert message.photos == ["u0.png"]  # 原图回复照常
    assert len(message.texts) == 1
    text, keyboard = message.texts[0]
    assert "转发到飞书失败" in text and "整包登记不受影响" in text
    assert GENERIC_USER_ERROR_HINT not in text and "处理失败" not in text
    callbacks = [row[0].callback_data for row in keyboard.inline_keyboard]
    labels = [row[0].text for row in keyboard.inline_keyboard]
    assert any(label.startswith("⭐ 登记整个表情包") for label in labels)
    assert any(data.startswith(f"{PACK_CALLBACK_PREFIX}collect:") for data in callbacks)


def test_sticker_message_without_pack_offer_still_reports_relay_failure(
    monkeypatch: pytest.MonkeyPatch, feishu: Callable[[str], FeishuStub]
) -> None:
    feishu("forbidden")
    # 不属于可枚举贴纸包：没有整包入口，转发失败单独提示
    message = _handle_message(monkeypatch, SimpleNamespace(file_unique_id="u0", set_name=None))

    assert message.photos == ["u0.png"]
    assert [text for text, _ in message.texts] == [_format_relay_failure(RuntimeError("x"))]


def test_non_sticker_message_reports_relay_failure_not_generic(
    monkeypatch: pytest.MonkeyPatch, feishu: Callable[[str], FeishuStub]
) -> None:
    feishu("timeout")
    message = _handle_message(monkeypatch, None)

    assert message.photos == []
    assert len(message.texts) == 1
    assert message.texts[0][0].startswith("⚠️ 转发到飞书失败")


def test_sticker_message_relay_ok_has_no_failure_notice(
    monkeypatch: pytest.MonkeyPatch, feishu: Callable[[str], FeishuStub]
) -> None:
    stub = feishu("ok")
    message = _handle_message(monkeypatch, _sticker(), FakeLibrary())

    assert stub.count(SEND_PATH) == 1
    assert message.texts[0][0].startswith("表情包《fake_set_1》")


def test_relay_failure_message_uses_user_facing_reason() -> None:
    text = _format_relay_failure(UserFacingError("素材过大"), pack_offer=True)
    assert text.startswith("⚠️ 转发到飞书失败：素材过大") and "/packs" in text


# ---- 整包登记：飞书故障时素材完整入库，恢复后补传 image_key ----


class FetchCounter:
    def __init__(self) -> None:
        self.count = 0

    def make(self, unique_id: str) -> Any:
        async def _fetch() -> StickerAsset:
            self.count += 1
            return StickerAsset(
                source_platform="telegram",
                source_user_id="tg_owner",
                media_kind="image",
                mime_type="image/png",
                file_name=f"{unique_id}.png",
                content=b"\x89PNG\r\n\x1a\n" + unique_id.encode(),
            )

        return _fetch


def _remote(counter: FetchCounter, count: int) -> RemoteStickerPack:
    return RemoteStickerPack(
        set_name="fake_pack_by_bot",
        title="虚构贴纸包",
        stickers=[
            RemoteSticker(
                file_unique_id=f"s{i}",
                file_id=f"file_s{i}",
                emoji="😀",
                width=512,
                height=512,
                is_animated=False,
                fetch=counter.make(f"s{i}"),
            )
            for i in range(count)
        ],
    )


def _library(tmp_path: Path) -> tuple[PackLibraryService, BindingService]:
    db_path = str(tmp_path / "stickerhub.db")
    binding = BindingService(store=BindingStore(db_path))
    library = PackLibraryService(
        store=PackStore(db_path),
        binding_service=binding,
        normalizer=IdentityNormalizer(),
        storage_dir=default_sticker_storage_dir(db_path),
        uploader=_sender(),
        batch_size=2,
        upload_failure_limit=3,
    )
    return library, binding


def _image_keys(tmp_path: Path) -> dict[str, str | None]:
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        rows = conn.execute("SELECT tg_file_unique_id, feishu_image_key FROM pack_items")
        return dict(rows.fetchall())


@pytest.mark.parametrize("state", ["forbidden", "timeout"])
def test_collect_pack_persists_when_feishu_down_and_backfills_after_recovery(
    tmp_path: Path, feishu: Callable[[str], FeishuStub], state: str
) -> None:
    stub = feishu(state)
    library, binding = _library(tmp_path)
    counter = FetchCounter()
    total = 7

    async def _flow() -> None:
        await library.initialize()
        first = await library.sync_pack("telegram", "tg_owner", _remote(counter, total))
        assert first.added == total and first.failed == 0
        assert first.upload_failed == total and first.status == "partial"

        # Web 控制台可查看、筛选：素材已落盘，image_key 为空不影响
        user_id = await binding.get_user_id("telegram", "tg_owner")
        packs = await library.list_user_packs(user_id)
        assert [pack.item_count for pack in packs] == [total]
        detail = await library.get_user_pack_detail(user_id, first.pack_id)
        assert detail is not None
        assert all(item.has_file and item.feishu_image_key is None for item in detail.items)
        assert await library.update_pack(user_id, first.pack_id, display_name="虚构分组")
        assert await library.set_item_disabled(
            user_id, first.pack_id, detail.items[0].item_id, True
        )
        assert await library.resolve_media(user_id, detail.items[1].item_id) is not None

        # 熔断：连续失败达到上限后不再逐张请求飞书（首批并发 2 张 + 第二批 2 张后熔断）
        assert stub.count(TOKEN_PATH) <= 4

        # 飞书恢复后重新同步：用本地素材补传，不重新下载
        stub.state = "ok"
        second = await library.sync_pack("telegram", "tg_owner", _remote(counter, total))
        assert second.upload_failed == 0 and second.status == "ok"
        assert second.updated == total

        detail = await library.get_user_pack_detail(user_id, first.pack_id)
        assert detail is not None and detail.items[0].is_disabled  # 用户设置保留

    asyncio.run(_flow())

    assert counter.count == total
    keys = _image_keys(tmp_path)
    assert len(keys) == total and all(keys.values())


def test_upload_gate_resets_on_success(
    tmp_path: Path, feishu: Callable[[str], FeishuStub], monkeypatch: pytest.MonkeyPatch
) -> None:
    """偶发失败不触发熔断：只有连续失败才跳过后续上传。"""
    feishu("ok")
    library, _ = _library(tmp_path)
    calls = {"n": 0}
    real_upload = FeishuSender.upload_image

    async def _flaky(self: FeishuSender, asset: StickerAsset) -> str:
        calls["n"] += 1
        if calls["n"] % 2 == 1:
            raise httpx.ReadTimeout("模拟偶发超时")
        return await real_upload(self, asset)

    monkeypatch.setattr(FeishuSender, "upload_image", _flaky)
    counter = FetchCounter()

    async def _flow() -> None:
        await library.initialize()
        result = await library.sync_pack("telegram", "tg_owner", _remote(counter, 8))
        assert result.added == 8 and result.upload_failed == 4

    asyncio.run(_flow())
    assert calls["n"] == 8
