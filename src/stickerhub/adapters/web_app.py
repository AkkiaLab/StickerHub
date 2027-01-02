"""Web 控制台 API 与飞书侧边栏只读同步 API（FastAPI）。

鉴权分两类，互不通用：
- Web 控制台接口：账号密码登录后的 HttpOnly 会话 Cookie；写操作额外校验 Origin。
- 飞书侧边栏同步接口（`/api/sync/`）：`Authorization: Bearer <Sync Token>`，读取启用的贴纸包，
  可上报飞书客户端上传得到的 key，并读写本账号的「最近使用」（`/api/sync/recent`）；
  不能访问管理接口，不读会话 Cookie，因此写请求不做 Origin 校验。

浏览器一键登录（类 OAuth 2.0 Device Flow）分两侧：
- 侧边栏侧 `POST /api/auth/device/start`、`/poll`：匿名、按 IP 限流，只凭高熵设备码换取令牌，
  不读会话 Cookie，因此与同步接口一样豁免 Origin 校验（飞书 file:// 页面不带可校验的 Origin）。
- 浏览器侧 `/api/auth/device/lookup`、`/approve`、`/deny`：必须是已登录会话，且照常校验 Origin。

侧边栏补丁包（`/api/lark-sidebar*`）无需登录：内容与公开仓库源码一致，不含任何实例配置，
匿名可下载才能支持终端一行命令安装；后端地址由安装命令参数传入，不写进补丁包。
已安装的侧边栏经 `/api/lark-sidebar/hot` 与 `/api/lark-sidebar/sidebar.js` 热更新渲染层脚本，
同样匿名只读：传输安全由部署方选择的 HTTP/HTTPS 承担，与补丁包下载一致。

飞书行内 Emoji 包（全站共用，后端从 Emoji 市场同步，见 services/emoji_packs.py）：
- 侧边栏侧 `GET /api/sync/emoji-packs`：Sync Token，列出启用的包与图片已就绪的条目，图片为 `/api/emoji-media`
  的短期签名地址（签名只绑定账号与过期时间，与贴纸素材签名前缀不同、不能互换）。
- 侧边栏侧 `/api/sync/recent-emoji`：Sync Token，读写本账号的 Emoji 最近使用（与贴纸最近使用分表，合并规则相同）。
- 管理端 `/api/admin/emoji-packs`：已登录会话且角色为 admin（写操作照常校验 Origin），
  触发同步（后台执行）、停用 / 排序与删除包。

一键上传诊断分两侧，鉴权同样互不通用：
- 侧边栏侧 `/api/sync/diagnostics`：Sync Token，上传、列出与删除本账号自己的脱敏诊断（不返回内容）。
- 管理端 `/api/admin/diagnostics`：只认 `Authorization: Bearer <WEB_DIAGNOSTICS_ADMIN_TOKEN>`（服务端管理令牌，
  与 Sync Token、会话 Cookie 均不通用），未配置时整组接口返回 404；可跨账号列表、按编号读取、删除与按时间批量清理。
"""

import asyncio
import hmac
import json
import logging
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlencode, urlparse

import uvicorn
from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint

from stickerhub.adapters.lark_sidebar_bundle import LarkSidebarBundle
from stickerhub.core.errors import (
    DiagnosticsQuotaError,
    DiagnosticsTooLargeError,
    PackBusyError,
    UserFacingError,
)
from stickerhub.core.models import (
    DiagnosticSummary,
    PackDetail,
    PackItemView,
    PackSummary,
    PackUse,
    RecentRemoval,
    RecentSticker,
    SyncTokenInfo,
    WebUser,
)
from stickerhub.core.ports import RemotePackSource
from stickerhub.services.auth import (
    DEVICE_LABEL_MAX_LENGTH,
    MAX_SYNC_TOKENS_PER_USER,
    PASSWORD_MAX_LENGTH,
    AuthService,
)
from stickerhub.services.binding import BindingService
from stickerhub.services.diagnostics import DiagnosticsService, format_diagnostic_code
from stickerhub.services.emoji_packs import (
    PACK_ID_PATTERN,
    EmojiPackService,
    EmojiPackView,
    EmojiSyncBusyError,
    EmojiSyncResult,
)
from stickerhub.services.pack_library import PackLibraryService
from stickerhub.services.recent_stickers import (
    DIMENSION_MAX,
    PACK_USE_ID_PATTERN,
    PREVIEW_MAX_LENGTH,
    RECENT_EMOJI_ID_PATTERN,
    RECENT_ENTRY_ID_PATTERN,
    RecentStickerService,
)
from stickerhub.utils.media_signing import (
    media_expiry,
    sign_emoji_media,
    sign_media,
    verify_emoji_media_signature,
    verify_media_signature,
)
from stickerhub.utils.rate_limit import SlidingWindowRateLimiter
from stickerhub.utils.tokens import hash_token

logger = logging.getLogger(__name__)

SESSION_COOKIE = "stickerhub_session"
MEDIA_URL_TTL_SECONDS = 3600
MAX_BODY_BYTES = 64 * 1024
# 诊断上传的请求体上限（入库内容另有 MAX_DIAGNOSTIC_BYTES 限制，见 DiagnosticsService）
DIAGNOSTICS_UPLOAD_PATH = "/api/sync/diagnostics"
DIAGNOSTICS_MAX_BODY_BYTES = 512 * 1024
DIAGNOSTICS_PURGE_INTERVAL_SECONDS = 3600
DISPLAY_NAME_MAX_LENGTH = 64
SYNC_API_VERSION = 1
RECENT_API_VERSION = 1
EMOJI_API_VERSION = 1
EMOJI_MEDIA_PATH = "/api/emoji-media/"
EMOJI_MEDIA_TTL_SECONDS = 6 * 3600
# 单次合并请求的事件上限（侧边栏按更小的批次发送，保证请求体不超过 MAX_BODY_BYTES）
RECENT_USES_PER_REQUEST = 50
RECENT_REMOVALS_PER_REQUEST = 100
RECENT_PACKS_PER_REQUEST = 50
# 毫秒时间戳上限（JS Number.MAX_SAFE_INTEGER）
_MAX_TIMESTAMP_MS = 2**53 - 1
# 跨域只开放给侧边栏使用的只读接口
_SYNC_PATH_PREFIX = "/api/sync/"
# 侧边栏发起与轮询一键登录的两个匿名端点（精确匹配，不含浏览器侧的批准接口）
_DEVICE_CLIENT_PATHS = ("/api/auth/device/start", "/api/auth/device/poll")
_CORS_PATH_PREFIXES = (_SYNC_PATH_PREFIX, "/api/media/", EMOJI_MEDIA_PATH, *_DEVICE_CLIENT_PATHS)
_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
_IMAGE_MIME_TYPES = {"image/png", "image/gif", "image/webp", "image/jpeg"}


@dataclass(slots=True)
class WebConfig:
    base_url: str = ""
    cors_allowed_origins: list[str] = field(default_factory=list)
    static_dir: str = ""


