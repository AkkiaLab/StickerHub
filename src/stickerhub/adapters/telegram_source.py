import asyncio
import io
import logging
import re
import secrets
import time
import zipfile
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import dataclass
from functools import partial
from math import ceil
from typing import Any

from telegram import (
    Bot,
    BotCommand,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    InputMediaPhoto,
    Message,
    Sticker,
    StickerSet,
    Update,
)
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

from stickerhub.core.errors import UserFacingError, format_user_error
from stickerhub.core.models import (
    PackSummary,
    PackSyncProgress,
    PackSyncResult,
    RemoteSticker,
    RemoteStickerPack,
    StickerAsset,
)
from stickerhub.core.ports import PackLibrary

logger = logging.getLogger(__name__)

AssetHandler = Callable[[StickerAsset], Awaitable[None]]
BindHandler = Callable[[str, str | None], Awaitable[str]]
WebhookBindHandler = Callable[[str, str], Awaitable[str]]
PackBatchMarkerHandler = Callable[[str, int, int, int, int, str], Awaitable[None]]
NormalizeHandler = Callable[[StickerAsset], Awaitable[StickerAsset]]

PACK_CALLBACK_PREFIX = "send_pack:"
STOP_PACK_CALLBACK_PREFIX = "stop_pack:"
BIND_MODE_CALLBACK_PREFIX = "bind_mode:"
RESYNC_PACK_CALLBACK_PREFIX = "resync_pack:"
PACK_MODES = frozenset({"feishu", "zip", "photos", "collect"})
PACKS_LIST_LIMIT = 30
PACK_REQUEST_TTL_SECONDS = 15 * 60
WEBHOOK_BIND_REQUEST_TTL_SECONDS = 10 * 60
PACK_BATCH_SIZE = 10


@dataclass(slots=True)
class PendingStickerPackRequest:
    telegram_user_id: str
    source_user_id: str
    set_name: str
    original_sticker_unique_id: str
    total_count: int
    created_at: int


@dataclass(slots=True)
class RunningStickerPackTask:
    task_id: str
    telegram_user_id: str
    source_user_id: str
    set_name: str
    origin_chat_id: int
    origin_message_id: int
    cancel_requested: bool = False


@dataclass(slots=True)
class PendingWebhookBindRequest:
    telegram_user_id: str
    created_at: int


def build_telegram_usage_text(
    feishu_enabled: bool = True,
    packs_enabled: bool = False,
    web_bind_enabled: bool = False,
) -> str:
    lines = [
        "StickerHub 使用说明：",
        "1. 发送贴纸/图片/GIF/视频，机器人会回复原始图片",
        "2. 发送单个贴纸后，可点击按钮下载 ZIP 或获取图片组",
    ]
    if packs_enabled:
        lines.append("3. 发送单个贴纸后，可登记整个表情包；用 /packs 查看与重新同步已登记的包")
    if feishu_enabled:
        lines.append(f"{len(lines)}. 配置飞书后，可使用 /bind 绑定账号，贴纸会同时转发到飞书")
    if web_bind_enabled:
        lines.append(f"{len(lines)}. 在 Web 控制台生成绑定码后，发送 /bind <绑定码> 关联 Web 账号")
    lines.extend(
        [
            "",
            "支持命令：",
            "/help",
            "/start",
        ]
    )
    if packs_enabled:
        lines.append("/packs（查看与重新同步已登记的表情包）")
    if feishu_enabled:
        lines.append("/bind（选择飞书机器人或 webhook 绑定）")
    elif web_bind_enabled:
        lines.append("/bind <绑定码>（关联 Web 账号）")
    return "\n".join(lines)


def get_telegram_bot_commands(
    feishu_enabled: bool = True,
    packs_enabled: bool = False,
    web_bind_enabled: bool = False,
) -> list[BotCommand]:
    commands = [
        BotCommand("help", "查看使用说明"),
        BotCommand("start", "开始使用并查看说明"),
    ]
    if packs_enabled:
        commands.insert(0, BotCommand("packs", "查看与重新同步已登记的表情包"))
    if feishu_enabled:
        commands.insert(0, BotCommand("bind", "绑定飞书：/bind 或 /bind <code>"))
    elif web_bind_enabled:
        commands.insert(0, BotCommand("bind", "关联 Web 账号：/bind <绑定码>"))
    return commands


