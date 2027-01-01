import { useState, type FormEvent } from "react";

import { api, type User } from "../api";
import { errorMessage } from "../components/common";

export function LoginPage({
  registrationEnabled,
  onLoggedIn,
  notice,
}: {
  registrationEnabled: boolean;
  onLoggedIn: (user: User) => void;
  /** 登录前的提示，例如从飞书侧边栏一键登录跳转而来。 */
  notice?: string;
}) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const isRegister = mode === "register" && registrationEnabled;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (isRegister && password !== confirm) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    try {
      const result = isRegister
        ? await api.register(username.trim(), password)
        : await api.login(username.trim(), password);
      setPassword("");
      setConfirm("");
      onLoggedIn(result.user);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <form className="card auth-card" onSubmit={submit} aria-label={isRegister ? "注册" : "登录"}>
        <h1>StickerHub</h1>
        <p className="muted">{isRegister ? "创建控制台账号" : "登录以管理你的贴纸包"}</p>
        {notice && <p className="hint">{notice}</p>}

        <label className="field">
          <span>用户名</span>
          <input
            name="username"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            maxLength={64}
            required
          />
        </label>
        <label className="field">
          <span>密码</span>
          <input
            name="password"
            type="password"
            autoComplete={isRegister ? "new-password" : "current-password"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            maxLength={128}
            required
          />
        </label>
        {isRegister && (
          <>
            <label className="field">
              <span>确认密码</span>
              <input
                name="confirm"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                maxLength={128}
                required
              />
            </label>
            <p className="hint">用户名 3-32 位小写字母、数字或 _ . -；密码 8-128 位。</p>
          </>
        )}

        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? "请稍候…" : isRegister ? "注册并登录" : "登录"}
        </button>

        {registrationEnabled && (
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              setMode(isRegister ? "login" : "register");
              setError("");
            }}
          >
            {isRegister ? "已有账号？去登录" : "没有账号？注册"}
          </button>
        )}
      </form>
    </main>
  );
}
