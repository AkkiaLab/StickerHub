"""SQLite 连接与 schema 版本迁移。

schema 版本记录在 ``PRAGMA user_version``：

- 版本 0：仅有绑定相关表（``platform_bindings`` / ``magic_codes`` / ``feishu_webhook_bindings``）。
- 版本 1：新增多账号 ``users`` 表、``platform_bindings.user_id`` 关联列，
  以及贴纸包 ``packs`` 与贴纸条目 ``pack_items`` 表。
- 版本 2：新增 Web 会话 ``web_sessions``、个人同步令牌 ``sync_tokens``、
  Web 账号绑定 Telegram 的一次性绑定码 ``web_bind_codes`` 与服务端密钥 ``app_secrets``。
- 版本 3：``sync_tokens`` 改为每台设备一条（独立主键 ``id``、设备名 ``label``、来源 ``source``），
  同一账号可同时持有多个 Sync Token 并按条吊销；新增浏览器一键登录（Device Flow）的
  授权请求表 ``device_auth_requests``（只存设备码与确认码的哈希，不存任何令牌明文）。
- 版本 4：新增飞书侧边栏「最近使用」按账号同步表 ``recent_stickers``：每个账号每条记录一行，
  分别记录最近一次使用与最近一次移除的时间（毫秒），两者取较新者决定记录是否可见（移除即墓碑）。
- 版本 5：新增飞书侧边栏一键上传的脱敏诊断 ``diagnostic_reports``（按账号隔离，短编号唯一，
  服务端定期清理超过保留期的记录）。
- 版本 6：新增全站共用的飞书行内 Emoji 包 ``emoji_packs`` 与条目 ``emoji_items``（由后端从 Emoji 市场同步，
  管理员可增删包），以及飞书侧边栏 Emoji「最近使用」按账号同步表 ``recent_emojis``（与贴纸最近使用分开存储，
  合并规则相同）。

迁移只增不删：旧表与旧列保持原样，已有绑定数据在迁移中补齐 ``user_id``。唯一例外是 v3 的
``sync_tokens``：SQLite 不能修改主键，只能在同一事务内重建该表并原样搬迁已有令牌（哈希、脱敏提示、
签发与最近使用时间不变，已连接的侧边栏无需重新登录）。从已有数据的旧版本迁移前会先在库文件旁做一份备份。
"""

import logging
import sqlite3
import time
import uuid
from pathlib import Path

logger = logging.getLogger(__name__)

SCHEMA_VERSION = 6

_BASE_SCHEMA = """
CREATE TABLE IF NOT EXISTS platform_bindings (
    platform TEXT NOT NULL,
    platform_user_id TEXT NOT NULL,
    hub_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (platform, platform_user_id)
);

CREATE INDEX IF NOT EXISTS idx_platform_bindings_hub
ON platform_bindings (platform, hub_id);

CREATE TABLE IF NOT EXISTS magic_codes (
    code TEXT PRIMARY KEY,
    hub_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    used_at INTEGER
);

CREATE TABLE IF NOT EXISTS feishu_webhook_bindings (
    hub_id TEXT PRIMARY KEY,
    webhook_url TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
"""

_V1_TABLES = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hub_id TEXT NOT NULL UNIQUE,
    username TEXT UNIQUE,
    password_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user',
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS packs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tg_set_name TEXT NOT NULL,
    tg_title TEXT NOT NULL DEFAULT '',
    display_name TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_enabled INTEGER NOT NULL DEFAULT 1,
    last_sync_status TEXT,
    last_synced_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (user_id, tg_set_name)
);

CREATE INDEX IF NOT EXISTS idx_packs_user_sort ON packs (user_id, sort_order);

CREATE TABLE IF NOT EXISTS pack_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pack_id INTEGER NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
    tg_file_unique_id TEXT NOT NULL,
    tg_file_id TEXT NOT NULL DEFAULT '',
    emoji TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    file_path TEXT,
    mime_type TEXT,
    file_size INTEGER,
    width INTEGER,
    height INTEGER,
    is_animated INTEGER NOT NULL DEFAULT 0,
    feishu_image_key TEXT,
    is_disabled INTEGER NOT NULL DEFAULT 0,
    is_removed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (pack_id, tg_file_unique_id)
);

CREATE INDEX IF NOT EXISTS idx_pack_items_pack_position ON pack_items (pack_id, position);
"""

_V2_TABLES = """
CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions (user_id);

