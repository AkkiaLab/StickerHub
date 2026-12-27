import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { ApiError } from "../api";
import { copyText } from "../util";

type Tone = "info" | "success" | "error";

interface Toast {
  id: number;
  tone: Tone;
  message: string;
}

interface NoticeApi {
  notify: (message: string, tone?: Tone) => void;
  notifyError: (error: unknown) => void;
}

const NoticeContext = createContext<NoticeApi>({
  notify: () => undefined,
  notifyError: () => undefined,
});

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "操作失败，请稍后重试";
}

export function NoticeProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const notify = useCallback((message: string, tone: Tone = "info") => {
    const id = nextId.current++;
    setToasts((list) => [...list.slice(-3), { id, tone, message }]);
    window.setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 4000);
  }, []);

  const notifyError = useCallback(
    (error: unknown) => {
      // 401 已由全局处理回到登录页，不重复提示
      if (error instanceof ApiError && error.status === 401) return;
      notify(errorMessage(error), "error");
    },
    [notify],
  );

  const value = useMemo(() => ({ notify, notifyError }), [notify, notifyError]);

  return (
    <NoticeContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.tone}`}>
            {toast.message}
          </div>
        ))}
      </div>
    </NoticeContext.Provider>
  );
}

export function useNotice(): NoticeApi {
  return useContext(NoticeContext);
}

export function CopyButton({
  text,
  label = "复制",
  className = "btn",
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const { notify } = useNotice();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } else {
          notify("复制失败，请手动选中复制", "error");
        }
      }}
    >
      {copied ? "已复制" : label}
    </button>
  );
}

export function Badge({ tone = "muted", children }: { tone?: string; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Spinner({ label = "加载中…" }: { label?: string }) {
  return <p className="muted">{label}</p>;
}
