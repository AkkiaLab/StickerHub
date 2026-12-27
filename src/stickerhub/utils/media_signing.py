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