@dataclass(slots=True)
class RateLimits:
    login_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(20, 60)
    )
    login_user: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(5, 60)
    )
    register_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(5, 3600)
    )
    sensitive_user: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(10, 600)
    )
    sync_token: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(30, 60)
    )
    sync_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(60, 60)
    )
    media_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(1200, 60)
    )
    # 首次打开 Emoji 页会一次加载上千张小图，单独计数，不挤占贴纸素材的额度
    emoji_media_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(3000, 60)
    )
    emoji_sync_user: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(10, 600)
    )
    sidebar_download_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(60, 600)
    )
    sidebar_hot_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(60, 600)
    )
    device_start_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(10, 600)
    )
    device_poll_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(120, 60)
    )
    # 浏览器侧核对 / 批准 / 拒绝确认码：按账号与 IP 双重限流，防止爆破确认码
    device_verify_user: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(20, 600)
    )
    device_verify_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(30, 600)
    )
    diagnostics_upload_user: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(10, 600)
    )
    # 管理接口按 IP 限流（鉴权前计数，失败与成功一并计入）
    diagnostics_admin_ip: SlidingWindowRateLimiter = field(
        default_factory=lambda: SlidingWindowRateLimiter(60, 60)
    )


# ---- 请求/响应模型 ----


class CredentialsIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=PASSWORD_MAX_LENGTH)


class PackUpdateIn(BaseModel):
    is_enabled: bool | None = None
    display_name: str | None = Field(default=None, max_length=DISPLAY_NAME_MAX_LENGTH)


class PackOrderIn(BaseModel):
    pack_ids: list[int] = Field(max_length=1000)


class ItemUpdateIn(BaseModel):
    is_disabled: bool


class TokenLabelIn(BaseModel):
    label: str = Field(default="", max_length=DEVICE_LABEL_MAX_LENGTH)


class DeviceStartIn(BaseModel):
    client_label: str = Field(default="", max_length=DEVICE_LABEL_MAX_LENGTH)


class DevicePollIn(BaseModel):
    device_code: str = Field(min_length=1, max_length=128)


class DeviceCodeIn(BaseModel):
    user_code: str = Field(min_length=1, max_length=32)


class DeviceApproveIn(DeviceCodeIn):
    label: str = Field(default="", max_length=DEVICE_LABEL_MAX_LENGTH)


class ConsoleSummaryIn(BaseModel):
    """调试控制台摘要：只有行数与各级别计数，不接受任何代码、输出或返回值文本。"""

    model_config = ConfigDict(extra="forbid")

    lines: int = Field(default=0, ge=0, le=100000)
    dropped: int = Field(default=0, ge=0, le=10**9)
    input: int = Field(default=0, ge=0, le=100000)
    result: int = Field(default=0, ge=0, le=100000)
    info: int = Field(default=0, ge=0, le=100000)
    log: int = Field(default=0, ge=0, le=100000)
    warn: int = Field(default=0, ge=0, le=100000)
    error: int = Field(default=0, ge=0, le=100000)
    csp_blocked: bool = False


class DiagnosticUploadIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    diagnostics: dict[str, Any]
    console: ConsoleSummaryIn | None = None
    sidebar_version: str = Field(default="", max_length=32)


class FeishuKeyIn(BaseModel):
    # 飞书客户端上传返回的 token（如 img_v3_...），只允许安全字符
    image_key: str = Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")


class RecentUseIn(BaseModel):
    id: str = Field(pattern=RECENT_ENTRY_ID_PATTERN)
    used_at: int = Field(ge=1, le=_MAX_TIMESTAMP_MS)
    # 以下只对飞书原生贴纸（id 为 native:<key>）有意义，StickerHub 贴纸忽略
    width: int = Field(default=0, ge=0, le=DIMENSION_MAX)
    height: int = Field(default=0, ge=0, le=DIMENSION_MAX)
    preview: str = Field(default="", max_length=PREVIEW_MAX_LENGTH)


class RecentRemoveIn(BaseModel):
    id: str = Field(pattern=RECENT_ENTRY_ID_PATTERN)
    removed_at: int = Field(ge=1, le=_MAX_TIMESTAMP_MS)


class PackUseIn(BaseModel):
    # pack:<包 ID>（StickerHub 同步包）或 larkpack:<stickerSetId>（飞书原生贴纸包）
    id: str = Field(pattern=PACK_USE_ID_PATTERN)
    used_at: int = Field(ge=1, le=_MAX_TIMESTAMP_MS)


class RecentMergeIn(BaseModel):
    used: list[RecentUseIn] = Field(default_factory=list, max_length=RECENT_USES_PER_REQUEST)
    removed: list[RecentRemoveIn] = Field(
        default_factory=list, max_length=RECENT_REMOVALS_PER_REQUEST
    )
    # 贴纸包最近发送时间（侧边栏按它排序贴纸包）
    packs: list[PackUseIn] = Field(default_factory=list, max_length=RECENT_PACKS_PER_REQUEST)


class RecentEmojiUseIn(BaseModel):
    id: str = Field(pattern=RECENT_EMOJI_ID_PATTERN)
    used_at: int = Field(ge=1, le=_MAX_TIMESTAMP_MS)


class RecentEmojiRemoveIn(BaseModel):
    id: str = Field(pattern=RECENT_EMOJI_ID_PATTERN)
    removed_at: int = Field(ge=1, le=_MAX_TIMESTAMP_MS)


class RecentEmojiMergeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    used: list[RecentEmojiUseIn] = Field(default_factory=list, max_length=RECENT_USES_PER_REQUEST)
    removed: list[RecentEmojiRemoveIn] = Field(
        default_factory=list, max_length=RECENT_REMOVALS_PER_REQUEST
    )


class EmojiSyncIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # 为空时同步全部未删除的包；指定时只同步这些包，并恢复其中已删除的
    pack_ids: list[Annotated[str, Field(pattern=PACK_ID_PATTERN)]] | None = Field(
        default=None, max_length=100
    )


class EmojiPackUpdateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_enabled: bool | None = None
    sort_order: int | None = Field(default=None, ge=0, le=100000)


# ---- 应用工厂 ----


