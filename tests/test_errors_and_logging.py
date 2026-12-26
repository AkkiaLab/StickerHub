import json
import logging
import sys

from stickerhub.adapters.feishu_sender import FeishuAPIError
from stickerhub.core.errors import GENERIC_USER_ERROR_HINT, UserFacingError, format_user_error
from stickerhub.utils.logging import TELEGRAM_BOT_TOKEN_MASK, RedactingFormatter, setup_logging

# 运行时拼接的虚构 token，避免出现凭据形字面量
FAKE_BOT_TOKEN = "123456789" + ":" + "FAKE" * 9


def test_format_user_error_hides_internal_exception() -> None:
    decode_error = json.JSONDecodeError("Expecting value", "", 0)
    text = format_user_error("处理失败", decode_error)
    assert text == f"处理失败: {GENERIC_USER_ERROR_HINT}"
    assert "Expecting value" not in text


def test_format_user_error_hides_feishu_api_error_detail() -> None:
    exc = FeishuAPIError("获取飞书 tenant_access_token", 403, "body=<empty>")
    text = format_user_error("处理失败", exc)
    assert "status=403" not in text
    assert GENERIC_USER_ERROR_HINT in text


def test_format_user_error_keeps_user_facing_message() -> None:
    exc = UserFacingError("当前 Telegram 账号未绑定飞书")
    assert format_user_error("发送失败", exc) == "发送失败: 当前 Telegram 账号未绑定飞书"


def test_redacting_formatter_masks_telegram_bot_token() -> None:
    formatter = RedactingFormatter("%(message)s")
    record = logging.LogRecord(
        name="httpx",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg='HTTP Request: POST %s "HTTP/1.1 200 OK"',
        args=(f"https://api.telegram.org/bot{FAKE_BOT_TOKEN}/getUpdates",),
        exc_info=None,
    )
    output = formatter.format(record)
    assert FAKE_BOT_TOKEN not in output
    assert f"/bot{TELEGRAM_BOT_TOKEN_MASK}/getUpdates" in output


def _record_with_traceback(message: str) -> logging.LogRecord:
    try:
        raise RuntimeError(message)
    except RuntimeError:
        return logging.LogRecord(
            name="x",
            level=logging.ERROR,
            pathname=__file__,
            lineno=1,
            msg="boom",
            args=(),
            exc_info=sys.exc_info(),
        )


def test_redacting_formatter_masks_token_in_traceback() -> None:
    formatter = RedactingFormatter("%(message)s")
    record = _record_with_traceback(f"request failed: /bot{FAKE_BOT_TOKEN}/sendMessage")
    output = formatter.format(record)
    assert "request failed" in output
    assert FAKE_BOT_TOKEN not in output


def test_setup_logging_raises_httpx_level_to_warning(monkeypatch) -> None:
    root = logging.getLogger()
    handler = logging.StreamHandler()
    monkeypatch.setattr(root, "handlers", [handler])
    monkeypatch.setattr(root, "level", root.level)
    for name in ("httpx", "httpcore", "telegram.ext.Application"):
        logger = logging.getLogger(name)
        monkeypatch.setattr(logger, "level", logger.level)
        monkeypatch.setattr(logger, "disabled", logger.disabled)

    setup_logging("DEBUG")

    assert logging.getLogger("httpx").getEffectiveLevel() == logging.WARNING
    assert logging.getLogger("httpcore").getEffectiveLevel() == logging.WARNING
    assert isinstance(handler.formatter, RedactingFormatter)
