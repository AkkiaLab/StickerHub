import asyncio
import sqlite3
import struct
from collections.abc import Awaitable, Callable
from pathlib import Path

from stickerhub.core.models import PackSyncProgress, RemoteSticker, RemoteStickerPack, StickerAsset
from stickerhub.services.binding import BindingService, BindingStore
from stickerhub.services.pack_library import PackLibraryService, default_sticker_storage_dir
from stickerhub.services.pack_store import PackStore

# 以下贴纸包、账号与 image_key 均为虚构测试数据


def _png(width: int, height: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + ihdr + b"\x00" * 4


def _gif(width: int, height: int) -> bytes:
    return b"GIF89a" + struct.pack("<HH", width, height) + b"\x00" * 8


class FakeNormalizer:
    """模拟转码：静态 WebP -> PNG，动态 -> GIF（尺寸与来源不同，用于验证记录的是转码后宽高）。"""

    async def normalize(self, asset: StickerAsset) -> StickerAsset:
        if asset.is_animated:
            return StickerAsset(
                source_platform=asset.source_platform,
                source_user_id=asset.source_user_id,
                media_kind="gif",
                mime_type="image/gif",
                file_name=f"{Path(asset.file_name).stem}.gif",
                content=_gif(512, 288) + asset.content,
                is_animated=True,
            )
        return StickerAsset(
            source_platform=asset.source_platform,
            source_user_id=asset.source_user_id,
            media_kind="image",
            mime_type="image/png",
            file_name=f"{Path(asset.file_name).stem}.png",
            content=_png(400, 300) + asset.content,
            is_animated=False,
        )


class FakeUploader:
    def __init__(self, fail_ids: set[str] | None = None) -> None:
        self.calls: list[str] = []
        self.fail_ids = fail_ids or set()

    async def upload_image(self, asset: StickerAsset) -> str:
        self.calls.append(asset.file_name)
        if any(fail_id in asset.file_name for fail_id in self.fail_ids):
            raise RuntimeError("模拟上传失败")
        return f"img_key_{Path(asset.file_name).stem}"


class FetchCounter:
    def __init__(self) -> None:
        self.count = 0

    def make(self, unique_id: str, animated: bool) -> Callable[[], Awaitable[StickerAsset]]:
        async def _fetch() -> StickerAsset:
            self.count += 1
            return StickerAsset(
                source_platform="telegram",
                source_user_id="tg_owner",
                media_kind="sticker",
                mime_type="video/webm" if animated else "image/webp",
                file_name=f"pack_{unique_id}.bin",
                content=unique_id.encode(),
                is_animated=animated,
            )

        return _fetch


def _remote(
    counter: FetchCounter,
    ids: list[str],
    animated: set[str] | None = None,
    set_name: str = "fake_pack_by_bot",
) -> RemoteStickerPack:
    animated = animated or set()
    return RemoteStickerPack(
        set_name=set_name,
        title="虚构贴纸包",
        stickers=[
            RemoteSticker(
                file_unique_id=unique_id,
                file_id=f"file_{unique_id}",
                emoji="😀",
                width=512,
                height=512,
                is_animated=unique_id in animated,
                fetch=counter.make(unique_id, unique_id in animated),
            )
            for unique_id in ids
        ],
    )


def _build(tmp_path: Path, uploader: FakeUploader | None) -> PackLibraryService:
    db_path = str(tmp_path / "stickerhub.db")
    return PackLibraryService(
        store=PackStore(db_path),
        binding_service=BindingService(store=BindingStore(db_path)),
        normalizer=FakeNormalizer(),
        storage_dir=default_sticker_storage_dir(db_path),
        uploader=uploader,
        batch_size=2,
    )


def _items(tmp_path: Path) -> dict[str, sqlite3.Row]:
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute("SELECT * FROM pack_items").fetchall()
    return {row["tg_file_unique_id"]: row for row in rows}


def test_default_storage_dir_is_next_to_db() -> None:
    assert default_sticker_storage_dir("data/stickerhub.db") == Path("data/stickers")


def test_register_pack_persists_files_and_metadata(tmp_path: Path) -> None:
    uploader = FakeUploader()
    library = _build(tmp_path, uploader)
    counter = FetchCounter()
    progress: list[PackSyncProgress] = []

    async def _on_progress(item: PackSyncProgress) -> None:
        progress.append(item)

    async def _flow() -> None:
        await library.initialize()
        result = await library.sync_pack(
            "telegram",
            "tg_owner",
            _remote(counter, ["s1", "s2", "a1"], animated={"a1"}),
            on_progress=_on_progress,
        )
        assert result.created
        assert (result.added, result.failed, result.upload_failed) == (3, 0, 0)
        assert result.status == "ok"

        packs = await library.list_packs("telegram", "tg_owner")
        assert len(packs) == 1
        assert packs[0].item_count == 3 and packs[0].last_sync_status == "ok"
        assert await library.list_packs("telegram", "someone_else") == []

    asyncio.run(_flow())

    assert [(p.batch_no, p.processed) for p in progress] == [(1, 2), (2, 3)]
    items = _items(tmp_path)
    static, animated = items["s1"], items["a1"]
    assert (static["width"], static["height"], static["is_animated"]) == (400, 300, 0)
    assert static["mime_type"] == "image/png"
    assert static["feishu_image_key"] == "img_key_pack_s1"
    assert (animated["width"], animated["height"], animated["is_animated"]) == (512, 288, 1)
    assert animated["file_path"].endswith("/fake_pack_by_bot/a1.gif")

    storage = tmp_path / "stickers"
    assert (storage / static["file_path"]).read_bytes().startswith(b"\x89PNG")
    assert (storage / animated["file_path"]).read_bytes().startswith(b"GIF89a")


def test_resync_is_incremental_and_keeps_user_settings(tmp_path: Path) -> None:
    library = _build(tmp_path, FakeUploader())
    counter = FetchCounter()

    async def _flow() -> None:
        await library.initialize()
        first = await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s2"]))
        assert counter.count == 2

        # 模拟用户在控制台停用了包、调整了排序与名称，并屏蔽了单张贴纸
        with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
            conn.execute(
                "UPDATE packs SET is_enabled = 0, sort_order = 7, display_name = '自定义' "
                "WHERE id = ?",
                (first.pack_id,),
            )
            conn.execute("UPDATE pack_items SET is_disabled = 1 WHERE tg_file_unique_id = 's1'")

        second = await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s3"]))
        assert not second.created and second.pack_id == first.pack_id
        assert (second.added, second.unchanged, second.removed) == (1, 1, 1)
        # 已有素材不会重复下载，只新增的 s3 被拉取
        assert counter.count == 3

        pack = await library.get_pack("telegram", "tg_owner", first.pack_id)
        assert pack is not None
        assert pack.display_name == "自定义" and not pack.is_enabled and pack.item_count == 2
        assert await library.get_pack("telegram", "someone_else", first.pack_id) is None

        # 已移除的贴纸重新回到来源包后恢复
        third = await library.sync_pack(
            "telegram", "tg_owner", _remote(counter, ["s1", "s2", "s3"])
        )
        # s2 恢复、s3 位置变化
        assert third.updated == 2 and third.removed == 0

    asyncio.run(_flow())

    items = _items(tmp_path)
    assert items["s1"]["is_disabled"] == 1
    assert items["s2"]["is_removed"] == 0
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        assert conn.execute("SELECT sort_order FROM packs").fetchone()[0] == 7


def test_resync_retries_missing_feishu_key_from_local_file(tmp_path: Path) -> None:
    uploader = FakeUploader(fail_ids={"s2"})
    library = _build(tmp_path, uploader)
    counter = FetchCounter()

    async def _flow() -> None:
        await library.initialize()
        first = await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s2"]))
        assert first.upload_failed == 1 and first.status == "partial"

        uploader.fail_ids.clear()
        second = await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s2"]))
        assert second.upload_failed == 0 and second.updated == 1 and second.unchanged == 1

    asyncio.run(_flow())

    assert counter.count == 2  # 补传使用本地素材，不重新下载
    assert _items(tmp_path)["s2"]["feishu_image_key"] == "img_key_s2"


def test_without_uploader_keeps_key_empty(tmp_path: Path) -> None:
    library = _build(tmp_path, None)

    async def _flow() -> None:
        await library.initialize()
        result = await library.sync_pack("telegram", "tg_owner", _remote(FetchCounter(), ["s1"]))
        assert result.status == "ok" and result.upload_failed == 0

    asyncio.run(_flow())
    assert _items(tmp_path)["s1"]["feishu_image_key"] is None


def test_oversized_asset_skips_upload(tmp_path: Path) -> None:
    uploader = FakeUploader()
    db_path = str(tmp_path / "stickerhub.db")
    library = PackLibraryService(
        store=PackStore(db_path),
        binding_service=BindingService(store=BindingStore(db_path)),
        normalizer=FakeNormalizer(),
        storage_dir=tmp_path / "stickers",
        uploader=uploader,
        max_upload_bytes=10,
    )

    async def _flow() -> None:
        await library.initialize()
        result = await library.sync_pack("telegram", "tg_owner", _remote(FetchCounter(), ["s1"]))
        assert result.upload_failed == 1 and result.added == 1

    asyncio.run(_flow())
    assert uploader.calls == []
    assert _items(tmp_path)["s1"]["file_path"] is not None


def test_cancel_stops_and_does_not_mark_removed(tmp_path: Path) -> None:
    library = _build(tmp_path, None)
    counter = FetchCounter()

    async def _flow() -> None:
        await library.initialize()
        await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s2", "s3"]))

        calls = {"n": 0}

        def _should_cancel() -> bool:
            calls["n"] += 1
            return calls["n"] > 1  # 第一批之后取消

        result = await library.sync_pack(
            "telegram",
            "tg_owner",
            _remote(counter, ["n1", "n2", "n3"]),
            should_cancel=_should_cancel,
        )
        assert result.cancelled and result.status == "cancelled"
        assert result.added == 2 and result.removed == 0

    asyncio.run(_flow())
    items = _items(tmp_path)
    assert "n3" not in items
    assert all(items[unique_id]["is_removed"] == 0 for unique_id in ("s1", "s2", "s3"))


def test_failed_download_is_counted_and_not_persisted(tmp_path: Path) -> None:
    library = _build(tmp_path, None)
    counter = FetchCounter()
    remote = _remote(counter, ["s1", "bad"])

    async def _boom() -> StickerAsset:
        raise RuntimeError("模拟下载失败")

    remote.stickers[1].fetch = _boom

    async def _flow() -> None:
        await library.initialize()
        result = await library.sync_pack("telegram", "tg_owner", remote)
        assert (result.added, result.failed, result.status) == (1, 1, "partial")

    asyncio.run(_flow())
    assert set(_items(tmp_path)) == {"s1"}


def test_unsafe_set_name_is_sanitized(tmp_path: Path) -> None:
    library = _build(tmp_path, None)

    async def _flow() -> None:
        await library.initialize()
        await library.sync_pack(
            "telegram", "tg_owner", _remote(FetchCounter(), ["s1"], set_name="../../evil")
        )

    asyncio.run(_flow())
    file_path = _items(tmp_path)["s1"]["file_path"]
    assert ".." not in file_path
    assert (tmp_path / "stickers" / file_path).is_file()


def test_cancel_during_last_batch_skips_removal(tmp_path: Path) -> None:
    library = _build(tmp_path, None)
    counter = FetchCounter()
    state = {"stop": False}

    async def _on_progress(_: PackSyncProgress) -> None:
        # 模拟用户在唯一一批处理期间点击停止
        state["stop"] = True

    async def _flow() -> None:
        await library.initialize()
        await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s2"]))
        result = await library.sync_pack(
            "telegram",
            "tg_owner",
            _remote(counter, ["s1"]),
            on_progress=_on_progress,
            should_cancel=lambda: state["stop"],
        )
        assert result.cancelled and result.status == "cancelled"
        assert result.unchanged == 1 and result.removed == 0

    asyncio.run(_flow())
    assert _items(tmp_path)["s2"]["is_removed"] == 0


def test_resync_without_uploader_keeps_sidebar_reported_key(tmp_path: Path) -> None:
    """默认不经开放平台上传：侧边栏上报的 key 在重新同步（含重新下载）后保持不变。"""
    library = _build(tmp_path, None)
    counter = FetchCounter()

    async def _flow() -> None:
        await library.initialize()
        first = await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s2"]))
        assert first.upload_failed == 0 and first.status == "ok"
        user_id = await library._binding_service.get_user_id(  # pylint: disable=protected-access
            "telegram", "tg_owner"
        )
        items = _items(tmp_path)
        for unique_id in ("s1", "s2"):
            assert await library.set_item_feishu_key(
                user_id, items[unique_id]["id"], f"img_v3_fake_{unique_id}"
            )
        # 删除 s2 的本地素材，迫使重新下载
        (
            default_sticker_storage_dir(str(tmp_path / "stickerhub.db")) / items["s2"]["file_path"]
        ).unlink()
        second = await library.sync_pack(
            "telegram", "tg_owner", _remote(counter, ["s2", "s1"])  # 顺序变化也会触发更新
        )
        assert second.upload_failed == 0 and second.updated == 2

    asyncio.run(_flow())
    items = _items(tmp_path)
    assert items["s1"]["feishu_image_key"] == "img_v3_fake_s1"
    assert items["s2"]["feishu_image_key"] == "img_v3_fake_s2"


def _set_key_during_sync(library: PackLibraryService, tmp_path: Path, unique_id: str, key: str):
    """在同步把条目写回之前，模拟侧边栏并发上报（经 set_item_feishu_key）覆盖 key。"""

    async def _report() -> None:
        user_id = await library._binding_service.get_user_id(  # pylint: disable=protected-access
            "telegram", "tg_owner"
        )
        assert await library.set_item_feishu_key(user_id, _items(tmp_path)[unique_id]["id"], key)

    return _report


def test_resync_metadata_refresh_keeps_concurrently_updated_key(tmp_path: Path) -> None:
    uploader = FakeUploader()
    library = _build(tmp_path, uploader)
    counter = FetchCounter()
    store = library._store  # pylint: disable=protected-access
    original_upsert = store.upsert_item
    report = _set_key_during_sync(library, tmp_path, "s1", "img_v3_fake_reported")
    state = {"armed": False}

    async def _upsert(pack_id, item):  # type: ignore[no-untyped-def]
        if state["armed"] and item.tg_file_unique_id == "s1":
            state["armed"] = False
            await report()
        await original_upsert(pack_id, item)

    store.upsert_item = _upsert  # type: ignore[method-assign]

    async def _flow() -> None:
        await library.initialize()
        await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1", "s2"]))
        assert _items(tmp_path)["s1"]["feishu_image_key"] == "img_key_pack_s1"
        state["armed"] = True
        # 调整顺序触发元数据刷新；刷新写回前侧边栏已把 key 更新
        result = await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s2", "s1"]))
        assert result.updated == 2

    asyncio.run(_flow())
    items = _items(tmp_path)
    assert items["s1"]["feishu_image_key"] == "img_v3_fake_reported"
    assert items["s1"]["position"] == 1


def test_background_backfill_only_fills_empty_key(tmp_path: Path) -> None:
    """开启开放平台上传时，后台补传的结果不能覆盖侧边栏在补传期间上报的 key。"""
    uploader = FakeUploader(fail_ids={"s1"})
    library = _build(tmp_path, uploader)
    counter = FetchCounter()
    report = _set_key_during_sync(library, tmp_path, "s1", "img_v3_fake_reported")
    original_upload = uploader.upload_image

    async def _flow() -> None:
        await library.initialize()
        await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1"]))
        assert _items(tmp_path)["s1"]["feishu_image_key"] is None

        async def _upload(asset: StickerAsset) -> str:
            await report()  # 补传进行中，侧边栏先上报了 key
            uploader.fail_ids.clear()
            return await original_upload(asset)

        uploader.upload_image = _upload  # type: ignore[method-assign]
        await library.sync_pack("telegram", "tg_owner", _remote(counter, ["s1"]))

    asyncio.run(_flow())
    assert _items(tmp_path)["s1"]["feishu_image_key"] == "img_v3_fake_reported"
