import asyncio
import sqlite3
from pathlib import Path

from argon2 import PasswordHasher

from stickerhub.services.auth import AuthService
from stickerhub.services.binding import BindingService, BindingStore

# 以下账号、绑定码与 Webhook 均为虚构测试数据
_FAST_HASHER = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1)
_WEBHOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/fake_token"


async def _setup(db_path: Path) -> tuple[AuthService, BindingService]:
    auth = AuthService(str(db_path), registration_enabled=True, password_hasher=_FAST_HASHER)
    await auth.initialize()
    binding = BindingService(store=BindingStore(str(db_path)))
    await binding.initialize()
    return auth, binding


def _add_pack(db_path: Path, user_id: int, set_name: str) -> None:
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "INSERT INTO packs (user_id, tg_set_name, created_at, updated_at) VALUES (?, ?, 1, 1)",
            (user_id, set_name),
        )


def _pack_owner(db_path: Path, set_name: str) -> int:
    with sqlite3.connect(db_path) as conn:
        return int(
            conn.execute("SELECT user_id FROM packs WHERE tg_set_name = ?", (set_name,)).fetchone()[
                0
            ]
        )


def test_fresh_telegram_account_binds_to_web_user(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        auth, binding = await _setup(db_path)
        web = await auth.register("alice", "fake-password-1")
        code, _ = await auth.create_web_bind_code(web.user_id)

        reply = await binding.handle_bind_command("telegram", "tg_1", code.lower())
        assert reply.startswith("绑定成功")
        assert await binding.find_user_id("telegram", "tg_1") == web.user_id
        assert await binding.get_platform_user_id_for_user(
            web.user_id, "telegram"
        ) == "tg_1"

        # 绑定码一次性
        reply = await binding.handle_bind_command("telegram", "tg_2", code)
        assert "已被使用" in reply

    asyncio.run(_flow())


def test_existing_identity_merges_bindings_and_packs(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        auth, binding = await _setup(db_path)
        # 已有 Telegram + 飞书机器人绑定与已登记包的老身份
        old_user_id = await binding.get_user_id("telegram", "tg_old")
        reply = await binding.handle_bind_command("telegram", "tg_old", None)
        magic = reply.split("/bind ")[1].split("\n")[0]
        await binding.handle_bind_command("feishu", "ou_old", magic)
        _add_pack(db_path, old_user_id, "fake_pack")

        web = await auth.register("alice", "fake-password-1")
        code, _ = await auth.create_web_bind_code(web.user_id)
        reply = await binding.handle_bind_command("telegram", "tg_old", code)
        assert reply.startswith("绑定成功"), reply

        assert await binding.find_user_id("telegram", "tg_old") == web.user_id
        assert _pack_owner(db_path, "fake_pack") == web.user_id
        # 原飞书转发目标随身份迁移，转发不受影响
        target = await binding.get_feishu_target("telegram", "tg_old")
        assert target is not None and target.mode == "bot" and target.target == "ou_old"

    asyncio.run(_flow())


def test_webhook_binding_moves_with_identity(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        auth, binding = await _setup(db_path)
        await binding.handle_bind_webhook("telegram", "tg_hook", _WEBHOOK)
        web = await auth.register("alice", "fake-password-1")
        code, _ = await auth.create_web_bind_code(web.user_id)
        await binding.handle_bind_command("telegram", "tg_hook", code)
        target = await binding.get_feishu_target("telegram", "tg_hook")
        assert target is not None and target.mode == "webhook" and target.target == _WEBHOOK

    asyncio.run(_flow())


def test_bind_code_rejections_leave_data_untouched(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        auth, binding = await _setup(db_path)
        alice = await auth.register("alice", "fake-password-1")
        bob = await auth.register("bob", "fake-password-2")

        assert "无效" in await binding.handle_bind_command("telegram", "tg_1", "WAAAAAAAAAA")

        code, _ = await auth.create_web_bind_code(alice.user_id)
        assert "仅支持在 Telegram" in await binding.handle_bind_command("feishu", "ou_1", code)

        expired, _ = await auth.create_web_bind_code(bob.user_id)
        with sqlite3.connect(db_path) as conn:
            conn.execute(
                "UPDATE web_bind_codes SET expires_at = 0 WHERE user_id = ?", (bob.user_id,)
            )
        assert "已过期" in await binding.handle_bind_command("telegram", "tg_1", expired)

        # alice 绑定 tg_1 后，tg_1 不能再被 bob 抢绑，alice 也不能再绑第二个 Telegram
        await binding.handle_bind_command("telegram", "tg_1", code)
        bob_code, _ = await auth.create_web_bind_code(bob.user_id)
        assert "其他 Web 账号" in await binding.handle_bind_command("telegram", "tg_1", bob_code)
        assert await binding.find_user_id("telegram", "tg_1") == alice.user_id

        alice_code, _ = await auth.create_web_bind_code(alice.user_id)
        assert "已绑定其他账号" in await binding.handle_bind_command(
            "telegram", "tg_2", alice_code
        )
        # 失败的绑定码未被消费，解绑后仍可使用
        assert await binding.unbind_platform_for_user(
            alice.user_id, "telegram"
        )
        assert (await binding.handle_bind_command("telegram", "tg_2", alice_code)).startswith(
            "绑定成功"
        )

    asyncio.run(_flow())


def test_same_name_pack_conflict_is_rejected(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        auth, binding = await _setup(db_path)
        alice = await auth.register("alice", "fake-password-1")
        _add_pack(db_path, alice.user_id, "dup_pack")
        tg_user = await binding.get_user_id("telegram", "tg_1")
        _add_pack(db_path, tg_user, "dup_pack")

        code, _ = await auth.create_web_bind_code(alice.user_id)
        reply = await binding.handle_bind_command("telegram", "tg_1", code)
        assert "同名表情包" in reply
        assert await binding.find_user_id("telegram", "tg_1") == tg_user

    asyncio.run(_flow())


def test_magic_code_cannot_move_telegram_out_of_web_account(tmp_path: Path) -> None:
    db_path = tmp_path / "stickerhub.db"

    async def _flow() -> None:
        auth, binding = await _setup(db_path)
        alice = await auth.register("alice", "fake-password-1")
        code, _ = await auth.create_web_bind_code(alice.user_id)
        await binding.handle_bind_command("telegram", "tg_1", code)

        reply = await binding.handle_bind_command("feishu", "ou_other", None)
        magic = reply.split("/bind ")[1].split("\n")[0]
        reply = await binding.handle_bind_command("telegram", "tg_1", magic)
        assert "已关联 Web 账号" in reply
        assert await binding.find_user_id("telegram", "tg_1") == alice.user_id

        # 正确方向：Telegram 生成魔法字符串，飞书加入 Web 账号身份
        reply = await binding.handle_bind_command("telegram", "tg_1", None)
        magic = reply.split("/bind ")[1].split("\n")[0]
        assert (await binding.handle_bind_command("feishu", "ou_other", magic)).startswith(
            "绑定成功"
        )
        assert await binding.find_user_id("feishu", "ou_other") == alice.user_id

    asyncio.run(_flow())
