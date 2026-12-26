import asyncio

import httpx

from stickerhub.adapters.feishu_sender import (
    RESPONSE_BODY_SUMMARY_LIMIT,
    FeishuAPIError,
    FeishuSender,
)
from stickerhub.core.models import StickerAsset

# 以下均为虚构测试值
FAKE_LOG_ID = "fake-log-id-0001"
FAKE_REQUEST_ID = "fake-request-id-0001"


def _sender() -> FeishuSender:
    return FeishuSender(app_id="cli_fake_app_id", app_secret="fake_app_secret")


def _asset() -> StickerAsset:
    return StickerAsset(
        source_platform="telegram",
        source_user_id="1",
        media_kind="image",
        mime_type="image/png",
        file_name="a.png",
        content=b"fake-png",
    )


def _expect_api_error(func) -> FeishuAPIError:
    try:
        func()
    except FeishuAPIError as exc:
        return exc
    raise AssertionError("expected FeishuAPIError")


def _run(handler, call):
    async def _main():
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            return await call(client)

    return asyncio.run(_main())


def test_get_tenant_token_403_empty_body_raises_readable_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            403,
            content=b"",
            headers={
                "content-type": "text/plain; charset=utf-8",
                "x-tt-logid": FAKE_LOG_ID,
                "x-request-id": FAKE_REQUEST_ID,
            },
        )

    sender = _sender()
    err = _expect_api_error(
        lambda: _run(handler, sender._get_tenant_token)  # pylint: disable=protected-access
    )

    assert err.status_code == 403
    message = str(err)
    assert "获取飞书 tenant_access_token失败" in message
    assert "status=403" in message
    assert "body=<empty>" in message
    assert f"x-tt-logid={FAKE_LOG_ID}" in message
    assert f"x-request-id={FAKE_REQUEST_ID}" in message
    assert "Expecting value" not in message


def test_get_tenant_token_200_non_json_body_raises_readable_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"<html>gateway error</html>")

    err = _expect_api_error(
        lambda: _run(handler, _sender()._get_tenant_token)  # pylint: disable=protected-access
    )

    message = str(err)
    assert "响应体不是 JSON 对象" in message
    assert "<html>gateway error</html>" in message


def test_non_200_long_body_is_truncated() -> None:
    long_body = "x" * (RESPONSE_BODY_SUMMARY_LIMIT + 50)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(502, text=long_body)

    err = _expect_api_error(
        lambda: _run(handler, _sender()._get_tenant_token)  # pylint: disable=protected-access
    )

    message = str(err)
    assert long_body not in message
    assert f"truncated, {len(long_body)} chars" in message


def test_get_tenant_token_business_error_code() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"code": 10003, "msg": "invalid param"})

    err = _expect_api_error(
        lambda: _run(handler, _sender()._get_tenant_token)  # pylint: disable=protected-access
    )

    assert "code=10003 msg=invalid param" in str(err)


def test_get_tenant_token_success() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"code": 0, "tenant_access_token": "t-fake"})

    assert _run(handler, _sender()._get_tenant_token) == "t-fake"  # pylint: disable=W0212


def test_upload_image_non_json_raises_readable_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, content=b"internal error")

    sender = _sender()
    err = _expect_api_error(
        lambda: _run(
            handler,
            lambda client: sender._upload_image(  # pylint: disable=protected-access
                client, "t-fake", _asset()
            ),
        )
    )

    assert "上传飞书图片失败: status=500 body=internal error" in str(err)


def test_send_image_message_non_json_raises_readable_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, content=b"")

    sender = _sender()
    err = _expect_api_error(
        lambda: _run(
            handler,
            lambda client: sender._send_image_message(  # pylint: disable=protected-access
                client, "t-fake", "img_fake", "ou_fake"
            ),
        )
    )

    assert "发送飞书消息失败: status=403 body=<empty>" in str(err)


def test_send_text_non_json_raises_readable_error(monkeypatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/tenant_access_token/internal"):
            return httpx.Response(200, json={"code": 0, "tenant_access_token": "t-fake"})
        return httpx.Response(200, content=b"not json")

    original_client = httpx.AsyncClient

    def _client_factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return original_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", _client_factory)

    err = _expect_api_error(lambda: asyncio.run(_sender().send_text("hello", receive_id="ou_fake")))

    assert "发送飞书文本消息失败" in str(err)
    assert "响应体不是 JSON 对象: body=not json" in str(err)


def test_webhook_non_200_non_json_raises_readable_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, content=b"")

    sender = _sender()
    err = _expect_api_error(
        lambda: _run(
            handler,
            lambda client: sender._send_webhook_message(  # pylint: disable=protected-access
                client,
                webhook_url="https://open.feishu.cn/open-apis/bot/v2/hook/fake",
                message={"msg_type": "text", "content": {"text": "hi"}},
            ),
        )
    )

    message = str(err)
    assert "发送飞书 webhook 消息失败: status=403 body=<empty>" in message
    assert "/hook/fake" not in message


def test_webhook_business_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"code": 19021, "msg": "sign match fail"})

    sender = _sender()
    err = _expect_api_error(
        lambda: _run(
            handler,
            lambda client: sender._send_webhook_message(  # pylint: disable=protected-access
                client,
                webhook_url="https://open.feishu.cn/open-apis/bot/v2/hook/fake",
                message={"msg_type": "text", "content": {"text": "hi"}},
            ),
        )
    )

    assert "code=19021 msg=sign match fail" in str(err)


def test_webhook_200_non_json_is_treated_as_success() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"ok")

    sender = _sender()
    _run(
        handler,
        lambda client: sender._send_webhook_message(  # pylint: disable=protected-access
            client,
            webhook_url="https://open.feishu.cn/open-apis/bot/v2/hook/fake",
            message={"msg_type": "text", "content": {"text": "hi"}},
        ),
    )
