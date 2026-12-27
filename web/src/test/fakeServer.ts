import { vi } from "vitest";

export interface Call {
  method: string;
  path: string;
  body: unknown;
  credentials: RequestCredentials | undefined;
}

type Handler = (body: unknown, call: Call) => { status?: number; json?: unknown } | undefined;

/** 以 "METHOD /path" 为键的最小 fetch 替身，记录每次调用。 */
export function fakeServer(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const path = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call = { method, path, body, credentials: init?.credentials };
    calls.push(call);
    const handler = routes[`${method} ${path}`];
    const result = handler ? handler(body, call) : { status: 404, json: { detail: "not found" } };
    const status = result?.status ?? (result?.json === undefined ? 204 : 200);
    const text = result?.json === undefined ? "" : JSON.stringify(result.json);
    return new Response(status === 204 ? null : text, { status });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}
