import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import type { PackSummary } from "./api";
import { fakeServer } from "./test/fakeServer";
import {
  buildManualSidebarCommands,
  buildSidebarCommands,
  buildSidebarConfig,
  moveItem,
  packKind,
} from "./util";

// 以下账号、贴纸包与令牌均为虚构测试数据
const USER = { id: 1, username: "alice", role: "user" };

function pack(id: number, overrides: Partial<PackSummary> = {}): PackSummary {
  return {
    id,
    set_name: `set_${id}`,
    title: `Pack ${id}`,
    display_name: null,
    name: `Pack ${id}`,
    item_count: 2,
    is_enabled: true,
    sort_order: id,
    last_sync_status: "ok",
    last_synced_at: 1_700_000_000,
    cover_url: null,
    ...overrides,
  };
}

function detail(p: PackSummary, animated = false) {
  return {
    pack: {
      ...p,
      items: [
        {
          id: p.id * 10,
          emoji: "😀",
          position: 0,
          mime_type: "image/png",
          width: 32,
          height: 32,
          is_animated: animated,
          feishu_image_key: null,
          url: null,
          thumbnail_url: null,
          is_disabled: false,
        },
      ],
    },
  };
}

const loggedIn = {
  "GET /api/meta": () => ({ json: { registration_enabled: false, telegram_resync_available: true } }),
  "GET /api/me": () => ({ json: { user: USER, telegram: { bound: true, user_id: "1001" } } }),
};

describe("util", () => {
  it("moveItem 移动元素且越界时保持原列表", () => {
    expect(moveItem([1, 2, 3], 0, 2)).toEqual([2, 3, 1]);
    const list = [1, 2];
    expect(moveItem(list, 0, 5)).toBe(list);
  });

  it("packKind 区分静态、动态与混合", () => {
    expect(packKind([])).toBe("empty");
    expect(packKind([{ is_animated: false }])).toBe("static");
    expect(packKind([{ is_animated: true }])).toBe("animated");
    expect(packKind([{ is_animated: true }, { is_animated: false }])).toBe("mixed");
  });

  it("配置片段使用传入的访问地址", () => {
    const config = JSON.parse(buildSidebarConfig("https://sticker.example.test", "sht_x"));
    expect(config).toEqual({ server: "https://sticker.example.test", syncToken: "sht_x" });
  });
});

describe("登录", () => {
  it("未登录时展示登录页，注册关闭时不展示注册入口，登录后进入控制台", async () => {
    let authed = false;
    const { calls } = fakeServer({
      "GET /api/meta": () => ({
        json: { registration_enabled: false, telegram_resync_available: true },
      }),
      "GET /api/me": () =>
        authed
          ? { json: { user: USER, telegram: { bound: false, user_id: null } } }
          : { status: 401, json: { detail: "未登录或会话已过期" } },
      "POST /api/auth/login": (body) => {
        const { password } = body as { password: string };
        if (password !== "correct-password") {
          return { status: 401, json: { detail: "用户名或密码错误" } };
        }
        authed = true;
        return { json: { user: USER } };
      },
      "GET /api/packs": () => ({ json: { packs: [] } }),
    });

    render(<App />);
    const user = userEvent.setup();
    await screen.findByRole("form", { name: "登录" });
    expect(screen.queryByText("没有账号？注册")).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("用户名"), "alice");
    await user.type(screen.getByLabelText("密码"), "wrong");
    await user.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("用户名或密码错误");

    await user.clear(screen.getByLabelText("密码"));
    await user.type(screen.getByLabelText("密码"), "correct-password");
    await user.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByText("还没有收录任何贴纸包。")).toBeInTheDocument();
    expect(calls.every((c) => c.credentials === "same-origin")).toBe(true);
  });

  it("开放注册时可切换到注册表单", async () => {
    fakeServer({
      "GET /api/meta": () => ({ json: { registration_enabled: true, telegram_resync_available: false } }),
      "GET /api/me": () => ({ status: 401, json: { detail: "未登录" } }),
    });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByText("没有账号？注册"));
    expect(screen.getByLabelText("确认密码")).toBeInTheDocument();
  });
});

