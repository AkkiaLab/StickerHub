from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal

MediaKind = Literal["sticker", "image", "gif", "video"]
PackDeliveryMode = Literal["feishu", "zip", "photos"]


@dataclass(slots=True)
class StickerAsset:
    source_platform: str
    source_user_id: str
    media_kind: MediaKind
    mime_type: str
    file_name: str
    content: bytes
    is_animated: bool = False


@dataclass(slots=True)
class RemoteSticker:
    """来源平台贴纸包中的单张贴纸（元数据 + 按需下载）。"""

    file_unique_id: str
    file_id: str
    emoji: str
    width: int
    height: int
    is_animated: bool
    fetch: Callable[[], Awaitable[StickerAsset]]


@dataclass(slots=True)
class RemoteStickerPack:
    """来源平台的完整贴纸包快照。"""

    set_name: str
    title: str
    stickers: list[RemoteSticker]


@dataclass(slots=True)
class PackSummary:
    pack_id: int
    set_name: str
    title: str
    display_name: str | None
    item_count: int
    is_enabled: bool
    last_sync_status: str | None
    last_synced_at: int | None
    sort_order: int = 0
    cover_item_id: int | None = None


@dataclass(slots=True)
class PackSyncProgress:
    processed: int
    total: int
    batch_no: int
    total_batches: int


@dataclass(slots=True)
class PackSyncResult:
    pack_id: int
    set_name: str
    title: str
    created: bool
    total: int
    added: int = 0
    updated: int = 0
    unchanged: int = 0
    removed: int = 0
    failed: int = 0
    upload_failed: int = 0
    cancelled: bool = False

    @property
    def status(self) -> str:
        if self.cancelled:
            return "cancelled"
        if self.failed or self.upload_failed:
            return "partial"
        return "ok"


@dataclass(slots=True)
class WebUser:
    user_id: int
    username: str
    role: str
    hub_id: str


@dataclass(slots=True)
class SyncTokenInfo:
    token_id: int
    token_hint: str
    label: str
    source: str
    created_at: int
    last_used_at: int | None


@dataclass(slots=True)
class DiagnosticSummary:
    """一条已上传诊断的元信息（不含内容）；user_id / username 只在管理端返回。"""

    code: str
    user_id: int
    username: str
    device_label: str
    sidebar_version: str
    size: int
    created_at: int


@dataclass(slots=True)
class DiagnosticReport:
    summary: DiagnosticSummary
    content: str


@dataclass(slots=True)
class DeviceAuthStart:
    """浏览器一键登录发起结果；device_code 与 user_code 明文只在此返回一次。"""

    device_code: str
    user_code: str
    expires_in: int
    interval: int


@dataclass(slots=True)
class DevicePollResult:
    """status：pending / slow_down / denied / expired / approved（仅 approved 带令牌）。"""

    status: str
    token: str | None = None
    info: SyncTokenInfo | None = None


@dataclass(slots=True)
class PackItemView:
    item_id: int
    emoji: str
    position: int
    mime_type: str | None
    width: int | None
    height: int | None
    is_animated: bool
    feishu_image_key: str | None
    is_disabled: bool
    has_file: bool


@dataclass(slots=True)
class PackDetail:
    summary: PackSummary
    items: list[PackItemView]


@dataclass(slots=True)
class MediaFile:
    path: str
    mime_type: str


@dataclass(slots=True)
class RecentSticker:
    """飞书侧边栏「最近使用」中的一条可见记录。

    entry_id 为 ``packId:itemId``（StickerHub 贴纸）或 ``native:<key>``（飞书原生贴纸）；
    width / height / preview 只对飞书原生贴纸有意义；used_at 为毫秒时间戳。
    """

    entry_id: str
    used_at: int
    width: int = 0
    height: int = 0
    preview: str = ""


@dataclass(slots=True)
class PackUse:
    """飞书侧边栏里一个贴纸包的最近发送时间（毫秒），用于按最近发送排序贴纸包。

    pack_id 为 ``pack:<包 ID>``（StickerHub 同步包）或 ``larkpack:<stickerSetId>``（飞书原生贴纸包）。
    """

    pack_id: str
    used_at: int


@dataclass(slots=True)
class RecentRemoval:
    """移除一条最近使用记录（墓碑），removed_at 为毫秒时间戳。"""

    entry_id: str
    removed_at: int