def build_telegram_application(
    token: str,
    on_asset: AssetHandler,
    on_bind: BindHandler,
    on_bind_webhook: WebhookBindHandler | None = None,
    on_pack_batch_marker: PackBatchMarkerHandler | None = None,
    on_normalize: NormalizeHandler | None = None,
    feishu_enabled: bool = True,
    pack_library: PackLibrary | None = None,
    web_bind_enabled: bool = False,
) -> Application:
    application = Application.builder().token(token).build()
    packs_enabled = pack_library is not None
    pending_pack_requests: dict[str, PendingStickerPackRequest] = {}
    running_pack_tasks: dict[str, RunningStickerPackTask] = {}
    pending_webhook_requests: dict[str, PendingWebhookBindRequest] = {}

    async def handle_bind(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        if not update.message or not update.effective_user:
            return

        _cleanup_pending_webhook_requests(pending_webhook_requests)

        try:
            arg = context.args[0] if context.args else None
            telegram_user_id = str(update.effective_user.id)
            if arg:
                reply = await on_bind(telegram_user_id, arg)
                await update.message.reply_text(reply)
                return

            if not feishu_enabled:
                await update.message.reply_text(
                    "请先在 Web 控制台生成绑定码，然后发送 /bind <绑定码> 关联 Web 账号"
                )
                return

            if on_bind_webhook is None:
                reply = await on_bind(telegram_user_id, None)
                await update.message.reply_text(reply)
                return

            await update.message.reply_text(
                "请选择飞书绑定方式：",
                reply_markup=_build_bind_mode_keyboard(telegram_user_id),
            )
        except Exception as exc:  # noqa: BLE001
            logger.exception("处理 Telegram /bind 失败")
            await update.message.reply_text(format_user_error("绑定失败", exc))

    async def handle_bind_mode_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        del context
        query = update.callback_query
        if not query:
            return
        await query.answer()

        _cleanup_pending_webhook_requests(pending_webhook_requests)

        data = query.data or ""
        parsed = _parse_bind_mode_callback_data(data)
        if not parsed:
            return

        mode, owner_telegram_user_id = parsed
        effective_user = update.effective_user
        if not effective_user or str(effective_user.id) != owner_telegram_user_id:
            await query.answer("仅发起绑定的用户可以点击该按钮", show_alert=True)
            return

        if mode == "bot":
            reply = await on_bind(owner_telegram_user_id, None)
            await query.edit_message_text(
                f"{reply}\n\n请在飞书机器人里发送上面的 /bind 命令完成绑定。"
            )
            return

        if mode == "webhook":
            if on_bind_webhook is None:
                await query.answer("当前未启用 webhook 绑定", show_alert=True)
                return

            pending_webhook_requests[owner_telegram_user_id] = PendingWebhookBindRequest(
                telegram_user_id=owner_telegram_user_id,
                created_at=int(time.time()),
            )
            await query.edit_message_text(
                "请直接发送飞书自定义机器人的 Webhook 地址。\n"
                "示例：\n"
                "https://open.feishu.cn/open-apis/bot/v2/hook/xxxx"
            )

    async def handle_help(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        del context
        if not update.message:
            return
        await update.message.reply_text(
            build_telegram_usage_text(feishu_enabled, packs_enabled, web_bind_enabled)
        )

    async def handle_message(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        if not update.message:
            return

        _cleanup_pending_requests(pending_pack_requests)
        _cleanup_pending_webhook_requests(pending_webhook_requests)

        try:
            asset = await _extract_asset(update.message, context)
            if asset is None:
                return

            logger.info(
                "收到 Telegram 素材: user=%s kind=%s mime=%s",
                asset.source_user_id,
                asset.media_kind,
                asset.mime_type,
            )
            # 飞书单张转发与 Telegram 侧的原图回复、整包入口相互独立：
            # 转发失败（飞书 403、超时等）只单独提示，不能阻断后续登记入口
            relay_error: Exception | None = None
            try:
                await on_asset(asset)
            except Exception as exc:  # noqa: BLE001
                logger.exception(
                    "转发素材到飞书失败: user=%s kind=%s",
                    asset.source_user_id,
                    asset.media_kind,
                )
                relay_error = exc

            if not (update.message.sticker and update.effective_user):
                if relay_error is not None:
                    await update.message.reply_text(_format_relay_failure(relay_error))
                return

            # 单张贴纸发送后，在 Telegram 回复一份归一化后的原图
            effective_normalize = on_normalize or _identity_normalize
            try:
                normalized = await effective_normalize(asset)
                await _send_single_sticker_reply(
                    message=update.message,
                    normalized=normalized,
                )
            except Exception:  # noqa: BLE001
                logger.exception("回复单张贴纸原图失败")

            offered = await _offer_send_pack_button(
                message=update.message,
                context=context,
                effective_user_id=str(update.effective_user.id),
                pending_pack_requests=pending_pack_requests,
                feishu_enabled=feishu_enabled,
                pack_library=pack_library,
                notice=(
                    _format_relay_failure(relay_error, pack_offer=pack_library is not None)
                    if relay_error is not None
                    else None
                ),
            )
            if relay_error is not None and not offered:
                await update.message.reply_text(_format_relay_failure(relay_error))
        except Exception as exc:  # noqa: BLE001
            logger.exception("处理 Telegram 消息失败")
            await update.message.reply_text(format_user_error("处理失败", exc))

    async def handle_send_pack_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        query = update.callback_query
        if not query:
            return

        await query.answer()
        _cleanup_pending_requests(pending_pack_requests)

        data = query.data or ""
        parsed = _parse_pack_callback_data(data)
        if parsed is None:
            return

        mode, token = parsed
        request = pending_pack_requests.get(token)
        if request is None:
            await query.edit_message_text("该操作已过期，请重新发送一个贴纸再试。")
            return

        effective_user = update.effective_user
        if not effective_user or str(effective_user.id) != request.telegram_user_id:
            await query.answer("仅发起请求的用户可以点击该按钮", show_alert=True)
            return

        if _has_running_task_for_user(running_pack_tasks, request.telegram_user_id):
            await query.answer(
                "你当前已有一个整包发送任务在运行，请先停止或等待完成",
                show_alert=True,
            )
            return

        if not query.message:
            await query.answer("无法获取消息上下文，请重试", show_alert=True)
            return

        if not isinstance(query.message, Message):
            await query.answer("消息已不可访问，请重新发起任务", show_alert=True)
            return

        effective_chat = update.effective_chat
        if not effective_chat:
            await query.answer("无法获取会话信息，请重试", show_alert=True)
            return

        task_id = secrets.token_hex(6)
        running_task = RunningStickerPackTask(
            task_id=task_id,
            telegram_user_id=request.telegram_user_id,
            source_user_id=request.source_user_id,
            set_name=request.set_name,
            origin_chat_id=effective_chat.id,
            origin_message_id=query.message.message_id,
        )
        effective_normalize: NormalizeHandler = on_normalize or _identity_normalize

        task_factory: Callable[[], Coroutine[Any, Any, None]] | None = None
        if mode == "feishu":
            task_factory = partial(
                _run_sticker_pack_task,
                context=context,
                request=request,
                running_task=running_task,
                on_asset=on_asset,
                on_pack_batch_marker=on_pack_batch_marker,
                running_pack_tasks=running_pack_tasks,
            )
        elif mode == "zip":
            task_factory = partial(
                _run_sticker_pack_task_zip,
                context=context,
                request=request,
                running_task=running_task,
                on_normalize=effective_normalize,
                running_pack_tasks=running_pack_tasks,
            )
        elif mode == "photos":
            task_factory = partial(
                _run_sticker_pack_task_photos,
                context=context,
                request=request,
                running_task=running_task,
                on_normalize=effective_normalize,
                running_pack_tasks=running_pack_tasks,
            )
        elif mode == "collect" and pack_library is not None:
            task_factory = partial(
                _run_pack_collect_task,
                context=context,
                running_task=running_task,
                pack_library=pack_library,
                running_pack_tasks=running_pack_tasks,
            )

        if task_factory is None:
            await query.edit_message_text("当前未启用表情包登记功能。")
            return

        mode_labels = {
            "feishu": "发送到飞书",
            "zip": "打包 ZIP",
            "photos": "发送图片组",
            "collect": "登记",
        }
        mode_label = mode_labels.get(mode, mode)

        pending_pack_requests.pop(token, None)
        started = await _start_pack_task(
            application=context.application,
            running_pack_tasks=running_pack_tasks,
            running_task=running_task,
            announce=partial(
                query.edit_message_text,
                text=(
                    f"开始{mode_label}：表情包《{request.set_name}》...\n"
                    f"每批 {PACK_BATCH_SIZE} 个并发处理。\n"
                    "可随时点击下方按钮停止任务。"
                ),
                reply_markup=_build_stop_keyboard(task_id),
            ),
            task_factory=task_factory,
        )
        if not started:
            # 恢复请求，允许用户直接重新点击按钮
            pending_pack_requests[token] = request

    async def handle_packs(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        del context
        if not update.message or not update.effective_user or pack_library is None:
            return
        try:
            packs = await pack_library.list_packs("telegram", str(update.effective_user.id))
            text, keyboard = _build_packs_overview(packs)
            await update.message.reply_text(text, reply_markup=keyboard)
        except Exception as exc:  # noqa: BLE001
            logger.exception("处理 Telegram /packs 失败: user=%s", update.effective_user.id)
            await update.message.reply_text(format_user_error("查询表情包失败", exc))

    async def handle_resync_pack_callback(
        update: Update, context: ContextTypes.DEFAULT_TYPE
    ) -> None:
        query = update.callback_query
        if not query or pack_library is None:
            return
        pack_id = _parse_resync_callback_data(query.data or "")
        effective_user = update.effective_user
        if pack_id is None or not effective_user:
            await query.answer()
            return

        telegram_user_id = str(effective_user.id)
        pack = await pack_library.get_pack("telegram", telegram_user_id, pack_id)
        if pack is None:
            await query.answer("该表情包不存在或不属于你", show_alert=True)
            return

        if _has_running_task_for_user(running_pack_tasks, telegram_user_id):
            await query.answer(
                "你当前已有一个整包任务在运行，请先停止或等待完成",
                show_alert=True,
            )
            return

        effective_chat = update.effective_chat
        if not effective_chat or not isinstance(query.message, Message):
            await query.answer("消息已不可访问，请重新执行 /packs", show_alert=True)
            return

        await query.answer()
        task_id = secrets.token_hex(6)
        running_task = RunningStickerPackTask(
            task_id=task_id,
            telegram_user_id=telegram_user_id,
            source_user_id=telegram_user_id,
            set_name=pack.set_name,
            origin_chat_id=effective_chat.id,
            origin_message_id=query.message.message_id,
        )
        await _start_pack_task(
            application=context.application,
            running_pack_tasks=running_pack_tasks,
            running_task=running_task,
            announce=partial(
                query.edit_message_text,
                text=(
                    f"开始重新同步：表情包《{pack.title or pack.set_name}》...\n"
                    "可随时点击下方按钮停止任务。"
                ),
                reply_markup=_build_stop_keyboard(task_id),
            ),
            task_factory=partial(
                _run_pack_collect_task,
                context=context,
                running_task=running_task,
                pack_library=pack_library,
                running_pack_tasks=running_pack_tasks,
            ),
        )

    async def handle_stop_pack_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        del context

        query = update.callback_query
        if not query:
            return

        data = query.data or ""
        if not data.startswith(STOP_PACK_CALLBACK_PREFIX):
            return

        task_id = data[len(STOP_PACK_CALLBACK_PREFIX) :]
        running_task = running_pack_tasks.get(task_id)
        if running_task is None:
            await query.answer("任务已结束或不存在", show_alert=True)
            return

        effective_user = update.effective_user
        if not effective_user or str(effective_user.id) != running_task.telegram_user_id:
            await query.answer("仅发起任务的用户可以停止", show_alert=True)
            return

        running_task.cancel_requested = True
        await query.answer("已请求停止，当前批次结束后会停止")

    async def handle_unknown_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        del context
        if not update.message or not update.message.text:
            return
        usage = build_telegram_usage_text(feishu_enabled, packs_enabled, web_bind_enabled)
        await update.message.reply_text(f"不支持的命令：{update.message.text}\n\n{usage}")

    async def handle_unsupported_message(
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        del context
        if not update.message:
            return

        _cleanup_pending_webhook_requests(pending_webhook_requests)

        if update.effective_user:
            telegram_user_id = str(update.effective_user.id)
            pending = pending_webhook_requests.get(telegram_user_id)
            if pending:
                if not update.message.text:
                    await update.message.reply_text(
                        "正在等待你输入飞书 Webhook 地址，请发送文本链接，或重新输入 /bind。"
                    )
                    return

                pending_webhook_requests.pop(telegram_user_id, None)
                try:
                    if on_bind_webhook is None:
                        await update.message.reply_text("当前未启用 webhook 绑定")
                        return
                    reply = await on_bind_webhook(telegram_user_id, update.message.text.strip())
                    await update.message.reply_text(reply)
                except Exception as exc:  # noqa: BLE001
                    logger.exception("处理 Telegram webhook 绑定失败")
                    await update.message.reply_text(format_user_error("绑定失败", exc))
                return

        await update.message.reply_text(
            "暂不支持该消息类型。\n\n"
            + build_telegram_usage_text(feishu_enabled, packs_enabled, web_bind_enabled)
        )

    message_filter = (
        filters.Sticker.ALL
        | filters.PHOTO
        | filters.ANIMATION
        | filters.VIDEO
        | filters.Document.IMAGE
        | filters.Document.VIDEO
    )

    unsupported_filter = ~message_filter & ~filters.COMMAND

    if feishu_enabled or web_bind_enabled:
        application.add_handler(CommandHandler("bind", handle_bind))
        application.add_handler(
            CallbackQueryHandler(
                handle_bind_mode_callback,
                pattern=rf"^{BIND_MODE_CALLBACK_PREFIX}",
            )
        )
    if pack_library is not None:
        application.add_handler(CommandHandler("packs", handle_packs))
        application.add_handler(
            CallbackQueryHandler(
                handle_resync_pack_callback,
                pattern=rf"^{RESYNC_PACK_CALLBACK_PREFIX}",
            )
        )
    application.add_handler(CommandHandler("help", handle_help))
    application.add_handler(CommandHandler("start", handle_help))
    application.add_handler(
        CallbackQueryHandler(
            handle_send_pack_callback,
            pattern=rf"^{PACK_CALLBACK_PREFIX}",
        )
    )
    application.add_handler(
        CallbackQueryHandler(
            handle_stop_pack_callback,
            pattern=rf"^{STOP_PACK_CALLBACK_PREFIX}",
        )
    )
    application.add_handler(MessageHandler(message_filter, handle_message))
    application.add_handler(MessageHandler(filters.COMMAND, handle_unknown_command))
    application.add_handler(MessageHandler(unsupported_filter, handle_unsupported_message))
    return application


async def _start_pack_task(
    application: Any,
    running_pack_tasks: dict[str, RunningStickerPackTask],
    running_task: RunningStickerPackTask,
    announce: Callable[[], Awaitable[object]],
    task_factory: Callable[[], Coroutine[Any, Any, None]],
) -> bool:
    """占用任务名额并启动后台任务；启动前任一步失败都会释放名额，避免用户被永久挡住。"""
    running_pack_tasks[running_task.task_id] = running_task
    try:
        await announce()
        application.create_task(task_factory())
    except Exception:  # noqa: BLE001
        running_pack_tasks.pop(running_task.task_id, None)
        logger.exception(
            "启动整包任务失败，已释放任务名额: task=%s user=%s set=%s",
            running_task.task_id,
            running_task.telegram_user_id,
            running_task.set_name,
        )
        return False
    return True


async def _run_sticker_pack_task(
    context: ContextTypes.DEFAULT_TYPE,
    request: PendingStickerPackRequest,
    running_task: RunningStickerPackTask,
    on_asset: AssetHandler,
    on_pack_batch_marker: PackBatchMarkerHandler | None,
    running_pack_tasks: dict[str, RunningStickerPackTask],
) -> None:
    bot = context.bot

    try:
        sticker_set = await bot.get_sticker_set(request.set_name)
        stickers = [
            sticker
            for sticker in sticker_set.stickers
            if sticker.file_unique_id != request.original_sticker_unique_id
        ]

        if not stickers:
            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text="该表情包没有额外表情可发送。",
                reply_markup=None,
            )
            return

        total = len(stickers)
        total_batches = ceil(total / PACK_BATCH_SIZE)
        sent = 0
        failed = 0

        logger.info(
            "开始整包发送任务: task=%s user=%s set=%s total=%s",
            running_task.task_id,
            running_task.telegram_user_id,
            request.set_name,
            total,
        )

        for batch_index in range(total_batches):
            if running_task.cancel_requested:
                break

            start = batch_index * PACK_BATCH_SIZE
            end = min(start + PACK_BATCH_SIZE, total)
            batch = stickers[start:end]

            if on_pack_batch_marker:
                await on_pack_batch_marker(
                    request.source_user_id,
                    batch_index + 1,
                    total_batches,
                    start + 1,
                    end,
                    request.set_name,
                )

            batch_sent, batch_failed = await _send_batch_concurrently(
                batch=batch,
                bot=bot,
                source_user_id=request.source_user_id,
                file_prefix=f"pack_{_safe_pack_name(request.set_name)}",
                on_asset=on_asset,
                set_name=request.set_name,
            )
            sent += batch_sent
            failed += batch_failed

            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text=(
                    f"正在发送表情包《{request.set_name}》\n"
                    f"批次: {batch_index + 1}/{total_batches}\n"
                    f"进度: 成功 {sent} / 失败 {failed} / 总计 {total}"
                ),
                reply_markup=(
                    None
                    if running_task.cancel_requested
                    else _build_stop_keyboard(running_task.task_id)
                ),
            )

        if running_task.cancel_requested:
            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text=(
                    f"已停止发送表情包《{request.set_name}》\n"
                    f"已完成: 成功 {sent} / 失败 {failed} / 总计 {total}"
                ),
                reply_markup=None,
            )
            logger.info("整包发送任务已停止: task=%s", running_task.task_id)
            return

        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=(
                f"表情包《{request.set_name}》发送完成\n"
                f"成功: {sent}，失败: {failed}，总计: {total}"
            ),
            reply_markup=None,
        )
        logger.info(
            "整包发送任务完成: task=%s sent=%s failed=%s",
            running_task.task_id,
            sent,
            failed,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("发送整个表情包失败: task=%s", running_task.task_id)
        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=format_user_error("发送整个表情包失败", exc),
            reply_markup=None,
        )
    finally:
        running_pack_tasks.pop(running_task.task_id, None)


async def _send_batch_concurrently(
    batch: list[Sticker],
    bot: Bot,
    source_user_id: str,
    file_prefix: str,
    on_asset: AssetHandler,
    set_name: str,
) -> tuple[int, int]:
    async def _send_single(sticker: Sticker) -> bool:
        try:
            asset = await _build_sticker_asset(
                sticker=sticker,
                bot=bot,
                source_user_id=source_user_id,
                file_prefix=file_prefix,
            )
            await on_asset(asset)
            return True
        except Exception:  # noqa: BLE001
            logger.exception(
                "发送表情包子项失败: set=%s user=%s sticker=%s",
                set_name,
                source_user_id,
                sticker.file_unique_id,
            )
            return False

    results = await asyncio.gather(*[_send_single(sticker) for sticker in batch])
    sent = sum(1 for ok in results if ok)
    failed = len(results) - sent
    return sent, failed


def _has_running_task_for_user(
    running_pack_tasks: dict[str, RunningStickerPackTask],
    telegram_user_id: str,
) -> bool:
    return any(task.telegram_user_id == telegram_user_id for task in running_pack_tasks.values())


async def _edit_task_message(
    bot: Bot,
    running_task: RunningStickerPackTask,
    text: str,
    reply_markup: InlineKeyboardMarkup | None,
) -> None:
    await bot.edit_message_text(
        chat_id=running_task.origin_chat_id,
        message_id=running_task.origin_message_id,
        text=text,
        reply_markup=reply_markup,
    )


def _build_stop_keyboard(task_id: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [
                InlineKeyboardButton(
                    text="停止发送",
                    callback_data=f"{STOP_PACK_CALLBACK_PREFIX}{task_id}",
                )
            ]
        ]
    )


