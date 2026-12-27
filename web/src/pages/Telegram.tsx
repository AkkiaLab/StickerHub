import { useEffect, useState } from "react";

import { api, type BindCode, type TelegramBinding } from "../api";
import { CopyButton, Spinner, useNotice } from "../components/common";

const POLL_INTERVAL_MS = 3000;

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function TelegramPage({
  onBindingChange,
}: {
  onBindingChange: (binding: TelegramBinding) => void;
}) {
  const { notify, notifyError } = useNotice();
  const [binding, setBinding] = useState<TelegramBinding | null>(null);
  const [code, setCode] = useState<BindCode | null>(null);
  const [busy, setBusy] = useState(false);

  const now = useNow(code !== null);
  const remaining = code ? Math.max(0, Math.floor(code.expires_at - now / 1000)) : 0;
  const codeActive = code !== null && remaining > 0;

  useEffect(() => {
    api.telegramBinding().then(setBinding, notifyError);
  }, [notifyError]);

  // 绑定码有效期间轮询绑定状态，用户在 Telegram 完成 /bind 后自动刷新
  useEffect(() => {
    if (!codeActive || binding?.bound) return undefined;
    const timer = window.setInterval(async () => {
      try {
        const next = await api.telegramBinding();
        if (next.bound) {
          setBinding(next);
          setCode(null);
          onBindingChange(next);
          notify("Telegram 账号绑定成功", "success");
        }
      } catch {
        // 下一轮再试
      }
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [codeActive, binding?.bound, notify, onBindingChange]);

  async function generate() {
    setBusy(true);
    try {
      setCode(await api.createBindCode());
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  }

  async function unbind() {
    if (!window.confirm("确定解除 Telegram 绑定？已登记的贴纸包仍保留在当前账号。")) return;
    setBusy(true);
    try {
      await api.unbindTelegram();
      const next = { bound: false, user_id: null };
      setBinding(next);
      onBindingChange(next);
      notify("已解除 Telegram 绑定", "success");
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  }

  if (!binding) return <Spinner />;

  return (
    <section className="page">
      <h2>Telegram 绑定</h2>
      {binding.bound ? (
        <div className="card">
          <p>
            已绑定 Telegram 账号 <code>{binding.user_id}</code>。
          </p>
          <p className="muted">
            在 Telegram 机器人中发送贴纸并点击「登记整个表情包」，即可把整包收录到当前账号。
          </p>
          <button type="button" className="btn btn-danger" onClick={unbind} disabled={busy}>
            解除绑定
          </button>
        </div>
      ) : (
        <div className="card">
          <p>当前账号尚未绑定 Telegram。</p>
          <ol className="steps">
            <li>点击下方按钮生成一次性绑定码；</li>
            <li>在 Telegram 中打开 StickerHub 机器人，发送绑定命令；</li>
            <li>绑定成功后本页会自动刷新状态。</li>
          </ol>
          {codeActive && code ? (
            <div className="bind-code">
              <code className="bind-command">{code.command}</code>
              <CopyButton text={code.command} label="复制命令" />
              <p className="muted">
                {Math.floor(remaining / 60)} 分 {remaining % 60} 秒后失效 · 等待绑定中…
              </p>
            </div>
          ) : (
            <>
              {code && <p className="muted">绑定码已过期，请重新生成。</p>}
              <button type="button" className="btn btn-primary" onClick={generate} disabled={busy}>
                生成绑定码
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
