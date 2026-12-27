"""进程内滑动窗口限流（单实例部署足够；多实例需换成共享存储）。"""

import time
from collections import deque
from collections.abc import Callable


class SlidingWindowRateLimiter:
    def __init__(
        self,
        limit: int,
        window_seconds: float,
        clock: Callable[[], float] = time.monotonic,
        max_keys: int = 10000,
    ) -> None:
        self._limit = limit
        self._window = window_seconds
        self._clock = clock
        self._max_keys = max_keys
        self._hits: dict[str, deque[float]] = {}

    def hit(self, key: str) -> float | None:
        """记录一次请求；未超限返回 None，超限返回建议的重试等待秒数（不计入本次）。"""
        now = self._clock()
        bucket = self._hits.get(key)
        if bucket is None:
            if len(self._hits) >= self._max_keys:
                self._prune(now)
            bucket = self._hits.setdefault(key, deque())
        while bucket and bucket[0] <= now - self._window:
            bucket.popleft()
        if len(bucket) >= self._limit:
            return max(bucket[0] + self._window - now, 1.0)
        bucket.append(now)
        return None

    def _prune(self, now: float) -> None:
        expired = [k for k, b in self._hits.items() if not b or b[-1] <= now - self._window]
        for key in expired:
            del self._hits[key]
        if len(self._hits) >= self._max_keys:
            # 仍然过多时丢弃最早的一半，避免被大量伪造键撑爆内存
            for key in list(self._hits)[: len(self._hits) // 2]:
                del self._hits[key]