def _build_bind_mode_keyboard(telegram_user_id: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [
                InlineKeyboardButton(
                    text="飞书机器人",
                    callback_data=f"{BIND_MODE_CALLBACK_PREFIX}bot:{telegram_user_id}",
                ),
                InlineKeyboardButton(
                    text="飞书 Webhook",
                    callback_data=f"{BIND_MODE_CALLBACK_PREFIX}webhook:{telegram_user_id}",
                ),
            ]
        ]
    )


async def _offer_send_pack_button(
    message: Message,
    context: ContextTypes.DEFAULT_TYPE,
    effective_user_id: str,
    pending_pack_requests: dict[str, PendingStickerPackRequest],
    feishu_enabled: bool = True,
    pack_library: PackLibrary | None = None,
    notice: str | None = None,
) -> bool:
    """回复整包获取方式按钮；返回是否已发出该消息（notice 会附在消息开头）。"""
    sticker = message.sticker
    if not sticker:
        return False

    set_name = sticker.set_name
    if not set_name:
        logger.info("当前贴纸不属于可枚举表情包，跳过整包提示")
        return False

    try:
        sticker_set = await context.bot.get_sticker_set(set_name)
    except Exception:  # noqa: BLE001
        logger.exception("获取贴纸包失败: set_name=%s", set_name)
        return False

    total = len(sticker_set.stickers)
    remaining = max(total - 1, 0)
    # 单张贴纸的包没有「剩余」可发，但仍可登记
    if remaining == 0 and pack_library is None:
        return False

    token = secrets.token_hex(6)
    pending_pack_requests[token] = PendingStickerPackRequest(
        telegram_user_id=effective_user_id,
        source_user_id=effective_user_id,
        set_name=set_name,
        original_sticker_unique_id=sticker.file_unique_id,
        total_count=total,
        created_at=int(time.time()),
    )

    buttons: list[list[InlineKeyboardButton]] = [
        [
            InlineKeyboardButton(
                text=f"📦 下载 ZIP 包（全部 {total} 个）",
                callback_data=f"{PACK_CALLBACK_PREFIX}zip:{token}",
            )
        ],
        [
            InlineKeyboardButton(
                text=f"🖼 Telegram 图片组（全部 {total} 个）",
                callback_data=f"{PACK_CALLBACK_PREFIX}photos:{token}",
            )
        ],
    ]
    if pack_library is not None:
        registered: PackSummary | None = None
        try:
            registered = await pack_library.find_pack_by_set_name(
                "telegram", effective_user_id, set_name
            )
        except Exception:  # noqa: BLE001
            logger.exception("查询已登记表情包失败: user=%s set=%s", effective_user_id, set_name)
        collect_label = (
            f"🔄 重新同步已登记的表情包（全部 {total} 个）"
            if registered
            else f"⭐ 登记整个表情包（全部 {total} 个）"
        )
        buttons.append(
            [
                InlineKeyboardButton(
                    text=collect_label,
                    callback_data=f"{PACK_CALLBACK_PREFIX}collect:{token}",
                )
            ]
        )
    if feishu_enabled and remaining > 0:
        buttons.append(
            [
                InlineKeyboardButton(
                    text=f"📤 发送到飞书（剩余 {remaining} 个）",
                    callback_data=f"{PACK_CALLBACK_PREFIX}feishu:{token}",
                )
            ]
        )

    text = f"表情包《{set_name}》共 {total} 个表情，请选择整包获取方式："
    if notice:
        text = f"{notice}\n\n{text}"
    await message.reply_text(text, reply_markup=InlineKeyboardMarkup(buttons))

    logger.info(
        "已创建整包发送请求: token=%s user=%s set=%s total=%s",
        token,
        effective_user_id,
        set_name,
        total,
    )
    return True


