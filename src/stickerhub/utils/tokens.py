"""随机令牌生成与哈希（数据库只存哈希，不存明文）。"""

import hashlib
import secrets

# 去掉易混淆字符（0/O、1/I/L）的大写字母数字表，便于手工输入
_HUMAN_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"


def hash_token(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def new_url_token(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


def new_human_code(length: int) -> str:
    return "".join(secrets.choice(_HUMAN_ALPHABET) for _ in range(length))
