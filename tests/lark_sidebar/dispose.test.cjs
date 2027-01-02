// 卸载约定的运行时检查（node --test）：用假的 window / document 启动真实的 sidebar.js，
// 统计监听、observer、定时器、请求与注入节点，dispose() 后必须全部归零；运行中切换版本不残留、失败时回退。
// 由 tests/test_lark_sidebar_js.py 与 pre-commit 调用。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SIDEBAR_PATH = path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js');
const SIDEBAR_SOURCE = fs.readFileSync(SIDEBAR_PATH, 'utf8');
const SHL = require(SIDEBAR_PATH);
const BUNDLED_VERSION = /^var STICKERHUB_LARK_VERSION = '([^']+)';$/m.exec(SIDEBAR_SOURCE)[1];
// 以下后端地址均为虚构测试数据
const HOT_SERVER = 'https://sticker.example.test';
const HOT_FIRST_CHECK_MS = 15 * 1000;

const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// 真实 sidebar.js 改成另一个版本号（可在启动入口前插入代码）
function sidebarAs(version, prelude) {
  const src = SIDEBAR_SOURCE.replace(
    `var STICKERHUB_LARK_VERSION = '${BUNDLED_VERSION}';`, `var STICKERHUB_LARK_VERSION = '${version}';`,
  );
  return prelude ? src.replace('function stickerhubLarkBoot(win, doc, config) {', prelude + '\nfunction stickerhubLarkBoot(win, doc, config) {') : src;
}

// ---- 假 DOM：只实现 sidebar.js 启动与渲染用到的接口；事件监听按目标计数

function fakeNode(tag, registry) {
  const node = {
    nodeType: 1, tagName: String(tag).toUpperCase(), attrs: {}, children: [], parentNode: null,
    style: {}, listeners: [], textContent: '', value: '', disabled: false,
    get parentElement() { return this.parentNode; },
    get firstChild() { return this.children[0] || null; },
    get isConnected() {
      let top = this;
      while (top.parentNode) top = top.parentNode;
      return top === registry.documentElement;
    },
    get className() { return this.attrs.class || ''; },
    set className(v) { this.attrs.class = String(v); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    appendChild(c) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.children.push(c);
      return c;
    },
    insertBefore(c, ref) {
      if (c.parentNode) c.parentNode.removeChild(c);
      const i = ref ? this.children.indexOf(ref) : -1;
      c.parentNode = this;
      if (i === -1) this.children.push(c); else this.children.splice(i, 0, c);
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i === -1) throw new Error('not a child');
      this.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
    replaceChild(n, old) { this.insertBefore(n, old); this.removeChild(old); return old; },
    addEventListener(type, fn, opts) { this.listeners.push({ type, fn, capture: Boolean(opts === true || (opts && opts.capture)) }); },
    removeEventListener(type, fn, capture) {
      const cap = Boolean(capture === true || (capture && capture.capture));
      this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === cap));
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    closest() { return null; },
    contains(other) { for (let n = other; n; n = n.parentNode) if (n === this) return true; return false; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0, x: 0, y: 0 }; },
    classList: null,
  };
  const tokens = () => String(node.attrs.class || '').split(/\s+/).filter(Boolean);
  node.classList = {
    contains: (c) => tokens().includes(c),
    add: (c) => { if (!tokens().includes(c)) node.attrs.class = tokens().concat(c).join(' '); },
    remove: (c) => { node.attrs.class = tokens().filter((t) => t !== c).join(' '); },
  };
  return node;
}

function memoryStorage(initial) {
  const data = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    data,
  };
}

/*
 * 假浏览器环境。定时器与动画帧不自动运行：runFrames() / fire(ms) 手动触发；
 * fetch 按 URL 路由到 routes（函数返回响应或抛错），未命中时返回永不结束的请求（模拟进行中）。
 */
function browserEnv(storage) {
  const registry = {};
  const html = fakeNode('html', registry);
  registry.documentElement = html;
  const head = fakeNode('head', registry);
  const body = fakeNode('body', registry);
  html.appendChild(head);
  html.appendChild(body);
  const doc = {
    documentElement: html, head, body, activeElement: null, listeners: [],
    createElement: (tag) => fakeNode(tag, registry),
    createElementNS: (ns, tag) => fakeNode(tag, registry),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: html.addEventListener,
    removeEventListener: html.removeEventListener,
  };
  doc.listeners = [];
  doc.addEventListener = function (type, fn, opts) { doc.listeners.push({ type, fn, capture: Boolean(opts === true || (opts && opts.capture)) }); };
  doc.removeEventListener = function (type, fn, capture) {
    const cap = Boolean(capture === true || (capture && capture.capture));
    doc.listeners = doc.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === cap));
  };

  let nextId = 1;
  const timers = new Map(); // id -> { kind, fn, ms }
  const observers = new Set();
  const aborted = [];
  const routes = {};
  const requests = [];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() { observers.add(this); }
    disconnect() { observers.delete(this); }
  }
  class FakeAbortController {
    constructor() {
      const self = this;
      this.signal = { aborted: false };
      this.abort = () => { self.signal.aborted = true; aborted.push(self); };
    }
  }
  const win = {
    localStorage: memoryStorage(storage),
    listeners: [],
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2,
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    MutationObserver: FakeMutationObserver,
    AbortController: FakeAbortController,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { kind: 'timeout', fn, ms }); return id; },
    clearTimeout: (id) => { if (timers.has(id) && timers.get(id).kind === 'timeout') timers.delete(id); },
    setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { kind: 'interval', fn, ms }); return id; },
    clearInterval: (id) => { if (timers.has(id) && timers.get(id).kind === 'interval') timers.delete(id); },
    requestAnimationFrame: (fn) => { const id = nextId++; timers.set(id, { kind: 'frame', fn }); return id; },
    cancelAnimationFrame: (id) => { if (timers.has(id) && timers.get(id).kind === 'frame') timers.delete(id); },
    fetch: (url, init) => {
      const key = Object.keys(routes).find((k) => String(url).startsWith(k));
      requests.push({ url: String(url), init });
      if (!key) return new Promise(() => {});
      return Promise.resolve().then(() => routes[key](url, init));
    },
    addEventListener(type, fn, opts) { win.listeners.push({ type, fn, capture: Boolean(opts === true || (opts && opts.capture)) }); },
    removeEventListener(type, fn, capture) {
      const cap = Boolean(capture === true || (capture && capture.capture));
      win.listeners = win.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === cap));
    },
  };

  function runFrames() {
    for (const [id, t] of [...timers]) if (t.kind === 'frame') { timers.delete(id); t.fn(0); }
  }
  // 触发间隔为 ms 的 timeout（触发后移除）
  function fire(ms) {
    for (const [id, t] of [...timers]) if (t.kind === 'timeout' && t.ms === ms) { timers.delete(id); t.fn(); }
  }
  function counts() {
    const kinds = { timeout: 0, interval: 0, frame: 0 };
    timers.forEach((t) => { kinds[t.kind]++; });
    return {
      docListeners: doc.listeners.length, winListeners: win.listeners.length, observers: observers.size,
      headNodes: head.children.length, bodyNodes: body.children.length,
      timeouts: kinds.timeout, intervals: kinds.interval, frames: kinds.frame,
    };
  }
  return { win, doc, head, body, timers, routes, requests, aborted, runFrames, fire, counts };
}

const ZERO = { docListeners: 0, winListeners: 0, observers: 0, headNodes: 0, bodyNodes: 0, timeouts: 0, intervals: 0, frames: 0 };

function settingsStorage(extra) {
  return { [SHL.STORAGE_KEYS.settings]: JSON.stringify(Object.assign({ server: HOT_SERVER }, extra || {})) };
}

function serve(env, version, source) {
  const size = Buffer.byteLength(source, 'utf8');
  env.routes[HOT_SERVER + '/api/lark-sidebar/hot'] = () => ({
    ok: true, status: 200, json: async () => ({ protocol: 1, version, size }),
  });
  env.routes[HOT_SERVER + '/api/lark-sidebar/sidebar.js'] = () => ({ ok: true, status: 200, text: async () => source });
}

function quietly(fn) {
  const orig = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  return Promise.resolve().then(fn).finally(() => { console.error = orig; }).then(() => errors);
}

// 依次执行指定时长的定时器（每轮先让 Promise 回调跑完），用于等待面板里的异步流程
async function drainTimeouts(env, ms, rounds) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setImmediate(r));
    for (const [id, t] of [...env.timers]) if (t.kind === 'timeout' && t.ms <= ms) { env.timers.delete(id); t.fn(); }
  }
  await new Promise((r) => setImmediate(r));
}

function toastText(env) {
  const node = env.body.children.find((n) => n.attrs.id === 'shl-toast');
  return node ? node.textContent : '';
}

// 一个版本启动后（首帧已运行）的副作用快照：样式 1、渐变 defs + toast 2、document 捕获监听 3、resize 1、
// MutationObserver 1、轮询与热更新检查两个 interval、首次热更新检查 timeout
const ONE_INSTANCE = {
  docListeners: 3, winListeners: 1, observers: 1, headNodes: 1, bodyNodes: 2, timeouts: 1, intervals: 2, frames: 0,
};
// 切换后的新实例多一个提示（toast）的自动隐藏 timeout
const SWITCHED_INSTANCE = Object.assign({}, ONE_INSTANCE, { timeouts: 2 });

test('dispose() after boot removes every listener, observer, timer and injected node', () => {
  const env = browserEnv(settingsStorage());
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  const inst = env.win.__STICKERHUB_LARK__;
  assert.equal(inst.version, BUNDLED_VERSION);
  assert.equal(typeof inst.dispose, 'function');
  assert.deepEqual(env.counts(), ONE_INSTANCE);
  inst.dispose();
  assert.deepEqual(env.counts(), ZERO);
  assert.equal(env.win.__STICKERHUB_LARK__, undefined);
  inst.dispose(); // 重复调用无副作用
  assert.deepEqual(env.counts(), ZERO);
});

