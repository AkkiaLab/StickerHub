#!/bin/sh
# StickerHub 飞书 macOS 侧边栏：下载、校验并安装（或更新）补丁包。
#
# 用法（在 Mac 本机终端执行，<后端地址> 为 StickerHub Web 控制台的访问地址）：
#   curl -fsSL <后端地址>/api/lark-sidebar/install.sh | sh -s -- --server <后端地址>
# --server 之后的参数原样传给 `stickerhub_lark.py install`（如 --app、--no-restart、--dry-run，
# 或 --watch 同时启用只读的飞书升级提醒）。
#
# 补丁包解压到 ~/.stickerhub-lark/app/，之后可直接执行：
#   python3 ~/.stickerhub-lark/app/stickerhub_lark.py reinject|restore|status
#   python3 ~/.stickerhub-lark/app/stickerhub_lark.py watch install|status|uninstall
set -eu
# 兼容 macOS /bin/sh（bash 3.2 POSIX 模式）：变量一律写成 ${NAME}，否则紧跟的中文等多字节字符
# 会被当作变量名的一部分（如 "v$VERSION…" 报 unbound variable）；也不在 $(...) 中使用 heredoc。

SERVER=""
if [ "${1:-}" = "--server" ] && [ $# -ge 2 ]; then
  SERVER=$2
  shift 2
fi
SERVER=${SERVER%/}

die() {
  echo "错误：$*" >&2
  exit 1
}

[ -n "${SERVER}" ] || die "缺少 --server <后端地址>，例如：sh -s -- --server https://sticker.example.com"
# 只接受 http(s)://主机[:端口]，不带路径、参数或账号信息；grep 按行匹配，先拒绝含换行的值
case "${SERVER}" in
  *'
'*) die "后端地址不能包含换行" ;;
esac
# 只接受 http(s)://主机[:端口]，不带路径、参数或账号信息
if ! printf '%s\n' "${SERVER}" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$'; then
  die "后端地址只填协议与主机（可带端口）：${SERVER}"
fi
[ "$(uname -s)" = "Darwin" ] || die "飞书侧边栏补丁只支持 macOS"
command -v python3 >/dev/null 2>&1 || die "需要 python3（可执行 xcode-select --install 安装）"
command -v curl >/dev/null 2>&1 || die "需要 curl"

ROOT="${HOME}/.stickerhub-lark"
DEST="${ROOT}/app"
mkdir -p "${ROOT}"
chmod 700 "${ROOT}"
WORK=$(mktemp -d "${ROOT}/.download.XXXXXX")
trap 'rm -rf "${WORK}"' EXIT
trap 'exit 130' INT TERM

echo "从 ${SERVER} 获取补丁版本信息…"
curl -fsSL --proto '=https,http' "${SERVER}/api/lark-sidebar" -o "${WORK}/manifest.json" \
  || die "无法获取补丁版本信息，请确认后端地址正确且已内置补丁包"

# 只取需要的字段并校验格式，避免把服务端返回的任意内容带入后续命令
META=$(python3 -c '
import json, re, sys
with open(sys.argv[1], encoding="utf-8") as f:
    m = json.load(f)
version, sha = str(m.get("version", "")), str(m.get("sha256", "")).lower()
if not re.fullmatch(r"\d+\.\d+\.\d+", version) or not re.fullmatch(r"[0-9a-f]{64}", sha):
    sys.exit("补丁版本信息格式无效")
print(version, sha)
' "${WORK}/manifest.json") || die "补丁版本信息格式无效"
VERSION=${META% *}
SHA=${META#* }

echo "下载补丁包 v${VERSION}…"
curl -fsSL --proto '=https,http' "${SERVER}/api/lark-sidebar/download" -o "${WORK}/bundle.tar.gz" \
  || die "下载补丁包失败"
GOT=$(shasum -a 256 "${WORK}/bundle.tar.gz" | cut -d' ' -f1)
[ "${GOT}" = "${SHA}" ] || die "补丁包校验失败（${GOT} != ${SHA}），已中止"

mkdir "${WORK}/x"
tar -xzf "${WORK}/bundle.tar.gz" -C "${WORK}/x"
SRC="${WORK}/x/stickerhub-lark-sidebar-${VERSION}"
[ -f "${SRC}/stickerhub_lark.py" ] && [ -f "${SRC}/sidebar.js" ] || die "补丁包内容不完整，已中止"

# 原子替换：先放到旁边，再整体换入，失败时保留旧版本
rm -rf "${DEST}.new" "${DEST}.old"
mv "${SRC}" "${DEST}.new"
if [ -d "${DEST}" ]; then mv "${DEST}" "${DEST}.old"; fi
mv "${DEST}.new" "${DEST}"
rm -rf "${DEST}.old"
echo "补丁包 v${VERSION}（sha256 ${SHA}）已解压到 ${DEST}"

python3 "${DEST}/stickerhub_lark.py" install --server "${SERVER}" "$@"