describe("贴纸包管理", () => {
  it("展示动静标识、开关同步、改名与排序", async () => {
    const packs = [pack(1), pack(2, { is_enabled: false })];
    const { calls } = fakeServer({
      ...loggedIn,
      "GET /api/packs": () => ({ json: { packs } }),
      "GET /api/packs/1": () => ({ json: detail(packs[0], true) }),
      "GET /api/packs/2": () => ({ json: detail(packs[1]) }),
      "PATCH /api/packs/2": (body) => ({ json: { pack: { ...packs[1], ...(body as object) } } }),
      "PATCH /api/packs/1": (body) => ({
        json: { pack: { ...packs[0], display_name: "新名字", name: "新名字", ...(body as object) } },
      }),
      "PUT /api/packs/order": () => undefined,
    });

    render(<App />);
    const user = userEvent.setup();
    const first = await screen.findByTestId("pack-1");
    await waitFor(() => expect(within(first).getByText("动态")).toBeInTheDocument());
    expect(within(screen.getByTestId("pack-2")).getByText("静态")).toBeInTheDocument();

    await user.click(within(screen.getByTestId("pack-2")).getByRole("checkbox"));
    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({ method: "PATCH", path: "/api/packs/2", body: { is_enabled: true } }),
      ),
    );

    await user.click(within(first).getByText("改名"));
    await user.type(within(first).getByLabelText("Tab 显示名"), "新名字");
    await user.click(within(first).getByRole("button", { name: "保存" }));
    expect(await within(screen.getByTestId("pack-1")).findByText("新名字")).toBeInTheDocument();

    await user.click(within(screen.getByTestId("pack-1")).getByRole("button", { name: "下移" }));
    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({ method: "PUT", path: "/api/packs/order", body: { pack_ids: [2, 1] } }),
      ),
    );
  });

  it("排序失败时回滚", async () => {
    const packs = [pack(1), pack(2)];
    fakeServer({
      ...loggedIn,
      "GET /api/packs": () => ({ json: { packs } }),
      "GET /api/packs/1": () => ({ json: detail(packs[0]) }),
      "GET /api/packs/2": () => ({ json: detail(packs[1]) }),
      "PUT /api/packs/order": () => ({ status: 400, json: { detail: "排序列表必须恰好包含账号名下的全部贴纸包" } }),
    });
    render(<App />);
    const user = userEvent.setup();
    await user.click(within(await screen.findByTestId("pack-1")).getByRole("button", { name: "下移" }));
    expect(await screen.findByText("排序列表必须恰好包含账号名下的全部贴纸包")).toBeInTheDocument();
    const items = screen.getAllByTestId(/^pack-/);
    expect(items.map((el) => el.dataset.testid)).toEqual(["pack-1", "pack-2"]);
  });

  it("删除前确认，取消时不请求", async () => {
    const packs = [pack(1)];
    const { calls } = fakeServer({
      ...loggedIn,
      "GET /api/packs": () => ({ json: { packs } }),
      "GET /api/packs/1": () => ({ json: detail(packs[0]) }),
      "DELETE /api/packs/1": () => undefined,
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<App />);
    const user = userEvent.setup();
    const card = await screen.findByTestId("pack-1");
    await user.click(within(card).getByRole("button", { name: "删除" }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await user.click(within(card).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByTestId("pack-1")).not.toBeInTheDocument());
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("详情页屏蔽单张贴纸", async () => {
    const p = pack(3);
    const { calls } = fakeServer({
      ...loggedIn,
      "GET /api/packs/3": () => ({ json: detail(p) }),
      "PATCH /api/packs/3/items/30": () => undefined,
    });
    window.location.hash = "#/packs/3";
    render(<App />);
    const user = userEvent.setup();
    const sticker = await screen.findByRole("button", { name: /点击屏蔽/ });
    await user.click(sticker);
    expect(await screen.findByText("已屏蔽", { selector: ".sticker-overlay" })).toBeInTheDocument();
    expect(calls).toContainEqual(
      expect.objectContaining({ method: "PATCH", body: { is_disabled: true } }),
    );
  });
});

describe("Sync Token", () => {
  it("签发后一次性展示明文与配置片段，隐藏后不再显示", async () => {
    fakeServer({
      ...loggedIn,
      "GET /api/sync-token": () => ({ json: { token: null } }),
      "POST /api/sync-token": () => ({
        status: 201,
        json: {
          token: { hint: "sht_abcd…wxyz", created_at: 1_700_000_000, last_used_at: null },
          plaintext: "sht_abcd_fake_token_wxyz",
        },
      }),
    });
    window.location.hash = "#/token";
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "签发 Sync Token" }));

    const box = await screen.findByTestId("token-plaintext");
    expect(box).toHaveTextContent("sht_abcd_fake_token_wxyz");
    expect(screen.getByText(/"syncToken": "sht_abcd_fake_token_wxyz"/)).toBeInTheDocument();
    expect(screen.getByText("sht_abcd…wxyz")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "我已保存，隐藏明文" }));
    expect(screen.queryByText(/sht_abcd_fake_token_wxyz/)).not.toBeInTheDocument();
  });
});

