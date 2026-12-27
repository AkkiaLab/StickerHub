import asyncio
import sqlite3
from pathlib import Path

from stickerhub.core.errors import UserFacingError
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
        for table in ("web_sessions", "sync_tokens", "web_bind_codes", "app_secrets"):
            conn.execute(f"DROP TABLE {table}")
        conn.execute("PRAGMA user_version = 1")

    initialize_database(db_path)
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION == 2
        assert {"web_sessions", "sync_tokens", "web_bind_codes", "app_secrets"} <= _tables(conn)
        assert conn.execute("SELECT COUNT(*) FROM platform_bindings").fetchone()[0] == 3
