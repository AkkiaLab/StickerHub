"""整包登记与重新同步：拉取来源贴纸包 -> 转码 -> 素材落盘 -> （可选）上传飞书 -> 元数据入库。

飞书 image_key 默认由 macOS 侧边栏在发送时用飞书客户端上传生成并上报缓存；
只有显式开启 PACK_FEISHU_UPLOAD_ENABLED 时，登记过程才经开放平台上传。
"""

import asyncio
import logging
import os
import re
from collections.abc import Awaitable, Callable
from math import ceil
from pathlib import Path
from typing import Literal, TypeVar

from stickerhub.core.errors import PackBusyError
from stickerhub.core.models import (
    MediaFile,
    PackDetail,
    PackSummary,
    PackSyncProgress,
    PackSyncResult,
    RemoteSticker,
    RemoteStickerPack,
    StickerAsset,
)
from stickerhub.core.ports import ImageUploader, MediaNormalizer, RemotePackSource
from stickerhub.services.binding import BindingService
from stickerhub.services.pack_store import PackItemRecord, PackStore
from stickerhub.utils.image_size import detect_image_size

logger = logging.getLogger(__name__)

PACK_SYNC_BATCH_SIZE = 10
# 飞书开放平台上传图片（im/v1/images）的体积上限
FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024
# 单次同步内飞书上传连续失败达到该次数后，本次同步剩余条目不再尝试上传（素材仍落盘入库），
# 避免飞书持续 403/超时时每张贴纸都等满请求超时；之后可通过重新同步补传
UPLOAD_FAILURE_LIMIT = 3

ItemOutcome = Literal["added", "updated", "unchanged", "failed"]
PackKey = tuple[int, str]
_K = TypeVar("_K")

_MIME_EXTENSIONS = {
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/jpeg": ".jpg",
}


class _UploadGate:
    """单次同步内的飞书上传熔断状态。"""

    __slots__ = ("consecutive_failures", "limit", "tripped")

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.consecutive_failures = 0
        self.tripped = False

    def record_success(self) -> None:
        self.consecutive_failures = 0

    def record_failure(self) -> None:
        self.consecutive_failures += 1
        if not self.tripped and self.consecutive_failures >= self.limit:
            self.tripped = True
            logger.warning(
                "飞书图片上传连续失败 %s 次，本次同步剩余条目跳过上传，可稍后重新同步补传",
                self.consecutive_failures,
            )


def default_sticker_storage_dir(db_path: str) -> Path:
    """素材目录与 SQLite 库同级：默认 data/stickerhub.db -> data/stickers/。"""
    return Path(db_path).parent / "stickers"


