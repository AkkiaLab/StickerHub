from collections.abc import Awaitable, Callable
from typing import Literal, Protocol

from stickerhub.core.models import (
    PackSummary,
    PackSyncProgress,
    PackSyncResult,
    RemoteStickerPack,
    StickerAsset,
)


class MediaNormalizer(Protocol):
    async def normalize(self, asset: StickerAsset) -> StickerAsset:
        """将来源素材转换为目标平台可接收的统一格式。"""


class TargetPlatformSender(Protocol):
    async def send(
        self, asset: StickerAsset, target_mode: Literal["bot", "webhook"], target: str
    ) -> None:
        """将素材发送到目标平台。"""


class ImageUploader(Protocol):
    async def upload_image(self, asset: StickerAsset) -> str:
        """上传图片到目标平台，返回可复用的图片标识（如飞书 image_key）。"""


class RemotePackSource(Protocol):
    async def fetch_pack(self, set_name: str) -> RemoteStickerPack:
        """按贴纸包名拉取来源平台的完整贴纸包快照。"""


class PackLibrary(Protocol):
    async def sync_pack(
        self,
        source_platform: str,
        source_user_id: str,
        remote: RemoteStickerPack,
        on_progress: Callable[[PackSyncProgress], Awaitable[None]] | None = None,
        should_cancel: Callable[[], bool] | None = None,
    ) -> PackSyncResult:
        """登记或重新同步整个贴纸包。"""

    async def list_packs(self, source_platform: str, source_user_id: str) -> list[PackSummary]:
        """列出账号已登记的贴纸包。"""

    async def get_pack(
        self, source_platform: str, source_user_id: str, pack_id: int
    ) -> PackSummary | None:
        """获取账号名下的指定贴纸包，不属于该账号时返回 None。"""

    async def find_pack_by_set_name(
        self, source_platform: str, source_user_id: str, set_name: str
    ) -> PackSummary | None:
        """按来源贴纸包名查找账号已登记的包。"""
