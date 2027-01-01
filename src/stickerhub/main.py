import asyncio
import logging
from typing import Any

from stickerhub.adapters.feishu_longconn import FeishuLongConnectionReceiver
from stickerhub.adapters.feishu_sender import FeishuSender
from stickerhub.adapters.lark_sidebar_bundle import load_lark_sidebar_bundle
from stickerhub.adapters.telegram_source import (
    PackBatchMarkerHandler,
    TelegramPackSource,
    build_telegram_application,
    get_telegram_bot_commands,
)
from stickerhub.adapters.web_app import WebConfig, create_web_app, serve_web_app
from stickerhub.config import Settings
from stickerhub.core.errors import UserFacingError
from stickerhub.services.auth import AuthService
from stickerhub.services.binding import BindingService, BindingStore
from stickerhub.services.diagnostics import DiagnosticsService
from stickerhub.services.emoji_packs import EmojiPackService, httpx_fetcher
from stickerhub.services.media_converter import FfmpegMediaNormalizer
from stickerhub.services.pack_library import PackLibraryService, default_sticker_storage_dir
from stickerhub.services.pack_store import PackStore
from stickerhub.services.recent_stickers import (
    RECENT_EMOJI_ID_PATTERN,
    RECENT_EMOJI_MAX,
    RECENT_EMOJI_TABLE,
    RecentStickerService,
)
from stickerhub.services.relay import RelayStickerUseCase
from stickerhub.utils.logging import setup_logging


async def async_main() -> None:
    settings = Settings()
    setup_logging(settings.log_level)

    logger = logging.getLogger(__name__)

    feishu_enabled = bool(settings.feishu_app_id and settings.feishu_app_secret)

    binding_service = BindingService(
        store=BindingStore(settings.binding_db_path),
        magic_ttl_seconds=settings.bind_magic_ttl_seconds,
        webhook_allowed_hosts=settings.get_webhook_allowed_hosts(),
    )
    await binding_service.initialize()

    normalizer = FfmpegMediaNormalizer()
    feishu_sender: FeishuSender | None = None
    if feishu_enabled:
        feishu_sender = FeishuSender(
            app_id=settings.feishu_app_id,
            app_secret=settings.feishu_app_secret,
        )

    pack_library = PackLibraryService(
        store=PackStore(settings.binding_db_path),
        binding_service=binding_service,
        normalizer=normalizer,
        storage_dir=default_sticker_storage_dir(settings.binding_db_path),
        # 默认不在登记时经开放平台上传：image_key 由侧边栏经飞书客户端上传后上报
        uploader=feishu_sender if settings.pack_feishu_upload_enabled else None,
    )
    await pack_library.initialize()

    relay_use_case = RelayStickerUseCase(
        normalizer=normalizer,
        target_sender=feishu_sender,
        binding_service=binding_service,
    )

    on_pack_batch_marker: PackBatchMarkerHandler | None = None

    if feishu_enabled and feishu_sender:

        async def _pack_batch_marker(
            source_user_id: str,
            batch_no: int,
            total_batches: int,
            start_index: int,
            end_index: int,
            set_name: str,
        ) -> None:
            target = await binding_service.get_feishu_target(
                source_platform="telegram",
                source_user_id=source_user_id,
            )
            if not target:
                raise UserFacingError("当前 Telegram 账号未绑定飞书。请先执行 /bind 完成跨平台绑定")

            assert feishu_sender is not None  # narrowing for type checker
            marker_text = (
                f"—— 表情包《{set_name}》批次 {batch_no}/{total_batches} "
                f"（第 {start_index}-{end_index} 个） ——"
            )
            if target.mode == "bot":
                await feishu_sender.send_text(
                    text=marker_text,
                    receive_id=target.target,
                    receive_id_type="open_id",
                )
            else:
                await feishu_sender.send_webhook_text(
                    text=marker_text,
                    webhook_url=target.target,
                )

        on_pack_batch_marker = _pack_batch_marker

    telegram_app = build_telegram_application(
        token=settings.telegram_bot_api_token,
        on_asset=relay_use_case.relay,
        on_bind=lambda user_id, arg: binding_service.handle_bind_command("telegram", user_id, arg),
        on_bind_webhook=lambda user_id, url: binding_service.handle_bind_webhook(
            "telegram", user_id, url
        ),
        on_pack_batch_marker=on_pack_batch_marker,
        on_normalize=normalizer.normalize,
        feishu_enabled=feishu_enabled,
        pack_library=pack_library,
        web_bind_enabled=settings.web_enabled,
    )

    tasks: list[Any] = [
        _run_telegram_polling(
            telegram_app,
            feishu_enabled,
            packs_enabled=True,
            web_bind_enabled=settings.web_enabled,
        )
    ]

    if settings.web_enabled:
        tasks.append(
            await _build_web_server(
                settings,
                binding_service=binding_service,
                pack_library=pack_library,
                pack_source=TelegramPackSource(telegram_app.bot),
            )
        )

    if feishu_enabled:
        feishu_receiver = FeishuLongConnectionReceiver(
            app_id=settings.feishu_app_id,
            app_secret=settings.feishu_app_secret,
            feishu_sender=feishu_sender,  # type: ignore[arg-type]
            on_bind=lambda open_id, arg: binding_service.handle_bind_command(
                "feishu", open_id, arg
            ),
        )
        tasks.append(feishu_receiver.run())
        logger.info("StickerHub 启动成功，开始监听 Telegram 与飞书长连接事件")
    else:
        logger.info("StickerHub 启动成功（仅 Telegram 模式，飞书未配置）")

    await asyncio.gather(*tasks)


