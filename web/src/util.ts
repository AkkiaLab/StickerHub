import { useEffect, useState } from "react";

/** 后端时间戳为 Unix 秒。 */
export function formatTime(seconds: number | null | undefined): string {
  if (!seconds) return "—";
  return new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false });
}

export const SYNC_STATUS_LABELS: Record<string, string> = {
  running: "同步中",
  ok: "已同步",
  partial: "部分失败",
  failed: "同步失败",
  cancelled: "已中断",
  interrupted: "已中断",
};

export function syncStatusLabel(status: string | null | undefined): string {
  return (status && SYNC_STATUS_LABELS[status]) || "未同步";
}

export function syncStatusTone(status: string | null | undefined): "ok" | "warn" | "busy" | "muted" {
  if (status === "ok") return "ok";
  if (status === "running") return "busy";
  if (status && status in SYNC_STATUS_LABELS) return "warn";
  return "muted";
}

/** 复制文本；非安全上下文（如本地 http 调试）时退回到 execCommand。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试兼容方案
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

/** 基于 location.hash 的极简路由，避免依赖后端 SPA 回退。 */
export function useHashRoute(): string {
  const read = () => window.location.hash.replace(/^#/, "") || "/";
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const handler = () => setRoute(read());
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, []);
  return route;
}

export function navigate(path: string): void {
  window.location.hash = path;
}

export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) {
    return list;
  }
  const next = list.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** 侧边栏注入脚本使用的配置片段；服务地址取当前访问地址，不在构建期写死。 */
export function buildSidebarConfig(origin: string, token: string | null): string {
  return JSON.stringify(
    {
      server: origin,
      syncToken: token ?? "<在此填入 Sync Token>",
    },
    null,
    2,
  );
}

// 与 lark_sidebar/install.sh 的校验一致：只允许 http(s)://ASCII 主机[:端口]，避免拼出含 shell 元字符的命令
const COMMAND_ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/;

export interface SidebarCommands {
  install: string;
  status: string;
  reinject: string;
  restore: string;
}

function maintenanceCommands(cli: string): Omit<SidebarCommands, "install"> {
  return { status: `${cli} status`, reinject: `${cli} reinject`, restore: `${cli} restore` };
}

function commandServer(origin: string): string | null {
  const server = origin.replace(/\/+$/, "");
  return COMMAND_ORIGIN_RE.test(server) ? server : null;
}

/** 一行安装（install.sh 解压到 ~/.stickerhub-lark/app/）及其维护命令；地址取当前访问地址，不适合拼命令时返回 null。 */
export function buildSidebarCommands(origin: string): SidebarCommands | null {
  const server = commandServer(origin);
  if (!server) return null;
  return {
    install: `curl -fsSL ${server}/api/lark-sidebar/install.sh | sh -s -- --server ${server}`,
    ...maintenanceCommands("python3 ~/.stickerhub-lark/app/stickerhub_lark.py"),
  };
}

/** 手动下载解压后的安装与维护命令：都在解压目录执行。地址不适合拼命令时省略 --server，改在侧边栏设置中填写。 */
export function buildManualSidebarCommands(origin: string, version: string): SidebarCommands {
  const server = commandServer(origin);
  const dir = `stickerhub-lark-sidebar-${version}`;
  const install = `python3 stickerhub_lark.py install${server ? ` --server ${server}` : ""}`;
  return {
    install: `tar -xzf ${dir}.tar.gz && cd ${dir} && ${install}`,
    ...maintenanceCommands("python3 stickerhub_lark.py"),
  };
}

export type PackKind = "static" | "animated" | "mixed" | "empty";

export function packKind(items: { is_animated: boolean }[]): PackKind {
  if (items.length === 0) return "empty";
  const animated = items.filter((item) => item.is_animated).length;
  if (animated === 0) return "static";
  if (animated === items.length) return "animated";
  return "mixed";
}

export const PACK_KIND_LABELS: Record<PackKind, string> = {
  static: "静态",
  animated: "动态",
  mixed: "动静混合",
  empty: "无贴纸",
};

/** 从 hash 路由（如 /device?code=ABCD-EFGH）中读取查询参数。 */
export function routeQuery(route: string, key: string): string {
  const index = route.indexOf("?");
  if (index < 0) return "";
  return new URLSearchParams(route.slice(index + 1)).get(key) ?? "";
}

export function routePath(route: string): string {
  const index = route.indexOf("?");
  return index < 0 ? route : route.slice(0, index);
}

/** 确认码统一显示为 XXXX-XXXX；只做展示与输入整理，合法性由后端判断。 */
export function formatUserCode(raw: string): string {
  const compact = raw.replace(/[\s-]/g, "").toUpperCase().slice(0, 8);
  return compact.length > 4 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : compact;
}

export function isCompleteUserCode(raw: string): boolean {
  return /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(formatUserCode(raw));
}
