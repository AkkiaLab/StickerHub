import asyncio
from types import SimpleNamespace
from typing import Any

from stickerhub.adapters.telegram_source import (
    PACK_CALLBACK_PREFIX,
    RESYNC_PACK_CALLBACK_PREFIX,
    RunningStickerPackTask,
    _build_packs_overview,
    _build_remote_pack,
    _format_collect_result,
    _offer_send_pack_button,
    _parse_pack_callback_data,
    _parse_resync_callback_data,
    _run_pack_collect_task,
    build_telegram_usage_text,
    get_telegram_bot_commands,
)
from stickerhub.core.models import PackSummary, PackSyncProgress, PackSyncResult

# 以下贴纸包与账号均为虚构测试数据


def _summary(pack_id: int = 1, **overrides: Any) -> PackSummary:
    values: dict[str, Any] = {
        "pack_id": pack_id,
        "set_name": f"fake_set_{pack_id}",
        "title": f"虚构包{pack_id}",
        "display_name": None,
        "item_count": 3,
        "is_enabled": True,
        "last_sync_status": "ok",
        "last_synced_at": 1,
    }
    values.update(overrides)
    return PackSummary(**values)


def _sticker(unique_id: str, **overrides: Any) -> SimpleNamespace:
    values: dict[str, Any] = {
        "file_unique_id": unique_id,
        "file_id": f"file_{unique_id}",
        "emoji": "😀",
        "width": 512,
        "height": 512,
        "is_animated": False,
        "is_video": False,
        "set_name": "fake_set_1",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_parse_collect_mode() -> None:
    assert _parse_pack_callback_data(f"{PACK_CALLBACK_PREFIX}collect:tok") == ("collect", "tok")


def test_parse_resync_callback() -> None:
    assert _parse_resync_callback_data(f"{RESYNC_PACK_CALLBACK_PREFIX}42") == 42
    assert _parse_resync_callback_data(f"{RESYNC_PACK_CALLBACK_PREFIX}abc") is None
    assert _parse_resync_callback_data(f"{RESYNC_PACK_CALLBACK_PREFIX}") is None
    assert _parse_resync_callback_data("other:42") is None


def test_commands_include_packs_when_enabled() -> None:
    names = [c.command for c in get_telegram_bot_commands(True, packs_enabled=True)]
    assert names == ["bind", "packs", "help", "start"]
    assert "packs" not in [c.command for c in get_telegram_bot_commands(False)]


def test_usage_text_numbering() -> None:
    text = build_telegram_usage_text(feishu_enabled=True, packs_enabled=True)
    assert "3. 发送单个贴纸后，可登记整个表情包" in text
    assert "4. 配置飞书后" in text
    assert "/packs" in text
    assert "3. 配置飞书后" in build_telegram_usage_text(feishu_enabled=True)


def test_packs_overview_empty() -> None:
    text, keyboard = _build_packs_overview([])
    assert "还没有登记" in text and keyboard is None


def test_packs_overview_lists_resync_buttons() -> None:
    packs = [
        _summary(1),
        _summary(2, display_name="自定义名", is_enabled=False, last_sync_status="partial"),
    ]
    text, keyboard = _build_packs_overview(packs)
    assert "虚构包1：3 个，已同步" in text
    assert "自定义名：3 个，部分失败（已停用）" in text
    assert keyboard is not None
    data = [row[0].callback_data for row in keyboard.inline_keyboard]
    assert data == [f"{RESYNC_PACK_CALLBACK_PREFIX}1", f"{RESYNC_PACK_CALLBACK_PREFIX}2"]


def test_format_collect_result() -> None:
    created = PackSyncResult(
        pack_id=1, set_name="s", title="虚构包", created=True, total=3, added=3
    )
    assert "表情包《虚构包》登记完成" in _format_collect_result(created)

    resync = PackSyncResult(
        pack_id=1,
        set_name="s",
        title="虚构包",
        created=False,
        total=3,
        unchanged=2,
        upload_failed=1,
    )
    text = _format_collect_result(resync)
    assert "重新同步完成" in text and "飞书图片缓存失败 1 个" in text

    cancelled = PackSyncResult(
        pack_id=1, set_name="s", title="虚构包", created=False, total=3, cancelled=True
    )
    assert "已停止重新同步" in _format_collect_result(cancelled)


class FakeBot:
    def __init__(self, sticker_set: SimpleNamespace) -> None:
        self.sticker_set = sticker_set
        self.edits: list[dict[str, Any]] = []

    async def get_sticker_set(self, name: str) -> SimpleNamespace:
        assert name == self.sticker_set.name
        return self.sticker_set

    async def edit_message_text(self, **kwargs: Any) -> None:
        self.edits.append(kwargs)


class FakeLibrary:
    def __init__(self, registered: PackSummary | None = None) -> None:
        self.registered = registered
        self.synced: list[tuple[str, str, int]] = []

    async def sync_pack(self, source_platform, source_user_id, remote, on_progress, should_cancel):
        self.synced.append((source_platform, source_user_id, len(remote.stickers)))
        await on_progress(PackSyncProgress(processed=2, total=2, batch_no=1, total_batches=1))
        assert should_cancel() is False
        return PackSyncResult(
            pack_id=1,
            set_name=remote.set_name,
            title=remote.title,
            created=True,
            total=len(remote.stickers),
            added=len(remote.stickers),
        )

    async def list_packs(self, source_platform, source_user_id):
        return [self.registered] if self.registered else []

    async def get_pack(self, source_platform, source_user_id, pack_id):
        return self.registered

    async def find_pack_by_set_name(self, source_platform, source_user_id, set_name):
        return self.registered


def test_build_remote_pack_maps_metadata() -> None:
    sticker_set = SimpleNamespace(
        name="fake_set_1",
        title="",
        stickers=[_sticker("u1", emoji=None), _sticker("u2", is_video=True)],
    )
    bot: Any = FakeBot(sticker_set)
    remote = _build_remote_pack(sticker_set, bot, "tg_owner")  # type: ignore[arg-type]
    assert remote.title == "fake_set_1"
    assert [s.file_unique_id for s in remote.stickers] == ["u1", "u2"]
    assert remote.stickers[0].emoji == ""
    assert remote.stickers[1].is_animated


def test_run_pack_collect_task_reports_and_cleans_up() -> None:
    sticker_set = SimpleNamespace(
        name="fake_set_1", title="虚构包", stickers=[_sticker("u1"), _sticker("u2")]
    )
    bot = FakeBot(sticker_set)
    library = FakeLibrary()
    running_task = RunningStickerPackTask(
        task_id="t1",
        telegram_user_id="100",
        source_user_id="100",
        set_name="fake_set_1",
        origin_chat_id=1,
        origin_message_id=2,
    )
    running = {"t1": running_task}

    asyncio.run(
        _run_pack_collect_task(
            context=SimpleNamespace(bot=bot),  # type: ignore[arg-type]
            running_task=running_task,
            pack_library=library,
            running_pack_tasks=running,
        )
    )

    assert library.synced == [("telegram", "100", 2)]
    assert "进度: 2/2" in bot.edits[0]["text"]
    assert bot.edits[0]["reply_markup"] is not None
    assert "登记完成" in bot.edits[-1]["text"] and bot.edits[-1]["reply_markup"] is None
    assert running == {}


class FakeMessage:
    def __init__(self, sticker: SimpleNamespace) -> None:
        self.sticker = sticker
        self.replies: list[tuple[str, Any]] = []

    async def reply_text(self, text: str, reply_markup: Any = None) -> None:
        self.replies.append((text, reply_markup))


def _offer(library: FakeLibrary | None, stickers: list[SimpleNamespace]) -> FakeMessage:
    sticker_set = SimpleNamespace(name="fake_set_1", title="虚构包", stickers=stickers)
    message = FakeMessage(stickers[0])
    asyncio.run(
        _offer_send_pack_button(
            message=message,  # type: ignore[arg-type]
            context=SimpleNamespace(bot=FakeBot(sticker_set)),  # type: ignore[arg-type]
            effective_user_id="100",
            pending_pack_requests={},
            feishu_enabled=True,
            pack_library=library,
        )
    )
    return message


def test_offer_buttons_include_collect() -> None:
    message = _offer(FakeLibrary(), [_sticker("u1"), _sticker("u2")])
    _, keyboard = message.replies[0]
    labels = [row[0].text for row in keyboard.inline_keyboard]
    assert any(label.startswith("⭐ 登记整个表情包") for label in labels)
    assert any(label.startswith("📤 发送到飞书") for label in labels)


def test_offer_buttons_show_resync_when_registered() -> None:
    message = _offer(FakeLibrary(registered=_summary(1)), [_sticker("u1"), _sticker("u2")])
    labels = [row[0].text for row in message.replies[0][1].inline_keyboard]
    assert any(label.startswith("🔄 重新同步已登记的表情包") for label in labels)


def test_offer_single_sticker_pack_only_when_library_enabled() -> None:
    assert _offer(None, [_sticker("u1")]).replies == []
    message = _offer(FakeLibrary(), [_sticker("u1")])
    labels = [row[0].text for row in message.replies[0][1].inline_keyboard]
    assert not any(label.startswith("📤") for label in labels)