def _format_relay_failure(exc: BaseException, pack_offer: bool = False) -> str:
    """单张转发飞书失败的独立提示：与 Telegram 侧整包收录区分，不再误报通用错误。"""
    reason = (
        str(exc)
        if isinstance(exc, UserFacingError) and str(exc)
        else "飞书暂时无法接收，请稍后重新发送该贴纸重试"
    )
    text = f"⚠️ 转发到飞书失败：{reason}"
    if pack_offer:
        text += (
            "\n整包登记不受影响：点击下方「登记整个表情包」即可保存到 StickerHub 并在 Web 控制台查看；"
            "飞书恢复后在 /packs 重新同步即可补传。"
        )
    return text


async def _send_single_sticker_reply(
    message: Message,
    normalized: StickerAsset,
) -> None:
    """在 Telegram 回复归一化后的原始图片/动图，方便用户直接保存或添加到手机相册。"""
    if normalized.is_animated:
        await message.reply_document(
            document=normalized.content,
            filename=normalized.file_name,
            caption="已转换为动图源文件，可直接下载保存",
        )
    else:
        try:
            await message.reply_photo(
                photo=normalized.content,
                filename=normalized.file_name,
                caption="已转换为原始图片，长按可保存",
            )
        except Exception:  # noqa: BLE001
            await message.reply_document(
                document=normalized.content,
                filename=normalized.file_name,
                caption="已转换为原始图片，可直接下载保存",
            )