CREATE TABLE IF NOT EXISTS sync_tokens (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    token_hint TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS web_bind_codes (
    code_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_secrets (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
"""

# v3 的 sync_tokens：每台设备一条，source 为 manual（Web 控制台手动签发）或 device（浏览器一键登录）
_V3_SYNC_TOKENS = """
CREATE TABLE sync_tokens_v3 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    token_hint TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'manual',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
)
"""

# 状态：pending → approved → consumed（侧边栏轮询拿到令牌）或 pending → denied；过期行在后续请求中清理
_V3_DEVICE_AUTH = """
CREATE TABLE IF NOT EXISTS device_auth_requests (
    device_code_hash TEXT PRIMARY KEY,
    user_code_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    client_label TEXT NOT NULL DEFAULT '',
    expires_at INTEGER NOT NULL,
    last_polled_at INTEGER,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
)
"""

# v4：entry_key 为 'packId:itemId'（StickerHub 贴纸）或 'native:<key>'（飞书原生贴纸）；
# used_at / removed_at 为客户端上报的毫秒时间戳（不晚于服务端当前时间），
# used_at > removed_at（或未移除）时记录可见，否则为墓碑，用于阻止其他设备的旧缓存把已移除的条目加回来
# used_seen / removed_seen：最近处理过的客户端原始时间戳（JSON 数组），同一操作重试时据此去重，
# 保证重试沿用首次生效时间，不会因为截断到更晚的接收时刻而盖过其他设备之后的操作
_V4_RECENT_STICKERS = """
CREATE TABLE IF NOT EXISTS recent_stickers (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entry_key TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    preview TEXT NOT NULL DEFAULT '',
    used_at INTEGER NOT NULL DEFAULT 0,
    removed_at INTEGER NOT NULL DEFAULT 0,
    used_seen TEXT NOT NULL DEFAULT '[]',
    removed_seen TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, entry_key)
);

CREATE INDEX IF NOT EXISTS idx_recent_stickers_user_used
ON recent_stickers (user_id, used_at);
"""


# 诊断内容是侧边栏上传的脱敏 JSON 文本；code 为展示给用户的短编号（唯一），token_id 不设外键：
# 设备令牌吊销后诊断仍按账号保留到过期清理
_V5_DIAGNOSTICS = """
CREATE TABLE IF NOT EXISTS diagnostic_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_id INTEGER,
    device_label TEXT NOT NULL DEFAULT '',
    sidebar_version TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_diagnostic_reports_user ON diagnostic_reports (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_diagnostic_reports_created ON diagnostic_reports (created_at);
"""


# v6：Emoji 包全站共用（不按账号）。id 为来源里的包标识；is_deleted 为管理员删除的墓碑，同步时跳过，
# 只有显式指定该包重新同步才恢复。条目按 (pack_id, emoji_key) 唯一；图片以内容哈希命名存放在库文件旁的
# emoji/ 目录，下载失败时 file_path 为空（不下发，下次同步重试）；来源里已不存在的条目标记 is_removed。
_V6_EMOJI = """
CREATE TABLE IF NOT EXISTS emoji_packs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL DEFAULT 'public',
    source_version TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_enabled INTEGER NOT NULL DEFAULT 1,
    is_deleted INTEGER NOT NULL DEFAULT 0,
    last_sync_status TEXT NOT NULL DEFAULT '',
    synced_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS emoji_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pack_id TEXT NOT NULL REFERENCES emoji_packs(id) ON DELETE CASCADE,
    emoji_key TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    group_id TEXT NOT NULL DEFAULT '',
    group_name TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    image_key TEXT NOT NULL,
    file_path TEXT,
    mime_type TEXT,
    file_size INTEGER,
    is_removed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (pack_id, emoji_key)
);

CREATE INDEX IF NOT EXISTS idx_emoji_items_pack_position ON emoji_items (pack_id, position);

CREATE TABLE IF NOT EXISTS recent_emojis (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entry_key TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    preview TEXT NOT NULL DEFAULT '',
    used_at INTEGER NOT NULL DEFAULT 0,
    removed_at INTEGER NOT NULL DEFAULT 0,
    used_seen TEXT NOT NULL DEFAULT '[]',
    removed_seen TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, entry_key)
);

