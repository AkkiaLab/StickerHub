import asyncio
import sqlite3
from pathlib import Path

import pytest

from stickerhub.core.errors import UserFacingError
from stickerhub.services import database
from stickerhub.services.binding import BindingService, BindingStore
from stickerhub.services.database import SCHEMA_VERSION, initialize_database

# 以下均为虚构测试数据
_LEGACY_SCHEMA = """
CREATE TABLE platform_bindings (
    platform TEXT NOT NULL,
    platform_user_id TEXT NOT NULL,
    hub_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (platform, platform_user_id)
);
CREATE INDEX idx_platform_bindings_hub ON platform_bindings (platform, hub_id);
CREATE TABLE magic_codes (
    code TEXT PRIMARY KEY,
    hub_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE feishu_webhook_bindings (
    hub_id TEXT PRIMARY KEY,
    webhook_url TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
INSERT INTO platform_bindings VALUES ('telegram', 'tg_legacy_1', 'hub_a', 1, 1);
INSERT INTO platform_bindings VALUES ('feishu', 'ou_legacy_1', 'hub_a', 1, 1);
INSERT INTO platform_bindings VALUES ('telegram', 'tg_legacy_2', 'hub_b', 1, 1);
INSERT INTO feishu_webhook_bindings VALUES (
    'hub_b', 'https://open.feishu.cn/open-apis/bot/v2/hook/fake_token', 1, 1
);
"""


def _create_legacy_db(path: Path) -> None:
    with sqlite3.connect(path) as conn:
        conn.executescript(_LEGACY_SCHEMA)