async def _extract_asset(
    message: Message,
    context: ContextTypes.DEFAULT_TYPE,
) -> StickerAsset | None:
    bot = context.bot
    source_user_id = str(message.from_user.id) if message.from_user else ""

    if message.sticker:
        return await _build_sticker_asset(
            sticker=message.sticker,
            bot=bot,
            source_user_id=source_user_id,
            file_prefix="sticker",
        )

    if message.photo:
        largest = message.photo[-1]
        tg_file = await bot.get_file(largest.file_id)
        content = bytes(await tg_file.download_as_bytearray())
        return StickerAsset(
            source_platform="telegram",
            source_user_id=source_user_id,
            media_kind="image",
            mime_type="image/jpeg",
            file_name=f"photo_{largest.file_unique_id}.jpg",
            content=content,
            is_animated=False,
        )

    if message.animation:
        animation = message.animation
        tg_file = await bot.get_file(animation.file_id)
        content = bytes(await tg_file.download_as_bytearray())
        mime = animation.mime_type or "video/mp4"
        extension = _extension_from_mime(mime)
        return StickerAsset(
            source_platform="telegram",
            source_user_id=source_user_id,
            media_kind="gif" if mime == "image/gif" else "video",
            mime_type=mime,
            file_name=animation.file_name or f"animation_{animation.file_unique_id}{extension}",
            content=content,
            is_animated=True,
        )

    if message.video:
        video = message.video
        tg_file = await bot.get_file(video.file_id)
        content = bytes(await tg_file.download_as_bytearray())
        mime = video.mime_type or "video/mp4"
        extension = _extension_from_mime(mime)
        return StickerAsset(
            source_platform="telegram",
            source_user_id=source_user_id,
            media_kind="video",
            mime_type=mime,
            file_name=video.file_name or f"video_{video.file_unique_id}{extension}",
            content=content,
            is_animated=True,
        )

    if message.document:
        doc = message.document
        if not doc.mime_type:
            return None

        mime = doc.mime_type
        if not (mime.startswith("image/") or mime.startswith("video/")):
            return None

        tg_file = await bot.get_file(doc.file_id)
        content = bytes(await tg_file.download_as_bytearray())
        media_kind = (
            "video" if mime.startswith("video/") else ("gif" if mime == "image/gif" else "image")
        )
        extension = _extension_from_mime(mime)
        name = doc.file_name or f"doc_{doc.file_unique_id}{extension}"

        return StickerAsset(
            source_platform="telegram",
            source_user_id=source_user_id,
            media_kind=media_kind,
            mime_type=mime,
            file_name=name,
            content=content,
            is_animated=media_kind in {"video", "gif"},
        )

    return None


