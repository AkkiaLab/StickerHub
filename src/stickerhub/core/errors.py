"""跨层共享的异常类型与面向终端用户的错误文案工具。"""

GENERIC_USER_ERROR_HINT = "服务暂时不可用，请稍后重试；如持续失败请联系管理员"


class UserFacingError(Exception):
    """消息内容可以直接展示给终端用户的异常。

    其他异常（第三方接口错误、解析错误、外部命令输出等）只写入日志，
    不直接回复给用户，避免泄露内部细节或展示不可读的底层报错。
    """


class PackBusyError(UserFacingError):
    """贴纸包正在同步或删除，当前操作需稍后重试。"""


def format_user_error(prefix: str, exc: BaseException) -> str:
    """把异常转换为可安全回复给终端用户的文案。"""
    if isinstance(exc, UserFacingError) and str(exc):
        return f"{prefix}: {exc}"
    return f"{prefix}: {GENERIC_USER_ERROR_HINT}"


class DiagnosticsTooLargeError(UserFacingError):
    """上传的诊断内容超过单条大小上限。"""


class DiagnosticsQuotaError(UserFacingError):
    """账号已保存的诊断条数达到上限。"""
