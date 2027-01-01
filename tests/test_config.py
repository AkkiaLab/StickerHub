import pytest
from pydantic import ValidationError

from stickerhub.config import Settings

# 以下域名与令牌均为虚构测试数据


def _settings(monkeypatch: pytest.MonkeyPatch, **env: str) -> Settings:
    monkeypatch.setenv("TELEGRAM_BOT_API_TOKEN", "fake-token")
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    return Settings(_env_file=None)  # type: ignore[call-arg]


def test_web_defaults_keep_headless_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _settings(monkeypatch)
    assert settings.web_enabled is False
    assert settings.web_host == "127.0.0.1" and settings.web_port == 8080
    assert settings.web_registration_enabled is False
    assert settings.web_cors_allowed_origins == []
    assert settings.web_lark_sidebar_dir == ""


def test_empty_values_fall_back_to_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _settings(
        monkeypatch,
        WEB_ENABLED="",
        WEB_CORS_ALLOWED_ORIGINS="",
        FEISHU_WEBHOOK_ALLOWED_HOSTS="",
    )
    assert settings.web_enabled is False
    assert settings.web_cors_allowed_origins == []
    assert settings.get_webhook_allowed_hosts() == ["open.feishu.cn", "open.larksuite.com"]


def test_web_settings_parsed(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _settings(
        monkeypatch,
        WEB_ENABLED="true",
        WEB_HOST="0.0.0.0",
        WEB_PORT="9000",
        WEB_BASE_URL="https://sticker.example.test/",
        WEB_CORS_ALLOWED_ORIGINS='["https://sidebar.example.test/"]',
        WEB_LARK_SIDEBAR_DIR="/opt/lark-sidebar",
    )
    assert settings.web_enabled is True and settings.web_port == 9000
    assert settings.web_lark_sidebar_dir == "/opt/lark-sidebar"
    assert settings.web_base_url == "https://sticker.example.test"
    assert settings.web_cors_allowed_origins == ["https://sidebar.example.test"]


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("WEB_BASE_URL", "sticker.example.test"),
        ("WEB_BASE_URL", "https://sticker.example.test/console"),
        ("WEB_CORS_ALLOWED_ORIGINS", '["*"]'),
        ("WEB_PORT", "70000"),
        ("WEB_DIAGNOSTICS_ADMIN_TOKEN", "too-short-fake-token"),
    ],
)
def test_invalid_web_settings_rejected(
    monkeypatch: pytest.MonkeyPatch, key: str, value: str
) -> None:
    with pytest.raises(ValidationError):
        _settings(monkeypatch, **{key: value})


def test_pack_feishu_upload_disabled_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _settings(monkeypatch).pack_feishu_upload_enabled is False
    enabled = _settings(monkeypatch, PACK_FEISHU_UPLOAD_ENABLED="true")
    assert enabled.pack_feishu_upload_enabled is True


def test_diagnostics_admin_token(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _settings(monkeypatch).web_diagnostics_admin_token == ""
    fake = "fake-admin-token-" + "x" * 32  # 虚构测试值
    settings = _settings(monkeypatch, WEB_DIAGNOSTICS_ADMIN_TOKEN=f"  {fake}  ")
    assert settings.web_diagnostics_admin_token == fake
