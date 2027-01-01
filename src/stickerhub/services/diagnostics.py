"""飞书侧边栏一键上传的脱敏诊断：保存、按账号读取/删除、管理端读取与清理、过期自动清理。

- 上传只凭 Sync Token（调用方已鉴权），按账号隔离；用户侧只能列出与删除自己的诊断，看不到内容以外的他人数据。
- 管理端（独立管理令牌，见 web_app）可跨账号列表、按编号读取、删除与按时间批量清理。
- 只保留允许上传的结构化诊断：``diagnostics`` 只留白名单中的分区（与侧边栏 collectDiagnostics 一致），
  调试控制台只接受行数与各级别计数的摘要（调用方按模型校验），任何代码、输出、命令或返回值文本都不入库。
- 侧边栏已在本机去掉登录凭据；服务端入库前再兜底去掉一次（Sync Token、Bearer 凭据与 Cookie），
  图片地址等排查信息原样保留（诊断只由维护者经管理接口读取）；过长的字符串截断，并限制单条大小与每账号条数。日志只记录编号、账号 ID 与大小，不记录内容。
"""

import asyncio
import json
import logging
import re
import sqlite3
import time
from pathlib import Path
from typing import Any

from stickerhub.core.errors import DiagnosticsQuotaError, DiagnosticsTooLargeError
from stickerhub.core.models import DiagnosticReport, DiagnosticSummary
from stickerhub.services.database import connect, initialize_database
from stickerhub.utils.tokens import HUMAN_ALPHABET, new_human_code

logger = logging.getLogger(__name__)

# 单条诊断（入库后的 JSON 文本）的字节上限；调试控制台输出单独限长
MAX_DIAGNOSTIC_BYTES = 256 * 1024
# 允许上传的诊断分区（侧边栏 collectDiagnostics 的顶层键 + hotUpdate / nativeCapabilities / stickerPanel），
# 其余一律丢弃
ALLOWED_DIAGNOSTIC_SECTIONS = frozenset(
    {
        "version",
        "viewport",
        "editors",
        "nativePanel",
        "toolbarScope",
        "toolbarButtons",
        "themeVars",
        "emojiPanel",
        "emojiButton",
        "nativeStickerProbe",
        "runtimeProbe",
        "hotUpdate",
        "nativeCapabilities",
        "stickerPanel",
    }
)
# 诊断中最长的合法字符串是 CSP <meta> 原文（侧边栏截断到 2000）
MAX_DIAGNOSTIC_STRING = 2000
# 原样保留字符串的分区：stickerPanel 里是排查用的完整图片地址与原生数据字段（总量仍受单条上限约束）
UNTRUNCATED_DIAGNOSTIC_SECTIONS = frozenset({"stickerPanel"})
MAX_DIAGNOSTICS_PER_USER = 20
DIAGNOSTIC_RETENTION_SECONDS = 7 * 24 * 3600
DIAGNOSTIC_CODE_LENGTH = 8
SIDEBAR_VERSION_RE = re.compile(r"^\d{1,4}\.\d{1,4}\.\d{1,4}$")

REDACTED = "[REDACTED]"
# 兜底脱敏规则：按顺序替换，替换结果不含引号与反斜杠，不会破坏 JSON 字符串
_REDACTIONS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"shst_[A-Za-z0-9_-]+"), f"shst_{REDACTED}"),
    (re.compile(r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}"), rf"\1 {REDACTED}"),
    (re.compile(r"(?i)\b(set-cookie|cookie)(\s*[:=]\s*)[^\r\n\"\\]*"), rf"\1\2{REDACTED}"),
)


def redact_text(text: str, secrets: list[str] | None = None) -> str:
    """去掉文本中的凭据形内容；secrets 为额外需要按原文抹去的值（如上传者自己的令牌）。"""
    out = text
    # 先按规则去掉链接参数与凭据，再按原文抹去额外的秘密值
    for pattern, repl in _REDACTIONS:
        out = pattern.sub(repl, out)
    for secret in secrets or []:
        if secret and len(secret) >= 8:
            out = out.replace(secret, REDACTED)
    return out


def redact_value(
    value: Any, secrets: list[str] | None = None, max_string: int | None = MAX_DIAGNOSTIC_STRING
) -> Any:
    """递归脱敏 JSON 值中的字符串（键名与取值都处理）；max_string 为 None 时不截断字符串。"""
    if isinstance(value, str):
        return redact_text(value if max_string is None else value[:max_string], secrets)
    if isinstance(value, list):
        return [redact_value(v, secrets, max_string) for v in value]
    if isinstance(value, dict):
        return {
            redact_text(str(k), secrets): redact_value(v, secrets, max_string)
            for k, v in value.items()
        }
    return value


