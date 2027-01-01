import { useCallback, useEffect, useState } from "react";

import { ApiError, api, onUnauthorized, type Meta, type TelegramBinding, type User } from "./api";
import { NoticeProvider, Spinner, errorMessage, useNotice } from "./components/common";
import { DeviceAuthPage } from "./pages/DeviceAuth";
import { LarkSidebarPage } from "./pages/LarkSidebar";
import { LoginPage } from "./pages/Login";
import { PackDetailPage } from "./pages/PackDetail";
import { PacksPage } from "./pages/Packs";
import { SyncTokenPage } from "./pages/SyncToken";
import { TelegramPage } from "./pages/Telegram";
import { navigate, routePath, routeQuery, useHashRoute } from "./util";

interface Session {
  user: User;
  telegram: TelegramBinding;
}

const NAV = [
  { path: "/packs", label: "贴纸包" },
  { path: "/telegram", label: "Telegram 绑定" },
  { path: "/token", label: "飞书设备" },
  { path: "/sidebar", label: "飞书侧边栏" },
];

function Console({
  meta,
  session,
  onTelegramChange,
  onLogout,
}: {
  meta: Meta;
  session: Session;
  onTelegramChange: (binding: TelegramBinding) => void;
  onLogout: () => void;
}) {
  const route = useHashRoute();
  const { notify } = useNotice();
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (route === "/" || route === "/login") navigate("/packs");
  }, [route]);

  let page;
  const detail = /^\/packs\/(\d+)$/.exec(route);
  if (routePath(route) === "/device") {
    const code = routeQuery(route, "code");
    // 同页切换到另一个确认码链接时整页重建，丢弃旧码的查询结果
    page = <DeviceAuthPage key={code} initialCode={code} username={session.user.username} />;
  } else if (detail) {
    page = <PackDetailPage key={detail[1]} packId={Number(detail[1])} />;
  } else if (route === "/telegram") {
    page = <TelegramPage onBindingChange={onTelegramChange} />;
  } else if (route === "/token") {
    page = <SyncTokenPage />;
  } else if (route === "/sidebar") {
    page = <LarkSidebarPage />;
  } else {
    page = (
      <PacksPage
        resyncAvailable={meta.telegram_resync_available}
        telegramBound={session.telegram.bound}
      />
    );
  }

  return (
    <div className="layout">
      <header className="topbar">
        <span className="brand">StickerHub</span>
        <nav>
          {NAV.map((item) => (
            <a
              key={item.path}
              href={`#${item.path}`}
              className={route.startsWith(item.path) ? "active" : undefined}
            >
              {item.label}
              {item.path === "/telegram" && !session.telegram.bound && (
                <span className="dot" title="尚未绑定" />
              )}
            </a>
          ))}
        </nav>
        <div className="user">
          <span className="muted">{session.user.username}</span>
          <button
            type="button"
            className="btn"
            disabled={loggingOut}
            onClick={async () => {
              setLoggingOut(true);
              try {
                await api.logout();
              } catch (err) {
                // 401 说明会话本就失效，可视为已登出；其他失败时服务端会话仍有效，留在原页面
                if (!(err instanceof ApiError && err.status === 401)) {
                  setLoggingOut(false);
                  notify(`登出失败，当前仍处于登录状态：${errorMessage(err)}`, "error");
                  return;
                }
              }
              onLogout();
            }}
          >
            {loggingOut ? "正在登出…" : "登出"}
          </button>
        </div>
      </header>
      <main className="content">{page}</main>
    </div>
  );
}

function Root() {
  const route = useHashRoute();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [checked, setChecked] = useState(false);
  const [fatal, setFatal] = useState("");

  const refreshSession = useCallback(async () => {
    try {
      const me = await api.me();
      setSession({ user: me.user, telegram: me.telegram });
    } catch {
      setSession(null);
    } finally {
      setChecked(true);
    }
  }, []);

  useEffect(() => {
    api.meta().then(setMeta, (err) => setFatal(errorMessage(err)));
    void refreshSession();
  }, [refreshSession]);

  useEffect(() => {
    onUnauthorized(() => setSession(null));
    return () => onUnauthorized(null);
  }, []);

  const onTelegramChange = useCallback((telegram: TelegramBinding) => {
    setSession((current) => (current ? { ...current, telegram } : current));
  }, []);

  if (fatal) {
    return (
      <main className="auth">
        <div className="card auth-card">
          <h1>StickerHub</h1>
          <p className="error">无法连接服务：{fatal}</p>
        </div>
      </main>
    );
  }
  if (!meta || !checked) return <Spinner />;
  if (!session) {
    return (
      <LoginPage
        notice={
          routePath(route) === "/device"
            ? "飞书侧边栏正在请求登录：请先登录 StickerHub，登录后核对确认码并授权。"
            : undefined
        }
        registrationEnabled={meta.registration_enabled}
        onLoggedIn={() => void refreshSession()}
      />
    );
  }
  return (
    <Console
      meta={meta}
      session={session}
      onTelegramChange={onTelegramChange}
      onLogout={() => {
        setSession(null);
        navigate("/login");
      }}
    />
  );
}

export function App() {
  return (
    <NoticeProvider>
      <Root />
    </NoticeProvider>
  );
}