def create_web_app(
    auth: AuthService,
    binding: BindingService,
    packs: PackLibraryService,
    media_signing_key: bytes,
    config: WebConfig,
    pack_source: RemotePackSource | None = None,
    rate_limits: RateLimits | None = None,
    lark_sidebar: LarkSidebarBundle | None = None,
    clock: Callable[[], float] = time.time,
    recents: RecentStickerService | None = None,
    diagnostics: DiagnosticsService | None = None,
    diagnostics_admin_token: str = "",
    emoji: EmojiPackService | None = None,
    emoji_recents: RecentStickerService | None = None,
    emoji_auto_sync: bool = False,
) -> FastAPI:
    limits = rate_limits or RateLimits()
    # 只在内存里保留管理令牌的哈希，比较时用常量时间
    admin_token_hash = hash_token(diagnostics_admin_token) if diagnostics_admin_token else ""
    secure_cookie = config.base_url.startswith("https://")
    trusted_origin = _origin_of(config.base_url) if config.base_url else None
    running_resyncs: set[int] = set()
    background_tasks: set[asyncio.Task[None]] = set()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        purge_task = asyncio.create_task(_purge_diagnostics_loop()) if diagnostics else None
        emoji_task = (
            asyncio.create_task(_initial_emoji_sync()) if emoji and emoji_auto_sync else None
        )
        try:
            yield
        finally:
            if purge_task is not None:
                purge_task.cancel()
            if emoji_task is not None:
                emoji_task.cancel()

    async def _initial_emoji_sync() -> None:
        """库里还没有任何 Emoji 包时在后台同步一次（首批 Emoji 包）；失败只记日志，由管理员重试。"""
        assert emoji is not None  # narrowing：只在启用 Emoji 包时启动
        try:
            if not await emoji.has_packs():
                await emoji.sync()
        except Exception:  # noqa: BLE001
            logger.exception("首次同步 Emoji 包失败")

    async def _purge_diagnostics_loop() -> None:
        assert diagnostics is not None  # narrowing：只在启用诊断时启动
        while True:
            try:
                await diagnostics.purge_expired()
            except Exception:  # noqa: BLE001
                logger.exception("定期清理过期诊断失败")
            await asyncio.sleep(DIAGNOSTICS_PURGE_INTERVAL_SECONDS)

    app = FastAPI(
        title="StickerHub API",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

    # ---- 中间件 ----

    class SecurityMiddleware(BaseHTTPMiddleware):
        async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
            rejected = _reject_unsafe_request(request, trusted_origin)
            if rejected is not None:
                return rejected

            origin = request.headers.get("origin")
            cors_allowed = (
                origin is not None
                and origin in config.cors_allowed_origins
                and request.url.path.startswith(_CORS_PATH_PREFIXES)
            )
            if request.method == "OPTIONS" and request.url.path.startswith(_CORS_PATH_PREFIXES):
                response: Response = Response(status_code=204 if cors_allowed else 403)
            else:
                response = await call_next(request)

            if cors_allowed and origin:
                response.headers["Access-Control-Allow-Origin"] = origin
                response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
                response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
                response.headers["Access-Control-Max-Age"] = "600"
            if request.url.path.startswith(_CORS_PATH_PREFIXES):
                response.headers["Vary"] = "Origin"
            _apply_security_headers(request, response)
            return response

    app.add_middleware(SecurityMiddleware)

    @app.exception_handler(UserFacingError)
    async def _user_error_handler(request: Request, exc: UserFacingError) -> JSONResponse:
        del request
        return JSONResponse(status_code=400, content={"detail": str(exc)})

    # ---- 依赖 ----

    async def current_user(request: Request) -> WebUser:
        user = await auth.get_session_user(request.cookies.get(SESSION_COOKIE, ""))
        if user is None:
            raise HTTPException(status_code=401, detail="未登录或会话已过期")
        return user

    async def sync_session(request: Request) -> tuple[WebUser, SyncTokenInfo]:
        ip = _client_ip(request)
        _enforce(limits.sync_ip, ip)
        token = _bearer_token(request)
        session = await auth.get_sync_token_session(token) if token else None
        if session is None:
            raise HTTPException(
                status_code=401,
                detail="Sync Token 无效或已吊销",
                headers={"WWW-Authenticate": "Bearer"},
            )
        _enforce(limits.sync_token, str(session[0].user_id))
        return session

    async def sync_user(
        session: Annotated[tuple[WebUser, SyncTokenInfo], Depends(sync_session)],
    ) -> WebUser:
        return session[0]

    def require_diagnostics() -> DiagnosticsService:
        if diagnostics is None:
            raise HTTPException(status_code=404, detail="当前部署未启用诊断上传")
        return diagnostics

    async def diagnostics_admin(request: Request) -> DiagnosticsService:
        """管理端鉴权：只认服务端管理令牌，不读 Sync Token 与会话 Cookie；未配置令牌时整组接口不存在。"""
        if diagnostics is None or not admin_token_hash:
            raise HTTPException(status_code=404, detail="Not Found")
        _enforce(limits.diagnostics_admin_ip, _client_ip(request))
        token = _bearer_token(request)
        if not token or not hmac.compare_digest(hash_token(token), admin_token_hash):
            logger.warning("诊断管理接口鉴权失败: ip=%s", _client_ip(request))
            raise HTTPException(
                status_code=401, detail="管理令牌无效", headers={"WWW-Authenticate": "Bearer"}
            )
        return diagnostics

    async def current_admin(request: Request) -> WebUser:
        user = await current_user(request)
        if user.role != "admin":
            raise HTTPException(status_code=403, detail="需要管理员权限")
        return user

    UserDep = Annotated[WebUser, Depends(current_user)]
    AdminDep = Annotated[WebUser, Depends(current_admin)]
    DiagDep = Annotated[DiagnosticsService, Depends(require_diagnostics)]
    AdminDiagDep = Annotated[DiagnosticsService, Depends(diagnostics_admin)]
    SyncUserDep = Annotated[WebUser, Depends(sync_user)]
    SyncSessionDep = Annotated[tuple[WebUser, SyncTokenInfo], Depends(sync_session)]

    def verification_uri(request: Request) -> str:
        # Web 控制台使用 hash 路由；未配置 WEB_BASE_URL 时用本次请求的访问地址
        base = config.base_url.rstrip("/") or _origin_of(str(request.base_url))
        return f"{base}/#/device"

    def enforce_device_verify(request: Request, user: WebUser) -> None:
        _enforce(limits.device_verify_ip, _client_ip(request))
        _enforce(limits.device_verify_user, str(user.user_id))

    def media_url(user_id: int, item_id: int) -> str:
        expires_at = media_expiry(int(clock()), MEDIA_URL_TTL_SECONDS)
        signature = sign_media(media_signing_key, user_id, item_id, expires_at)
        query = urlencode({"u": user_id, "exp": expires_at, "sig": signature})
        return f"{config.base_url}/api/media/{item_id}?{query}"

    def emoji_media_urls(user_id: int) -> Callable[[int], str]:
        expires_at = media_expiry(int(clock()), EMOJI_MEDIA_TTL_SECONDS)
        query = urlencode(
            {
                "u": user_id,
                "exp": expires_at,
                "sig": sign_emoji_media(media_signing_key, user_id, expires_at),
            }
        )
        return lambda item_id: f"{config.base_url}{EMOJI_MEDIA_PATH}{item_id}?{query}"

    def set_session_cookie(response: Response, token: str) -> None:
        response.set_cookie(
            SESSION_COOKIE,
            token,
            max_age=auth.session_ttl_seconds,
            httponly=True,
            secure=secure_cookie,
            samesite="lax",
            path="/",
        )

    # ---- 基础 ----

    @app.get("/api/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/meta")
    async def meta() -> dict[str, Any]:
        return {
            "registration_enabled": auth.registration_enabled,
            "telegram_resync_available": pack_source is not None,
        }

    # ---- 认证 ----

    @app.post("/api/auth/register", status_code=201)
    async def register(body: CredentialsIn, request: Request, response: Response) -> dict[str, Any]:
        if not auth.registration_enabled:
            raise HTTPException(status_code=403, detail="当前未开放注册")
        _enforce(limits.register_ip, _client_ip(request))
        user = await auth.register(body.username, body.password)
        set_session_cookie(response, await auth.create_session(user.user_id))
        return {"user": _user_json(user)}

    @app.post("/api/auth/login")
    async def login(body: CredentialsIn, request: Request, response: Response) -> dict[str, Any]:
        _enforce(limits.login_ip, _client_ip(request))
        _enforce(limits.login_user, body.username.strip().lower())
        user = await auth.authenticate(body.username, body.password)
        if user is None:
            logger.warning("Web 登录失败: ip=%s", _client_ip(request))
            raise HTTPException(status_code=401, detail="用户名或密码错误")
        set_session_cookie(response, await auth.create_session(user.user_id))
        logger.info("Web 登录成功: user_id=%s", user.user_id)
        return {"user": _user_json(user)}

    @app.post("/api/auth/logout", status_code=204)
    async def logout(request: Request) -> Response:
        await auth.delete_session(request.cookies.get(SESSION_COOKIE, ""))
        response = Response(status_code=204)
        response.delete_cookie(SESSION_COOKIE, path="/", secure=secure_cookie, httponly=True)
        return response

    @app.get("/api/me")
    async def me(user: UserDep) -> dict[str, Any]:
        telegram_id = await binding.get_platform_user_id_for_user(user.user_id, "telegram")
        return {
            "user": _user_json(user),
            "telegram": {"bound": telegram_id is not None, "user_id": telegram_id},
        }

    # ---- Telegram 绑定 ----

    @app.post("/api/telegram/bind-code", status_code=201)
    async def create_bind_code(user: UserDep) -> dict[str, Any]:
        _enforce(limits.sensitive_user, f"bind:{user.user_id}")
        code, expires_at = await auth.create_web_bind_code(user.user_id)
        return {"code": code, "command": f"/bind {code}", "expires_at": expires_at}

    @app.get("/api/telegram/binding")
    async def get_telegram_binding(user: UserDep) -> dict[str, Any]:
        telegram_id = await binding.get_platform_user_id_for_user(user.user_id, "telegram")
        return {"bound": telegram_id is not None, "user_id": telegram_id}

    @app.delete("/api/telegram/binding", status_code=204)
    async def delete_telegram_binding(user: UserDep) -> Response:
        if not await binding.unbind_platform_for_user(user.user_id, "telegram"):
            raise HTTPException(status_code=404, detail="当前账号未绑定 Telegram")
        return Response(status_code=204)

    # ---- 贴纸包管理 ----

    @app.get("/api/packs")
    async def list_packs(user: UserDep) -> dict[str, Any]:
        summaries = await packs.list_user_packs(user.user_id)
        return {"packs": [_pack_json(s, user.user_id, media_url) for s in summaries]}

    @app.put("/api/packs/order", status_code=204)
    async def reorder_packs(body: PackOrderIn, user: UserDep) -> Response:
        if not await packs.reorder_packs(user.user_id, body.pack_ids):
            raise HTTPException(status_code=400, detail="排序列表必须恰好包含账号名下的全部贴纸包")
        return Response(status_code=204)

    @app.get("/api/packs/{pack_id}")
    async def get_pack(pack_id: int, user: UserDep) -> dict[str, Any]:
        detail = await packs.get_user_pack_detail(user.user_id, pack_id)
        if detail is None:
            raise _pack_not_found()
        return {"pack": _pack_detail_json(detail, user.user_id, media_url, include_disabled=True)}

    @app.patch("/api/packs/{pack_id}")
    async def update_pack(pack_id: int, body: PackUpdateIn, user: UserDep) -> dict[str, Any]:
        display_name: str | None = None
        clear_display_name = False
        if "display_name" in body.model_fields_set:
            display_name = (body.display_name or "").strip() or None
            clear_display_name = display_name is None
        if not await packs.update_pack(
            user.user_id,
            pack_id,
            is_enabled=body.is_enabled,
            display_name=display_name,
            clear_display_name=clear_display_name,
        ):
            raise _pack_not_found()
        detail = await packs.get_user_pack_detail(user.user_id, pack_id)
        if detail is None:
            raise _pack_not_found()
        return {"pack": _pack_json(detail.summary, user.user_id, media_url)}

    @app.delete("/api/packs/{pack_id}", status_code=204)
    async def delete_pack(pack_id: int, user: UserDep) -> Response:
        if pack_id in running_resyncs:
            raise HTTPException(status_code=409, detail="该贴纸包正在重新同步，请稍后再删除")
        try:
            deleted = await packs.delete_pack(user.user_id, pack_id)
        except PackBusyError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if not deleted:
            raise _pack_not_found()
        return Response(status_code=204)

    @app.post("/api/packs/{pack_id}/resync", status_code=202)
    async def resync_pack(pack_id: int, user: UserDep) -> dict[str, Any]:
        if pack_source is None:
            raise HTTPException(status_code=503, detail="当前未启用 Telegram，无法重新同步")
        detail = await packs.get_user_pack_detail(user.user_id, pack_id)
        if detail is None:
            raise _pack_not_found()
        if pack_id in running_resyncs or packs.is_pack_busy(
            user.user_id, detail.summary.set_name, pack_id
        ):
            raise HTTPException(status_code=409, detail="该贴纸包正在重新同步")
        _enforce(limits.sensitive_user, f"resync:{user.user_id}")

        running_resyncs.add(pack_id)
        await packs.mark_sync_running(user.user_id, pack_id)
        task = asyncio.create_task(_run_resync(user.user_id, pack_id))
        background_tasks.add(task)
        task.add_done_callback(background_tasks.discard)
        return {"status": "running"}

    async def _run_resync(user_id: int, pack_id: int) -> None:
        assert pack_source is not None  # narrowing：调用方已校验
        try:
            result = await packs.resync_pack_for_user(user_id, pack_id, pack_source)
            logger.info(
                "Web 重新同步结束: user_id=%s pack_id=%s status=%s",
                user_id,
                pack_id,
                result.status if result else "not_found",
            )
        except Exception:  # noqa: BLE001
            logger.exception("Web 重新同步失败: user_id=%s pack_id=%s", user_id, pack_id)
        finally:
            running_resyncs.discard(pack_id)

    @app.patch("/api/packs/{pack_id}/items/{item_id}", status_code=204)
    async def update_item(
        pack_id: int, item_id: int, body: ItemUpdateIn, user: UserDep
    ) -> Response:
        if not await packs.set_item_disabled(user.user_id, pack_id, item_id, body.is_disabled):
            raise HTTPException(status_code=404, detail="贴纸不存在或不属于当前账号")
        return Response(status_code=204)

    # ---- 浏览器一键登录：侧边栏侧（匿名，凭设备码） ----

    @app.post("/api/auth/device/start")
    async def device_start(body: DeviceStartIn, request: Request) -> dict[str, Any]:
        _enforce(limits.device_start_ip, _client_ip(request))
        started = await auth.start_device_auth(body.client_label)
        uri = verification_uri(request)
        return {
            "device_code": started.device_code,
            "user_code": started.user_code,
            "verification_uri": uri,
            "verification_uri_complete": f"{uri}?code={started.user_code}",
            "expires_in": started.expires_in,
            "interval": started.interval,
        }

    @app.post("/api/auth/device/poll")
    async def device_poll(body: DevicePollIn, request: Request) -> dict[str, Any]:
        _enforce(limits.device_poll_ip, _client_ip(request))
        result = await auth.poll_device_auth(body.device_code)
        data: dict[str, Any] = {"status": result.status}
        if result.token and result.info:
            data["sync_token"] = result.token
            data["device"] = _token_info_json(result.info)
        return data

    # ---- 浏览器一键登录：浏览器侧（会话 Cookie + Origin 校验） ----

    @app.post("/api/auth/device/lookup")
    async def device_lookup(body: DeviceCodeIn, request: Request, user: UserDep) -> dict[str, Any]:
        enforce_device_verify(request, user)
        label = await auth.lookup_device_auth(body.user_code)
        if label is None:
            raise _device_code_not_found()
        return {"client_label": label}

    @app.post("/api/auth/device/approve")
    async def device_approve(
        body: DeviceApproveIn, request: Request, user: UserDep
    ) -> dict[str, Any]:
        enforce_device_verify(request, user)
        if not await auth.approve_device_auth(user.user_id, body.user_code, body.label):
            raise _device_code_not_found()
        return {"status": "approved"}

    @app.post("/api/auth/device/deny")
    async def device_deny(body: DeviceCodeIn, request: Request, user: UserDep) -> dict[str, Any]:
        enforce_device_verify(request, user)
        if not await auth.deny_device_auth(body.user_code):
            raise _device_code_not_found()
        return {"status": "denied"}

    # ---- Sync Token 管理（每台设备一条） ----

    @app.get("/api/sync-tokens")
    async def list_sync_tokens(user: UserDep) -> dict[str, Any]:
        tokens = await auth.list_sync_tokens(user.user_id)
        return {"tokens": [_token_info_json(t) for t in tokens], "max": MAX_SYNC_TOKENS_PER_USER}

    @app.post("/api/sync-tokens", status_code=201)
    async def issue_sync_token(body: TokenLabelIn, user: UserDep) -> dict[str, Any]:
        _enforce(limits.sensitive_user, f"token:{user.user_id}")
        token, info = await auth.issue_sync_token(user.user_id, body.label)
        return {"token": _token_info_json(info), "plaintext": token}

    @app.delete("/api/sync-tokens/{token_id}", status_code=204)
    async def revoke_sync_token(token_id: int, user: UserDep) -> Response:
        if not await auth.revoke_sync_token(user.user_id, token_id):
            raise HTTPException(status_code=404, detail="设备令牌不存在或已吊销")
        return Response(status_code=204)

    # ---- 飞书侧边栏只读同步 ----

    @app.get("/api/sync/me")
    async def sync_me(session: SyncSessionDep) -> dict[str, Any]:
        user, info = session
        return {"user": {"username": user.username}, "device": _token_info_json(info)}

    @app.delete("/api/sync/token", status_code=204)
    async def sync_logout(request: Request, session: SyncSessionDep) -> Response:
        """侧边栏「退出登录」：吊销当前设备自己的令牌，不影响其他设备。"""
        del session
        await auth.revoke_sync_token_by_value(_bearer_token(request))
        return Response(status_code=204)

    @app.get("/api/sync/packs")
    async def sync_packs(user: SyncUserDep) -> dict[str, Any]:
        details = await packs.list_sync_packs(user.user_id)
        return {
            "version": SYNC_API_VERSION,
            "generated_at": int(clock()),
            # 后端内置的补丁版本，侧边栏据此提示更新；未内置时为 null
            "lark_sidebar": {"version": lark_sidebar.version} if lark_sidebar else None,
            "packs": [
                _pack_detail_json(d, user.user_id, media_url, include_disabled=False)
                for d in details
            ],
        }

    @app.put("/api/sync/items/{item_id}/feishu-key", status_code=204)
    async def put_feishu_key(item_id: int, body: FeishuKeyIn, user: SyncUserDep) -> Response:
        """侧边栏上报经飞书客户端上传得到的 key，按 Sync Token 所属账号缓存。

        条目不存在、不属于该账号、已屏蔽、已移除或所在包未启用时一律 404，不区分原因。
        """
        if not await packs.set_item_feishu_key(user.user_id, item_id, body.image_key):
            raise HTTPException(status_code=404, detail="贴纸不存在")
        return Response(status_code=204)

    # ---- 飞书侧边栏「最近使用」（按账号同步，多设备共享） ----

    def require_recents() -> RecentStickerService:
        if recents is None:
            raise HTTPException(status_code=404, detail="最近使用同步未启用")
        return recents

    RecentsDep = Annotated[RecentStickerService, Depends(require_recents)]

    @app.get("/api/sync/recent")
    async def sync_recent(user: SyncUserDep, service: RecentsDep) -> dict[str, Any]:
        entries = await service.list_recent(user.user_id)
        pack_uses = await service.list_pack_uses(user.user_id)
        return _recent_json(user, service, entries, pack_uses)

    @app.post("/api/sync/recent")
    async def merge_recent(
        body: RecentMergeIn, user: SyncUserDep, service: RecentsDep
    ) -> dict[str, Any]:
        """合并侧边栏上报的使用 / 移除事件（各取较新时间戳），返回合并后的列表。"""
        entries = await service.merge(
            user.user_id,
            [
                RecentSticker(
                    entry_id=u.id,
                    used_at=u.used_at,
                    width=u.width,
                    height=u.height,
                    preview=u.preview,
                )
                for u in body.used
            ],
            [RecentRemoval(entry_id=r.id, removed_at=r.removed_at) for r in body.removed],
            [PackUse(pack_id=p.id, used_at=p.used_at) for p in body.packs],
        )
        pack_uses = await service.list_pack_uses(user.user_id)
        return _recent_json(user, service, entries, pack_uses)

    # ---- 飞书行内 Emoji 包（全站共用）与 Emoji 最近使用 ----

    def require_emoji() -> EmojiPackService:
        if emoji is None:
            raise HTTPException(status_code=404, detail="当前部署未启用 Emoji 包")
        return emoji

    def require_emoji_recents() -> RecentStickerService:
        if emoji_recents is None:
            raise HTTPException(status_code=404, detail="Emoji 最近使用同步未启用")
        return emoji_recents

    EmojiDep = Annotated[EmojiPackService, Depends(require_emoji)]
    EmojiRecentsDep = Annotated[RecentStickerService, Depends(require_emoji_recents)]

    @app.get("/api/sync/emoji-packs")
    async def sync_emoji_packs(user: SyncUserDep, service: EmojiDep) -> dict[str, Any]:
        packs_view = await service.list_packs(include_items=True, for_sync=True)
        url_of = emoji_media_urls(user.user_id)
        return {
            "version": EMOJI_API_VERSION,
            "revision": await service.revision(),
            "generated_at": int(clock()),
            "packs": [_emoji_pack_sync_json(p, url_of) for p in packs_view],
        }

    @app.get(EMOJI_MEDIA_PATH + "{item_id}")
    async def get_emoji_media(
        item_id: int, request: Request, service: EmojiDep, u: int = 0, exp: int = 0, sig: str = ""
    ) -> Response:
        _enforce(limits.emoji_media_ip, _client_ip(request))
        if not sig or not verify_emoji_media_signature(
            media_signing_key, u, exp, sig, int(clock())
        ):
            raise HTTPException(status_code=401, detail="图片链接无效或已过期")
        resolved = await service.resolve_media(item_id)
        if resolved is None:
            raise HTTPException(status_code=404, detail="图片不存在")
        path, mime_type = resolved
        media_type = mime_type if mime_type in _IMAGE_MIME_TYPES else "application/octet-stream"
        return FileResponse(
            path,
            media_type=media_type,
            headers={"Cache-Control": f"private, max-age={EMOJI_MEDIA_TTL_SECONDS}"},
        )

    @app.get("/api/sync/recent-emoji")
    async def sync_recent_emoji(user: SyncUserDep, service: EmojiRecentsDep) -> dict[str, Any]:
        return _recent_json(user, service, await service.list_recent(user.user_id), None)

    @app.post("/api/sync/recent-emoji")
    async def merge_recent_emoji(
        body: RecentEmojiMergeIn, user: SyncUserDep, service: EmojiRecentsDep
    ) -> dict[str, Any]:
        entries = await service.merge(
            user.user_id,
            [RecentSticker(entry_id=u.id, used_at=u.used_at) for u in body.used],
            [RecentRemoval(entry_id=r.id, removed_at=r.removed_at) for r in body.removed],
        )
        return _recent_json(user, service, entries, None)

    @app.get("/api/admin/emoji-packs")
    async def admin_list_emoji_packs(admin: AdminDep, service: EmojiDep) -> dict[str, Any]:
        del admin
        return {
            "syncing": service.syncing,
            "last_sync": _emoji_sync_json(service.last_sync),
            "packs": [_emoji_pack_admin_json(p) for p in await service.list_packs()],
        }

    @app.post("/api/admin/emoji-packs/sync", status_code=202)
    async def admin_sync_emoji_packs(
        body: EmojiSyncIn, admin: AdminDep, service: EmojiDep
    ) -> dict[str, Any]:
        _enforce(limits.emoji_sync_user, str(admin.user_id))
        if service.syncing:
            raise HTTPException(status_code=409, detail="Emoji 包正在同步，请稍后再试")
        task = asyncio.create_task(_run_emoji_sync(service, body.pack_ids))
        background_tasks.add(task)
        task.add_done_callback(background_tasks.discard)
        return {"status": "started"}

    async def _run_emoji_sync(service: EmojiPackService, pack_ids: list[str] | None) -> None:
        try:
            await service.sync(pack_ids)
        except EmojiSyncBusyError:
            pass
        except Exception:  # noqa: BLE001
            logger.exception("Emoji 包同步失败")

    @app.patch("/api/admin/emoji-packs/{pack_id}")
    async def admin_update_emoji_pack(
        pack_id: str, body: EmojiPackUpdateIn, admin: AdminDep, service: EmojiDep
    ) -> Response:
        del admin
        if not await service.update_pack(pack_id, body.is_enabled, body.sort_order):
            raise HTTPException(status_code=404, detail="Emoji 包不存在")
        return Response(status_code=204)

    @app.delete("/api/admin/emoji-packs/{pack_id}", status_code=204)
    async def admin_delete_emoji_pack(pack_id: str, admin: AdminDep, service: EmojiDep) -> Response:
        del admin
        if service.syncing:
            raise HTTPException(status_code=409, detail="Emoji 包正在同步，请稍后再试")
        if not await service.delete_pack(pack_id):
            raise HTTPException(status_code=404, detail="Emoji 包不存在")
        return Response(status_code=204)

    # ---- 飞书侧边栏一键上传诊断（Sync Token，只能操作本账号自己的诊断） ----

    @app.post(DIAGNOSTICS_UPLOAD_PATH, status_code=201)
    async def upload_diagnostic(
        body: DiagnosticUploadIn, request: Request, session: SyncSessionDep, service: DiagDep
    ) -> dict[str, Any]:
        user, info = session
        _enforce(limits.diagnostics_upload_user, str(user.user_id))
        try:
            summary = await service.upload(
                user.user_id,
                body.diagnostics,
                console=body.console.model_dump() if body.console else None,
                sidebar_version=body.sidebar_version,
                token_id=info.token_id,
                device_label=info.label,
                secrets=[_bearer_token(request)],
            )
        except DiagnosticsTooLargeError as exc:
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        except DiagnosticsQuotaError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        data = _diagnostic_json(summary, admin=False)
        data["expires_at"] = summary.created_at + service.retention_seconds
        return data

    @app.get(DIAGNOSTICS_UPLOAD_PATH)
    async def list_own_diagnostics(user: SyncUserDep, service: DiagDep) -> dict[str, Any]:
        items = await service.list_for_user(user.user_id)
        return {
            "diagnostics": [_diagnostic_json(d, admin=False) for d in items],
            "max": service.max_per_user,
            "retention_seconds": service.retention_seconds,
        }

    @app.delete(DIAGNOSTICS_UPLOAD_PATH + "/{code}", status_code=204)
    async def delete_own_diagnostic(code: str, user: SyncUserDep, service: DiagDep) -> Response:
        if not await service.delete_for_user(user.user_id, code):
            raise _diagnostic_not_found()
        return Response(status_code=204)

    # ---- 诊断管理端（独立管理令牌） ----

    @app.get("/api/admin/diagnostics")
    async def admin_list_diagnostics(service: AdminDiagDep) -> dict[str, Any]:
        items = await service.list_all()
        return {"diagnostics": [_diagnostic_json(d, admin=True) for d in items]}

    @app.get("/api/admin/diagnostics/{code}")
    async def admin_get_diagnostic(code: str, service: AdminDiagDep) -> dict[str, Any]:
        report = await service.get(code)
        if report is None:
            raise _diagnostic_not_found()
        data = _diagnostic_json(report.summary, admin=True)
        data["content"] = json.loads(report.content)
        return data

    @app.delete("/api/admin/diagnostics/{code}", status_code=204)
    async def admin_delete_diagnostic(code: str, service: AdminDiagDep) -> Response:
        if not await service.delete(code):
            raise _diagnostic_not_found()
        return Response(status_code=204)

    @app.delete("/api/admin/diagnostics")
    async def admin_purge_diagnostics(
        service: AdminDiagDep, before: Annotated[int, Query(ge=0)]
    ) -> dict[str, Any]:
        """按时间批量清理：删除 created_at 早于 before（Unix 秒）的全部诊断。"""
        return {"deleted": await service.purge_before(before)}

    @app.get("/api/media/{item_id}")
    async def get_media(
        item_id: int,
        request: Request,
        u: int | None = None,
        exp: int | None = None,
        sig: str | None = None,
    ) -> Response:
        _enforce(limits.media_ip, _client_ip(request))
        user_id: int | None = None
        if u is not None and exp is not None and sig:
            if verify_media_signature(media_signing_key, u, item_id, exp, sig, int(clock())):
                user_id = u
        else:
            token = _bearer_token(request)
            if token:
                user = await auth.get_sync_token_user(token)
            else:
                user = await auth.get_session_user(request.cookies.get(SESSION_COOKIE, ""))
            user_id = user.user_id if user else None
        if user_id is None:
            raise HTTPException(status_code=401, detail="素材链接无效或已过期")

        resolved = await packs.resolve_media(user_id, item_id)
        if resolved is None:
            raise HTTPException(status_code=404, detail="素材不存在")
        path, mime_type = resolved
        media_type = mime_type if mime_type in _IMAGE_MIME_TYPES else "application/octet-stream"
        return FileResponse(
            path,
            media_type=media_type,
            headers={"Cache-Control": f"private, max-age={MEDIA_URL_TTL_SECONDS}"},
        )

    # ---- 飞书 macOS 侧边栏补丁包（匿名只读，不开放跨域） ----

    def require_sidebar_bundle(request: Request) -> LarkSidebarBundle:
        _enforce(limits.sidebar_download_ip, _client_ip(request))
        if lark_sidebar is None:
            raise HTTPException(status_code=404, detail="当前部署未内置飞书侧边栏补丁包")
        return lark_sidebar

    BundleDep = Annotated[LarkSidebarBundle, Depends(require_sidebar_bundle)]

    def require_sidebar_hot(request: Request) -> LarkSidebarBundle:
        _enforce(limits.sidebar_hot_ip, _client_ip(request))
        if lark_sidebar is None:
            raise HTTPException(status_code=404, detail="当前部署未内置飞书侧边栏补丁包")
        return lark_sidebar

    HotDep = Annotated[LarkSidebarBundle, Depends(require_sidebar_hot)]

    @app.get("/api/lark-sidebar")
    async def lark_sidebar_manifest(bundle: BundleDep) -> dict[str, Any]:
        return {
            "version": bundle.version,
            "file": bundle.file_name,
            "size": bundle.size,
            "sha256": bundle.sha256,
        }

    @app.get("/api/lark-sidebar/download")
    async def lark_sidebar_download(bundle: BundleDep) -> Response:
        return FileResponse(
            bundle.archive_path,
            media_type="application/gzip",
            filename=bundle.file_name,
        )

    @app.get("/api/lark-sidebar/install.sh")
    async def lark_sidebar_installer(bundle: BundleDep) -> Response:
        return FileResponse(bundle.installer_path, media_type="text/plain; charset=utf-8")

    @app.get("/api/lark-sidebar/hot")
    async def lark_sidebar_hot_meta(bundle: HotDep) -> dict[str, Any]:
        """热更新元信息（不含任何 URL：侧边栏只向本机配置的后端固定路径拉取脚本）。"""
        return {
            "protocol": bundle.hot_protocol,
            "version": bundle.version,
            "size": bundle.sidebar_size,
            "sha256": bundle.sidebar_sha256,
        }

    @app.get("/api/lark-sidebar/sidebar.js")
    async def lark_sidebar_script(bundle: HotDep) -> Response:
        return FileResponse(bundle.sidebar_path, media_type="text/javascript; charset=utf-8")

    # ---- P3 Web 控制台静态资源挂载点 ----

    if config.static_dir:
        static_path = Path(config.static_dir)
        if static_path.is_dir():
            app.mount("/", StaticFiles(directory=static_path, html=True), name="web-console")
            logger.info("已挂载 Web 控制台静态资源: dir=%s", static_path)
        else:
            logger.warning("WEB_STATIC_DIR 不存在，跳过静态资源挂载: dir=%s", static_path)

    return app


# ---- 辅助函数 ----


def _origin_of(url: str) -> str:
    parsed = urlparse(url)
    return f"{parsed.scheme}://{parsed.netloc}".lower()


def _reject_unsafe_request(request: Request, trusted_origin: str | None) -> Response | None:
    """写操作的 CSRF 与请求体大小防护。"""
    content_length = request.headers.get("content-length")
    if content_length is not None:
        limit = (
            DIAGNOSTICS_MAX_BODY_BYTES
            if request.method == "POST" and request.url.path == DIAGNOSTICS_UPLOAD_PATH
            else MAX_BODY_BYTES
        )
        try:
            too_large = int(content_length) > limit
        except ValueError:
            return JSONResponse(status_code=400, content={"detail": "Content-Length 不合法"})
        if too_large:
            return JSONResponse(status_code=413, content={"detail": "请求体过大"})
    elif "chunked" in request.headers.get("transfer-encoding", "").lower():
        return JSONResponse(status_code=411, content={"detail": "需要 Content-Length"})

    if request.method in _SAFE_METHODS:
        return None
    if _is_bearer_sync_request(request):
        # 侧边栏同步接口只认 Authorization: Bearer <Sync Token>、不读会话 Cookie，没有 CSRF 面；
        # 飞书桌面端 file:// 页面发出的写请求不带可校验的 Origin，因此不做来源校验
        return None
    if request.url.path in _DEVICE_CLIENT_PATHS:
        # 一键登录的发起与轮询同样不读会话 Cookie，只凭设备码，跨站伪造请求拿不到任何东西
        return None
    origin = request.headers.get("origin")
    if origin is not None:
        expected = trusted_origin or _origin_of(f"{request.url.scheme}://{request.url.netloc}")
        if origin.lower() != expected:
            logger.warning("拒绝跨站写请求: path=%s origin=%s", request.url.path, origin)
            return JSONResponse(status_code=403, content={"detail": "跨站请求被拒绝"})
    elif request.headers.get("sec-fetch-site") == "cross-site":
        return JSONResponse(status_code=403, content={"detail": "跨站请求被拒绝"})
    return None


def _is_bearer_sync_request(request: Request) -> bool:
    return request.url.path.startswith(_SYNC_PATH_PREFIX) and bool(_bearer_token(request))


def _apply_security_headers(request: Request, response: Response) -> None:
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("X-Frame-Options", "DENY")
    if request.url.path.startswith(("/api/media/", EMOJI_MEDIA_PATH)):
        response.headers.setdefault("Content-Security-Policy", "default-src 'none'; sandbox")
    elif request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _bearer_token(request: Request) -> str:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    return token.strip() if scheme.lower() == "bearer" else ""


def _enforce(limiter: SlidingWindowRateLimiter, key: str) -> None:
    retry_after = limiter.hit(key)
    if retry_after is not None:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="请求过于频繁，请稍后再试",
            headers={"Retry-After": str(int(retry_after))},
        )


