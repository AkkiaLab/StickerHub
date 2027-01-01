from urllib.parse import urlparse

from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from stickerhub.services.emoji_packs import DEFAULT_MARKET_REGISTRY_URL

DIAGNOSTICS_ADMIN_TOKEN_MIN_LENGTH = 32


class Settings(BaseSettings):
    telegram_bot_api_token: str = Field(
        default="",
        min_length=1,
        alias="TELEGRAM_BOT_API_TOKEN",
    )
    feishu_app_id: str = Field(
        default="",
        alias="FEISHU_APP_ID",
    )
    feishu_app_secret: str = Field(
        default="",
        alias="FEISHU_APP_SECRET",
    )
    binding_db_path: str = Field(
        default="data/stickerhub.db",
        validation_alias=AliasChoices("BINDING_DB_PATH", "BINDING_STORE_PATH"),
    )
    bind_magic_ttl_seconds: int = Field(default=600, alias="BIND_MAGIC_TTL_SECONDS")
    feishu_webhook_allowed_hosts: list[str] | None = Field(
        default=None,
        alias="FEISHU_WEBHOOK_ALLOWED_HOSTS",
        description=(
            "飞书 Webhook 域名白名单（JSON 格式，如 "
            '["open.feishu.cn","open.larksuite.com"]）。'
            "设为 null 或空列表 [] 禁用白名单校验。"
            "不设置时使用默认白名单。"
        ),
    )
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")
    pack_feishu_upload_enabled: bool = Field(
        default=False,
        alias="PACK_FEISHU_UPLOAD_ENABLED",
        description=(
            "整包登记时是否经飞书开放平台上传素材并缓存 image_key。默认关闭："
            "image_key 由 macOS 侧边栏发送时经飞书客户端上传生成并上报"
        ),
    )

    # ---- Web 控制台与飞书侧边栏同步 API（默认关闭，保持纯出站部署） ----
    web_enabled: bool = Field(default=False, alias="WEB_ENABLED")
    web_host: str = Field(default="127.0.0.1", alias="WEB_HOST")
    web_port: int = Field(default=8080, ge=1, le=65535, alias="WEB_PORT")
    web_base_url: str = Field(
        default="",
        alias="WEB_BASE_URL",
        description="对外访问的 Base URL（如 https://sticker.example.com），用于生成素材链接与来源校验",
    )
    web_registration_enabled: bool = Field(default=False, alias="WEB_REGISTRATION_ENABLED")
    web_admin_username: str = Field(default="", alias="WEB_ADMIN_USERNAME")
    web_admin_password: str = Field(default="", alias="WEB_ADMIN_PASSWORD")
    web_cors_allowed_origins: list[str] | None = Field(
        default=None,
        alias="WEB_CORS_ALLOWED_ORIGINS",
        description="允许跨域调用同步 API 的来源（JSON 数组），默认不允许任何跨域来源",
    )
    web_forwarded_allow_ips: str = Field(
        default="127.0.0.1",
        alias="WEB_FORWARDED_ALLOW_IPS",
        description="信任其 X-Forwarded-For 头的反向代理 IP（逗号分隔），用于限流识别真实客户端",
    )
    web_static_dir: str = Field(
        default="",
        alias="WEB_STATIC_DIR",
        description="Web 控制台前端构建产物目录；为空时不挂载静态资源",
    )
    web_diagnostics_admin_token: str = Field(
        default="",
        alias="WEB_DIAGNOSTICS_ADMIN_TOKEN",
        description=(
            "诊断管理接口（/api/admin/diagnostics）的管理令牌，至少 32 位；为空时管理接口关闭。"
            "与用户 Sync Token、会话 Cookie 互不通用"
        ),
    )
    emoji_market_registry_url: str = Field(
        default=DEFAULT_MARKET_REGISTRY_URL,
        alias="EMOJI_MARKET_REGISTRY_URL",
        description="飞书行内 Emoji 市场的 registry.json 地址（https）；包文件须与它同源",
    )
    emoji_market_auto_sync: bool = Field(
        default=True,
        alias="EMOJI_MARKET_AUTO_SYNC",
        description="启动时库里还没有任何 Emoji 包则在后台同步一次；之后由管理员在管理接口触发",
    )
    web_lark_sidebar_dir: str = Field(
        default="",
        alias="WEB_LARK_SIDEBAR_DIR",
        description="飞书 macOS 侧边栏补丁包目录（build_bundle.py 产物）；为空时不提供下载",
    )

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        # 空值（如 .env.example 中的 `KEY=`）按未设置处理，使用默认值
        env_ignore_empty=True,
        extra="ignore",
    )

    @field_validator("emoji_market_registry_url")
    @classmethod
    def _validate_emoji_registry(cls, value: str) -> str:
        parsed = urlparse(value)
        if parsed.scheme != "https" or not parsed.netloc:
            raise ValueError("EMOJI_MARKET_REGISTRY_URL 必须是 https 地址")
        return value

    @field_validator("web_base_url")
    @classmethod
    def _validate_base_url(cls, value: str) -> str:
        normalized = value.strip().rstrip("/")
        if not normalized:
            return ""
        parsed = urlparse(normalized)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("WEB_BASE_URL 必须是 http(s)://host[:port] 形式")
        if parsed.path or parsed.query or parsed.fragment:
            raise ValueError("WEB_BASE_URL 只能包含协议、主机与端口，不能带路径")
        return normalized

    @field_validator("web_diagnostics_admin_token")
    @classmethod
    def _validate_admin_token(cls, value: str) -> str:
        normalized = value.strip()
        if normalized and len(normalized) < DIAGNOSTICS_ADMIN_TOKEN_MIN_LENGTH:
            raise ValueError(
                f"WEB_DIAGNOSTICS_ADMIN_TOKEN 至少 {DIAGNOSTICS_ADMIN_TOKEN_MIN_LENGTH} 位"
            )
        return normalized

    @field_validator("web_cors_allowed_origins")
    @classmethod
    def _validate_cors_origins(cls, value: list[str] | None) -> list[str]:
        origins = [origin.strip().rstrip("/") for origin in value or [] if origin.strip()]
        if "*" in origins:
            raise ValueError("WEB_CORS_ALLOWED_ORIGINS 不允许使用通配符 *，请逐个列出来源")
        return origins

    def get_webhook_allowed_hosts(self) -> list[str] | None:
        """
        获取 webhook 域名白名单。
        - None: 使用默认白名单 ["open.feishu.cn", "open.larksuite.com"]
        - []: 禁用白名单校验
        - [...]: 使用自定义白名单
        """
        if self.feishu_webhook_allowed_hosts is None:
            return ["open.feishu.cn", "open.larksuite.com"]
        return self.feishu_webhook_allowed_hosts