class PackLibraryService:
    def __init__(
        self,
        store: PackStore,
        binding_service: BindingService,
        normalizer: MediaNormalizer,
        storage_dir: Path,
        uploader: ImageUploader | None = None,
        batch_size: int = PACK_SYNC_BATCH_SIZE,
        max_upload_bytes: int = FEISHU_IMAGE_MAX_BYTES,
        upload_failure_limit: int = UPLOAD_FAILURE_LIMIT,
    ) -> None:
        self._store = store
        self._binding_service = binding_service
        self._normalizer = normalizer
        self._storage_dir = storage_dir
        self._uploader = uploader
        self._batch_size = batch_size
        self._max_upload_bytes = max_upload_bytes
        self._upload_failure_limit = upload_failure_limit
        # 进程内同步/删除协调：Telegram 与 Web 两个入口共用同一个服务实例。
        # 以逻辑键（账号 + 来源包名）而非 pack_id 互斥：删除提交后重新登记会生成新 pack_id，
        # 但素材路径相同，必须等旧包的文件清理结束后才允许再次同步。
        self._syncing_packs: dict[PackKey, int] = {}
        self._deleting_packs: set[PackKey] = set()
        # 同步途中账号合并会把包转给另一 user_id（pack_id 不变），逻辑键查不到旧任务，
        # 因此另按稳定的 pack_id 跟踪进行中的同步；任一命中即判定为忙
        self._syncing_pack_ids: dict[int, int] = {}

    async def initialize(self) -> None:
        await self._store.ensure_initialized()
        self._storage_dir.mkdir(parents=True, exist_ok=True)

    async def sync_pack(
        self,
        source_platform: str,
        source_user_id: str,
        remote: RemoteStickerPack,
        on_progress: Callable[[PackSyncProgress], Awaitable[None]] | None = None,
        should_cancel: Callable[[], bool] | None = None,
    ) -> PackSyncResult:
        user_id = await self._binding_service.get_user_id(source_platform, source_user_id)
        logger.info(
            "开始同步贴纸包: platform=%s user=%s set=%s",
            source_platform,
            source_user_id,
            remote.set_name,
        )
        return await self.sync_pack_for_user(user_id, remote, on_progress, should_cancel)

    async def sync_pack_for_user(
        self,
        user_id: int,
        remote: RemoteStickerPack,
        on_progress: Callable[[PackSyncProgress], Awaitable[None]] | None = None,
        should_cancel: Callable[[], bool] | None = None,
    ) -> PackSyncResult:
        key = _pack_key(user_id, remote.set_name)
        # 在 upsert_pack 之前完成检查与登记；两者之间没有 await，与 delete_pack 在事件循环内互斥
        if key in self._deleting_packs:
            raise PackBusyError("该表情包正在删除，请稍后再试")
        _acquire(self._syncing_packs, key)
        pack_id: int | None = None
        try:
            pack_id, created = await self._store.upsert_pack(user_id, remote.set_name, remote.title)
            # 拿到 pack_id 后立即登记（其间无 await）
            _acquire(self._syncing_pack_ids, pack_id)
            return await self._sync_pack_items(
                user_id, pack_id, created, remote, on_progress, should_cancel
            )
        finally:
            _release(self._syncing_packs, key)
            if pack_id is not None:
                _release(self._syncing_pack_ids, pack_id)

    def is_pack_busy(self, user_id: int, set_name: str, pack_id: int | None = None) -> bool:
        """是否有任一入口（Telegram 或 Web）正在同步或删除该包。

        账号 + 包名或 pack_id 任一命中即为忙：前者覆盖删除清理期间重新登记（pack_id 会变），
        后者覆盖同步途中账号合并（user_id 会变）。
        """
        key = _pack_key(user_id, set_name)
        return (
            key in self._syncing_packs
            or key in self._deleting_packs
            or (pack_id is not None and pack_id in self._syncing_pack_ids)
        )

    async def _sync_pack_items(
        self,
        user_id: int,
        pack_id: int,
        created: bool,
        remote: RemoteStickerPack,
        on_progress: Callable[[PackSyncProgress], Awaitable[None]] | None,
        should_cancel: Callable[[], bool] | None,
    ) -> PackSyncResult:
        existing = await self._store.get_items(pack_id)

        total = len(remote.stickers)
        result = PackSyncResult(
            pack_id=pack_id,
            set_name=remote.set_name,
            title=remote.title,
            created=created,
            total=total,
        )
        total_batches = ceil(total / self._batch_size) if total else 0
        logger.info(
            "贴纸包同步任务: user_id=%s set=%s pack_id=%s created=%s total=%s",
            user_id,
            remote.set_name,
            pack_id,
            created,
            total,
        )

        upload_gate = _UploadGate(self._upload_failure_limit)
        processed = 0
        for batch_index in range(total_batches):
            if should_cancel and should_cancel():
                result.cancelled = True
                break

            start = batch_index * self._batch_size
            batch = remote.stickers[start : start + self._batch_size]
            outcomes = await asyncio.gather(
                *[
                    self._sync_item(
                        user_id=user_id,
                        pack_id=pack_id,
                        set_name=remote.set_name,
                        sticker=sticker,
                        position=start + offset,
                        existing=existing.get(sticker.file_unique_id),
                        upload_gate=upload_gate,
                    )
                    for offset, sticker in enumerate(batch)
                ]
            )
            for outcome, upload_failed in outcomes:
                setattr(result, outcome, getattr(result, outcome) + 1)
                if upload_failed:
                    result.upload_failed += 1
            processed += len(batch)

            if on_progress:
                await on_progress(
                    PackSyncProgress(
                        processed=processed,
                        total=total,
                        batch_no=batch_index + 1,
                        total_batches=total_batches,
                    )
                )

        # 最后一批处理期间收到的停止请求也要生效：不判定移除，保留已处理条目
        if not result.cancelled and should_cancel and should_cancel():
            result.cancelled = True

        if not result.cancelled:
            # 只有完整遍历过来源包后才能判定哪些贴纸已从来源包移除
            result.removed = await self._store.mark_removed_except(
                pack_id, (sticker.file_unique_id for sticker in remote.stickers)
            )

        await self._store.finish_sync(pack_id, result.status)
        logger.info(
            (
                "贴纸包同步结束: set=%s pack_id=%s status=%s added=%s updated=%s "
                "unchanged=%s removed=%s failed=%s upload_failed=%s"
            ),
            remote.set_name,
            pack_id,
            result.status,
            result.added,
            result.updated,
            result.unchanged,
            result.removed,
            result.failed,
            result.upload_failed,
        )
        return result

    async def list_packs(self, source_platform: str, source_user_id: str) -> list[PackSummary]:
        user_id = await self._binding_service.find_user_id(source_platform, source_user_id)
        if user_id is None:
            return []
        return await self._store.list_packs(user_id)

    async def get_pack(
        self, source_platform: str, source_user_id: str, pack_id: int
    ) -> PackSummary | None:
        user_id = await self._binding_service.find_user_id(source_platform, source_user_id)
        if user_id is None:
            return None
        return await self._store.get_pack(user_id, pack_id)

    async def find_pack_by_set_name(
        self, source_platform: str, source_user_id: str, set_name: str
    ) -> PackSummary | None:
        user_id = await self._binding_service.find_user_id(source_platform, source_user_id)
        if user_id is None:
            return None
        return await self._store.find_pack_by_set_name(user_id, set_name)

    # ---- Web 控制台管理（按 users.id 隔离） ----

    async def list_user_packs(self, user_id: int) -> list[PackSummary]:
        return await self._store.list_packs(user_id)

    async def get_user_pack_detail(self, user_id: int, pack_id: int) -> PackDetail | None:
        return await self._store.get_pack_detail(user_id, pack_id)

    async def list_sync_packs(self, user_id: int) -> list[PackDetail]:
        return await self._store.list_enabled_pack_details(user_id)

    async def update_pack(
        self,
        user_id: int,
        pack_id: int,
        is_enabled: bool | None = None,
        display_name: str | None = None,
        clear_display_name: bool = False,
    ) -> bool:
        return await self._store.update_pack(
            user_id, pack_id, is_enabled, display_name, clear_display_name
        )

    async def reorder_packs(self, user_id: int, pack_ids: list[int]) -> bool:
        return await self._store.reorder_packs(user_id, pack_ids)

    async def set_item_disabled(
        self, user_id: int, pack_id: int, item_id: int, is_disabled: bool
    ) -> bool:
        return await self._store.set_item_disabled(user_id, pack_id, item_id, is_disabled)

    async def set_item_feishu_key(self, user_id: int, item_id: int, image_key: str) -> bool:
        """侧边栏上报客户端上传得到的飞书 key；条目不属于该账号或侧边栏不可见时返回 False。"""
        return await self._store.set_item_feishu_key(user_id, item_id, image_key)

    async def delete_pack(self, user_id: int, pack_id: int) -> bool:
        """删除贴纸包；同步进行中（任一入口）时抛出 PackBusyError，不做任何改动。"""
        pack = await self._store.get_pack(user_id, pack_id)
        if pack is None:
            return False
        key = _pack_key(user_id, pack.set_name)
        # 检查与登记之间没有 await；删除态保持到文件清理结束
        if key in self._syncing_packs or pack_id in self._syncing_pack_ids:
            raise PackBusyError("该表情包正在同步，请等待完成或停止后再删除")
        if key in self._deleting_packs:
            raise PackBusyError("该表情包正在删除")
        self._deleting_packs.add(key)
        try:
            paths = await self._store.delete_pack(user_id, pack_id)
            if paths is None:
                return False
            for relative_path in paths:
                await asyncio.to_thread(self._remove_file, relative_path)
        finally:
            self._deleting_packs.discard(key)
        logger.info("已删除贴纸包: user_id=%s pack_id=%s files=%s", user_id, pack_id, len(paths))
        return True

    async def resolve_media(self, user_id: int, item_id: int) -> tuple[Path, str] | None:
        """返回账号名下条目的本地素材绝对路径与 MIME 类型；文件缺失或越界时返回 None。"""
        media: MediaFile | None = await self._store.get_item_media(user_id, item_id)
        if media is None:
            return None
        try:
            path = self._resolve(media.path)
        except ValueError:
            logger.warning("素材路径越界，拒绝访问: item_id=%s", item_id)
            return None
        if not path.is_file():
            return None
        return path, media.mime_type

    async def resync_pack_for_user(
        self, user_id: int, pack_id: int, source: RemotePackSource
    ) -> PackSyncResult | None:
        """Web 控制台触发的重新同步；包不属于该账号时返回 None。"""
        pack = await self._store.get_pack(user_id, pack_id)
        if pack is None:
            return None
        try:
            remote = await source.fetch_pack(pack.set_name)
        except Exception:
            await self._store.finish_sync(pack_id, "failed")
            raise
        return await self.sync_pack_for_user(user_id, remote)

    async def mark_sync_running(self, user_id: int, pack_id: int) -> None:
        await self._store.set_sync_status(user_id, pack_id, "running")

    async def _sync_item(
        self,
        user_id: int,
        pack_id: int,
        set_name: str,
        sticker: RemoteSticker,
        position: int,
        existing: PackItemRecord | None,
        upload_gate: _UploadGate,
    ) -> tuple[ItemOutcome, bool]:
        """同步单张贴纸，返回 (结果类型, 是否飞书上传失败)。

        飞书上传失败不影响素材落盘与入库：条目照常保存，只是 image_key 为空。
        """
        try:
            if existing and existing.file_path and self._resolve(existing.file_path).is_file():
                return await self._refresh_existing(
                    pack_id, sticker, position, existing, upload_gate
                )
            return await self._download_item(
                user_id, pack_id, set_name, sticker, position, existing, upload_gate
            )
        except Exception:  # noqa: BLE001
            logger.exception(
                "同步贴纸失败: set=%s pack_id=%s sticker=%s",
                set_name,
                pack_id,
                sticker.file_unique_id,
            )
            return "failed", False

    async def _refresh_existing(
        self,
        pack_id: int,
        sticker: RemoteSticker,
        position: int,
        existing: PackItemRecord,
        upload_gate: _UploadGate,
    ) -> tuple[ItemOutcome, bool]:
        """本地素材已存在：只刷新元数据，缺 image_key 时用本地素材补传。"""
        changed = (
            existing.is_removed
            or existing.position != position
            or existing.emoji != sticker.emoji
            or existing.tg_file_id != sticker.file_id
        )
        upload_failed = False
        image_key = existing.feishu_image_key
        if self._uploader and not image_key and existing.file_path:
            content = await asyncio.to_thread(self._resolve(existing.file_path).read_bytes)
            asset = StickerAsset(
                source_platform="telegram",
                source_user_id="",
                media_kind="gif" if existing.is_animated else "image",
                mime_type=existing.mime_type or "application/octet-stream",
                file_name=Path(existing.file_path).name,
                content=content,
                is_animated=existing.is_animated,
            )
            image_key = await self._try_upload(asset, sticker.file_unique_id, upload_gate)
            upload_failed = image_key is None
            changed = changed or image_key is not None

        if not changed:
            return "unchanged", upload_failed

        existing.tg_file_id = sticker.file_id
        existing.emoji = sticker.emoji
        existing.position = position
        existing.is_removed = False
        existing.feishu_image_key = image_key
        await self._store.upsert_item(pack_id, existing)
        return "updated", upload_failed

    async def _download_item(
        self,
        user_id: int,
        pack_id: int,
        set_name: str,
        sticker: RemoteSticker,
        position: int,
        existing: PackItemRecord | None,
        upload_gate: _UploadGate,
    ) -> tuple[ItemOutcome, bool]:
        asset = await sticker.fetch()
        normalized = await self._normalizer.normalize(asset)

        extension = _MIME_EXTENSIONS.get(normalized.mime_type.lower(), ".bin")
        relative_path = (
            f"{user_id}/{_safe_component(set_name)}/"
            f"{_safe_component(sticker.file_unique_id)}{extension}"
        )
        await asyncio.to_thread(self._write_file, relative_path, normalized.content)
        if existing and existing.file_path and existing.file_path != relative_path:
            await asyncio.to_thread(self._remove_file, existing.file_path)

        size = detect_image_size(normalized.content) or (sticker.width, sticker.height)
        image_key = await self._try_upload(normalized, sticker.file_unique_id, upload_gate)
        upload_failed = self._uploader is not None and image_key is None

        await self._store.upsert_item(
            pack_id,
            PackItemRecord(
                tg_file_unique_id=sticker.file_unique_id,
                tg_file_id=sticker.file_id,
                emoji=sticker.emoji,
                position=position,
                file_path=relative_path,
                mime_type=normalized.mime_type,
                file_size=len(normalized.content),
                width=size[0],
                height=size[1],
                is_animated=normalized.is_animated,
                feishu_image_key=image_key,
                is_disabled=existing.is_disabled if existing else False,
                is_removed=False,
            ),
        )
        return ("updated" if existing else "added"), upload_failed

    async def _try_upload(
        self, asset: StickerAsset, unique_id: str, upload_gate: _UploadGate
    ) -> str | None:
        if not self._uploader:
            return None
        if upload_gate.tripped:
            logger.debug("飞书上传已熔断，跳过上传: sticker=%s", unique_id)
            return None
        if len(asset.content) > self._max_upload_bytes:
            logger.warning(
                "素材超过飞书图片体积上限，跳过上传: sticker=%s size=%s limit=%s",
                unique_id,
                len(asset.content),
                self._max_upload_bytes,
            )
            return None
        try:
            image_key = await self._uploader.upload_image(asset)
        except Exception:  # noqa: BLE001
            logger.exception("上传飞书图片失败: sticker=%s", unique_id)
            upload_gate.record_failure()
            return None
        upload_gate.record_success()
        return image_key

    def _resolve(self, relative_path: str) -> Path:
        root = self._storage_dir.resolve()
        path = (root / relative_path).resolve()
        if not path.is_relative_to(root):
            raise ValueError(f"素材路径越界: {relative_path}")
        return path

    def _write_file(self, relative_path: str, content: bytes) -> None:
        path = self._resolve(relative_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_name(f".{path.name}.tmp")
        tmp_path.write_bytes(content)
        os.replace(tmp_path, path)

    def _remove_file(self, relative_path: str) -> None:
        try:
            self._resolve(relative_path).unlink(missing_ok=True)
        except (OSError, ValueError):
            logger.exception("清理旧素材失败: path=%s", relative_path)


def _acquire(counter: dict[_K, int], key: _K) -> None:
    counter[key] = counter.get(key, 0) + 1


def _release(counter: dict[_K, int], key: _K) -> None:
    remaining = counter.get(key, 1) - 1
    if remaining > 0:
        counter[key] = remaining
    else:
        counter.pop(key, None)


def _pack_key(user_id: int, set_name: str) -> PackKey:
    """同步/删除互斥键：账号 + 来源包名（Telegram set_name 不区分大小写）。"""
    return user_id, set_name.casefold()


def _safe_component(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", value) or "_"