def _device_code_not_found() -> HTTPException:
    return HTTPException(
        status_code=404, detail="确认码无效、已过期或已处理，请回到飞书重新发起登录"
    )


def _diagnostic_not_found() -> HTTPException:
    return HTTPException(status_code=404, detail="诊断不存在或已删除")


def _diagnostic_json(summary: DiagnosticSummary, admin: bool) -> dict[str, Any]:
    data: dict[str, Any] = {
        "code": format_diagnostic_code(summary.code),
        "device_label": summary.device_label,
        "sidebar_version": summary.sidebar_version,
        "size": summary.size,
        "created_at": summary.created_at,
    }
    if admin:
        data["user"] = {"id": summary.user_id, "username": summary.username}
    return data


def _pack_not_found() -> HTTPException:
    return HTTPException(status_code=404, detail="贴纸包不存在或不属于当前账号")


def _user_json(user: WebUser) -> dict[str, Any]:
    return {"id": user.user_id, "username": user.username, "role": user.role}


def _token_info_json(info: SyncTokenInfo) -> dict[str, Any]:
    return {
        "id": info.token_id,
        "label": info.label,
        "source": info.source,
        "hint": info.token_hint,
        "created_at": info.created_at,
        "last_used_at": info.last_used_at,
    }


MediaUrlBuilder = Callable[[int, int], str]