CREATE INDEX IF NOT EXISTS idx_recent_emojis_user_used ON recent_emojis (user_id, used_at);
"""


def connect(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def get_schema_version(conn: sqlite3.Connection) -> int:
    return int(conn.execute("PRAGMA user_version").fetchone()[0])


def initialize_database(db_path: Path) -> None:
    """创建或升级数据库到最新 schema 版本（幂等）。"""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with connect(db_path) as conn:
        version = get_schema_version(conn)
        if version > SCHEMA_VERSION:
            raise RuntimeError(
                f"数据库 schema 版本 {version} 高于当前程序支持的 {SCHEMA_VERSION}，请升级程序"
            )
        if version < SCHEMA_VERSION and _needs_backup(conn, version):
            _backup_before_migration(conn, db_path, version)

        conn.executescript(_BASE_SCHEMA)
        if version < 1:
            _migrate_to_v1(conn)
        if version < 2:
            _migrate_to_v2(conn)
        if version < 3:
            _migrate_to_v3(conn)
        if version < 4:
            _migrate_to_v4(conn)
        if version < 5:
            _migrate_to_v5(conn)
        if version < 6:
            _migrate_to_v6(conn)
        conn.commit()


def ensure_user_for_hub(conn: sqlite3.Connection, hub_id: str, now: int | None = None) -> int:
    """返回 hub_id 对应的 users.id，不存在时创建（调用方负责提交事务）。"""
    ts = int(time.time()) if now is None else now
    conn.execute(
        """
        INSERT INTO users (hub_id, created_at, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(hub_id) DO NOTHING
        """,
        (hub_id, ts, ts),
    )
    row = conn.execute("SELECT id FROM users WHERE hub_id = ?", (hub_id,)).fetchone()
    return int(row["id"])


def new_hub_id() -> str:
    return uuid.uuid4().hex


def _needs_backup(conn: sqlite3.Connection, version: int) -> bool:
    """v0 只在已有绑定数据时备份；v1 及以上的库一律视为有数据（含账号、贴纸包与签名密钥）。"""
    return version >= 1 or _has_legacy_data(conn)


def _has_legacy_data(conn: sqlite3.Connection) -> bool:
    row = conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'platform_bindings'"
    ).fetchone()
    if not row:
        return False
    return conn.execute("SELECT 1 FROM platform_bindings LIMIT 1").fetchone() is not None


def _backup_before_migration(conn: sqlite3.Connection, db_path: Path, version: int) -> None:
    backup_path = db_path.with_name(f"{db_path.name}.bak-v{version}-{int(time.time())}")
    with sqlite3.connect(backup_path) as backup_conn:
        conn.backup(backup_conn)
    logger.info("迁移前已备份数据库: version=%s backup=%s", version, backup_path)


def _column_exists(conn: sqlite3.Connection, table: str, column: str) -> bool:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return any(str(row["name"]) == column for row in rows)


def _migrate_to_v1(conn: sqlite3.Connection) -> None:
    conn.executescript(_V1_TABLES)

    if not _column_exists(conn, "platform_bindings", "user_id"):
        conn.execute(
            "ALTER TABLE platform_bindings ADD COLUMN user_id INTEGER REFERENCES users(id)"
        )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_platform_bindings_user ON platform_bindings (user_id)"
    )

    # 已有身份（hub_id）逐一建立 users 记录并回填绑定的 user_id
    now = int(time.time())
    hub_rows = conn.execute(
        """
        SELECT hub_id FROM platform_bindings
        UNION
        SELECT hub_id FROM feishu_webhook_bindings
        """
    ).fetchall()
    for row in hub_rows:
        ensure_user_for_hub(conn, str(row["hub_id"]), now)

    conn.execute(
        """
        UPDATE platform_bindings
        SET user_id = (SELECT users.id FROM users WHERE users.hub_id = platform_bindings.hub_id)
        WHERE user_id IS NULL
        """
    )
    conn.execute("PRAGMA user_version = 1")
    logger.info("数据库已迁移到 schema v1: migrated_hubs=%s", len(hub_rows))


def _migrate_to_v2(conn: sqlite3.Connection) -> None:
    conn.executescript(_V2_TABLES)
    conn.execute("PRAGMA user_version = 2")
    logger.info("数据库已迁移到 schema v2")


def _migrate_to_v3(conn: sqlite3.Connection) -> None:
    """重建 sync_tokens 为多设备结构并新增 device_auth_requests，整体在一个事务内完成。"""
    if conn.in_transaction:
        conn.commit()
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute(_V3_SYNC_TOKENS)
        conn.execute(
            """
            INSERT INTO sync_tokens_v3 (
                user_id, token_hash, token_hint, label, source, created_at, last_used_at
            )
            SELECT user_id, token_hash, token_hint, '', 'manual', created_at, last_used_at
            FROM sync_tokens
            ORDER BY created_at, user_id
            """
        )
        migrated = conn.execute("SELECT COUNT(*) FROM sync_tokens_v3").fetchone()[0]
        conn.execute("DROP TABLE sync_tokens")
        conn.execute("ALTER TABLE sync_tokens_v3 RENAME TO sync_tokens")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sync_tokens_user ON sync_tokens (user_id)")
        conn.execute(_V3_DEVICE_AUTH)
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_device_auth_expires "
            "ON device_auth_requests (expires_at)"
        )
        conn.execute("PRAGMA user_version = 3")
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    logger.info("数据库已迁移到 schema v3: migrated_sync_tokens=%s", migrated)


def _migrate_to_v4(conn: sqlite3.Connection) -> None:
    """只新增 recent_stickers 表，不改动已有表与数据。"""
    conn.executescript(_V4_RECENT_STICKERS)
    conn.execute("PRAGMA user_version = 4")
    logger.info("数据库已迁移到 schema v4")


def _migrate_to_v5(conn: sqlite3.Connection) -> None:
    """只新增 diagnostic_reports 表，不改动已有表与数据。"""
    conn.executescript(_V5_DIAGNOSTICS)
    conn.execute("PRAGMA user_version = 5")
    logger.info("数据库已迁移到 schema v5")


def _migrate_to_v6(conn: sqlite3.Connection) -> None:
    """只新增 Emoji 包、Emoji 条目与 Emoji 最近使用三张表，不改动已有表与数据。"""
    conn.executescript(_V6_EMOJI)
    conn.execute("PRAGMA user_version = 6")
    logger.info("数据库已迁移到 schema v6")
