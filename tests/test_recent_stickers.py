import asyncio
import sqlite3
from pathlib import Path

from stickerhub.core.models import PackUse, RecentRemoval, RecentSticker
from stickerhub.services.database import connect, ensure_user_for_hub
from stickerhub.services.recent_stickers import (
    PACK_USE_MAX,
    TOMBSTONE_MAX,
    TOMBSTONE_TTL_MS,
    RecentStickerService,
)

# 以下贴纸 ID、飞书 key 与预览地址均为虚构测试数据
NOW_S = 1_800_000_000.0
NOW_MS = int(NOW_S * 1000)


class Clock:
    def __init__(self, now: float = NOW_S) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


def _service(tmp_path: Path, clock: Clock | None = None, max_entries: int = 40):
    db_path = tmp_path / "stickerhub.db"
    service = RecentStickerService(str(db_path), clock=clock or Clock(), max_entries=max_entries)
    asyncio.run(service.initialize())
    with connect(db_path) as conn:
        alice = ensure_user_for_hub(conn, "hub_alice")
        bob = ensure_user_for_hub(conn, "hub_bob")
        conn.commit()
    return service, alice, bob


def _ids(entries: list[RecentSticker]) -> list[str]:
    return [e.entry_id for e in entries]


def _merge(service, user_id, uses=(), removals=()) -> list[RecentSticker]:
    return asyncio.run(service.merge(user_id, list(uses), list(removals)))


def _use(entry_id: str, at: int, **kw) -> RecentSticker:
    return RecentSticker(entry_id=entry_id, used_at=at, **kw)