def _recent_json(
    user: WebUser,
    service: RecentStickerService,
    entries: list[RecentSticker],
    pack_uses: list[PackUse] | None,
) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    for entry in entries:
        item: dict[str, Any] = {"id": entry.entry_id, "used_at": entry.used_at}
        if entry.entry_id.startswith("native:"):
            item.update(
                {
                    "key": entry.entry_id.removeprefix("native:"),
                    "width": entry.width,
                    "height": entry.height,
                    "preview": entry.preview,
                }
            )
        items.append(item)
    data: dict[str, Any] = {
        "version": RECENT_API_VERSION,
        # 侧边栏据此判断本机缓存属于哪个账号：换账号登录时不把上一个账号的记录合并进来
        "account": str(user.user_id),
        "max": service.max_entries,
        "server_time": service.now_ms(),
        "items": items,
    }
    if pack_uses is not None:
        # 贴纸包最近发送时间（按时间倒序），侧边栏据此排序底栏与分区
        data["packs"] = [{"id": p.pack_id, "used_at": p.used_at} for p in pack_uses]
    return data


def _emoji_pack_sync_json(pack: EmojiPackView, url_of: Callable[[int], str]) -> dict[str, Any]:
    groups: list[dict[str, str]] = []
    for item in pack.items:
        if item.group_id and all(g["id"] != item.group_id for g in groups):
            groups.append({"id": item.group_id, "name": item.group_name})
    return {
        "id": pack.pack_id,
        "name": pack.name,
        "scope": pack.scope,
        "groups": groups,
        "items": [
            {"key": i.key, "label": i.label, "group": i.group_id, "url": url_of(i.item_id)}
            for i in pack.items
        ],
    }