async def _build_sticker_asset(
    sticker: Sticker,
    bot: Bot,
    source_user_id: str,
    file_prefix: str,
) -> StickerAsset:
    tg_file = await bot.get_file(sticker.file_id)
    content = bytes(await tg_file.download_as_bytearray())
    mime = _detect_sticker_mime(sticker)
    extension = _extension_from_mime(mime)

    return StickerAsset(
        source_platform="telegram",
        source_user_id=source_user_id,
        media_kind="sticker",
        mime_type=mime,
        file_name=f"{file_prefix}_{sticker.file_unique_id}{extension}",
        content=content,
        is_animated=bool(sticker.is_animated or sticker.is_video),
    )


def _extension_from_mime(mime: str) -> str:
    mapping = {
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/png": ".png",
        "image/gif": ".gif",
        "image/webp": ".webp",
        "video/mp4": ".mp4",
        "video/webm": ".webm",
        "application/x-tgsticker": ".tgs",
    }
    return mapping.get(mime.lower(), ".bin")


def _detect_sticker_mime(sticker: Sticker) -> str:
    """
    PTB 的 Sticker 对象在不同版本中字段存在差异：
    - 新版本可能没有 sticker.mime_type
    - 需要根据 is_animated / is_video 推断真实格式
    """
    try:
        legacy_mime = sticker.mime_type  # type: ignore[attr-defined]
    except AttributeError:
        legacy_mime = None

    if isinstance(legacy_mime, str) and legacy_mime.strip():
        return legacy_mime.strip().lower()

    if sticker.is_video:
        return "video/webm"
    if sticker.is_animated:
        return "application/x-tgsticker"
    return "image/webp"


def _cleanup_pending_requests(pending_pack_requests: dict[str, PendingStickerPackRequest]) -> None:
    now = int(time.time())
    expired = [
        token
        for token, req in pending_pack_requests.items()
        if now - req.created_at > PACK_REQUEST_TTL_SECONDS
    ]
    for token in expired:
        pending_pack_requests.pop(token, None)


def _cleanup_pending_webhook_requests(
    pending_webhook_requests: dict[str, PendingWebhookBindRequest],
) -> None:
    now = int(time.time())
    expired_users = [
        user_id
        for user_id, req in pending_webhook_requests.items()
        if now - req.created_at > WEBHOOK_BIND_REQUEST_TTL_SECONDS
    ]
    for user_id in expired_users:
        pending_webhook_requests.pop(user_id, None)


def _safe_pack_name(set_name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", set_name)


def _parse_pack_callback_data(data: str) -> tuple[str, str] | None:
    """解析整包发送回调数据，返回 (mode, token) 或 None。"""
    if not data.startswith(PACK_CALLBACK_PREFIX):
        return None
    rest = data[len(PACK_CALLBACK_PREFIX) :]
    parts = rest.split(":", 1)
    if len(parts) != 2:
        return None
    mode, token = parts
    if mode not in PACK_MODES:
        return None
    return mode, token


def _parse_resync_callback_data(data: str) -> int | None:
    if not data.startswith(RESYNC_PACK_CALLBACK_PREFIX):
        return None
    raw = data[len(RESYNC_PACK_CALLBACK_PREFIX) :]
    if not raw.isdigit():
        return None
    return int(raw)


def _build_packs_overview(
    packs: list[PackSummary],
) -> tuple[str, InlineKeyboardMarkup | None]:
    if not packs:
        return "你还没有登记任何表情包。发送一个贴纸后点击「登记整个表情包」即可登记。", None

    status_labels = {
        "ok": "已同步",
        "partial": "部分失败",
        "cancelled": "已中断",
    }
    lines = [f"已登记 {len(packs)} 个表情包："]
    buttons: list[list[InlineKeyboardButton]] = []
    for index, pack in enumerate(packs[:PACKS_LIST_LIMIT], start=1):
        name = pack.display_name or pack.title or pack.set_name
        status = status_labels.get(pack.last_sync_status or "", "未同步")
        enabled = "" if pack.is_enabled else "（已停用）"
        lines.append(f"{index}. {name}：{pack.item_count} 个，{status}{enabled}")
        buttons.append(
            [
                InlineKeyboardButton(
                    text=f"🔄 重新同步 {name}"[:60],
                    callback_data=f"{RESYNC_PACK_CALLBACK_PREFIX}{pack.pack_id}",
                )
            ]
        )
    if len(packs) > PACKS_LIST_LIMIT:
        lines.append(f"……仅显示前 {PACKS_LIST_LIMIT} 个")
    return "\n".join(lines), InlineKeyboardMarkup(buttons)


def _build_remote_pack(sticker_set: StickerSet, bot: Bot, source_user_id: str) -> RemoteStickerPack:
    set_name = sticker_set.name
    file_prefix = f"pack_{_safe_pack_name(set_name)}"

    def _fetcher(sticker: Sticker) -> Callable[[], Awaitable[StickerAsset]]:
        async def _fetch() -> StickerAsset:
            return await _build_sticker_asset(
                sticker=sticker,
                bot=bot,
                source_user_id=source_user_id,
                file_prefix=file_prefix,
            )

        return _fetch

    stickers = [
        RemoteSticker(
            file_unique_id=sticker.file_unique_id,
            file_id=sticker.file_id,
            emoji=sticker.emoji or "",
            width=int(sticker.width),
            height=int(sticker.height),
            is_animated=bool(sticker.is_animated or sticker.is_video),
            fetch=_fetcher(sticker),
        )
        for sticker in sticker_set.stickers
    ]
    return RemoteStickerPack(
        set_name=set_name,
        title=sticker_set.title or set_name,
        stickers=stickers,
    )


class TelegramPackSource:
    """按贴纸包名从 Telegram 拉取整包快照，供 Web 控制台触发重新同步。"""

    def __init__(self, bot: Bot) -> None:
        self._bot = bot

    async def fetch_pack(self, set_name: str) -> RemoteStickerPack:
        sticker_set = await self._bot.get_sticker_set(set_name)
        return _build_remote_pack(sticker_set, self._bot, source_user_id="web")


def _format_collect_result(result: PackSyncResult) -> str:
    action = "登记" if result.created else "重新同步"
    head = (
        f"已停止{action}表情包《{result.title}》"
        if result.cancelled
        else f"表情包《{result.title}》{action}完成"
    )
    lines = [
        head,
        (
            f"新增 {result.added}，更新 {result.updated}，未变化 {result.unchanged}，"
            f"移除 {result.removed}，失败 {result.failed}，总计 {result.total}"
        ),
    ]
    if result.upload_failed:
        lines.append(
            f"飞书图片缓存失败 {result.upload_failed} 个（素材已保存，可在 Web 控制台查看），"
            "飞书恢复后可通过 /packs 重新同步补传"
        )
    return "\n".join(lines)


async def _run_pack_collect_task(
    context: ContextTypes.DEFAULT_TYPE,
    running_task: RunningStickerPackTask,
    pack_library: PackLibrary,
    running_pack_tasks: dict[str, RunningStickerPackTask],
) -> None:
    """整包登记/重新同步任务：拉取贴纸包，交由 PackLibrary 落盘与入库。"""
    bot = context.bot

    async def _on_progress(progress: PackSyncProgress) -> None:
        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=(
                f"正在登记表情包《{running_task.set_name}》\n"
                f"批次: {progress.batch_no}/{progress.total_batches}\n"
                f"进度: {progress.processed}/{progress.total}"
            ),
            reply_markup=(
                None
                if running_task.cancel_requested
                else _build_stop_keyboard(running_task.task_id)
            ),
        )

    try:
        sticker_set = await bot.get_sticker_set(running_task.set_name)
        remote = _build_remote_pack(sticker_set, bot, running_task.source_user_id)
        logger.info(
            "开始整包登记任务: task=%s user=%s set=%s total=%s",
            running_task.task_id,
            running_task.telegram_user_id,
            running_task.set_name,
            len(remote.stickers),
        )
        result = await pack_library.sync_pack(
            "telegram",
            running_task.source_user_id,
            remote,
            on_progress=_on_progress,
            should_cancel=lambda: running_task.cancel_requested,
        )
        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=_format_collect_result(result),
            reply_markup=None,
        )
        logger.info(
            "整包登记任务结束: task=%s status=%s",
            running_task.task_id,
            result.status,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("登记整个表情包失败: task=%s", running_task.task_id)
        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=format_user_error("登记整个表情包失败", exc),
            reply_markup=None,
        )
    finally:
        running_pack_tasks.pop(running_task.task_id, None)