def test_merge_orders_by_used_at_and_dedups(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    _merge(service, alice, [_use("1:10", NOW_MS - 300), _use("1:11", NOW_MS - 200)])
    result = _merge(service, alice, [_use("1:10", NOW_MS - 100)])
    assert _ids(result) == ["1:10", "1:11"]
    assert result[0].used_at == NOW_MS - 100
    # 旧时间戳重复上报不会把记录排回后面
    result = _merge(service, alice, [_use("1:10", NOW_MS - 999)])
    assert _ids(result) == ["1:10", "1:11"] and result[0].used_at == NOW_MS - 100
    assert _ids(asyncio.run(service.list_recent(alice))) == ["1:10", "1:11"]


def test_removal_tombstone_blocks_stale_cache(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    _merge(service, alice, [_use("1:10", NOW_MS - 300), _use("native:img_v3_fake", NOW_MS - 200)])
    result = _merge(service, alice, removals=[RecentRemoval("1:10", NOW_MS - 100)])
    assert _ids(result) == ["native:img_v3_fake"]
    # 另一台设备的旧缓存带着更早的使用时间合并上传：不会把已移除的条目加回来
    result = _merge(service, alice, [_use("1:10", NOW_MS - 300)])
    assert _ids(result) == ["native:img_v3_fake"]
    # 移除之后再次使用：重新出现在最前
    result = _merge(service, alice, [_use("1:10", NOW_MS - 50)])
    assert _ids(result) == ["1:10", "native:img_v3_fake"]


def test_removal_and_use_at_same_time_counts_as_removed(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    result = _merge(
        service, alice, [_use("1:10", NOW_MS - 10)], [RecentRemoval("1:10", NOW_MS - 10)]
    )
    assert result == []


def test_merge_is_order_independent(tmp_path: Path) -> None:
    uses = [_use("1:10", NOW_MS - 300), _use("1:10", NOW_MS - 100)]
    removals = [RecentRemoval("1:10", NOW_MS - 200)]
    service_a, alice_a, _ = _service(tmp_path / "a")
    service_b, alice_b, _ = _service(tmp_path / "b")
    _merge(service_a, alice_a, uses, removals)
    _merge(service_b, alice_b, removals=removals)
    _merge(service_b, alice_b, list(reversed(uses)))
    assert _ids(asyncio.run(service_a.list_recent(alice_a))) == ["1:10"]
    assert _ids(asyncio.run(service_b.list_recent(alice_b))) == ["1:10"]


def test_future_timestamps_are_clamped_to_server_time(tmp_path: Path) -> None:
    clock = Clock()
    service, alice, _ = _service(tmp_path, clock)
    result = _merge(service, alice, [_use("1:10", NOW_MS + 10**9)])
    assert result[0].used_at == NOW_MS
    # 时钟超前的设备也不会让记录无法移除
    clock.now += 1
    assert _merge(service, alice, removals=[RecentRemoval("1:10", NOW_MS + 500)]) == []


def test_cap_keeps_newest_entries(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path, max_entries=3)
    uses = [_use(f"1:{i}", NOW_MS - 1000 + i) for i in range(5)]
    result = _merge(service, alice, uses)
    assert _ids(result) == ["1:4", "1:3", "1:2"]
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        assert conn.execute("SELECT COUNT(*) FROM recent_stickers").fetchone()[0] == 3


def test_tombstones_are_bounded(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    old = [RecentRemoval("1:1", NOW_MS - TOMBSTONE_TTL_MS - 1)]
    many = [RecentRemoval(f"2:{i}", NOW_MS - 10_000 + i) for i in range(TOMBSTONE_MAX + 5)]
    _merge(service, alice, removals=old + many)
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        keys = {row[0] for row in conn.execute("SELECT entry_key FROM recent_stickers")}
    assert len(keys) == TOMBSTONE_MAX
    assert "1:1" not in keys and "2:0" not in keys and f"2:{TOMBSTONE_MAX + 4}" in keys


def test_native_fields_kept_and_sanitized(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    result = _merge(
        service,
        alice,
        [
            _use(
                "native:img_v3_fake",
                NOW_MS - 100,
                width=240,
                height=200,
                preview="https://cdn.example.test/fake.png",
            ),
            _use("1:10", NOW_MS - 200, width=99, height=99, preview="https://x.example.test/a"),
            _use("native:img_v3_bad", NOW_MS - 300, preview="javascript:alert(1)"),
        ],
    )
    native, hub, bad = result
    assert (native.width, native.height, native.preview) == (
        240,
        200,
        "https://cdn.example.test/fake.png",
    )
    # StickerHub 贴纸只按 ID 记录，不保存尺寸与预览
    assert (hub.width, hub.height, hub.preview) == (0, 0, "")
    assert bad.preview == ""
    # 更早的上报不覆盖预览；更新的上报没有预览时保留原值
    result = _merge(
        service,
        alice,
        [
            _use("native:img_v3_fake", NOW_MS - 150, preview="https://cdn.example.test/old.png"),
            _use("native:img_v3_fake", NOW_MS - 50),
        ],
    )
    assert result[0].preview == "https://cdn.example.test/fake.png" and result[0].width == 240


def test_native_thumbnail_preview_rules(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    thumb = "data:image/webp;base64,UklGRg=="
    cases = {
        "native:img_v3_a": (thumb, thumb),
        "native:img_v3_b": ("data:image/png;base64," + "A" * (16384 - 22), None),
        "native:img_v3_c": ("data:image/png;base64," + "A" * 16384, ""),
        "native:img_v3_d": ("data:image/svg+xml;base64,PHN2Zz4=", ""),
        "native:img_v3_e": ("data:text/html;base64,AAAA", ""),
        "native:img_v3_f": ("data:image/png,<svg>", ""),
        "native:img_v3_g": ("https://cdn.example.test/" + "a" * 2100, ""),
    }
    uses = [
        _use(entry_id, NOW_MS - i, preview=preview)
        for i, (entry_id, (preview, _)) in enumerate(cases.items())
    ]
    result = {e.entry_id: e.preview for e in _merge(service, alice, uses)}
    for entry_id, (preview, expected) in cases.items():
        assert result[entry_id] == (preview if expected is None else expected), entry_id


def test_invalid_entry_ids_are_ignored(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    result = _merge(
        service,
        alice,
        [_use("1:10", NOW_MS - 1), _use("../x", NOW_MS - 1), _use("native:", NOW_MS - 1)],
        [RecentRemoval("bad id", NOW_MS - 1)],
    )
    assert _ids(result) == ["1:10"]


def test_users_are_isolated(tmp_path: Path) -> None:
    service, alice, bob = _service(tmp_path)
    _merge(service, alice, [_use("1:10", NOW_MS - 100)])
    assert asyncio.run(service.list_recent(bob)) == []
    _merge(service, bob, removals=[RecentRemoval("1:10", NOW_MS - 10)])
    assert _ids(asyncio.run(service.list_recent(alice))) == ["1:10"]


def test_retried_use_keeps_first_effective_time(tmp_path: Path) -> None:
    """设备 A 时钟快 30 秒，首次使用已写入但响应丢失；B 之后移除，A 重试同一操作不应让记录复现。"""
    clock = Clock()
    service, alice, _ = _service(tmp_path, clock)
    fast_use = _use("native:img_v3_fake", NOW_MS + 30_000)
    assert _ids(_merge(service, alice, [fast_use])) == ["native:img_v3_fake"]  # T：生效时间截断为 T
    clock.now = NOW_S + 5
    assert (
        _merge(service, alice, removals=[RecentRemoval("native:img_v3_fake", NOW_MS + 5000)]) == []
    )
    clock.now = NOW_S + 10
    assert _merge(service, alice, [fast_use]) == []  # 重试同一操作：忽略
    # 其他设备之后真实的再次使用仍然生效
    clock.now = NOW_S + 20
    result = _merge(service, alice, [_use("native:img_v3_fake", NOW_MS + 20_000)])
    assert _ids(result) == ["native:img_v3_fake"] and result[0].used_at == NOW_MS + 20_000


def test_retried_removal_keeps_first_effective_time(tmp_path: Path) -> None:
    clock = Clock()
    service, alice, _ = _service(tmp_path, clock)
    _merge(service, alice, [_use("1:10", NOW_MS - 1000)])
    fast_removal = RecentRemoval("1:10", NOW_MS + 30_000)
    assert _merge(service, alice, removals=[fast_removal]) == []  # T：移除生效时间截断为 T
    clock.now = NOW_S + 5
    assert _ids(_merge(service, alice, [_use("1:10", NOW_MS + 5000)])) == ["1:10"]
    clock.now = NOW_S + 10
    # 重试同一移除：不会按 T+10 重新截断而盖过 B 在 T+5 的使用
    assert _ids(_merge(service, alice, removals=[fast_removal])) == ["1:10"]


def test_retry_is_recognized_after_interleaved_operations(tmp_path: Path) -> None:
    clock = Clock()
    service, alice, _ = _service(tmp_path, clock)
    fast_use = _use("1:10", NOW_MS + 30_000)
    _merge(service, alice, [fast_use])
    clock.now = NOW_S + 2
    _merge(service, alice, [_use("1:10", NOW_MS + 2000)])  # 设备 C 的使用改写了记录
    clock.now = NOW_S + 5
    _merge(service, alice, removals=[RecentRemoval("1:10", NOW_MS + 5000)])
    clock.now = NOW_S + 10
    assert _merge(service, alice, [fast_use]) == []
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        used_seen = conn.execute("SELECT used_seen FROM recent_stickers").fetchone()[0]
    assert used_seen == f"[{NOW_MS + 30_000}, {NOW_MS + 2000}]"


def test_seen_history_is_bounded_and_tolerates_corruption(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    _merge(service, alice, [_use("1:10", NOW_MS - 100 + i) for i in range(12)])
    with sqlite3.connect(tmp_path / "stickerhub.db") as conn:
        seen = conn.execute("SELECT used_seen FROM recent_stickers").fetchone()[0]
        assert seen.count(",") == 7  # 只保留最近 8 个
        conn.execute("UPDATE recent_stickers SET used_seen = 'not json'")
    result = _merge(service, alice, [_use("1:10", NOW_MS - 1)])
    assert result[0].used_at == NOW_MS - 1


def _packs(service, user_id) -> list[tuple[str, int]]:
    return [(p.pack_id, p.used_at) for p in asyncio.run(service.list_pack_uses(user_id))]


def test_pack_uses_merge_by_newest_and_stay_out_of_recent(tmp_path: Path) -> None:
    service, alice, bob = _service(tmp_path, max_entries=2)
    result = asyncio.run(
        service.merge(
            alice,
            [_use("1:10", NOW_MS - 500)],
            [],
            [
                PackUse("pack:1", NOW_MS - 300),
                PackUse("larkpack:7000_a", NOW_MS - 200),
                PackUse("pack:1", NOW_MS - 400),  # 较旧的时间不覆盖
                PackUse("evil", NOW_MS),  # 非法标识忽略
                PackUse("native:img_v3_x", NOW_MS),
            ],
        )
    )
    # 包记录不进最近使用列表，也不占最近使用的条数上限
    assert _ids(result) == ["1:10"]
    _merge(service, alice, [_use("1:11", NOW_MS - 100), _use("1:12", NOW_MS - 50)])
    assert _ids(asyncio.run(service.list_recent(alice))) == ["1:12", "1:11"]
    assert _packs(service, alice) == [("larkpack:7000_a", NOW_MS - 200), ("pack:1", NOW_MS - 300)]
    # 超前时间戳截断到服务端时间；其他账号看不到
    asyncio.run(service.merge(alice, [], [], [PackUse("pack:2", NOW_MS + 10_000)]))
    assert _packs(service, alice)[0] == ("pack:2", NOW_MS)
    assert not _packs(service, bob)


def test_pack_uses_are_capped(tmp_path: Path) -> None:
    service, alice, _ = _service(tmp_path)
    uses = [PackUse(f"pack:{i}", NOW_MS - 10_000 + i) for i in range(PACK_USE_MAX + 5)]
    asyncio.run(service.merge(alice, [], [], uses))
    packs = _packs(service, alice)
    assert len(packs) == PACK_USE_MAX
    assert packs[0][0] == f"pack:{PACK_USE_MAX + 4}"
    # 最近使用的墓碑与截断不影响包记录
    _merge(service, alice, removals=[RecentRemoval("1:10", NOW_MS)])
    assert len(_packs(service, alice)) == PACK_USE_MAX
