import logging
import re

LOG_FORMAT = "%(asctime)s | %(levelname)s | %(name)s | %(message)s"

# Telegram Bot API 请求 URL 形如 https://api.telegram.org/bot<id>:<secret>/<method>
_TELEGRAM_BOT_TOKEN_PATTERN = re.compile(r"\d{5,}:[A-Za-z0-9_-]{30,}")
TELEGRAM_BOT_TOKEN_MASK = "<telegram_bot_token>"

# 这些库在 INFO 级别会逐条输出完整请求 URL（含 Telegram Bot token）
_NOISY_HTTP_LOGGERS = ("httpx", "httpcore")


def redact_secrets(text: str) -> str:
    """脱敏日志文本中的 Telegram Bot token。"""
    return _TELEGRAM_BOT_TOKEN_PATTERN.sub(TELEGRAM_BOT_TOKEN_MASK, text)


class RedactingFormatter(logging.Formatter):
    """在最终输出（含异常栈）上统一做凭据脱敏。"""

    def format(self, record: logging.LogRecord) -> str:
        return redact_secrets(super().format(record))


def setup_logging(level: str) -> None:
    logging.basicConfig(level=level.upper(), format=LOG_FORMAT)
    formatter = RedactingFormatter(LOG_FORMAT)
    for handler in logging.getLogger().handlers:
        handler.setFormatter(formatter)

    # httpx 的 INFO 请求日志包含 Telegram Bot token URL，固定提升到 WARNING
    for name in _NOISY_HTTP_LOGGERS:
        logging.getLogger(name).setLevel(logging.WARNING)

    # 避免 Ctrl+C 退出时 python-telegram-bot 输出 CancelledError 栈噪音
    logging.getLogger("telegram.ext.Application").disabled = True