test('two rounds of boot then dispose leave nothing behind', () => {
  const env = browserEnv(settingsStorage());
  for (let round = 0; round < 2; round++) {
    SHL.stickerhubLarkLoad(env.win, env.doc);
    env.runFrames();
    assert.deepEqual(env.counts(), ONE_INSTANCE, `第 ${round + 1} 轮启动`);
    env.win.__STICKERHUB_LARK__.dispose();
    assert.deepEqual(env.counts(), ZERO, `第 ${round + 1} 轮卸载`);
  }
});

test('boot waiting for DOMContentLoaded is fully undone by dispose()', () => {
  const env = browserEnv(settingsStorage());
  const { head, body } = env.doc;
  env.doc.head = null;
  env.doc.body = null;
  // Loader 自己登记的 DOMContentLoaded 属于 Loader；这里直接启动 UI，看 UI 登记的等待监听
  const exp = SHL.evaluateHotScript(SIDEBAR_SOURCE, env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  assert.equal(env.doc.listeners.length, 1);
  inst.dispose();
  assert.equal(env.doc.listeners.length, 0);
  env.doc.head = head;
  env.doc.body = body;
  assert.deepEqual(env.counts(), ZERO);
});

test('a boot that throws during its first mount disposes what it already registered', () => {
  const env = browserEnv(settingsStorage());
  const exp = SHL.evaluateHotScript(SIDEBAR_SOURCE, env.win, env.doc);
  const create = env.doc.createElement;
  let n = 0;
  // 样式节点插入后再失败：已插入的样式必须被撤销
  env.doc.createElement = (tag) => { if (++n > 2) throw new TypeError('mount failed'); return create(tag); };
  assert.throws(() => exp.boot(env.win, env.doc, {}), TypeError);
  assert.deepEqual(env.counts(), ZERO);
  assert.equal(env.win.__STICKERHUB_LARK__, undefined);
});

test('a downloaded version takes effect immediately, twice in a row, without leftovers', async () => {
  const env = browserEnv(settingsStorage());
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  assert.equal(env.win.__STICKERHUB_LARK_LOADER__.source, 'bundled');

  // 第一次：内置版本 → 99.0.0
  serve(env, '99.0.0', sidebarAs('99.0.0'));
  env.fire(HOT_FIRST_CHECK_MS);
  await flush();
  const first = env.win.__STICKERHUB_LARK__;
  assert.equal(first.version, '99.0.0');
  const loader = env.win.__STICKERHUB_LARK_LOADER__;
  assert.equal(loader.source, 'remote');
  assert.equal(loader.running, '99.0.0');
  assert.equal(loader.bundled, BUNDLED_VERSION);
  env.runFrames();
  assert.deepEqual(env.counts(), SWITCHED_INSTANCE);
  assert.equal(toastText(env), 'StickerHub 已更新到 v99.0.0');

  // 第二次：99.0.0 → 99.0.1（由热更新版本自己完成切换）
  serve(env, '99.0.1', sidebarAs('99.0.1'));
  env.fire(HOT_FIRST_CHECK_MS);
  await flush();
  assert.equal(env.win.__STICKERHUB_LARK__.version, '99.0.1');
  assert.equal(loader.running, '99.0.1');
  env.runFrames();
  assert.deepEqual(env.counts(), SWITCHED_INSTANCE);
  assert.equal(toastText(env), 'StickerHub 已更新到 v99.0.1');
  // 缓存记录的是当前运行版本：下次打开飞书由内置 Loader 执行同一版本
  assert.equal(JSON.parse(env.win.localStorage.getItem(SHL.STORAGE_KEYS.hot)).version, '99.0.1');

  env.win.__STICKERHUB_LARK__.dispose();
  assert.deepEqual(env.counts(), ZERO);
});

test('a new version that fails to start is marked failed and the previous version keeps running', async () => {
  const env = browserEnv(settingsStorage());
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  serve(env, '99.0.0', sidebarAs('99.0.0', 'throw new TypeError("broken at load");'));
  const errors = await quietly(async () => {
    env.fire(HOT_FIRST_CHECK_MS);
    await flush();
  });
  assert.equal(errors.length, 1);
  const inst = env.win.__STICKERHUB_LARK__;
  assert.equal(inst.version, BUNDLED_VERSION);
  const loader = env.win.__STICKERHUB_LARK_LOADER__;
  assert.equal(loader.source, 'bundled');
  assert.equal(loader.running, BUNDLED_VERSION);
  assert.equal(loader.swapFailed, '99.0.0');
  assert.match(SHL.hotStatusText(loader), /v99\.0\.0 切换失败/);
  const stored = JSON.parse(env.win.localStorage.getItem(SHL.STORAGE_KEYS.hot));
  assert.equal(stored.source, undefined);
  assert.deepEqual([stored.failed.version, stored.failed.reason], ['99.0.0', 'TypeError']);
  env.runFrames();
  assert.deepEqual(env.counts(), SWITCHED_INSTANCE);
  assert.equal(toastText(env), `StickerHub v99.0.0 启动失败，已继续使用 v${BUNDLED_VERSION}`);
  // 之后的检查不会再下载或切换到失败的版本；重开飞书时内置 Loader 也不再执行它
  env.fire(HOT_FIRST_CHECK_MS);
  await flush();
  assert.equal(env.win.__STICKERHUB_LARK__, inst);
  const again = browserEnv(Object.fromEntries(env.win.localStorage.data));
  SHL.stickerhubLarkLoad(again.win, again.doc);
  assert.equal(again.win.__STICKERHUB_LARK_LOADER__.reason, 'failed_before');
  again.win.__STICKERHUB_LARK__.dispose();
  inst.dispose();
  assert.deepEqual(env.counts(), ZERO);
});

test('remote to remote: a failing newer version keeps the previous remote version running', async () => {
  const env = browserEnv(settingsStorage());
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  serve(env, '99.0.0', sidebarAs('99.0.0'));
  env.fire(HOT_FIRST_CHECK_MS);
  await flush();
  const remote = env.win.__STICKERHUB_LARK__;
  assert.equal(remote.version, '99.0.0');
  // 由热更新版本 99.0.0 切到 99.0.1，后者加载即抛错
  serve(env, '99.0.1', sidebarAs('99.0.1', 'throw new TypeError("broken at load");'));
  const errors = await quietly(async () => {
    env.fire(HOT_FIRST_CHECK_MS);
    await flush();
  });
  assert.equal(errors.length, 1);
  // 当前页恢复切换前的可用版本（远程 99.0.0，重新启动的新实例），不是内置版本
  const inst = env.win.__STICKERHUB_LARK__;
  assert.equal(inst.version, '99.0.0');
  assert.notEqual(inst, remote);
  const loader = env.win.__STICKERHUB_LARK_LOADER__;
  assert.equal(loader.source, 'remote');
  assert.equal(loader.running, '99.0.0');
  assert.equal(loader.swapFailed, '99.0.1');
  assert.match(SHL.hotStatusText(loader), /热更新版本 v99\.0\.0.*v99\.0\.1 切换失败/);
  const stored = JSON.parse(env.win.localStorage.getItem(SHL.STORAGE_KEYS.hot));
  assert.equal(stored.source, undefined);
  assert.equal(stored.failed.version, '99.0.1');
  env.runFrames();
  assert.deepEqual(env.counts(), SWITCHED_INSTANCE);
  assert.equal(toastText(env), 'StickerHub v99.0.1 启动失败，已继续使用 v99.0.0');
  // 下次打开飞书：缓存只剩失败记录，内置 Loader 按原规则回退内置版本
  const again = browserEnv(Object.fromEntries(env.win.localStorage.data));
  SHL.stickerhubLarkLoad(again.win, again.doc);
  assert.equal(again.win.__STICKERHUB_LARK_LOADER__.source, 'bundled');
  assert.equal(again.win.__STICKERHUB_LARK_LOADER__.reason, 'failed_before');
  assert.equal(again.win.__STICKERHUB_LARK__.version, BUNDLED_VERSION);
  again.win.__STICKERHUB_LARK__.dispose();
  inst.dispose();
  assert.deepEqual(env.counts(), ZERO);
});

test('a new version that throws during its first mount is rolled back cleanly', async () => {
  const env = browserEnv(settingsStorage());
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  // 新版本执行正常，但启动时（登记了 document 监听之后）抛错
  const src = sidebarAs('99.0.0').replace(
    '    mount();\n    fx.listen(doc, \'focusin\'',
    '    mount();\n    fx.listen(doc, \'keydown\', function () {});\n    throw new RangeError(\'boom\');\n    fx.listen(doc, \'focusin\'',
  );
  assert.notEqual(src, sidebarAs('99.0.0'));
  serve(env, '99.0.0', src);
  const errors = await quietly(async () => {
    env.fire(HOT_FIRST_CHECK_MS);
    await flush();
  });
  assert.equal(errors.length, 1);
  assert.equal(env.win.__STICKERHUB_LARK__.version, BUNDLED_VERSION);
  assert.equal(JSON.parse(env.win.localStorage.getItem(SHL.STORAGE_KEYS.hot)).failed.reason, 'RangeError');
  env.runFrames();
  assert.deepEqual(env.counts(), SWITCHED_INSTANCE); // 新版本登记的监听与节点都已撤销
  env.win.__STICKERHUB_LARK__.dispose();
  assert.deepEqual(env.counts(), ZERO);
});

test('with hot update off (safe mode) nothing is downloaded or switched', async () => {
  const env = browserEnv(settingsStorage({ hotUpdate: false }));
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  serve(env, '99.0.0', sidebarAs('99.0.0'));
  env.fire(HOT_FIRST_CHECK_MS);
  await flush();
  assert.equal(env.requests.length, 0);
  assert.equal(env.win.__STICKERHUB_LARK__.version, BUNDLED_VERSION);
  env.win.__STICKERHUB_LARK__.dispose();
});

test('an in-flight request is aborted on dispose and its callbacks never run', async () => {
  const env = browserEnv(settingsStorage());
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  // 元信息请求进行中（路由未命中，永不返回）时卸载
  env.fire(HOT_FIRST_CHECK_MS);
  await flush();
  assert.equal(env.requests.length, 1);
  env.win.__STICKERHUB_LARK__.dispose();
  assert.equal(env.aborted.length, 1);
  assert.equal(env.requests[0].init.signal.aborted, true);
  assert.deepEqual(env.counts(), ZERO);
});

test('dispose while the response body is still being read aborts it and drops every callback', async () => {
  const env = browserEnv(settingsStorage());
  SHL.stickerhubLarkLoad(env.win, env.doc);
  env.runFrames();
  // 元信息响应头已到，正文迟迟未到
  let resolveBody;
  env.routes[HOT_SERVER + '/api/lark-sidebar/hot'] = () => ({
    ok: true, status: 200, json: () => new Promise((r) => { resolveBody = r; }),
  });
  env.routes[HOT_SERVER + '/api/lark-sidebar/sidebar.js'] = () => ({ ok: true, status: 200, text: async () => sidebarAs('99.0.0') });
  env.fire(HOT_FIRST_CHECK_MS);
  await flush();
  assert.equal(typeof resolveBody, 'function');
  env.win.__STICKERHUB_LARK__.dispose();
  assert.equal(env.requests[0].init.signal.aborted, true);
  const source = sidebarAs('99.0.0');
  resolveBody({ protocol: 1, version: '99.0.0', size: Buffer.byteLength(source, 'utf8') });
  await flush();
  // 旧实例的回调没有继续：没有下载脚本、没有写缓存、没有启动新版本
  assert.equal(env.requests.length, 1);
  assert.equal(env.win.localStorage.getItem(SHL.STORAGE_KEYS.hot), null);
  assert.equal(env.win.__STICKERHUB_LARK__, undefined);
  assert.deepEqual(env.counts(), ZERO);
});

test('a request stays registered until its body is read; unread bodies are released next turn', async () => {
  const env = browserEnv({});
  const fx = SHL.createEffects(env.win);
  let resolveBody;
  env.routes['https://a.example.test/slow-body'] = () => ({
    ok: true, status: 200, json: () => new Promise((r) => { resolveBody = r; }),
  });
  const resp = await fx.fetch('https://a.example.test/slow-body');
  assert.equal(resp.status, 200);
  let got = null;
  resp.json().then((v) => { got = v; });
  env.fire(0); // 正文读取已开始：下一轮不移除
  assert.equal(fx.counts().requests, 1);
  resolveBody({ a: 1 });
  await flush();
  assert.deepEqual(got, { a: 1 });
  assert.equal(fx.counts().requests, 0);
  // 只看状态码不读正文：下一轮移除
  env.routes['https://a.example.test/status'] = () => ({ ok: false, status: 404 });
  const r2 = await fx.fetch('https://a.example.test/status');
  assert.equal(r2.ok, false);
  assert.equal(fx.counts().requests, 1);
  env.fire(0);
  assert.equal(fx.counts().requests, 0);
  assert.equal(fx.counts().timers, 0);
  // 正文读取中卸载：中止请求，正文结果不再回调
  const r3 = await fx.fetch('https://a.example.test/slow-body');
  let late = 0;
  r3.json().then(() => { late++; }, () => { late++; });
  fx.dispose();
  assert.equal(env.aborted.length, 1);
  resolveBody({ b: 2 });
  await flush();
  assert.equal(late, 0);
  assert.deepEqual(env.counts(), ZERO);
});

// ---- 登记器与切换时机的纯逻辑

test('createEffects tracks and undoes every kind of effect, then becomes a no-op', async () => {
  const env = browserEnv({});
  const fx = SHL.createEffects(env.win);
  const target = fakeNode('div', {});
  let fired = 0;
  const t1 = fx.timeout(() => { fired++; }, 5);
  fx.interval(() => { fired++; }, 10);
  fx.frame(() => { fired++; });
  const off = fx.listen(target, 'click', () => {}, true);
  fx.listen(env.win, 'resize', () => {});
  fx.observe(env.win.MutationObserver, () => {}, env.doc.body, {});
  fx.mount(env.doc.body, fakeNode('div', {}));
  let restored = 0;
  fx.onDispose(() => { restored++; });
  env.routes['https://a.example.test/slow'] = () => new Promise(() => {});
  let late = 0;
  fx.fetch('https://a.example.test/slow', { method: 'GET' }).then(() => { late++; }, () => { late++; });
  assert.deepEqual(fx.counts(), { timers: 3, listeners: 2, observers: 1, nodes: 1, requests: 1, cleanups: 1 });
  fx.clear(t1);
  off();
  assert.equal(target.listeners.length, 0);
  assert.equal(fx.counts().timers, 2);
  env.fire(5);
  assert.equal(fired, 0); // 已取消

  fx.dispose();
  assert.equal(fx.isDisposed(), true);
  assert.equal(restored, 1);
  assert.deepEqual(fx.counts(), { timers: 0, listeners: 0, observers: 0, nodes: 0, requests: 0, cleanups: 0 });
  assert.deepEqual(env.counts(), ZERO);
  assert.equal(env.aborted.length, 1);
  // 卸载后登记入口都是空操作
  assert.equal(fx.timeout(() => {}, 1), null);
  fx.listen(target, 'click', () => {});
  fx.mount(env.doc.body, fakeNode('div', {}));
  assert.equal(target.listeners.length, 0);
  assert.equal(env.doc.body.children.length, 0);
  await flush();
  assert.equal(late, 0);
});

test('guarded promises settle before dispose and never after', async () => {
  const env = browserEnv({});
  const fx = SHL.createEffects(env.win);
  env.routes['https://a.example.test/ok'] = () => ({ ok: true });
  const got = await fx.fetch('https://a.example.test/ok');
  assert.equal(got.ok, true);
  env.fire(0);
  assert.equal(fx.counts().requests, 0);
  let resolveHold;
  const held = new Promise((r) => { resolveHold = r; });
  let after = 0;
  fx.hold(held).then(() => { after++; });
  assert.equal(fx.busy(), true);
  fx.dispose();
  resolveHold('done');
  await flush();
  assert.equal(fx.busy(), false);
  assert.equal(after, 0);
});

test('hotSwapBlocker only allows switching when nothing is in progress', () => {
  const idle = {
    disposed: false, panelOpen: false, sending: false, hotBusy: false, diagBusy: false, loginBusy: false, recentBusy: false,
  };
  assert.equal(SHL.hotSwapBlocker(idle), '');
  assert.equal(SHL.hotSwapBlocker(null), 'disposed');
  for (const [k, reason] of [
    ['disposed', 'disposed'], ['panelOpen', 'panel_open'], ['sending', 'sending'],
    ['hotBusy', 'hot_busy'], ['diagBusy', 'diag_busy'], ['loginBusy', 'login_busy'], ['recentBusy', 'recent_busy'],
  ]) {
    assert.equal(SHL.hotSwapBlocker(Object.assign({}, idle, { [k]: true })), reason);
  }
});

// 已发布的最后一个没有卸载能力的版本：装着它的客户端必须把当前版本当作新版本下载并在重开后执行
const LAST_RELEASED_WITHOUT_DISPOSE = '1.8.1';

test('a client with the released 1.8.1 bundled accepts the current version as a hot update', () => {
  assert.equal(SHL.isNewerVersion(BUNDLED_VERSION, LAST_RELEASED_WITHOUT_DISPOSE), true);
  const size = Buffer.byteLength(SIDEBAR_SOURCE, 'utf8');
  const meta = SHL.parseHotMeta({ protocol: 1, version: BUNDLED_VERSION, size });
  // 运行中的 1.8.1 后台检查：下载（不是 not_newer）
  assert.equal(SHL.planHotUpdate(meta, null, HOT_SERVER, LAST_RELEASED_WITHOUT_DISPOSE, 1), 'download');
  assert.equal(SHL.validateHotScript(SIDEBAR_SOURCE, meta, 1), '');
  // 重开飞书：内置 1.8.1 的 Loader 选中缓存的当前版本执行
  const store = SHL.hotStoreEntry(HOT_SERVER, meta, SIDEBAR_SOURCE, 1, 1);
  const pick = SHL.hotCandidate(store, {
    enabled: true, server: HOT_SERVER, bundledVersion: LAST_RELEASED_WITHOUT_DISPOSE, protocol: 1,
  });
  assert.equal(pick.entry, store);
  // 执行后导出的版本与缓存一致，Loader 的核对能通过
  const exp = SHL.evaluateHotScript(SIDEBAR_SOURCE, {}, {});
  assert.equal(exp.version, BUNDLED_VERSION);
  assert.equal(exp.protocol, 1);
});

test('hotSwapTarget picks what the Loader would run, unless it is already running', () => {
  const source = sidebarAs('99.0.0');
  const store = { server: HOT_SERVER, version: '99.0.0', protocol: 1, size: 1, fetchedAt: 1, source };
  const opts = { enabled: true, server: HOT_SERVER, bundledVersion: BUNDLED_VERSION, protocol: 1, running: BUNDLED_VERSION };
  assert.equal(SHL.hotSwapTarget(store, opts), store);
  assert.equal(SHL.hotSwapTarget(store, Object.assign({}, opts, { running: '99.0.0' })), null);
  assert.equal(SHL.hotSwapTarget(store, Object.assign({}, opts, { enabled: false })), null);
  assert.equal(SHL.hotSwapTarget(store, Object.assign({}, opts, { server: 'https://other.example.test' })), null);
  assert.equal(SHL.hotSwapTarget(SHL.markHotFailed(store, 'TypeError', 1), opts), null);
  assert.equal(SHL.hotSwapTarget(null, opts), null);
});

test('sending blocks the switch until it finishes', async () => {
  const env = browserEnv({});
  const fx = SHL.createEffects(env.win);
  let finish;
  fx.hold(new Promise((r) => { finish = r; }));
  const blocker = () => SHL.hotSwapBlocker({ disposed: fx.isDisposed(), sending: fx.busy() });
  assert.equal(blocker(), 'sending');
  finish();
  await flush();
  assert.equal(blocker(), '');
});

// ---- 表情面板改版（AKKIA-812）：挂到一个假的原生面板上，走一遍渲染、跳转、右键菜单与页签切换，最后卸载归零。
// 面板定位依赖真实 DOM 几何，这里在启动前替换定位函数（只在本测试加载的副本里生效）；贴纸 key 与地址均为虚构数据
const PANEL_PRELUDE = [
  'SHL.describeEmojiPanels = function (doc) { return doc.__testPanels || []; };',
  "SHL.classifyPanel = function () { return 'chat'; };",
].join('\n');

function findAll(node, pred, out = []) {
  if (!node || !node.children) return out;
  if (pred(node)) out.push(node);
  node.children.forEach((c) => findAll(c, pred, out));
  return out;
}
const byClass = (node, cls) => findAll(node, (n) => String(n.attrs.class || '').split(/\s+/).includes(cls));
function fire(node, type, extra) {
  const ev = Object.assign({ type, target: node, preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 }, extra || {});
  node.listeners.filter((l) => l.type === type).forEach((l) => l.fn(ev));
  return ev;
}
function textOf(node) {
  return (node.textContent || '') + node.children.map((c) => (c.nodeType === 1 ? textOf(c) : c.textContent || '')).join('');
}
function panelSticker(key) {
  return { image: { key, origin: { key, urls: ['https://cdn.example.test/o/' + key + '.gif'], width: 100, height: 100 } }, smallUrl: '' };
}

// 模拟的原生面板环境：宿主 Fiber 挂在 HostRoot.current 下（读取走当前提交树）；Cats 包 30 张，后面两个包各 1 张
function panelEnv(opts) {
  const o = opts || {};
  const token = o.token === undefined ? 'fake-token' : o.token;
  const fp = SHL.configFingerprint(HOT_SERVER, token);
  const parsed = SHL.parseSyncResponse({
    version: 1, packs: [
      {
        id: 1, name: 'Cats', cover_url: HOT_SERVER + '/api/media/1',
        items: Array.from({ length: 30 }, (_, i) => ({ id: 100 + i, emoji: '😺', url: HOT_SERVER + '/api/media/' + (100 + i) })),
      },
      { id: 2, name: 'A very long pack name that should be truncated', cover_url: null, items: [{ id: 20, emoji: '🐶', url: HOT_SERVER + '/api/media/20' }] },
    ],
  });
  const storage = token ? Object.assign(settingsStorage({ token }), {
    stickerhub_lark_cache: JSON.stringify({ fp, fetchedAt: Date.now(), packs: parsed.packs, latestSidebar: '' }),
  }) : settingsStorage();
  const env = browserEnv(storage);
  // 原生面板：根容器下是原生内容区与原生底栏；根容器的 Fiber 上能读到 ❤️ 收藏与原生贴纸包
  const nativeBody = env.doc.createElement('div');
  nativeBody.className = 'emoji-panel-body';
  const nativeBar = env.doc.createElement('div');
  nativeBar.className = 'sticker-set-toolbar';
  const panelRoot = env.doc.createElement('div');
  panelRoot.className = 'emoji';
  panelRoot.appendChild(nativeBody);
  panelRoot.appendChild(nativeBar);
  const host = {
    tag: 5, stateNode: panelRoot, child: null, sibling: null, memoizedState: null,
    memoizedProps: {
      customizedStickers: [panelSticker('img_v3_fav_a'), panelSticker('img_v3_fav_b')],
      userStickerSets: [{ stickerSetId: '9001', title: '飞书测试包', icon: 'https://cdn.example.test/icon.png', stickers: [panelSticker('img_v3_set_a')] }],
    },
  };
  const current = { tag: 3, child: host, sibling: null, return: null };
  const hostRoot = { tag: 3, stateNode: { current }, return: null };
  host.return = current;
  current.stateNode = hostRoot.stateNode;
  panelRoot['__reactFiber$test'] = host;
  env.body.appendChild(panelRoot);
  env.doc.__testPanels = [{ root: panelRoot, popup: panelRoot, scroller: nativeBody, rect: { x: 0, y: 0, w: 420, h: 364 }, reaction: false, geometry: true }];
  return { env, panelRoot, nativeChildren: panelRoot.children.slice() };
}

// 内容区：视口 400px，scrollTop 受滚动上限约束（列表高度 - 视口高度），与浏览器一致
function clampScroll(content) {
  let top = 0;
  Object.defineProperty(content, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(content, 'clientWidth', { configurable: true, get: () => 416 });
  Object.defineProperty(content, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (v) => {
      const list = content.children.find((c) => String(c.attrs.class || '').includes('shl-vlist'));
      const height = list ? parseFloat(list.style.height) || 0 : 0;
      top = Math.max(0, Math.min(Number(v) || 0, height - 400));
    },
  });
}

test('the unified sticker panel renders, jumps, opens the context menu, switches tabs and disposes cleanly', async () => {
  const { env, panelRoot, nativeChildren } = panelEnv();

  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();

  // 顶栏插在最前，覆盖层在最后；默认显示「表情」统一面板
  const [bar] = byClass(panelRoot, 'shl-bar');
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  assert.equal(panelRoot.children[0], bar);
  assert.equal(panelRoot.children.at(-1), overlay);
  assert.deepEqual(panelRoot.children.slice(1, 3), nativeChildren);
  assert.match(overlay.className, /\bopen\b/);
  assert.deepEqual(byClass(bar, 'shl-mode').map(textOf), ['Emoji', '表情']);
  assert.match(byClass(bar, 'shl-mode')[1].className, /active/);

  // 滚动流：分区标题依次为最近使用、飞书收藏、同步包、飞书原生包（按需渲染，可见区域附近的行都在）
  // 按需渲染：只有视口附近的分区标题已渲染（Cats 有 30 张，后面的包还没渲染）
  const headers = byClass(overlay, 'shl-row-h').map((h) => textOf(h).replace(/\d+$/, ''));
  assert.deepEqual(headers, ['🕘 最近使用', '❤️ 飞书收藏', 'Cats']);
  assert.equal(byClass(overlay, 'shl-add').length, 1); // ❤️ 第一格 ＋
  // 底栏：⚙ | 🕘 ❤️ Cats 长名包 飞书测试包
  const navButtons = byClass(byClass(overlay, 'shl-nav-tabs')[0], 'shl-navbtn');
  assert.equal(navButtons.length, 5);
  assert.match(navButtons[0].className, /active/);
  // 点底栏图标滚动到对应分区并高亮
  fire(navButtons[2], 'click');
  const content = byClass(overlay, 'shl-content')[0];
  assert.ok(content.scrollTop > 0);
  assert.match(byClass(byClass(overlay, 'shl-nav-tabs')[0], 'shl-navbtn')[2].className, /active/);

  // 有滚动上限时：点尾部的短分区，滚动事件到来后高亮不回退；手动滚到底高亮最后一个分区
  clampScroll(content);
  fire(byClass(bar, 'shl-mode')[1], 'click'); // 按 400px 视口重新排版
  const activeNav = () => byClass(byClass(overlay, 'shl-nav-tabs')[0], 'shl-navbtn').findIndex((b) => /active/.test(b.className));
  for (const idx of [3, 4]) {
    fire(byClass(byClass(overlay, 'shl-nav-tabs')[0], 'shl-navbtn')[idx], 'click');
    fire(content, 'scroll');
    assert.equal(activeNav(), idx, '点击第 ' + idx + ' 个分区后滚动');
  }
  fire(byClass(byClass(overlay, 'shl-nav-tabs')[0], 'shl-navbtn')[0], 'click');
  fire(content, 'scroll');
  assert.equal(activeNav(), 0);
  content.scrollTop = 1e9;
  fire(content, 'scroll');
  assert.equal(activeNav(), 4);
  // 包名超长时标题行悬停显示全名
  const longHeader = byClass(overlay, 'shl-row-h').find((h) => textOf(h).startsWith('A very long'));
  assert.equal(longHeader.attrs.title, 'A very long pack name that should be truncated');
  fire(byClass(byClass(overlay, 'shl-nav-tabs')[0], 'shl-navbtn')[1], 'click'); // 回到飞书收藏
  fire(content, 'scroll');
  assert.equal(activeNav(), 1);

  // 右键飞书收藏：发送、复制为图片、从飞书收藏删除
  const favRow = byClass(overlay, 'shl-row-c').find((r) => r.children[0] && String(r.children[0].attrs.class).includes('shl-add'));
  fire(favRow.children[1], 'contextmenu');
  const [menu] = byClass(overlay, 'shl-menu');
  assert.deepEqual(menu.children.map(textOf), ['发送', '复制为图片', '从飞书收藏删除']);
  // 点「从飞书收藏删除」直接删除，不弹确认层（与飞书原生右键菜单一致）
  fire(menu.children[2], 'click');
  assert.equal(byClass(overlay, 'shl-menu').length, 0);
  assert.equal(findAll(overlay, (n) => /shl-confirm/.test(String(n.attrs.class || ''))).length, 0);
  // 假数据没有飞书贴纸编号、也没有原生 ❤️ 列表组件 → 不调用任何删除，退回切到飞书原生收藏由用户删除
  await drainTimeouts(env, 100, 30);
  assert.doesNotMatch(overlay.className, /\bopen\b/);
  assert.match(toastText(env), /。.*右键这张贴纸选择删除/);

  // 顶栏页签切换并记住：Emoji 页同样盖住原生面板，显示 Emoji 分区（假数据读不到原生 Emoji 时保留提示分区）
  fire(byClass(bar, 'shl-mode')[1], 'click');
  assert.match(overlay.className, /\bopen\b/);
  fire(byClass(bar, 'shl-mode')[0], 'click');
  assert.match(overlay.className, /\bopen\b/);
  assert.match(byClass(bar, 'shl-mode')[0].className, /\bactive\b/);
  assert.equal(JSON.parse(env.win.localStorage.getItem('stickerhub_lark_panel_tab')), 'emoji');
  assert.ok(byClass(overlay, 'shl-row-h').some((h) => textOf(h).indexOf('飞书表情') !== -1));

  // ⚙ 进入设置页，顶部有「← 返回」
  fire(byClass(bar, 'shl-mode')[1], 'click');
  fire(byClass(overlay, 'shl-nav')[0].children[0], 'click');
  const back = byClass(overlay, 'shl-back')[0];
  assert.equal(textOf(back), '← 返回');
  fire(back, 'click');
  assert.ok(byClass(overlay, 'shl-vlist').length === 1);

  inst.dispose();
  assert.deepEqual(panelRoot.children, nativeChildren); // 原生面板恢复原样
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

test('status hints sit above the scroll area so jump offsets start at the list', () => {
  const { env, panelRoot } = panelEnv({ token: '' });
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const [content] = byClass(overlay, 'shl-content');
  const [msg] = byClass(overlay, 'shl-msg');
  assert.match(textOf(msg), /登录/);
  assert.ok(!content.contains(msg)); // 提示不在滚动区里
  assert.match(String(content.children[0].attrs.class), /shl-vlist/);
  inst.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

// 简易选择器：只支持 .类名 / 标签名、后代组合（空格）与逗号，足够覆盖原生面板的查询
function matchSimple(n, sel) {
  if (sel.startsWith('.')) return String(n.attrs.class || '').split(/\s+/).includes(sel.slice(1));
  return n.tagName === sel.toUpperCase();
}
function queryAll(rootNode, selector) {
  const out = [];
  selector.split(',').map((x) => x.trim().split(/\s+/)).forEach((parts) => {
    findAll(rootNode, (n) => n !== rootNode && matchSimple(n, parts[parts.length - 1])).forEach((n) => {
      let ok = true;
      let cur = n.parentNode;
      for (let i = parts.length - 2; i >= 0 && ok; i--) {
        while (cur && cur !== rootNode.parentNode && !matchSimple(cur, parts[i])) cur = cur.parentNode;
        if (!cur || cur === rootNode.parentNode) ok = false; else cur = cur.parentNode;
      }
      if (ok && !out.includes(n)) out.push(n);
    });
  });
  return out;
}
function withQuery(node) {
  findAll(node, () => true).forEach((n) => {
    n.querySelectorAll = (sel) => queryAll(n, sel);
    n.querySelector = (sel) => queryAll(n, sel)[0] || null;
  });
}

// 在设置页点「立即采集并复制」，从剪贴板拿到诊断 JSON 的 stickerPanel 分区（假环境里没有的运行时探测会按失败结算）
async function collectStickerPanel(env, panelRoot) {
  let copied = '';
  env.win.navigator.clipboard.writeText = (text) => { copied = text; return Promise.resolve(); };
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  fire(byClass(overlay, 'shl-nav')[0].children[0], 'click'); // ⚙
  const btn = findAll(overlay, (n) => n.tagName === 'BUTTON' && textOf(n) === '立即采集并复制')[0];
  fire(btn, 'click');
  for (let i = 0; i < 20 && !copied; i++) {
    await flush();
    for (const [id, t] of [...env.timers]) if (t.kind === 'timeout' && t.ms <= 3000) { env.timers.delete(id); t.fn(); }
  }
  assert.ok(copied, '诊断已复制');
  return JSON.parse(copied).stickerPanel;
}

// 实机结构的模拟原生面板：底栏 ＋、😀、❤️、原生包（没有 .toolbar-item），内容区有一个飞书已加载完成的收藏格子
function nativeFixture(opts) {
  const o = opts || {};
  const { env, panelRoot } = panelEnv();
  const doc = env.doc;
  const mk = (tag, cls, children) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    (children || []).forEach((c) => n.appendChild(c));
    return n;
  };
  // 原生底栏（1.8.5 实机结构）：＋ 商店 | 页签滚动区（😀、❤️、原生包）| 齿轮管理
  const names = o.names || (o.leading ? ['t-unknown'] : []).concat(['t-emoji', 't-fav', 't-set']);
  const tabs = names.map((c, i) => mk('div', 'tab ' + c + (o.extraClass && o.extraClass[i] ? ' ' + o.extraClass[i] : '')));
  const setIdx = names.indexOf('t-set');
  const clicks = [];
  tabs.forEach((t, i) => { t.click = () => clicks.push(names[i]); });
  const store = mk('div', 'sticker-store');
  const setting = mk('div', 'sticker-setting');
  store.click = () => clicks.push('store');
  setting.click = () => clicks.push('setting');
  const icon = mk('img');
  Object.assign(icon, { complete: true, naturalWidth: 24, currentSrc: 'blob:file:///set-icon' });
  tabs[setIdx].appendChild(icon);
  const nativeBar = panelRoot.children[1];
  nativeBar.appendChild(store);
  nativeBar.appendChild(mk('div', 'sticker-sets-scroller', [mk('div', 'list', tabs)]));
  nativeBar.appendChild(setting);
  // 已渲染的原生收藏格子：图片由飞书加载完成
  const cellImg = mk('img');
  Object.assign(cellImg, { complete: true, naturalWidth: 100, currentSrc: 'blob:file:///native-fav-a' });
  const cell = mk('div', 'base-image sticker-img-wrapper', [cellImg]);
  panelRoot.children[0].appendChild(cell);
  withQuery(panelRoot);
  // 多一个原生包（排在前面，页签上读不到它的包标识）
  if (o.extraSet) {
    const props = panelRoot['__reactFiber$test'].memoizedProps;
    props.userStickerSets = [{ stickerSetId: '9000', title: '飞书测试包二', icon: '', stickers: [panelSticker('img_v3_set_b')] }].concat(props.userStickerSets);
  }
  // 当前提交树：面板宿主 Fiber 下挂着页签（原生包页签的组件 props 带 stickerSetId）与格子（组件 props 带图片 key）
  const host = panelRoot['__reactFiber$test'];
  const fiber = (props, tag, stateNode, children) => {
    const f = { tag, memoizedProps: props, memoizedState: null, stateNode, child: null, sibling: null, return: null };
    (children || []).forEach((c, i, arr) => { c.return = f; if (i === 0) f.child = c; if (arr[i + 1]) c.sibling = arr[i + 1]; });
    return f;
  };
  const tabFibers = tabs.map((t, i) => fiber(i === setIdx ? { stickerSet: { stickerSetId: '9001' } } : {}, 0, null,
    [fiber({ className: t.className }, 5, t, [])]));
  const cellFiber = fiber({ imageSource: { source: { key: 'img_v3_fav_a' } } }, 11, null,
    [fiber({ className: 'base-image sticker-img-wrapper' }, 5, cell, [])]);
  const kids = tabFibers.concat([cellFiber]);
  kids.forEach((c, i) => { c.return = host; if (i === 0) host.child = c; if (kids[i + 1]) c.sibling = kids[i + 1]; });

  const tick = () => {
    for (const [, t] of [...env.timers]) if (t.kind === 'interval' && t.ms === 400) { t.fn(); break; }
    env.runFrames();
  };
  const fireTimeout = (ms) => env.fire(ms);
  return { env, panelRoot, tabs, clicks, cell, cellImg, cellFiber, host, tick, fireTimeout };
}

test('deleting a favorite confirmed by the native list component updates the panel at once and stays correct', async () => {
  const { env, panelRoot } = panelEnv();
  // 两张虚构收藏补上飞书贴纸编号；原生 ❤️ 列表组件（唯一）挂在面板宿主下，与外层缓存共用同一批对象
  const host = panelRoot['__reactFiber$test'];
  const favs = host.memoizedProps.customizedStickers;
  favs.forEach((f, i) => { f.stickerId = 'sid-' + i; });
  const calls = [];
  const inst = {
    props: { customizedStickers: favs.slice() },
    deleteSticker(sticker, lock) {
      calls.push(sticker.stickerId);
      lock.unlock();
      // 只让组件换成剩余一张的新数组：不派发 action，外层缓存保持旧的两张
      inst.props = { customizedStickers: inst.props.customizedStickers.filter((x) => x !== sticker) };
      ownerFiber.memoizedProps = inst.props;
      return new Promise(() => {});
    },
  };
  const ownerFiber = { tag: 1, stateNode: inst, memoizedProps: inst.props, child: null, sibling: null, return: host };
  host.child = ownerFiber;

  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const sidebar = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [bar] = byClass(panelRoot, 'shl-bar');
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const favRow = () => byClass(overlay, 'shl-row-c').find((r) => r.children[0] && String(r.children[0].attrs.class).includes('shl-add'));
  const favCells = () => favRow().children.length - 1; // 去掉第一格 ＋
  assert.equal(favCells(), 2);

  fire(favRow().children[2], 'contextmenu'); // 第二张收藏
  fire(byClass(overlay, 'shl-menu')[0].children[2], 'click'); // 直接删除，没有确认层
  await drainTimeouts(env, 200, 10);
  assert.deepEqual(calls, ['sid-1']);
  assert.match(toastText(env), /已从飞书收藏删除/);
  assert.match(overlay.className, /\bopen\b/);
  assert.equal(favCells(), 1); // 格子立即消失

  // 轮询重读（外层缓存仍是两张）与切换页签回来后都不回退
  for (const [, t] of [...env.timers]) if (t.kind === 'interval' && t.ms === 400) t.fn();
  assert.equal(favCells(), 1);
  fire(byClass(bar, 'shl-mode')[0], 'click');
  fire(byClass(bar, 'shl-mode')[1], 'click');
  for (const [, t] of [...env.timers]) if (t.kind === 'interval' && t.ms === 400) t.fn();
  assert.equal(favCells(), 1);

  sidebar.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

test('the ＋ cell opens Feishu\'s own add-sticker picker under the panel, and falls back to the native ❤️ page without it', async () => {
  const { env, panelRoot } = panelEnv();
  // 原生 ❤️ 页的 ＋：默认还没渲染，切到原生 ❤️ 页后才出现
  const nativeAdd = env.doc.createElement('div');
  nativeAdd.className = 'customized-sticker-item add-sticker-btn';
  let nativeClicks = 0;
  nativeAdd.click = () => { nativeClicks++; };
  let favTabShown = false;
  let withButton = true;
  const origQuery = panelRoot.querySelectorAll;
  panelRoot.querySelectorAll = (sel) => (sel === SHL.NATIVE_ADD_FAVORITE_SEL ? (favTabShown && withButton ? [nativeAdd] : []) : origQuery.call(panelRoot, sel));

  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const sidebar = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const plus = () => byClass(overlay, 'shl-add')[0];
  // 原生 ❤️ 页已渲染（切页签由删除用例覆盖）：直接点它的 ＋
  favTabShown = true;
  fire(plus(), 'click');
  await drainTimeouts(env, 200, 5);
  assert.equal(nativeClicks, 1);
  assert.match(overlay.className, /\bopen\b/); // 我们的面板保持打开
  assert.match(toastText(env), /飞书弹出的窗口里选择图片/);
  // 找不到原生 ＋：不乱点，退回切到飞书原生收藏
  withButton = false;
  fire(plus(), 'click');
  await drainTimeouts(env, 200, 25);
  assert.equal(nativeClicks, 1);
  assert.doesNotMatch(overlay.className, /\bopen\b/);
  assert.match(toastText(env), /＋ 添加表情/);

  sidebar.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

test('switching to Emoji while waiting for the native ＋ cancels the add: no late ❤️ click, fallback or toast', async () => {
  const { env, panelRoot, clicks } = nativeFixture();
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const sidebar = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [bar] = byClass(panelRoot, 'shl-bar');
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const plus = () => byClass(overlay, 'shl-add')[0];
  // 没有原生 ＋：点统一面板 ＋ 后先切到 ❤️ 等待，用户随即点顶栏 Emoji
  fire(plus(), 'click');
  assert.deepEqual(clicks, ['t-fav']);
  fire(byClass(bar, 'shl-mode')[0], 'click');
  const toastBefore = toastText(env);
  await drainTimeouts(env, 200, 25);
  assert.deepEqual(clicks, ['t-fav', 't-emoji']); // 最后停在 Emoji，没有迟到的 ❤️
  assert.match(byClass(bar, 'shl-mode')[0].className, /\bactive\b/); // Emoji 页（覆盖层显示 Emoji 分区）
  assert.equal(toastText(env), toastBefore); // 没有退路提示
  assert.equal(JSON.parse(env.win.localStorage.getItem('stickerhub_lark_panel_tab')), 'emoji');

  // 回到「表情」后还能发起新的添加；一直停在原面板时照常超时并走退路
  fire(byClass(bar, 'shl-mode')[1], 'click');
  clicks.length = 0;
  fire(plus(), 'click');
  assert.deepEqual(clicks, ['t-fav']);
  await drainTimeouts(env, 200, 25);
  assert.deepEqual(clicks, ['t-fav', 't-fav']);
  assert.doesNotMatch(overlay.className, /\bopen\b/);
  assert.match(toastText(env), /＋ 添加表情/);

  sidebar.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

test('native images are borrowed from rendered native cells and native tabs are recognised inside the scroller', async () => {
  const { env, panelRoot, clicks, cellImg, cellFiber, tick } = nativeFixture();
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const favImg = () => findAll(overlay, (n) => n.tagName === 'IMG' && n.attrs['data-shl-native-key'] === 'img_v3_fav_a')[0];
  // 首次渲染：只有原生数据里的地址（实机在我们的节点里加载不了）
  assert.equal(favImg().src, 'https://cdn.example.test/o/img_v3_fav_a.gif');
  // 下一轮 tick 从已渲染的原生格子借到原图；之后渲染的格子直接使用
  tick();
  fire(byClass(panelRoot, 'shl-bar')[0].children[1], 'click'); // 重画
  assert.equal(favImg().src, 'blob:file:///native-fav-a');
  // 换页：同一个格子换成另一张贴纸（key 与等长的地址都变了，格子数量与加载状态不变）也要收到
  cellFiber.memoizedProps = { imageSource: { source: { key: 'img_v3_fav_b' } } };
  cellImg.currentSrc = 'blob:file:///native-fav-b';
  tick();
  fire(byClass(panelRoot, 'shl-bar')[0].children[1], 'click');
  const favB = findAll(overlay, (n) => n.tagName === 'IMG' && n.attrs['data-shl-native-key'] === 'img_v3_fav_b')[0];
  assert.equal(favB.src, 'blob:file:///native-fav-b');
  // 借来的地址失效、也没有其他来源：诊断记录最后失败的来源，而不是「从未有图」
  favB.listeners.filter((l) => l.type === 'error').forEach((l) => l.fn({}));
  favB.listeners.filter((l) => l.type === 'error').forEach((l) => l.fn({}));
  const panel = await collectStickerPanel(env, panelRoot);
  const rowB = panel.cells.rows.find((r) => r.section === 'favorites' && r.index === 1);
  assert.deepEqual(rowB, { section: 'favorites', index: 1, source: 'original', result: 'error' });
  assert.equal(panel.tabs.emoji, 0);
  assert.equal(panel.tabs.favorites, 1);
  assert.equal(panel.tabs.method, 'set_fiber');
  assert.equal(panel.harvest.captured, 2);
  // 诊断原样记录见过的地址（只进自己的后端），blob: 不需要学习协议
  assert.deepEqual(panel.harvest.schemes, []);
  assert.ok(panel.gif.seen.some((x) => x.key === 'img_v3_fav_b' && x.srcs[0].src === 'blob:file:///native-fav-b' && x.srcs[0].from === 'panel'));
  fire(byClass(overlay, 'shl-back')[0], 'click');
  // 原生包底栏封面用原生页签上的图标
  const navImgs = findAll(byClass(overlay, 'shl-nav-tabs')[0], (n) => n.tagName === 'IMG');
  assert.ok(navImgs.some((n) => n.src === 'blob:file:///set-icon'));
  // Emoji 页签点的是 😀，不是 ＋ 商店或 ❤️
  const [bar] = byClass(panelRoot, 'shl-bar');
  clicks.length = 0;
  fire(byClass(bar, 'shl-mode')[0], 'click');
  assert.deepEqual(clicks, ['t-emoji']);
  // 右键删除收藏的退路切到 ❤️
  fire(byClass(bar, 'shl-mode')[1], 'click');
  const favRow = byClass(overlay, 'shl-row-c').find((r) => r.children[0] && String(r.children[0].attrs.class).includes('shl-add'));
  clicks.length = 0;
  fire(favRow.children[1], 'contextmenu');
  fire(byClass(overlay, 'shl-menu')[0].children[2], 'click');
  await drainTimeouts(env, 100, 30);
  // 先在面板下面切到 ❤️ 找列表组件，找不到时退路再切一次 ❤️；从不点别的页签
  assert.ok(clicks.length >= 1 && clicks.every((c) => c === 't-fav'));

  inst.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

test('custom image schemes of loaded Feishu stickers are learned and animated chat stickers win over static panel cells', async () => {
  const { env, panelRoot, cell, cellImg, tick } = nativeFixture();
  // 实机形态（虚构协议名与地址）：面板格子是静态首帧，聊天消息里同一张贴纸在播放动图，两者都用飞书自己的图片协议
  cell.className = 'base-image sticker-img-wrapper sticker-wrapper-static';
  cellImg.currentSrc = 'lark-fictional://resource/img_v3_fav_a?frame=first';
  const chatImg = env.doc.createElement('img');
  Object.assign(chatImg, { complete: true, naturalWidth: 240, naturalHeight: 200, currentSrc: 'lark-fictional://resource/img_v3_fav_a?frame=all' });
  const chatCell = env.doc.createElement('div');
  chatCell.className = 'base-image sticker-img-wrapper';
  chatCell.appendChild(chatImg);
  const message = env.doc.createElement('div');
  message.className = 'message-item sticker-message';
  message.appendChild(chatCell);
  env.body.appendChild(message);
  withQuery(message);
  // 聊天格子的 Fiber：宿主节点往上一层组件带图片 key（DOM 上挂的是宿主 Fiber）
  const chatComp = { tag: 11, memoizedProps: { imageSource: { source: { key: 'img_v3_fav_a' } } }, return: null };
  chatCell['__reactFiber$test'] = { tag: 5, stateNode: chatCell, memoizedProps: { className: chatCell.className }, return: chatComp, alternate: null };
  // 聊天格子里的脚本协议不会被学习
  const evilImg = env.doc.createElement('img');
  Object.assign(evilImg, { complete: true, naturalWidth: 10, currentSrc: 'javascript:alert(1)' });
  const evilCell = env.doc.createElement('div');
  evilCell.className = 'base-image sticker-img-wrapper';
  evilCell.appendChild(evilImg);
  env.body.appendChild(evilCell);
  withQuery(evilCell);
  evilCell['__reactFiber$test'] = { tag: 5, stateNode: evilCell, memoizedProps: {}, return: { tag: 11, memoizedProps: { imageSource: { source: { key: 'img_v3_fav_b' } } } } };
  env.doc.querySelectorAll = (sel) => (/sticker-img-wrapper/.test(sel) ? queryAll(env.body, sel) : []);
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const shown = (key) => findAll(overlay, (n) => n.tagName === 'IMG' && n.attrs['data-shl-native-key'] === key)[0];
  tick();
  fire(byClass(panelRoot, 'shl-bar')[0].children[1], 'click'); // 重画：动图优先于面板格子的静态首帧
  assert.equal(shown('img_v3_fav_a').src, 'lark-fictional://resource/img_v3_fav_a?frame=all');
  assert.notEqual(shown('img_v3_fav_b').src, 'javascript:alert(1)'); // 脚本协议不学习、不借用
  const panel = await collectStickerPanel(env, panelRoot);
  assert.deepEqual(panel.harvest.schemes, ['lark-fictional']);
  assert.equal(panel.harvest.borrowedAnim, 1);
  assert.equal(panel.harvest.chatKeyed, 2);
  const seen = panel.gif.seen.find((x) => x.key === 'img_v3_fav_a').srcs;
  assert.deepEqual(seen.map((x) => [x.from, x.src, x.anim]), [
    ['chat', 'lark-fictional://resource/img_v3_fav_a?frame=all', true],
    ['panel', 'lark-fictional://resource/img_v3_fav_a?frame=first', false],
  ]);
  assert.equal(panel.gif.native[0].schemeName, 'lark-fictional');
  assert.equal(panel.gif.native[0].currentSrc, 'lark-fictional://resource/img_v3_fav_a?frame=first');
  assert.equal(panel.gif.native[0].key, 'img_v3_fav_a');
  inst.dispose();
});

test('a chat sticker whose fiber sides disagree at first is borrowed once they agree, even if its address never changes', () => {
  const { env, panelRoot, cell, cellImg, tick } = nativeFixture();
  cell.className = 'base-image sticker-img-wrapper sticker-wrapper-static';
  cellImg.currentSrc = 'lark-fictional://resource/img_v3_fav_a?frame=first';
  const chatImg = env.doc.createElement('img');
  Object.assign(chatImg, { complete: true, naturalWidth: 240, currentSrc: 'lark-fictional://resource/img_v3_fav_a?frame=all' });
  const chatCell = env.doc.createElement('div');
  chatCell.className = 'base-image sticker-img-wrapper';
  chatCell.appendChild(chatImg);
  env.body.appendChild(chatCell);
  withQuery(chatCell);
  const comp = (key) => ({ tag: 11, memoizedProps: { imageSource: { source: { key } } }, return: null });
  const alt = { tag: 5, stateNode: chatCell, memoizedProps: {}, return: comp('img_v3_other') }; // 上一轮提交的副本
  const hostFiber = { tag: 5, stateNode: chatCell, memoizedProps: {}, return: comp('img_v3_fav_a'), alternate: alt };
  chatCell['__reactFiber$test'] = hostFiber;
  env.doc.querySelectorAll = (sel) => (/sticker-img-wrapper/.test(sel) ? queryAll(env.body, sel) : []);
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const shown = () => findAll(overlay, (n) => n.tagName === 'IMG' && n.attrs['data-shl-native-key'] === 'img_v3_fav_a')[0];
  const redraw = () => fire(byClass(panelRoot, 'shl-bar')[0].children[1], 'click');
  tick();
  redraw();
  // 两侧不一致：不借聊天地址，只用面板格子的静态首帧
  assert.equal(shown().src, 'lark-fictional://resource/img_v3_fav_a?frame=first');
  // 下一次提交后两侧一致；图片地址与加载状态都没变，仍要重新判定并借到动图
  alt.return = comp('img_v3_fav_a');
  tick();
  redraw();
  assert.equal(shown().src, 'lark-fictional://resource/img_v3_fav_a?frame=all');
  inst.dispose();
});

test('conflicting class hints and set data never click a native tab, and the reason is in diagnostics', async () => {
  // 小黄脸页签带收藏提示（第 0 项）：与组件数据推断冲突；❤️ 页签也带小黄脸提示（与 t-emoji 两处命中）：有歧义；
  // 原生包页签带收藏提示：与组件数据冲突
  const cases = [
    [['custom-fav-icon'], 'class_conflict'],
    [[undefined, 'icon-emoji'], 'class_ambiguous'],
    [[undefined, undefined, 'custom-heart'], 'class_conflict'],
  ];
  for (const [extraClass, reason] of cases) {
    const { env, panelRoot, clicks } = nativeFixture({ extraClass });
    const inst = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc).boot(env.win, env.doc, {});
    env.runFrames();
    const [bar] = byClass(panelRoot, 'shl-bar');
    fire(byClass(bar, 'shl-mode')[0], 'click'); // Emoji
    fire(byClass(bar, 'shl-mode')[1], 'click'); // 表情
    const [overlay] = byClass(panelRoot, 'shl-overlay');
    const panel = await collectStickerPanel(env, panelRoot);
    assert.deepEqual([panel.tabs.emoji, panel.tabs.favorites, panel.tabs.reason], [-1, -1, reason]);
    fire(byClass(overlay, 'shl-back')[0], 'click');
    const favRow = byClass(overlay, 'shl-row-c').find((r) => r.children[0] && String(r.children[0].attrs.class).includes('shl-add'));
    fire(favRow.children[1], 'contextmenu');
    fire(byClass(overlay, 'shl-menu')[0].children[2], 'click'); // 删除收藏的退路
    assert.equal(clicks.length, 0, String(extraClass));
    inst.dispose();
    env.body.removeChild(panelRoot);
    assert.deepEqual(env.counts(), ZERO);
  }
});

test('review fixture: swapped class hints with only the last pack recognised never click, reason kept', async () => {
  // 4 个页签、2 个原生包，前两个类名提示对调（收藏提示在第 0 项、小黄脸提示在第 1 项），只有最后一个包读到标识
  const { env, panelRoot, clicks } = nativeFixture({ names: ['t-a favorite-ico', 't-b icon-emoji', 't-set0', 't-set'], extraSet: true });
  const inst = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc).boot(env.win, env.doc, {});
  env.runFrames();
  const [bar] = byClass(panelRoot, 'shl-bar');
  fire(byClass(bar, 'shl-mode')[0], 'click'); // Emoji
  fire(byClass(bar, 'shl-mode')[1], 'click'); // 表情
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const panel = await collectStickerPanel(env, panelRoot);
  assert.deepEqual([panel.tabs.emoji, panel.tabs.favorites, panel.tabs.method, panel.tabs.reason], [-1, -1, 'none', 'class_conflict']);
  fire(byClass(overlay, 'shl-back')[0], 'click');
  const favRow = byClass(overlay, 'shl-row-c').find((r) => r.children[0] && String(r.children[0].attrs.class).includes('shl-add'));
  fire(favRow.children[1], 'contextmenu');
  fire(byClass(overlay, 'shl-menu')[0].children[2], 'click'); // 删除收藏的退路
  assert.deepEqual(clicks, []);
  inst.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

test('opening never switches native tabs by itself, and uncertain recognition never clicks', async () => {
  const { env, panelRoot, clicks, fireTimeout, tick } = nativeFixture({ leading: true });
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  // 打开后不再自动切原生页签（1.8.5 自动切页点到了商店 / 管理入口）
  for (let i = 0; i < 6; i++) { fireTimeout(800); fireTimeout(700); tick(); }
  assert.deepEqual(clicks, []);
  // scroller 最前面多了一个认不出的页签：包页签不在第 3 个，识别不确定，Emoji 不点任何东西
  const [bar] = byClass(panelRoot, 'shl-bar');
  fire(byClass(bar, 'shl-mode')[0], 'click');
  fire(byClass(bar, 'shl-mode')[1], 'click');
  assert.deepEqual(clicks, []);
  const panel = await collectStickerPanel(env, panelRoot);
  assert.deepEqual([panel.tabs.emoji, panel.tabs.favorites, panel.tabs.reason], [-1, -1, 'count_mismatch']);
  assert.equal(panel.tabs.toolbar.scroller, true);
  assert.ok(Array.isArray(panel.gif.native) && Array.isArray(panel.gif.chat));
  inst.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

test('a broken borrowed pack icon falls back to the first sticker, then to text', () => {
  const { env, panelRoot, tick } = nativeFixture();
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  tick(); // 收集原生页签图标
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const navTabs = () => byClass(overlay, 'shl-nav-tabs')[0];
  const icon = findAll(navTabs(), (n) => n.tagName === 'IMG' && n.src === 'blob:file:///set-icon')[0];
  assert.ok(icon);
  icon.listeners.filter((l) => l.type === 'error').forEach((l) => l.fn({}));
  // 换成包里第一张贴纸（走原生贴纸图片来源），不是文字
  const btn = navTabs().children.at(-1);
  const sticker = findAll(btn, (n) => n.tagName === 'IMG')[0];
  assert.equal(sticker.attrs['data-shl-native-key'], 'img_v3_set_a');
  // 第一张贴纸也加载失败：最后才显示包名前两个字
  sticker.listeners.filter((l) => l.type === 'error').forEach((l) => l.fn({}));
  assert.equal(textOf(btn), '飞书');
  inst.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

// AKKIA-868：Emoji 页显示原生 Emoji 与后端 Emoji 包，点选经原生 addEmoji 插入，最近使用写入本机并上传（虚构数据）
test('the Emoji tab shows native emojis and backend packs, inserts via addEmoji and records recents', async () => {
  const { env, panelRoot } = panelEnv();
  const host = panelRoot['__reactFiber$test'];
  const current = host.return;
  const inserted = [];
  const owner = { props: { editor: { execCommand() {} } }, addEmoji(t, k, l) { inserted.push([t, k, l]); } };
  const popup = { tag: 1, stateNode: owner, memoizedProps: owner.props, memoizedState: null, child: host, sibling: null, return: current };
  current.child = popup;
  host.return = popup;
  const emojis = {
    OK: { key: 'OK', text: 'OK', imageKey: 'emoji_ok_v2.png', isDeleted: false, skinKeys: [] },
    FACEPALM: { key: 'FACEPALM', text: '捂脸', imageKey: 'emoji_facepalm.png', isDeleted: false, skinKeys: [] },
  };
  host.child = {
    tag: 0, memoizedProps: {}, child: null, sibling: null, return: host,
    memoizedState: { memoizedState: [{ type: 1, title: '默认表情', keys: ['OK', 'FACEPALM'], emojis }], next: null },
  };
  env.routes[HOT_SERVER + '/api/sync/emoji-packs'] = () => ({
    ok: true, status: 200,
    json: async () => ({ version: 1, revision: 1, packs: [{ id: 'fake-cats', name: '猫猫', groups: [], items: [
      { key: '7000000000000000001', label: '猫猫点头', group: '', url: HOT_SERVER + '/api/emoji-media/1?u=1&exp=9&sig=ab' },
    ] }] }),
  });
  const recentPosts = [];
  env.routes[HOT_SERVER + '/api/sync/recent-emoji'] = (url, init) => {
    if (init.body) recentPosts.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ account: '1', items: [] }) };
  };
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const [bar] = byClass(panelRoot, 'shl-bar');
  clampScroll(byClass(overlay, 'shl-content')[0]);
  fire(byClass(bar, 'shl-mode')[0], 'click');
  await drainTimeouts(env, 200, 10);
  const titles = byClass(overlay, 'shl-row-h').map(textOf);
  assert.ok(titles.some((t) => t.indexOf('默认表情') !== -1), titles.join('|'));
  assert.ok(titles.some((t) => t.indexOf('猫猫') !== -1), titles.join('|'));
  const cells = byClass(overlay, 'shl-emoji');
  assert.equal(cells.length, 3);
  assert.equal(cells[0].children[0].src, 'native-resource://sdk/image?key=emoji_ok_v2.png');
  assert.equal(cells[2].children[0].src, HOT_SERVER + '/api/emoji-media/1?u=1&exp=9&sig=ab');
  // 每个 Emoji 行都按 Emoji 列数排（CSS 与布局一致），不会在 5 列贴纸网格里折行
  const css = findAll(env.head, (n) => n.tagName === 'STYLE' || n.tag === 'style' || n.nodeName === 'STYLE').map(textOf).join('') || SHL.panelCss();
  assert.match(css, new RegExp('\\.shl-row-emoji\\{grid-template-columns:repeat\\(' + SHL.EMOJI_COLUMNS + ',1fr\\)'));
  const emojiRows = byClass(overlay, 'shl-row-emoji');
  assert.ok(emojiRows.length >= 2);
  emojiRows.forEach((r) => assert.ok(r.children.length <= SHL.EMOJI_COLUMNS));
  fire(cells[1], 'click');
  fire(cells[2], 'click');
  assert.deepEqual(inserted, [['[捂脸]', 'FACEPALM', 'FACEPALM'], ['[猫猫点头]', '7000000000000000001', '7000000000000000001']]);
  assert.match(overlay.className, /\bopen\b/); // 面板保持打开，可以连续点
  await drainTimeouts(env, 2000, 10);
  assert.deepEqual(recentPosts[0].used.map((u) => u.id), ['FACEPALM', '7000000000000000001']);
  const stored = JSON.parse(env.win.localStorage.getItem('stickerhub_lark_emoji_recent'));
  assert.ok(stored && stored.v);
  inst.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

// AKKIA-868：原生 Emoji 读不到（无分组、无本机缓存、SDK 失败）且没有后端 Emoji 包时，提供直接切回原生 Emoji 页的按钮
test('the Emoji tab offers the native Emoji page when no emoji data can be read', async () => {
  const { env, panelRoot } = panelEnv({ token: '' });
  let sdkCalls = 0;
  const realLark = env.win.LarkAPI;
  env.win.LarkAPI = { transport: { callSdkApi: () => { sdkCalls++; return Promise.reject(new Error('sdk down')); } } };
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const [bar] = byClass(panelRoot, 'shl-bar');
  fire(byClass(bar, 'shl-mode')[0], 'click');
  await drainTimeouts(env, 200, 10);
  assert.ok(sdkCalls >= 1);
  assert.equal(byClass(overlay, 'shl-emoji').length, 0); // 没有可点的格子
  assert.equal(env.win.localStorage.getItem('stickerhub_lark_emoji_native'), null);
  const [btn] = byClass(overlay, 'shl-native-emoji');
  assert.ok(btn, '应提供切回原生 Emoji 页的按钮');
  assert.match(textOf(btn.parentNode || overlay), /飞书原生 Emoji/);
  fire(btn, 'click');
  assert.doesNotMatch(overlay.className, /\bopen\b/); // 露出飞书原生面板
  assert.match(byClass(bar, 'shl-mode')[0].className, /\bactive\b/);
  // 点顶栏页签回到 StickerHub 面板
  fire(byClass(bar, 'shl-mode')[1], 'click');
  assert.match(overlay.className, /\bopen\b/);
  inst.dispose();
  env.win.LarkAPI = realLark;
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
});

// AKKIA-868：企业自定义 Emoji 插入前先经 GET_EMOJIS 让客户端加载资源（否则输入框里是空白方块）；查询卡住时超时照常插入
async function customEmojiRun(scenario) {
  const hangSdk = scenario !== 'ok';
  const { env, panelRoot } = panelEnv();
  const host = panelRoot['__reactFiber$test'];
  const current = host.return;
  const inserted = [];
  const owner = { props: { editor: { execCommand() {} } }, addEmoji(t, k) { inserted.push(k); } };
  const inserted2 = [];
  const owner2 = { props: { editor: { execCommand() {} } }, addEmoji(t, k) { inserted2.push(k); } };
  const popup = { tag: 1, stateNode: owner, memoizedProps: owner.props, memoizedState: null, child: host, sibling: null, return: current };
  current.child = popup;
  host.return = popup;
  const emojis = { OK: { key: 'OK', text: 'OK', imageKey: 'emoji_ok_v2.png', isDeleted: false, skinKeys: [] } };
  host.child = {
    tag: 0, memoizedProps: {}, child: null, sibling: null, return: host,
    memoizedState: { memoizedState: [{ type: 1, title: '默认表情', keys: ['OK'], emojis }], next: null },
  };
  const url = (i) => HOT_SERVER + '/api/emoji-media/' + i + '?u=1&exp=9&sig=ab';
  env.routes[HOT_SERVER + '/api/sync/emoji-packs'] = () => ({
    ok: true, status: 200,
    json: async () => ({ version: 1, packs: [{ id: 'fake-cats', name: '猫猫', items: [
      { key: '7000000000000000001', label: '猫猫点头', url: url(1) },
      { key: '7000000000000000002', label: '猫猫摇头', url: url(2) },
      { key: 'OK', label: 'OK', url: url(3) },
    ] }] }),
  });
  env.routes[HOT_SERVER + '/api/sync/recent-emoji'] = () => ({ ok: true, status: 200, json: async () => ({ account: '1', items: [] }) });
  const sdk = [];
  const pending = [];
  const answer = (keys) => {
    const map = {};
    keys.forEach((k) => { map[k] = { key: k, imageKey: 'v3_fake_' + k }; });
    return { data: { emojis: map } };
  };
  // 查询卡住时先挂起，之后可以让迟到的响应返回
  const lateResolve = () => { pending.splice(0).forEach((p) => p.resolve(answer(p.keys))); };
  env.win.LarkAPI = { transport: { callSdkApi: (cmd, payload) => {
    sdk.push(payload.triggerKeys.slice());
    if (hangSdk) return new Promise((resolve) => { pending.push({ resolve, keys: payload.triggerKeys.slice() }); });
    return Promise.resolve(answer(payload.triggerKeys));
  } } };
  const runTicks = () => {
    for (const [, t] of [...env.timers]) if (t.kind === 'interval' && t.ms === 400) t.fn();
    env.runFrames();
  };
  const exp = SHL.evaluateHotScript(sidebarAs(BUNDLED_VERSION, PANEL_PRELUDE), env.win, env.doc);
  const inst = exp.boot(env.win, env.doc, {});
  env.runFrames();
  const [overlay] = byClass(panelRoot, 'shl-overlay');
  const [bar] = byClass(panelRoot, 'shl-bar');
  clampScroll(byClass(overlay, 'shl-content')[0]);
  fire(byClass(bar, 'shl-mode')[0], 'click');
  await drainTimeouts(env, 200, 10);
  // 进入 Emoji 页后预取后端包里不在原生 Emoji 里的 key（原生 OK 不查）
  assert.ok(sdk.some((keys) => keys.includes('7000000000000000001') && keys.includes('7000000000000000002') && !keys.includes('OK')));
  const cell = (k) => byClass(overlay, 'shl-emoji').find((c) => c.attrs.title && c.attrs.title.indexOf(k) === 0);
  fire(cell('猫猫点头'), 'click');
  if (scenario === 'ok') {
    await drainTimeouts(env, 50, 5);
    assert.deepEqual(inserted, ['7000000000000000001']);
  } else if (scenario === 'hang') {
    // 查询卡住：超时前不插入，超时后照常插入；迟到的响应不会再插入一次
    await drainTimeouts(env, 500, 2);
    assert.deepEqual(inserted, []);
    await drainTimeouts(env, 2000, 3);
    assert.deepEqual(inserted, ['7000000000000000001']);
    lateResolve();
    await drainTimeouts(env, 2000, 3);
    assert.deepEqual(inserted, ['7000000000000000001']);
  } else if (scenario === 'order') {
    // 连续点选：等待中的自定义 Emoji 之后点原生 OK，按点击顺序插入，OK 不越过前面的等待
    fire(cell('OK'), 'click');
    fire(cell('猫猫摇头'), 'click');
    await drainTimeouts(env, 500, 2);
    assert.deepEqual(inserted, []);
    // 查询返回（含进入页面时的批量预取）：按点击顺序依次插入
    lateResolve();
    await drainTimeouts(env, 500, 3);
    assert.deepEqual(inserted, ['7000000000000000001', 'OK', '7000000000000000002']);
    // 之后的超时与迟到响应都不会重复插入
    await drainTimeouts(env, 2000, 3);
    lateResolve();
    await drainTimeouts(env, 2000, 3);
    assert.deepEqual(inserted, ['7000000000000000001', 'OK', '7000000000000000002']);
  } else if (scenario === 'stale') {
    // 等待期间关闭面板、换一个输入框实例重开：迟到的响应与超时都不写入新输入框，也不记最近使用
    const panels = env.doc.__testPanels;
    env.doc.__testPanels = [];
    runTicks();
    popup.stateNode = owner2;
    popup.memoizedProps = owner2.props;
    env.doc.__testPanels = panels;
    runTicks();
    await drainTimeouts(env, 2000, 3);
    lateResolve();
    await drainTimeouts(env, 2000, 3);
    assert.deepEqual(inserted, []);
    assert.deepEqual(inserted2, []);
    const stored = JSON.parse(env.win.localStorage.getItem('stickerhub_lark_emoji_recent') || 'null');
    assert.ok(!stored || !JSON.stringify(stored).includes('7000000000000000001'));
    // 新面板里的点选照常插入到新输入框
    fire(byClass(byClass(panelRoot, 'shl-bar')[0], 'shl-mode')[0], 'click');
    await drainTimeouts(env, 200, 5);
    const cell2 = byClass(byClass(panelRoot, 'shl-overlay')[0], 'shl-emoji').find((c) => c.attrs.title && c.attrs.title.indexOf('OK') === 0);
    fire(cell2, 'click');
    assert.deepEqual(inserted2, ['OK']);
    assert.deepEqual(inserted, []);
  }
  inst.dispose();
  env.body.removeChild(panelRoot);
  assert.deepEqual(env.counts(), ZERO);
}

test('custom emojis are loaded through GET_EMOJIS before insertion', () => customEmojiRun('ok'));
test('custom emoji insertion falls back to inserting after a timeout when GET_EMOJIS hangs', () => customEmojiRun('hang'));
test('emoji taps are inserted in click order while an earlier custom emoji waits', () => customEmojiRun('order'));
test('a pending emoji tap never reaches a reopened panel or another editor', () => customEmojiRun('stale'));