describe("Telegram 绑定", () => {
  it("生成绑定码并展示绑定命令", async () => {
    fakeServer({
      ...loggedIn,
      "GET /api/me": () => ({ json: { user: USER, telegram: { bound: false, user_id: null } } }),
      "GET /api/telegram/binding": () => ({ json: { bound: false, user_id: null } }),
      "POST /api/telegram/bind-code": () => ({
        status: 201,
        json: { code: "FAKE1234", command: "/bind FAKE1234", expires_at: Date.now() / 1000 + 600 },
      }),
    });
    window.location.hash = "#/telegram";
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "生成绑定码" }));
    expect(await screen.findByText("/bind FAKE1234")).toBeInTheDocument();
  });
});

describe("登出", () => {
  it("请求失败时留在控制台并提示未登出，重试成功后回到登录页", async () => {
    let online = false;
    const { calls } = fakeServer({
      ...loggedIn,
      "GET /api/packs": () => ({ json: { packs: [] } }),
      "POST /api/auth/logout": () => {
        if (!online) throw new TypeError("Failed to fetch");
        return undefined;
      },
    });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "登出" }));
    expect(await screen.findByText(/登出失败，当前仍处于登录状态/)).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "登录" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登出" })).toBeEnabled();

    online = true;
    await user.click(screen.getByRole("button", { name: "登出" }));
    expect(await screen.findByRole("form", { name: "登录" })).toBeInTheDocument();
    expect(calls.filter((c) => c.path === "/api/auth/logout")).toHaveLength(2);
  });
});