def _emoji_pack_admin_json(pack: EmojiPackView) -> dict[str, Any]:
    return {
        "id": pack.pack_id,
        "name": pack.name,
        "description": pack.description,
        "scope": pack.scope,
        "sort_order": pack.sort_order,
        "is_enabled": pack.is_enabled,
        "is_deleted": pack.is_deleted,
        "last_sync_status": pack.last_sync_status,
        "synced_at": pack.synced_at,
        "item_count": pack.item_count,
        "ready_count": pack.ready_count,
    }


def _emoji_sync_json(result: EmojiSyncResult | None) -> dict[str, Any] | None:
    if result is None:
        return None
    return {
        "status": result.status,
        "error": result.error,
        "started_at": result.started_at,
        "finished_at": result.finished_at,
        "incomplete_packs": result.incomplete_packs,
        "missing_items": result.missing_items,
        "packs": [
            {
                "id": p.pack_id,
                "status": p.status,
                "items": p.items,
                "downloaded": p.downloaded,
                "failed_images": p.failed_images,
                "failure_reasons": p.failure_reasons,
                "removed": p.removed,
                "error": p.error,
            }
            for p in result.packs
        ],
    }


def _pack_json(summary: PackSummary, user_id: int, media_url: MediaUrlBuilder) -> dict[str, Any]:
    return {
        "id": summary.pack_id,
        "set_name": summary.set_name,
        "title": summary.title,
        "display_name": summary.display_name,
        "name": summary.display_name or summary.title or summary.set_name,
        "item_count": summary.item_count,
        "is_enabled": summary.is_enabled,
        "sort_order": summary.sort_order,
        "last_sync_status": summary.last_sync_status,
        "last_synced_at": summary.last_synced_at,
        "cover_url": (
            media_url(user_id, summary.cover_item_id) if summary.cover_item_id is not None else None
        ),
    }