def redact_diagnostics(diagnostics: dict[str, Any], secrets: list[str] | None = None) -> dict:
    """按分区脱敏：stickerPanel 原样保留完整字符串，其余分区照常截断超长字符串。"""
    return {
        redact_text(str(k), secrets): redact_value(
            v, secrets, None if k in UNTRUNCATED_DIAGNOSTIC_SECTIONS else MAX_DIAGNOSTIC_STRING
        )
        for k, v in diagnostics.items()
    }


def filter_diagnostics(diagnostics: dict[str, Any]) -> dict[str, Any]:
    """只保留白名单分区。"""
    return {k: v for k, v in diagnostics.items() if k in ALLOWED_DIAGNOSTIC_SECTIONS}


def normalize_diagnostic_code(code: str) -> str | None:
    """编号忽略大小写、空白与连字符；格式不符时返回 None。"""
    normalized = re.sub(r"[\s-]", "", code or "").upper()
    if len(normalized) != DIAGNOSTIC_CODE_LENGTH or any(
        ch not in HUMAN_ALPHABET for ch in normalized
    ):
        return None
    return normalized


def format_diagnostic_code(code: str) -> str:
    half = len(code) // 2
    return f"{code[:half]}-{code[half:]}"


class DiagnosticsService:
    def __init__(
        self,
        db_path: str,
        max_bytes: int = MAX_DIAGNOSTIC_BYTES,
        max_per_user: int = MAX_DIAGNOSTICS_PER_USER,
        retention_seconds: int = DIAGNOSTIC_RETENTION_SECONDS,
    ) -> None:
        self._db_path = Path(db_path)
        self._lock = asyncio.Lock()
        self._max_bytes = max_bytes
        self._max_per_user = max_per_user
        self._retention_seconds = retention_seconds

    @property
    def max_bytes(self) -> int:
        return self._max_bytes

    @property
    def max_per_user(self) -> int:
        return self._max_per_user

    @property
    def retention_seconds(self) -> int:
        return self._retention_seconds

    async def initialize(self) -> None:
        async with self._lock:
            initialize_database(self._db_path)

    # ---- 用户侧（调用方已用 Sync Token 鉴权） ----

    async def upload(
        self,
        user_id: int,
        diagnostics: dict[str, Any],
        console: dict[str, int | bool] | None = None,
        sidebar_version: str = "",
        token_id: int | None = None,
        device_label: str = "",
        secrets: list[str] | None = None,
        now: int | None = None,
    ) -> DiagnosticSummary:
        ts = int(time.time()) if now is None else now
        content = json.dumps(
            {
                "diagnostics": redact_diagnostics(filter_diagnostics(diagnostics), secrets),
                # 只有计数与布尔值（调用方已按模型校验），不含任何文本
                "console": dict(console) if console else None,
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )
        size = len(content.encode("utf-8"))
        if size > self._max_bytes:
            raise DiagnosticsTooLargeError(
                f"诊断内容过大（{size} 字节，上限 {self._max_bytes} 字节）"
            )
        version = sidebar_version if SIDEBAR_VERSION_RE.fullmatch(sidebar_version or "") else ""
        async with self._lock:
            with self._connect() as conn:
                self._purge_expired(conn, ts)
                count = conn.execute(
                    "SELECT COUNT(*) FROM diagnostic_reports WHERE user_id = ?", (user_id,)
                ).fetchone()[0]
                if int(count) >= self._max_per_user:
                    raise DiagnosticsQuotaError(
                        f"已保存 {count} 条诊断，达到上限 {self._max_per_user} 条；"
                        "请先删除旧诊断，或等待超过保留期的诊断自动清理"
                    )
                code = self._insert(
                    conn, user_id, token_id, device_label, version, size, content, ts
                )
                conn.commit()
        logger.info("已保存飞书侧边栏诊断: user_id=%s code=%s size=%s", user_id, code, size)
        return DiagnosticSummary(code, user_id, "", device_label, version, size, ts)

    async def list_for_user(self, user_id: int) -> list[DiagnosticSummary]:
        return await self._list("WHERE d.user_id = ?", (user_id,))

    async def delete_for_user(self, user_id: int, code: str) -> bool:
        normalized = normalize_diagnostic_code(code)
        if normalized is None:
            return False
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    "DELETE FROM diagnostic_reports WHERE code = ? AND user_id = ?",
                    (normalized, user_id),
                )
                conn.commit()
        return cursor.rowcount > 0

    # ---- 管理端（调用方已用管理令牌鉴权） ----

    async def list_all(self) -> list[DiagnosticSummary]:
        return await self._list("", ())

    async def get(self, code: str) -> DiagnosticReport | None:
        normalized = normalize_diagnostic_code(code)
        if normalized is None:
            return None
        async with self._lock:
            with self._connect() as conn:
                self._purge_expired(conn, int(time.time()))
                conn.commit()
                row = conn.execute(
                    f"{_SELECT_SUMMARY}, d.content AS content {_FROM} WHERE d.code = ?",
                    (normalized,),
                ).fetchone()
        if row is None:
            return None
        return DiagnosticReport(_row_to_summary(row), str(row["content"]))

    async def delete(self, code: str) -> bool:
        normalized = normalize_diagnostic_code(code)
        if normalized is None:
            return False
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    "DELETE FROM diagnostic_reports WHERE code = ?", (normalized,)
                )
                conn.commit()
        return cursor.rowcount > 0

    async def purge_before(self, before: int) -> int:
        """删除 created_at 早于 before（Unix 秒）的全部诊断，返回删除条数。"""
        async with self._lock:
            with self._connect() as conn:
                cursor = conn.execute(
                    "DELETE FROM diagnostic_reports WHERE created_at < ?", (before,)
                )
                conn.commit()
        logger.info("已按时间清理飞书侧边栏诊断: before=%s deleted=%s", before, cursor.rowcount)
        return int(cursor.rowcount)

    async def purge_expired(self, now: int | None = None) -> int:
        """删除超过保留期的诊断（服务端定期调用）。"""
        ts = int(time.time()) if now is None else now
        async with self._lock:
            with self._connect() as conn:
                deleted = self._purge_expired(conn, ts)
                conn.commit()
        if deleted:
            logger.info("已清理过期飞书侧边栏诊断: deleted=%s", deleted)
        return deleted

    # ---- 内部 ----

    async def _list(self, where: str, params: tuple[Any, ...]) -> list[DiagnosticSummary]:
        async with self._lock:
            with self._connect() as conn:
                self._purge_expired(conn, int(time.time()))
                conn.commit()
                rows = conn.execute(
                    f"{_SELECT_SUMMARY} {_FROM} {where} ORDER BY d.created_at DESC, d.id DESC",
                    params,
                ).fetchall()
        return [_row_to_summary(row) for row in rows]

    def _purge_expired(self, conn: sqlite3.Connection, now: int) -> int:
        cursor = conn.execute(
            "DELETE FROM diagnostic_reports WHERE created_at < ?",
            (now - self._retention_seconds,),
        )
        return int(cursor.rowcount)

    @staticmethod
    def _insert(
        conn: sqlite3.Connection,
        user_id: int,
        token_id: int | None,
        device_label: str,
        version: str,
        size: int,
        content: str,
        now: int,
    ) -> str:
        for _ in range(5):
            code = new_human_code(DIAGNOSTIC_CODE_LENGTH)
            try:
                conn.execute(
                    """
                    INSERT INTO diagnostic_reports (
                        code, user_id, token_id, device_label, sidebar_version, size, content,
                        created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (code, user_id, token_id, device_label, version, size, content, now),
                )
                return code
            except sqlite3.IntegrityError:
                continue
        raise RuntimeError("生成诊断编号失败")

    def _connect(self) -> sqlite3.Connection:
        return connect(self._db_path)


_SELECT_SUMMARY = (
    "SELECT d.code AS code, d.user_id AS user_id, COALESCE(u.username, '') AS username, "
    "d.device_label AS device_label, d.sidebar_version AS sidebar_version, d.size AS size, "
    "d.created_at AS created_at"
)
_FROM = "FROM diagnostic_reports AS d LEFT JOIN users AS u ON u.id = d.user_id"


def _row_to_summary(row: sqlite3.Row) -> DiagnosticSummary:
    return DiagnosticSummary(
        code=str(row["code"]),
        user_id=int(row["user_id"]),
        username=str(row["username"]),
        device_label=str(row["device_label"]),
        sidebar_version=str(row["sidebar_version"]),
        size=int(row["size"]),
        created_at=int(row["created_at"]),
    )