def main() -> None:
    try:
        asyncio.run(async_main())
    except KeyboardInterrupt:
        logging.getLogger(__name__).info("收到中断信号，StickerHub 正在退出")


async def _build_web_server(
    settings: Settings,
    binding_service: BindingService,
    pack_library: PackLibraryService,
    pack_source: TelegramPackSource,
) -> Any:
    logger = logging.getLogger(__name__)
    if not settings.web_base_url:
        raise RuntimeError("启用 WEB_ENABLED 时必须配置 WEB_BASE_URL")

    auth_service = AuthService(
        settings.binding_db_path,
        registration_enabled=settings.web_registration_enabled,
        bind_code_ttl_seconds=settings.bind_magic_ttl_seconds,
    )
    await auth_service.initialize()
    if settings.web_admin_username and settings.web_admin_password:
        await auth_service.ensure_admin(settings.web_admin_username, settings.web_admin_password)
    elif settings.web_admin_username or settings.web_admin_password:
        logger.warning("WEB_ADMIN_USERNAME 与 WEB_ADMIN_PASSWORD 需同时配置，已跳过初始管理员创建")

    recents = RecentStickerService(settings.binding_db_path)
    await recents.initialize()
    diagnostics_service = DiagnosticsService(settings.binding_db_path)
    await diagnostics_service.initialize()
    emoji_service = EmojiPackService(
        settings.binding_db_path,
        fetch=httpx_fetcher(),
        registry_url=settings.emoji_market_registry_url,
    )
    await emoji_service.initialize()
    emoji_recents = RecentStickerService(
        settings.binding_db_path,
        max_entries=RECENT_EMOJI_MAX,
        table=RECENT_EMOJI_TABLE,
        entry_pattern=RECENT_EMOJI_ID_PATTERN,
    )

    app = create_web_app(
        auth=auth_service,
        binding=binding_service,
        packs=pack_library,
        media_signing_key=await auth_service.get_media_signing_key(),
        config=WebConfig(
            base_url=settings.web_base_url,
            cors_allowed_origins=settings.web_cors_allowed_origins or [],
            static_dir=settings.web_static_dir,
        ),
        pack_source=pack_source,
        lark_sidebar=load_lark_sidebar_bundle(settings.web_lark_sidebar_dir),
        recents=recents,
        diagnostics=diagnostics_service,
        diagnostics_admin_token=settings.web_diagnostics_admin_token,
        emoji=emoji_service,
        emoji_recents=emoji_recents,
        emoji_auto_sync=settings.emoji_market_auto_sync,
    )
    logger.info(
        "Web 控制台与同步 API 已启用: registration=%s cors_origins=%s diagnostics_admin=%s",
        settings.web_registration_enabled,
        len(settings.web_cors_allowed_origins or []),
        bool(settings.web_diagnostics_admin_token),
    )
    return serve_web_app(
        app,
        host=settings.web_host,
        port=settings.web_port,
        forwarded_allow_ips=settings.web_forwarded_allow_ips,
    )


async def _run_telegram_polling(
    application: Any,
    feishu_enabled: bool = True,
    packs_enabled: bool = False,
    web_bind_enabled: bool = False,
) -> None:
    await application.initialize()
    await application.start()
    await _register_telegram_commands(application, feishu_enabled, packs_enabled, web_bind_enabled)
    await application.updater.start_polling(drop_pending_updates=True)

    try:
        await asyncio.Event().wait()
    finally:
        await application.updater.stop()
        await application.stop()
        await application.shutdown()


async def _register_telegram_commands(
    application: Any,
    feishu_enabled: bool = True,
    packs_enabled: bool = False,
    web_bind_enabled: bool = False,
) -> None:
    logger = logging.getLogger(__name__)
    try:
        commands = get_telegram_bot_commands(feishu_enabled, packs_enabled, web_bind_enabled)
        await application.bot.set_my_commands(commands)
        cmd_names = ", ".join(f"/{c.command}" for c in commands)
        logger.info("Telegram 命令已注册: %s", cmd_names)
    except Exception:  # noqa: BLE001
        logger.exception("Telegram 命令注册失败")


if __name__ == "__main__":
    main()