def _tables(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    return {row[0] for row in rows}


def test_fresh_database_created_at_latest_version(tmp_path: Path) -> None:
    db_path = tmp_path / "nested" / "stickerhub.db"
    initialize_database(db_path)

    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        assert {"users", "packs", "pack_items", "platform_bindings"} <= _tables(conn)
    # 空库不需要迁移备份
    assert not list(tmp_path.glob("nested/*.bak-*"))


def test_legacy_database_migrates_and_keeps_bindings(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    _create_legacy_db(db_path)

    initialize_database(db_path)

    backups = list(tmp_path.glob("stickerhub.db.bak-v0-*"))
    assert len(backups) == 1
    with sqlite3.connect(backups[0]) as backup_conn:
        assert "users" not in _tables(backup_conn)

    with sqlite3.connect(db_path) as conn:
        conn.row_factory = sqlite3.Row
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        users = {row["hub_id"]: row["id"] for row in conn.execute("SELECT id, hub_id FROM users")}
        assert set(users) == {"hub_a", "hub_b"}
        bindings = conn.execute(
            "SELECT platform_user_id, hub_id, user_id FROM platform_bindings"
        ).fetchall()
        assert len(bindings) == 3
        for row in bindings:
            assert row["user_id"] == users[row["hub_id"]]

    async def _check_service() -> None:
        service = BindingService(store=BindingStore(str(db_path)))
        await service.initialize()
        target = await service.get_feishu_target("telegram", "tg_legacy_1")
        assert target is not None and target.mode == "bot" and target.target == "ou_legacy_1"
        webhook_target = await service.get_feishu_target("telegram", "tg_legacy_2")
        assert webhook_target is not None and webhook_target.mode == "webhook"

    asyncio.run(_check_service())


def test_migration_is_idempotent(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    _create_legacy_db(db_path)

    initialize_database(db_path)
    initialize_database(db_path)

    with sqlite3.connect(db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 2
    # 只在真正迁移时备份一次
    assert len(list(tmp_path.glob("stickerhub.db.bak-*"))) == 1


def test_newer_schema_version_is_rejected(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    with sqlite3.connect(db_path) as conn:
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION + 1}")

    try:
        initialize_database(db_path)
    except RuntimeError as exc:
        assert "schema" in str(exc)
    else:
        raise AssertionError("预期拒绝高于程序支持版本的数据库")


def test_new_bindings_record_user_id(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        store = BindingStore(str(db_path))
        service = BindingService(store=store)
        await service.initialize()

        assert await service.find_user_id("telegram", "tg_new") is None
        user_id = await service.get_user_id("telegram", "tg_new")
        assert await service.find_user_id("telegram", "tg_new") == user_id
        # 重复获取返回同一身份
        assert await service.get_user_id("telegram", "tg_new") == user_id

        reply = await service.handle_bind_command("telegram", "tg_new", None)
        code = reply.split("/bind ")[1].split("\n")[0]
        await service.handle_bind_command("feishu", "ou_new", code)
        assert await service.find_user_id("feishu", "ou_new") == user_id

    asyncio.run(_flow())


def test_telegram_rebind_moves_registered_packs(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        store = BindingStore(str(db_path))
        service = BindingService(store=store)
        await service.initialize()

        old_user_id = await service.get_user_id("telegram", "tg_mover")
        with sqlite3.connect(db_path) as conn:
            conn.execute(
                """
                INSERT INTO packs (user_id, tg_set_name, created_at, updated_at)
                VALUES (?, 'fake_pack', 1, 1)
                """,
                (old_user_id,),
            )

        # 飞书侧生成魔法字符串，Telegram 账号消费后迁移到飞书侧身份
        reply = await service.handle_bind_command("feishu", "ou_owner", None)
        code = reply.split("/bind ")[1].split("\n")[0]
        await service.handle_bind_command("telegram", "tg_mover", code)

        new_user_id = await service.find_user_id("telegram", "tg_mover")
        assert new_user_id is not None and new_user_id != old_user_id
        with sqlite3.connect(db_path) as conn:
            owner = conn.execute(
                "SELECT user_id FROM packs WHERE tg_set_name = 'fake_pack'"
            ).fetchone()[0]
        assert owner == new_user_id

    asyncio.run(_flow())


def _add_pack(db_path: Path, user_id: int, set_name: str) -> None:
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "INSERT INTO packs (user_id, tg_set_name, created_at, updated_at) VALUES (?, ?, 1, 1)",
            (user_id, set_name),
        )


def test_telegram_rebind_with_same_name_pack_is_rejected(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        store = BindingStore(str(db_path))
        service = BindingService(store=store)
        await service.initialize()

        old_user_id = await service.get_user_id("telegram", "tg_conflict")
        _add_pack(db_path, old_user_id, "dup_pack")
        _add_pack(db_path, old_user_id, "only_old")

        reply = await service.handle_bind_command("feishu", "ou_target", None)
        code = reply.split("/bind ")[1].split("\n")[0]
        target_user_id = await service.find_user_id("feishu", "ou_target")
        assert target_user_id is not None
        _add_pack(db_path, target_user_id, "dup_pack")

        result = await service.handle_bind_command("telegram", "tg_conflict", code)
        assert "绑定失败" in result and "dup_pack" in result and "已保留原绑定" in result

        # 原绑定与两边数据均保持不变
        assert await service.find_user_id("telegram", "tg_conflict") == old_user_id
        with sqlite3.connect(db_path) as conn:
            rows = conn.execute("SELECT user_id, tg_set_name FROM packs ORDER BY id").fetchall()
            used = conn.execute("SELECT used FROM magic_codes WHERE code = ?", (code,)).fetchone()
        assert rows == [
            (old_user_id, "dup_pack"),
            (old_user_id, "only_old"),
            (target_user_id, "dup_pack"),
        ]
        # 冲突时不消费魔法字符串
        assert used[0] == 0

    asyncio.run(_flow())


def test_force_bind_conflict_rolls_back(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        store = BindingStore(str(db_path))
        service = BindingService(store=store)
        await service.initialize()

        old_user_id = await service.get_user_id("telegram", "tg_race")
        target_user_id = await service.get_user_id("feishu", "ou_race")
        _add_pack(db_path, old_user_id, "dup_pack")
        _add_pack(db_path, target_user_id, "dup_pack")
        with sqlite3.connect(db_path) as conn:
            target_hub = conn.execute(
                "SELECT hub_id FROM users WHERE id = ?", (target_user_id,)
            ).fetchone()[0]

        try:
            await store.force_bind_platform("telegram", "tg_race", target_hub)
        except UserFacingError as exc:
            assert "dup_pack" in str(exc)
        else:
            raise AssertionError("预期同名包冲突时拒绝换绑")
        assert await service.find_user_id("telegram", "tg_race") == old_user_id

    asyncio.run(_flow())


def test_v1_database_upgrades_to_v2(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    _create_legacy_db(db_path)
    initialize_database(db_path)
    with sqlite3.connect(db_path) as conn:
        # 模拟停留在 v1 的旧库：删除 v2 表并回退版本号
        for table in (
            "web_sessions",
            "sync_tokens",
            "web_bind_codes",
            "app_secrets",
            "device_auth_requests",
            "recent_stickers",
        ):
            conn.execute(f"DROP TABLE {table}")
        conn.execute("PRAGMA user_version = 1")

    initialize_database(db_path)
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION == 6
        assert {
            "web_sessions",
            "sync_tokens",
            "web_bind_codes",
            "app_secrets",
            "device_auth_requests",
            "recent_stickers",
        } <= _tables(conn)
        assert conn.execute("SELECT COUNT(*) FROM platform_bindings").fetchone()[0] == 3


# schema v2 的 sync_tokens（以 user_id 为主键，每个账号只有一个令牌）
_V2_SYNC_TOKENS = """
DROP TABLE sync_tokens;
DROP TABLE device_auth_requests;
CREATE TABLE sync_tokens (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    token_hint TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
INSERT INTO users (id, hub_id, username, created_at, updated_at)
VALUES (101, 'hub_v2_a', 'alice', 1, 1), (102, 'hub_v2_b', 'bob', 1, 1);
INSERT INTO sync_tokens VALUES (101, 'hash_fake_a', 'shst_aaaa…zzzz', 1000, 2000);
INSERT INTO sync_tokens VALUES (102, 'hash_fake_b', 'shst_bbbb…yyyy', 1500, NULL);
PRAGMA user_version = 2;
"""


def _create_v2_db(path: Path) -> None:
    initialize_database(path)
    with sqlite3.connect(path) as conn:
        conn.executescript(_V2_SYNC_TOKENS)


def test_v2_database_upgrades_to_v3_and_keeps_sync_tokens(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    _create_v2_db(db_path)

    initialize_database(db_path)

    backups = list(tmp_path.glob("stickerhub.db.bak-v2-*"))
    assert len(backups) == 1
    with sqlite3.connect(backups[0]) as backup_conn:
        assert backup_conn.execute("PRAGMA user_version").fetchone()[0] == 2
        assert "device_auth_requests" not in _tables(backup_conn)

    with sqlite3.connect(db_path) as conn:
        conn.row_factory = sqlite3.Row
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        assert "device_auth_requests" in _tables(conn)
        assert "sync_tokens_v3" not in _tables(conn)
        rows = [
            dict(row)
            for row in conn.execute(
                "SELECT user_id, token_hash, token_hint, label, source, created_at, last_used_at "
                "FROM sync_tokens ORDER BY user_id"
            )
        ]
        assert rows == [
            {
                "user_id": 101,
                "token_hash": "hash_fake_a",
                "token_hint": "shst_aaaa…zzzz",
                "label": "",
                "source": "manual",
                "created_at": 1000,
                "last_used_at": 2000,
            },
            {
                "user_id": 102,
                "token_hash": "hash_fake_b",
                "token_hint": "shst_bbbb…yyyy",
                "label": "",
                "source": "manual",
                "created_at": 1500,
                "last_used_at": None,
            },
        ]
        # 同一账号现在可以持有多个令牌
        conn.execute(
            "INSERT INTO sync_tokens (user_id, token_hash, token_hint, created_at) "
            "VALUES (101, 'hash_fake_c', 'shst_cccc…xxxx', 3000)"
        )
        assert (
            conn.execute("SELECT COUNT(*) FROM sync_tokens WHERE user_id = 101").fetchone()[0] == 2
        )

    # 再次初始化不再迁移、不再备份
    initialize_database(db_path)
    assert len(list(tmp_path.glob("stickerhub.db.bak-*"))) == 1


def test_v3_migration_failure_rolls_back(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_path = tmp_path / "stickerhub.db"
    _create_v2_db(db_path)
    monkeypatch.setattr(database, "_V3_DEVICE_AUTH", "CREATE TABLE broken (")

    with pytest.raises(sqlite3.OperationalError):
        initialize_database(db_path)

    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 2
        assert "sync_tokens_v3" not in _tables(conn)
        columns = {row[1] for row in conn.execute("PRAGMA table_info(sync_tokens)")}
        assert "label" not in columns
        assert conn.execute("SELECT COUNT(*) FROM sync_tokens").fetchone()[0] == 2


def _create_v3_db(path: Path) -> None:
    """停留在 schema v3 的库：已有账号与设备令牌，没有 recent_stickers。"""
    initialize_database(path)
    with sqlite3.connect(path) as conn:
        conn.executescript(
            """
            DROP TABLE recent_stickers;
            DROP TABLE diagnostic_reports;
            INSERT INTO users (id, hub_id, username, created_at, updated_at)
            VALUES (201, 'hub_v3_a', 'alice', 1, 1);
            INSERT INTO sync_tokens (user_id, token_hash, token_hint, label, source, created_at)
            VALUES (201, 'hash_fake_v3', 'shst_aaaa…zzzz', '办公室 Mac', 'device', 1000);
            PRAGMA user_version = 3;
            """
        )


def test_v3_database_upgrades_to_v4_and_keeps_data(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    _create_v3_db(db_path)

    initialize_database(db_path)

    backups = list(tmp_path.glob("stickerhub.db.bak-v3-*"))
    assert len(backups) == 1
    with sqlite3.connect(backups[0]) as backup_conn:
        assert backup_conn.execute("PRAGMA user_version").fetchone()[0] == 3
        assert "recent_stickers" not in _tables(backup_conn)

    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION == 6
        assert {"recent_stickers", "diagnostic_reports"} <= _tables(conn)
        token = conn.execute("SELECT user_id, label, source FROM sync_tokens").fetchall()
        assert token == [(201, "办公室 Mac", "device")]
        columns = {row[1] for row in conn.execute("PRAGMA table_info(recent_stickers)")}
        assert {"user_id", "entry_key", "used_at", "removed_at", "preview"} <= columns
        # 删除账号时级联删除其最近使用记录
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute(
            "INSERT INTO recent_stickers (user_id, entry_key, used_at, updated_at) "
            "VALUES (201, '1:2', 5, 5)"
        )
        conn.execute("DELETE FROM users WHERE id = 201")
        assert conn.execute("SELECT COUNT(*) FROM recent_stickers").fetchone()[0] == 0

    initialize_database(db_path)
    assert len(list(tmp_path.glob("stickerhub.db.bak-*"))) == 1


def test_v5_database_upgrades_to_v6_with_emoji_tables(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"
    initialize_database(db_path)
    with sqlite3.connect(db_path) as conn:
        conn.executescript(
            """
            DROP TABLE emoji_items;
            DROP TABLE emoji_packs;
            DROP TABLE recent_emojis;
            INSERT INTO users (id, hub_id, username, created_at, updated_at)
            VALUES (301, 'hub_v5_a', 'alice', 1, 1);
            INSERT INTO recent_stickers (user_id, entry_key, used_at, updated_at)
            VALUES (301, '1:2', 5, 5);
            PRAGMA user_version = 5;
            """
        )

    initialize_database(db_path)

    assert len(list(tmp_path.glob("stickerhub.db.bak-v5-*"))) == 1
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION == 6
        assert {"emoji_packs", "emoji_items", "recent_emojis"} <= _tables(conn)
        assert conn.execute("SELECT COUNT(*) FROM recent_stickers").fetchone()[0] == 1
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute(
            "INSERT INTO recent_emojis (user_id, entry_key, used_at, updated_at) "
            "VALUES (301, 'SMILE', 5, 5)"
        )
        conn.execute(
            "INSERT INTO emoji_packs (id, name, created_at, updated_at) VALUES ('p', 'P', 1, 1)"
        )
        conn.execute(
            "INSERT INTO emoji_items (pack_id, emoji_key, image_key, created_at, updated_at) "
            "VALUES ('p', 'K', 'v3_fake', 1, 1)"
        )
        conn.execute("DELETE FROM users WHERE id = 301")
        conn.execute("DELETE FROM emoji_packs WHERE id = 'p'")
        assert conn.execute("SELECT COUNT(*) FROM recent_emojis").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM emoji_items").fetchone()[0] == 0
