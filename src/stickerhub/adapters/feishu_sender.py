import json
import logging
from typing import Literal

import httpx

from stickerhub.core.models import StickerAsset
from stickerhub.utils.url_masking import mask_url

logger = logging.getLogger(__name__)

# 错误信息中保留的响应体摘要最大长度，避免日志/异常信息过长
RESPONSE_BODY_SUMMARY_LIMIT = 200
# 飞书开放平台用于排查请求的响应头
TRACE_HEADERS = ("x-tt-logid", "x-request-id")


class FeishuAPIError(RuntimeError):
    """飞书接口返回非预期结果（HTTP 非 200、响应体非 JSON 或业务 code 非 0）。"""

    def __init__(
        self,
        action: str,
        status_code: int,
        detail: str,
        trace: dict[str, str] | None = None,
    ) -> None:
        self.action = action
        self.status_code = status_code
        self.detail = detail
        self.trace = trace or {}
        parts = [f"{action}失败: status={status_code}", detail]
        parts.extend(f"{key}={value}" for key, value in self.trace.items())
        super().__init__(" ".join(parts))


def _summarize_body(response: httpx.Response) -> str:
    text = response.text.strip()
    if not text:
        return "<empty>"
    if len(text) > RESPONSE_BODY_SUMMARY_LIMIT:
        return f"{text[:RESPONSE_BODY_SUMMARY_LIMIT]}...(truncated, {len(text)} chars)"
    return text


def _trace_headers(response: httpx.Response) -> dict[str, str]:
    return {key: response.headers[key] for key in TRACE_HEADERS if response.headers.get(key)}


def _try_parse_json(response: httpx.Response) -> dict[str, object] | None:
    try:
        payload = response.json()
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def _parse_openapi_response(response: httpx.Response, action: str) -> dict[str, object]:
    """解析飞书开放平台接口响应，非 200 / 非 JSON / code 非 0 时抛出 FeishuAPIError。"""
    payload = _try_parse_json(response)
    trace = _trace_headers(response)
    if response.status_code != 200:
        raise FeishuAPIError(
            action, response.status_code, f"body={_summarize_body(response)}", trace
        )
    if payload is None:
        raise FeishuAPIError(
            action,
            response.status_code,
            f"响应体不是 JSON 对象: body={_summarize_body(response)}",
            trace,
        )
    if payload.get("code") != 0:
        raise FeishuAPIError(
            action,
            response.status_code,
            f"code={payload.get('code')} msg={payload.get('msg')}",
            trace,
        )
    return payload


