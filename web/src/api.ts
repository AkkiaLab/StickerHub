// StickerHub Web 控制台 API 客户端。
// 与后端同源部署：所有请求使用相对路径与会话 Cookie，写请求由浏览器自动携带 Origin 头，
// 满足后端的同源来源校验；不在前端保存任何会话或令牌。

export interface User {
  id: number;
  username: string;
  role: string;
}

export interface Meta {
  registration_enabled: boolean;
  telegram_resync_available: boolean;
}

export interface TelegramBinding {
  bound: boolean;
  user_id: string | null;
}

export interface Me {
  user: User;
  telegram: TelegramBinding;
}

export type SyncStatus =
  | "running"
  | "ok"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted"
  | null;

export interface PackSummary {
  id: number;
  set_name: string;
  title: string | null;
  display_name: string | null;
  name: string;
  item_count: number;
  is_enabled: boolean;
  sort_order: number;
  last_sync_status: SyncStatus | string;
  last_synced_at: number | null;
  cover_url: string | null;
}

export interface PackItem {
  id: number;
  emoji: string | null;
  position: number;
  mime_type: string | null;
  width: number | null;
  height: number | null;
  is_animated: boolean;
  feishu_image_key: string | null;
  url: string | null;
  thumbnail_url: string | null;
  is_disabled: boolean;
}

export interface PackDetail extends PackSummary {
  items: PackItem[];
}

export interface BindCode {
  code: string;
  command: string;
  expires_at: number;
}

export interface SyncTokenInfo {
  id: number;
  /** 设备名；手动签发时可为空。 */
  label: string;
  /** manual：控制台手动签发；device：飞书侧边栏浏览器一键登录。 */
  source: "manual" | "device" | string;
  hint: string;
  created_at: number;
  last_used_at: number | null;
}

export interface SyncTokenList {
  tokens: SyncTokenInfo[];
  max: number;
}

export interface LarkSidebarBundle {
  version: string;
  file: string;
  size: number;
  sha256: string;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

type UnauthorizedListener = () => void;
let unauthorizedListener: UnauthorizedListener | null = null;

/** 会话失效（401）时通知应用回到登录页。登录接口本身的 401 不触发。 */
export function onUnauthorized(listener: UnauthorizedListener | null): void {
  unauthorizedListener = listener;
}

function describeError(status: number, payload: unknown): string {
  if (payload && typeof payload === "object" && "detail" in payload) {
    const detail = (payload as { detail: unknown }).detail;
    if (typeof detail === "string" && detail) return detail;
    if (Array.isArray(detail)) return "提交的内容不符合要求，请检查后重试";
  }
  if (status === 429) return "请求过于频繁，请稍后再试";
  if (status >= 500) return "服务暂时不可用，请稍后再试";
  return `请求失败（HTTP ${status}）`;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  /** 为 true 时 401 不触发全局登出（用于登录、注册等接口）。 */
  allowUnauthorized?: boolean;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", body, allowUnauthorized = false } = options;
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = { method, headers, credentials: "same-origin" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiError(0, "网络错误，请检查连接后重试");
  }

  if (response.status === 204) return undefined as T;

  let payload: unknown = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    if (response.status === 401 && !allowUnauthorized) unauthorizedListener?.();
    throw new ApiError(response.status, describeError(response.status, payload));
  }
  return payload as T;
}

export const api = {
  meta: () => request<Meta>("/api/meta"),
  me: () => request<Me>("/api/me", { allowUnauthorized: true }),
  login: (username: string, password: string) =>
    request<{ user: User }>("/api/auth/login", {
      method: "POST",
      body: { username, password },
      allowUnauthorized: true,
    }),
  register: (username: string, password: string) =>
    request<{ user: User }>("/api/auth/register", {
      method: "POST",
      body: { username, password },
      allowUnauthorized: true,
    }),
  logout: () => request<void>("/api/auth/logout", { method: "POST", allowUnauthorized: true }),

  telegramBinding: () => request<TelegramBinding>("/api/telegram/binding"),
  createBindCode: () => request<BindCode>("/api/telegram/bind-code", { method: "POST" }),
  unbindTelegram: () => request<void>("/api/telegram/binding", { method: "DELETE" }),

  listPacks: () => request<{ packs: PackSummary[] }>("/api/packs").then((r) => r.packs),
  getPack: (id: number) => request<{ pack: PackDetail }>(`/api/packs/${id}`).then((r) => r.pack),
  updatePack: (id: number, changes: { is_enabled?: boolean; display_name?: string }) =>
    request<{ pack: PackSummary }>(`/api/packs/${id}`, { method: "PATCH", body: changes }).then(
      (r) => r.pack,
    ),
  reorderPacks: (packIds: number[]) =>
    request<void>("/api/packs/order", { method: "PUT", body: { pack_ids: packIds } }),
  deletePack: (id: number) => request<void>(`/api/packs/${id}`, { method: "DELETE" }),
  resyncPack: (id: number) =>
    request<{ status: string }>(`/api/packs/${id}/resync`, { method: "POST" }),
  setItemDisabled: (packId: number, itemId: number, isDisabled: boolean) =>
    request<void>(`/api/packs/${packId}/items/${itemId}`, {
      method: "PATCH",
      body: { is_disabled: isDisabled },
    }),

  listSyncTokens: () => request<SyncTokenList>("/api/sync-tokens"),
  issueSyncToken: (label: string) =>
    request<{ token: SyncTokenInfo; plaintext: string }>("/api/sync-tokens", {
      method: "POST",
      body: { label },
    }),
  revokeSyncToken: (id: number) => request<void>(`/api/sync-tokens/${id}`, { method: "DELETE" }),

  // 浏览器一键登录：确认页核对、批准或拒绝飞书侧边栏发起的授权请求
  lookupDevice: (userCode: string) =>
    request<{ client_label: string }>("/api/auth/device/lookup", {
      method: "POST",
      body: { user_code: userCode },
    }),
  approveDevice: (userCode: string, label: string) =>
    request<{ status: string }>("/api/auth/device/approve", {
      method: "POST",
      body: { user_code: userCode, label },
    }),
  denyDevice: (userCode: string) =>
    request<{ status: string }>("/api/auth/device/deny", {
      method: "POST",
      body: { user_code: userCode },
    }),

  /** 内置的飞书侧边栏补丁包；未内置时返回 null。 */
  larkSidebar: () =>
    request<LarkSidebarBundle>("/api/lark-sidebar").catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }),
};
