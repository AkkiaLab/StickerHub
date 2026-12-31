import { useEffect, useState } from "react";

import { api, type SyncTokenInfo } from "../api";
import { CopyButton, Spinner, useNotice } from "../components/common";
import { buildSidebarConfig, formatTime } from "../util";

export function SyncTokenPage() {
  const { notify, notifyError } = useNotice();
  const [loaded, setLoaded] = useState(false);
  const [info, setInfo] = useState<SyncTokenInfo | null>(null);
  // 明文只在签发响应中出现一次，仅保存在组件内存中，离开页面即丢弃
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.getSyncToken().then(
      (token) => {
        setInfo(token);
        setLoaded(true);
      },
      notifyError,
    );
  }, [notifyError]);

  async function issue() {
    if (
      info &&
      !window.confirm("重新签发后旧 Sync Token 立即失效，需要在飞书侧边栏中更新配置。继续？")
    ) {
      return;
    }
    setBusy(true);
    try {
      const result = await api.issueSyncToken();
      setInfo(result.token);
      setPlaintext(result.plaintext);
      notify(info ? "已轮换 Sync Token" : "已签发 Sync Token", "success");
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!window.confirm("吊销后飞书侧边栏将无法再同步贴纸，确定吊销？")) return;
    setBusy(true);
    try {
      await api.revokeSyncToken();
      setInfo(null);
      setPlaintext(null);
      notify("已吊销 Sync Token", "success");
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <Spinner />;

  const config = buildSidebarConfig(window.location.origin, plaintext);

  return (
    <section className="page">
      <h2>飞书侧边栏 Sync Token</h2>
      <p className="muted">
        Sync Token 仅供 macOS 飞书侧边栏拉取已启用的贴纸包、缓存飞书客户端上传得到的贴纸标识，不能用于登录或管理控制台。
      </p>

      <div className="card">
        {info ? (
          <dl className="kv">
            <dt>当前令牌</dt>
            <dd>
              <code>{info.hint}</code>
            </dd>
            <dt>签发时间</dt>
            <dd>{formatTime(info.created_at)}</dd>
            <dt>最近使用</dt>
            <dd>{info.last_used_at ? formatTime(info.last_used_at) : "尚未使用"}</dd>
          </dl>
        ) : (
          <p>当前账号还没有 Sync Token。</p>
        )}

        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={issue} disabled={busy}>
            {info ? "重新签发（轮换）" : "签发 Sync Token"}
          </button>
          {info && (
            <button type="button" className="btn btn-danger" onClick={revoke} disabled={busy}>
              吊销
            </button>
          )}
        </div>
      </div>

      {plaintext && (
        <div className="card card-warn" data-testid="token-plaintext">
          <p>
            <strong>请立即复制保存。</strong>此明文只显示这一次，离开或刷新本页后无法再次查看，
            遗失时只能重新签发。
          </p>
          <div className="secret-row">
            <code className="secret">{plaintext}</code>
            <CopyButton text={plaintext} label="复制 Token" />
          </div>
          <button type="button" className="btn-link" onClick={() => setPlaintext(null)}>
            我已保存，隐藏明文
          </button>
        </div>
      )}

      <div className="card">
        <h3>侧边栏配置片段</h3>
        <p className="muted">
          供 macOS 飞书侧边栏注入工具使用。服务地址取自当前访问地址；
          {plaintext ? "已填入刚签发的令牌。" : "签发后此处会自动填入令牌明文。"}
        </p>
        <pre className="snippet">{config}</pre>
        <CopyButton text={config} label="复制配置" />
      </div>
    </section>
  );
}