class FeishuSender:
    def __init__(
        self,
        app_id: str,
        app_secret: str,
    ) -> None:
        self._app_id = app_id
        self._app_secret = app_secret
        self._base_url = "https://open.feishu.cn/open-apis"

    async def send(
        self, asset: StickerAsset, target_mode: Literal["bot", "webhook"], target: str
    ) -> None:
        # 避免在日志中暴露 webhook URL 中的敏感 token
        safe_target = target if target_mode == "bot" else mask_url(target)
        logger.debug(
            "准备发送图片到飞书: mode=%s target=%s file=%s mime=%s size=%s",
            target_mode,
            safe_target,
            asset.file_name,
            asset.mime_type,
            len(asset.content),
        )
        async with httpx.AsyncClient(timeout=30.0) as client:
            token = await self._get_tenant_token(client)
            image_key = await self._upload_image(client, token, asset)
            if target_mode == "bot":
                await self._send_image_message(client, token, image_key, target)
                return
            if target_mode == "webhook":
                await self._send_webhook_image(client, image_key=image_key, webhook_url=target)
                return
            raise RuntimeError(f"不支持的飞书目标类型: {target_mode}")

    async def send_text(
        self,
        text: str,
        receive_id: str,
        receive_id_type: str = "open_id",
    ) -> None:
        logger.debug(
            "准备发送飞书文本: receive_id_type=%s receive_id=%s",
            receive_id_type,
            receive_id,
        )
        async with httpx.AsyncClient(timeout=30.0) as client:
            token = await self._get_tenant_token(client)
            response = await client.post(
                f"{self._base_url}/im/v1/messages",
                params={"receive_id_type": receive_id_type},
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                },
                json={
                    "receive_id": receive_id,
                    "msg_type": "text",
                    "content": json.dumps({"text": text}),
                },
            )
            _parse_openapi_response(response, "发送飞书文本消息")
            logger.info("飞书文本消息已发送: receive_id=%s", receive_id)

    async def send_webhook_text(self, text: str, webhook_url: str) -> None:
        async with httpx.AsyncClient(timeout=30.0) as client:
            await self._send_webhook_message(
                client,
                webhook_url=webhook_url,
                message={
                    "msg_type": "text",
                    "content": {"text": text},
                },
            )
        logger.info("飞书 webhook 文本消息已发送")

    async def _get_tenant_token(self, client: httpx.AsyncClient) -> str:
        response = await client.post(
            f"{self._base_url}/auth/v3/tenant_access_token/internal",
            json={
                "app_id": self._app_id,
                "app_secret": self._app_secret,
            },
        )
        payload = _parse_openapi_response(response, "获取飞书 tenant_access_token")
        token = payload.get("tenant_access_token")
        if not token:
            raise RuntimeError("飞书 tenant_access_token 为空")
        logger.debug("飞书 tenant_access_token 获取成功")
        return token

    async def _upload_image(
        self,
        client: httpx.AsyncClient,
        token: str,
        asset: StickerAsset,
    ) -> str:
        response = await client.post(
            f"{self._base_url}/im/v1/images",
            headers={"Authorization": f"Bearer {token}"},
            files={
                "image_type": (None, "message"),
                "image": (asset.file_name, asset.content, asset.mime_type),
            },
        )

        payload = _parse_openapi_response(response, "上传飞书图片")

        data = payload.get("data")
        image_key = data.get("image_key") if isinstance(data, dict) else None
        if not image_key:
            raise RuntimeError("飞书 image_key 为空")
        logger.debug("飞书图片上传成功: image_key=%s", image_key)
        return image_key

    async def _send_image_message(
        self,
        client: httpx.AsyncClient,
        token: str,
        image_key: str,
        receive_id: str,
    ) -> None:
        response = await client.post(
            f"{self._base_url}/im/v1/messages",
            params={"receive_id_type": "open_id"},
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            json={
                "receive_id": receive_id,
                "msg_type": "image",
                "content": json.dumps({"image_key": image_key}),
            },
        )
        _parse_openapi_response(response, "发送飞书消息")

        logger.info("素材已发送到飞书: receive_id=%s", receive_id)

    async def _send_webhook_image(
        self,
        client: httpx.AsyncClient,
        image_key: str,
        webhook_url: str,
    ) -> None:
        await self._send_webhook_message(
            client,
            webhook_url=webhook_url,
            message={
                "msg_type": "image",
                "content": {"image_key": image_key},
            },
        )
        logger.info("素材已发送到飞书 webhook")

    async def _send_webhook_message(
        self,
        client: httpx.AsyncClient,
        webhook_url: str,
        message: dict[str, object],
    ) -> None:
        response = await client.post(
            webhook_url,
            headers={"Content-Type": "application/json"},
            json=message,
        )
        action = "发送飞书 webhook 消息"
        if response.status_code != 200:
            raise FeishuAPIError(
                action,
                response.status_code,
                f"body={_summarize_body(response)}",
                _trace_headers(response),
            )

        # 与此前行为保持一致：HTTP 200 且响应体非 JSON 时视为发送成功
        payload = _try_parse_json(response) or {}
        status_code = payload.get("StatusCode")
        code = payload.get("code")
        status_ok = status_code in (None, 0, "0")
        code_ok = code in (None, 0, "0")
        if not status_ok or not code_ok:
            raise FeishuAPIError(
                action,
                response.status_code,
                f"StatusCode={status_code} code={code} msg={payload.get('msg')}",
                _trace_headers(response),
            )