def _item_json(
    item: PackItemView, user_id: int, media_url: MediaUrlBuilder, include_disabled: bool
) -> dict[str, Any]:
    url = media_url(user_id, item.item_id) if item.has_file else None
    data: dict[str, Any] = {
        "id": item.item_id,
        "emoji": item.emoji,
        "position": item.position,
        "mime_type": item.mime_type,
        "width": item.width,
        "height": item.height,
        "is_animated": item.is_animated,
        "feishu_image_key": item.feishu_image_key,
        "url": url,
        # 暂未单独生成缩略图，与原图相同；字段保留以便后续扩展
        "thumbnail_url": url,
    }
    if include_disabled:
        data["is_disabled"] = item.is_disabled
    return data


def _pack_detail_json(
    detail: PackDetail, user_id: int, media_url: MediaUrlBuilder, include_disabled: bool
) -> dict[str, Any]:
    data = _pack_json(detail.summary, user_id, media_url)
    data["items"] = [
        _item_json(item, user_id, media_url, include_disabled) for item in detail.items
    ]
    return data


async def serve_web_app(app: FastAPI, host: str, port: int, forwarded_allow_ips: str) -> None:
    """在当前事件循环内运行 HTTP 服务（与 Telegram/飞书长连接同进程）。"""
    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host=host,
            port=port,
            proxy_headers=True,
            forwarded_allow_ips=forwarded_allow_ips,
            # 访问日志会记录带签名的素材 URL，关闭；应用日志沿用项目统一配置
            access_log=False,
            log_config=None,
            server_header=False,
        )
    )
    logger.info("Web 服务启动: host=%s port=%s", host, port)
    await server.serve()
