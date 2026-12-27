import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { api, type PackSummary } from "../api";
import { Badge, Spinner, useNotice } from "../components/common";
import {
  PACK_KIND_LABELS,
  formatTime,
  moveItem,
  navigate,
  packKind,
  syncStatusLabel,
  syncStatusTone,
  type PackKind,
} from "../util";

const POLL_INTERVAL_MS = 2500;

export function PacksPage({
  resyncAvailable,
  telegramBound,
}: {
  resyncAvailable: boolean;
  telegramBound: boolean;
}) {
  const { notify, notifyError } = useNotice();
  const [packs, setPacks] = useState<PackSummary[] | null>(null);
  const [kinds, setKinds] = useState<Record<number, PackKind>>({});
  const [editing, setEditing] = useState<{ id: number; value: string } | null>(null);
  const [pending, setPending] = useState<Set<number>>(new Set());
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);
  const previousStatus = useRef<Record<number, string | null>>({});

  // 写操作计数：读列表期间若有写操作开始或仍在进行，该快照可能早于写入结果，丢弃不用，
  // 待写操作全部结束后再重新拉取一次，避免轮询把刚保存的排序、开关等回退为旧值
  const writeSeq = useRef(0);
  const inflightWrites = useRef(0);
  const discardedSnapshot = useRef(false);

  const load = useCallback(async () => {
    const seq = writeSeq.current;
    const list = await api.listPacks();
    if (inflightWrites.current > 0 || seq !== writeSeq.current) {
      discardedSnapshot.current = true;
      return null;
    }
    setPacks(list);
    return list;
  }, []);

  async function trackWrite<T>(action: () => Promise<T>): Promise<T> {
    inflightWrites.current += 1;
    writeSeq.current += 1;
    try {
      return await action();
    } finally {
      inflightWrites.current -= 1;
      writeSeq.current += 1;
      if (inflightWrites.current === 0 && discardedSnapshot.current) {
        discardedSnapshot.current = false;
        load().catch(() => undefined);
      }
    }
  }

  useEffect(() => {
    load().catch(notifyError);
  }, [load, notifyError]);

  // 列表接口不含动/静信息，按包读取详情推导，结果缓存到条目数变化为止
  const kindKey = packs?.map((p) => `${p.id}:${p.item_count}:${p.last_synced_at}`).join(",");
  useEffect(() => {
    if (!packs) return;
    let cancelled = false;
    Promise.all(
      packs.map((pack) =>
        api.getPack(pack.id).then(
          (detail) => [pack.id, packKind(detail.items)] as const,
          () => null,
        ),
      ),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<number, PackKind> = {};
      for (const entry of entries) if (entry) next[entry[0]] = entry[1];
      setKinds(next);
    });
    return () => {
      cancelled = true;
    };
  }, [kindKey]);

  // 有包在重新同步时轮询，结束后提示结果
  const anyRunning = packs?.some((p) => p.last_sync_status === "running") ?? false;
  useEffect(() => {
    if (!anyRunning) return undefined;
    const timer = window.setInterval(() => {
      load().catch(() => undefined);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [anyRunning, load]);

  useEffect(() => {
    if (!packs) return;
    for (const pack of packs) {
      const before = previousStatus.current[pack.id];
      if (before === "running" && pack.last_sync_status !== "running") {
        const ok = pack.last_sync_status === "ok";
        notify(
          `「${pack.name}」重新同步${ok ? "完成" : `结束：${syncStatusLabel(pack.last_sync_status)}`}`,
          ok ? "success" : "error",
        );
      }
      previousStatus.current[pack.id] = pack.last_sync_status;
    }
  }, [packs, notify]);

  function replace(updated: PackSummary) {
    setPacks((list) => list?.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)) ?? list);
  }

  async function withPending(id: number, action: () => Promise<void>) {
    setPending((set) => new Set(set).add(id));
    try {
      await trackWrite(action);
    } catch (err) {
      notifyError(err);
    } finally {
      setPending((set) => {
        const next = new Set(set);
        next.delete(id);
        return next;
      });
    }
  }

  const toggleEnabled = (pack: PackSummary) =>
    withPending(pack.id, async () => {
      // 乐观更新，失败时恢复原状态
      replace({ ...pack, is_enabled: !pack.is_enabled });
      try {
        replace(await api.updatePack(pack.id, { is_enabled: !pack.is_enabled }));
      } catch (err) {
        replace(pack);
        throw err;
      }
    });

  const saveName = (event: FormEvent, pack: PackSummary) => {
    event.preventDefault();
    if (!editing) return;
    const value = editing.value.trim();
    void withPending(pack.id, async () => {
      replace(await api.updatePack(pack.id, { display_name: value }));
      setEditing(null);
    });
  };

  const resync = (pack: PackSummary) =>
    withPending(pack.id, async () => {
      await api.resyncPack(pack.id);
      previousStatus.current[pack.id] = "running";
      replace({ ...pack, last_sync_status: "running" });
      notify(`已开始重新同步「${pack.name}」`);
    });

  const remove = (pack: PackSummary) => {
    if (!window.confirm(`确定删除「${pack.name}」？已收录的贴纸与素材会一并删除。`)) return;
    void withPending(pack.id, async () => {
      await api.deletePack(pack.id);
      setPacks((list) => list?.filter((p) => p.id !== pack.id) ?? list);
      notify(`已删除「${pack.name}」`, "success");
    });
  };

  async function reorder(from: number, to: number) {
    if (!packs || savingOrder) return;
    const next = moveItem(packs, from, to);
    if (next === packs) return;
    const previous = packs;
    setPacks(next);
    setSavingOrder(true);
    try {
      await trackWrite(() => api.reorderPacks(next.map((p) => p.id)));
    } catch (err) {
      setPacks(previous);
      notifyError(err);
      // 列表可能已在别处变化，重新拉取以保证顺序一致
      load().catch(() => undefined);
    } finally {
      setSavingOrder(false);
    }
  }

  if (!packs) return <Spinner />;

  return (
    <section className="page">
      <div className="page-head">
        <h2>贴纸包</h2>
        <span className="muted">
          已收录 {packs.length} 个 · 同步到飞书侧边栏 {packs.filter((p) => p.is_enabled).length} 个
        </span>
      </div>

      {packs.length === 0 ? (
        <div className="card empty">
          <p>还没有收录任何贴纸包。</p>
          <p className="muted">
            {telegramBound ? (
              "在 Telegram 机器人中发送任意贴纸，点击「登记整个表情包」即可收录整包。"
            ) : (
              <>
                请先<a href="#/telegram">绑定 Telegram 账号</a>，再在机器人中登记贴纸包。
              </>
            )}
          </p>
        </div>
      ) : (
        <>
          <p className="hint">拖动卡片或使用 ↑ ↓ 调整顺序，顺序即飞书侧边栏中的 Tab 顺序。</p>
          <ul className="pack-list">
            {packs.map((pack, index) => {
              const busy = pending.has(pack.id);
              const running = pack.last_sync_status === "running";
              const kind = kinds[pack.id];
              return (
                <li
                  key={pack.id}
                  className={`pack-card${pack.is_enabled ? "" : " is-disabled"}${
                    dragIndex === index ? " is-dragging" : ""
                  }`}
                  draggable={!savingOrder && editing?.id !== pack.id}
                  onDragStart={(e) => {
                    setDragIndex(index);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => {
                    if (dragIndex !== null) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragIndex !== null) void reorder(dragIndex, index);
                    setDragIndex(null);
                  }}
                  onDragEnd={() => setDragIndex(null)}
                  data-testid={`pack-${pack.id}`}
                >
                  <span className="drag-handle" aria-hidden="true">
                    ⋮⋮
                  </span>
                  <a className="cover" href={`#/packs/${pack.id}`} title="查看贴纸">
                    {pack.cover_url ? (
                      <img src={pack.cover_url} alt="" loading="lazy" />
                    ) : (
                      <span className="cover-empty">无封面</span>
                    )}
                  </a>

                  <div className="pack-main">
                    {editing?.id === pack.id ? (
                      <form className="inline-form" onSubmit={(e) => saveName(e, pack)}>
                        <input
                          aria-label="Tab 显示名"
                          value={editing.value}
                          maxLength={64}
                          placeholder={pack.title || pack.set_name}
                          onChange={(e) => setEditing({ id: pack.id, value: e.target.value })}
                          autoFocus
                        />
                        <button type="submit" className="btn btn-primary" disabled={busy}>
                          保存
                        </button>
                        <button type="button" className="btn" onClick={() => setEditing(null)}>
                          取消
                        </button>
                      </form>
                    ) : (
                      <div className="pack-title">
                        <a href={`#/packs/${pack.id}`}>{pack.name}</a>
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => setEditing({ id: pack.id, value: pack.display_name ?? "" })}
                        >
                          改名
                        </button>
                      </div>
                    )}
                    <div className="pack-meta">
                      <span className="muted">{pack.set_name}</span>
                      <span>{pack.item_count} 张</span>
                      {kind && <Badge tone={kind === "static" ? "muted" : "info"}>{PACK_KIND_LABELS[kind]}</Badge>}
                      <Badge tone={syncStatusTone(pack.last_sync_status)}>
                        {syncStatusLabel(pack.last_sync_status)}
                      </Badge>
                      {pack.last_synced_at && (
                        <span className="muted">{formatTime(pack.last_synced_at)}</span>
                      )}
                    </div>
                  </div>

                  <div className="pack-actions">
                    <label className="switch" title="是否同步到飞书侧边栏">
                      <input
                        type="checkbox"
                        checked={pack.is_enabled}
                        disabled={busy}
                        onChange={() => void toggleEnabled(pack)}
                        aria-label={`同步「${pack.name}」到飞书侧边栏`}
                      />
                      <span>{pack.is_enabled ? "同步中" : "未同步"}</span>
                    </label>
                    <div className="btn-group">
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label="上移"
                        disabled={index === 0 || savingOrder}
                        onClick={() => void reorder(index, index - 1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label="下移"
                        disabled={index === packs.length - 1 || savingOrder}
                        onClick={() => void reorder(index, index + 1)}
                      >
                        ↓
                      </button>
                    </div>
                    <button type="button" className="btn" onClick={() => navigate(`/packs/${pack.id}`)}>
                      贴纸
                    </button>
                    {resyncAvailable && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy || running}
                        onClick={() => void resync(pack)}
                      >
                        {running ? "同步中…" : "重新同步"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busy || running}
                      onClick={() => remove(pack)}
                    >
                      删除
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
