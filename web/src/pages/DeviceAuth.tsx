import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { ApiError, api } from "../api";
import { errorMessage } from "../components/common";
import { formatUserCode, isCompleteUserCode } from "../util";

type Phase =
  | { kind: "input" }
  | { kind: "checking" }
  // 确认与提交都绑定到同一次成功查询的确认码与设备名，与输入框后续的改动无关
  | { kind: "confirm"; code: string; clientLabel: string }
  | { kind: "submitting"; code: string; clientLabel: string }
  | { kind: "approved" }
  | { kind: "denied" };

/**
 * 浏览器一键登录确认页（/#/device?code=XXXX-XXXX）。
 *
 * 链接里的确认码只用于预填与查询设备名，绝不自动批准：用户必须核对确认码与飞书侧边栏显示一致后
 * 手动点「授权」，防止他人把自己发起的确认码链接发给你骗取授权。
 */
export function DeviceAuthPage({ initialCode, username }: { initialCode: string; username: string }) {
  const [code, setCode] = useState(() => formatUserCode(initialCode));
  const [label, setLabel] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "input" });
  const [error, setError] = useState("");

  // 每次查询或改码都递增；迟到的旧查询结果一律丢弃
  const lookupSeq = useRef(0);

  const lookup = useCallback(async (value: string) => {
    const seq = ++lookupSeq.current;
    setError("");
    setPhase({ kind: "checking" });
    try {
      const result = await api.lookupDevice(value);
      if (seq !== lookupSeq.current) return;
      setLabel(result.client_label);
      setPhase({ kind: "confirm", code: value, clientLabel: result.client_label });
    } catch (err) {
      if (seq !== lookupSeq.current) return;
      setError(errorMessage(err));
      setPhase({ kind: "input" });
    }
  }, []);

  function onCodeChange(value: string) {
    lookupSeq.current++;
    setCode(formatUserCode(value));
    setError("");
    setPhase({ kind: "input" });
  }

  useEffect(() => {
    const prefilled = formatUserCode(initialCode);
    if (isCompleteUserCode(prefilled)) void lookup(prefilled);
    return () => {
      lookupSeq.current++;
    };
  }, [initialCode, lookup]);

  async function onLookup(event: FormEvent) {
    event.preventDefault();
    if (!isCompleteUserCode(code)) {
      setError("请输入飞书侧边栏中显示的 8 位确认码");
      return;
    }
    await lookup(formatUserCode(code));
  }

  async function decide(approve: boolean) {
    if (phase.kind !== "confirm") return;
    const confirmed = phase;
    setError("");
    setPhase({ kind: "submitting", code: confirmed.code, clientLabel: confirmed.clientLabel });
    try {
      if (approve) {
        await api.approveDevice(confirmed.code, label.trim());
        setPhase({ kind: "approved" });
      } else {
        await api.denyDevice(confirmed.code);
        setPhase({ kind: "denied" });
      }
    } catch (err) {
      setError(errorMessage(err));
      // 确认码已失效时回到输入状态；其他错误（如设备数已满、限流）保留确认界面便于重试
      if (err instanceof ApiError && err.status === 404) setPhase({ kind: "input" });
      else setPhase(confirmed);
    }
  }

  if (phase.kind === "approved") {
    return (
      <section className="page">
        <h2>已授权</h2>
        <div className="card" data-testid="device-result">
          <p>
            <strong>授权成功。</strong>请回到飞书，侧边栏会在几秒内自动完成登录并开始同步贴纸，
            可以关闭此页面。
          </p>
          <p className="muted">
            之后可在「飞书设备」页查看该设备，不再使用时随时吊销。
          </p>
        </div>
      </section>
    );
  }
  if (phase.kind === "denied") {
    return (
      <section className="page">
        <h2>已拒绝</h2>
        <div className="card" data-testid="device-result">
          <p>已拒绝这次登录请求，对应的飞书侧边栏不会获得任何访问权限。</p>
        </div>
      </section>
    );
  }

  const confirming = phase.kind === "confirm" || phase.kind === "submitting";
  return (
    <section className="page">
      <h2>授权飞书侧边栏登录</h2>
      <p className="muted">
        你正在以 <strong>{username}</strong> 的身份为飞书侧边栏授权。授权后该设备只能读取你已启用的贴纸包，
        不能登录或管理控制台。
      </p>

      {!confirming && (
        <form className="card" onSubmit={onLookup} aria-label="输入确认码">
          <label className="field">
            <span>确认码</span>
            <input
              name="user_code"
              value={code}
              onChange={(e) => onCodeChange(e.target.value)}
              placeholder="XXXX-XXXX"
              autoComplete="off"
              spellCheck={false}
              maxLength={9}
              required
            />
          </label>
          <p className="hint">在飞书侧边栏设置中点「浏览器一键登录」后会显示确认码。</p>
          <button type="submit" className="btn btn-primary" disabled={phase.kind === "checking"}>
            {phase.kind === "checking" ? "正在核对…" : "下一步"}
          </button>
        </form>
      )}

      {confirming && (
        <div className="card" data-testid="device-confirm">
          <dl className="kv">
            <dt>确认码</dt>
            <dd>
              <code className="user-code">{phase.code}</code>
            </dd>
            <dt>设备自报名称</dt>
            <dd>{phase.clientLabel}</dd>
          </dl>
          <p className="card-warn-text">
            请确认上面的确认码与<strong>你自己</strong>飞书侧边栏中显示的完全一致。
            如果你没有刚刚在飞书里点「浏览器一键登录」，或确认码不一致，请点「拒绝」。
          </p>
          <label className="field">
            <span>设备名称（便于日后在「飞书设备」页区分和吊销）</span>
            <input
              name="label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              maxLength={64}
              placeholder="例如：办公室 MacBook"
            />
          </label>
          <div className="actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={phase.kind === "submitting"}
              onClick={() => void decide(true)}
            >
              授权
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={phase.kind === "submitting"}
              onClick={() => void decide(false)}
            >
              拒绝
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
