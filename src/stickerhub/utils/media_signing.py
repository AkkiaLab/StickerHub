"""素材访问签名：侧边栏 <img> 无法携带 Authorization 头，改用短期 HMAC 签名 URL。"""

import hashlib
import hmac


def sign_media(key: bytes, user_id: int, item_id: int, expires_at: int) -> str:
    message = f"media:{user_id}:{item_id}:{expires_at}".encode()
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def verify_media_signature(
    key: bytes, user_id: int, item_id: int, expires_at: int, signature: str, now: int
) -> bool:
    if expires_at < now:
        return False
    expected = sign_media(key, user_id, item_id, expires_at)
    return hmac.compare_digest(expected, signature)


def media_expiry(now: int, ttl_seconds: int) -> int:
    """过期时间按 TTL 对齐取整，同一时段内 URL 保持不变，便于客户端缓存。"""
    return (now // ttl_seconds + 2) * ttl_seconds


def sign_emoji_media(key: bytes, user_id: int, expires_at: int) -> str:
    """Emoji 图片签名：Emoji 包全站共用，签名只绑定账号与过期时间，同一时段内该账号的全部 Emoji 共用一个签名。

    消息前缀与贴纸素材（``media:``）不同，两类签名不能互相冒用。
    """
    message = f"emoji:{user_id}:{expires_at}".encode()
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def verify_emoji_media_signature(
    key: bytes, user_id: int, expires_at: int, signature: str, now: int
) -> bool:
    if expires_at < now:
        return False
    return hmac.compare_digest(sign_emoji_media(key, user_id, expires_at), signature)
