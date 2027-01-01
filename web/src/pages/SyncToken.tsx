import { useCallback, useEffect, useState } from "react";

import { api, type SyncTokenInfo } from "../api";
import { Badge, CopyButton, Spinner, useNotice } from "../components/common";
import { buildSidebarConfig, formatTime } from "../util";

function deviceName(token: SyncTokenInfo): string {
  return token.label || (token.source === "device" ? "飞书侧边栏" : "未命名设备");
}

export function SyncTokenPage() {
  const { notify, notifyError } = useNotice();
  const [tokens, setTokens] = useState<SyncTokenInfo[] | null>(null);
  const [max, setMax] = useState(0);
  const [label, setLabel] = useState("");
  // 明文只在签发响应中出现一次，仅保存在组件内存中，离开页面即丢弃；记住所属设备，吊销该设备时一并清除
  const [issued, setIssued] = useState<{ id: number; plaintext: string } | null>(null);
  const plaintext = issued?.plaintext ?? null;
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const result = await api.listSyncTokens();
      setTokens(result.tokens);
      setMax(result.max);
    } catch (err) {
      notifyError(err);
    }
  }, [notifyError]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function issue() {
    setBusy(true);
    try {
      const result = await api.issueSyncToken(label.trim());
      setIssued({ id: result.token.id, plaintext: result.plaintext });
      setLabel("");
      notify("已签发新的 Sync Token", "success");
      await reload();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(token: SyncTokenInfo) {
    if (!window.confirm(`吊销「${deviceName(token)}」后该设备将无法再同步贴纸，确定吊销？`)) return;
    setBusy(true);
    try {
      await api.revokeSyncToken(token.id);
      setIssued((current) => (current && current.id === token.id ? null : current));
      notify("已吊销", "success");
      await reload();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  }

  if (tokens === null) return <Spinner />;

  const config = buildSidebarConfig(window.location.origin, plaintext);

  return (
    <section className="page">
      <h2>飞书设备</h2>
      <p className="muted">
        推荐在飞书侧边栏设置中点「浏览器一键登录」，在弹出的浏览器页面确认授权即可，无需手动复制令牌。
        每台设备独立授权，吊销一台不影响其他设备；设备只能读取已启用的贴纸包，不能登录或管理控制台。
      </p>

      <div className="card">
        <h3>
          已授权设备（{tokens.length}/{max}）
        </h3>
        {tokens.length === 0 ? (
          <p>还没有授权任何设备。</p>
        ) : (
          <table className="device-list">
            <thead>
              <tr>
                <th>设备</th>
                <th>令牌</th>
                <th>授权时间</th>
                <th>最近使用</th>
                <th aria-label="操作" />
              </tr>
            </thead>
            <tbody>
              {tokens.map((token) => (
                <tr key={token.id} data-testid="device-row">
                  <td>
                    {deviceName(token)}{" "}
                    <Badge tone={token.source === "device" ? "info" : "muted"}>
                      {token.source === "device" ? "一键登录" : "手动签发"}
                    </Badge>
                  </td>
                  <td>
                    <code>{token.hint}</code>
                  </td>
                  <td>{formatTime(token.created_at)}</td>
                  <td>{token.last_used_at ? formatTime(token.last_used_at) : "尚未使用"}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busy}
                      onClick={() => void revoke(token)}
                    >
                      吊销
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <details className="card">
        <summary>高级：手动签发 Sync Token</summary>
        <p className="muted">
          仅在无法使用浏览器一键登录时使用：签发后把令牌明文填进飞书侧边栏设置的「手动填写 Sync Token」。
          新签发的令牌作为一台新设备，不影响已有设备。
        </p>
        <label className="field">
          <span>设备名称（可选）</span>
          <input
            name="label"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            maxLength={64}
            placeholder="例如：家里 iMac"
          />
        </label>
        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={issue} disabled={busy}>
            签发 Sync Token
          </button>
        </div>

        {plaintext && (
          <div className="card card-warn" data-testid="token-plaintext">
            <p>
              <strong>请立即复制保存。</strong>此明文只显示这一次，离开或刷新本页后无法再次查看，
              遗失时只能吊销后重新签发。
            </p>
            <div className="secret-row">
              <code className="secret">{plaintext}</code>
              <CopyButton text={plaintext} label="复制 Token" />
            </div>
            <button type="button" className="btn-link" onClick={() => setIssued(null)}>
              我已保存，隐藏明文
            </button>
          </div>
        )}

        <h3>侧边栏配置片段</h3>
        <p className="muted">
          供 macOS 飞书侧边栏注入工具使用。服务地址取自当前访问地址；
          {plaintext ? "已填入刚签发的令牌。" : "签发后此处会自动填入令牌明文。"}
        </p>
        <pre className="snippet">{config}</pre>
        <CopyButton text={config} label="复制配置" />
      </details>
    </section>
  );
}