describe("轮询与写入并发", () => {
  it("排序保存期间返回的旧轮询快照不会覆盖新顺序，保存后以服务端结果为准", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // 服务端状态：初始包 1 重同步中
      let serverOrder = [1, 2];
      let running = true;
      let releasePut: () => void = () => undefined;
      let pollsDuringPut = 0;
      let putPending = false;
      const snapshot = () => ({
        json: {
          packs: serverOrder.map((id) =>
            pack(id, { last_sync_status: id === 1 && running ? "running" : "ok" }),
          ),
        },
      });
      const { calls } = fakeServer({
        ...loggedIn,
        "GET /api/packs": () => {
          if (putPending) {
            pollsDuringPut += 1;
            // PUT 落库前的最后一次轮询：旧顺序且重同步已结束
            running = false;
          }
          return snapshot();
        },
        "GET /api/packs/1": () => ({ json: detail(pack(1)) }),
        "GET /api/packs/2": () => ({ json: detail(pack(2)) }),
        "PUT /api/packs/order": (body) =>
          new Promise((resolve) => {
            putPending = true;
            releasePut = () => {
              serverOrder = (body as { pack_ids: number[] }).pack_ids;
              putPending = false;
              resolve(undefined);
            };
          }),
      });
      const order = () => screen.getAllByTestId(/^pack-/).map((el) => el.dataset.testid);

      render(<App />);
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.click(within(await screen.findByTestId("pack-1")).getByRole("button", { name: "下移" }));
      expect(order()).toEqual(["pack-2", "pack-1"]);

      // 让轮询在 PUT 未完成时返回旧顺序
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(pollsDuringPut).toBeGreaterThan(0));
      expect(order()).toEqual(["pack-2", "pack-1"]);

      releasePut();
      // 写入结束后重新拉取一次，拿到落库后的顺序与已结束的同步状态
      await waitFor(() =>
        expect(calls.filter((c) => c.path === "/api/packs").length).toBeGreaterThanOrEqual(3),
      );
      await waitFor(() =>
        expect(within(screen.getByTestId("pack-1")).getByText("已同步")).toBeInTheDocument(),
      );
      expect(order()).toEqual(["pack-2", "pack-1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("飞书侧边栏", () => {
  it("展示内置补丁版本、下载入口，并按当前访问地址生成安装命令", async () => {
    fakeServer({
      ...loggedIn,
      "GET /api/lark-sidebar": () => ({
        json: {
          version: "1.1.0",
          file: "stickerhub-lark-sidebar-1.1.0.tar.gz",
          size: 27_000,
          sha256: "a".repeat(64),
        },
      }),
    });
    window.location.hash = "#/sidebar";
    render(<App />);

    const box = await screen.findByTestId("sidebar-bundle");
    expect(box).toHaveTextContent("v1.1.0");
    expect(box).toHaveTextContent("a".repeat(64));
    expect(screen.getByRole("link", { name: "下载补丁包" })).toHaveAttribute(
      "href",
      "/api/lark-sidebar/download",
    );
    const origin = window.location.origin;
    expect(
      screen.getByText(
        `curl -fsSL ${origin}/api/lark-sidebar/install.sh | sh -s -- --server ${origin}`,
      ),
    ).toBeInTheDocument();
    const oneLine = screen.getByTestId("sidebar-one-line");
    expect(
      within(oneLine).getByText("python3 ~/.stickerhub-lark/app/stickerhub_lark.py restore"),
    ).toBeInTheDocument();

    // 手动安装的维护命令在解压目录执行，不依赖一行安装创建的 ~/.stickerhub-lark/app/
    const manual = screen.getByTestId("sidebar-manual");
    expect(
      within(manual).getByText(
        `tar -xzf stickerhub-lark-sidebar-1.1.0.tar.gz && cd stickerhub-lark-sidebar-1.1.0 && python3 stickerhub_lark.py install --server ${origin}`,
      ),
    ).toBeInTheDocument();
    expect(within(manual).getByText("python3 stickerhub_lark.py reinject")).toBeInTheDocument();
    expect(within(manual).queryByText(/~\/\.stickerhub-lark\/app/)).not.toBeInTheDocument();
  });

  it("未内置补丁包时给出说明", async () => {
    fakeServer({
      ...loggedIn,
      "GET /api/lark-sidebar": () => ({ status: 404, json: { detail: "未内置" } }),
    });
    window.location.hash = "#/sidebar";
    render(<App />);
    expect(await screen.findByText(/当前部署未内置侧边栏补丁包/)).toBeInTheDocument();
  });

  it("安装命令只接受普通主机地址", () => {
    expect(buildSidebarCommands("https://sticker.example.test/")?.install).toBe(
      "curl -fsSL https://sticker.example.test/api/lark-sidebar/install.sh | sh -s -- --server https://sticker.example.test",
    );
    expect(buildSidebarCommands("http://[::1]:8080")).toBeNull();
    expect(buildSidebarCommands("https://a$(id)")).toBeNull();
    expect(buildManualSidebarCommands("http://[::1]:8080", "1.1.0").install).toBe(
      "tar -xzf stickerhub-lark-sidebar-1.1.0.tar.gz && cd stickerhub-lark-sidebar-1.1.0 && python3 stickerhub_lark.py install",
    );
  });
});