def _parse_bind_mode_callback_data(data: str) -> tuple[str, str] | None:
    if not data.startswith(BIND_MODE_CALLBACK_PREFIX):
        return None
    rest = data[len(BIND_MODE_CALLBACK_PREFIX) :]
    parts = rest.split(":", 1)
    if len(parts) != 2:
        return None
    mode, telegram_user_id = parts
    if mode not in {"bot", "webhook"}:
        return None
    if not telegram_user_id:
        return None
    return mode, telegram_user_id


async def _identity_normalize(asset: StickerAsset) -> StickerAsset:
    """无操作归一化器，原样返回素材。"""
    return asset


async def _download_and_normalize_batch(
    batch: list[Sticker],
    bot: Bot,
    source_user_id: str,
    file_prefix: str,
    on_normalize: NormalizeHandler,
    set_name: str,
) -> tuple[list[StickerAsset], int]:
    """下载并归一化一批贴纸，返回 (成功素材列表, 失败数)。"""

    async def _process(sticker: Sticker) -> StickerAsset | None:
        try:
            asset = await _build_sticker_asset(
                sticker=sticker,
                bot=bot,
                source_user_id=source_user_id,
                file_prefix=file_prefix,
            )
            return await on_normalize(asset)
        except Exception:  # noqa: BLE001
            logger.exception(
                "下载/归一化表情失败: set=%s sticker=%s",
                set_name,
                sticker.file_unique_id,
            )
            return None

    results = await asyncio.gather(*[_process(s) for s in batch])
    assets = [r for r in results if r is not None]
    failed = len(results) - len(assets)
    return assets, failed


async def _run_sticker_pack_task_zip(
    context: ContextTypes.DEFAULT_TYPE,
    request: PendingStickerPackRequest,
    running_task: RunningStickerPackTask,
    on_normalize: NormalizeHandler,
    running_pack_tasks: dict[str, RunningStickerPackTask],
) -> None:
    """整包打包为 ZIP 任务：下载、归一化后打包为 ZIP 发送到 Telegram。"""
    bot = context.bot

    try:
        sticker_set = await bot.get_sticker_set(request.set_name)
        stickers = list(sticker_set.stickers)

        if not stickers:
            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text="该表情包没有表情可打包。",
                reply_markup=None,
            )
            return

        total = len(stickers)
        total_batches = ceil(total / PACK_BATCH_SIZE)
        collected: list[StickerAsset] = []
        failed = 0

        logger.info(
            "开始 ZIP 打包任务: task=%s user=%s set=%s total=%s",
            running_task.task_id,
            running_task.telegram_user_id,
            request.set_name,
            total,
        )

        for batch_index in range(total_batches):
            if running_task.cancel_requested:
                break

            start = batch_index * PACK_BATCH_SIZE
            end = min(start + PACK_BATCH_SIZE, total)
            batch = stickers[start:end]

            assets, batch_failed = await _download_and_normalize_batch(
                batch=batch,
                bot=bot,
                source_user_id=request.source_user_id,
                file_prefix=f"pack_{_safe_pack_name(request.set_name)}",
                on_normalize=on_normalize,
                set_name=request.set_name,
            )
            collected.extend(assets)
            failed += batch_failed

            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text=(
                    f"正在打包表情包《{request.set_name}》\n"
                    f"批次: {batch_index + 1}/{total_batches}\n"
                    f"进度: 成功 {len(collected)} / 失败 {failed} / 总计 {total}"
                ),
                reply_markup=(
                    None
                    if running_task.cancel_requested
                    else _build_stop_keyboard(running_task.task_id)
                ),
            )

        if running_task.cancel_requested:
            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text=(
                    f"已停止打包表情包《{request.set_name}》\n"
                    f"已完成: 成功 {len(collected)} / 失败 {failed} / 总计 {total}"
                ),
                reply_markup=None,
            )
            logger.info("ZIP 打包任务已停止: task=%s", running_task.task_id)
            return

        zip_buffer = io.BytesIO()
        with zipfile.ZipFile(zip_buffer, "w", zipfile.ZIP_DEFLATED) as zf:
            seen_names: set[str] = set()
            for asset in collected:
                name = _deduplicate_filename(asset.file_name, seen_names)
                seen_names.add(name)
                zf.writestr(name, asset.content)

        zip_buffer.seek(0)
        zip_filename = f"{_safe_pack_name(request.set_name)}.zip"

        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text="正在发送 ZIP 文件...",
            reply_markup=None,
        )

        await bot.send_document(
            chat_id=running_task.origin_chat_id,
            document=zip_buffer,
            filename=zip_filename,
            caption=f"表情包《{request.set_name}》（共 {len(collected)} 个）",
        )

        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=(
                f"表情包《{request.set_name}》ZIP 打包完成\n"
                f"成功: {len(collected)}，失败: {failed}，总计: {total}"
            ),
            reply_markup=None,
        )
        logger.info(
            "ZIP 打包任务完成: task=%s collected=%s failed=%s",
            running_task.task_id,
            len(collected),
            failed,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("打包整个表情包失败: task=%s", running_task.task_id)
        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=format_user_error("打包整个表情包失败", exc),
            reply_markup=None,
        )
    finally:
        running_pack_tasks.pop(running_task.task_id, None)


