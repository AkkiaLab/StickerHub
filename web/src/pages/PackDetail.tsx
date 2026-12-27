import { useCallback, useEffect, useState } from "react";

import { api, type PackDetail, type PackItem } from "../api";
import { Badge, Spinner, useNotice } from "../components/common";
import { PACK_KIND_LABELS, packKind, syncStatusLabel, syncStatusTone } from "../util";

export function PackDetailPage({ packId }: { packId: number }) {
  const { notifyError } = useNotice();
  const [pack, setPack] = useState<PackDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [pending, setPending] = useState<Set<number>>(new Set());

  const load = useCallback(async () => {
    try {
      setPack(await api.getPack(packId));
    } catch (err) {
      setMissing(true);
      notifyError(err);
    }
  }, [packId, notifyError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggle(item: PackItem) {
    const nextDisabled = !item.is_disabled;
    setPending((set) => new Set(set).add(item.id));
    try {
      await api.setItemDisabled(packId, item.id, nextDisabled);
      setPack((current) =>
        current
          ? {
              ...current,
              items: current.items.map((i) =>
                i.id === item.id ? { ...i, is_disabled: nextDisabled } : i,
              ),
            }
          : current,
      );
    } catch (err) {
      notifyError(err);
    } finally {
      setPending((set) => {
        const next = new Set(set);
        next.delete(item.id);
        return next;
      });
    }
  }

  if (missing && !pack) {
    return (
      <section className="page">
        <a href="#/packs">← 返回贴纸包</a>
        <p>贴纸包不存在或不属于当前账号。</p>
      </section>
    );
  }
  if (!pack) return <Spinner />;

  const disabledCount = pack.items.filter((i) => i.is_disabled).length;

  return (
    <section className="page">
      <a href="#/packs">← 返回贴纸包</a>
      <div className="page-head">
        <h2>{pack.name}</h2>
        <Badge tone={pack.is_enabled ? "ok" : "muted"}>
          {pack.is_enabled ? "同步到飞书侧边栏" : "未同步到侧边栏"}
        </Badge>
        <Badge tone="info">{PACK_KIND_LABELS[packKind(pack.items)]}</Badge>
        <Badge tone={syncStatusTone(pack.last_sync_status)}>
          {syncStatusLabel(pack.last_sync_status)}
        </Badge>
      </div>
      <p className="muted">
        {pack.set_name} · 共 {pack.items.length} 张，已屏蔽 {disabledCount} 张。
        点击贴纸可屏蔽或恢复，被屏蔽的贴纸不会出现在飞书侧边栏。
      </p>

      <ul className="sticker-grid">
        {pack.items.map((item) => {
          const label = `${item.emoji || "贴纸"} #${item.position + 1}`;
          return (
            <li key={item.id}>
              <button
                type="button"
                className={`sticker${item.is_disabled ? " is-disabled" : ""}`}
                disabled={pending.has(item.id)}
                onClick={() => void toggle(item)}
                aria-pressed={item.is_disabled}
                aria-label={`${label}，${item.is_disabled ? "已屏蔽，点击恢复" : "点击屏蔽"}`}
                title={item.is_disabled ? "已屏蔽，点击恢复" : "点击屏蔽"}
              >
                {item.thumbnail_url ? (
                  <img src={item.thumbnail_url} alt={item.emoji ?? ""} loading="lazy" />
                ) : (
                  <span className="sticker-missing">素材缺失</span>
                )}
                <span className="sticker-foot">
                  <span>{item.emoji}</span>
                  {item.is_animated && <span className="tag">动</span>}
                </span>
                {item.is_disabled && <span className="sticker-overlay">已屏蔽</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