async def _run_sticker_pack_task_photos(
    context: ContextTypes.DEFAULT_TYPE,
    request: PendingStickerPackRequest,
    running_task: RunningStickerPackTask,
    on_normalize: NormalizeHandler,
    running_pack_tasks: dict[str, RunningStickerPackTask],
) -> None:
    """整包以图片组形式发送到 Telegram 聊天。"""
    bot = context.bot

    try:
        sticker_set = await bot.get_sticker_set(request.set_name)
        stickers = list(sticker_set.stickers)

        if not stickers:
            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text="该表情包没有表情可发送。",
                reply_markup=None,
            )
            return

        total = len(stickers)
        total_batches = ceil(total / PACK_BATCH_SIZE)
        sent = 0
        failed = 0

        logger.info(
            "开始图片组发送任务: task=%s user=%s set=%s total=%s",
            running_task.task_id,
            running_task.telegram_user_id,
            request.set_name,
            total,
        )

        for batch_index in range(total_batches):
            if running_task.cancel_requested:
                break

            start = batch_index * PACK_BATCH_SIZE
            end = min(start + PACK_BATCH_SIZE, total)
            batch = stickers[start:end]

            assets, batch_failed = await _download_and_normalize_batch(
                batch=batch,
                bot=bot,
                source_user_id=request.source_user_id,
                file_prefix=f"pack_{_safe_pack_name(request.set_name)}",
                on_normalize=on_normalize,
                set_name=request.set_name,
            )
            failed += batch_failed

            if assets:
                batch_sent, batch_send_failed = await _send_telegram_media_group_safe(
                    bot=bot,
                    chat_id=running_task.origin_chat_id,
                    assets=assets,
                )
                sent += batch_sent
                failed += batch_send_failed

            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text=(
                    f"正在发送图片组《{request.set_name}》\n"
                    f"批次: {batch_index + 1}/{total_batches}\n"
                    f"进度: 成功 {sent} / 失败 {failed} / 总计 {total}"
                ),
                reply_markup=(
                    None
                    if running_task.cancel_requested
                    else _build_stop_keyboard(running_task.task_id)
                ),
            )

        if running_task.cancel_requested:
            await _edit_task_message(
                bot=bot,
                running_task=running_task,
                text=(
                    f"已停止发送图片组《{request.set_name}》\n"
                    f"已完成: 成功 {sent} / 失败 {failed} / 总计 {total}"
                ),
                reply_markup=None,
            )
            logger.info("图片组发送任务已停止: task=%s", running_task.task_id)
            return

        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=(
                f"图片组《{request.set_name}》发送完成\n"
                f"成功: {sent}，失败: {failed}，总计: {total}"
            ),
            reply_markup=None,
        )
        logger.info(
            "图片组发送任务完成: task=%s sent=%s failed=%s",
            running_task.task_id,
            sent,
            failed,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("发送图片组失败: task=%s", running_task.task_id)
        await _edit_task_message(
            bot=bot,
            running_task=running_task,
            text=format_user_error("发送图片组失败", exc),
            reply_markup=None,
        )
    finally:
        running_pack_tasks.pop(running_task.task_id, None)


async def _send_telegram_media_group_safe(
    bot: Bot,
    chat_id: int,
    assets: list[StickerAsset],
) -> tuple[int, int]:
    """以 Telegram 图片组形式发送素材，失败时回退到逐个发送。返回 (成功数, 失败数)。"""
    try:
        media = [InputMediaPhoto(media=asset.content, filename=asset.file_name) for asset in assets]
        await bot.send_media_group(chat_id=chat_id, media=media)
        return len(assets), 0
    except Exception:  # noqa: BLE001
        logger.warning(
            "图片组批量发送失败，回退到逐个发送: chat_id=%s count=%s",
            chat_id,
            len(assets),
        )
        sent = 0
        failed = 0
        for asset in assets:
            try:
                await bot.send_photo(
                    chat_id=chat_id,
                    photo=asset.content,
                    filename=asset.file_name,
                )
                sent += 1
            except Exception:  # noqa: BLE001
                try:
                    await bot.send_document(
                        chat_id=chat_id,
                        document=asset.content,
                        filename=asset.file_name,
                    )
                    sent += 1
                except Exception:  # noqa: BLE001
                    logger.exception("发送单张图片也失败: file=%s", asset.file_name)
                    failed += 1
        return sent, failed


def _deduplicate_filename(name: str, seen: set[str]) -> str:
    """处理 ZIP 内文件名冲突。"""
    if name not in seen:
        return name
    dot_pos = name.rfind(".")
    if dot_pos > 0:
        stem, suffix = name[:dot_pos], name[dot_pos:]
    else:
        stem, suffix = name, ""
    counter = 1
    while True:
        candidate = f"{stem}_{counter}{suffix}"
        if candidate not in seen:
            return candidate
        counter += 1
