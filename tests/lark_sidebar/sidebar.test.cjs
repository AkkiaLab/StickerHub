// StickerHub 飞书侧边栏纯逻辑单测（node --test），由 tests/test_lark_sidebar_js.py 调用。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SHL = require(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'));

test('normalizeKey trims whitespace and surrounding quotes', () => {
  assert.equal(SHL.normalizeKey('  img_v3_abc  '), 'img_v3_abc');
  assert.equal(SHL.normalizeKey('v3_00us_x"'), 'v3_00us_x');
  assert.equal(SHL.normalizeKey(' "\'v3_key\'" '), 'v3_key');
  assert.equal(SHL.normalizeKey('“v3_key”'), 'v3_key');
  assert.equal(SHL.normalizeKey(null), '');
  assert.equal(SHL.normalizeKey('""'), '');
});

test('normalizeServer only accepts scheme + host', () => {
  assert.equal(SHL.normalizeServer(' https://sticker.example.com/ '), 'https://sticker.example.com');
  assert.equal(SHL.normalizeServer('HTTP://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(SHL.normalizeServer('https://sticker.example.com/api'), '');
  assert.equal(SHL.normalizeServer('https://user@sticker.example.com'), '');
  assert.equal(SHL.normalizeServer('javascript:alert(1)'), '');
  assert.equal(SHL.normalizeServer(''), '');
});

function sampleSync() {
  return {
    version: 1,
    generated_at: 1700000000,
    packs: [
      {
        id: 1,
        name: 'Cats',
        cover_url: 'https://sticker.example.com/api/media/10?sig=a',
        items: [
          {
            id: 10, emoji: '😺', width: 512, height: 426, is_animated: true,
            feishu_image_key: ' "img_v3_cat" ', url: 'https://sticker.example.com/api/media/10?sig=a',
            thumbnail_url: 'https://sticker.example.com/api/media/10?sig=a',
          },
          { id: 11, emoji: '😿', width: 0, height: null, is_animated: false, feishu_image_key: null,
            url: 'https://sticker.example.com/api/media/11?sig=b' },
          { id: 12, emoji: '🙀', url: null },
          { id: 13, emoji: 'x', url: 'javascript:alert(1)' },
        ],
      },
      { id: 2, name: 'Dogs', cover_url: null, items: [
        { id: 20, emoji: '🐶', url: 'https://sticker.example.com/api/media/20?sig=c', feishu_image_key: 'img_dog' },
      ] },
      null,
    ],
  };
}

test('parseSyncResponse maps packs and drops unusable items', () => {
  const parsed = SHL.parseSyncResponse(sampleSync());
  assert.equal(parsed.packs.length, 2);
  const cats = parsed.packs[0];
  assert.deepEqual(cats.items.map((i) => i.id), [10, 11]);
  assert.equal(cats.items[0].key, 'img_v3_cat');
  assert.equal(cats.items[0].isAnimated, true);
  assert.equal(cats.items[1].key, '');
  assert.equal(cats.items[1].width, 0);
  assert.equal(parsed.packs[1].coverUrl, 'https://sticker.example.com/api/media/20?sig=c');
});

test('parseSyncResponse rejects invalid payloads', () => {
  assert.throws(() => SHL.parseSyncResponse(null));
  assert.throws(() => SHL.parseSyncResponse({ version: 2, packs: [] }), /版本/);
});

test('isCacheStale honours signed URL lifetime', () => {
  const now = 10 * 60 * 60 * 1000;
  assert.equal(SHL.isCacheStale(null, now), true);
  assert.equal(SHL.isCacheStale({ fetchedAt: now - 1000, packs: [] }, now), false);
  assert.equal(SHL.isCacheStale({ fetchedAt: now - SHL.CACHE_MAX_AGE_MS - 1, packs: [] }, now), true);
});

test('searchItems matches emoji and pack name', () => {
  const { packs } = SHL.parseSyncResponse(sampleSync());
  assert.deepEqual(SHL.searchItems(packs, '😺').map((e) => e.item.id), [10]);
  assert.deepEqual(SHL.searchItems(packs, 'dog').map((e) => e.item.id), [20]);
  assert.deepEqual(SHL.searchItems(packs, '  '), []);
});

test('recent list dedupes and resolves against current packs', () => {
  const srv = 'https://a.example.test';
  const fp = SHL.configFingerprint(srv, 'tokA');
  let store = SHL.migrateRecentStore(null);
  store = SHL.recordRecentOp(store, { op: 'use', entry: SHL.recentId(1, 10) }, fp, 1000);
  store = SHL.recordRecentOp(store, { op: 'use', entry: SHL.recentId(2, 20) }, fp, 1000);
  store = SHL.recordRecentOp(store, { op: 'use', entry: SHL.recentId(1, 10) }, fp, 1000);
  assert.deepEqual(SHL.recentView(store, fp), ['1:10', '2:20']);
  const { packs } = SHL.parseSyncResponse(sampleSync());
  const resolved = SHL.resolveRecent(['2:20', '1:99', '1:10'], packs);
  assert.deepEqual(resolved.map((e) => e.item.id), [20, 10]);
});

test('buildStickerPayload follows the verified P0 shape', () => {
  const payload = SHL.buildStickerPayload({ key: ' v3_key" ', width: 512, height: 426 });
  assert.equal(payload.image.origin.key, 'v3_key');
  assert.equal(payload.image.key, 'v3_key');
  assert.equal(payload.image.origin.width, 512);
  assert.equal(payload.image.origin.height, 426);
  assert.equal(payload.stickerId, '');
  const fallback = SHL.buildStickerPayload({ key: 'k', width: 0 });
  assert.equal(fallback.image.origin.width, 240);
  assert.throws(() => SHL.buildStickerPayload({ key: '  ' }), /image_key/);
});

// ---- fiber helpers ----

function fiber(tag, props, stateNode) {
  return { tag, memoizedProps: props || {}, stateNode: stateNode || null, child: null, sibling: null, return: null };
}

function link(parent, children) {
  parent.child = children[0] || null;
  children.forEach((c, i) => {
    c.return = parent;
    c.sibling = children[i + 1] || null;
  });
  return parent;
}

function host(name, descendants) {
  return { nodeType: 1, name, contains: (o) => descendants.includes(o) };
}

// 构造：root → app → [chatA(host 含 editorA) → toolbarA(sendA), chatB(host 含 editorB) → toolbarB(sendB)]
function twoChats() {
  const editorA = { nodeType: 1, name: 'editorA' };
  const editorB = { nodeType: 1, name: 'editorB' };
  const sendA = () => 'A';
  const sendB = () => 'B';
  const root = fiber(3);
  const app = fiber(0);
  const chatA = fiber(5, {}, host('chatA', [editorA]));
  const chatB = fiber(5, {}, host('chatB', [editorB]));
  link(root, [app]);
  link(app, [chatA, chatB]);
  link(chatA, [fiber(0, { sendStickerMessage: sendA })]);
  link(chatB, [fiber(0, { sendStickerMessage: sendB })]);
  return { root, editorA, editorB, sendA, sendB, chatB };
}

test('findSendStickerMessage picks the sender inside the active chat', () => {
  const t = twoChats();
  const all = { otherEditors: [t.editorA, t.editorB] };
  assert.deepEqual(SHL.findSendStickerMessage(t.root, t.editorA, all), { status: 'ok', fn: t.sendA });
  assert.deepEqual(SHL.findSendStickerMessage(t.root, t.editorB, all), { status: 'ok', fn: t.sendB });
});

test('findSendStickerMessage refuses tied candidates', () => {
  const editor = { nodeType: 1 };
  const root = fiber(3);
  const parent = fiber(5, {}, host('chat', [editor]));
  link(root, [parent]);
  link(parent, [fiber(0, { sendStickerMessage: () => 1 }), fiber(0, { sendStickerMessage: () => 2 })]);
  assert.equal(SHL.findSendStickerMessage(root, editor).status, 'ambiguous');
});

test('findSendStickerMessage accepts the same function passed down several components', () => {
  const editor = { nodeType: 1 };
  const send = () => 1;
  const root = fiber(3);
  const parent = fiber(5, {}, host('chat', [editor]));
  link(root, [parent]);
  link(parent, [fiber(0, { sendStickerMessage: send }), fiber(0, { sendStickerMessage: send })]);
  assert.deepEqual(SHL.findSendStickerMessage(root, editor), { status: 'ok', fn: send });
});

test('findSendStickerMessage refuses a sender that belongs to another editor (thread panel)', () => {
  const t = twoChats();
  // 主会话的入口未挂载，只剩话题侧栏（chatB）的入口
  t.root.child.child.child = null;
  const res = SHL.findSendStickerMessage(t.root, t.editorA, { otherEditors: [t.editorA, t.editorB] });
  assert.equal(res.status, 'ambiguous');
  assert.equal(res.fn, null);
});

test('findSendStickerMessage reports incomplete, unlocated and none', () => {
  const t = twoChats();
  assert.equal(SHL.findSendStickerMessage(t.root, t.editorA, { limit: 3 }).status, 'incomplete');
  assert.equal(SHL.findSendStickerMessage(t.root, { nodeType: 1 }).status, 'unlocated');
  assert.equal(SHL.findSendStickerMessage(t.root, null).status, 'unlocated');
  assert.equal(SHL.findSendStickerMessage(null, t.editorA).status, 'unlocated');
  const editor = { nodeType: 1 };
  const root = fiber(3);
  link(root, [fiber(5, {}, host('chat', [editor]))]);
  assert.equal(SHL.findSendStickerMessage(root, editor).status, 'none');
});

test('findSendStickerMessage traverses siblings without relying on return pointers', () => {
  const editor = { nodeType: 1 };
  const send = () => 1;
  const root = fiber(3);
  const chat = fiber(5, {}, host('chat', [editor]));
  const target = fiber(0, { sendStickerMessage: send });
  link(root, [chat]);
  link(chat, [fiber(0), fiber(0), fiber(0)]);
  link(chat.child, [fiber(0)]);
  chat.child.sibling.sibling.child = target;
  target.return = null;
  assert.deepEqual(SHL.findSendStickerMessage(root, editor), { status: 'ok', fn: send });
});

test('cachedSender only reuses a cache for the same live editor instance', () => {
  const editor = {};
  const fn = () => 1;
  const cache = { fn, editor, editorId: 'e1' };
  assert.equal(SHL.cachedSender(cache, editor, 'e1', 'none', true), fn);
  assert.equal(SHL.cachedSender(cache, editor, '', 'none', true), null); // 空 ID 不可确认
  assert.equal(SHL.cachedSender({ fn, editor, editorId: '' }, editor, '', 'none', true), null);
  assert.equal(SHL.cachedSender(cache, editor, 'e2', 'none', true), null);
  assert.equal(SHL.cachedSender(cache, {}, 'e1', 'none', true), null);
  assert.equal(SHL.cachedSender(cache, editor, 'e1', 'none', false), null);
  assert.equal(SHL.cachedSender(cache, editor, 'e1', 'ambiguous', true), null);
  assert.equal(SHL.cachedSender(cache, editor, 'e1', 'incomplete', true), null);
  assert.equal(SHL.cachedSender(null, editor, 'e1', 'none', true), null);
});

test('config fingerprint isolates caches and recent lists per server and token', () => {
  const a = SHL.configFingerprint('https://a.example.com/', ' tokenA ');
  assert.equal(a, SHL.configFingerprint('https://a.example.com', 'tokenA'));
  assert.notEqual(a, SHL.configFingerprint('https://a.example.com', 'tokenB'));
  assert.notEqual(a, SHL.configFingerprint('https://b.example.com', 'tokenA'));
  assert.equal(SHL.configFingerprint('https://a.example.com', ''), '');
  assert.equal(SHL.configFingerprint('', 'tokenA'), '');
  assert.ok(!a.includes('tokenA'));

  const b = SHL.configFingerprint('https://a.example.com', 'tokenB');
  const cache = { fp: a, packs: [{ id: 1, items: [] }] };
  assert.equal(SHL.packsForConfig(cache, a).length, 1);
  assert.deepEqual(SHL.packsForConfig(cache, b), []);
  assert.deepEqual(SHL.packsForConfig(cache, ''), []);
  assert.deepEqual(SHL.packsForConfig({ packs: [{}] }, a), []); // 旧版无指纹缓存不可用
});

test('shouldApplySync drops superseded or reconfigured responses', () => {
  assert.equal(SHL.shouldApplySync(2, 2, 'fpA', 'fpA'), true);
  assert.equal(SHL.shouldApplySync(1, 2, 'fpA', 'fpA'), false);
  assert.equal(SHL.shouldApplySync(2, 2, 'fpA', 'fpB'), false);
  assert.equal(SHL.shouldApplySync(2, 2, 'fpA', ''), false);
  assert.equal(SHL.shouldApplySync(2, 2, '', ''), false);
});

test('currentRootOf resolves FiberRoot.current and nearestFiber walks up the DOM', () => {
  const current = fiber(3);
  const stale = fiber(3, {}, { current });
  const leaf = fiber(5);
  leaf.return = stale;
  assert.equal(SHL.currentRootOf(leaf), current);
  assert.equal(SHL.currentRootOf(null), null);

  const parent = { parentNode: null, '__reactFiber$abc': leaf };
  const child = { parentNode: parent };
  assert.equal(SHL.nearestFiber(child), leaf);
  assert.equal(SHL.nearestFiber({ parentNode: null }), null);
});

test('parseSyncResponse exposes the backend sidebar version only when well-formed', () => {
  const sync = sampleSync();
  assert.equal(SHL.parseSyncResponse(sync).latestSidebar, '');
  sync.lark_sidebar = { version: '1.2.3' };
  assert.equal(SHL.parseSyncResponse(sync).latestSidebar, '1.2.3');
  for (const bad of [null, 'x', { version: 1 }, { version: '1.2' }, { version: '1.2.3; rm -rf ~' }]) {
    sync.lark_sidebar = bad;
    assert.equal(SHL.parseSyncResponse(sync).latestSidebar, '');
  }
});

test('compareVersions orders X.Y.Z numerically and rejects other formats', () => {
  assert.equal(SHL.compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(SHL.compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(SHL.compareVersions('0.9.0', '1.0.0'), -1);
  assert.equal(SHL.compareVersions('v1.0.0', '1.0.0'), null);
  assert.equal(SHL.compareVersions('', '1.0.0'), null);
  assert.equal(SHL.isNewerVersion('1.2.0', '1.1.0'), true);
  assert.equal(SHL.isNewerVersion('1.1.0', '1.1.0'), false);
  assert.equal(SHL.isNewerVersion('1.0.0', '1.1.0'), false);
  assert.equal(SHL.isNewerVersion('', '1.1.0'), false);
});

test('updateCommand is built locally from a plain host and never from arbitrary text', () => {
  assert.equal(
    SHL.updateCommand('https://sticker.example.com/'),
    'curl -fsSL https://sticker.example.com/api/lark-sidebar/install.sh | sh -s -- --server https://sticker.example.com',
  );
  assert.equal(
    SHL.updateCommand('http://127.0.0.1:8080'),
    'curl -fsSL http://127.0.0.1:8080/api/lark-sidebar/install.sh | sh -s -- --server http://127.0.0.1:8080',
  );
  assert.equal(SHL.updateCommand(''), '');
  assert.equal(SHL.updateCommand('https://a;touch${IFS}x'), '');
  assert.equal(SHL.updateCommand('https://a$(id)'), '');
  assert.equal(SHL.updateCommand('https://a`id`'), '');
});

test('sidebar version matches the injector version', () => {
  const fs = require('node:fs');
  const py = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'stickerhub_lark.py'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const pyVersion = /^VERSION = "([^"]+)"$/m.exec(py)[1];
  const jsVersion = /^var STICKERHUB_LARK_VERSION = '([^']+)';$/m.exec(js)[1];
  assert.equal(jsVersion, pyVersion);
});

test('upload payload follows the verified UPLOAD_SECURE_IMAGE shape', () => {
  assert.match(SHL.UPLOAD_SECURE_IMAGE_CMD, /^2108\|media\.v1\.UploadSecureImageRequest\|.*\|UPLOAD_SECURE_IMAGE$/);
  assert.equal(SHL.stripDataUrl('data:image/gif;base64,R0lGOD=='), 'R0lGOD==');
  assert.equal(SHL.stripDataUrl('AAAA'), 'AAAA');
  assert.deepEqual(SHL.buildUploadPayload('AAAA'), { image: 'AAAA', path: '', type: 2 });
  assert.throws(() => SHL.buildUploadPayload(''));
});

test('parseUploadResponse returns the token as key and rejects unusable results', () => {
  // 结构与飞书 8.13 实测返回一致，值为虚构
  const ret = { contextId: 'x', data: { token: 'img_v3_0218u_fake-token-0001', width: 160, height: 120 }, sdkCostTime: 300 };
  assert.deepEqual(SHL.parseUploadResponse(ret), { key: 'img_v3_0218u_fake-token-0001', width: 160, height: 120 });
  assert.equal(SHL.parseUploadResponse({ data: { token: ' "img_v3_q" ' } }).key, 'img_v3_q');
  assert.throws(() => SHL.parseUploadResponse(null));
  assert.throws(() => SHL.parseUploadResponse({ data: {} }));
  assert.throws(() => SHL.parseUploadResponse({ data: { token: 'bad key/../x' } }));
  assert.throws(() => SHL.parseUploadResponse({ data: { token: 'a'.repeat(129) } }));
});

test('feishuKeyUrl only builds a URL for a plain server and numeric item id', () => {
  assert.equal(SHL.feishuKeyUrl('https://sticker.example.com/', 42), 'https://sticker.example.com/api/sync/items/42/feishu-key');
  assert.equal(SHL.feishuKeyUrl('https://sticker.example.com', '7'), 'https://sticker.example.com/api/sync/items/7/feishu-key');
  assert.equal(SHL.feishuKeyUrl('https://sticker.example.com', '7/../x'), '');
  assert.equal(SHL.feishuKeyUrl('', 1), '');
  assert.equal(SHL.feishuKeyUrl('https://sticker.example.com', null), '');
});

test('setCachedKey updates only the targeted item', () => {
  const cache = SHL.parseSyncResponse(sampleSync());
  const store = { packs: cache.packs };
  assert.equal(SHL.setCachedKey(store, 1, 10, 'img_v3_new'), true);
  assert.equal(store.packs[0].items[0].key, 'img_v3_new');
  assert.equal(SHL.setCachedKey(store, 1, 999, 'x'), false);
  assert.equal(SHL.setCachedKey(null, 1, 10, 'x'), false);
});

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function flowHarness() {
  const h = { fp: 'fpA', server: 'https://a.example.test', token: 'tokA', uploads: [], keys: [], recent: [], reports: [], toasts: [], copies: [], sent: [] };
  h.flow = SHL.createSendFlow({
    snapshot: () => ({ fp: h.fp, server: h.server, token: h.token }),
    currentFp: () => h.fp,
    upload: (item) => { const d = deferred(); h.uploads.push({ item, d }); return d.promise; },
    updateKey: (ctx, pack, item, key) => { item.key = key; h.keys.push([ctx.fp, item.id, key]); },
    afterSend: (ctx, pack, item) => h.recent.push([ctx.fp, item.id]),
    report: (ctx, item, key) => h.reports.push([ctx.server, ctx.token, item.id, key]),
    toast: (text) => h.toasts.push(text),
    copyAsImage: (item) => h.copies.push(item.id),
  });
  h.fn = (payload) => { h.sent.push(payload.image.origin.key); };
  h.switchTo = (fp) => { h.fp = fp; h.server = 'https://b.example.test'; h.token = 'tokB'; };
  return h;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('send flow uploads, sends, caches and reports with the click-time config', async () => {
  const h = flowHarness();
  const item = { id: 10, key: '', width: 512, height: 512 };
  const done = h.flow.send(h.fn, { id: 1 }, item, false);
  await tick();
  h.uploads[0].d.resolve({ key: 'img_v3_fake_a', width: 160, height: 160 });
  assert.equal(await done, 'sent');
  assert.deepEqual(h.sent, ['img_v3_fake_a']);
  assert.deepEqual(h.keys, [['fpA', 10, 'img_v3_fake_a']]);
  assert.deepEqual(h.recent, [['fpA', 10]]);
  assert.deepEqual(h.reports, [['https://a.example.test', 'tokA', 10, 'img_v3_fake_a']]);
  // 再次点击复用 key，不再上传
  assert.equal(await h.flow.send(h.fn, { id: 1 }, item, false), 'sent');
  assert.equal(h.uploads.length, 1);
});

test('upload finishing after a config switch is discarded entirely', async () => {
  const h = flowHarness();
  const done = h.flow.send(h.fn, { id: 1 }, { id: 10, key: '' }, false);
  await tick();
  h.switchTo('fpB'); // A 上传期间切换到 B（包与条目 ID 相同）
  h.uploads[0].d.resolve({ key: 'img_v3_fake_a', width: 160, height: 160 });
  assert.equal(await done, 'stale');
  assert.deepEqual([h.sent, h.keys, h.recent, h.reports, h.copies], [[], [], [], [], []]);
});

test('upload failing after a config switch does not fall back to copy', async () => {
  const h = flowHarness();
  const done = h.flow.send(h.fn, { id: 1 }, { id: 10, key: '' }, false);
  await tick();
  h.switchTo('fpB');
  h.uploads[0].d.reject(new Error('fake'));
  assert.equal(await done, 'stale');
  assert.deepEqual(h.copies, []);
});

test('stale cached key is cleared and re-uploaded once, and the retry is dropped after a switch', async () => {
  const h = flowHarness();
  let calls = 0;
  const failing = (payload) => { calls += 1; h.sent.push(payload.image.origin.key); if (calls === 1) throw new Error('kite fail'); };
  const item = { id: 11, key: 'img_v3_old' };
  const done = h.flow.send(failing, { id: 1 }, item, false);
  await tick();
  assert.deepEqual(h.keys, [['fpA', 11, '']]);
  h.switchTo('fpB');
  h.uploads[0].d.resolve({ key: 'img_v3_fake_new' });
  assert.equal(await done, 'stale');
  assert.deepEqual(h.sent, ['img_v3_old']);
  assert.deepEqual(h.reports, []);

  // 未切换时：重传成功后发送并覆盖上报
  const h2 = flowHarness();
  let calls2 = 0;
  const failing2 = (payload) => { calls2 += 1; h2.sent.push(payload.image.origin.key); if (calls2 === 1) throw new Error('kite fail'); };
  const done2 = h2.flow.send(failing2, { id: 1 }, { id: 11, key: 'img_v3_old' }, false);
  await tick();
  h2.uploads[0].d.resolve({ key: 'img_v3_fake_new' });
  assert.equal(await done2, 'sent');
  assert.deepEqual(h2.sent, ['img_v3_old', 'img_v3_fake_new']);
  assert.deepEqual(h2.reports, [['https://a.example.test', 'tokA', 11, 'img_v3_fake_new']]);
});

test('concurrent clicks share one upload; forced upload ignores the cached key', async () => {
  const h = flowHarness();
  const item = { id: 12, key: '' };
  const a = h.flow.send(h.fn, { id: 1 }, item, false);
  const b = h.flow.send(h.fn, { id: 1 }, item, false);
  await tick();
  assert.equal(h.uploads.length, 1);
  h.uploads[0].d.resolve({ key: 'img_v3_fake_c' });
  await Promise.all([a, b]);
  const forced = h.flow.send(h.fn, { id: 1 }, item, true);
  await tick();
  assert.equal(h.uploads.length, 2);
  h.uploads[1].d.resolve({ key: 'img_v3_fake_d' });
  assert.equal(await forced, 'sent');
  assert.equal(item.key, 'img_v3_fake_d');
});

// ---- diagnostics（假 DOM，值均为虚构） ----

function fakeEl(tag, attrs, children, extra) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: attrs || {},
    children: [],
    parentElement: null,
    rect: (extra && extra.rect) || { left: 1.4, top: 2.6, width: 10.2, height: 20.5 },
    style: (extra && extra.style) || {},
    // 以下内容绝不能出现在诊断输出中
    textContent: (extra && extra.text) || '',
    value: (extra && extra.value) || '',
  };
  node.className = node.attrs.class || '';
  if (extra && extra.svgClass) node.className = { baseVal: node.attrs.class || '' };
  node.getAttribute = (name) => (name in node.attrs ? node.attrs[name] : null);
  node.getBoundingClientRect = () => node.rect;
  Object.defineProperty(node, 'childElementCount', { get: () => node.children.length });
  node.descendants = () => node.children.flatMap((c) => [c, ...c.descendants()]);
  node.contains = (o) => node.descendants().includes(o);
  node.matches = (sel) => matches(node, sel);
  node.querySelectorAll = (sel) => node.descendants().filter((n) => matches(n, sel));
  node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
  node.closest = (sel) => {
    for (let cur = node; cur; cur = cur.parentElement) if (matches(cur, sel)) return cur;
    return null;
  };
  (children || []).forEach((c) => { c.parentElement = node; node.children.push(c); });
  return node;
}

// 只支持测试用到的选择器：tag、.cls、[attr="v"]、[class*="x"]、*，逗号分隔
function matches(node, sel) {
  return sel.split(',').map((s) => s.trim()).some((s) => {
    if (s === '*') return true;
    let m;
    if ((m = /^\.([\w-]+)$/.exec(s))) return String(node.attrs.class || '').split(/\s+/).includes(m[1]);
    if ((m = /^\[class\*="([^"]+)"\]$/.exec(s))) return String(node.attrs.class || '').includes(m[1]);
    if ((m = /^\[([\w-]+)="([^"]*)"\]$/.exec(s))) return node.attrs[m[1]] === m[2];
    if (/^[a-z]+$/.test(s)) return node.tagName.toLowerCase() === s;
    return false;
  });
}

function fakeDoc(body) {
  const html = fakeEl('html', {}, [body]);
  return {
    documentElement: html,
    body,
    querySelectorAll: (sel) => (matches(body, sel) ? [body] : []).concat(body.querySelectorAll(sel)),
  };
}

const getStyle = (node) => ({
  ...node.style,
  getPropertyValue: (name) => (node.style.vars && node.style.vars[name]) || '',
});

const SECRET_TEXT = 'SECRET_CHAT_TEXT_0001';
const SECRET_NAME = 'Fake User Name Xyz';
const SECRET_URL = 'https://sticker.example.test/api/media/1?sig=fake';

function chatPage(withPanel) {
  const svg = fakeEl('svg', { viewBox: '0 0 24 24', class: 'icon-svg' }, [
    fakeEl('path', { d: 'M0 0', fill: 'currentColor' }),
    fakeEl('path', { d: 'M1 1', fill: 'none', stroke: '#333' }),
    fakeEl('circle', { r: '2', fill: 'currentColor' }),
  ], { svgClass: true });
  const emojiBtn = fakeEl('button', { class: 'toolbar-btn emoji', 'aria-label': '表情', title: '表情' }, [
    fakeEl('span', { class: 'ud-icon' }, [svg]),
  ]);
  const nameBtn = fakeEl('button', { class: 'toolbar-btn', 'aria-label': SECRET_NAME + ' and more long text', title: 'user@example.test' });
  const draftIcon = fakeEl('span', { class: 'mention-icon' }, [], { text: SECRET_TEXT });
  const editor = fakeEl('div', { class: 'editor-kit-container', contenteditable: 'true' }, [draftIcon], {
    text: SECRET_TEXT, rect: { left: 100, top: 600, width: 400, height: 40 },
  });
  const area = fakeEl('div', { class: 'lark__editor--chat' }, [
    fakeEl('div', { class: 'toolbar' }, [emojiBtn, nameBtn]),
    editor,
  ]);
  const message = fakeEl('div', { class: 'message-text' }, [], { text: SECRET_TEXT });
  const children = [message, area];
  let wrapper = null;
  if (withPanel) {
    wrapper = fakeEl('div', { class: 'sticker-img-wrapper' }, [
      fakeEl('img', { src: SECRET_URL, alt: SECRET_NAME }),
    ]);
    const popover = fakeEl('div', { class: 'emoji-popover', role: 'dialog', 'data-testid': 'emoji-panel' }, [
      fakeEl('div', { class: 'tabs' }), fakeEl('div', { class: 'content' }, [wrapper]),
    ], {
      style: { position: 'absolute', bottom: '48px', zIndex: '1000', backgroundColor: 'rgb(255, 255, 255)', vars: {} },
      rect: { left: 80.4, top: 200.5, width: 360, height: 400 },
    });
    children.push(popover);
  }
  const body = fakeEl('body', { class: 'theme-light' }, children, {
    style: { vars: { '--bg-body': ' #ffffff ', '--text-title': '#1f2329', '--fill-hover': '' } },
  });
  return { doc: fakeDoc(body), editor, emojiBtn, wrapper };
}

function diagnose(page) {
  return SHL.collectDiagnostics({
    version: '9.9.9',
    viewport: { width: 1280, height: 800, dpr: 2 },
    doc: page.doc,
    getStyle,
    editors: [page.editor],
    editor: page.editor,
    senderStatus: 'none',
  });
}

test('diagnostics without a native panel reports null and still covers other sections', () => {
  const report = diagnose(chatPage(false));
  assert.equal(report.version, '9.9.9');
  assert.deepEqual(report.viewport, { width: 1280, height: 800, dpr: 2 });
  assert.deepEqual(report.editors, { count: 1, rects: [{ x: 100, y: 600, w: 400, h: 40 }], senderStatus: 'none' });
  assert.equal(report.nativePanel, null);
  assert.equal(report.toolbarScope.cls, 'lark__editor--chat');
  assert.ok(Array.isArray(report.toolbarButtons) && report.toolbarButtons.length > 0);
});

test('diagnostics walks up from the native sticker grid with node summaries', () => {
  const report = diagnose(chatPage(true));
  assert.equal(report.nativePanel.anchor, '.sticker-img-wrapper');
  const chain = report.nativePanel.ancestors;
  assert.deepEqual(chain.map((n) => n.tag), ['div', 'div', 'div', 'body']); // 不含 <html>
  assert.deepEqual(chain[0].childrenCls, ['img']);
  const popover = chain[2];
  assert.equal(popover.cls, 'emoji-popover');
  assert.equal(popover.role, 'dialog');
  assert.equal(popover.dataTestId, 'emoji-panel');
  assert.equal(popover.childCount, 2);
  assert.deepEqual(popover.childrenCls, ['div.tabs', 'div.content']);
  assert.deepEqual(popover.rect, { x: 80, y: 201, w: 360, h: 400 });
  assert.equal(popover.style.position, 'absolute');
  assert.equal(popover.style.bottom, '48px');
  assert.equal(popover.style.zIndex, '1000');
  assert.equal(popover.style.transform, '');
  assert.deepEqual(Object.keys(popover.style).length, 13);
});

test('ancestor chain is capped and class names are truncated', () => {
  let node = fakeEl('div', { class: 'leaf ' + Array.from({ length: 40 }, (_, i) => 'cls' + i).join(' ') });
  for (let i = 0; i < 20; i++) node = fakeEl('div', { class: 'lvl' + i }, [node]);
  let leaf = node;
  while (leaf.children.length) leaf = leaf.children[0];
  const chain = SHL.ancestorChain(leaf, getStyle);
  assert.equal(chain.length, 12);
  assert.equal(chain[0].cls.length, 160);
  const wide = fakeEl('div', {}, Array.from({ length: 15 }, (_, i) => fakeEl('i', { class: 'c' + i })));
  assert.equal(SHL.summarizeNode(wide, getStyle).childrenCls.length, 10);
});

test('native panel falls back to common emoji panel class names', () => {
  const panel = fakeEl('div', { class: 'larkc-emojiPanel-root' });
  const found = SHL.findNativePanel(fakeDoc(fakeEl('body', {}, [panel])));
  assert.equal(found.selector, '[class*="emojiPanel"]');
  assert.equal(found.node, panel);
});

test('toolbar summary covers buttons with SVG structure and skips the draft editor', () => {
  const page = chatPage(false);
  const buttons = diagnose(page).toolbarButtons;
  assert.equal(buttons.length, 2); // emoji 按钮内的图标 span 归并到按钮；输入框内的 mention-icon 被跳过
  const emoji = buttons[0];
  assert.equal(emoji.tag, 'button');
  assert.equal(emoji.cls, 'toolbar-btn emoji');
  assert.equal(emoji.ariaLabel, '表情');
  assert.equal(emoji.title, '表情');
  assert.equal(emoji.hasSvg, true);
  assert.deepEqual(emoji.svgSummary, {
    viewBox: '0 0 24 24',
    counts: { path: 2, circle: 1 },
    usesFill: true,
    usesStroke: true,
  });
  assert.equal(buttons[1].hasSvg, false);
  assert.equal(buttons[1].svgSummary, null);
  const many = fakeEl('div', {}, Array.from({ length: 40 }, () => fakeEl('button', {})));
  assert.equal(SHL.summarizeToolbar(many, null).length, 30);
});

test('toolbar scope falls back to the 4th ancestor of the editor', () => {
  const editor = fakeEl('div', { class: 'editor-kit-container' });
  let node = editor;
  const levels = [];
  for (let i = 0; i < 6; i++) { node = fakeEl('div', { class: 'p' + i }, [node]); levels.push(node); }
  assert.equal(SHL.toolbarScopeOf(editor), levels[3]);
  assert.equal(SHL.toolbarScopeOf(null), null);
});

test('diagnostics never leak text, names, URLs or private labels', () => {
  const json = JSON.stringify(diagnose(chatPage(true)));
  for (const secret of [SECRET_TEXT, SECRET_NAME, SECRET_URL, 'user@example.test', 'sticker.example.test', 'sig=']) {
    assert.ok(!json.includes(secret), secret);
  }
  assert.equal(SHL.safeLabel('表情'), '表情');
  assert.equal(SHL.safeLabel(' Emoji '), 'Emoji');
  assert.equal(SHL.safeLabel('Alice'), '');
  assert.equal(SHL.safeLabel('项目群'), '');
  assert.equal(SHL.safeLabel('someone@example.test'), '');
  assert.equal(SHL.safeLabel('https://x'), '');
  assert.equal(SHL.safeLabel('群 12345'), '');
  assert.equal(SHL.safeLabel(null), '');
});

test('theme variables are read from html and body and empty values are dropped', () => {
  const report = diagnose(chatPage(false));
  assert.deepEqual(report.themeVars.body, { '--bg-body': '#ffffff', '--text-title': '#1f2329' });
  assert.deepEqual(report.themeVars.root, {});
  assert.ok(SHL.DIAG_THEME_VARS.includes('--udtoken-component-outlined-bg'));
  const vars = SHL.collectThemeVars({ root: null, body: { } }, () => { throw new Error('boom'); }, ['--bg-body']);
  assert.deepEqual(vars, { root: {}, body: {} });
});

test('a failing section is reported as an error without breaking the report', () => {
  const page = chatPage(false);
  page.doc.querySelectorAll = () => { throw new Error('boom'); };
  const report = diagnose(page);
  assert.equal(report.nativePanel, null); // 单个选择器失败按未找到处理
  const broken = SHL.collectDiagnostics({ version: '1.0.0', doc: null, getStyle, editors: [], editor: null });
  assert.deepEqual(broken.themeVars, { error: 'section_failed' });
  assert.deepEqual(broken.toolbarButtons, []);
  assert.deepEqual(broken.viewport, { width: 0, height: 0, dpr: 0 });
});

test('unknown short labels, SVG paint values and URL-like theme values never reach the report', () => {
  const page = chatPage(true);
  const toolbar = page.emojiBtn.parentElement;
  const grad = fakeEl('svg', { viewBox: '0 0 16 16' }, [
    fakeEl('path', { fill: 'url(#Fake_Grad_Secret)', stroke: 'url(https://assets.example.test/fake.svg#g)' }),
  ]);
  for (const btn of [
    fakeEl('button', { 'aria-label': 'Alice', title: '项目群' }, [grad]),
    fakeEl('div', { role: 'button', 'aria-label': '张三', title: 'Bob' }),
  ]) { btn.parentElement = toolbar; toolbar.children.push(btn); }
  page.doc.body.style.vars['--bg-float'] = 'url(https://assets.example.test/fake-bg.png)';
  page.doc.body.style.vars['--line-border-card'] = 'url("data:image/png;base64,AAAA")';
  page.doc.body.style.backgroundColor = 'rgb(1, 2, 3)';
  const report = diagnose(page);
  const json = JSON.stringify(report);
  for (const secret of ['Alice', '项目群', '张三', 'Bob', 'Fake_Grad_Secret', 'assets.example.test', 'base64', 'url(']) {
    assert.ok(!json.includes(secret), secret);
  }
  const labels = report.toolbarButtons.map((b) => [b.ariaLabel, b.title]);
  assert.deepEqual(labels, [['表情', '表情'], ['', ''], ['', ''], ['', '']]);
  assert.deepEqual(report.toolbarButtons[2].svgSummary, {
    viewBox: '0 0 16 16', counts: { path: 1 }, usesFill: true, usesStroke: true,
  });
  assert.equal(report.themeVars.body['--bg-float'], undefined);
  assert.equal(report.themeVars.body['--bg-body'], '#ffffff');
  assert.equal(SHL.safeValue('URL(x)'), '');
  assert.equal(SHL.safeValue(' 0 2px 4px rgba(0,0,0,.1) '), '0 2px 4px rgba(0,0,0,.1)');
});

test('section errors use a fixed code instead of the exception text', () => {
  const page = chatPage(false);
  Object.defineProperty(page.doc, 'documentElement', { get: () => { throw new Error('SECRET_ERROR_TEXT'); } });
  const report = diagnose(page);
  assert.deepEqual(report.themeVars, { error: 'section_failed' });
  assert.ok(!JSON.stringify(report).includes('SECRET_ERROR_TEXT'));
});

test('hidden native panel nodes are ignored and visible candidates win in priority order', () => {
  const hidden = () => fakeEl('div', { class: 'sticker-img-wrapper' }, [], {
    rect: { left: 0, top: 0, width: 0, height: 0 }, style: { display: 'none' },
  });
  const onlyHidden = fakeDoc(fakeEl('body', {}, [hidden()]));
  assert.equal(SHL.findNativePanel(onlyHidden, getStyle), null);
  const invisible = fakeEl('div', { class: 'sticker-img-wrapper' }, [], { style: { visibility: 'hidden' } });
  assert.equal(SHL.findNativePanel(fakeDoc(fakeEl('body', {}, [invisible])), getStyle), null);

  const visible = fakeEl('div', { class: 'sticker-img-wrapper' });
  const found = SHL.findNativePanel(fakeDoc(fakeEl('body', {}, [hidden(), visible])), getStyle);
  assert.equal(found.node, visible);
  assert.equal(found.selector, '.sticker-img-wrapper');

  // 贴纸格只有隐藏节点时，回退到可见的表情面板类名特征
  const panel = fakeEl('div', { class: 'larkc-emojiPanel-root' });
  const fallback = SHL.findNativePanel(fakeDoc(fakeEl('body', {}, [hidden(), panel])), getStyle);
  assert.equal(fallback.node, panel);

  const page = chatPage(false);
  const stale = hidden();
  stale.parentElement = page.doc.body;
  page.doc.body.children.push(stale);
  assert.equal(diagnose(page).nativePanel, null);
});

function deepFreeze(o) {
  Object.values(o).forEach((v) => { if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v); });
  return Object.freeze(o);
}

test('peekSenderStatus matches resolveSender outcomes without touching the send cache', () => {
  const editor = {};
  const fn = () => 1;
  const cache = deepFreeze({ fn, editor, editorId: 'e1' });
  const before = { ...cache };
  assert.equal(SHL.peekSenderStatus({ status: 'ok', fn: () => 2 }, cache, editor, 'e1', true), 'ok');
  assert.equal(SHL.peekSenderStatus({ status: 'none', fn: null }, cache, editor, 'e1', true), 'cached');
  assert.equal(SHL.peekSenderStatus({ status: 'none', fn: null }, cache, editor, 'e2', true), 'none');
  for (const status of ['ambiguous', 'unlocated', 'incomplete']) {
    assert.equal(SHL.peekSenderStatus({ status, fn: null }, cache, editor, 'e1', true), status);
  }
  assert.equal(SHL.peekSenderStatus(null, null, editor, '', true), 'unlocated');
  assert.deepEqual({ ...cache }, before);
  assert.equal(cache.fn, fn);
});

test('diagnostics UI uses the read-only sender check, never resolveSender', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const body = /function diagnosticsReport\(runtime\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(body.includes('peekSender('));
  assert.ok(!body.includes('resolveSender('));
  const peek = /function peekSender\(editor\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(!/sendCache\s*=/.test(peek));
});

// ---- 原生表情面板融合（假 DOM，几何取自实机诊断：内容区 420×364，底边到聊天输入区 45px） ----

function dom(tag, attrs, children, opts) {
  const o = opts || {};
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: { ...(attrs || {}) },
    children: [],
    parentElement: null,
    style: {}, // 内联样式（被注入代码改写）
    computed: o.computed || {}, // 计算样式
    listeners: [],
    textContent: o.text || '',
  };
  Object.defineProperty(node, 'className', {
    get: () => node.attrs.class || '',
    set: (v) => { node.attrs.class = v; },
  });
  const tokens = () => String(node.attrs.class || '').split(/\s+/).filter(Boolean);
  node.classWrites = 0;
  node.classList = {
    contains: (c) => tokens().includes(c),
    add: (c) => { node.classWrites++; if (!tokens().includes(c)) node.attrs.class = tokens().concat(c).join(' '); },
    remove: (c) => { node.classWrites++; node.attrs.class = tokens().filter((t) => t !== c).join(' '); },
  };
  node.getAttribute = (name) => (name in node.attrs ? node.attrs[name] : null);
  node.getBoundingClientRect = () => {
    const r = typeof o.rect === 'function' ? o.rect(node) : (o.rect || { x: 0, y: 0, w: 10, h: 10 });
    return { left: r.x, top: r.y, width: r.w, height: r.h };
  };
  Object.defineProperty(node, 'childElementCount', { get: () => node.children.length });
  node.descendants = () => node.children.flatMap((c) => [c, ...c.descendants()]);
  node.contains = (other) => other === node || node.descendants().includes(other);
  // 祖先链顶端是 <html> 才算在文档中
  Object.defineProperty(node, 'isConnected', {
    get: () => { let top = node; while (top.parentElement) top = top.parentElement; return top.tagName === 'HTML'; },
  });
  node.querySelectorAll = (sel) => node.descendants().filter((n) => matches(n, sel));
  node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
  node.closest = (sel) => {
    for (let cur = node; cur; cur = cur.parentElement) if (matches(cur, sel)) return cur;
    return null;
  };
  node.appendChild = (child) => {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = node;
    node.children.push(child);
    return child;
  };
  node.insertBefore = (child, ref) => {
    if (child.parentElement) child.parentElement.removeChild(child);
    const i = ref ? node.children.indexOf(ref) : -1;
    child.parentElement = node;
    if (i === -1) node.children.push(child); else node.children.splice(i, 0, child);
    return child;
  };
  Object.defineProperty(node, 'firstChild', { get: () => node.children[0] || null });
  node.removeChild = (child) => {
    const i = node.children.indexOf(child);
    if (i === -1) throw new Error('not a child');
    node.children.splice(i, 1);
    child.parentElement = null;
    return child;
  };
  node.addEventListener = (type, fn, capture) => node.listeners.push({ type, fn, capture: Boolean(capture) });
  node.removeEventListener = (type, fn, capture) => {
    node.listeners = node.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === Boolean(capture)));
  };
  (children || []).forEach((c) => node.appendChild(c));
  return node;
}

// 只模拟捕获阶段：从外到内触发祖先上的捕获监听
function clickOn(target) {
  const chain = [];
  for (let cur = target; cur; cur = cur.parentElement) chain.unshift(cur);
  const event = { type: 'click', target };
  chain.forEach((n) => n.listeners.filter((l) => l.type === 'click' && l.capture).forEach((l) => l.fn(event)));
}

function px2n(v) { return parseFloat(v) || 0; }

/*
 * 飞书原生表情面板：popup（absolute，按 top 定位）> root > [内容区 .emoji-panel-scroller, 原生底部 Tab 栏]；
 * 聊天输入区在 y=926。opts.fixedRoot：根容器固定高度（追加节点不会自动长高）；opts.popupClass：外层类名。
 */
function emojiPage(opts) {
  const o = opts || {};
  const own = (n) => n.attrs['data-stickerhub'];
  let root;
  const rootHeight = () => (o.fixedRoot ? (px2n(root.style.height) || 409) : 409 + (root.children.some(own) ? 38 : 0));
  const popupTop = () => 471 + px2n(popup.style.marginTop);
  const scroller = dom('div', { class: 'emoji-panel-scroller' }, [
    dom('div', { class: 'sticker-swipe-wrapper lark__editor--new' }, [
      dom('div', { class: 'sticker-img-wrapper' }, [dom('img', { src: SECRET_URL, alt: SECRET_NAME })]),
    ], { rect: () => ({ x: 803, y: popupTop() + 46, w: 840, h: 364 }) }),
  ], { rect: () => ({ x: 803, y: popupTop() + 46, w: 420, h: 364 }), computed: { overflow: 'hidden auto' } });
  const tabbar = dom('div', { class: 'emoji-panel-tabs' }, [dom('span', { class: 'tab' }, [], { text: SECRET_TEXT })], {
    rect: () => ({ x: 803, y: popupTop() + 46 + 364, w: 420, h: 45 }),
  });
  root = dom('div', { class: 'emoji-panel-root' }, [scroller, tabbar], {
    rect: () => ({ x: 803, y: popupTop() + 46 - (rootHeight() - 409), w: 420, h: rootHeight() }),
    computed: { position: 'static' },
  });
  const popup = dom('div', { class: o.popupClass || 'ud__popover' }, [root], {
    rect: () => ({ x: 803, y: popupTop(), w: 420, h: rootHeight() + 46 }),
    computed: { position: 'absolute', transform: 'none', marginTop: '0px' },
  });
  // 按 top 定位的弹窗：内容变高时向下长；把 root/scroller 的 y 也跟随 popupTop
  root.getBoundingClientRect = () => {
    const h = rootHeight();
    return { left: 803, top: popupTop() + 46, width: 420, height: h };
  };
  scroller.getBoundingClientRect = () => ({ left: 803, top: popupTop() + 46, width: 420, height: 364 });
  const area = dom('div', { class: 'lark__editor--chat' }, [], { rect: { x: 20, y: 926, w: 1219, h: 48 } });
  const body = dom('body', {}, [popup, area]);
  const doc = { body, documentElement: dom('html', {}, [body]), querySelectorAll: (sel) => body.querySelectorAll(sel) };
  return { doc, popup, root, scroller, tabbar, area };
}

const computedOf = (n) => n.computed;
const AREA_RECT = { x: 20, y: 926, w: 1219, h: 48 };

test('the chat emoji panel is located from .emoji-panel-scroller with its root and outer popup', () => {
  const page = emojiPage();
  const [c] = SHL.describeEmojiPanels(page.doc, computedOf, [AREA_RECT]);
  assert.equal(c.scroller, page.scroller);
  assert.equal(c.root, page.root);
  assert.equal(c.rootDepth, 1);
  assert.equal(c.popup, page.popup);
  assert.equal(c.popupDepth, 1);
  assert.deepEqual(c.rect, { x: 803, y: 517, w: 420, h: 364 });
  assert.equal(c.geometry, true); // 底边 881 到输入区 926 相距 45px
  assert.equal(c.reaction, false);
  assert.equal(SHL.classifyPanel({ ...c, lastClick: { kind: 'toolbar', time: 1000 }, now: 1500 }), 'chat');
});

test('message reaction popovers and far-away panels are never treated as the chat emoji panel', () => {
  const reaction = emojiPage({ popupClass: 'message-reaction-popover' });
  const [c] = SHL.describeEmojiPanels(reaction.doc, computedOf, [AREA_RECT]);
  assert.equal(c.reaction, true);
  assert.equal(SHL.classifyPanel({ ...c, now: 0 }), 'reaction');
  // 输入区上方很远处（如消息列表中间）的面板
  assert.equal(SHL.isChatPanelGeometry({ x: 803, y: 100, w: 420, h: 364 }, [AREA_RECT]), false);
  assert.equal(SHL.isChatPanelGeometry({ x: 803, y: 517, w: 420, h: 364 }, [{ x: 0, y: 926, w: 500, h: 48 }]), false);
  assert.equal(SHL.classifyPanel({ reaction: false, geometry: false, now: 0 }), 'unknown');
  // 面板打开前最近一次点击在聊天工具栏之外（例如消息上的 Reaction 按钮）
  const info = { reaction: false, geometry: true, now: 10000 };
  assert.equal(SHL.classifyPanel({ ...info, lastClick: { kind: 'other', time: 9000 } }), 'reaction');
  assert.equal(SHL.classifyPanel({ ...info, lastClick: { kind: 'other', time: 1000 } }), 'chat');
  assert.equal(SHL.classifyPanel({ ...info, lastClick: { kind: 'panel', time: 9000 } }), 'chat');
  assert.equal(SHL.classifyPanel(null), 'reaction');
});

test('reaction class names far above the popup do not block injection', () => {
  const page = emojiPage();
  let outer = page.popup;
  for (let i = 0; i < 6; i++) outer = dom('div', { class: i === 5 ? 'app-layout reaction-enabled' : 'lvl' + i }, [outer]);
  const body = dom('body', {}, [outer, page.area]);
  const doc = { body, querySelectorAll: (sel) => body.querySelectorAll(sel) };
  const [c] = SHL.describeEmojiPanels(doc, computedOf, [AREA_RECT]);
  assert.equal(c.reaction, false);
  assert.equal(SHL.inReactionContext(page.scroller, 20), true);
});

test('hidden scrollers and panels without a native tab bar below are skipped', () => {
  const page = emojiPage();
  page.scroller.computed.display = 'none';
  assert.deepEqual(SHL.describeEmojiPanels(page.doc, computedOf, [AREA_RECT]), []);
  // 外层与内容区一样高（没有包含下方的原生 Tab 栏）时不认作面板根容器
  const lone = dom('div', { class: 'emoji-panel-scroller' }, [], { rect: { x: 0, y: 0, w: 420, h: 364 } });
  dom('body', {}, [dom('div', {}, [lone], { rect: { x: 0, y: 0, w: 420, h: 364 } })]);
  assert.equal(SHL.panelRootOf(lone), null);
});

// StickerHub 顶栏插在面板根容器最前面：位置取根容器顶部 38px
function ownNodes() {
  const bar = dom('div', { class: 'shl-bar', 'data-stickerhub': 'bar' }, [dom('button', { class: 'shl-mode' })], {
    rect: (n) => {
      const r = n.parentElement ? n.parentElement.getBoundingClientRect() : { left: 0, top: 0, width: 0 };
      return { x: r.left, y: r.top, w: r.width, h: 38 };
    },
  });
  return {
    bar,
    overlay: dom('div', { class: 'shl-overlay', 'data-stickerhub': 'overlay' }, [dom('div', { class: 'shl-content' })]),
  };
}

test('top tab bar is inserted before the native nodes and the overlay covers everything below it', () => {
  const page = emojiPage();
  const own = ownNodes();
  const before = page.root.children.slice();
  let nativeClicks = 0;
  const att = SHL.attachToPanel({ root: page.root, popup: page.popup }, own, computedOf,
    () => { nativeClicks++; });
  // 原有子节点同一对象、同一顺序保留：顶栏插在最前，覆盖层追加在最后
  assert.deepEqual(page.root.children.slice(1, 3), before);
  assert.equal(page.root.children[0], own.bar);
  assert.equal(page.root.children[3], own.overlay);
  assert.equal(page.tabbar.parentElement, page.root);
  assert.equal(SHL.isAttached(att), true);
  assert.equal(page.root.style.position, 'relative'); // 静态定位的根容器作为覆盖层的定位参照
  assert.equal(page.root.style.height, undefined); // 根容器会自然长高，不写死高度
  // 按 top 定位的弹窗向下长了 38px：上移 38px，让底边保持原位（整体向上长高、不遮挡工具栏）
  assert.equal(page.popup.style.marginTop, '-38px');
  const pr = page.popup.getBoundingClientRect();
  assert.equal(pr.top + pr.height, 471 + 455);
  assert.equal(pr.height, 455 + 38); // 弹窗整体长高 38px，原生内容区仍是 364px
  assert.equal(page.scroller.getBoundingClientRect().height, 364);
  // 覆盖层盖住顶栏以下的整个面板（原生内容区与原生底栏），原生节点保持挂载
  assert.equal(own.overlay.style.left, '0px');
  assert.equal(own.overlay.style.top, '38px');
  assert.equal(own.overlay.style.width, '420px');
  assert.equal(own.overlay.style.height, '409px');
  // 点原生 Tab（或原生贴纸）回调隐藏覆盖层；点 StickerHub 自己的节点不回调
  clickOn(page.tabbar.children[0]);
  assert.equal(nativeClicks, 1);
  clickOn(own.bar.children[0]);
  clickOn(own.overlay.children[0]);
  assert.equal(nativeClicks, 1);
  // 再次校正时已收敛，不会继续位移
  SHL.settlePanel(att);
  assert.equal(page.popup.style.marginTop, '-38px');

  SHL.detachFromPanel(att);
  assert.deepEqual(page.root.children, before);
  assert.equal(page.root.style.position, undefined);
  assert.equal(page.popup.style.marginTop, undefined);
  assert.equal(page.root.listeners.length, 0);
  clickOn(page.tabbar);
  assert.equal(nativeClicks, 1);
  assert.equal(SHL.isAttached(att), false);
});

test('a fixed-height panel root is grown by exactly the 38px bar', () => {
  const page = emojiPage({ fixedRoot: true });
  page.root.style.height = '409px';
  const att = SHL.attachToPanel({ root: page.root, popup: page.popup }, ownNodes(),
    computedOf, () => {});
  assert.equal(page.root.style.height, '447px');
  SHL.detachFromPanel(att);
  assert.equal(page.root.style.height, '409px');
});

test('panel geometry helpers keep the popup anchored and clamp runaway shifts', () => {
  assert.equal(SHL.BAR_HEIGHT, 38);
  assert.equal(SHL.needsRootHeight(409, 447, 38), false);
  assert.equal(SHL.needsRootHeight(409, 409, 38), true);
  assert.equal(SHL.nextShift(0, 964, 926), -38);
  assert.equal(SHL.nextShift(-38, 926, 926), -38);
  assert.equal(SHL.nextShift(-38, 926.6, 926), -38); // 1px 内的抖动不追
  assert.equal(SHL.nextShift(-70, 1000, 926), -76); // 定位库与校正互相抵消时最多上移 2 个栏高
  // 顶栏 38px 以下到根容器底边
  assert.deepEqual(SHL.overlayBox({ x: 803, y: 479, w: 420, h: 38 }, { x: 803, y: 479, w: 420, h: 447 }),
    { left: 0, top: 38, width: 420, height: 409 });
  assert.equal(SHL.overlayBox(null, {}), null);
  assert.equal(SHL.isOwnTarget(null, []), false);
});

// 聊天输入区：6 个无标签的图标按钮 + 发送 / 定时发送按钮，图标均为 24×24 单 path（与实机一致）
function toolbarPage(opts) {
  const o = opts || {};
  const icon = (d) => dom('svg', { viewBox: '0 0 24 24' }, [dom('path', { d, fill: 'currentColor' })]);
  const buttons = ['M1 1h2', 'M2 2h3', 'M3 3h4', 'M4 4h5', 'M5 5h6', o.dupe ? 'M5 5h6' : 'M6 6h7']
    .map((d, i) => dom('button', { class: 'ud__button ud__button--icon' }, [
      dom('span', { class: o.hint === i ? 'ud-icon emoji-icon' : 'ud-icon' }, [icon(d)]),
    ]));
  const send = dom('div', { class: 'send-button-container' }, [dom('button', { class: 'ud__button' }, [icon('M9 9')])]);
  const schedule = dom('div', { class: 'schedule-button-container' }, [dom('button', { class: 'ud__button' }, [icon('M8 8')])]);
  const inner = dom('button', { class: 'mention-chip' });
  const editor = dom('div', { class: 'editor-kit-container', contenteditable: 'true' }, [inner]);
  const area = dom('div', { class: 'lark__editor--chat' }, [
    dom('div', { class: 'toolbar' }, buttons), editor, send, schedule,
  ]);
  return { area, editor, buttons, send, schedule, inner };
}

test('the native emoji button is found by semantic hints or a learned icon signature, never by index', () => {
  const page = toolbarPage();
  const list = SHL.toolbarButtonsOf(page.area, page.editor);
  assert.deepEqual(list, page.buttons); // 跳过输入框内部与发送/定时发送按钮
  assert.equal(SHL.findEmojiButton(page.area, page.editor, ''), null); // 首次没有任何特征时不猜
  const sig = SHL.iconSignature(page.buttons[2]);
  assert.match(sig, /^v1:[0-9a-f]+:1$/);
  assert.notEqual(sig, SHL.iconSignature(page.buttons[3]));
  assert.deepEqual(SHL.findEmojiButton(page.area, page.editor, sig), { node: page.buttons[2], method: 'signature' });
  // 新渲染出的同一图标（新的 DOM 节点）仍能匹配
  const again = toolbarPage();
  assert.equal(SHL.findEmojiButton(again.area, again.editor, sig).node, again.buttons[2]);
  // 指纹命中多个按钮时放弃
  const dupe = toolbarPage({ dupe: true });
  assert.equal(SHL.findEmojiButton(dupe.area, dupe.editor, SHL.iconSignature(dupe.buttons[4])), null);
  // 语义类名（子级 span）恰好命中一个时直接采用
  const hinted = toolbarPage({ hint: 4 });
  assert.deepEqual(SHL.findEmojiButton(hinted.area, hinted.editor, sig), { node: hinted.buttons[4], method: 'semantic' });
  assert.equal(SHL.iconSignature(dom('button')), '');
  assert.deepEqual(SHL.toolbarButtonsOf(null, null), []);
});

test('rainbow icon and update dot are applied by class only and without redundant writes', () => {
  const btn = dom('button', { class: 'ud__button' });
  SHL.setRainbow(btn, true, false);
  assert.equal(btn.className, 'ud__button shl-rainbow');
  const writes = btn.classWrites;
  SHL.setRainbow(btn, true, false);
  assert.equal(btn.classWrites, writes); // 已是目标状态时不写，避免触发属性变更
  SHL.setRainbow(btn, true, true);
  assert.equal(btn.className, 'ud__button shl-rainbow shl-has-update');
  SHL.setRainbow(btn, false, true);
  assert.equal(btn.className, 'ud__button');
  assert.equal(btn.children.length, 0); // 不改按钮内部结构
  SHL.setRainbow(null, true, true);
});

test('panel styles follow native theme variables, a 5-column grid, collapsed search and rainbow scheme 2', () => {
  const css = SHL.panelCss();
  assert.equal(SHL.GRID_COLUMNS, 5);
  assert.ok(css.includes('grid-template-columns:repeat(5,1fr)'));
  assert.ok(css.includes('.shl-bar{') && css.includes('height:38px'));
  assert.ok(css.includes('.shl-search{display:none'));
  assert.ok(css.includes('.shl-search.open{display:flex}'));
  for (const v of ['--bg-float', '--line-divider-default', '--text-title', '--text-caption', '--fill-hover',
    '--fill-selected', '--primary-pri-500', '--icon-n2', '--line-border-component', '--text-placeholder']) {
    assert.ok(new RegExp('var\\(' + v + ',[^)]').test(css), v); // 都带 fallback
  }
  assert.equal(SHL.RAINBOW_STOPS.length, 7);
  assert.ok(css.includes('fill:url(#' + SHL.RAINBOW_ID + ')'));
  assert.ok(css.includes('linear-gradient(135deg,' + SHL.RAINBOW_STOPS.join(',') + ')'));
  assert.ok(/\.shl-rainbow::before\{[^}]*opacity:\.16/.test(css)); // 极淡柔光微底
  assert.ok(/\.shl-rainbow::before\{[^}]*pointer-events:none/.test(css)); // 点击透传
  assert.ok(css.includes('.shl-rainbow.shl-has-update::after'));
  assert.ok(!css.includes('shl-launcher'));
});

test('the floating launcher and the option-shift-S shortcut are gone; settings keep diagnostics', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  for (const gone of ['shl-launcher', 'placeLauncher', '⌥⇧S', "'KeyS'", "text: '贴'", 'shl-panel']) {
    assert.ok(!js.includes(gone), gone);
  }
  const settings = /function renderSettings\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(settings.includes('renderDiagnostics(box)'));
  assert.ok(settings.includes("text: '← 返回'") && settings.includes('backToGrid')); // 设置页顶部返回
  assert.ok(settings.includes("'立即同步'") && settings.includes('syncPacks(true)')); // 去掉 ⟳ 后设置页保留立即同步
  for (const gone of ["text: '🔍'", "'⟳'", 'toggleSearch']) assert.ok(!js.includes(gone), gone);
});

test('diagnostics report emoji panel candidates and the emoji button without leaking content', () => {
  const page = emojiPage();
  const tb = toolbarPage();
  page.area.appendChild(tb.area.children[0]);
  const btn = page.area.children[0].children[2];
  const report = SHL.collectDiagnostics({
    version: '9.9.9', viewport: {}, doc: page.doc, getStyle: computedOf, editors: [], editor: null,
    areaRects: [AREA_RECT], attached: true,
    emojiButton: { method: 'signature', node: btn, learned: true },
  });
  assert.equal(report.emojiPanel.attached, true);
  const [c] = report.emojiPanel.candidates;
  assert.equal(c.rootDepth, 1);
  assert.equal(c.popupDepth, 1);
  assert.equal(c.chatGeometry, true);
  assert.equal(c.reaction, false);
  assert.equal(c.root.cls, 'emoji-panel-root');
  assert.deepEqual(c.root.childrenCls, ['div.emoji-panel-scroller', 'div.emoji-panel-tabs']);
  assert.equal(c.popup.cls, 'ud__popover');
  assert.equal(c.ancestors[0].cls, 'emoji-panel-scroller');
  assert.deepEqual(report.emojiButton, {
    method: 'signature', learned: true, rect: { x: 0, y: 0, w: 10, h: 10 }, parentCls: 'div.toolbar',
  });
  const json = JSON.stringify(report);
  for (const secret of [SECRET_TEXT, SECRET_NAME, SECRET_URL, 'sig=', 'M3 3h4']) assert.ok(!json.includes(secret), secret);
  const odd = SHL.collectDiagnostics({ version: '1', doc: page.doc, getStyle: computedOf, emojiButton: { method: 'x<y' } });
  assert.equal(odd.emojiButton.method, 'none');
  assert.deepEqual(odd.emojiPanel.candidates[0].chatGeometry, false);
});

test('toolbar diagnostics include the outer wrapper and child structure of each button', () => {
  const page = chatPage(false);
  const [emoji] = diagnose(page).toolbarButtons;
  assert.equal(emoji.parentCls, 'div.toolbar');
  assert.deepEqual(emoji.childrenCls, ['span.ud-icon']);
});

// ---- 评审回归：发送目标绑定与「发送后关闭」只关一次 ----

test('the panel is bound to the editor whose toolbar opened it, not the previously focused one', () => {
  const scroller = { x: 803, y: 479, w: 420, h: 364 };
  const edA = { id: 'A' };
  const edB = { id: 'B' };
  const areaA = { node: { id: 'areaA' }, rect: { x: 20, y: 926, w: 1219, h: 48 }, editor: edA };
  const areaB = { node: { id: 'areaB' }, rect: { x: 700, y: 926, w: 539, h: 48 }, editor: edB };
  const now = 10000;
  // 较早聚焦 A，再直接点 B 的工具栏：只认 B
  assert.equal(SHL.bindPanelEditor(scroller, [areaA, areaB], { kind: 'toolbar', time: 9800, area: areaB.node }, now), edB);
  assert.equal(SHL.bindPanelEditor(scroller, [areaA, areaB], { kind: 'toolbar', time: 9800, area: areaA.node }, now), edA);
  // 两个输入区都在面板正下方、又没有工具栏点击记录：无法唯一确认，不绑定
  assert.equal(SHL.bindPanelEditor(scroller, [areaA, areaB], null, now), null);
  assert.equal(SHL.bindPanelEditor(scroller, [areaA, areaB], { kind: 'toolbar', time: 1000, area: areaB.node }, now), null);
  // 点的工具栏不在面板正下方（面板属于别的输入区）：不绑定
  const farB = { ...areaB, rect: { x: 0, y: 300, w: 400, h: 48 } };
  assert.equal(SHL.bindPanelEditor(scroller, [areaA, farB], { kind: 'toolbar', time: 9800, area: farB.node }, now), null);
  // 只有一个输入区在面板正下方：按几何绑定
  assert.equal(SHL.bindPanelEditor(scroller, [areaA, farB], null, now), edA);
  assert.equal(SHL.bindPanelEditor(scroller, [{ ...areaA, editor: null }], null, now), null);
  assert.equal(SHL.bindPanelEditor(scroller, [], null, now), null);
});

test('sending re-checks the bound target and stops when it cannot be confirmed', () => {
  const att = { editor: {} };
  const ok = { attached: true, connected: true, near: true };
  assert.equal(SHL.sendTargetStatus(att, ok), 'ok');
  assert.equal(SHL.sendTargetStatus(null, ok), 'no-panel');
  assert.equal(SHL.sendTargetStatus(att, { ...ok, attached: false }), 'no-panel');
  assert.equal(SHL.sendTargetStatus({ editor: null }, ok), 'unbound');
  assert.equal(SHL.sendTargetStatus(att, { ...ok, connected: false }), 'moved');
  assert.equal(SHL.sendTargetStatus(att, { ...ok, near: false }), 'moved');
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const body = /function sendItem\(pack, item, asImage, forceUpload, native, touch\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(!body.includes('currentEditor('));
  assert.ok(body.includes('checkTarget()') && body.includes('root.att.editor'));
});

// 模拟「发送后关闭」：afterSend 里按 shouldClosePanel 点一次原生开关（开关每点一次切换开/关）
function closeHarness() {
  const h = flowHarness();
  h.panel = { id: 'p1' };
  h.current = h.panel;
  h.open = true;
  h.toggles = 0;
  h.flow = SHL.createSendFlow({
    snapshot: () => ({ fp: h.fp, server: h.server, token: h.token, panel: h.current }),
    currentFp: () => h.fp,
    upload: (item) => { const d = deferred(); h.uploads.push({ item, d }); return d.promise; },
    updateKey: (ctx, pack, item, key) => { item.key = key; },
    afterSend: (ctx, pack, item) => {
      h.recent.push(item.id);
      if (SHL.shouldClosePanel(ctx, h.current, h.open)) {
        ctx.panel.closedBySend = true;
        h.toggles += 1;
        h.open = !h.open;
      }
    },
    report: () => {},
    toast: (t) => h.toasts.push(t),
    copyAsImage: (item) => h.copies.push(item.id),
  });
  return h;
}

test('cached key rejected asynchronously then re-uploaded: afterSend and close run exactly once', async () => {
  const h = closeHarness();
  let calls = 0;
  const fn = () => { calls += 1; return calls === 1 ? Promise.reject(new Error('kite fail')) : Promise.resolve(); };
  const done = h.flow.send(fn, { id: 1 }, { id: 11, key: 'img_v3_old' }, false);
  await tick();
  assert.equal(h.toggles, 0); // 被拒前不关闭
  h.uploads[0].d.resolve({ key: 'img_v3_fake_new' });
  assert.equal(await done, 'sent');
  assert.deepEqual(h.recent, [11]);
  assert.equal(h.toggles, 1);
  assert.equal(h.open, false); // 只关一次，不会关了又开
});

test('a send that finally fails never records recent or closes the panel', async () => {
  const h = closeHarness();
  const fn = () => Promise.reject(new Error('kite fail'));
  const done = h.flow.send(fn, { id: 1 }, { id: 11, key: 'img_v3_old' }, false);
  await tick();
  h.uploads[0].d.resolve({ key: 'img_v3_fake_new' });
  assert.equal(await done, 'failed');
  assert.deepEqual([h.recent, h.toggles, h.open], [[], 0, true]);
  // 同步成功：调用一次
  const h2 = closeHarness();
  assert.equal(await h2.flow.send(() => undefined, { id: 1 }, { id: 12, key: 'img_v3_ok' }, false), 'sent');
  assert.deepEqual([h2.recent, h2.toggles], [[12], 1]);
});

test('closing during upload or switching to another panel is never undone by a late send', async () => {
  // 上传期间用户已手动关闭面板
  const h = closeHarness();
  const done = h.flow.send(() => Promise.resolve(), { id: 1 }, { id: 13, key: '' }, false);
  await tick();
  h.open = false;
  h.current = null;
  h.uploads[0].d.resolve({ key: 'img_v3_fake_a' });
  assert.equal(await done, 'sent');
  assert.deepEqual([h.toggles, h.open], [0, false]);
  // 上传期间关闭后又打开了新面板：不关新面板
  const h2 = closeHarness();
  const done2 = h2.flow.send(() => Promise.resolve(), { id: 1 }, { id: 14, key: '' }, false);
  await tick();
  h2.current = { id: 'p2' };
  h2.uploads[0].d.resolve({ key: 'img_v3_fake_b' });
  assert.equal(await done2, 'sent');
  assert.deepEqual([h2.toggles, h2.open], [0, true]);
  // 同一面板上连续两次发送：只关第一次
  const h3 = closeHarness();
  const a = h3.flow.send(() => Promise.resolve(), { id: 1 }, { id: 15, key: 'img_v3_a' }, false);
  const b = h3.flow.send(() => Promise.resolve(), { id: 1 }, { id: 16, key: 'img_v3_b' }, false);
  h3.open = true; // 即使开关状态读数滞后，也不会第二次点击
  await Promise.all([a, b]);
  assert.equal(h3.toggles, 1);
  assert.equal(SHL.shouldClosePanel({}, h3.current, true), false);
});

test('closing after send re-checks synchronously that the panel root is still connected and visible', () => {
  const page = emojiPage();
  const att = SHL.attachToPanel({ root: page.root, popup: page.popup }, ownNodes(),
    computedOf, () => {});
  const ctx = { panel: att };
  assert.equal(SHL.isPanelOpen(att, computedOf), true);
  assert.equal(SHL.shouldClosePanel(ctx, att, SHL.isPanelOpen(att, computedOf)), true);
  // 用户已关闭面板：弹窗脱离文档，但下一帧清理尚未执行（att 仍是当前面板，子节点父级关系仍在）
  page.doc.body.removeChild(page.popup);
  assert.equal(SHL.isAttached(att), true);
  assert.equal(page.root.isConnected, false);
  assert.equal(SHL.isPanelOpen(att, computedOf), false);
  assert.equal(SHL.shouldClosePanel(ctx, att, SHL.isPanelOpen(att, computedOf)), false);
  // 弹窗仍在文档中但被隐藏（display:none / visibility:hidden / 尺寸为 0）
  page.doc.body.appendChild(page.popup);
  assert.equal(SHL.isPanelOpen(att, computedOf), true);
  page.popup.computed.display = 'none';
  assert.equal(SHL.isPanelOpen(att, computedOf), false);
  page.popup.computed.display = 'block';
  page.root.computed.visibility = 'hidden';
  assert.equal(SHL.isPanelOpen(att, computedOf), false);
  page.root.computed.visibility = 'visible';
  const rect = page.root.getBoundingClientRect;
  page.root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
  assert.equal(SHL.isPanelOpen(att, computedOf), false);
  page.root.getBoundingClientRect = rect;
  assert.equal(SHL.isPanelOpen(att, computedOf), true);
  assert.equal(SHL.shouldClosePanel(ctx, att, 1), false); // 只接受同步检查得出的 true
  assert.equal(SHL.isPanelOpen(null, computedOf), false);
  // checkTarget 与关窗共用同步检查
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  assert.ok(/shouldClosePanel\(ctx, att, SHL\.isPanelOpen\(att, getStyle\)\)/.test(js));
  assert.ok(/attached: SHL\.isPanelOpen\(att, getStyle\)/.test(js));
});

test('a send that succeeds only after switching from config A to B leaves B untouched', async () => {
  const h = closeHarness();
  const pending = deferred();
  const done = h.flow.send(() => pending.promise, { id: 1 }, { id: 21, key: 'img_v3_a' }, false);
  h.switchTo('fpB'); // A 已发出、结果未返回时切到 B
  pending.resolve();
  assert.equal(await done, 'stale');
  assert.deepEqual([h.recent, h.toggles, h.open], [[], 0, true]); // 不写最近记录、不持久化、不关窗

  // 重传路径：缓存 key 被拒 → 重新上传 → 再次发送期间切到 B → 成功
  const h2 = closeHarness();
  const second = deferred();
  let calls = 0;
  const fn = () => { calls += 1; return calls === 1 ? Promise.reject(new Error('kite fail')) : second.promise; };
  const done2 = h2.flow.send(fn, { id: 1 }, { id: 22, key: 'img_v3_old' }, false);
  await tick();
  h2.uploads[0].d.resolve({ key: 'img_v3_fake_new' });
  await tick();
  h2.switchTo('fpB');
  second.resolve();
  assert.equal(await done2, 'stale');
  assert.deepEqual([h2.recent, h2.toggles], [[], 0]);
});

// ---- AKKIA-787：发送后自动关闭默认启用、飞书原生贴纸进最近使用、最近记录移除 ----

test('closeAfterSend defaults to on and respects an explicit false', () => {
  assert.equal(SHL.closeAfterSendEnabled({}), true);
  assert.equal(SHL.closeAfterSendEnabled(null), true);
  assert.equal(SHL.closeAfterSendEnabled({ server: 'https://a.example.test' }), true);
  assert.equal(SHL.closeAfterSendEnabled({ closeAfterSend: true }), true);
  assert.equal(SHL.closeAfterSendEnabled({ closeAfterSend: false }), false);
  assert.equal(SHL.closeAfterSendEnabled({ closeAfterSend: 'false' }), true); // 非布尔值视为未设置
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  assert.ok(!/state\.settings\.closeAfterSend/.test(js)); // UI 只经 closeAfterSendEnabled 读取
  assert.ok(js.includes('close.checked = SHL.closeAfterSendEnabled(state.settings)'));
});

const NATIVE_A = { kind: 'native', key: 'img_v3_native_a', width: 300, height: 280, preview: 'https://cdn.example.test/a.png' };

const RS = 'https://a.example.test';
const RFP = SHL.configFingerprint(RS, 'tokA');
const RFP2 = SHL.configFingerprint(RS, 'tokA2');

function useAll(store, entries, fp = RFP, t0 = 1000) {
  return entries.reduce((acc, e, i) => SHL.recordRecentOp(acc, { op: 'use', entry: e }, fp, t0 + i), store);
}

function okJson(json) {
  return { ok: true, status: 200, json: () => Promise.resolve(json) };
}

test('mixed recent list keeps string ids and native entries ordered by last use', () => {
  let store = useAll(SHL.migrateRecentStore(null), ['1:10', NATIVE_A, '2:20']);
  assert.deepEqual(SHL.recentView(store, RFP).map(SHL.recentEntryId), ['2:20', 'native:img_v3_native_a', '1:10']);
  // 再次使用原生贴纸：去重并排到最前（key 前后的空白与引号先规范化）
  store = SHL.recordRecentOp(store, { op: 'use', entry: { ...NATIVE_A, key: ' "img_v3_native_a" ', preview: 'javascript:alert(1)' } }, RFP, 5000);
  const view = SHL.recentView(store, RFP);
  assert.deepEqual(view.map(SHL.recentEntryId), ['native:img_v3_native_a', '2:20', '1:10']);
  assert.equal(view[0].preview, ''); // 不安全的预览地址被丢弃
  // 每条记录只保留最后一次操作
  assert.equal(store.pending.length, 3);
  // 无效记录不入列，也不破坏已有列表
  const same = SHL.recordRecentOp(store, { op: 'use', entry: { kind: 'native', key: 'bad key!' } }, RFP, 6000);
  assert.deepEqual(SHL.recentView(same, RFP).map(SHL.recentEntryId), ['native:img_v3_native_a', '2:20', '1:10']);
  assert.equal(SHL.recordRecentOp(store, { op: 'use', entry: 5 }, RFP, 6000).pending.length, 3);
  // 共用上限
  let many = SHL.migrateRecentStore(null);
  for (let i = 0; i < SHL.RECENT_MAX + 5; i++) {
    many = SHL.recordRecentOp(many, { op: 'use', entry: i % 2 ? SHL.recentId(1, i) : { key: 'img_v3_n' + i } }, RFP, 1000);
  }
  const manyView = SHL.recentView(many, RFP);
  assert.equal(manyView.length, SHL.RECENT_MAX);
  assert.equal(SHL.recentEntryId(manyView[0]), 'native:img_v3_n44');
});

test('recordRecentOp keeps timestamps strictly increasing and does not mutate input', () => {
  const s0 = SHL.migrateRecentStore(null);
  const s1 = SHL.recordRecentOp(s0, { op: 'use', entry: '1:10' }, RFP, 5000);
  const s2 = SHL.recordRecentOp(s1, { op: 'use', entry: '1:11' }, RFP, 4000); // 时钟回拨
  assert.deepEqual(s2.pending.map((x) => x.at), [5000, 5001]);
  assert.equal(s0.pending.length, 0);
  assert.equal(s1.pending.length, 1);
  // 未登录或无后端地址时不记录
  assert.equal(SHL.recordRecentOp(s0, { op: 'use', entry: '1:10' }, '', 1), s0);
  // 换到其他凭据（含其他后端）：原有操作保留，新操作记在新凭据名下
  const other = SHL.recordRecentOp(s1, { op: 'use', entry: '1:12' }, 'fpB', 6000);
  assert.deepEqual(other.pending.map((x) => [x.id, x.owner]), [['1:10', 'f:' + RFP], ['1:12', 'f:fpB']]);
  // 待上传操作数量有上限，只保留最新的
  let big = SHL.migrateRecentStore(null);
  for (let i = 0; i < 130; i++) big = SHL.recordRecentOp(big, { op: 'remove', id: '9:' + i }, RFP, 1000);
  assert.equal(big.pending.length, 60);
  assert.equal(big.pending[0].id, '9:70');
  assert.equal(SHL.recordRecentOp(big, { op: 'remove', id: '../x' }, RFP, 1).pending.length, 60);
});

test('resolveRecent restores native entries alongside synced stickers and skips missing ones', () => {
  const { packs } = SHL.parseSyncResponse(sampleSync());
  const list = ['2:20', NATIVE_A, '1:99', { kind: 'native', key: '' }, '1:10'];
  const resolved = SHL.resolveRecent(list, packs);
  assert.deepEqual(resolved.map((e) => e.id), ['2:20', 'native:img_v3_native_a', '1:10']);
  assert.deepEqual(resolved.map((e) => e.native), [false, true, false]);
  const n = resolved[1];
  assert.equal(n.item.key, 'img_v3_native_a');
  assert.equal(n.item.thumbUrl, 'https://cdn.example.test/a.png');
  assert.equal(n.item.native.key, 'img_v3_native_a');
  assert.equal(n.pack.name, '飞书原生贴纸');
  // 未同步任何包时，原生记录仍可显示
  assert.deepEqual(SHL.resolveRecent(list, []).map((e) => e.id), ['native:img_v3_native_a']);
});

test('removing a recent entry records a tombstone that hides it locally and is uploaded', () => {
  let store = useAll(SHL.migrateRecentStore(null), ['1:10', NATIVE_A, '2:20']);
  store = SHL.recordRecentOp(store, { op: 'remove', id: 'native:img_v3_native_a' }, RFP, 9000);
  assert.deepEqual(SHL.recentView(store, RFP).map(SHL.recentEntryId), ['2:20', '1:10']);
  store = SHL.recordRecentOp(store, { op: 'remove', id: '2:20' }, RFP, 9001);
  assert.deepEqual(SHL.recentView(store, RFP), ['1:10']);
  const body = SHL.recentRequestBody(SHL.recentOpsToSend(store, RFP));
  assert.deepEqual(body.used, [{ id: '1:10', used_at: 1000 }]);
  assert.deepEqual(body.removed, [
    { id: 'native:img_v3_native_a', removed_at: 9000 },
    { id: '2:20', removed_at: 9001 },
  ]);
  // 已同步列表中的条目同样可以移除
  const synced = SHL.applyRecentResponse(store, { account: '7', list: [{ id: '3:30', entry: '3:30', at: 5 }] }, RS, RFP, [], true);
  const removed = SHL.recordRecentOp(synced, { op: 'remove', id: '3:30' }, RFP, 10000);
  assert.ok(!SHL.recentView(removed, RFP).includes('3:30'));
});

test('legacy local-only recent list migrates to pending uploads in original order', () => {
  const legacy = { fp: RFP, list: ['2:20', NATIVE_A, null, 'bogus', '1:10'] };
  const store = SHL.migrateRecentStore(legacy);
  assert.equal(store.v, 3);
  assert.deepEqual(store.list, []);
  assert.deepEqual(store.bindings, []);
  assert.deepEqual(store.pending.map((x) => [x.op, x.id, x.owner]), [
    ['use', '2:20', 'f:' + RFP],
    ['use', 'native:img_v3_native_a', 'f:' + RFP],
    ['use', '1:10', 'f:' + RFP],
  ]);
  // 旧记录使用极早的时间戳：保持原顺序，排在任何真实使用之后
  assert.ok(store.pending.every((x) => x.at > 0 && x.at < 2000000));
  assert.deepEqual(SHL.recentView(store, RFP).map(SHL.recentEntryId), ['2:20', 'native:img_v3_native_a', '1:10']);
  const next = SHL.recordRecentOp(store, { op: 'use', entry: '5:50' }, RFP, Date.now());
  assert.equal(SHL.recentView(next, RFP)[0], '5:50');
  // 首次同步把本机已有记录合并上传
  const body = SHL.recentRequestBody(SHL.recentOpsToSend(store, RFP));
  assert.deepEqual(body.used.map((x) => x.id), ['1:10', 'native:img_v3_native_a', '2:20']);
  assert.deepEqual(body.used[1], { id: 'native:img_v3_native_a', used_at: body.used[1].used_at, width: 300, height: 280, preview: 'https://cdn.example.test/a.png' });
  // 其他凭据的旧记录不显示、不上传
  assert.deepEqual(SHL.recentView(store, RFP2), []);
  assert.deepEqual(SHL.recentOpsToSend(store, RFP2), []);
  // 损坏或未知结构
  assert.deepEqual(SHL.migrateRecentStore('x').pending, []);
  const bad = SHL.migrateRecentStore({ v: 3, list: [{ id: '1:1', entry: '1:1', at: 'x' }], bindings: [{ fp: '' }, 5], pending: [{ op: 'use', entry: '1:1', at: 5 }, { op: 'remove', id: '1:2', at: 5, owner: 'x' }] });
  assert.deepEqual([bad.list, bad.bindings, bad.pending], [[], [], []]);
  // v2 结构原样读回
  const round = SHL.migrateRecentStore(JSON.parse(JSON.stringify(next)));
  assert.deepEqual(round, next);
});

test('parseRecentResponse validates account and entries', () => {
  assert.equal(SHL.parseRecentResponse(null), null);
  assert.equal(SHL.parseRecentResponse({ items: [] }), null); // 缺少账号
  assert.equal(SHL.parseRecentResponse({ account: '7' }), null);
  const parsed = SHL.parseRecentResponse({
    account: 7,
    items: [
      { id: 'native:img_v3_native_a', used_at: 30, key: 'img_v3_native_a', width: 300, height: 280, preview: 'https://cdn.example.test/a.png' },
      { id: '1:10', used_at: 20 },
      { id: 'native:img_v3_x', used_at: 10, key: 'img_v3_other' }, // id 与 key 不一致
      { id: '../etc', used_at: 5 },
      { id: '1:11' }, // 缺少时间
      null,
    ],
  });
  assert.equal(parsed.account, '7');
  assert.deepEqual(parsed.list.map((x) => [x.id, x.at]), [['native:img_v3_native_a', 30], ['1:10', 20]]);
  assert.deepEqual(parsed.list[0].entry, NATIVE_A);
});

test('applyRecentResponse binds the credential, adopts the list and keeps unsent ops', () => {
  let store = useAll(SHL.migrateRecentStore(null), ['1:10', '2:20']);
  const sent = SHL.recentOpsToSend(store, RFP);
  // 请求期间又发送了一张
  store = SHL.recordRecentOp(store, { op: 'use', entry: '3:30' }, RFP, 2000);
  const server = { account: '7', list: [{ id: '2:20', entry: '2:20', at: 1001 }, { id: '1:10', entry: '1:10', at: 1000 }, { id: '4:40', entry: '4:40', at: 500 }] };
  store = SHL.applyRecentResponse(store, server, RS, RFP, sent, true);
  assert.deepEqual(store.bindings, [{ fp: RFP, account: RS + '|7' }]);
  assert.equal(store.listOwner, RS + '|7');
  assert.deepEqual(store.pending.map((x) => [x.id, x.owner]), [['3:30', 'a:' + RS + '|7']]);
  assert.deepEqual(SHL.recentView(store, RFP), ['3:30', '2:20', '1:10', '4:40']);
  // 已确认账号后的新操作记在账号名下
  store = SHL.recordRecentOp(store, { op: 'use', entry: '5:50' }, RFP, 3000);
  assert.equal(store.pending.at(-1).owner, 'a:' + RS + '|7');
  // 不替换列表的结果（如旧凭据补传）只确认归属
  const flushed = SHL.applyRecentResponse(store, { account: '8', list: [{ id: '9:90', entry: '9:90', at: 1 }] }, RS, 'fpOld', [], false);
  assert.equal(flushed.listOwner, RS + '|7');
  assert.deepEqual(SHL.recentView(flushed, RFP), SHL.recentView(store, RFP));
});

test('new credential only sees its own operations until the same account is confirmed', () => {
  let store = useAll(SHL.migrateRecentStore(null), ['1:10', NATIVE_A]);
  store = SHL.applyRecentResponse(store, { account: '7', list: [{ id: '2:20', entry: '2:20', at: 900 }] }, RS, RFP, SHL.recentOpsToSend(store, RFP), true);
  store = SHL.recordRecentOp(store, { op: 'use', entry: '5:50' }, RFP, 3000); // 账号名下尚未上传的操作
  // 同一后端换了令牌：确认账号前看不到旧账号的列表与待上传操作（即使没有任何贴纸包也不会解析出旧账号的原生贴纸）
  assert.deepEqual(SHL.recentView(store, RFP2), []);
  assert.deepEqual(SHL.resolveRecent(SHL.recentView(store, RFP2), []), []);
  assert.deepEqual(SHL.recentOpsToSend(store, RFP2), []);
  const relog = SHL.recordRecentOp(store, { op: 'use', entry: '6:60' }, RFP2, 4000);
  assert.deepEqual(SHL.recentView(relog, RFP2), ['6:60']);
  assert.deepEqual(SHL.recentOpsToSend(relog, RFP2).map((x) => x.id), ['6:60']);
  // 确认是同一账号：恢复显示账号的列表与待上传操作，并接着上传
  const same = SHL.applyRecentResponse(relog, { account: '7', list: [{ id: '2:20', entry: '2:20', at: 900 }] }, RS, RFP2, SHL.recentOpsToSend(relog, RFP2), true);
  assert.deepEqual(SHL.recentView(same, RFP2), ['5:50', '2:20']);
  assert.deepEqual(SHL.recentOpsToSend(same, RFP2).map((x) => x.id), ['5:50']);
  // 确认是另一个账号：只显示新账号的内容；旧账号的待上传操作保留在本机、不显示也不上传，旧账号再登录时补传
  const other = SHL.applyRecentResponse(relog, { account: '8', list: [{ id: '9:90', entry: '9:90', at: 1 }] }, RS, RFP2, SHL.recentOpsToSend(relog, RFP2), true);
  assert.deepEqual(SHL.recentView(other, RFP2), ['9:90']);
  assert.deepEqual(SHL.recentOpsToSend(other, RFP2), []);
  assert.equal(SHL.recentHeldCount(other, RFP2), 1);
  const back = SHL.applyRecentResponse(other, { account: '7', list: [] }, RS, 'fp3', [], true);
  assert.deepEqual(SHL.recentOpsToSend(back, 'fp3').map((x) => x.id), ['5:50']);
});

test('pending cap drops operations of other owners before the current ones', () => {
  let store = SHL.recordRecentOp(SHL.migrateRecentStore(null), { op: 'use', entry: '7:1' }, 'fpOther', 1);
  for (let i = 0; i < 60; i++) store = SHL.recordRecentOp(store, { op: 'use', entry: '1:' + i }, RFP, 1000 + i);
  assert.equal(store.pending.length, 60);
  assert.ok(store.pending.every((x) => x.owner === 'f:' + RFP));
  assert.equal(store.pending[0].id, '1:0');
});

test('logout keeps pending operations and only drops the local list', () => {
  let store = useAll(SHL.migrateRecentStore(null), ['1:10']);
  store = SHL.applyRecentResponse(store, { account: '7', list: [{ id: '2:20', entry: '2:20', at: 5 }] }, RS, RFP, [], true);
  const out = SHL.dropRecentList(store);
  assert.deepEqual([out.list, out.listOwner], [[], '']);
  assert.deepEqual(out.pending, store.pending);
  assert.deepEqual(out.bindings, store.bindings);
  assert.equal(store.list.length, 1); // 不修改入参
});

test('settings change flushes with the old credential before revoking it and never deletes pending ops', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const apply = /function applySettings\(next\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(apply.includes('flushRecentFor(prev);'));
  assert.ok(apply.includes('SHL.dropRecentList(state.recentStore)'));
  assert.ok(apply.includes('resetRecentSync();'));
  assert.ok(!apply.includes('removeItem(LS_RECENT)') && !apply.includes('migrateRecentStore(null)'));
  const revoke = /function revokeOwnToken\(server, token\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(revoke.indexOf('waitRecentFlush(token)') !== -1);
  assert.ok(revoke.indexOf('waitRecentFlush(token)') < revoke.indexOf('fx.fetch(urls.logout'));
  // 打开面板与同步贴纸包后节流拉取，本机操作后稍后上传
  assert.ok(/syncPacks\(false\);\n {4}maybeSyncRecent\(\);/.test(js));
  const record = /function recordRecent\(op\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(record.includes('recentSync.sync()'));
});

test('recentOpsToSend batches oldest operations first', () => {
  let store = SHL.migrateRecentStore(null);
  for (let i = 0; i < 45; i++) store = SHL.recordRecentOp(store, { op: 'use', entry: '1:' + i }, RFP, 1000 + i);
  const batch = SHL.recentOpsToSend(store, RFP);
  assert.equal(batch.length, 20);
  assert.equal(batch[0].id, '1:0');
  assert.deepEqual(SHL.recentOpsToSend(store, 'fpOther'), []);
  assert.deepEqual(SHL.recentOpsToSend(null, RFP), []);
});

test('recentOpsToSend keeps each request within the byte budget for native thumbnails', () => {
  const thumb = 'data:image/webp;base64,' + 'A'.repeat(16384 - 23);
  assert.equal(SHL.nativeRecent({ key: 'img_v3_t', preview: thumb }).preview, thumb);
  let store = SHL.migrateRecentStore(null);
  for (let i = 0; i < 8; i++) store = SHL.recordRecentOp(store, { op: 'use', entry: { key: 'img_v3_t' + i, preview: thumb } }, RFP, 1000 + i);
  store = SHL.recordRecentOp(store, { op: 'remove', id: '1:1' }, RFP, 2000);
  const batch = SHL.recentOpsToSend(store, RFP);
  assert.equal(batch.length, 3);
  const bytes = Buffer.byteLength(JSON.stringify(SHL.recentRequestBody(batch)));
  assert.ok(bytes <= SHL.RECENT_SYNC_BYTES && bytes < 64 * 1024, String(bytes));
  // 待上传操作数量有上限（本机存储空间有限）
  let big = SHL.migrateRecentStore(null);
  for (let i = 0; i < 80; i++) big = SHL.recordRecentOp(big, { op: 'use', entry: '2:' + i }, RFP, 1000 + i);
  assert.equal(big.pending.length, 60);
});

function recentSyncHarness(responses) {
  const h = { store: SHL.migrateRecentStore(null), calls: [], applied: 0, ctx: { server: RS, fp: RFP, token: 'tokA' }, now: 100 };
  h.sync = SHL.createRecentSync({
    fetch: (url, init) => {
      h.calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
      const next = responses.shift();
      return typeof next === 'function' ? next(h) : next;
    },
    now: () => h.now,
    context: () => h.ctx,
    getStore: () => h.store,
    setStore: (s) => { h.store = s; },
    onApplied: () => { h.applied += 1; },
  });
  return h;
}

test('createRecentSync pulls when nothing pending and pushes pending ops with bearer token', async () => {
  const h = recentSyncHarness([
    okJson({ account: '7', items: [{ id: '2:20', used_at: 50 }] }),
    okJson({ account: '7', items: [{ id: '1:10', used_at: 200 }, { id: '2:20', used_at: 50 }] }),
  ]);
  assert.equal(await h.sync.sync(), 'ok');
  assert.equal(h.calls[0].url, RS + '/api/sync/recent');
  assert.equal(h.calls[0].init.method, 'GET');
  assert.equal(h.calls[0].init.headers.Authorization, 'Bearer tokA');
  assert.equal(h.calls[0].init.credentials, 'omit');
  assert.deepEqual(SHL.recentView(h.store, RFP), ['2:20']);
  h.store = SHL.recordRecentOp(h.store, { op: 'use', entry: '1:10' }, RFP, 200);
  assert.equal(await h.sync.sync(), 'ok');
  assert.equal(h.calls[1].init.method, 'POST');
  assert.equal(h.calls[1].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(h.calls[1].body, { used: [{ id: '1:10', used_at: 200 }], removed: [] });
  assert.deepEqual(h.store.pending, []);
  assert.deepEqual(SHL.recentView(h.store, RFP), ['1:10', '2:20']);
  assert.equal(h.applied, 2);
  assert.equal(h.sync.state().lastOkAt, 100);
});

test('createRecentSync degrades to local cache when backend fails', async () => {
  const h = recentSyncHarness([
    () => Promise.reject(new TypeError('Failed to fetch')),
    { ok: false, status: 500, json: () => Promise.resolve({}) },
    { ok: false, status: 401, json: () => Promise.resolve({}) },
    okJson({ unexpected: true }),
    () => { throw new Error('sync throw'); },
  ]);
  h.store = useAll(h.store, ['1:10', NATIVE_A]);
  const before = h.store;
  for (let i = 0; i < 5; i++) assert.equal(await h.sync.sync(), 'failed');
  // 本机缓存与待上传操作原样保留，列表照常可用
  assert.equal(h.store, before);
  assert.deepEqual(SHL.recentView(h.store, RFP).map(SHL.recentEntryId), ['native:img_v3_native_a', '1:10']);
  assert.match(h.sync.state().error, /sync throw/);
  assert.equal(h.applied, 0);
});

test('createRecentSync stops requesting after 404 from an older backend', async () => {
  const h = recentSyncHarness([{ ok: false, status: 404, json: () => Promise.resolve({}) }]);
  assert.equal(await h.sync.sync(), 'failed');
  assert.equal(h.sync.state().unsupportedFp, RFP);
  assert.equal(await h.sync.sync(), 'skipped');
  assert.equal(h.calls.length, 1);
  // 换凭据后重新尝试（这里没有预置响应，按失败处理，异常不会抛到调用方）
  h.ctx = { server: RS, fp: RFP2, token: 'tokA2' };
  assert.equal(await h.sync.sync(), 'failed');
  assert.equal(h.calls.length, 2);
});

test('createRecentSync skips without login and keeps results of requests that outlive a credential switch', async () => {
  const none = recentSyncHarness([]);
  none.ctx = { server: '', fp: '', token: '' };
  assert.equal(await none.sync.sync(), 'skipped');
  assert.equal(none.calls.length, 0);

  let release;
  const h = recentSyncHarness([() => new Promise((r) => { release = r; })]);
  h.store = useAll(h.store, ['1:10']);
  const pending = h.sync.sync();
  assert.equal(await h.sync.sync(), 'queued');
  h.ctx = { server: RS, fp: RFP2, token: 'tokA2' }; // 请求途中换了凭据
  h.sync.reset();
  release(okJson({ account: '7', items: [{ id: '1:10', used_at: 1000 }] }));
  assert.equal(await pending, 'ok');
  // 后端已合并的操作不再待上传，旧凭据的归属被记下；列表不替换，新凭据确认账号前也看不到
  assert.deepEqual(h.store.pending, []);
  assert.deepEqual(h.store.bindings, [{ fp: RFP, account: RS + '|7' }]);
  assert.equal(h.store.listOwner, '');
  assert.deepEqual(SHL.recentView(h.store, RFP2), []);
  assert.equal(h.applied, 0);
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

test('late response of an old-credential sync never overwrites the newer list of the same account', async () => {
  let releaseOld;
  const h = recentSyncHarness([
    () => new Promise((r) => { releaseOld = r; }),
    okJson({ account: '7', items: [{ id: '1:10', used_at: 1000 }] }),
    () => new Promise((r) => { releaseRefresh = r; }),
  ]);
  let releaseRefresh;
  const old = h.sync.sync(); // 旧凭据的 GET 暂不返回
  h.ctx = { server: RS, fp: RFP2, token: 'tokA2' };
  h.sync.reset();
  assert.equal(await h.sync.sync(), 'ok'); // 同账号新凭据先完成
  assert.deepEqual(SHL.recentView(h.store, RFP2), ['1:10']);
  releaseOld(okJson({ account: '7', items: [] })); // 旧响应后到：空列表
  assert.equal(await old, 'ok');
  await settle();
  // 随后的拉取还没返回时，本机缓存（重新读取）仍是新凭据拿到的列表
  const reread = SHL.migrateRecentStore(JSON.parse(JSON.stringify(h.store)));
  assert.deepEqual(SHL.recentView(reread, RFP2), ['1:10']);
  assert.equal(reread.list.length, 1);
  assert.equal(h.calls.length, 3); // 迟到响应属于同一账号：以一次新的拉取为准
  releaseRefresh(okJson({ account: '7', items: [{ id: '1:10', used_at: 1000 }] }));
  await settle();
  assert.deepEqual(SHL.recentView(h.store, RFP2), ['1:10']);
});

test('late flush response of the old credential never resurrects an entry removed by the new credential', async () => {
  let releaseFlush;
  const h = recentSyncHarness([
    okJson({ account: '7', items: [] }),
    () => new Promise((r) => { releaseFlush = r; }),
    okJson({ account: '7', items: [] }),
    okJson({ account: '7', items: [{ id: '3:30', used_at: 5000 }] }),
    okJson({ account: '7', items: [] }),
    () => new Promise((r) => { releaseRefresh = r; }),
  ]);
  let releaseRefresh;
  assert.equal(await h.sync.sync(), 'ok'); // 旧凭据已确认账号 7
  h.store = SHL.recordRecentOp(h.store, { op: 'use', entry: '3:30' }, RFP, 5000);
  const flushing = h.sync.flush({ server: RS, fp: RFP, token: 'tokA' }); // 旧凭据补传使用，响应延迟
  h.ctx = { server: RS, fp: RFP2, token: 'tokA2' };
  h.sync.reset();
  assert.equal(await h.sync.sync(), 'ok'); // 确认同账号后补传同一条使用
  assert.deepEqual(SHL.recentView(h.store, RFP2), ['3:30']);
  h.store = SHL.recordRecentOp(h.store, { op: 'remove', id: '3:30' }, RFP2, 6000);
  assert.equal(await h.sync.sync(), 'ok'); // 新凭据成功移除
  assert.deepEqual(SHL.recentView(h.store, RFP2), []);
  releaseFlush(okJson({ account: '7', items: [{ id: '3:30', used_at: 5000 }] })); // 旧补传响应后到
  assert.equal(await flushing, 'ok');
  await settle();
  // 随后的拉取还没返回时，条目也没有重新出现
  assert.deepEqual(SHL.recentView(h.store, RFP2), []);
  assert.deepEqual(h.store.list, []);
  assert.deepEqual(h.store.pending, []);
  assert.equal(h.calls.at(-1).init.method, 'GET');
  releaseRefresh(okJson({ account: '7', items: [] }));
  await settle();
  assert.deepEqual(SHL.recentView(h.store, RFP2), []);
});

test('flush result that removes visible pending ops refreshes the current list of the same account', async () => {
  let releaseFlush;
  const h = recentSyncHarness([
    okJson({ account: '7', items: [] }),
    () => new Promise((r) => { releaseFlush = r; }),
    okJson({ account: '7', items: [{ id: '3:30', used_at: 5000 }] }),
  ]);
  await h.sync.sync();
  h.store = SHL.recordRecentOp(h.store, { op: 'use', entry: '3:30' }, RFP, 5000);
  const flushing = h.sync.flush({ server: RS, fp: RFP, token: 'tokA' });
  // 新凭据只做了拉取（后端当时还没收到补传），该条仍靠账号名下的待上传操作显示
  h.ctx = { server: RS, fp: RFP2, token: 'tokA2' };
  h.sync.reset();
  h.store = SHL.applyRecentResponse(h.store, { account: '7', list: [] }, RS, RFP2, [], true);
  assert.deepEqual(SHL.recentView(h.store, RFP2), ['3:30']);
  releaseFlush(okJson({ account: '7', items: [{ id: '3:30', used_at: 5000 }] }));
  await flushing;
  await settle();
  // 补传清理了待上传操作，但不用旧响应替换列表；随后的拉取让该条重新以后端结果显示
  assert.deepEqual(SHL.recentView(h.store, RFP2), ['3:30']);
  assert.deepEqual(h.store.pending, []);
  assert.deepEqual(h.store.list.map((x) => x.id), ['3:30']);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].init.headers.Authorization, 'Bearer tokA2');
});

test('createRecentSync.flush uploads with the old credential so legacy and unsent records survive a switch', async () => {
  // 旧版本只存本机的记录，首次同步前就换了令牌
  const h = recentSyncHarness([
    okJson({ account: '7', items: [{ id: '2:20', used_at: 999999 }, { id: '1:10', used_at: 999998 }] }),
    okJson({ account: '7', items: [{ id: '2:20', used_at: 999999 }, { id: '1:10', used_at: 999998 }] }),
  ]);
  h.store = SHL.migrateRecentStore({ fp: RFP, list: ['2:20', '1:10'] });
  const old = { server: RS, fp: RFP, token: 'tokA' };
  h.ctx = { server: RS, fp: RFP2, token: 'tokA2' };
  assert.equal(await h.sync.flush(old), 'ok');
  assert.equal(h.calls[0].init.headers.Authorization, 'Bearer tokA');
  assert.deepEqual(h.calls[0].body.used.map((x) => x.id), ['1:10', '2:20']);
  assert.deepEqual(h.store.pending, []);
  // 新凭据确认是同一账号后看到完整列表
  assert.equal(await h.sync.sync(), 'ok');
  assert.equal(h.calls[1].init.headers.Authorization, 'Bearer tokA2');
  assert.deepEqual(SHL.recentView(h.store, RFP2), ['2:20', '1:10']);
  // 没有要补传的操作时不发请求
  assert.equal(await h.sync.flush(old), 'skipped');
  assert.equal(h.calls.length, 2);
});

test('createRecentSync.flush failure keeps operations for the same account to upload after re-login', async () => {
  const h = recentSyncHarness([
    okJson({ account: '7', items: [] }),
    () => Promise.reject(new TypeError('Failed to fetch')),
    okJson({ account: '9', items: [] }),
    okJson({ account: '7', items: [] }),
    okJson({ account: '7', items: [{ id: '3:30', used_at: 5000 }] }),
  ]);
  assert.equal(await h.sync.sync(), 'ok'); // 当前凭据已确认账号 7
  h.store = SHL.recordRecentOp(h.store, { op: 'use', entry: '3:30' }, RFP, 5000);
  h.store = SHL.recordRecentOp(h.store, { op: 'remove', id: '1:10' }, RFP, 5001);
  // 1.5 秒上传延迟内退出登录：补传失败，操作留在本机
  assert.equal(await h.sync.flush({ server: RS, fp: RFP, token: 'tokA' }), 'failed');
  assert.equal(h.store.pending.length, 2);
  // 另一个账号登录：看不到也不上传这些操作
  h.ctx = { server: RS, fp: 'fpOther', token: 'tokOther' };
  assert.equal(await h.sync.sync(), 'ok');
  assert.equal(h.calls[2].init.method, 'GET');
  assert.deepEqual(SHL.recentView(h.store, 'fpOther'), []);
  assert.equal(h.store.pending.length, 2);
  // 原账号重新登录：确认账号后补传使用与移除
  h.ctx = { server: RS, fp: RFP2, token: 'tokA2' };
  h.sync.reset();
  assert.equal(await h.sync.sync(), 'ok');
  assert.equal(h.calls[3].init.method, 'GET'); // 先确认新凭据的账号
  assert.equal(h.calls[4].init.method, 'POST'); // 确认是同一账号后，同一次触发里接着补传
  assert.deepEqual(h.calls[4].body, { used: [{ id: '3:30', used_at: 5000 }], removed: [{ id: '1:10', removed_at: 5001 }] });
  assert.deepEqual(h.store.pending, []);
  assert.deepEqual(SHL.recentView(h.store, RFP2), ['3:30']);
});

test('createRecentSync continues in batches until pending ops are uploaded', async () => {
  const reply = () => okJson({ account: '7', items: [] });
  const h = recentSyncHarness([reply(), reply(), reply(), reply()]);
  for (let i = 0; i < 45; i++) h.store = SHL.recordRecentOp(h.store, { op: 'use', entry: '1:' + i }, RFP, 1000 + i);
  assert.equal(await h.sync.sync(), 'ok');
  assert.deepEqual(h.calls.map((c) => c.body.used.length), [20, 20, 5]);
  assert.deepEqual(h.store.pending, []);
});

// 原生贴纸面板的构造（结构为推断，非实机样本）：HostRoot → grid 宿主（含多个格子）→ Cell 组件(sticker) → 格子宿主
function nativeSticker(key, thumb) {
  return {
    stickerId: '7', stickerSetId: '3',
    image: {
      key: 'img_v3_fallback',
      origin: { key: ' ' + key + ' ', width: 240, height: 200, urls: ['lark://x', 'https://cdn.example.test/o-' + key + '.png'] },
      thumbnail: { urls: thumb ? [thumb] : [] },
    },
  };
}

function cellDom(name) { return { nodeType: 1, name, querySelectorAll: () => [] }; }

function nativeTree(cells, stickers) {
  const gridDom = { nodeType: 1, name: 'grid', querySelectorAll: () => cells };
  const hostRoot = fiber(3);
  const grid = fiber(5, { className: 'sticker-grid', stickers }, gridDom);
  link(hostRoot, [grid]);
  link(grid, cells.map((dom, i) => link(fiber(0, { sticker: stickers[i], onClick: () => {} }),
    [fiber(5, { className: 'sticker-img-wrapper' }, dom)])));
  return hostRoot;
}

test('nativeStickerFromTree reads the clicked cell from the committed tree only', () => {
  const cellA = cellDom('A');
  const cellB = cellDom('B');
  const a = nativeSticker('img_v3_native_a', 'https://cdn.example.test/t-a.png');
  const b = nativeSticker('img_v3_native_b', 'https://cdn.example.test/t-b.png');
  const root = nativeTree([cellA, cellB], [a, b]);
  assert.deepEqual(SHL.nativeStickerFromTree(root, cellB, 'blob:file:///dom-b'), {
    kind: 'native', key: 'img_v3_native_b', width: 240, height: 200, preview: 'https://cdn.example.test/t-b.png',
  });
  assert.equal(SHL.nativeStickerFromTree(root, cellA, '').key, 'img_v3_native_a');
  // 没有缩略图时用格子 DOM 上的预览；data: 等地址不保存
  const noThumb = nativeTree([cellA], [{ image: { origin: { key: 'img_v3_c', width: 10, height: 12 } } }]);
  assert.equal(SHL.nativeStickerFromTree(noThumb, cellA, 'blob:file:///y').preview, 'blob:file:///y');
  assert.equal(SHL.nativeStickerFromTree(noThumb, cellA, 'data:image/png;base64,AAAA').preview, '');
});

test('a stale fiber left on the DOM cell never pairs A data with the B cell (double tree regression)', () => {
  // 同一个 DOM 格子：旧（alternate）分支仍是 A 且没有缩略图，FiberRoot.current 已提交 B
  const cell = cellDom('cell');
  const a = nativeSticker('img_v3_native_a', '');
  const b = nativeSticker('img_v3_native_b', '');
  const staleRoot = nativeTree([cell], [a]);
  const currentRoot = nativeTree([cell], [b]);
  const fiberRoot = { current: currentRoot };
  staleRoot.stateNode = fiberRoot;
  currentRoot.stateNode = fiberRoot;
  const staleHost = staleRoot.child.child.child; // DOM 上挂的是旧分支 A 的宿主 Fiber
  const dom = { '__reactFiber$x': staleHost, parentNode: null };
  const resolved = SHL.currentRootOf(SHL.nearestFiber(dom));
  assert.equal(resolved, currentRoot);
  const entry = SHL.nativeStickerFromTree(resolved, cell, 'blob:file:///shows-b');
  assert.equal(entry.key, 'img_v3_native_b'); // DOM 显示 B，记录与重发都是 B
  assert.deepEqual(SHL.buildNativeStickerPayload(entry).image.origin.key, 'img_v3_native_b');
  // 已提交的树里找不到这个格子（已卸载 / 只存在于旧树）：跳过记录
  assert.equal(SHL.nativeStickerFromTree(currentRoot, cellDom('gone'), 'blob:file:///z'), null);
  assert.equal(SHL.nativeStickerFromTree(null, cell, ''), null);
  // 遍历达到上限、结果不完整：跳过
  assert.equal(SHL.nativeStickerFromTree(currentRoot, cell, '', { limit: 2 }), null);
});

test('nativeStickerFromTree skips cells whose ownership cannot be confirmed', () => {
  // 格子组件之外只有列表容器带着全部贴纸：不越过包含多个格子的宿主节点
  const cellA = cellDom('A');
  const cellB = cellDom('B');
  const gridDom = { nodeType: 1, querySelectorAll: () => [cellA, cellB] };
  const root = fiber(3);
  const list = fiber(0, { sticker: nativeSticker('img_v3_list', '') });
  const grid = fiber(5, {}, gridDom);
  link(root, [list]);
  link(list, [grid]);
  link(grid, [fiber(5, {}, cellA), fiber(5, {}, cellB)]);
  assert.equal(SHL.nativeStickerFromTree(root, cellA, ''), null);
  // 单格列表：格子显示 B、格子组件 props 为空，列表组件保留 selectedSticker 指向 A 且无预览。
  // 外层宿主节点里只有这一格也照样停止上溯，不把 A 的 key 与 B 的预览配在一起
  const only = cellDom('only');
  const singleRoot = fiber(3);
  const listComp = fiber(0, { selectedSticker: nativeSticker('img_v3_native_a', ''), stickers: [] });
  const singleGrid = fiber(5, {}, { nodeType: 1, querySelectorAll: () => [only] });
  const cellComp = fiber(0, {});
  link(singleRoot, [listComp]);
  link(listComp, [singleGrid]);
  link(singleGrid, [cellComp]);
  link(cellComp, [fiber(5, { className: 'sticker-img-wrapper' }, only)]);
  assert.equal(SHL.nativeStickerFromTree(singleRoot, only, 'blob:file:///shows-b'), null);
  // 格子宿主与组件之间夹着内层宿主节点（组件在外层 DOM 之上）：同样停止，不记录
  const inner = cellDom('inner');
  const wrapRoot = fiber(3);
  const comp = fiber(0, { sticker: nativeSticker('img_v3_outer', '') });
  const outerHost = fiber(5, {}, cellDom('outer'));
  link(wrapRoot, [comp]);
  link(comp, [outerHost]);
  link(outerHost, [fiber(5, {}, inner)]);
  assert.equal(SHL.nativeStickerFromTree(wrapRoot, inner, ''), null);
  // 同一层出现两个不同 key：无法确认，跳过
  const amb = nativeTree([cellA], [nativeSticker('img_v3_x', '')]);
  amb.child.child.memoizedProps.other = nativeSticker('img_v3_y', '');
  assert.equal(SHL.nativeStickerFromTree(amb, cellA, ''), null);
  // 小黄脸 Emoji 等没有图片 key 的格子不记录
  const emoji = nativeTree([cellA], [{ key: 'SMILE', unicode: '😀' }]);
  assert.equal(SHL.nativeStickerFromTree(emoji, cellA, ''), null);
  // 查找深度有上限
  const deepRoot = fiber(3);
  let top = fiber(0, { sticker: nativeSticker('img_v3_deep', '') });
  link(deepRoot, [top]);
  for (let i = 0; i < 20; i++) { const f = fiber(0, {}); link(top, [f]); top = f; }
  link(top, [fiber(5, {}, cellA)]);
  assert.equal(SHL.nativeStickerFromTree(deepRoot, cellA, ''), null);
});

// 与 v1.4.2 实机 nativeStickerProbe 一致的结构（key 为占位值）：格子宿主之上依次是
// imageSource.source.key（depth 2 / 5 / 6）、image.source.key（depth 7 / 8）、resourceKey（depth 9），
// depth 10 为外层宿主 div.sticker-wrapper.sticker-preview-img，depth 11 的单格组件带 originKey / thumbnailKey
const REAL_KEY = 'img_v3_00ab_native-real-shape-fixture-0000000g';
function realShapeTree(cell, opts = {}) {
  const key = opts.key || REAL_KEY;
  const hostRoot = fiber(3);
  const item = fiber(0, { originKey: 'img_v3_outer_origin', thumbnailKey: 'img_v3_outer_thumb' });
  const outer = fiber(5, { className: 'lark__editor--new sticker-wrapper sticker-preview-img' },
    { nodeType: 1, name: 'outer', querySelectorAll: () => [cell] });
  const chain = [
    fiber(0, { resourceKey: key, onClick: () => {} }), // depth 9
    fiber(0, { image: { source: { key, width: 300, height: 280 } } }), // depth 8
    fiber(0, { image: { source: { key } } }), // depth 7
    fiber(0, { imageSource: { source: { key } } }), // depth 6
    fiber(0, { imageSource: { source: { key } } }), // depth 5
    fiber(0, {}), // depth 4
    fiber(0, {}), // depth 3
    fiber(0, opts.depth2 || { imageSource: { source: { key, urls: opts.urls || [] } }, sizeOptions: opts.size }), // depth 2
    fiber(0, {}), // depth 1
  ];
  link(hostRoot, [item]);
  link(item, [outer]);
  let top = outer;
  chain.forEach((f) => { link(top, [f]); top = f; });
  link(top, [fiber(5, { className: 'base-image sticker-img-wrapper' }, cell)]); // depth 0
  return hostRoot;
}

test('native lookup recognizes the real Feishu imageSource / image.source / resourceKey shapes before the outer host', () => {
  const cell = cellDom('real');
  const root = realShapeTree(cell);
  const r = SHL.nativeStickerLookup(root, cell);
  assert.deepEqual([r.reason, r.depth, r.found.key], ['found', 2, REAL_KEY]);
  // 只读诊断模式（dataProp）下同样命中
  assert.equal(SHL.nativeStickerLookup(root, cell, { dataOnly: true }).reason, 'found');
  // 尺寸读不到时用 <img> natural 尺寸兜底；预览图优先用同对象 urls 中的 http(s)，否则用格子 DOM 预览
  const entry = SHL.nativeStickerFromTree(root, cell, 'blob:file:///dom', { domSize: { width: 160, height: 150 } });
  assert.deepEqual(entry, { kind: 'native', key: REAL_KEY, width: 160, height: 150, preview: 'blob:file:///dom' });
  const withUrls = realShapeTree(cell, { urls: ['lark://x', 'https://cdn.example.test/p.png'], size: { width: 200, height: 180 } });
  assert.deepEqual(SHL.nativeStickerFromTree(withUrls, cell, 'blob:file:///dom', { domSize: { width: 1, height: 1 } }),
    { kind: 'native', key: REAL_KEY, width: 200, height: 180, preview: 'https://cdn.example.test/p.png' });
  // 重发沿用 P0 载荷：缺尺寸按 240
  const bare = SHL.nativeStickerFromTree(root, cell, '');
  assert.deepEqual([bare.width, bare.height], [0, 0]);
  assert.deepEqual(SHL.buildNativeStickerPayload(bare), SHL.buildStickerPayload({ key: REAL_KEY, width: 240, height: 240 }));
  // depth 2 缺失时继续上溯到 image.source.key（depth 7 / 8）与 resourceKey（depth 9），均不越过外层宿主
  const deeper = realShapeTree(cell, { depth2: {} });
  deeper.child.child.child.child.child.child.child.memoizedProps = {}; // depth 5
  deeper.child.child.child.child.child.child.memoizedProps = {}; // depth 6
  const d = SHL.nativeStickerLookup(deeper, cell);
  assert.deepEqual([d.reason, d.depth, d.found.key, d.found.width], ['found', 7, REAL_KEY, 0]);
  const onlyResource = realShapeTree(cell, { depth2: {} });
  let n = onlyResource.child.child.child; // depth 9
  for (let i = 0; i < 8; i++) { n = n.child; n.memoizedProps = {}; }
  const rk = SHL.nativeStickerLookup(onlyResource, cell);
  assert.deepEqual([rk.reason, rk.depth, rk.found.key], ['found', 9, REAL_KEY]);
});

test('real-shape native lookup keeps the single-cell boundary', () => {
  const cell = cellDom('real');
  // depth 0..9 全部没有 key：在外层宿主 depth 10 停止，绝不读取 depth 11 的 originKey / thumbnailKey
  const none = realShapeTree(cell, { depth2: {} });
  let n = none.child.child; // outer host
  for (let i = 0; i < 9; i++) { n = n.child; n.memoizedProps = {}; }
  const r = SHL.nativeStickerLookup(none, cell);
  assert.deepEqual([r.reason, r.depth, r.found], ['outer_host', 10, null]);
  // 同一层 imageSource 与 resourceKey 指向不同 key：按优先级取 imageSource，不同 props 值之间的冲突才视为歧义
  const amb = realShapeTree(cell, { depth2: { imageSource: { source: { key: REAL_KEY } }, other: { resourceKey: 'img_v3_other' } } });
  assert.equal(SHL.nativeStickerLookup(amb, cell).reason, 'ambiguous');
  const same = realShapeTree(cell, { depth2: { imageSource: { source: { key: REAL_KEY } }, resourceKey: 'img_v3_other' } });
  assert.equal(SHL.nativeStickerLookup(same, cell).found.key, REAL_KEY);
  // 非法 key / 非字符串 key 不识别
  assert.equal(SHL.nativeStickerLookup(realShapeTree(cell, { depth2: { resourceKey: 'SMILE' } }), cell).depth, 5);
  const objKey = realShapeTree(cell, { depth2: { imageSource: { source: { key: { toString: () => REAL_KEY } } } } });
  assert.equal(SHL.nativeStickerLookup(objKey, cell, { dataOnly: true }).depth, 5);
  // getter 不执行
  let calls = 0;
  const trapProps = {};
  Object.defineProperty(trapProps, 'imageSource', { enumerable: true, get: () => { calls++; return { source: { key: REAL_KEY } }; } });
  const trap = realShapeTree(cell, { depth2: trapProps });
  assert.equal(SHL.nativeStickerLookup(trap, cell, { dataOnly: true }).depth, 5);
  // 尺寸字段是对象时不做隐式转换
  const sizeObj = { valueOf: () => { calls++; return 100; }, toString: () => { calls++; return '100'; } };
  const sized = realShapeTree(cell, { depth2: { imageSource: { source: { key: REAL_KEY, width: sizeObj, height: sizeObj } } } });
  assert.equal(SHL.nativeStickerLookup(sized, cell, { dataOnly: true }).found.width, 0);
  assert.equal(SHL.nativeStickerLookup(sized, cell).found.height, 0);
  assert.equal(calls, 0);
});

test('nativeCellOf resolves clicks on the cell or on the padding of a single-cell container only', () => {
  const wrapper = { nodeType: 1, closest: (sel) => (sel === '.sticker-img-wrapper' ? wrapper : null) };
  assert.equal(SHL.nativeCellOf({ closest: (sel) => (sel === '.sticker-img-wrapper' ? wrapper : null) }), wrapper);
  const item = (cells) => ({ querySelectorAll: (sel) => (sel === '.sticker-img-wrapper' ? cells : []) });
  const single = item([wrapper]);
  const pad = { closest: (sel) => (sel === '.customized-sticker-item' ? single : null) };
  assert.equal(SHL.nativeCellOf(pad), wrapper);
  const multi = item([wrapper, { nodeType: 1 }]);
  assert.equal(SHL.nativeCellOf({ closest: (sel) => (sel === '.customized-sticker-item' ? multi : null) }), null);
  assert.equal(SHL.nativeCellOf({ closest: () => null }), null);
  assert.equal(SHL.nativeCellOf(null), null);
  assert.equal(SHL.summarizeNativeClick({ matchedSelector: '.sticker-img-wrapper', stopReason: 'pending', foundKey: true }).stopReason, 'pending');
});

test('resolveNativeRecord only falls back to the pointerdown read when that cell was removed in the same press', () => {
  const NOW = 10000;
  const entryA = { kind: 'native', key: 'img_v3_native_a', width: 0, height: 0, preview: '' };
  const entryB = { kind: 'native', key: 'img_v3_native_b', width: 0, height: 0, preview: '' };
  const cellA = { isConnected: true };
  const pending = (cell, extra = {}) => ({ cell, entry: entryA, fp: 'fp1', time: NOW - 100,
    selector: '.sticker-img-wrapper', hasRoot: true, hasPath: true, ...extra });
  const click = (cell, reason, entry = null) => ({ match: { selector: '.sticker-img-wrapper' }, cell, entry, fp: 'fp1',
    lookup: { reason, hasRoot: true, hasPath: reason !== 'no_path' } });
  // click 自身找到：用 click 的结果
  let d = SHL.resolveNativeRecord(click(cellA, 'found', entryB), pending(cellA), NOW);
  assert.deepEqual([d.source, d.entry.key, d.summary.stopReason, d.summary.foundKey], ['click', 'img_v3_native_b', 'found', true]);
  // 同一节点仍在页面上、click 判为 ambiguous（节点被复用显示别的贴纸）：不写入，诊断保留 ambiguous
  d = SHL.resolveNativeRecord(click(cellA, 'ambiguous'), pending(cellA), NOW);
  assert.deepEqual([d.source, d.entry, d.summary.stopReason, d.summary.foundKey], ['none', null, 'ambiguous', false]);
  // 另一个仍在页面上的格子：不采用预读
  d = SHL.resolveNativeRecord(click({ isConnected: true }, 'outer_host'), pending({ isConnected: false }), NOW);
  assert.deepEqual([d.source, d.entry], ['none', null]);
  // 原格子已卸载、click 落在同一（已移除）格子：采用预读
  const gone = { isConnected: false };
  d = SHL.resolveNativeRecord(click(gone, 'no_path'), pending(gone), NOW);
  assert.deepEqual([d.source, d.entry.key, d.fp, d.summary.stopReason, d.summary.foundKey], ['pending', 'img_v3_native_a', 'fp1', 'pending', true]);
  // 原格子已卸载、click 落在非格子上（r 为空）：采用预读并同步更新诊断摘要
  d = SHL.resolveNativeRecord(null, pending(gone), NOW);
  assert.deepEqual([d.source, d.summary], ['pending', { matchedSelector: '.sticker-img-wrapper', hasRoot: true, hasPath: true, stopReason: 'pending', foundKey: true }]);
  // 非格子点击且没有可用预读：不更新诊断摘要
  assert.deepEqual(SHL.resolveNativeRecord(null, null, NOW), { entry: null, fp: '', source: 'none', summary: null });
  assert.equal(SHL.resolveNativeRecord(null, pending(cellA), NOW).source, 'none'); // 原格子仍在页面上
  // 超时或时间异常：不采用
  assert.equal(SHL.resolveNativeRecord(null, pending(gone, { time: NOW - SHL.NATIVE_PENDING_MS - 1 }), NOW).source, 'none');
  assert.equal(SHL.resolveNativeRecord(null, pending(gone, { time: NOW + 5 }), NOW).source, 'none');
  assert.equal(SHL.resolveNativeRecord(null, pending(gone, { entry: null }), NOW).source, 'none');
});

test('native pending read is consumed once by the real click handler', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const body = /function recordNativeSticker\(target, inPopup\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  const captures = [];
  const capture = (key, src) => captures.push([key, src]);
  const run0 = new Function('SHL', 'state', 'currentFp', 'recordRecent', 'lookupNativeSticker', 'captureNativeImage',
    'function recordNativeSticker(target, inPopup) {' + body + '\n}\nreturn recordNativeSticker;');
  const run = (a, b, c, d, e) => run0(a, b, c, d, e, capture);
  const entryA = { kind: 'native', key: 'img_v3_native_a', width: 0, height: 0, preview: '' };
  const gone = { isConnected: false };
  const state = { nativeClick: null, recentStore: null,
    nativePending: { cell: gone, entry: entryA, fp: 'fp1', time: Date.now(), selector: '.sticker-img-wrapper', hasRoot: true, hasPath: true,
      captureSrc: 'blob:file:///pressed' } };
  let saves = 0;
  const recorded = [];
  const recordOp = (op) => { saves++; recorded.push(op); };
  const record = run(SHL, state, () => 'fp1', recordOp, () => null);
  record({}, true);
  assert.equal(saves, 1);
  assert.deepEqual(recorded.map((op) => [op.op, SHL.recentEntryId(op.entry)]), [['use', 'native:img_v3_native_a']]);
  assert.equal(state.nativeClick.stopReason, 'pending');
  assert.equal(state.nativePending, null);
  // 采用预读时用按下时记下的格子图片地址缓存原图
  assert.deepEqual(captures, [['img_v3_native_a', 'blob:file:///pressed']]);
  record({}, true); // 再次点击：预读已消费，不再写入，诊断保持上一次
  assert.equal(saves, 1);
  assert.equal(state.nativeClick.stopReason, 'pending');
  // 同一已连接节点被复用、click 判为 ambiguous：不写入
  const live = { isConnected: true };
  state.nativePending = { cell: live, entry: entryA, fp: 'fp1', time: Date.now(), selector: '.sticker-img-wrapper' };
  const record2 = run(SHL, state, () => 'fp1', recordOp,
    () => ({ match: { selector: '.sticker-img-wrapper' }, cell: live, entry: null, fp: 'fp1', lookup: { reason: 'ambiguous', hasRoot: true, hasPath: true } }));
  record2({}, true);
  assert.equal(saves, 1);
  assert.deepEqual([state.nativeClick.stopReason, state.nativeClick.foundKey], ['ambiguous', false]);
  assert.equal(state.nativePending, null);
});

const THUMB = 'data:image/webp;base64,UklGRhYAAABXRUJQVlA4IAoAAAAwAQCdASoBAAEAAA==';

test('native recent keeps a small self-contained thumbnail so the preview survives restarts', () => {
  assert.equal(SHL.safeThumb(THUMB), THUMB);
  assert.equal(SHL.safeThumb('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(SHL.safeThumb('data:image/svg+xml;base64,AAAA'), ''); // 不保存 svg 等可含脚本的格式
  assert.equal(SHL.safeThumb('data:text/html;base64,AAAA'), '');
  assert.equal(SHL.safeThumb('data:image/png,<svg>'), '');
  assert.equal(SHL.safeThumb('data:image/png;base64,' + 'A'.repeat(20000)), ''); // 超出长度上限
  // 记录与读取都保留缩略图，且优先于 props 中的地址和 DOM 上会随会话失效的 blob:
  const cell = cellDom('real');
  const root = realShapeTree(cell, { urls: ['https://cdn.example.test/p.png'] });
  const entry = SHL.nativeStickerFromTree(root, cell, 'blob:file:///dom', { thumbnail: THUMB });
  assert.equal(entry.preview, THUMB);
  assert.equal(SHL.nativeStickerFromTree(root, cell, 'blob:file:///dom', { thumbnail: 'data:text/html;base64,AA' }).preview,
    'https://cdn.example.test/p.png');
  assert.equal(SHL.nativeStickerFromTree(realShapeTree(cell), cell, 'blob:file:///dom', { thumbnail: '' }).preview, 'blob:file:///dom');
  assert.equal(SHL.nativeRecent({ key: REAL_KEY, preview: THUMB }).preview, THUMB);
  assert.equal(SHL.nativeRecent({ key: REAL_KEY, preview: 'data:image/gif;base64,AAAA' }).preview, '');
  // 新记录覆盖同 key 的旧记录（旧的 blob: 预览被刷新）
  let store = SHL.recordRecentOp(SHL.migrateRecentStore(null), { op: 'use', entry: { kind: 'native', key: REAL_KEY, width: 0, height: 0, preview: 'blob:file:///old' } }, RFP, 1000);
  store = SHL.recordRecentOp(store, { op: 'use', entry }, RFP, 2000);
  assert.deepEqual(SHL.recentView(store, RFP).map((e) => e.preview), [THUMB]);
});

test('nativeThumbnail scales the loaded cell image down and rejects tainted or unloaded images', () => {
  const calls = [];
  const makeDoc = (result) => ({
    createElement: (tag) => {
      assert.equal(tag, 'canvas');
      const c = { width: 0, height: 0 };
      c.getContext = () => ({ drawImage: (img, x, y, w, h) => calls.push([w, h, c.width, c.height]) });
      c.toDataURL = (type) => { calls.push(type); if (result instanceof Error) throw result; return result; };
      return c;
    },
  });
  const img = { complete: true, naturalWidth: 240, naturalHeight: 180 };
  assert.equal(SHL.nativeThumbnail(img, makeDoc(THUMB)), THUMB);
  assert.deepEqual(calls, [[128, 96, 128, 96], 'image/webp']); // 2x 像素密度：长边 128
  // 编码结果超出上限时依次降质量 / 尺寸，长边不低于 104
  calls.length = 0;
  let n = 0;
  const shrinkDoc = {
    createElement: () => {
      const c = { width: 0, height: 0 };
      c.getContext = () => ({ drawImage: () => calls.push([c.width, c.height]) });
      c.toDataURL = (type, q) => { calls.push(q); n++; return n < 4 ? 'data:image/webp;base64,' + 'A'.repeat(20000) : THUMB; };
      return c;
    },
  };
  assert.equal(SHL.nativeThumbnail(img, shrinkDoc), THUMB);
  assert.deepEqual(calls, [[128, 96], 0.92, [128, 96], 0.8, [116, 87], 0.75, [104, 78], 0.7]);
  assert.ok(SHL.NATIVE_THUMB_STEPS.every(([side]) => side >= 104));
  n = -100;
  assert.equal(SHL.nativeThumbnail(img, shrinkDoc), ''); // 全部超限时不保存
  calls.length = 0;
  calls.length = 0;
  assert.equal(SHL.nativeThumbnail({ complete: true, naturalWidth: 30, naturalHeight: 20 }, makeDoc(THUMB)), THUMB);
  assert.deepEqual(calls[0], [30, 20, 30, 20]); // 小图不放大
  // 跨域被污染（toDataURL 抛 SecurityError）、未加载完、尺寸为 0、编码结果不合规：都返回空串
  assert.equal(SHL.nativeThumbnail(img, makeDoc(new Error('SecurityError'))), '');
  assert.equal(SHL.nativeThumbnail({ complete: false, naturalWidth: 10, naturalHeight: 10 }, makeDoc(THUMB)), '');
  assert.equal(SHL.nativeThumbnail({ complete: true, naturalWidth: 0, naturalHeight: 0 }, makeDoc(THUMB)), '');
  assert.equal(SHL.nativeThumbnail(img, makeDoc('data:,')), '');
  assert.equal(SHL.nativeThumbnail(img, { createElement: () => ({ getContext: () => null }) }), '');
  assert.equal(SHL.nativeThumbnail(null, makeDoc(THUMB)), '');
});

test('dataUrlToBlob decodes only validated thumbnails', () => {
  const blob = SHL.dataUrlToBlob('data:image/png;base64,AAEC', (b) => Buffer.from(b, 'base64').toString('latin1'), Blob);
  assert.equal(blob.type, 'image/png');
  assert.equal(blob.size, 3);
  assert.equal(SHL.dataUrlToBlob('data:text/html;base64,AAEC', atob, Blob), null);
  assert.equal(SHL.dataUrlToBlob('data:image/png;base64,AAEC', () => { throw new Error('bad'); }, Blob), null);
  assert.equal(SHL.dataUrlToBlob('data:image/png;base64,AAEC', null, Blob), null);
});

test('native capture stores a thumbnail, caches the original and renders through the shared image source', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const lookup = /function lookupNativeSticker\(target, inPopup\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(lookup.includes('thumbnail: image ? SHL.nativeThumbnail(image, doc)'));
  assert.ok(lookup.includes('SHL.nativeCaptureSrc(image.currentSrc || image.src, harvest.schemes)'));
  const record = /function recordNativeSticker\(target, inPopup\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(record.includes('captureNativeImage(entry.key,'));
  // 原图缓存：经登记器请求、只收合规图片、写入后淘汰旧条目，全程不上传
  const cap = /function captureNativeImage\(key, src\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(cap.includes('fx.fetch(src)') && cap.includes('SHL.acceptNativeImage(blob)') && cap.includes('SHL.nativeImageEvictions('));
  assert.ok(cap.includes('fx.hold(nativeImageTx(') && cap.includes('fx.isDisposed()'));
  assert.ok(!cap.includes('recordRecent') && !cap.includes('preview'));
  const dbOpen = /function nativeImageDb\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(dbOpen.includes('fx.onDispose(') && dbOpen.includes('db.close()'));
  // 渲染：最近使用走共用的 nativeStickerImg；原图缓存优先，其次原图地址与兜底缩略图，全部失败换占位
  assert.ok(js.includes('nativeStickerImg(SHL.nativeImageInput(e.item), {'));
  const show = /function nativeStickerImg\(sticker, meta\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(show.includes('SHL.nativeImageSources(sticker)') && show.includes('nativeImageUrl(src.key)'));
  assert.ok(show.includes('SHL.nativeSourceChain(src)') && show.includes('nativePlaceholder') && show.includes('nativeImageBroken('));
  // 借用已渲染原生格子的地址（harvest）：失败时只撤掉借用，不删原图缓存
  assert.ok(show.includes('harvest.srcByKey[src.key]') && show.includes('view.useLive'));
  const thumb = /function thumbSrc\(src\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(thumb.includes('SHL.safeThumb(src)') && thumb.includes('createObjectURL') && thumb.includes('revokeObjectURL'));
  assert.ok(js.includes('nativeImagePool.close();')); // 卸载时回收原图 blob: 地址，之后不再生成
});

test('nativeImageSources is shared by recent entries and native panel sticker data, never using small images', () => {
  // 最近使用的原生记录：key + 兜底缩略图
  assert.deepEqual(SHL.nativeImageSources({ kind: 'native', key: REAL_KEY, preview: THUMB }),
    { key: REAL_KEY, urls: [], thumb: THUMB });
  assert.deepEqual(SHL.nativeImageSources({ kind: 'native', key: REAL_KEY, preview: 'data:text/html;base64,AA' }).thumb, '');
  // 原生面板数据（如 customizedStickers 条目）：原图地址来自 origin 等，不用 thumbnail 与 smallUrl
  const fav = {
    smallUrl: 'https://cdn.example.test/small.png',
    image: {
      key: REAL_KEY,
      origin: { key: REAL_KEY, urls: ['lark://x', 'https://cdn.example.test/origin.gif'] },
      thumbnail: { urls: ['https://cdn.example.test/thumb.png'] },
    },
  };
  assert.deepEqual(SHL.nativeImageSources(fav), { key: REAL_KEY, urls: ['https://cdn.example.test/origin.gif'], thumb: '' });
  assert.deepEqual(SHL.nativeImageSources({ imageSource: { source: { key: REAL_KEY } }, smallUrl: 'https://cdn.example.test/s.png' }),
    { key: REAL_KEY, urls: [], thumb: '' });
  assert.equal(SHL.nativeImageSources({ smallUrl: 'https://cdn.example.test/s.png' }), null);
  assert.equal(SHL.nativeImageSources(null), null);
  assert.equal(SHL.nativeImageSources({ kind: 'native', key: '' }), null);
});

test('native original cache accepts bounded image blobs and evicts the oldest entries', () => {
  assert.ok(SHL.acceptNativeImage({ type: 'image/gif', size: 1000 }));
  assert.ok(SHL.acceptNativeImage({ type: 'image/webp', size: SHL.NATIVE_IMAGE_MAX }));
  assert.ok(!SHL.acceptNativeImage({ type: 'image/gif', size: SHL.NATIVE_IMAGE_MAX + 1 }));
  assert.ok(!SHL.acceptNativeImage({ type: 'image/svg+xml', size: 10 }));
  assert.ok(!SHL.acceptNativeImage({ type: 'text/html', size: 10 }));
  assert.ok(!SHL.acceptNativeImage({ type: 'image/png', size: 0 }));
  assert.ok(!SHL.acceptNativeImage(null));
  const recs = [{ key: 'a', at: 1 }, { key: 'b', at: 3 }, { key: 'c', at: 2 }, { key: 'd', at: 4 }, { bad: true }];
  assert.deepEqual(SHL.nativeImageEvictions(recs, 2).sort(), ['a', 'c']);
  assert.deepEqual(SHL.nativeImageEvictions(recs, 10), []);
  assert.deepEqual(SHL.nativeImageEvictions(null, 1), []);
  assert.equal(SHL.nativeCaptureSrc(' blob:file:///x '), 'blob:file:///x');
  assert.equal(SHL.nativeCaptureSrc('https://cdn.example.test/a.gif'), 'https://cdn.example.test/a.gif');
  assert.equal(SHL.nativeCaptureSrc('data:image/png;base64,AA'), '');
  assert.equal(SHL.nativeCaptureSrc('javascript:alert(1)'), '');
});

test('nativeSourceChain keeps the fallback when a cached original fails to decode', () => {
  const chain = SHL.nativeSourceChain({ key: REAL_KEY, urls: ['https://cdn.example.test/o.gif'], thumb: THUMB });
  assert.deepEqual(chain.current(), { kind: 'list', url: 'https://cdn.example.test/o.gif' });
  assert.deepEqual(chain.useCache('blob:file:///orig'), { kind: 'cache', url: 'blob:file:///orig' });
  // 缓存解码失败：恢复到被覆盖的原图地址，而不是跳过它
  assert.deepEqual(chain.fail(), { kind: 'list', url: 'https://cdn.example.test/o.gif' });
  assert.deepEqual(chain.fail(), { kind: 'list', url: THUMB });
  assert.deepEqual(chain.fail(), { kind: 'none', url: '' });
  assert.deepEqual(chain.fail(), { kind: 'none', url: '' });
  // 只有缩略图：冷启动先显示缩略图，缓存命中后解码失败，回到缩略图
  const only = SHL.nativeSourceChain({ key: REAL_KEY, urls: [], thumb: THUMB });
  assert.deepEqual(only.current(), { kind: 'list', url: THUMB });
  only.useCache('blob:file:///orig');
  assert.deepEqual(only.fail(), { kind: 'list', url: THUMB });
  // 没有任何非缓存来源：缓存失败后显示占位
  const none = SHL.nativeSourceChain({ key: REAL_KEY, urls: [], thumb: '' });
  assert.equal(none.current().kind, 'none');
  assert.equal(none.useCache('blob:file:///orig').kind, 'cache');
  assert.equal(none.fail().kind, 'none');
  assert.equal(none.useCache('').kind, 'none');
});

test('createUrlPool bounds live blob URLs, revokes evicted ones and stops after close', () => {
  const created = [];
  const revoked = [];
  const U = { createObjectURL: () => { const u = 'blob:file:///' + created.length; created.push(u); return u; },
    revokeObjectURL: (u) => revoked.push(u) };
  const pool = SHL.createUrlPool(U, 3);
  ['a', 'b', 'c'].forEach((k) => pool.put(k, {}));
  assert.equal(pool.get('a'), 'blob:file:///0'); // get 刷新最近使用
  pool.put('d', {});
  assert.deepEqual(revoked, ['blob:file:///1']); // 淘汰最久未用的 b
  assert.equal(pool.get('b'), '');
  assert.equal(pool.size(), 3);
  pool.put('a', {}); // 同 key 重新生成：撤销旧地址
  assert.deepEqual(revoked.slice(-1), ['blob:file:///0']);
  pool.drop('c');
  assert.equal(pool.size(), 2);
  pool.close();
  assert.equal(pool.size(), 0);
  assert.equal(pool.put('e', {}), ''); // 关闭后不再生成
  assert.equal(created.length, 5);
  assert.equal(new Set(revoked).size, revoked.length);
  assert.equal(revoked.length, created.length); // 生成的地址全部撤销
});

// 用真实的 captureNativeImage 函数体，配合模拟的登记器、事务与地址池
function loadCapture(js) {
  const body = /function captureNativeImage\(key, src\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  const fn = new Function('SHL', 'fx', 'nativeImageTx', 'nativeImagePool', 'nativeImageMiss', 'nativeViewsFor',
    'nativeImageAnim', 'nativeCapturing', 'harvest',
    'return function captureNativeImage(key, src) {' + body + '\n};');
  return (S, fx, tx, pool, miss, views, extra = {}) => fn(S, fx, tx, pool, miss, views,
    extra.anim || {}, extra.capturing || {}, extra.harvest || { srcByKey: {}, fetchOk: 0, fetchFail: 0, animBytes: 0 });
}

function fakeCaptureEnv(opts = {}) {
  const db = new Map();
  let disposed = false;
  let t = 0;
  const waiters = [];
  const fx = {
    isDisposed: () => disposed,
    fetch: opts.fetch || (() => Promise.resolve({ ok: true, blob: () => Promise.resolve({ type: 'image/gif', size: 100 }) })),
    hold: (p) => p,
  };
  const nativeImageTx = (mode, fn) => {
    const box = { result: null };
    const store = {
      put: (r) => db.set(r.key, { ...r, at: ++t }),
      get: (k) => { const req = {}; Promise.resolve().then(() => { req.result = db.get(k); if (req.onsuccess) req.onsuccess(); }); return req; },
      delete: (k) => db.delete(k),
      getAll: () => { const req = {}; Promise.resolve().then(() => { req.result = [...db.values()]; req.onsuccess(); }); return req; },
    };
    fn(store, box);
    const done = new Promise((r) => setTimeout(() => r(box.result), 0));
    if (opts.gate) return new Promise((r) => waiters.push(() => done.then(r)));
    return done;
  };
  const created = [];
  const revoked = [];
  const U = { createObjectURL: () => { const u = 'blob:file:///' + created.length; created.push(u); return u; },
    revokeObjectURL: (u) => revoked.push(u) };
  const pool = SHL.createUrlPool(U, SHL.NATIVE_IMAGE_CACHE_MAX);
  return { db, fx, nativeImageTx, pool, created, revoked, waiters, dispose: () => { disposed = true; pool.close(); } };
}

const flush = () => new Promise((r) => setTimeout(r, 5));

test('captureNativeImage keeps at most 80 object URLs across a long session and only builds URLs for shown cells', async () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const env = fakeCaptureEnv();
  const used = [];
  const views = () => [{ useCache: (u) => used.push(u) }];
  const capture = loadCapture(js)(SHL, env.fx, env.nativeImageTx, env.pool, {}, views);
  for (let i = 0; i < 90; i++) { capture('img_v3_k' + i, 'blob:file:///cell' + i); await flush(); }
  assert.equal(env.db.size, 80);
  assert.equal(env.pool.size(), 80);
  assert.equal(env.created.length - env.revoked.length, 80); // 淘汰的地址已撤销
  assert.equal(used.length, 90); // 每次都通过切换控制换成原图，不直接改 src
  // 面板没有显示这个 key：只写库，不生成地址
  const quiet = fakeCaptureEnv();
  const capture2 = loadCapture(js)(SHL, quiet.fx, quiet.nativeImageTx, quiet.pool, {}, () => []);
  for (let i = 0; i < 5; i++) { capture2('img_v3_q' + i, 'blob:file:///c' + i); await flush(); }
  assert.equal(quiet.db.size, 5);
  assert.equal(quiet.created.length, 0);
});

test('captureNativeImage does not create URLs when the write completes after dispose', async () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const env = fakeCaptureEnv({ gate: true });
  const used = [];
  const capture = loadCapture(js)(SHL, env.fx, env.nativeImageTx, env.pool, {}, () => [{ useCache: (u) => used.push(u) }]);
  capture('img_v3_late', 'blob:file:///cell');
  await flush();
  assert.equal(env.waiters.length, 1); // 写事务已开始、尚未完成
  env.dispose();
  env.waiters[0]();
  await flush();
  assert.equal(env.created.length, 0);
  assert.equal(used.length, 0);
});

test('captureNativeImage records whether the bytes are animated and never replaces an animated cache with a still image', async () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const gce = [0x21, 0xF9, 0x04, 0, 0, 0, 0, 0];
  const gif = (frames) => Uint8Array.from([...'GIF89a'].map((c) => c.charCodeAt(0)).concat(Array(7).fill(0),
    ...Array.from({ length: frames }, () => gce.concat([0x2C, 0, 0]))));
  let next = gif(2);
  const env = fakeCaptureEnv({
    fetch: () => {
      const body = next;
      return Promise.resolve({ ok: true, blob: () => Promise.resolve({ type: 'image/gif', size: body.length, arrayBuffer: () => Promise.resolve(body.buffer) }) });
    },
  });
  const anim = {};
  const harvest = { srcByKey: { img_v3_k: { url: 'lark-fictional://a', anim: false } }, fetchOk: 0, fetchFail: 0, animBytes: 0 };
  const used = [];
  const live = [];
  const views = () => [{ useCache: (u, a) => used.push([u, a]), useLive: (u, a) => live.push([u, a]) }];
  const capture = loadCapture(js)(SHL, env.fx, env.nativeImageTx, env.pool, {}, views, { anim, harvest });
  capture('img_v3_k', 'lark-fictional://a');
  await flush();
  assert.equal(env.db.get('img_v3_k').anim, true);
  assert.equal(anim.img_v3_k, true);
  assert.equal(harvest.srcByKey.img_v3_k.anim, true); // 按字节校正借用记录
  assert.deepEqual(live, [['lark-fictional://a', true]]);
  assert.equal(used[0][1], true);
  assert.equal(harvest.animBytes, 1);
  // 已缓存动图：同一会话不再请求；新会话里静态图也不覆盖库里的动图
  capture('img_v3_k', 'lark-fictional://still');
  await flush();
  assert.equal(harvest.fetchOk, 1);
  next = gif(1);
  const capture2 = loadCapture(js)(SHL, env.fx, env.nativeImageTx, env.pool, {}, views, { harvest });
  capture2('img_v3_k', 'lark-fictional://still');
  await flush();
  assert.equal(env.db.get('img_v3_k').anim, true);
  // 自定义协议读不出来：只记失败，不写库
  const failing = fakeCaptureEnv({ fetch: () => Promise.reject(new Error('unsupported scheme')) });
  const h2 = { srcByKey: {}, fetchOk: 0, fetchFail: 0, animBytes: 0 };
  loadCapture(js)(SHL, failing.fx, failing.nativeImageTx, failing.pool, {}, views, { harvest: h2 })('img_v3_z', 'lark-fictional://z');
  await flush();
  assert.equal(h2.fetchFail, 1);
  assert.equal(failing.db.size, 0);
});

test('nativeStickerImg falls back to the thumbnail when the cached original fails to decode on a cold start', async () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const body = /function nativeStickerImg\(sticker, meta\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  const mk = (tag, attrs = {}) => {
    const n = { tag, attrs: { ...attrs }, parentNode: null, src: '' };
    n.setAttribute = (k, v) => { n.attrs[k] = v; };
    return n;
  };
  const cell = { children: [], replaceChild(next, old) { this.children[this.children.indexOf(old)] = next; next.parentNode = this; old.parentNode = null; } };
  const broken = [];
  let resolveCache;
  const fn = new Function('SHL', 'el', 'nativePlaceholder', 'thumbSrc', 'nativeImagePool', 'nativeImageUrl', 'nativeImageBroken',
    'harvest', 'cellLog', 'toIntUi', 'nativeImageAnim', 'return function nativeStickerImg(sticker, meta) {' + body + '\n};')(
    SHL, mk, () => mk('span', { class: 'shl-ph' }), (u) => (u.startsWith('data:') ? 'blob:file:///thumb' : u),
    { get: () => '' }, () => new Promise((r) => { resolveCache = r; }), (k) => broken.push(k),
    { srcByKey: {} }, {}, (v) => Number(v) || 0, {});
  const out = fn({ kind: 'native', key: REAL_KEY, preview: THUMB });
  cell.children.push(out); out.parentNode = cell;
  assert.equal(out.tag, 'img');
  assert.equal(out.src, 'blob:file:///thumb'); // 冷启动先显示兜底缩略图
  resolveCache('blob:file:///orig');
  await flush();
  assert.equal(cell.children[0].src, 'blob:file:///orig'); // 缓存命中换成原图
  cell.children[0].attrs.onerror(); // 原图解码失败
  assert.deepEqual(broken, [REAL_KEY]);
  assert.equal(cell.children[0].tag, 'img');
  assert.equal(cell.children[0].src, 'blob:file:///thumb'); // 回到缩略图，而不是占位
  cell.children[0].attrs.onerror(); // 缩略图也失败：占位
  assert.equal(cell.children[0].tag, 'span');
  assert.equal(cell.children[0].attrs['data-shl-native-key'], REAL_KEY);
  // 占位状态下记录后缓存到达：经同一切换控制换回图片
  cell.children[0].shlNativeView.useCache('blob:file:///new');
  assert.equal(cell.children[0].tag, 'img');
  assert.equal(cell.children[0].src, 'blob:file:///new');
  // 已有原图缓存时不再借用原生格子的地址
  cell.children[0].shlNativeView.useLive('blob:file:///native-cell');
  assert.equal(cell.children[0].src, 'blob:file:///new');
});

test('nativeStickerImg borrows the address of a rendered native cell and drops only the borrow when it fails', async () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const body = /function nativeStickerImg\(sticker, meta\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  const mk = (tag, attrs = {}) => {
    const n = { tag, attrs: { ...attrs }, parentNode: null, src: '' };
    n.setAttribute = (k, v) => { n.attrs[k] = v; };
    return n;
  };
  const cell = { children: [], replaceChild(next, old) { this.children[this.children.indexOf(old)] = next; next.parentNode = this; old.parentNode = null; } };
  const broken = [];
  const harvest = { srcByKey: {} };
  const log = {};
  const fn = new Function('SHL', 'el', 'nativePlaceholder', 'thumbSrc', 'nativeImagePool', 'nativeImageUrl', 'nativeImageBroken',
    'harvest', 'cellLog', 'toIntUi', 'nativeImageAnim', 'return function nativeStickerImg(sticker, meta) {' + body + '\n};')(
    SHL, mk, () => mk('span', { class: 'shl-ph' }), (u) => u, { get: () => '' }, () => Promise.resolve(''), (k) => broken.push(k),
    harvest, log, (v) => Number(v) || 0, {});
  // 实机形态：只有 smallUrl（在我们的节点里加载不了）
  const [fav] = SHL.favoriteEntries([fakeNativeSticker('img_v3_fav_a', { origin: [], thumb: [] })]);
  const out = fn(SHL.nativeImageInput(fav.item), { section: 'favorites', index: 0 });
  cell.children.push(out); out.parentNode = cell;
  assert.equal(out.src, 'https://cdn.example.test/small/img_v3_fav_a.png');
  assert.deepEqual(log['favorites:-1:0'], { section: 'favorites', index: 0, source: 'small', result: 'pending' });
  out.attrs.onerror(); // smallUrl 加载失败 → 占位，诊断保留最后失败的来源（不是「从未有图」）
  assert.equal(cell.children[0].tag, 'span');
  assert.deepEqual(log['favorites:-1:0'], { section: 'favorites', index: 0, source: 'small', result: 'error' });
  // 原生格子渲染出来后借用它的地址
  harvest.srcByKey['img_v3_fav_a'] = { url: 'blob:file:///native-cell', anim: false };
  cell.children[0].shlNativeView.useLive('blob:file:///native-cell');
  assert.equal(cell.children[0].tag, 'img');
  assert.equal(cell.children[0].src, 'blob:file:///native-cell');
  cell.children[0].attrs.onload();
  assert.deepEqual(log['favorites:-1:0'], { section: 'favorites', index: 0, source: 'live', result: 'ok' });
  // 借来的地址失效：撤掉借用，不当作原图缓存损坏
  cell.children[0].attrs.onerror();
  assert.deepEqual(broken, []);
  assert.equal(harvest.srcByKey['img_v3_fav_a'], undefined);
  // 新渲染的格子直接用已借到的地址
  harvest.srcByKey['img_v3_fav_a'] = { url: 'blob:file:///native-cell-2', anim: false };
  assert.equal(fn(SHL.nativeImageInput(fav.item), { section: 'favorites', index: 1 }).src, 'blob:file:///native-cell-2');
  assert.equal(log['favorites:-1:1'].source, 'live');
  // 不同原生包的同序号格子分开记录（包序号，不含包标识）；从未有来源记为 none / no_source
  fn({ kind: 'native', key: 'img_v3_s0' }, { section: 'lark', index: 0, set: 0 });
  fn({ kind: 'native', key: 'img_v3_s1' }, { section: 'lark', index: 0, set: 1 });
  assert.deepEqual(log['lark:0:0'], { section: 'lark', index: 0, source: 'none', result: 'no_source', set: 0 });
  assert.deepEqual(log['lark:1:0'], { section: 'lark', index: 0, source: 'none', result: 'no_source', set: 1 });
  assert.ok(!JSON.stringify(log).includes('img_v3'));
  // 没有任何来源：自定义占位
  const text = mk('span', { class: 'text' });
  assert.equal(fn({ kind: 'native', key: '' }, { section: 'nav', index: 0, placeholder: () => text }), text);
});

test('buildNativeStickerPayload reuses the verified P0 shape and rejects incomplete records', () => {
  const payload = SHL.buildNativeStickerPayload(NATIVE_A);
  assert.deepEqual(payload, SHL.buildStickerPayload({ key: 'img_v3_native_a', width: 300, height: 280 }));
  assert.throws(() => SHL.buildNativeStickerPayload({ kind: 'native', key: '' }), /原生面板重新发送/);
  assert.throws(() => SHL.buildNativeStickerPayload(null), /原生面板重新发送/);
});

test('re-sending a native recent entry never uploads, retries or copies', async () => {
  const h = flowHarness();
  const [entry] = SHL.resolveRecent([NATIVE_A], []);
  assert.equal(await h.flow.sendNative(h.fn, entry.pack, entry.item), 'sent');
  assert.deepEqual(h.sent, ['img_v3_native_a']);
  assert.deepEqual(h.recent, [['fpA', 'native:img_v3_native_a']]);
  // 发送被拒：只提示，不重传、不复制、不记最近
  const h2 = flowHarness();
  const res = await h2.flow.sendNative(() => Promise.reject(new Error('kite fail')), entry.pack, entry.item);
  assert.equal(res, 'failed');
  assert.deepEqual([h2.uploads, h2.keys, h2.copies, h2.recent, h2.reports], [[], [], [], [], []]);
  assert.match(h2.toasts.at(-1), /飞书原生贴纸发送失败.*移除/);
  // 记录缺 key：友好提示，不崩溃
  const h3 = flowHarness();
  assert.equal(await h3.flow.sendNative(h3.fn, entry.pack, { id: 'native:x', key: '' }), 'error');
  assert.deepEqual(h3.sent, []);
  assert.match(h3.toasts.at(-1), /原生面板重新发送/);
  // 配置已切换：丢弃
  const h4 = flowHarness();
  const pending = deferred();
  const done = h4.flow.sendNative(() => pending.promise, entry.pack, entry.item);
  h4.switchTo('fpB');
  pending.resolve();
  assert.equal(await done, 'stale');
  assert.deepEqual(h4.recent, []);
});

test('recent UI wires native capture, right-click removal and native resend', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  // 删除操作统一走右键：「从最近使用移除」只删这条最近记录，不发送；悬停 × 已去掉
  const menu = /function runMenu\(id, section, e\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(menu.includes("recordRecent({ op: 'remove', id: e.id })"));
  const open = /function openMenu\(ev, section, e\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(open.includes('ev.preventDefault()') && open.includes('ev.stopPropagation()'));
  assert.ok(open.includes('SHL.contextMenuItems(section.kind, e)'));
  assert.ok(!js.includes('removeButton') && !js.includes('shl-remove'));
  const record = /function recordRecent\(op\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(record.includes('SHL.recordRecentOp(') && record.includes('save(LS_RECENT'));
  const capture = /function recordNativeSticker\(target, inPopup\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  const lookup = /function lookupNativeSticker\(target, inPopup\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(lookup.includes('SHL.nativeCellOf(target)') && capture.includes("recordRecent({ op: 'use', entry: entry })"));
  assert.ok(lookup.includes('SHL.nativeStickerFromTree(') && lookup.includes('SHL.currentRootOf('));
  assert.ok(lookup.includes('domSize:') && lookup.includes('naturalWidth'));
  assert.ok(!lookup.includes('preventDefault') && !lookup.includes('stopPropagation'));
  // 按下时（捕获阶段）先读并暂存，click 时只在同一格子或格子已卸载时使用一次
  assert.ok(js.includes("fx.listen(doc, 'pointerdown', onDocPointerDown, true);"));
  const down = /function onDocPointerDown\(e\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(down.includes('lookupNativeSticker(t, true)') && down.includes('root.att.popup'));
  assert.ok(!down.includes('preventDefault') && !down.includes('stopPropagation') && !down.includes('save('));
  assert.ok(capture.includes('SHL.resolveNativeRecord(r, pending, Date.now())') && capture.includes('var pending = state.nativePending'));
  assert.ok(capture.includes('state.nativePending = null'));
  assert.ok(capture.includes('fp !== currentFp()'));
  const placeholder = /function nativePlaceholder\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(placeholder.includes('NATIVE_PREVIEW_HINT') && placeholder.includes('预览失效'));
  assert.match(/var NATIVE_PREVIEW_HINT = ([\s\S]*?);\n/.exec(js)[1], /没有可用的预览图[\s\S]*仍会发送[\s\S]*再发送一次[\s\S]*右键/);
  assert.ok(!capture.includes('preventDefault') && !capture.includes('stopPropagation')); // 不拦截原生点击
  assert.equal(SHL.NATIVE_STICKER_SEL, '.sticker-img-wrapper');
  const css = SHL.panelCss();
  assert.ok(css.includes('.shl-menu{'));
});

// ---- 设置页诊断扩展：原生贴纸 Fiber 结构与渲染层能力探测（AKKIA-792） ----

const PROBE_SECRET_KEY = 'img_v3_0abcSECRETkey_9z';
const PROBE_SECRET_URL = 'https://cdn.example.test/secret-path/o.png?token=t0ps3cret';

function secretSticker() {
  return { image: { origin: { key: PROBE_SECRET_KEY, urls: [PROBE_SECRET_URL], width: 120, height: 120 }, thumbnail: { urls: [PROBE_SECRET_URL] } } };
}

function visibleCell(cls, fiberNode) {
  const node = {
    nodeType: 1, tagName: 'DIV', className: cls, textContent: '私密聊天内容',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 60, height: 60 }),
    querySelectorAll: () => [], parentNode: null,
  };
  if (fiberNode) node['__reactFiber$probe'] = fiberNode;
  return node;
}

// 复现疑似根因：贴纸数据在外层宿主节点之上的组件里（当前实现在第一个外层宿主处停止）
function outerDataTree(cell) {
  const hostRoot = fiber(3);
  hostRoot.stateNode = { current: hostRoot };
  function StickerItem() {}
  const item = fiber(0, { data: secretSticker(), index: 3, onClick: () => {} });
  item.type = StickerItem;
  const wrap = fiber(5, { className: 'sticker-wrap' }, { nodeType: 1, tagName: 'DIV', className: 'sticker-wrap' });
  wrap.type = 'div';
  const host = fiber(5, { className: 'sticker-img-wrapper', children: [{ $$typeof: 1, props: { src: PROBE_SECRET_URL } }] }, cell);
  host.type = 'div';
  link(hostRoot, [item]);
  link(item, [wrap]);
  link(wrap, [host]);
  return { hostRoot, host };
}

function probeDoc(cells) {
  return { querySelectorAll: (sel) => (sel === '.sticker-img-wrapper' ? cells : []) };
}

test('native lookup reports why a click was not recorded with the same verdict as nativeStickerFromTree', () => {
  const cell = cellDom('c');
  const { hostRoot } = outerDataTree(cell);
  const r = SHL.nativeStickerLookup(hostRoot, cell);
  assert.deepEqual([r.reason, r.hasRoot, r.hasPath, r.depth, r.found], ['outer_host', true, true, 1, null]);
  const trace = {};
  assert.equal(SHL.nativeStickerFromTree(hostRoot, cell, '', { trace }), null);
  assert.deepEqual(trace, { reason: 'outer_host', hasRoot: true, hasPath: true });
  assert.equal(SHL.nativeStickerLookup(null, cell).reason, 'no_root');
  assert.equal(SHL.nativeStickerLookup(hostRoot, cellDom('gone')).reason, 'no_path');
  const okTrace = {};
  const ok = nativeTree([cell], [nativeSticker('img_v3_ok', '')]);
  assert.equal(SHL.nativeStickerFromTree(ok, cell, '', { trace: okTrace }).key, 'img_v3_ok');
  assert.equal(okTrace.reason, 'found');
  const emoji = nativeTree([cell], [{ key: 'SMILE' }]);
  assert.equal(SHL.nativeStickerLookup(emoji, cell).reason, 'outer_host');
  const bareRoot = fiber(3);
  const comp = fiber(0, {});
  link(bareRoot, [comp]);
  link(comp, [fiber(5, {}, cell)]);
  assert.deepEqual([SHL.nativeStickerLookup(bareRoot, cell).reason, SHL.nativeStickerLookup(bareRoot, cell).depth], ['host_root', 2]);
  const amb = nativeTree([cell], [nativeSticker('img_v3_x', '')]);
  amb.child.child.memoizedProps.other = nativeSticker('img_v3_y', '');
  assert.equal(SHL.nativeStickerLookup(amb, cell).reason, 'ambiguous');
  const deepRoot = fiber(3);
  let top = fiber(0, {});
  link(deepRoot, [top]);
  for (let i = 0; i < 20; i++) { const f = fiber(0, {}); link(top, [f]); top = f; }
  link(top, [fiber(5, {}, cell)]);
  assert.equal(SHL.nativeStickerLookup(deepRoot, cell).reason, 'depth_limit');
});

test('nativeStickerProbe walks 15 committed fibers past outer hosts and only outputs key paths, never values', () => {
  const cells = [visibleCell('sticker-img-wrapper'), visibleCell('sticker-img-wrapper'), visibleCell('sticker-img-wrapper')];
  const trees = cells.map((c) => outerDataTree(c));
  cells.forEach((c, i) => { c['__reactFiber$probe'] = trees[i].host; });
  const probe = SHL.probeNativeStickers(probeDoc(cells), () => ({ display: 'block' }));
  assert.equal(probe.selector, '.sticker-img-wrapper');
  assert.equal(probe.visibleCount, 3);
  assert.equal(probe.samples.length, 2); // 只取前 2 个样本
  const s0 = probe.samples[0];
  assert.equal(s0.source, 'committed');
  assert.deepEqual(s0.lookup, { stopReason: 'outer_host', hasRoot: true, hasPath: true, foundKey: false });
  assert.deepEqual(s0.chain.map((n) => [n.depth, n.tag, n.typeName, n.hostTag]), [
    [0, 5, 'div', 'div'], [1, 5, 'div', 'div'], [2, 0, 'StickerItem', ''], [3, 3, '', ''],
  ]);
  assert.equal(s0.chain[1].hostCls, 'sticker-wrap');
  assert.deepEqual(s0.chain[2].propKeys, ['data', 'index', 'onClick']);
  assert.deepEqual(s0.chain[2].imageKeyLocations, [
    { path: 'prop.data.image.origin.key', length: PROBE_SECRET_KEY.length, prefix: 'img_v3', validKey: true },
  ]);
  assert.deepEqual(s0.chain[0].imageKeyLocations, []); // children（React 元素）不展开
  const text = JSON.stringify(probe);
  for (const leak of [PROBE_SECRET_KEY, 'SECRETkey', PROBE_SECRET_URL, 'cdn.example.test', 't0ps3cret', '私密聊天内容']) {
    assert.ok(!text.includes(leak), leak);
  }
});

test('nativeStickerProbe caps the chain at 15 fibers and falls back to the DOM return chain', () => {
  const cell = visibleCell('sticker-img-wrapper');
  const deepRoot = fiber(3);
  let top = fiber(0, {});
  link(deepRoot, [top]);
  for (let i = 0; i < 25; i++) { const f = fiber(0, {}); link(top, [f]); top = f; }
  const host = fiber(5, {}, cell);
  link(top, [host]);
  cell['__reactFiber$probe'] = host;
  // 根节点没有 FiberRoot：无法确认已提交的树，退回 return 链
  const probe = SHL.probeNativeStickers(probeDoc([cell]), () => ({}));
  assert.equal(probe.samples[0].source, 'return');
  assert.equal(probe.samples[0].lookup.stopReason, 'no_root');
  assert.equal(probe.samples[0].chain.length, 15);
  deepRoot.stateNode = { current: deepRoot };
  const committed = SHL.probeNativeStickers(probeDoc([cell]), () => ({}));
  assert.equal(committed.samples[0].source, 'committed');
  assert.equal(committed.samples[0].chain.length, 15);
  assert.equal(committed.samples[0].lookup.stopReason, 'depth_limit');
  // 没有 Fiber、没有可见格子
  const bare = SHL.probeNativeStickers(probeDoc([visibleCell('sticker-img-wrapper')]), () => ({}));
  assert.deepEqual([bare.samples[0].hasFiber, bare.samples[0].source, bare.samples[0].chain], [false, 'none', []]);
  const hidden = visibleCell('sticker-img-wrapper');
  hidden.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
  assert.deepEqual(SHL.probeNativeStickers(probeDoc([hidden]), () => ({})), { selector: '', visibleCount: 0, samples: [] });
});

test('image key locations mask data-like prop names and bound recursion', () => {
  const cyclic = { a: {} };
  cyclic.a.self = cyclic;
  const locs = SHL.imageKeyLocations({
    [PROBE_SECRET_KEY]: { key: PROBE_SECRET_KEY },
    m1234567: { imageKey: 'abc' },
    list: [{ origin: { key: 'img_v2_x' } }, 1, 2, { key: 'skipped' }],
    plain: 'img_v3_value_under_any_name',
    title: '私密聊天内容',
    cyclic,
    dom: { nodeType: 1, nodeName: 'DIV', key: 'x' },
  });
  assert.deepEqual(locs.map((l) => l.path), [
    'prop.*.key', 'prop.*.imageKey', 'prop.list[0].origin.key', 'prop.plain',
  ]);
  assert.deepEqual(locs[2], { path: 'prop.list[0].origin.key', length: 8, prefix: 'img_v2', validKey: true });
  assert.ok(!JSON.stringify(locs).includes('img_v3_value') && !JSON.stringify(locs).includes(PROBE_SECRET_KEY));
  assert.deepEqual(SHL.imageKeyLocations(null), []);
  const fiberNode = fiber(0, { [PROBE_SECRET_KEY]: 1, 'bad name': 2, ok: 3 });
  fiberNode.type = { displayName: 'Sticker<script>' };
  const sum = SHL.summarizeFiber(fiberNode, 4);
  assert.deepEqual([sum.typeName, sum.propKeys], ['', ['*', 'ok']]);
});

test('native click summary only keeps selector constants, booleans and known reason codes', () => {
  const at = 1000;
  // 只有约定的五个字段：时间、层数等其他数据一律不保存、不导出
  assert.deepEqual(SHL.summarizeNativeClick({
    matchedSelector: '.sticker-img-wrapper', hasRoot: true, hasPath: true, stopReason: 'outer_host', foundKey: false,
    depth: 1, at, key: PROBE_SECRET_KEY, preview: PROBE_SECRET_URL,
  }), {
    matchedSelector: '.sticker-img-wrapper', hasRoot: true, hasPath: true, stopReason: 'outer_host', foundKey: false,
  });
  const odd = SHL.summarizeNativeClick({ matchedSelector: PROBE_SECRET_URL, stopReason: PROBE_SECRET_KEY });
  assert.deepEqual(Object.keys(odd), ['matchedSelector', 'hasRoot', 'hasPath', 'stopReason', 'foundKey']);
  assert.deepEqual([odd.matchedSelector, odd.stopReason], ['', 'error']);
  assert.equal(SHL.summarizeNativeClick(null), null);
  // 选择器按优先级匹配，只返回内置常量
  const target = { closest: (sel) => (sel === '[class*="sticker-item"]' ? { cell: true } : null) };
  assert.equal(SHL.matchNativeCell(target).selector, '[class*="sticker-item"]');
  assert.equal(SHL.matchNativeCell({ closest: () => null }), null);
  assert.equal(SHL.DIAG_NATIVE_CELL_SELECTORS[0], SHL.NATIVE_STICKER_SEL);
});

test('collectDiagnostics adds nativeStickerProbe with the last click and passes runtimeProbe through', () => {
  const cell = visibleCell('sticker-img-wrapper');
  const { host } = outerDataTree(cell);
  cell['__reactFiber$probe'] = host;
  const doc = { ...probeDoc([cell]), documentElement: null, body: null };
  const report = SHL.collectDiagnostics({
    version: '1.4.3', doc, getStyle: () => ({}), editors: [], editor: null,
    nativeClick: { matchedSelector: '.sticker-img-wrapper', stopReason: 'outer_host', hasRoot: true, hasPath: true, at: 0 },
    runtimeProbe: { csp: { meta: [] } },
  });
  assert.equal(report.nativeStickerProbe.samples[0].lookup.stopReason, 'outer_host');
  assert.deepEqual(report.nativeStickerProbe.lastClick, {
    matchedSelector: '.sticker-img-wrapper', hasRoot: true, hasPath: true, stopReason: 'outer_host', foundKey: false,
  });
  assert.deepEqual(report.runtimeProbe, { csp: { meta: [] } });
  assert.ok(!JSON.stringify(report).includes(PROBE_SECRET_KEY) && !JSON.stringify(report).includes('cdn.example.test'));
  const none = SHL.collectDiagnostics({ version: '1', doc: probeDoc([]), getStyle: () => ({}), editors: [] });
  assert.deepEqual([none.nativeStickerProbe.lastClick, none.runtimeProbe], [null, null]);
});

function fakeProbeEnv(opts) {
  const o = opts || {};
  const listeners = {};
  const win = { Function, setTimeout, clearTimeout };
  const appended = [];
  const head = {
    appendChild(node) {
      node.parentNode = head;
      appended.push(node);
      if (node.textContent && o.inline) new Function('window', node.textContent)(win);
      if (node.src !== undefined && node.src) {
        setTimeout(() => {
          if (o.blob === 'ok') { win.__stickerhub_lark_probe__ = 'blob'; node.onload(); }
          else if (o.blob === 'error') {
            (listeners.securitypolicyviolation || []).forEach((fn) => fn({ effectiveDirective: 'script-src-elem', blockedURI: PROBE_SECRET_URL }));
            node.onerror();
          }
        }, 1);
      }
    },
    removeChild(node) { node.parentNode = null; appended.splice(appended.indexOf(node), 1); },
  };
  const revoked = [];
  if (o.blob) {
    win.Blob = function Blob() {};
    win.URL = { createObjectURL: () => 'blob:file:///probe', revokeObjectURL: (u) => revoked.push(u) };
  }
  const doc = {
    head,
    createElement: () => ({ textContent: '', src: '' }),
    querySelectorAll: () => (o.csp ? [{ getAttribute: (n) => (n === 'http-equiv' ? 'Content-Security-Policy' : o.csp) }] : []),
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
  };
  if (o.noFunction) win.Function = function () { const e = new Error('blocked'); e.name = 'EvalError'; throw e; };
  return { win, doc, appended, revoked, listeners };
}

function fakeStorage(limit) {
  const data = new Map();
  return {
    data,
    setItem(k, v) { if (v.length > limit) { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; } data.set(k, v); },
    removeItem(k) { data.delete(k); },
  };
}

test('runtime probe measures CSP, 200 KB storage and cleans up every artefact', async () => {
  const env = fakeProbeEnv({ inline: true, blob: 'ok', csp: "script-src 'self'" });
  env.win.LarkAPI = { openUrl() {}, transport: { callSdkApi() {}, shellOpenExternal: 1 }, version: '8' };
  const storage = fakeStorage(1e7);
  const res = await SHL.runRuntimeProbe({ win: env.win, doc: env.doc, storage, windowOpen: SHL.windowOpenOutcome(null), anchorClicks: 2 });
  assert.deepEqual(res.csp.meta, ["script-src 'self'"]);
  assert.deepEqual(res.csp.newFunction, { allowed: true, errorName: '' });
  assert.deepEqual(res.csp.inlineScript, { allowed: true, errorName: '' });
  assert.deepEqual(res.csp.blobScript, { allowed: true, errorName: '' });
  assert.deepEqual(res.localStorage200k, { ok: true, errorName: '' });
  assert.equal(storage.data.size, 0); // 测试键已删除
  assert.deepEqual(env.appended, []); // 探测脚本已移除
  assert.deepEqual(env.revoked, ['blob:file:///probe']);
  assert.ok(!('__stickerhub_lark_probe__' in env.win));
  assert.deepEqual((env.listeners.securitypolicyviolation || []), []);
  assert.deepEqual(res.externalLinkApis.LarkAPI.candidates, [
    { path: 'LarkAPI.openUrl', type: 'function' }, { path: 'LarkAPI.transport.shellOpenExternal', type: 'number' },
  ]);
  assert.equal(res.externalLinkApis.ShellAPI.type, 'undefined');
  assert.deepEqual(res.windowOpenResult, { called: true, returnType: 'null', errorName: '' });
  assert.equal(res.anchorTestClicks, 2);
});

test('runtime probe reports blocked scripts, quota errors and missing APIs without leaking URLs', async () => {
  const env = fakeProbeEnv({ inline: false, blob: 'error', noFunction: true });
  let called = 0;
  env.win.ShellAPI = new Proxy({}, {
    ownKeys: () => { throw new Error('nope'); },
    get: () => { called++; return undefined; },
  });
  const res = await SHL.runRuntimeProbe({ win: env.win, doc: env.doc, storage: fakeStorage(1000) });
  assert.deepEqual(res.csp.newFunction, { allowed: false, errorName: 'EvalError' });
  assert.deepEqual(res.csp.inlineScript, { allowed: false, errorName: 'blocked' });
  assert.deepEqual(res.csp.blobScript, { allowed: false, errorName: 'load_error' });
  assert.deepEqual(res.csp.violatedDirectives, ['script-src-elem']);
  assert.deepEqual(res.localStorage200k, { ok: false, errorName: 'QuotaExceededError' });
  assert.deepEqual(res.externalLinkApis.ShellAPI.candidates, []);
  assert.equal(res.windowOpenResult, null);
  assert.ok(!JSON.stringify(res).includes(PROBE_SECRET_URL));
  // blob 不可用 / 超时
  const none = await SHL.runRuntimeProbe({ win: fakeProbeEnv({}).win, doc: fakeProbeEnv({}).doc, storage: null });
  assert.deepEqual(none.csp.blobScript, { allowed: false, errorName: 'unsupported' });
  assert.deepEqual(none.localStorage200k, { ok: false, errorName: 'unavailable' });
  const slow = fakeProbeEnv({ blob: 'never' });
  const timed = await SHL.runRuntimeProbe({ win: slow.win, doc: slow.doc, storage: null, blobTimeoutMs: 5 });
  assert.deepEqual(timed.csp.blobScript, { allowed: false, errorName: 'timeout' });
  assert.deepEqual(slow.appended, []);
  // 页面对象缺失时逐项降级为异常名，不抛出、不中断
  const broken = await SHL.runRuntimeProbe({ win: {}, doc: null, storage: null });
  assert.deepEqual(broken.csp.inlineScript, { allowed: false, errorName: 'TypeError' });
  assert.deepEqual(broken.csp.blobScript, { allowed: false, errorName: 'unsupported' });
  assert.deepEqual(broken.csp.meta, []);
});

test('external API enumeration is read-only, never calls functions and masks odd names', () => {
  let calls = 0;
  const spy = () => { calls++; };
  const win = { LarkAPI: { openExternal: spy, [PROBE_SECRET_URL]: spy, nested: { deeper: { browserOpen: spy, more: { linkX: spy } } } } };
  const out = SHL.probeExternalApis(win);
  assert.deepEqual(out.LarkAPI.candidates.map((c) => c.path), ['LarkAPI.openExternal', 'LarkAPI.nested.deeper.browserOpen']);
  assert.equal(calls, 0);
  assert.ok(!JSON.stringify(out).includes('cdn.example.test'));
  const throwing = { get LarkAPI() { throw new Error('x'); } };
  assert.equal(SHL.probeExternalApis(throwing).LarkAPI.type, 'accessor'); // window 上的 getter 也不执行
});

test('external link tests only target the configured backend root or example.com, never a token', () => {
  assert.equal(SHL.externalTestUrl('https://sticker.example.com/'), 'https://sticker.example.com/');
  assert.equal(SHL.externalTestUrl('https://sticker.example.com/api?token=abc'), 'https://example.com');
  assert.equal(SHL.externalTestUrl(''), 'https://example.com');
  assert.equal(SHL.externalTestUrl('javascript:alert(1)'), 'https://example.com');
  assert.deepEqual(SHL.windowOpenOutcome({}, null), { called: true, returnType: 'object', errorName: '' });
  const err = new Error('denied: ' + PROBE_SECRET_URL);
  err.name = 'SecurityError';
  assert.deepEqual(SHL.windowOpenOutcome(undefined, err), { called: true, returnType: 'throws', errorName: 'SecurityError' });
  const odd = new Error('x');
  odd.name = 'Bad Name <x>';
  assert.equal(SHL.windowOpenOutcome(undefined, odd).errorName, 'Error');
});

test('settings diagnostics wire the external link tests, async probe and native click trace', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const render = /function renderDiagnostics\(box\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(render.includes("target: '_blank'") && render.includes("rel: 'noopener noreferrer'"));
  assert.ok(render.includes('SHL.externalTestUrl(state.settings.server)'));
  assert.ok(render.includes('测试 <a> 打开浏览器') && render.includes('测试 window.open'));
  const open = /function testWindowOpen\(url\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(open.includes("win.open(url, '_blank', 'noopener,noreferrer')"));
  assert.ok(open.includes('SHL.windowOpenOutcome('));
  const text = /function diagnosticsReport\(runtime\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(text.includes('nativeClick: state.nativeClick') && text.includes('runtimeProbe: runtime'));
  assert.ok(!text.includes('state.settings')); // 不把后端地址与 Token 放进诊断
  const capture = /function recordNativeSticker\(target, inPopup\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  const lookup = /function lookupNativeSticker\(target, inPopup\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(lookup.includes('trace: lookup') && lookup.includes("'outside_popup'") && lookup.includes("'no_config'"));
  // 内存里只保存五字段摘要，查找过程的临时数据留在局部变量
  assert.ok(capture.includes('state.nativeClick = SHL.summarizeNativeClick(decision.summary)'));
  assert.equal((capture.match(/state\.nativeClick =/g) || []).length, 1);
});

test('probes never run getters on Fiber props or LarkAPI while enumerating', () => {
  let calls = 0;
  const trap = () => { calls++; return { image: { origin: { key: PROBE_SECRET_KEY } } }; };
  const props = { data: {}, index: 1 };
  Object.defineProperty(props, 'sticker', { get: trap, enumerable: true });
  Object.defineProperty(props, 'imageKey', { get: () => { calls++; return PROBE_SECRET_KEY; }, enumerable: true });
  Object.defineProperty(props.data, 'image', { get: trap, enumerable: true });
  Object.defineProperty(props.data, '$$typeof', { get: () => { calls++; return undefined; }, enumerable: false });
  const cell = visibleCell('sticker-img-wrapper');
  const hostRoot = fiber(3);
  hostRoot.stateNode = { current: hostRoot };
  const comp = fiber(0, props);
  comp.type = Object.defineProperty(function Item() {}, 'displayName', { get: () => { calls++; return 'X'; } });
  const host = fiber(5, {}, cell);
  link(hostRoot, [comp]);
  link(comp, [host]);
  cell['__reactFiber$probe'] = host;
  const probe = SHL.probeNativeStickers(probeDoc([cell]), () => ({}));
  assert.equal(calls, 0);
  const layer = probe.samples[0].chain[1];
  assert.deepEqual(layer.propKeys, ['data', 'index', 'sticker', 'imageKey']);
  assert.deepEqual(layer.imageKeyLocations, [{ path: 'prop.imageKey', accessor: true }]);
  assert.equal(layer.typeName, 'Item');
  assert.equal(probe.samples[0].lookup.stopReason, 'host_root'); // 诊断查找只看数据属性
  // 记录路径（非诊断）照常读取数据，行为不变
  const plain = nativeTree([cellDom('p')], [nativeSticker('img_v3_plain', '')]);
  assert.equal(SHL.nativeStickerLookup(plain, plain.child.child.child.stateNode).reason, 'found');

  let apiCalls = 0;
  const api = { transport: {} };
  Object.defineProperty(api, 'openUrl', { get: () => { apiCalls++; return () => {}; }, enumerable: true });
  Object.defineProperty(api.transport, 'shellLink', { get: () => { apiCalls++; return {}; }, enumerable: true });
  Object.defineProperty(api.transport, 'nodeType', { get: () => { apiCalls++; return 1; } });
  const win = { LarkAPI: api };
  Object.defineProperty(win, 'ShellAPI', { get: () => { apiCalls++; return {}; } });
  const out = SHL.probeExternalApis(win);
  assert.equal(apiCalls, 0);
  assert.deepEqual(out.LarkAPI.candidates, [
    { path: 'LarkAPI.openUrl', type: 'accessor' }, { path: 'LarkAPI.transport.shellLink', type: 'accessor' },
  ]);
  assert.equal(out.ShellAPI.type, 'accessor');
});

test('class names drop tokens carrying keys, URLs or long ids in the full diagnostics JSON', () => {
  const dirty = 'sticker-img-wrapper ' + PROBE_SECRET_KEY + ' ' + PROBE_SECRET_URL + ' bg-[url(https://x.example.test/a.png)] ' +
    'id-12345678 css-1a2b3c _wrap_x9';
  const cell = visibleCell(dirty);
  const { hostRoot, host } = outerDataTree(cell);
  host.child = null;
  const wrapDom = hostRoot.child.child.stateNode;
  wrapDom.className = 'sticker-wrap ' + PROBE_SECRET_URL + ' img_v2_abcdef';
  cell['__reactFiber$probe'] = host;
  const probe = SHL.probeNativeStickers(probeDoc([cell]), () => ({}));
  assert.equal(probe.samples[0].cellCls, 'sticker-img-wrapper css-1a2b3c _wrap_x9');
  assert.equal(probe.samples[0].chain[0].hostCls, 'sticker-img-wrapper css-1a2b3c _wrap_x9');
  assert.equal(probe.samples[0].chain[1].hostCls, 'sticker-wrap');
  const doc = { ...probeDoc([cell]), documentElement: null, body: null };
  const report = SHL.collectDiagnostics({
    version: '1.4.3', doc, getStyle: () => ({}), editors: [], editor: null,
    nativeClick: { matchedSelector: '.sticker-img-wrapper', stopReason: 'outer_host', hasRoot: true, hasPath: true },
    runtimeProbe: null,
  });
  const text = JSON.stringify(report);
  for (const leak of [PROBE_SECRET_KEY, 'SECRETkey', 'cdn.example.test', 't0ps3cret', 'x.example.test', '12345678', 'img_v2_abcdef', '://']) {
    assert.ok(!text.includes(leak), leak);
  }
});

function consoleHarness(FunctionCtor) {
  const forwarded = [];
  let changes = 0;
  const nativeConsole = {
    log: (...a) => forwarded.push(['log', ...a]), warn: (...a) => forwarded.push(['warn', ...a]),
    error: (...a) => forwarded.push(['error', ...a]), info: (...a) => forwarded.push(['info', ...a]),
  };
  const runner = SHL.createConsoleRunner({ FunctionCtor, nativeConsole, onChange: () => { changes++; }, maxLines: 6 });
  return { runner, forwarded, changes: () => changes };
}

test('debug console shows expression results, statements, local console output and forwards to native console', async () => {
  const h = consoleHarness();
  await h.runner.run('1 + 2');
  await h.runner.run('const a = { n: 1, list: [1, 2], nested: { deep: { deeper: 1 } } };\nreturn a');
  await h.runner.run('console.log("hi", { k: 1 }); console.warn("w"); console.error(new TypeError("bad"))');
  // maxLines = 6：只保留最近 6 行，较早的行计数丢弃
  assert.deepEqual(h.runner.lines().map((l) => [l.level, l.text]), [
    ['result', '← {n: 1, list: [1, 2], nested: {deep: [Object]}}'],
    ['input', '› console.log("hi", { k: 1 }); console.warn("w"); console.error(new TypeError("bad"))'],
    ['log', 'hi {k: 1}'],
    ['warn', 'w'],
    ['error', 'TypeError: bad'],
    ['result', '← undefined'],
  ]);
  assert.match(h.runner.text(), /^…已丢弃较早的 3 行\n← \{n: 1/);
  assert.deepEqual(h.forwarded.map((f) => f.slice(0, 2)), [['log', 'hi'], ['warn', 'w'], ['error', h.forwarded[2][1]]]);
  assert.ok(h.forwarded[2][1] instanceof TypeError); // 原生 console 收到原始参数
  assert.ok(h.changes() > 0);
  h.runner.clear();
  assert.deepEqual([h.runner.lines(), h.runner.text()], [[], '']);
});

test('debug console reports errors, Promise results and rejections without throwing', async () => {
  const h = consoleHarness();
  const texts = async (code) => { await h.runner.run(code); return h.runner.lines().map((l) => l.text).filter((t) => !t.startsWith('›')); };
  assert.equal((await texts('throw new RangeError("nope")')).at(-1), '✖ RangeError: nope');
  assert.deepEqual((await texts('Promise.resolve({ ok: true })')).slice(-2), ['⏳ Promise 等待中…', '← Promise 完成：{ok: true}']);
  assert.deepEqual((await texts('Promise.reject(new Error("late"))')).slice(-2), ['⏳ Promise 等待中…', '✖ Promise 拒绝：Error: late']);
  assert.match((await texts('return (')).at(-1), /^语法错误：SyntaxError/);
  const before = h.runner.lines().length;
  await h.runner.run('   '); // 空输入不产生输出
  assert.equal(h.runner.lines().length, before);
});

test('debug console explains a CSP block on new Function instead of crashing', async () => {
  const blocked = function () {
    const e = new Error("Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source");
    e.name = 'EvalError';
    throw e;
  };
  const h = consoleHarness(blocked);
  await h.runner.run('1');
  assert.equal(h.runner.lines().at(-1).text, SHL.CONSOLE_CSP_HINT);
  assert.match(SHL.CONSOLE_CSP_HINT, /CSP[\s\S]*new Function/);
  assert.equal(SHL.compileConsoleCode('1', blocked).cspBlocked, true);
  assert.equal(SHL.compileConsoleCode('return (', Function).cspBlocked, false);
});

test('console formatting handles cycles, long output, special values and DOM nodes', () => {
  const cyc = { a: 1 };
  cyc.self = cyc;
  assert.equal(SHL.formatConsoleValue(cyc, 1), '{a: 1, self: [Circular]}');
  assert.equal(SHL.formatConsoleValue([1, 'x', null, undefined], 1), '[1, "x", null, undefined]');
  assert.equal(SHL.formatConsoleValue(function named() {}, 1), 'ƒ named()');
  assert.equal(SHL.formatConsoleValue(10n, 1), '10n');
  assert.equal(SHL.formatConsoleValue(new Date(0), 1), '1970-01-01T00:00:00.000Z');
  assert.equal(SHL.formatConsoleValue(Array.from({ length: 60 }, (_, i) => i), 1).endsWith('…10 more]'), true);
  assert.equal(SHL.formatConsoleValue({ nodeType: 1, nodeName: 'DIV', tagName: 'DIV', className: 'a b' }, 1), '<div.a.b>');
  class Foo { constructor() { this.x = 1; } }
  assert.equal(SHL.formatConsoleValue(new Foo(), 1), 'Foo {x: 1}');
  const bad = {};
  Object.defineProperty(bad, 'boom', { get() { throw new Error('x'); }, enumerable: true });
  assert.equal(SHL.formatConsoleValue(bad, 1), '{boom: [Throws]}');
  const h = consoleHarness();
  return h.runner.run('"y".repeat(' + (SHL.CONSOLE_LINE_MAX + 50) + ')').then(() => {
    const line = h.runner.lines().at(-1).text;
    assert.ok(line.length < SHL.CONSOLE_LINE_MAX + 20 && /…（已截断 \d+ 字符）$/.test(line));
  });
});

test('settings render a collapsed debug console with key isolation, run/clear/copy and scrolling output', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const render = /function renderDiagnostics\(box\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(render.includes('renderConsole(box)'));
  const con = /function renderConsole\(box\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(con.includes('SHL.buildConsoleView(') && con.includes('fx.frame(paintConsole)'));
  const runner = /function consoleRunner\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(runner.includes('nativeConsole: win.console') && runner.includes('FunctionCtor: win.Function'));
  const paint = /function paintConsole\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(!paint.includes('isConnected')); // 未挂载时也写入输出
  const css = SHL.panelCss();
  assert.ok(/\.shl-console-out\{[^}]*max-height:220px;overflow:auto/.test(css));
});

// 最小假 DOM：只实现 buildConsoleView 用到的接口
function fakeFactory() {
  return function el(tag, attrs, children) {
    const node = {
      tag, attrs: {}, children: [], listeners: {}, textContent: '', value: '', open: false,
      appendChild(c) { this.children.push(c); return c; },
      addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
      fire(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(ev)); },
    };
    Object.keys(attrs || {}).forEach((k) => {
      if (k === 'text') node.textContent = attrs[k];
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), attrs[k]);
      else node.attrs[k] = attrs[k];
    });
    (children || []).forEach((c) => node.appendChild(c));
    return node;
  };
}

function findAll(node, pred, acc = []) {
  if (pred(node)) acc.push(node);
  node.children.forEach((c) => findAll(c, pred, acc));
  return acc;
}

test('debug console keeps visible output, code and open state when settings are re-rendered', async () => {
  const el = fakeFactory();
  const runner = SHL.createConsoleRunner({});
  const st = { code: '', open: false };
  let runs = 0;
  const onRun = () => { runs++; return runner.run(st.code); };
  const first = SHL.buildConsoleView({ el, runner, state: st, onRun, onCopy: () => {} });
  assert.equal(first.details.open, false); // 默认收起
  assert.equal(findAll(first.details, (n) => n.tag === 'summary')[0].textContent, '调试控制台（高级）');
  assert.deepEqual(findAll(first.details, (n) => n.tag === 'button').map((b) => b.textContent), ['运行', '清空', '复制全部输出']);
  // 输出区可拖选：带可选中标记（isolate 不阻止其中的 mousedown 默认行为）
  assert.ok(first.out.attrs.class.split(' ').includes(SHL.SELECTABLE_CLASS));
  first.input.value = '6 * 7';
  first.input.fire('input');
  first.details.open = true;
  first.details.fire('toggle');
  // 按键全部阻止冒泡；⌘+Enter 运行
  const stopped = [];
  const key = (type, extra) => first.input.fire(type, { key: 'a', stopPropagation: () => stopped.push(type), preventDefault() {}, ...extra });
  key('keyup');
  key('keypress');
  key('keydown', { key: 'Enter', metaKey: true });
  assert.deepEqual(stopped, ['keyup', 'keypress', 'keydown']);
  assert.equal(runs, 1);
  await Promise.resolve();
  assert.equal(runner.text(), '› 6 * 7\n← 42');
  // 切到其他视图再返回设置页：重新构建（尚未挂载）时输出、代码与展开状态都在
  const second = SHL.buildConsoleView({ el, runner, state: st, onRun, onCopy: () => {} });
  assert.equal(second.out.textContent, '› 6 * 7\n← 42');
  assert.equal(second.input.value, '6 * 7');
  assert.equal(second.details.open, true);
  // 清空按钮清空缓冲
  findAll(second.details, (n) => n.textContent === '清空')[0].fire('click');
  assert.equal(runner.text(), '');
});

test('read-only probes never trigger array element getters or implicit key conversions', () => {
  let calls = 0;
  const list = [];
  Object.defineProperty(list, '0', { get: () => { calls++; return { key: 'img_v3_x' }; }, enumerable: true, configurable: true });
  Object.defineProperty(list, '1', { get: () => { throw new Error('boom'); }, enumerable: true, configurable: true });
  list[2] = { origin: { key: 'img_v2_ok' } };
  const keyObj = {};
  Object.defineProperty(keyObj, 'toString', { get: () => { calls++; return () => 'img_v3_from_tostring'; } });
  Object.defineProperty(keyObj, 'valueOf', { get: () => { calls++; return () => 'img_v3_from_valueof'; } });
  keyObj[Symbol.toPrimitive] = () => { calls++; return 'img_v3_from_primitive'; };
  const props = { list, sticker: { image: { key: keyObj, origin: { key: keyObj } } } };
  const cell = visibleCell('sticker-img-wrapper');
  const hostRoot = fiber(3);
  hostRoot.stateNode = { current: hostRoot };
  const comp = fiber(0, props);
  const host = fiber(5, {}, cell);
  link(hostRoot, [comp]);
  link(comp, [host]);
  cell['__reactFiber$probe'] = host;
  let summary;
  let probe;
  assert.doesNotThrow(() => { summary = SHL.summarizeFiber(comp, 1); });
  assert.doesNotThrow(() => { probe = SHL.probeNativeStickers(probeDoc([cell]), () => ({})); });
  assert.doesNotThrow(() => SHL.nativeStickerLookup(hostRoot, cell, { dataOnly: true }));
  assert.equal(calls, 0);
  assert.deepEqual(summary.imageKeyLocations.map((l) => l.path), ['prop.list[2].origin.key']);
  // 对象型 key 在只读诊断中视为没有 key，不做字符串转换
  assert.equal(probe.samples[0].lookup.stopReason, 'host_root');
  assert.equal(probe.samples[0].lookup.foundKey, false);
  assert.ok(!JSON.stringify(probe).includes('from_'));
});

test('diagnostics sender check reads sendStickerMessage only from data properties', () => {
  const editor = { nodeType: 1 };
  let calls = 0;
  const props = {};
  Object.defineProperty(props, 'sendStickerMessage', { get: () => { calls++; return () => {}; }, enumerable: true });
  const root = fiber(3);
  const comp = fiber(0, props);
  const hostNode = fiber(5, {}, { nodeType: 1, contains: (o) => o === editor });
  link(root, [comp]);
  link(comp, [hostNode]);
  assert.equal(SHL.findSendStickerMessage(root, editor, { dataOnly: true }).status, 'none');
  assert.equal(calls, 0);
  // 发送路径不传 dataOnly，读取方式不变
  assert.equal(SHL.findSendStickerMessage(root, editor).status, 'ok');
  assert.ok(calls > 0);
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const peek = /function peekSender\(editor\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(peek.includes('dataOnly: true'));
});

// ---------------------------------------------------------------- hot update

const fs = require('node:fs');
const SIDEBAR_PATH = path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js');
const SIDEBAR_SOURCE = fs.readFileSync(SIDEBAR_PATH, 'utf8');
const BUNDLED_VERSION = /^var STICKERHUB_LARK_VERSION = '([^']+)';$/m.exec(SIDEBAR_SOURCE)[1];
// 以下后端地址均为虚构测试数据
const HOT_SERVER = 'https://sticker.example.test';

function memoryStorage(initial) {
  const data = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    data,
  };
}

// 按协议 1 导出启动入口的最小远程脚本（虚构版本）
function fakeRemote(version, body) {
  return [
    `var STICKERHUB_LARK_VERSION = '${version}';`,
    'var STICKERHUB_LARK_HOT_PROTOCOL = 1;',
    body || '',
    'var slot = window.__STICKERHUB_LARK_HOT__;',
    'slot.pending = false;',
    `slot.exported = { protocol: 1, version: '${version}', boot: function (w, d, c) {`,
    `  w.__STICKERHUB_LARK__ = { version: '${version}', config: c, doc: d };`,
    '} };',
  ].join('\n');
}

function hotStoreFor(source, version, extra) {
  return Object.assign({
    server: HOT_SERVER, version, protocol: 1, size: SHL.utf8Length(source), fetchedAt: 1, source,
  }, extra || {});
}

test('hotUpdateEnabled defaults on, honours settings and injector lock', () => {
  assert.equal(SHL.hotUpdateEnabled({}, {}), true);
  assert.equal(SHL.hotUpdateEnabled(null, null), true);
  assert.equal(SHL.hotUpdateEnabled({ hotUpdate: false }, {}), false);
  assert.equal(SHL.hotUpdateEnabled({ hotUpdate: true }, {}), true);
  assert.equal(SHL.hotUpdateEnabled({ hotUpdate: 'no' }, {}), true);
  assert.equal(SHL.hotUpdateEnabled({ hotUpdate: true }, { hotUpdate: false }), false);
});

test('hot update URLs only use the configured server and fixed paths', () => {
  assert.equal(SHL.hotMetaUrl(HOT_SERVER + '/'), HOT_SERVER + '/api/lark-sidebar/hot');
  assert.equal(SHL.hotMetaUrl('javascript:alert(1)'), '');
  assert.equal(SHL.hotScriptUrl(HOT_SERVER, '1.6.0'), HOT_SERVER + '/api/lark-sidebar/sidebar.js?v=1.6.0');
  assert.equal(SHL.hotScriptUrl(HOT_SERVER, '1.6.0&x=1'), '');
  assert.equal(SHL.hotScriptUrl('', '1.6.0'), '');
});

test('parseHotMeta keeps protocol/version/size and ignores URLs', () => {
  const meta = SHL.parseHotMeta({
    protocol: 1, version: '1.6.0', size: 1234, sha256: 'ab', script: 'https://evil.example.test/x.js',
  });
  assert.deepEqual(meta, { protocol: 1, version: '1.6.0', size: 1234 });
  assert.equal(SHL.parseHotMeta({ version: '1.6.0', size: 1 }).protocol, 0);
  assert.throws(() => SHL.parseHotMeta(null));
  assert.throws(() => SHL.parseHotMeta({ protocol: 1, version: '1.6', size: 1 }));
  assert.throws(() => SHL.parseHotMeta({ protocol: 1, version: '1.6.0', size: 0 }));
  assert.throws(() => SHL.parseHotMeta({ protocol: 1, version: '1.6.0', size: 1.5 }));
  assert.throws(() => SHL.parseHotMeta({ protocol: 1, version: '1.6.0', size: 10 * 1024 * 1024 }));
});

test('planHotUpdate decides whether to download', () => {
  const meta = { protocol: 1, version: '1.6.0', size: 10 };
  assert.equal(SHL.planHotUpdate(meta, null, HOT_SERVER, '1.5.0', 1), 'download');
  assert.equal(SHL.planHotUpdate(Object.assign({}, meta, { protocol: 2 }), null, HOT_SERVER, '1.5.0', 1), 'protocol');
  assert.equal(SHL.planHotUpdate(meta, null, HOT_SERVER, '1.6.0', 1), 'not_newer');
  assert.equal(SHL.planHotUpdate(meta, null, HOT_SERVER, '1.7.0', 1), 'not_newer');
  const cached = { server: HOT_SERVER, version: '1.6.0', source: 'x' };
  assert.equal(SHL.planHotUpdate(meta, cached, HOT_SERVER, '1.5.0', 1), 'cached');
  // 换了后端地址、或后端回滚到另一个版本时重新下载
  assert.equal(SHL.planHotUpdate(meta, cached, 'https://other.example.test', '1.5.0', 1), 'download');
  assert.equal(SHL.planHotUpdate(Object.assign({}, meta, { version: '1.5.1' }), cached, HOT_SERVER, '1.5.0', 1), 'download');
  const failed = { server: HOT_SERVER, failed: { version: '1.6.0', reason: 'TypeError', at: 1 } };
  assert.equal(SHL.planHotUpdate(meta, failed, HOT_SERVER, '1.5.0', 1), 'failed_before');
  assert.equal(SHL.planHotUpdate(Object.assign({}, meta, { version: '1.6.1' }), failed, HOT_SERVER, '1.5.0', 1), 'download');
});

test('utf8Length matches Buffer byte length', () => {
  for (const text of ['abc', '中文贴纸', '😺 emoji', SIDEBAR_SOURCE]) {
    assert.equal(SHL.utf8Length(text), Buffer.byteLength(text, 'utf8'));
  }
});

test('validateHotScript checks size, version line and protocol line', () => {
  const src = fakeRemote('1.6.0');
  const meta = { protocol: 1, version: '1.6.0', size: Buffer.byteLength(src) };
  assert.equal(SHL.validateHotScript(src, meta, 1), '');
  assert.equal(SHL.validateHotScript('', meta, 1), 'empty');
  assert.equal(SHL.validateHotScript(src.slice(0, -1), meta, 1), 'size_mismatch');
  const other = fakeRemote('1.6.1');
  assert.equal(SHL.validateHotScript(other, Object.assign({}, meta, { size: Buffer.byteLength(other) }), 1), 'version_mismatch');
  const p2 = src.replace('HOT_PROTOCOL = 1;', 'HOT_PROTOCOL = 2;');
  assert.equal(SHL.validateHotScript(p2, Object.assign({}, meta, { size: Buffer.byteLength(p2) }), 1), 'protocol_mismatch');
  // 真实 sidebar.js 本身满足校验
  const real = { protocol: 1, version: BUNDLED_VERSION, size: Buffer.byteLength(SIDEBAR_SOURCE) };
  assert.equal(SHL.validateHotScript(SIDEBAR_SOURCE, real, 1), '');
});

test('hotCandidate only picks an enabled, matching, newer cache', () => {
  const src = fakeRemote('9.0.0');
  const store = hotStoreFor(src, '9.0.0');
  const base = { enabled: true, server: HOT_SERVER, bundledVersion: '1.5.0', protocol: 1 };
  assert.equal(SHL.hotCandidate(store, base).entry, store);
  assert.equal(SHL.hotCandidate(store, Object.assign({}, base, { enabled: false })).reason, 'disabled');
  assert.equal(SHL.hotCandidate(null, base).reason, 'no_cache');
  assert.equal(SHL.hotCandidate(store, Object.assign({}, base, { server: 'https://other.example.test' })).reason, 'server_changed');
  assert.equal(SHL.hotCandidate(store, Object.assign({}, base, { protocol: 2 })).reason, 'protocol');
  assert.equal(SHL.hotCandidate(store, Object.assign({}, base, { bundledVersion: '9.0.0' })).reason, 'not_newer');
  const failed = SHL.markHotFailed(store, 'TypeError', 5);
  assert.deepEqual(failed, { server: HOT_SERVER, failed: { version: '9.0.0', reason: 'TypeError', at: 5 } });
  assert.equal(SHL.hotCandidate(failed, base).reason, 'failed_before');
});

test('hotStoreEntry normalizes server and keeps the source', () => {
  const entry = SHL.hotStoreEntry(HOT_SERVER + '/', { version: '1.6.0', size: 3 }, 'abc', 1, 42);
  assert.deepEqual(entry, { server: HOT_SERVER, version: '1.6.0', protocol: 1, size: 3, fetchedAt: 42, source: 'abc' });
});

test('evaluateHotScript defines the real sidebar.js without booting it', () => {
  const win = {};
  const exp = SHL.evaluateHotScript(SIDEBAR_SOURCE, win, {});
  assert.equal(exp.version, BUNDLED_VERSION);
  assert.equal(exp.protocol, 1);
  assert.equal(typeof exp.boot, 'function');
  assert.equal(win.__STICKERHUB_LARK__, undefined);
  assert.equal('__STICKERHUB_LARK_HOT__' in win, false);
});

test('evaluateHotScript rejects scripts that do not export the boot entry', () => {
  const win = { __STICKERHUB_LARK_HOT__: 'keep' };
  assert.throws(() => SHL.evaluateHotScript('var x = 1;', win, {}), /未按约定导出/);
  assert.equal(win.__STICKERHUB_LARK_HOT__, 'keep');
  assert.throws(() => SHL.evaluateHotScript('throw new TypeError("boom")', {}, {}), TypeError);
});

test('hotStatusText describes the running source', () => {
  assert.match(SHL.hotStatusText({ source: 'remote', running: '1.6.0', bundled: '1.5.0' }), /热更新版本 v1\.6\.0.*内置 v1\.5\.0/);
  assert.match(SHL.hotStatusText({ source: 'fallback', bundled: '1.5.0' }), /回退内置版本 v1\.5\.0/);
  assert.match(SHL.hotStatusText({ source: 'bundled', bundled: '1.5.0' }), /内置版本 v1\.5\.0/);
});

// Loader 端到端：fake window / document；内置版本用替身 boot 记录调用（真实 UI 需要完整 DOM）
function loaderEnv(storage, opts) {
  const listeners = [];
  const ready = !opts || opts.ready !== false;
  const doc = {
    body: ready ? {} : null,
    head: ready ? {} : null,
    addEventListener: (type, fn) => listeners.push({ type, fn }),
  };
  const win = { localStorage: memoryStorage(storage) };
  const bundled = [];
  const bundledBoot = (w, d, c) => { bundled.push(c); w.__STICKERHUB_LARK__ = { version: BUNDLED_VERSION }; };
  return { win, doc, listeners, bundled, bundledBoot };
}

function hotStorage(store, settings) {
  const out = { [SHL.STORAGE_KEYS.settings]: JSON.stringify(settings || { server: HOT_SERVER }) };
  if (store) out[SHL.STORAGE_KEYS.hot] = JSON.stringify(store);
  return out;
}

function quietly(fn) {
  const origError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  try { fn(); } finally { console.error = origError; }
  return errors;
}

test('loader boots the bundled version when nothing is cached', () => {
  const env = loaderEnv(hotStorage(null));
  SHL.stickerhubLarkLoad(env.win, env.doc, env.bundledBoot);
  assert.equal(env.bundled.length, 1);
  assert.equal(env.win.__STICKERHUB_LARK_LOADER__.source, 'bundled');
  assert.equal(env.win.__STICKERHUB_LARK_LOADER__.reason, 'no_cache');
});

test('loader without a bundledBoot override boots the real bundled sidebar', () => {
  // DOM 未就绪：只登记 DOMContentLoaded，不操作 DOM
  const env = loaderEnv(hotStorage(null), { ready: false });
  SHL.stickerhubLarkMain(env.win, env.doc);
  assert.equal(env.win.__STICKERHUB_LARK__, undefined);
  assert.deepEqual(env.listeners.map((l) => l.type), ['DOMContentLoaded']);
});

test('loader runs a newer cached version and passes the bundled config', () => {
  const src = fakeRemote('99.0.0');
  const env = loaderEnv(hotStorage(hotStoreFor(src, '99.0.0')));
  SHL.stickerhubLarkLoad(env.win, env.doc, env.bundledBoot);
  const { win, doc } = env;
  assert.equal(env.bundled.length, 0);
  assert.equal(win.__STICKERHUB_LARK__.version, '99.0.0');
  assert.equal(win.__STICKERHUB_LARK__.doc, doc);
  assert.deepEqual(win.__STICKERHUB_LARK__.config, {});
  assert.equal(win.__STICKERHUB_LARK_LOADER__.source, 'remote');
  assert.equal(win.__STICKERHUB_LARK_LOADER__.running, '99.0.0');
  assert.equal(win.__STICKERHUB_LARK_LOADER__.bundled, BUNDLED_VERSION);
});

test('loader waits for DOM ready before choosing and booting a version', () => {
  const src = fakeRemote('99.0.0');
  const env = loaderEnv(hotStorage(hotStoreFor(src, '99.0.0')), { ready: false });
  SHL.stickerhubLarkLoad(env.win, env.doc, env.bundledBoot);
  assert.equal(env.win.__STICKERHUB_LARK__, undefined);
  assert.equal(env.win.__STICKERHUB_LARK_LOADER__, undefined);
  assert.equal(env.listeners.length, 1);
  env.doc.body = {};
  env.doc.head = {};
  env.listeners[0].fn();
  assert.equal(env.win.__STICKERHUB_LARK__.version, '99.0.0');
  assert.equal(env.win.__STICKERHUB_LARK_LOADER__.source, 'remote');
});

test('loader ignores the cache when hot update is off (safe mode)', () => {
  const src = fakeRemote('99.0.0');
  const env = loaderEnv(hotStorage(hotStoreFor(src, '99.0.0'), { server: HOT_SERVER, hotUpdate: false }));
  SHL.stickerhubLarkLoad(env.win, env.doc, env.bundledBoot);
  assert.equal(env.bundled.length, 1);
  assert.equal(env.win.__STICKERHUB_LARK_LOADER__.reason, 'disabled');
});

test('loader falls back to bundled and marks the version failed when the cache throws', () => {
  const src = fakeRemote('99.0.0', 'throw new TypeError("broken");');
  const env = loaderEnv(hotStorage(hotStoreFor(src, '99.0.0')));
  const errors = quietly(() => SHL.stickerhubLarkLoad(env.win, env.doc, env.bundledBoot));
  const { win } = env;
  assert.equal(env.bundled.length, 1);
  assert.equal(win.__STICKERHUB_LARK_LOADER__.source, 'fallback');
  assert.equal(win.__STICKERHUB_LARK_LOADER__.error, 'TypeError');
  assert.equal(errors.length, 1);
  const stored = JSON.parse(win.localStorage.getItem(SHL.STORAGE_KEYS.hot));
  assert.equal(stored.source, undefined);
  assert.equal(stored.failed.version, '99.0.0');
  assert.equal(stored.failed.reason, 'TypeError');
});

test('loader falls back when the cached script boots nothing or reports another version', () => {
  const silent = [
    "var STICKERHUB_LARK_VERSION = '99.0.0';", 'var STICKERHUB_LARK_HOT_PROTOCOL = 1;',
    "window.__STICKERHUB_LARK_HOT__.exported = { protocol: 1, version: '99.0.0', boot: function () {} };",
  ].join('\n');
  for (const src of [silent, fakeRemote('98.0.0')]) {
    const env = loaderEnv(hotStorage(hotStoreFor(src, '99.0.0')));
    quietly(() => SHL.stickerhubLarkLoad(env.win, env.doc, env.bundledBoot));
    assert.equal(env.bundled.length, 1);
    assert.equal(env.win.__STICKERHUB_LARK_LOADER__.source, 'fallback');
  }
});

test('loader falls back when the real cached sidebar fails during its first mount', () => {
  // 真实脚本改成更高版本当作缓存：DOM 已就绪但挂载时 appendChild 不可用，首次挂载抛错应回退并记失败
  const src = SIDEBAR_SOURCE.replace(
    `var STICKERHUB_LARK_VERSION = '${BUNDLED_VERSION}';`, "var STICKERHUB_LARK_VERSION = '99.0.0';",
  );
  const env = loaderEnv(hotStorage(hotStoreFor(src, '99.0.0')));
  env.doc.createElement = () => { throw new TypeError('mount failed'); };
  const errors = quietly(() => SHL.stickerhubLarkLoad(env.win, env.doc, env.bundledBoot));
  assert.equal(errors.length, 1);
  assert.equal(env.bundled.length, 1);
  assert.equal(env.win.__STICKERHUB_LARK__.version, BUNDLED_VERSION);
  assert.equal(env.win.__STICKERHUB_LARK_LOADER__.source, 'fallback');
  assert.equal(JSON.parse(env.win.localStorage.getItem(SHL.STORAGE_KEYS.hot)).failed.version, '99.0.0');
  // 重开飞书：不再执行失败的版本
  const again = loaderEnv(Object.fromEntries(env.win.localStorage.data));
  SHL.stickerhubLarkLoad(again.win, again.doc, again.bundledBoot);
  assert.equal(again.win.__STICKERHUB_LARK_LOADER__.reason, 'failed_before');
});

// 写入超过 limit 字符时抛 QuotaExceededError 的 localStorage 替身
function quotaStorage(initial, limit) {
  const st = memoryStorage(initial);
  const used = () => [...st.data.values()].reduce((n, v) => n + v.length, 0);
  const set = st.setItem;
  st.setItem = (k, v) => {
    const prev = st.data.has(k) ? st.data.get(k).length : 0;
    if (used() - prev + String(v).length > limit) {
      const err = new Error('quota');
      err.name = 'QuotaExceededError';
      throw err;
    }
    set(k, v);
  };
  return st;
}

test('persistSettings writes settings and frees the hot cache when storage is full', () => {
  const plain = memoryStorage();
  assert.deepEqual(SHL.persistSettings(plain, { hotUpdate: false }), { ok: true, clearedHot: false });
  assert.deepEqual(JSON.parse(plain.getItem(SHL.STORAGE_KEYS.settings)), { hotUpdate: false });

  const full = quotaStorage({ [SHL.STORAGE_KEYS.hot]: 'x'.repeat(1000) }, 1010);
  assert.deepEqual(SHL.persistSettings(full, { server: HOT_SERVER, hotUpdate: false }), { ok: true, clearedHot: true });
  assert.equal(full.getItem(SHL.STORAGE_KEYS.hot), null);
  assert.equal(JSON.parse(full.getItem(SHL.STORAGE_KEYS.settings)).hotUpdate, false);

  // 没有可释放的热更新缓存：如实返回失败
  const stuck = quotaStorage({ other: 'x'.repeat(1000) }, 1010);
  assert.deepEqual(SHL.persistSettings(stuck, { server: HOT_SERVER }), { ok: false, clearedHot: false });
  assert.equal(stuck.getItem(SHL.STORAGE_KEYS.settings), null);
});

test('hotRefreshMode keeps the settings form intact after a background download', () => {
  assert.equal(SHL.hotRefreshMode('settings'), 'hot_only');
  assert.equal(SHL.hotRefreshMode('grid'), 'render');
});

test('hot update requests refuse redirects so they never leave the configured server', () => {
  const start = SIDEBAR_SOURCE.indexOf('  function hotFetch(url) {');
  const body = SIDEBAR_SOURCE.slice(start, SIDEBAR_SOURCE.indexOf('\n  }\n', start));
  assert.ok(start > 0);
  assert.match(body, /redirect: 'error'/);
  // 元信息与脚本都经 hotFetch 请求
  const check = SIDEBAR_SOURCE.slice(SIDEBAR_SOURCE.indexOf('  function checkHotUpdate('));
  assert.match(check, /hotFetch\(SHL\.hotMetaUrl\(server\)\)/);
  assert.match(check, /hotFetch\(SHL\.hotScriptUrl\(server, meta\.version\)\)/);
});

// ---------------------------------------------------------------- 浏览器一键登录（Device Flow）
// 以下后端地址、确认码与令牌均为虚构测试数据

const DEVICE_SERVER = 'https://sticker.example.com';

test('deviceUrls only builds endpoints for a valid server', () => {
  assert.deepEqual(SHL.deviceUrls(DEVICE_SERVER + '/'), {
    start: DEVICE_SERVER + '/api/auth/device/start',
    poll: DEVICE_SERVER + '/api/auth/device/poll',
    me: DEVICE_SERVER + '/api/sync/me',
    logout: DEVICE_SERVER + '/api/sync/token',
  });
  assert.equal(SHL.deviceUrls('javascript:alert(1)'), null);
  assert.equal(SHL.deviceUrls(''), null);
});

test('parseDeviceStart validates codes and never puts the device code into the URL', () => {
  const ok = SHL.parseDeviceStart({
    device_code: 'dev_fake_code', user_code: 'abcd-efgh', expires_in: 300, interval: 5,
    verification_uri_complete: 'https://console.example.com/#/device?code=ABCD-EFGH',
  }, DEVICE_SERVER);
  assert.deepEqual(ok, {
    deviceCode: 'dev_fake_code', userCode: 'ABCD-EFGH',
    verifyUrl: 'https://console.example.com/#/device?code=ABCD-EFGH', interval: 5, expiresIn: 300,
  });
  // 后端返回的地址不合法或含设备码时改用本机配置拼出
  const local = SHL.parseDeviceStart({
    device_code: 'dev_fake_code', user_code: 'ABCD-EFGH', verification_uri_complete: 'javascript:x',
  }, DEVICE_SERVER);
  assert.equal(local.verifyUrl, DEVICE_SERVER + '/#/device?code=ABCD-EFGH');
  assert.equal(local.interval, 5);
  const leaky = SHL.parseDeviceStart({
    device_code: 'dev_fake_code', user_code: 'ABCD-EFGH',
    verification_uri_complete: DEVICE_SERVER + '/#/device?d=dev_fake_code',
  }, DEVICE_SERVER);
  assert.equal(leaky.verifyUrl.indexOf('dev_fake_code'), -1);
  assert.equal(SHL.parseDeviceStart({ device_code: 'x', user_code: 'ABC' }, DEVICE_SERVER), null);
  assert.equal(SHL.parseDeviceStart({ user_code: 'ABCD-EFGH' }, DEVICE_SERVER), null);
  assert.equal(SHL.parseDeviceStart(null, DEVICE_SERVER), null);
  assert.equal(SHL.parseDeviceStart({ device_code: 'x', user_code: 'ABCD-EFGH', interval: 999 }, DEVICE_SERVER).interval, 60);
});

test('parseDevicePoll and nextPollInterval', () => {
  assert.deepEqual(SHL.parseDevicePoll({ status: 'pending' }), { status: 'pending' });
  assert.deepEqual(SHL.parseDevicePoll({
    status: 'approved', sync_token: ' shst_fake ', device: { label: '办公室 Mac' },
  }), { status: 'approved', token: 'shst_fake', label: '办公室 Mac' });
  assert.deepEqual(SHL.parseDevicePoll({ status: 'approved', sync_token: 'other' }), { status: 'error' });
  assert.deepEqual(SHL.parseDevicePoll({ status: 'weird' }), { status: 'error' });
  assert.deepEqual(SHL.parseDevicePoll(null), { status: 'error' });
  assert.equal(SHL.nextPollInterval(5, 'pending'), 5);
  assert.equal(SHL.nextPollInterval(5, 'slow_down'), 10);
  assert.equal(SHL.nextPollInterval(58, 'slow_down'), 60);
  assert.equal(SHL.nextPollInterval(0, 'pending'), 5);
});

function deviceHarness(responses) {
  const calls = [];
  const timers = [];
  const states = [];
  const opened = [];
  const successes = [];
  let nowMs = 1_000_000;
  const queue = responses.slice();
  const h = {
    calls, timers, states, opened, successes,
    advance(ms) { nowMs += ms; },
    flow: SHL.createDeviceLogin({
      fetch: (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        const next = queue.shift();
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve({ status: next.status || 200, json: () => Promise.resolve(next.json) });
      },
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
      now: () => nowMs,
      openUrl: (url) => opened.push(url),
      onChange: (s) => states.push(s.phase),
      onSuccess: (r) => successes.push(r),
    }),
    async fire() {
      const t = timers.shift();
      t.fn();
      await new Promise((r) => setImmediate(r));
      return t.ms;
    },
  };
  return h;
}

const START_OK = {
  json: {
    device_code: 'dev_fake_code', user_code: 'ABCD-EFGH', expires_in: 300, interval: 5,
    verification_uri_complete: DEVICE_SERVER + '/#/device?code=ABCD-EFGH',
  },
};

test('device login polls until approved, opens the browser once and hands over the token', async () => {
  const h = deviceHarness([
    START_OK,
    { json: { status: 'pending' } },
    { json: { status: 'slow_down' } },
    { status: 429, json: { detail: '请求过于频繁' } },
    new Error('network'),
    { json: { status: 'approved', sync_token: 'shst_fake_token', device: { label: '飞书侧边栏 · macOS' } } },
  ]);
  await h.flow.start(DEVICE_SERVER + '/');
  assert.equal(h.flow.state().phase, 'waiting');
  assert.equal(h.flow.state().userCode, 'ABCD-EFGH');
  assert.deepEqual(h.opened, [DEVICE_SERVER + '/#/device?code=ABCD-EFGH']);
  const start = h.calls[0];
  assert.equal(start.url, DEVICE_SERVER + '/api/auth/device/start');
  assert.equal(start.init.method, 'POST');
  assert.equal(start.init.credentials, 'omit');
  assert.deepEqual(start.body, { client_label: SHL.DEVICE_CLIENT_LABEL });

  assert.equal(await h.fire(), 5000); // pending
  assert.equal(await h.fire(), 5000); // slow_down → 10s
  assert.equal(await h.fire(), 10000); // 429 → 15s
  assert.equal(await h.fire(), 15000); // network error → keep 15s
  assert.equal(await h.fire(), 15000); // approved
  assert.deepEqual(h.calls.slice(1).map((c) => c.body), Array(5).fill({ device_code: 'dev_fake_code' }));
  assert.ok(h.calls.slice(1).every((c) => c.url === DEVICE_SERVER + '/api/auth/device/poll'));
  assert.deepEqual(h.successes, [{ server: DEVICE_SERVER, token: 'shst_fake_token', label: '飞书侧边栏 · macOS' }]);
  assert.equal(h.flow.state().phase, 'success');
  assert.equal(h.timers.length, 0);
});

test('device login stops on denied, expired, server errors and local expiry', async () => {
  const denied = deviceHarness([START_OK, { json: { status: 'denied' } }]);
  await denied.flow.start(DEVICE_SERVER);
  await denied.fire();
  assert.equal(denied.flow.state().phase, 'denied');
  assert.equal(denied.timers.length, 0);

  const expired = deviceHarness([START_OK, { json: { status: 'expired' } }]);
  await expired.flow.start(DEVICE_SERVER);
  await expired.fire();
  assert.equal(expired.flow.state().phase, 'expired');

  const capped = deviceHarness([START_OK, { status: 400, json: { detail: '每个账号最多保留 20 台设备' } }]);
  await capped.flow.start(DEVICE_SERVER);
  await capped.fire();
  assert.equal(capped.flow.state().phase, 'error');
  assert.match(capped.flow.state().message, /20 台设备/);

  const local = deviceHarness([START_OK]);
  await local.flow.start(DEVICE_SERVER);
  local.advance(301 * 1000);
  await local.fire();
  assert.equal(local.flow.state().phase, 'expired');
  assert.equal(local.calls.length, 1); // 过期后不再轮询

  const old = deviceHarness([{ status: 404, json: { detail: 'Not Found' } }]);
  await old.flow.start(DEVICE_SERVER);
  assert.equal(old.flow.state().phase, 'error');
  assert.match(old.flow.state().message, /暂不支持浏览器一键登录/);
  assert.deepEqual(old.opened, []);

  const bad = deviceHarness([]);
  await bad.flow.start('not a url');
  assert.equal(bad.flow.state().phase, 'error');
  assert.equal(bad.calls.length, 0);
});

test('cancelled or restarted device login ignores stale responses', async () => {
  const h = deviceHarness([
    START_OK,
    { json: { status: 'approved', sync_token: 'shst_stale', device: {} } },
  ]);
  await h.flow.start(DEVICE_SERVER);
  const pending = h.timers.shift();
  h.flow.cancel();
  assert.equal(h.flow.state().phase, 'idle');
  pending.fn();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.successes, []);
  assert.equal(h.calls.length, 1); // 取消后不再发起轮询
});

test('device login survives a browser that refuses to open', async () => {
  const h = deviceHarness([START_OK]);
  const flow = SHL.createDeviceLogin({
    fetch: () => Promise.resolve({ status: 200, json: () => Promise.resolve(START_OK.json) }),
    setTimeout: () => 1, clearTimeout: () => {}, now: () => 0,
    openUrl: () => { throw new Error('blocked'); },
    onChange: () => {}, onSuccess: () => {},
  });
  await flow.start(DEVICE_SERVER);
  assert.equal(flow.state().phase, 'waiting');
  assert.equal(flow.state().verifyUrl, DEVICE_SERVER + '/#/device?code=ABCD-EFGH');
  assert.equal(h.calls.length, 0);
});

test('settings wire browser one-click login with open/copy fallbacks and keep manual token as advanced', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const body = (name) => new RegExp('function ' + name + '\\([^)]*\\) \\{([\\s\\S]*?)\\n {2}\\}').exec(js)[1];
  const settings = body('renderSettings');
  assert.ok(settings.includes('paintLogin()') && settings.includes('高级：手动填写 Sync Token'));
  const paint = body('paintLogin');
  assert.ok(paint.includes("'浏览器一键登录'"));
  // 兜底：<a target=_blank> 打开授权页、复制链接、取消
  assert.ok(/el\('a', \{[^}]*href: st\.verifyUrl, target: '_blank', rel: 'noopener noreferrer'/.test(paint));
  assert.ok(paint.includes('copyLink(st.verifyUrl') && paint.includes('deviceLogin().cancel()'));
  assert.ok(body('openExternal').includes("win.open(url, '_blank', 'noopener,noreferrer')"));
  // 设置变更全部经 createLoginController：登录发起时不改设置，手动保存与退出登录先作废进行中的流程
  const flow = body('deviceLogin');
  assert.ok(flow.includes('SHL.createLoginController(') && flow.includes('applySettings: applySettings'));
  assert.ok(flow.includes('revoke: revokeOwnToken') && flow.includes('syncPacks(true)'));
  assert.ok(!body('startLogin').includes('applySettings('));
  assert.ok(body('logout').includes('deviceLogin().logout()'));
  assert.ok(settings.includes('deviceLogin().saveManual('));
  assert.ok(body('revokeOwnToken').includes("method: 'DELETE'"));
});


// 用真实的 createLoginController + createDeviceLogin，替换掉网络与定时器，模拟设置页的操作顺序
function loginHarness(initial, pollResponses) {
  const settingsLog = [];
  const revoked = [];
  const timers = [];
  let loggedIn = 0;
  let settings = { ...initial };
  const queue = [START_OK, ...pollResponses];
  const ctrl = SHL.createLoginController({
    flow: {
      fetch: () => {
        const next = queue.shift();
        return Promise.resolve({ status: next.status || 200, json: () => Promise.resolve(next.json) });
      },
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
      now: () => 0,
      openUrl: () => {},
      onChange: () => {},
    },
    getSettings: () => settings,
    applySettings: (next) => { settings = next; settingsLog.push(next); },
    revoke: (server, token) => revoked.push([server, token]),
    onLoggedIn: () => { loggedIn++; },
  });
  return {
    ctrl, revoked, timers, settingsLog,
    settings: () => settings,
    loggedIn: () => loggedIn,
    async firePending() {
      // 定时器触发后，允许 fetch / json 的 Promise 链走完
      timers.shift()();
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    },
  };
}

const OLD_SERVER = 'https://old.example.com';
const LOGGED_IN_OLD = { server: OLD_SERVER, token: 'shst_old_fake', deviceLabel: '旧设备', closeAfterSend: false };
const APPROVED = { json: { status: 'approved', sync_token: 'shst_new_fake', device: { label: '飞书侧边栏 · macOS' } } };

test('starting login against another server keeps current settings until approval; cancel / deny / expire keep them', async () => {
  for (const outcome of ['cancel', 'denied', 'expired', 'error']) {
    const h = loginHarness(LOGGED_IN_OLD, outcome === 'cancel' ? [] : [
      outcome === 'error' ? { status: 400, json: { detail: '设备已满' } } : { json: { status: outcome } },
    ]);
    await h.ctrl.start(DEVICE_SERVER);
    assert.equal(h.ctrl.flow.state().phase, 'waiting');
    assert.deepEqual(h.settingsLog, [], outcome); // 发起登录不改设置
    if (outcome === 'cancel') h.ctrl.cancel(); else await h.firePending();
    assert.deepEqual(h.settings(), LOGGED_IN_OLD, outcome);
    assert.deepEqual(h.revoked, [], outcome);
    assert.equal(h.loggedIn(), 0, outcome);
  }
});

test('approval switches server and token together and does not revoke the token of another server', async () => {
  const h = loginHarness(LOGGED_IN_OLD, [APPROVED]);
  await h.ctrl.start(DEVICE_SERVER);
  await h.firePending();
  assert.deepEqual(h.settings(), {
    server: DEVICE_SERVER, token: 'shst_new_fake', deviceLabel: '飞书侧边栏 · macOS', closeAfterSend: false,
  });
  assert.deepEqual(h.revoked, []);
  assert.equal(h.loggedIn(), 1);
});

test('re-login on the same server revokes only this device\'s previous token', async () => {
  const h = loginHarness({ ...LOGGED_IN_OLD, server: DEVICE_SERVER }, [APPROVED]);
  await h.ctrl.start(DEVICE_SERVER);
  await h.firePending();
  assert.deepEqual(h.revoked, [[DEVICE_SERVER, 'shst_old_fake']]);
  assert.equal(h.settings().token, 'shst_new_fake');
});

test('manual save during a pending login invalidates it: a late approval neither overwrites nor revokes the saved token', async () => {
  const h = loginHarness({ server: DEVICE_SERVER, token: '' }, [APPROVED]);
  await h.ctrl.start(DEVICE_SERVER);
  const manual = { server: DEVICE_SERVER, token: 'shst_manual_fake', closeAfterSend: true, deviceLabel: '' };
  h.ctrl.saveManual(manual);
  assert.equal(h.ctrl.flow.state().phase, 'idle');
  // 已排队的轮询回调仍然触发：流程已作废，不再请求，也不改设置
  h.timers.shift()();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.settings(), manual);
  assert.deepEqual(h.revoked, []);
  assert.equal(h.loggedIn(), 0);
});

test('logout cancels a pending login and revokes the current token', async () => {
  const h = loginHarness({ ...LOGGED_IN_OLD, server: DEVICE_SERVER }, [APPROVED]);
  await h.ctrl.start(DEVICE_SERVER);
  h.ctrl.logout();
  assert.deepEqual(h.revoked, [[DEVICE_SERVER, 'shst_old_fake']]);
  assert.deepEqual(h.settings(), { server: DEVICE_SERVER, token: '', deviceLabel: '', closeAfterSend: false });
  h.timers.shift()();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(h.settings().token, '');
  assert.equal(h.loggedIn(), 0);
});

test('login success keeps other local settings such as the hot update switch', async () => {
  const h = loginHarness({ ...LOGGED_IN_OLD, server: DEVICE_SERVER, hotUpdate: false }, [APPROVED]);
  await h.ctrl.start(DEVICE_SERVER);
  await h.firePending();
  assert.equal(h.settings().hotUpdate, false);
  assert.equal(h.settings().token, 'shst_new_fake');
  assert.equal(h.loggedIn(), 1);
});

test('login is not reported as done when settings cannot be persisted', async () => {
  let applied = 0;
  let loggedIn = 0;
  const queue = [START_OK, APPROVED];
  const timers = [];
  const ctrl = SHL.createLoginController({
    flow: {
      fetch: () => {
        const next = queue.shift();
        return Promise.resolve({ status: 200, json: () => Promise.resolve(next.json) });
      },
      setTimeout: (fn) => { timers.push(fn); return 1; },
      clearTimeout: () => {}, now: () => 0, openUrl: () => {}, onChange: () => {},
    },
    getSettings: () => ({ server: DEVICE_SERVER, token: '' }),
    applySettings: () => { applied++; return { ok: false, clearedHot: false }; },
    revoke: () => {},
    onLoggedIn: () => { loggedIn++; },
  });
  await ctrl.start(DEVICE_SERVER);
  timers.shift()();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(applied, 1);
  assert.equal(loggedIn, 0);
  assert.deepEqual(ctrl.saveManual({ server: DEVICE_SERVER, token: 'x' }), { ok: false, clearedHot: false });
});

test('all settings writes go through applySettings, which persists via persistSettings', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const apply = /function applySettings\(next\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(apply.includes('SHL.persistSettings(win.localStorage, next)') && apply.includes('return stored;'));
  assert.ok(!/save\(LS_SETTINGS/.test(js));
});

// 记录 applySettings / revoke 的调用顺序；persistOk 控制本机写入是否成功
function orderedLoginHarness(initial, persistOk) {
  const log = [];
  const timers = [];
  let loggedIn = 0;
  let settings = { ...initial };
  const queue = [START_OK, APPROVED];
  const ctrl = SHL.createLoginController({
    flow: {
      fetch: () => {
        const next = queue.shift();
        return Promise.resolve({ status: 200, json: () => Promise.resolve(next.json) });
      },
      setTimeout: (fn) => { timers.push(fn); return 1; },
      clearTimeout: () => {}, now: () => 0, openUrl: () => {}, onChange: () => {},
    },
    getSettings: () => settings,
    applySettings: (next) => {
      log.push(['apply', next.token]);
      if (!persistOk) return { ok: false, clearedHot: false };
      settings = next;
      return { ok: true, clearedHot: false };
    },
    revoke: (server, token) => log.push(['revoke', server, token]),
    onLoggedIn: () => { loggedIn++; },
  });
  return {
    ctrl, log,
    settings: () => settings,
    loggedIn: () => loggedIn,
    async approve() {
      await ctrl.start(DEVICE_SERVER);
      timers.shift()();
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    },
  };
}

const LOGGED_IN_SAME = { ...LOGGED_IN_OLD, server: DEVICE_SERVER };

test('same-server re-login revokes the old token only after the new settings are saved', async () => {
  const h = orderedLoginHarness(LOGGED_IN_SAME, true);
  await h.approve();
  assert.deepEqual(h.log, [['apply', 'shst_new_fake'], ['revoke', DEVICE_SERVER, 'shst_old_fake']]);
  assert.equal(h.settings().token, 'shst_new_fake');
  assert.equal(h.ctrl.flow.state().phase, 'success');
  assert.equal(h.loggedIn(), 1);
});

test('re-login whose settings cannot be saved keeps the old login, revokes only the unsaved new token and fails', async () => {
  const h = orderedLoginHarness(LOGGED_IN_SAME, false);
  await h.approve();
  assert.deepEqual(h.log, [['apply', 'shst_new_fake'], ['revoke', DEVICE_SERVER, 'shst_new_fake']]);
  assert.deepEqual(h.settings(), LOGGED_IN_SAME); // 旧登录原样保留，旧令牌未被吊销
  const st = h.ctrl.flow.state();
  assert.equal(st.phase, 'error');
  assert.match(st.message, /保存失败[\s\S]*原登录状态保持不变/);
  assert.equal(h.loggedIn(), 0);
});

test('logout revokes the token only after local settings are cleared', () => {
  const h = orderedLoginHarness(LOGGED_IN_SAME, true);
  assert.deepEqual(h.ctrl.logout(), { ok: true, clearedHot: false });
  assert.deepEqual(h.log, [['apply', ''], ['revoke', DEVICE_SERVER, 'shst_old_fake']]);
  assert.equal(h.settings().token, '');
  assert.equal(h.settings().deviceLabel, '');
});

test('logout that cannot clear local settings revokes nothing, keeps the login and reports failure for retry', () => {
  const h = orderedLoginHarness(LOGGED_IN_SAME, false);
  assert.deepEqual(h.ctrl.logout(), { ok: false, clearedHot: false });
  assert.deepEqual(h.log, [['apply', '']]);
  assert.deepEqual(h.settings(), LOGGED_IN_SAME);
  // 重试时写入恢复正常即可完成退出
  const retry = orderedLoginHarness(h.settings(), true);
  assert.equal(retry.ctrl.logout().ok, true);
  assert.deepEqual(retry.log, [['apply', ''], ['revoke', DEVICE_SERVER, 'shst_old_fake']]);
});

test('settings logout button only reports success after the controller cleared local state', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const body = /function logout\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  const failAt = body.indexOf('stored.ok === false');
  const okAt = body.indexOf("toast('已退出登录'");
  assert.ok(failAt !== -1 && okAt > failAt);
  assert.match(body, /退出登录失败[\s\S]*请清理后重试/);
});

// ---- 一键上传诊断：脱敏载荷（以下令牌、地址与 key 均为虚构） ----

test('redactText removes sync tokens, bearer, cookies and given secrets but keeps other urls', () => {
  const token = 'shst_FAKEtoken1234567890';
  const out = SHL.redactText(
    `t=${token} Authorization: Bearer fakeBearer123456 cookie: sid=fake; x=1\n` +
      'see https://sticker.example.com/api/media/1?u=1&sig=fake end https://sticker.example.com ' +
      'img lark-fictional://res/img_v3_fictional?image_size=default&sticker_format=.webp',
    [token, 'https://sticker.example.com'],
  );
  assert.ok(!out.includes('FAKEtoken') && !out.includes('fakeBearer123456'));
  assert.ok(!out.includes('sid=fake'));
  // 图片地址原样保留（诊断只进自己的后端）
  assert.ok(out.includes('lark-fictional://res/img_v3_fictional?image_size=default&sticker_format=.webp'));
  assert.ok(!out.includes('sticker.example.com'));
  assert.ok(out.includes('[REDACTED]'));
  // 短于 8 位的「秘密」不按原文替换，避免误伤
  assert.equal(SHL.redactText('abc', ['abc']), 'abc');
});

test('buildDiagnosticUpload keeps only allowed sections and a numeric console summary', () => {
  const token = 'shst_FAKEtoken1234567890';
  const chat = '虚构聊天正文：明天下午三点在会议室见';
  const runner = SHL.createConsoleRunner({ FunctionCtor: Function, maxLines: 3 });
  runner.console.log(chat);
  runner.console.warn('warn ' + chat);
  runner.console.error(token);
  runner.console.info('latest ' + chat); // 超过 maxLines，最早一行被丢弃
  const report = {
    version: '1.7.2',
    runtimeProbe: { nested: [{ note: `x ${token}` }], n: 3, flag: true },
    consoleText: chat, // 白名单外的分区一律丢弃
    messages: [{ text: chat }],
  };
  const p = SHL.buildDiagnosticUpload({
    report, consoleLines: runner.lines(), consoleDropped: runner.dropped(), version: '1.7.2', secrets: [token, ''],
  });
  assert.deepEqual(Object.keys(p.body.diagnostics).sort(), ['runtimeProbe', 'version']);
  assert.deepEqual(p.body.diagnostics.runtimeProbe, { nested: [{ note: 'x shst_[REDACTED]' }], n: 3, flag: true });
  assert.deepEqual(p.body.console, {
    lines: 3, dropped: 1, csp_blocked: false, input: 0, result: 0, info: 1, log: 0, warn: 1, error: 1,
  });
  const text = JSON.stringify(p.body);
  assert.ok(!text.includes(chat.slice(0, 8)) && !text.includes('FAKEtoken'));
  assert.equal(p.bytes, Buffer.byteLength(text));
  assert.equal(report.runtimeProbe.nested[0].note, `x ${token}`, '不修改原对象');
  assert.equal(SHL.buildDiagnosticUpload({ report, version: 'bad' }).body.sidebar_version, '');
});

test('summarizeConsole counts levels and flags CSP blocking without text', () => {
  const out = SHL.summarizeConsole([
    { level: 'input', text: '› 1' }, { level: 'result', text: '← 1' },
    { level: 'error', text: SHL.CONSOLE_CSP_HINT }, { level: 'weird', text: 'x' }, null,
  ], 'bad');
  assert.deepEqual(out, { lines: 4, dropped: 0, csp_blocked: true, input: 1, result: 1, info: 0, log: 0, warn: 0, error: 1 });
  assert.deepEqual(SHL.summarizeConsole(undefined, 0).lines, 0);
});

test('upload sections match the backend allowlist', () => {
  const fs = require('node:fs');
  const py = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'stickerhub', 'services', 'diagnostics.py'), 'utf8');
  const block = /ALLOWED_DIAGNOSTIC_SECTIONS = frozenset\(\s*\{([\s\S]*?)\}\s*\)/.exec(py)[1];
  const backend = [...block.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual([...SHL.DIAG_UPLOAD_SECTIONS].sort(), backend);
});

test('diagnosticsUrl and response parsers validate codes', () => {
  assert.equal(SHL.diagnosticsUrl('https://sticker.example.com/'), 'https://sticker.example.com/api/sync/diagnostics');
  assert.equal(SHL.diagnosticsUrl('https://sticker.example.com', 'abcd-efgh'),
    'https://sticker.example.com/api/sync/diagnostics/ABCD-EFGH');
  assert.equal(SHL.diagnosticsUrl('https://sticker.example.com', '../x'), '');
  assert.equal(SHL.diagnosticsUrl('not a url'), '');
  assert.deepEqual(SHL.parseDiagnosticUpload({ code: 'ABCD-EFGH', created_at: 10, expires_at: 20 }),
    { code: 'ABCD-EFGH', createdAt: 10, expiresAt: 20 });
  assert.throws(() => SHL.parseDiagnosticUpload({ code: '<b>' }));
  assert.deepEqual(SHL.parseDiagnosticList({ diagnostics: [
    { code: 'ABCD-EFGH', created_at: 1, size: 2048, sidebar_version: '1.7.2' }, { code: 'bad' }, null,
  ] }), [{ code: 'ABCD-EFGH', createdAt: 1, size: 2048, version: '1.7.2' }]);
});

// ---- 面板改版原生能力探测 ----

test('classifyFnName and classifyCommand map names to capabilities', () => {
  assert.deepEqual(SHL.classifyFnName('onDeleteSticker'), ['deleteFavorite']);
  assert.deepEqual(SHL.classifyFnName('removeFromCollection'), ['deleteFavorite']);
  assert.deepEqual(SHL.classifyFnName('handleAddToFavorite'), ['addFavorite']);
  assert.deepEqual(SHL.classifyFnName('fetchCustomStickers'), ['readFavorites']);
  assert.deepEqual(SHL.classifyFnName('loadStickerSets'), ['readFavorites', 'listStickerSets']);
  assert.deepEqual(SHL.classifyFnName('onClick'), []);
  assert.deepEqual(SHL.classifyCommand('PULL_USER_STICKERS'), ['readFavorites']);
  assert.deepEqual(SHL.classifyCommand('GET_STICKER_SETS'), ['listStickerSets']);
  assert.deepEqual(SHL.classifyCommand('DELETE_STICKERS'), ['deleteFavorite']);
  assert.deepEqual(SHL.classifyCommand('ADD_STICKERS'), ['addFavorite']);
});

function fakeFiber(tag, type, props, extra) {
  return Object.assign({ tag, type, memoizedProps: props, memoizedState: null, child: null, sibling: null }, extra || {});
}

function fakeCapabilityEnv() {
  const sticker = (k) => ({ imageSource: { source: { key: `img_v3_fake_${k}` }, urls: ['https://cdn.example.com/x?sig=1'] } });
  const FavoritePanel = function FavoritePanel() {};
  const StickerStore = function StickerStore() {};
  // 函数组件：hooks 里有收藏列表；props 上有删除入口
  const fav = fakeFiber(0, FavoritePanel, { onDeleteSticker() {}, onClick() {} }, {
    memoizedState: { memoizedState: { favoriteStickers: [sticker(1), sticker(2), sticker(3)] }, next: null },
  });
  // Provider：Redux 形态的 store，state 里有贴纸包列表（元素带贴纸数组）
  const state = { stickerSets: [{ stickerSetId: 's1', title: 'fake pack', cover: { key: 'img_v3_fake_cover' }, stickers: [sticker(9)] }] };
  const store = { getState: () => state, dispatch() {}, subscribe() {} };
  const provider = fakeFiber(10, { displayName: 'Provider' }, { store }, { sibling: fav });
  const host = fakeFiber(5, 'div', { className: 'x' }, { child: provider });
  const cls = fakeFiber(1, StickerStore, {}, { stateNode: { addStickerToCollection() {} }, sibling: host });
  const root = fakeFiber(3, null, null, { child: cls });
  const moduleFactory = function () {
    const CMD = '2110|sticker.v1.GetStickersRequest|sticker.v1.GetStickersResponse|1|GET_USER_STICKERS';
    const DEL = "'DELETE_USER_STICKERS'";
    return CMD + DEL;
  };
  const win = {
    webpackChunk_fake: [[[1], { 101: moduleFactory, 102: function () { return 'nothing'; } }]],
    LarkAPI: { sticker: { removeSticker() {}, openUrl() {} } },
    ShellAPI: {},
  };
  return { win, roots: [root], panelOpen: false };
}

test('probeNativeCapabilities reports entries for all four capabilities without values', () => {
  const env = fakeCapabilityEnv();
  const out = SHL.probeNativeCapabilities(env);
  const caps = out.capabilities;
  assert.equal(out.panelOpen, false);

  assert.equal(caps.readFavorites.status, 'available');
  const list = caps.readFavorites.entries.find((e) => e.kind === 'sticker_list');
  assert.equal(list.path, 'FavoritePanel.hook0.favoriteStickers');
  assert.equal(list.length, 3);
  assert.equal(list.hasKey, true);
  assert.equal(list.hasThumb, true);
  assert.ok(caps.readFavorites.entries.some((e) => e.kind === 'sdk_command' && e.path.endsWith('|GET_USER_STICKERS')));

  assert.equal(caps.deleteFavorite.status, 'entry_found');
  const delPaths = caps.deleteFavorite.entries.map((e) => `${e.kind}:${e.path}`);
  assert.ok(delPaths.includes('function:FavoritePanel.props.onDeleteSticker'));
  assert.ok(delPaths.includes('sdk_constant:DELETE_USER_STICKERS'));
  assert.ok(delPaths.includes('lark_api:LarkAPI.sticker.removeSticker'));

  assert.equal(caps.addFavorite.status, 'entry_found');
  assert.ok(caps.addFavorite.entries.some((e) => e.path === 'StickerStore.instance.addStickerToCollection'));

  assert.equal(caps.listStickerSets.status, 'available');
  const sets = caps.listStickerSets.entries.find((e) => e.kind === 'sticker_sets');
  assert.equal(sets.path, 'Provider.props.store.getState().stickerSets');
  assert.equal(sets.stickersField, 'stickers');
  assert.equal(sets.hasSetId, true);
  assert.equal(sets.complete, true);
  assert.deepEqual(out.scan.stores, [{ path: 'Provider.props.store', stateKeys: ['stickerSets'] }]);
  assert.equal(out.scan.modules.modules, 2);

  // 输出不含任何 key、URL 或文本取值
  const text = JSON.stringify(out);
  assert.ok(!text.includes('img_v3_fake'));
  assert.ok(!text.includes('cdn.example.com'));
  assert.ok(!text.includes('fake pack'));
});

function setsProbe(props) {
  const Comp = function Comp() {};
  return SHL.probeNativeCapabilities({ win: {}, roots: [fakeFiber(3, null, null, { child: fakeFiber(0, Comp, props) })] });
}
const fakeSticker = (k) => ({ image: { origin: { key: `img_v3_fake_${k}` }, thumbnail: { urls: ['https://cdn.example.com/t'] } } });

test('listStickerSets: a recent-stickers array alone is only a clue, not a capability', () => {
  const out = setsProbe({ recentStickers: [fakeSticker(1), fakeSticker(2)] });
  assert.equal(out.capabilities.listStickerSets.status, 'unavailable');
  assert.deepEqual(out.capabilities.listStickerSets.entries, []);
  assert.equal(out.capabilities.readFavorites.status, 'unavailable');
  assert.equal(out.scan.stickerListClues.length, 1);
  assert.equal(out.scan.stickerListClues[0].path, 'Comp.props.recentStickers');
  assert.equal(out.scan.stickerListClues[0].length, 2);
  assert.ok(!JSON.stringify(out).includes('img_v3_fake'));
});

test('listStickerSets: packs with missing name / cover / stickers are partial', () => {
  const noCover = setsProbe({ packs: [{ stickerSetId: 's1', title: 'fake pack', stickers: [fakeSticker(1)] }] });
  const e1 = noCover.capabilities.listStickerSets.entries[0];
  assert.equal(noCover.capabilities.listStickerSets.status, 'partial');
  assert.deepEqual([e1.hasSetId, e1.hasName, e1.hasCover, e1.hasStickers, e1.complete], [true, true, false, true, false]);

  const noStickers = setsProbe({ packs: [{ stickerSetId: 's1', name: 'fake pack', cover: 'https://cdn.example.com/c' }] });
  const e2 = noStickers.capabilities.listStickerSets.entries[0];
  assert.equal(noStickers.capabilities.listStickerSets.status, 'partial');
  assert.deepEqual([e2.hasName, e2.hasCover, e2.hasStickers, e2.stickersField], [true, true, false, '']);

  // 泛名 id + 名字但没有贴纸列表的对象数组（如消息、成员）不算贴纸包
  const members = setsProbe({ items: [{ id: 1, name: 'fake user', avatar: 'x' }] });
  assert.equal(members.capabilities.listStickerSets.status, 'unavailable');
  assert.ok(!JSON.stringify([noCover, noStickers]).includes('fake pack'));
  assert.ok(!JSON.stringify(noStickers).includes('cdn.example.com'));
});

test('listStickerSets: complete packs (id, name, cover, stickers) are available', () => {
  const out = setsProbe({
    stickerPacks: [{ id: 7, title: 'fake pack', cover: { key: 'img_v3_fake_cover' }, stickers: [fakeSticker(1)] }],
  });
  const e = out.capabilities.listStickerSets.entries[0];
  assert.equal(out.capabilities.listStickerSets.status, 'available');
  assert.equal(e.path, 'Comp.props.stickerPacks');
  assert.deepEqual([e.hasSetId, e.hasName, e.hasCover, e.hasStickers, e.complete], [true, true, true, true, true]);
  assert.deepEqual(e.fields, ['id', 'title', 'cover', 'stickers']);
  assert.ok(!JSON.stringify(out).includes('fake pack') && !JSON.stringify(out).includes('img_v3_fake'));
});

test('readFavorites: a favorites list without thumbnails is partial', () => {
  const out = setsProbe({ favoriteStickers: [{ imageSource: { source: { key: 'img_v3_fake_1' } } }] });
  assert.equal(out.capabilities.readFavorites.status, 'partial');
  assert.equal(out.capabilities.readFavorites.entries[0].hasThumb, false);
});

test('probeNativeCapabilities reports unavailable and never invokes found entries', () => {
  let called = 0;
  const Comp = function Comp() {};
  const root = fakeFiber(3, null, null, {
    child: fakeFiber(0, Comp, { onDeleteSticker() { called++; } }),
  });
  // getter 不执行
  Object.defineProperty(root.child.memoizedProps, 'removeFavoriteSticker', { get() { called++; return () => {}; }, enumerable: true });
  const out = SHL.probeNativeCapabilities({ win: {}, roots: [root] });
  assert.equal(called, 0);
  assert.equal(out.capabilities.readFavorites.status, 'unavailable');
  assert.equal(out.capabilities.addFavorite.status, 'unavailable');
  assert.equal(out.capabilities.listStickerSets.status, 'unavailable');
  assert.deepEqual(out.capabilities.deleteFavorite.entries, [{ kind: 'function', path: 'Comp.props.onDeleteSticker' }]);
  const empty = SHL.probeNativeCapabilities({ win: {}, roots: [] });
  assert.ok(Object.values(empty.capabilities).every((c) => c.status === 'unavailable'));
});

test('collectDiagnostics still works when nativeCapabilities is attached by caller', () => {
  const out = SHL.probeNativeCapabilities({ win: { webpackChunk_x: 'not-array' }, roots: [null] });
  assert.equal(out.scan.roots, 0);
  assert.deepEqual(out.scan.modules.chunkGlobals, ['webpackChunk_x']);
});

test('settings upload wires Sync Token auth, local redaction secrets and the capability probe', () => {
  const fs = require('node:fs');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js'), 'utf8');
  const upload = /function uploadDiagnostics\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(upload.includes('SHL.buildDiagnosticUpload('));
  assert.ok(upload.includes('report: diagnosticsReport(runtime)'));
  assert.ok(upload.includes("secrets: [String(state.settings.token || '').trim(), SHL.normalizeServer(state.settings.server)]"));
  assert.ok(upload.includes('payload.bytes > SHL.DIAG_UPLOAD_MAX'));
  const req = /function diagRequest\(url, method, body\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(req.includes("Authorization: 'Bearer '") && req.includes("credentials: 'omit'"));
  const report = /function diagnosticsReport\(runtime\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(report.includes('report.nativeCapabilities = nativeCapabilitiesProbe()'));
});

// ---- 表情面板改版：统一滚动流、包排序、右键菜单（AKKIA-812）；以下 key 与地址均为虚构测试数据

function fakeNativeSticker(key, opts) {
  const o = opts || {};
  return {
    position: o.position || 0, description: '', mode: 1, hasPaid: false, stickerSetId: o.setId || '', stickerId: 's-' + key,
    smallUrl: o.small === undefined ? 'https://cdn.example.test/small/' + key + '.png' : o.small,
    image: {
      key,
      origin: { key, urls: o.origin === undefined ? ['https://cdn.example.test/origin/' + key + '.gif'] : o.origin, width: 240, height: 200 },
      thumbnail: { key, urls: o.thumb === undefined ? ['https://cdn.example.test/thumb/' + key + '.png'] : o.thumb },
    },
  };
}

test('favorites, native packs and recent share the AKKIA-794 image source; smallUrl is only the last fallback', () => {
  const [fav] = SHL.favoriteEntries([fakeNativeSticker('img_v3_a')]);
  const input = SHL.nativeImageInput(fav.item);
  // 有原图地址：原图优先，smallUrl 只作为最后的兜底
  assert.deepEqual(SHL.nativeImageSources(input),
    { key: 'img_v3_a', urls: ['https://cdn.example.test/origin/img_v3_a.gif'], thumb: 'https://cdn.example.test/small/img_v3_a.png' });
  // 实机形态（1.8.4 诊断）：只有 key 与 smallUrl，没有原图地址 → 原图缓存 / 借用原生格子，兜底 smallUrl
  const [small] = SHL.favoriteEntries([fakeNativeSticker('img_v3_b', { origin: [], thumb: [] })]);
  const smallSrc = SHL.nativeImageSources(SHL.nativeImageInput(small.item));
  assert.deepEqual(smallSrc, { key: 'img_v3_b', urls: [], thumb: 'https://cdn.example.test/small/img_v3_b.png' });
  assert.equal(small.item.url, '');
  // 连 smallUrl 都没有：只剩原图缓存与借用，拿不到时显示占位
  const [bare] = SHL.favoriteEntries([fakeNativeSticker('img_v3_c', { origin: [], thumb: [], small: '' })]);
  assert.deepEqual(SHL.nativeImageSources(SHL.nativeImageInput(bare.item)), { key: 'img_v3_c', urls: [], thumb: '' });
  // 最近使用：没有原生对象时用记录；仍在收藏里时带上原生对象，记录的兜底缩略图优先于 smallUrl
  const thumb = 'data:image/webp;base64,AAAA';
  const [rec] = SHL.resolveRecent([{ kind: 'native', key: 'img_v3_a', width: 1, height: 1, preview: thumb }], []);
  assert.equal(SHL.nativeImageInput(rec.item), rec.item.native);
  const [live] = SHL.withLiveNativeImages([rec], [[fav]]);
  assert.deepEqual(SHL.nativeImageSources(SHL.nativeImageInput(live.item)),
    { key: 'img_v3_a', urls: ['https://cdn.example.test/origin/img_v3_a.gif'], thumb });
  assert.equal(SHL.nativeImageInput(null), null);
  // 来源类别（诊断）
  const src = SHL.nativeImageSources(input);
  assert.equal(SHL.nativeSourceKind(src, { kind: 'cache', url: 'blob:x' }), 'cache');
  assert.equal(SHL.nativeSourceKind(src, { kind: 'list', url: src.urls[0] }), 'original');
  assert.equal(SHL.nativeSourceKind(src, { kind: 'list', url: src.thumb }), 'small');
  assert.equal(SHL.nativeSourceKind(src, { kind: 'list', url: thumb }), 'thumb');
  assert.equal(SHL.nativeSourceKind(src, { kind: 'none', url: '' }), 'none');
});

test('favorites keep the native order, skip entries without a key and become sendable native items', () => {
  const list = SHL.favoriteEntries([
    fakeNativeSticker('img_v3_fav_a'), { image: { urls: [] } }, fakeNativeSticker('img_v3_fav_b'), fakeNativeSticker('img_v3_fav_a'),
  ]);
  assert.deepEqual(list.map((e) => e.id), ['native:img_v3_fav_a', 'native:img_v3_fav_b']);
  const e = list[0];
  assert.equal(e.native, true);
  assert.equal(e.pack.name, '飞书收藏');
  assert.equal(e.item.thumbUrl, 'https://cdn.example.test/origin/img_v3_fav_a.gif');
  assert.equal(e.item.raw.stickerId, 's-img_v3_fav_a');
  assert.deepEqual(e.item.native, {
    kind: 'native', key: 'img_v3_fav_a', width: 240, height: 200, preview: 'https://cdn.example.test/origin/img_v3_fav_a.gif',
  });
  // 发送载荷沿用已实测的原生贴纸结构
  assert.equal(SHL.buildNativeStickerPayload(e.item.native).image.origin.key, 'img_v3_fav_a');
  assert.equal(SHL.favoriteEntries(undefined), null); // 没读到
  assert.deepEqual(SHL.favoriteEntries([]), []);
});

test('native sticker sets map title, cover and stickers, and skip malformed sets', () => {
  const sets = SHL.nativeStickerSets([
    {
      stickerSetId: '7000000001', title: '  测试  贴纸包 ', icon: { urls: ['https://cdn.example.test/icon.png'] },
      cover: 'https://cdn.example.test/cover.png', stickers: [fakeNativeSticker('img_v3_set_a'), fakeNativeSticker('img_v3_set_b')],
    },
    { stickerSetId: '7000000002', title: '', cover: 'javascript:alert(1)', stickers: [fakeNativeSticker('img_v3_set_c')] },
    { stickerSetId: 'bad id!', title: 'x', stickers: [] },
    { stickerSetId: '7000000001', title: 'dup', stickers: [] },
    null,
  ]);
  assert.equal(sets.length, 2);
  assert.deepEqual([sets[0].id, sets[0].setId, sets[0].name, sets[0].coverUrl],
    ['larkpack:7000000001', '7000000001', '测试 贴纸包', 'https://cdn.example.test/icon.png']);
  assert.deepEqual(sets[0].entries.map((e) => e.id), ['native:img_v3_set_a', 'native:img_v3_set_b']);
  assert.equal(sets[0].entries[0].pack.name, '测试 贴纸包');
  // 没有标题与可用封面：默认名，封面退回第一张贴纸
  assert.equal(sets[1].name, '飞书贴纸包');
  assert.equal(sets[1].coverUrl, 'https://cdn.example.test/origin/img_v3_set_c.gif');
  assert.deepEqual(SHL.nativeStickerSets(null), []);
});

// 假 Fiber：props / hooks 链 / 类组件实例
function panelFiber(props, opts) {
  const o = opts || {};
  const node = { tag: o.tag == null ? 0 : o.tag, memoizedProps: props || {}, memoizedState: null, return: null, child: null, sibling: null };
  if (o.hooks) {
    let head = null;
    for (let i = o.hooks.length - 1; i >= 0; i--) head = { memoizedState: o.hooks[i], next: head };
    node.memoizedState = head;
  }
  if (o.instance) node.stateNode = o.instance;
  (o.children || []).forEach((c, i, arr) => {
    c.return = node;
    if (i === 0) node.child = c;
    if (i + 1 < arr.length) c.sibling = arr[i + 1];
  });
  return node;
}

test('native favorites and sticker sets are read from the panel ancestors, hooks or subtree without calling anything', () => {
  const favs = [fakeNativeSticker('img_v3_fav_a')];
  const sets = [{ stickerSetId: '1', title: 't', stickers: [] }];
  // 祖先组件 hooks 里的 [state] 首元素（实机 tag0.hook1[0]）
  const host = panelFiber({ className: 'emoji' }, { tag: 5 });
  const container = panelFiber({ createFavorites() { throw new Error('must not be called'); } },
    { hooks: [null, [{ customizedStickers: favs, userStickerSets: sets }]], children: [host] });
  panelFiber({}, { children: [container] });
  let found = SHL.findNativeStickerData(host);
  assert.equal(found.favorites, favs);
  assert.equal(found.sets, sets);
  // 子树里的类组件 props 与 ref.current（实机 ex.props / tag15.hook5.current）
  const cls = panelFiber({ customizedStickers: favs }, { tag: 1, instance: { props: {}, state: {}, deleteSticker() { throw new Error('no'); } } });
  const refHolder = panelFiber({}, { hooks: [{ current: { userStickerSets: sets } }] });
  const host2 = panelFiber({}, { tag: 5, children: [panelFiber({}, { children: [cls] }), refHolder] });
  found = SHL.findNativeStickerData(host2);
  assert.equal(found.favorites, favs);
  assert.equal(found.sets, sets);
  // 都没有
  assert.deepEqual(SHL.findNativeStickerData(panelFiber({}, { tag: 5 })), { favorites: null, sets: null });
  assert.deepEqual(SHL.findNativeStickerData(null), { favorites: null, sets: null });
  // 子树遍历有上限
  const deep = panelFiber({}, { tag: 5, children: [panelFiber({}, { children: [panelFiber({ customizedStickers: favs })] })] });
  assert.equal(SHL.findNativeStickerData(deep, { subtree: 1 }).favorites, null);
});

function hubPacks() {
  return [
    { id: 1, name: 'Cats', coverUrl: 'https://sticker.example.test/c1', items: [{ id: 10, emoji: '😺', thumbUrl: 'u10' }, { id: 11, emoji: '😿', thumbUrl: 'u11' }] },
    { id: 2, name: 'Dogs', coverUrl: '', items: [{ id: 20, emoji: '🐶', thumbUrl: 'u20' }] },
    { id: 3, name: 'Birds', coverUrl: '', items: [] },
  ];
}

test('sections: recent (first 20) → favorites with ＋ → synced packs → native packs, ordered by last send per group', () => {
  const recent = Array.from({ length: 25 }, (_, i) => ({ id: 'r' + i }));
  const favorites = SHL.favoriteEntries([fakeNativeSticker('img_v3_fav_a')]);
  const nativeSets = SHL.nativeStickerSets([
    { stickerSetId: 'a1', title: 'A', stickers: [fakeNativeSticker('img_v3_a1')] },
    { stickerSetId: 'b2', title: 'B', stickers: [] },
  ]);
  const usage = { 'pack:2': 200, 'pack:3': 100, 'larkpack:b2': 50 };
  const sections = SHL.buildSections({ recent, favorites, packs: hubPacks(), nativeSets, usage });
  assert.deepEqual(sections.map((s) => s.key), ['recent', 'favorites', 'pack:2', 'pack:3', 'pack:1', 'larkpack:b2', 'larkpack:a1']);
  assert.equal(SHL.RECENT_SHOW, 20);
  assert.equal(sections[0].entries.length, 20);
  assert.equal(sections[1].addCell, true);
  assert.equal(sections[1].unavailable, false);
  const cats = sections.find((s) => s.key === 'pack:1');
  assert.deepEqual([cats.kind, cats.title, cats.count], ['pack', 'Cats', 2]);
  assert.deepEqual(cats.entries.map((e) => e.id), ['1:10', '1:11']);
  const lark = sections.find((s) => s.key === 'larkpack:a1');
  assert.deepEqual([lark.kind, lark.count, lark.setId], ['lark', 1, 'a1']);
  // 没读到收藏：分区仍在（＋ 可用），标记不可用；没有原生包时不出现原生包分区
  const bare = SHL.buildSections({ recent: [], favorites: null, packs: [], nativeSets: [] });
  assert.deepEqual(bare.map((s) => s.key), ['recent', 'favorites']);
  assert.equal(bare[1].unavailable, true);
});

test('search only covers StickerHub stickers (emoji and pack name), never Feishu favorites', () => {
  const favorites = SHL.favoriteEntries([fakeNativeSticker('img_v3_fav_a')]);
  const s = SHL.buildSections({ recent: [], favorites, packs: hubPacks(), query: ' dog ' });
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].key, s[0].kind], ['search', 'search']);
  assert.deepEqual(s[0].entries.map((e) => e.item.id), [20]);
  assert.deepEqual(SHL.buildSections({ packs: hubPacks(), query: '😺' })[0].entries.map((e) => e.item.id), [10]);
  assert.deepEqual(SHL.buildSections({ packs: hubPacks(), query: '飞书收藏' })[0].entries, []);
});

test('only sending from a pack\'s own section reorders it; recent, favorites and search never do', () => {
  const sections = SHL.buildSections({
    recent: [], favorites: [], packs: hubPacks(),
    nativeSets: SHL.nativeStickerSets([{ stickerSetId: 'a1', title: 'A', stickers: [] }]),
  });
  const byKind = (k) => sections.find((s) => s.kind === k);
  assert.equal(SHL.packTouchOf(byKind('pack')), 'pack:1');
  assert.equal(SHL.packTouchOf(byKind('lark')), 'larkpack:a1');
  assert.equal(SHL.packTouchOf(byKind('recent')), '');
  assert.equal(SHL.packTouchOf(byKind('favorites')), '');
  assert.equal(SHL.packTouchOf({ kind: 'search' }), '');
  assert.equal(SHL.packTouchOf(null), '');
  assert.equal(SHL.packTouchOf({ kind: 'lark', key: 'larkpack:bad id' }), '');
  // 没发送过的保持原有顺序
  assert.deepEqual(SHL.orderByUse(['a', 'b', 'c'], { c: 5 }, (x) => x), ['c', 'a', 'b']);
  assert.deepEqual(SHL.orderByUse(['a', 'b'], null, (x) => x), ['a', 'b']);
});

test('recent native stickers reuse the live original image when they are still in favorites or a native pack', () => {
  const recent = SHL.resolveRecent([
    { kind: 'native', key: 'img_v3_fav_a', width: 1, height: 1, preview: 'data:image/png;base64,AAAA' },
    { kind: 'native', key: 'img_v3_gone', width: 1, height: 1, preview: 'https://cdn.example.test/old.png' },
  ], []);
  const live = SHL.withLiveNativeImages(recent, [SHL.favoriteEntries([fakeNativeSticker('img_v3_fav_a')]), null]);
  assert.equal(live[0].item.raw.stickerId, 's-img_v3_fav_a');
  assert.equal(live[0].item.thumbUrl, 'https://cdn.example.test/origin/img_v3_fav_a.gif');
  assert.equal(live[0].item.url, 'https://cdn.example.test/origin/img_v3_fav_a.gif');
  assert.equal(recent[0].item.thumbUrl, 'data:image/png;base64,AAAA'); // 不改入参
  assert.equal(live[1], recent[1]);
});

test('row layout, visible range and current section drive on-demand rendering and the bottom bar highlight', () => {
  const sections = SHL.buildSections({
    recent: Array.from({ length: 7 }, (_, i) => ({ id: 'r' + i })), favorites: [], packs: hubPacks(),
  });
  const layout = SHL.layoutRows(sections, { columns: 5, cellSize: 80, headerHeight: 28, emptyHeight: 44 });
  const kinds = layout.rows.map((r) => r.type + ':' + r.section.key);
  assert.deepEqual(kinds, [
    'header:recent', 'cells:recent', 'cells:recent',
    'header:favorites', 'cells:favorites', 'empty:favorites', // 空收藏：只有 ＋ 一格与提示
    'header:pack:1', 'cells:pack:1',
    'header:pack:2', 'cells:pack:2',
    'header:pack:3', 'empty:pack:3',
  ]);
  assert.equal(layout.rows[4].cells[0].add, true);
  assert.deepEqual(layout.offsets, { recent: 0, favorites: 188, 'pack:1': 340, 'pack:2': 448, 'pack:3': 556 });
  assert.equal(layout.height, 556 + 28 + 44);
  assert.deepEqual(SHL.visibleRows(layout, 0, 100, 0), { start: 0, end: 2 });
  assert.deepEqual(SHL.visibleRows(layout, 340, 100, 0), { start: 6, end: 8 });
  assert.deepEqual(SHL.visibleRows(layout, 5000, 100, 0), { start: layout.rows.length, end: layout.rows.length });
  assert.equal(SHL.sectionAt(layout, 0), 'recent');
  assert.equal(SHL.sectionAt(layout, 186), 'recent');
  assert.equal(SHL.sectionAt(layout, 188), 'favorites');
  assert.equal(SHL.sectionAt(layout, 450), 'pack:2');
  assert.equal(SHL.sectionAt({ offsets: {} }, 0), '');
});

test('context menu: send and copy for every sticker, remove for recent, delete (via Feishu) for favorites', () => {
  const hub = { native: false, item: { url: 'https://sticker.example.test/1' } };
  const nat = SHL.favoriteEntries([fakeNativeSticker('img_v3_fav_a')])[0];
  const noImage = SHL.favoriteEntries([fakeNativeSticker('img_v3_x', { origin: [], thumb: [], small: '' })])[0];
  const ids = (list) => list.map((x) => x.id + (x.disabled ? '(off)' : ''));
  assert.deepEqual(ids(SHL.contextMenuItems('pack', hub)), ['send', 'copy']);
  assert.deepEqual(ids(SHL.contextMenuItems('search', hub)), ['send', 'copy']);
  assert.deepEqual(ids(SHL.contextMenuItems('recent', hub)), ['send', 'copy', 'remove-recent']);
  assert.deepEqual(ids(SHL.contextMenuItems('favorites', nat)), ['send', 'copy', 'delete-favorite']);
  assert.deepEqual(ids(SHL.contextMenuItems('lark', noImage)), ['send', 'copy(off)']);
  const del = SHL.contextMenuItems('favorites', nat).at(-1);
  assert.equal(del.label, '从飞书收藏删除');
  assert.equal(del.danger, true);
  assert.equal(SHL.panelTabOf('emoji'), 'emoji');
  assert.equal(SHL.panelTabOf('x'), 'stickers');
  assert.equal(SHL.panelTabOf(null), 'stickers');
});

test('pack send times ride along with recent sync: recorded, uploaded, adopted and kept locally on old backends', () => {
  const fp = 'fpA';
  let store = SHL.migrateRecentStore(null);
  store = SHL.recordRecentOp(store, { op: 'use', entry: '1:10' }, fp, 1000);
  store = SHL.recordRecentOp(store, { op: 'pack', id: 'pack:1' }, fp, 1000);
  store = SHL.recordRecentOp(store, { op: 'pack', id: 'larkpack:a1' }, fp, 2000);
  store = SHL.recordRecentOp(store, { op: 'pack', id: 'pack:1' }, fp, 3000); // 同一包只保留最后一次
  assert.equal(SHL.recordRecentOp(store, { op: 'pack', id: 'pack:x' }, fp, 4000), store); // 非法标识不记录
  assert.deepEqual(SHL.packUseView(store, fp), { 'pack:1': 3000, 'larkpack:a1': 2000 });
  // 包操作不出现在最近使用列表里
  assert.deepEqual(SHL.recentView(store, fp), ['1:10']);
  const ops = SHL.recentOpsToSend(store, fp);
  assert.equal(ops.length, 3);
  assert.deepEqual(SHL.recentRequestBody(ops), {
    used: [{ id: '1:10', used_at: 1000 }], removed: [],
    packs: [{ id: 'larkpack:a1', used_at: 2000 }, { id: 'pack:1', used_at: 3000 }],
  });
  assert.deepEqual(SHL.recentRequestBody([ops[0]]), { used: [{ id: '1:10', used_at: 1000 }], removed: [] });
  // 新后端：返回 packs，采用后端结果
  const parsed = SHL.parseRecentResponse({
    account: '7', items: [{ id: '1:10', used_at: 1000 }],
    packs: [{ id: 'pack:1', used_at: 3000 }, { id: 'larkpack:a1', used_at: 2000 }, { id: 'pack:2', used_at: 500 },
      { id: 'evil', used_at: 9 }, { id: 'pack:3', used_at: 0 }, null],
  });
  assert.deepEqual(parsed.packs.map((x) => x.id), ['pack:1', 'larkpack:a1', 'pack:2']);
  const adopted = SHL.applyRecentResponse(store, parsed, 'https://s.example.test', fp, ops, true);
  assert.equal(adopted.pending.length, 0);
  assert.deepEqual(SHL.packUseView(adopted, fp), { 'pack:1': 3000, 'larkpack:a1': 2000, 'pack:2': 500 });
  // 本机缓存可以往返保存
  assert.deepEqual(SHL.migrateRecentStore(JSON.parse(JSON.stringify(adopted))).packs, adopted.packs);
  // 旧后端：响应没有 packs，已上传的包操作保存在本机继续参与排序
  const old = SHL.parseRecentResponse({ account: '7', items: [] });
  assert.equal(old.packs, null);
  const kept = SHL.applyRecentResponse(store, old, 'https://s.example.test', fp, ops, true);
  assert.equal(kept.pending.length, 0);
  assert.deepEqual(SHL.packUseView(kept, fp), { 'pack:1': 3000, 'larkpack:a1': 2000 });
  // 退出登录清除本机列表与包排序；其他凭据看不到
  assert.deepEqual(SHL.dropRecentList(adopted).packs, []);
  assert.deepEqual(SHL.packUseView(adopted, 'fpOther'), {});
  assert.deepEqual(SHL.packUseView(adopted, ''), {});
  // 新的操作时间戳排在已采用的包排序之后
  const next = SHL.recordRecentOp(adopted, { op: 'pack', id: 'pack:2' }, fp, 10);
  assert.ok(SHL.packUseView(next, fp)['pack:2'] > 3000);
});

test('pack use ids and merge keep only valid entries, newest first, capped', () => {
  assert.equal(SHL.validPackUseId('pack:12'), true);
  assert.equal(SHL.validPackUseId('larkpack:7000_a-b'), true);
  for (const bad of ['pack:', 'pack:a', 'larkpack:', 'larkpack:a b', '1:2', 'native:img_v3_a', null]) {
    assert.equal(SHL.validPackUseId(bad), false, String(bad));
  }
  const many = Array.from({ length: SHL.PACK_USE_MAX + 5 }, (_, i) => ({ id: 'pack:' + i, at: i + 1 }));
  const merged = SHL.mergePackUses([many, [{ id: 'pack:0', at: 99999 }]]);
  assert.equal(merged.length, SHL.PACK_USE_MAX);
  assert.deepEqual(merged[0], { id: 'pack:0', at: 99999 });
});

// 1.8.5 实机底栏结构（虚构类名后缀）：＋ 商店 | 页签滚动区（😀、❤️、原生包）| 齿轮管理
function realToolbar(tabCount, opts) {
  const o = opts || {};
  const store = dom('div', { class: 'sticker-store' }, [dom('svg', {})]);
  const setting = dom('div', { class: 'sticker-setting' }, [dom('svg', {})]);
  const tabs = Array.from({ length: tabCount }, (_, i) => dom('div', { class: 'sticker-set-item item-' + i }, [dom('img', {})]));
  const inner = o.extra ? tabs.concat(o.extra) : tabs;
  const scroller = dom('div', { class: 'sticker-sets-scroller' }, [dom('div', { class: 'scroll-inner' }, inner)]);
  const root = dom('div', { class: 'emoji' }, [
    dom('div', { class: 'emoji-panel-body' }),
    dom('div', { class: 'sticker-set-toolbar' }, [store, scroller, setting]),
  ]);
  return { root, store, setting, scroller, tabs };
}

test('native tabs are read only inside .sticker-sets-scroller; store and setting entries are never tabs', () => {
  const t = realToolbar(3, { extra: [dom('div', { class: 'sticker-add-btn' })] });
  assert.deepEqual(SHL.nativeToolbarItems(t.root), t.tabs);
  assert.equal(SHL.NATIVE_TAB_EMOJI, 'emoji');
  assert.equal(SHL.NATIVE_TAB_FAVORITES, 'favorites');
  // 只有 ＋ / 齿轮、没有 scroller：不再按结构猜，返回空
  const bare = dom('div', {}, [dom('div', { class: 'sticker-set-toolbar' }, [
    dom('div', { class: 'sticker-store' }), dom('div', { class: 'a' }, [dom('div', {}), dom('div', {}), dom('div', {}), dom('div', {})]),
    dom('div', { class: 'sticker-setting' }),
  ])]);
  assert.deepEqual(SHL.nativeToolbarItems(bare), []);
  assert.deepEqual(SHL.nativeToolbarItems(dom('div', {})), []);
  assert.deepEqual(SHL.nativeToolbarItems(null), []);
  // 点击前的安全检查：只有 scroller 内的页签可点
  assert.equal(SHL.isSafeNativeTab(t.tabs[0], t.root), true);
  for (const bad of [t.store, t.setting, t.scroller, t.store.children[0], null]) assert.equal(SHL.isSafeNativeTab(bad, t.root), false);
  const nested = dom('div', { class: 'sticker-manage-entry' }, [dom('span', {})]);
  t.scroller.children[0].children.push(nested);
  nested.parentElement = t.scroller.children[0];
  assert.equal(SHL.isSafeNativeTab(nested.children[0], t.root), false);
  assert.equal(SHL.isSafeNativeTab(t.tabs[0], dom('div', {})), false);
});

test('sticker panel diagnostics only report counts and image source distribution', () => {
  const fav = [fakeNativeSticker('img_v3_fav_a'), fakeNativeSticker('img_v3_fav_b', { origin: [], thumb: [] })];
  const sets = [{ stickerSetId: '1', title: '秘密包名', stickers: [fakeNativeSticker('img_v3_s', { origin: [] })] }];
  const out = SHL.summarizePanelData(fav, sets, 4, 'emoji');
  assert.deepEqual(out, {
    panelTab: 'emoji', favorites: 2, sets: 1, setStickers: 1,
    imageSources: { original: 1, small: 2, none: 0 }, nativeTabs: 4,
    dataShape: { total: 2, originUrls: 1, thumbnailUrls: 1, smallUrl: 2, keyOnly: 0 },
  });
  const text = JSON.stringify(out);
  assert.ok(!text.includes('img_v3') && !text.includes('example.test') && !text.includes('秘密包名'));
  assert.deepEqual(SHL.summarizePanelData(null, undefined, 0, '').favorites, null);
  assert.ok(SHL.DIAG_UPLOAD_SECTIONS.includes('stickerPanel'));
});

test('native data signature ignores new array identities with the same content', () => {
  const make = () => ({
    favorites: SHL.favoriteEntries([fakeNativeSticker('img_v3_fav_a')]),
    sets: SHL.nativeStickerSets([{ stickerSetId: '1', title: 'A', stickers: [fakeNativeSticker('img_v3_s')] }]),
  });
  assert.equal(SHL.nativeDataSignature(make()), SHL.nativeDataSignature(make()));
  const changed = make();
  changed.favorites = SHL.favoriteEntries([fakeNativeSticker('img_v3_fav_a'), fakeNativeSticker('img_v3_fav_b')]);
  assert.notEqual(SHL.nativeDataSignature(changed), SHL.nativeDataSignature(make()));
  assert.notEqual(SHL.nativeDataSignature({ favorites: null, sets: [] }), SHL.nativeDataSignature({ favorites: [], sets: [] }));
});

test('flow height lets tail sections reach the top: jumps and scrolling to the bottom keep the right highlight', () => {
  const big = { id: 1, name: 'A', coverUrl: '', items: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, emoji: 'x', thumbUrl: 'u' })) };
  const small = { id: 2, name: 'B', coverUrl: '', items: [{ id: 99, emoji: 'y', thumbUrl: 'u' }] };
  // 只有 A、B 两个分区的滚动流（复现评审用例：列表高 616px，B 起点 508px）
  const sections = SHL.buildSections({ recent: [], favorites: [], packs: [big, small] }).filter((s) => s.kind === 'pack');
  const layout = SHL.layoutRows(sections, { cellSize: 80, headerHeight: 28 });
  assert.equal(layout.height, 616);
  assert.equal(layout.offsets['pack:2'], 508);
  const view = 400;
  const height = SHL.flowHeight(layout, view);
  assert.equal(height, 508 + view);
  const maxScroll = height - view;
  // 点 B：滚动位置没有被截住，滚动事件后仍高亮 B；手动滚到底同样是 B
  assert.equal(SHL.sectionAt(layout, Math.min(layout.offsets['pack:2'], maxScroll)), 'pack:2');
  assert.equal(SHL.sectionAt(layout, maxScroll), 'pack:2');
  // 旧的高度（不补空白）会把 B 截到 216px，高亮回退到 A
  assert.equal(SHL.sectionAt(layout, Math.min(508, layout.height - view)), 'pack:1');
  // 内容已经超过需要时不额外补空白；视口高度缺失时不补
  assert.equal(SHL.flowHeight({ height: 2000, offsets: { a: 0, b: 100 } }, 400), 2000);
  assert.equal(SHL.flowHeight(layout, undefined), 616);
  assert.equal(SHL.flowHeight(null, 400), 400);
});

test('native data is read from the committed tree even when the DOM node still points at the stale fiber', () => {
  const el = { tagName: 'DIV' };
  const before = [fakeNativeSticker('img_v3_fav_a')];
  // 上一次渲染（alternate）：DOM 上的 Fiber 指针仍指向它，收藏 1 条
  const staleHost = panelFiber({}, { tag: 5 });
  staleHost.stateNode = el;
  const staleContainer = panelFiber({}, { hooks: [[{ customizedStickers: before, userStickerSets: [] }]], children: [staleHost] });
  // 当前提交树：删除后收藏为 0 条，DOM 节点不变
  const host = panelFiber({}, { tag: 5 });
  host.stateNode = el;
  const container = panelFiber({}, { hooks: [[{ customizedStickers: [], userStickerSets: [] }]], children: [host] });
  const current = panelFiber({}, { tag: 3, children: [container] });
  host.return = staleContainer; // return 指针也可能指向旧树
  // 旧路径：从 DOM 上的 Fiber 读，拿到删除前的 1 条
  assert.equal(SHL.findNativeStickerData(staleHost).favorites.length, 1);
  // 新路径：在当前提交树定位同一面板再读，拿到 0 条
  const found = SHL.nativeDataFromTree(current, el);
  assert.deepEqual(found.favorites, []);
  assert.deepEqual(found.sets, []);
  // 当前树里找不到这个面板：不返回任何数据
  assert.deepEqual(SHL.nativeDataFromTree(current, { tagName: 'DIV' }), { favorites: null, sets: null });
  assert.deepEqual(SHL.nativeDataFromTree(null, el), { favorites: null, sets: null });
  // 面板子树里的数据同样从当前树读取
  const host2 = panelFiber({}, { tag: 5, children: [panelFiber({ customizedStickers: before, userStickerSets: [] })] });
  host2.stateNode = el;
  assert.equal(SHL.nativeDataFromTree(panelFiber({}, { tag: 3, children: [host2] }), el).favorites, before);
});

test('tab recognition is certain-only: 😀 and ❤️ lead the scroller, confirmed by set data, otherwise nothing', () => {
  // scroller 内：😀、❤️、原生包；包页签由 Fiber 认出且从第 3 个开始
  const plain = [{ cls: 'a' }, { cls: 'b' }, { cls: 'c', setId: '9001' }];
  assert.deepEqual(SHL.pickNativeTabs(plain, 1), { emoji: 0, favorites: 1, method: 'set_fiber', reason: '' });
  // 读不到包标识：页签数必须恰好等于原生包数 + 2
  const noIds = plain.map((t) => ({ cls: t.cls }));
  assert.deepEqual(SHL.pickNativeTabs(noIds, 1), { emoji: 0, favorites: 1, method: 'set_count', reason: '' });
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'x' }, { cls: 'y' }], 0), { emoji: 0, favorites: 1, method: 'set_count', reason: '' });
  // 对不上时不认（不按相对位置推）
  assert.deepEqual(SHL.pickNativeTabs(noIds, 2), { emoji: -1, favorites: -1, method: 'none', reason: 'count_mismatch' });
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'x' }, { cls: 'y', setId: '1' }, { cls: 'z' }], 1),
    { emoji: -1, favorites: -1, method: 'none', reason: 'set_conflict' });
  assert.deepEqual(SHL.pickNativeTabs(noIds, -1), { emoji: -1, favorites: -1, method: 'none', reason: 'no_set_data' });
  // 类名提示各自唯一命中时直接用
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'tab icon-emoji' }, { cls: 'tab custom-sticker' }], -1),
    { emoji: 0, favorites: 1, method: 'class', reason: '' });
  assert.deepEqual(SHL.pickNativeTabs([], 0), { emoji: -1, favorites: -1, method: 'none', reason: 'no_tabs' });
});

test('tab recognition invariant (exhaustive): a non -1 result never contradicts any available evidence', () => {
  // 独立于实现的校验：只用原始输入判断候选 (e, f) 是否与某一路证据矛盾
  const contradicts = (tabs, setCount, e, f, method) => {
    const n = tabs.length;
    const hits = (re) => tabs.map((t, i) => (re.test(t.cls || '') ? i : -1)).filter((i) => i >= 0);
    const emo = hits(/(^|[-_\s])(emoji|smile|face)([-_\s]|$)/i);
    const fav = hits(/(custom|favou?rite|collect|heart)/i);
    const sets = tabs.map((t, i) => (t.setId ? i : -1)).filter((i) => i >= 0);
    const hasPosition = sets.length > 0 || setCount >= 0;
    if (e === f || e < 0 || f < 0 || e >= n || f >= n) return 'candidate';
    if (emo.some((i) => i !== e) || fav.some((i) => i !== f)) return 'class';
    if (sets.includes(e) || sets.includes(f)) return 'fiber';
    if (setCount >= 0 && (n !== setCount + 2 || sets.length > setCount)) return 'count';
    // 滚动区顺序固定：有位置证据时只可能是 (0, 1)；双类名兜底只在完全没有位置证据时允许
    if (hasPosition && (e !== 0 || f !== 1)) return 'order';
    if (method === 'class' && hasPosition) return 'class_with_position';
    if (method === 'class' && (emo.length !== 1 || fav.length !== 1)) return 'class_fallback';
    return '';
  };
  const hintOptions = (n) => [null, ...Array.from({ length: n }, (_, i) => [i]), [0, n - 1]];
  let checked = 0;
  let accepted = 0;
  let refused = 0;
  for (let n = 3; n <= 5; n++) {
    for (const setCount of [-1, 0, 1, 2, 3]) {
      for (const emo of hintOptions(n)) {
        for (const fav of hintOptions(n)) {
          for (let mask = 0; mask < (1 << n); mask++) {
            const tabs = Array.from({ length: n }, (_, i) => {
              const cls = ['tab'];
              if (emo && emo.includes(i)) cls.push('icon-emoji');
              if (fav && fav.includes(i)) cls.push('custom-sticker');
              const t = { cls: cls.join(' ') };
              if (mask & (1 << i)) t.setId = String(9000 + i);
              return t;
            });
            const out = SHL.pickNativeTabs(tabs, setCount);
            checked++;
            if (out.emoji === -1 || out.favorites === -1) {
              refused++;
              assert.deepEqual([out.emoji, out.favorites, out.method], [-1, -1, 'none']);
              assert.ok(out.reason, JSON.stringify({ tabs, setCount }));
              continue;
            }
            accepted++;
            assert.equal(out.reason, '');
            const why = contradicts(tabs, setCount, out.emoji, out.favorites, out.method);
            assert.equal(why, '', JSON.stringify({ tabs, setCount, out, why }));
          }
        }
      }
    }
  }
  // 穷举确实覆盖了识别成功与拒绝两类结果
  assert.ok(checked > 10000 && accepted > 100 && refused > 1000, JSON.stringify({ checked, accepted, refused }));
  // 正常布局：😀、❤️、包…（组件数据全部认出 / 部分认出 / 只有包数）都能识别
  for (const sets of [['', '', '1', '2'], ['', '', '', '2'], ['', '', '1', '']]) {
    const tabs = sets.map((id) => (id ? { cls: 'tab', setId: id } : { cls: 'tab' }));
    assert.deepEqual([SHL.pickNativeTabs(tabs, 2).emoji, SHL.pickNativeTabs(tabs, 2).favorites], [0, 1]);
  }
});

test('tab recognition refuses when class hints, set data and the set count disagree', () => {
  const conflict = { emoji: -1, favorites: -1, method: 'none', reason: 'class_conflict' };
  // 评审复现：第 0 项唯一命中收藏提示，位置推断却把它当小黄脸（组件数据 / 数量两条路径）
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'favorite' }, { cls: 'tab' }, { setId: '1' }], 1), conflict);
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'favorite' }, { cls: 'tab' }, {}], 1), conflict);
  // 反向：小黄脸提示落在第 1 项
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'tab' }, { cls: 'tab icon-emoji' }, { setId: '1' }], 1), conflict);
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'tab' }, { cls: 'tab icon-emoji' }, {}], 1), conflict);
  // 两种提示位置对调
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'custom-sticker' }, { cls: 'icon-emoji' }, { setId: '1' }], 1), conflict);
  // 提示落在原生包页签上、两种提示同一页签、多处命中
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'a' }, { cls: 'b' }, { cls: 'heart', setId: '1' }], 1), conflict);
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'icon-emoji custom' }, { cls: 'b' }], 0), conflict);
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'icon-emoji' }, { cls: 'face-x' }, {}], 1).reason, 'class_ambiguous');
  // 评审复现（第 2 轮）：4 个页签、2 个原生包，类名提示对调，只认出第二个包
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'favorite' }, { cls: 'icon-emoji' }, {}, { setId: '2' }], 2), conflict);
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'favorite' }, { cls: 'icon-emoji' }, {}, {}], 2), conflict);
  // 没有位置依据时单侧提示不够
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'favorite' }, { cls: 'b' }], -1).reason, 'no_set_data');
  // 与位置一致的单侧 / 双侧提示照常识别
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'icon-emoji' }, { cls: 'b' }, { setId: '1' }], 1), { emoji: 0, favorites: 1, method: 'set_fiber', reason: '' });
  assert.deepEqual(SHL.pickNativeTabs([{ cls: 'icon-emoji' }, { cls: 'custom' }, {}], 1), { emoji: 0, favorites: 1, method: 'set_count', reason: '' });
});

test('toolbar diagnostics list bar and scroller children without addresses', () => {
  const t = realToolbar(3);
  const d = SHL.describeNativeToolbar(t.root);
  assert.equal(d.found, true);
  assert.equal(d.scroller, true);
  assert.equal(d.children.length, 3);
  assert.equal(d.tabs.length, 3);
  assert.deepEqual(Object.keys(d.tabs[0]).sort(), ['children', 'cls', 'h', 'img', 'svg', 'w']);
  assert.equal(d.tabs[0].img, true);
  assert.deepEqual(SHL.describeNativeToolbar(dom('div', {})), { found: false, tabs: [] });
});

test('GIF source diagnostics report raw image addresses, scheme names and keys (internal only)', () => {
  const img = dom('img', {});
  img.src = 'lark-fictional://resource/img_v3_fictional_0001?image_size=default&sticker_format=.webp';
  img.currentSrc = img.src;
  img.complete = true;
  img.naturalWidth = 40;
  img.naturalHeight = 30;
  const cells = [
    dom('div', { class: 'base-image sticker-img-wrapper sticker-wrapper-static' }, [img]),
    dom('div', { class: 'sticker-img-wrapper' }, [dom('canvas', {})]),
  ];
  const out = SHL.probeStickerCells(cells, () => ({ backgroundImage: 'none' }), 5, () => 'img_v3_fictional_0001');
  assert.equal(out[0].scheme, 'other');
  assert.equal(out[0].schemeName, 'lark-fictional');
  assert.equal(out[0].currentSrc, img.src); // 原样输出，不打码
  assert.equal(out[0].naturalWidth, 40);
  assert.equal(out[0].anim, false); // 带 sticker-wrapper-static
  assert.equal(out[0].key, 'img_v3_fictional_0001');
  assert.equal(out[0].cls, 'base-image sticker-img-wrapper sticker-wrapper-static');
  assert.equal(out[1].scheme, 'no_img');
  assert.equal(out[1].canvas, true);
  assert.equal(out[1].anim, true);
  const probe = SHL.gifDataProbe([fakeNativeSticker('img_v3_fictional_0001')]);
  assert.deepEqual(probe.smallUrl, ['https://cdn.example.test/small/img_v3_fictional_0001.png']);
  assert.equal(probe.image[0].key, 'img_v3_fictional_0001');
  assert.deepEqual(probe.image[0].origin.urls, ['https://cdn.example.test/origin/img_v3_fictional_0001.gif']);
  assert.deepEqual(SHL.gifDataProbe(null), { smallUrl: [], image: [] });
});

test('plainCopy keeps strings, arrays and fields whole, reads own data properties only and survives cycles', () => {
  let called = false;
  const longUrl = 'lark-fictional://resource/img_v3_fictional?' + 'p'.repeat(2000) + '&play=loop';
  const src = { a: 1, s: longUrl, f() {}, nested: { crypto: { type: 1, key: 'fictional' } } };
  Object.defineProperty(src, 'g', { enumerable: true, get() { called = true; return 'secret'; } });
  for (let i = 0; i < 60; i++) src['k' + i] = i;
  src.list = Array.from({ length: 50 }, (_, i) => i);
  src.self = src;
  const out = SHL.plainCopy(src);
  assert.equal(called, false);
  assert.equal(out.g, undefined);
  assert.equal(out.f, '[function]');
  assert.equal(out.s, longUrl); // 不截断，末尾参数保留
  assert.ok(out.s.endsWith('&play=loop'));
  assert.equal(out.k59, 59); // 第 41 个以后的字段照常保留
  assert.equal(out.list.length, 50); // 第 21 项以后照常保留
  assert.deepEqual(out.nested, { crypto: { type: 1, key: 'fictional' } });
  assert.equal(out.self, '[cycle]');
  let deep = {};
  const top = deep;
  for (let i = 0; i < 12; i++) { deep.n = {}; deep = deep.n; }
  assert.equal(SHL.plainCopy(top).n.n.n.n.n.n.n.n, '[depth]');
  // 经本机上传载荷后仍完整（只去掉登录凭据）
  const body = SHL.buildDiagnosticUpload({ report: { stickerPanel: { gif: { data: { image: [out.s] } } } }, secrets: [] }).body;
  assert.equal(body.diagnostics.stickerPanel.gif.data.image[0], longUrl);
});

test('image schemes: only schemes seen on loaded Feishu stickers are allowed, script and local schemes never', () => {
  assert.equal(SHL.imageScheme(' Lark-Fictional://x '), 'lark-fictional');
  assert.equal(SHL.imageScheme('no scheme here'), '');
  assert.equal(SHL.learnableScheme('lark-fictional://x'), 'lark-fictional');
  ['https://a.test/x', 'blob:file:///x', 'javascript:alert(1)', 'JavaScript:alert(1)', 'data:image/png;base64,AA',
    'file:///etc/passwd', 'vbscript:x', 'about:blank', 'chrome://settings', 'filesystem:x', ''].forEach((u) => {
    assert.equal(SHL.learnableScheme(u), '', u);
  });
  const list = [];
  assert.equal(SHL.learnImageScheme(list, 'lark-fictional://a'), true);
  assert.equal(SHL.learnImageScheme(list, 'lark-fictional://b'), false); // 去重
  assert.equal(SHL.learnImageScheme(list, 'javascript:alert(1)'), false);
  ['s1:', 's2:', 's3:', 's4:'].forEach((u) => SHL.learnImageScheme(list, u + '//x'));
  assert.equal(list.length, 4); // 限量
  // 没学到的协议不放行；学到后放行；脚本协议即使在列表里也不放行
  assert.equal(SHL.nativeCaptureSrc('lark-fictional://res/k'), '');
  assert.equal(SHL.nativeCaptureSrc('other-fictional://res/k', ['lark-fictional']), '');
  assert.equal(SHL.nativeCaptureSrc(' lark-fictional://res/k ', ['lark-fictional']), 'lark-fictional://res/k');
  assert.equal(SHL.nativeCaptureSrc('javascript:alert(1)', ['javascript']), '');
  // 长地址（带播放 / 解密参数）照常借用，超过上限才丢弃
  const longSrc = 'lark-fictional://' + 'x'.repeat(3000) + '&play=loop';
  assert.equal(SHL.nativeCaptureSrc(longSrc, ['lark-fictional']), longSrc);
  assert.equal(SHL.nativeCaptureSrc('lark-fictional://' + 'x'.repeat(17000), ['lark-fictional']), '');
});

test('isAnimatedImage tells animated GIF, WebP and APNG from still images by their headers', () => {
  const bytes = (...parts) => Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
  const gce = [0x21, 0xF9, 0x04, 0, 0, 0, 0, 0];
  const gifHead = ['GIF89a', Array(7).fill(0)];
  assert.equal(SHL.isAnimatedImage(bytes(...gifHead, gce, 0x2C, Array(20).fill(0))), false);
  assert.equal(SHL.isAnimatedImage(bytes(...gifHead, gce, 0x2C, Array(10).fill(0), gce, 0x2C)), true);
  const webp = (flags) => bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8X', [10, 0, 0, 0, flags, 0, 0, 0]);
  assert.equal(SHL.isAnimatedImage(webp(0x02)), true);
  assert.equal(SHL.isAnimatedImage(webp(0x10)), false);
  assert.equal(SHL.isAnimatedImage(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 ', Array(10).fill(0))), false);
  const chunk = (type, len) => [[0, 0, 0, len], type, Array(len + 4).fill(0)];
  const png = [0x89, 'PNG', [0x0D, 0x0A, 0x1A, 0x0A]];
  assert.equal(SHL.isAnimatedImage(bytes(...png, ...chunk('IHDR', 13), ...chunk('acTL', 8), ...chunk('IDAT', 2))), true);
  assert.equal(SHL.isAnimatedImage(bytes(...png, ...chunk('IHDR', 13), ...chunk('IDAT', 2), ...chunk('acTL', 8))), false);
  assert.equal(SHL.isAnimatedImage(null), false);
  assert.equal(SHL.isAnimatedImage(bytes('GIF8')), false);
});

test('overlay choice prefers animated images, then the persistent cache', () => {
  const still = (url) => ({ url, anim: false });
  const anim = (url) => ({ url, anim: true });
  assert.deepEqual(SHL.pickNativeOverlay(still('c'), anim('l')), { from: 'live', url: 'l', anim: true });
  assert.deepEqual(SHL.pickNativeOverlay(anim('c'), anim('l')), { from: 'cache', url: 'c', anim: true });
  assert.deepEqual(SHL.pickNativeOverlay(still('c'), still('l')), { from: 'cache', url: 'c', anim: false });
  assert.deepEqual(SHL.pickNativeOverlay(null, still('l')), { from: 'live', url: 'l', anim: false });
  assert.equal(SHL.pickNativeOverlay(null, { url: '' }), null);
  // 借用记录：动图不被静态图替换，同类时换成新地址
  assert.equal(SHL.shouldReplaceBorrowed(null, still('a')), true);
  assert.equal(SHL.shouldReplaceBorrowed(anim('a'), still('b')), false);
  assert.equal(SHL.shouldReplaceBorrowed(still('a'), anim('b')), true);
  assert.equal(SHL.shouldReplaceBorrowed(still('a'), still('b')), true);
  assert.equal(SHL.shouldReplaceBorrowed(still('a'), still('a')), false);
  assert.equal(SHL.shouldReplaceBorrowed(still('a'), null), false);
  assert.equal(SHL.nativeCellAnimHint('base-image sticker-img-wrapper sticker-wrapper-static'), false);
  assert.equal(SHL.nativeCellAnimHint('base-image sticker-img-wrapper'), true);
  // 叠加层可换可撤，不消耗非缓存来源
  const chain = SHL.nativeSourceChain({ key: REAL_KEY, urls: [], thumb: THUMB });
  assert.deepEqual(chain.setCache('x'), { kind: 'cache', url: 'x' });
  assert.deepEqual(chain.setCache(''), { kind: 'list', url: THUMB });
});

test('chatCellKey reads the key above the cell host fiber and rejects stale or ambiguous trees', () => {
  const cell = { id: 'chat-cell' };
  const comp = (key) => ({ tag: 11, memoizedProps: { imageSource: { source: { key } } }, return: { tag: 3 } });
  const host = (ret, alt) => ({ tag: 5, stateNode: cell, memoizedProps: { className: 'sticker-img-wrapper' }, return: ret, alternate: alt || null });
  const withFiber = (f) => Object.assign({ id: 'chat-cell' }, { '__reactFiber$x': f });
  let el = withFiber(null);
  const h = host(comp('img_v3_chat_a'));
  h.stateNode = el = withFiber(h);
  assert.equal(SHL.chatCellKey(el), 'img_v3_chat_a');
  // alternate 一侧的 key 不同（上一轮提交的副本）：不采用
  const h2 = host(comp('img_v3_chat_a'));
  const el2 = withFiber(h2);
  h2.stateNode = el2;
  h2.alternate = { tag: 5, stateNode: el2, memoizedProps: {}, return: comp('img_v3_chat_b') };
  assert.equal(SHL.chatCellKey(el2), '');
  // 外层宿主节点之上的数据不算
  const h3 = host({ tag: 5, memoizedProps: {}, return: comp('img_v3_outer') });
  const el3 = withFiber(h3);
  h3.stateNode = el3;
  assert.equal(SHL.chatCellKey(el3), '');
  assert.equal(SHL.chatCellKey({}), '');
});

test('set ids of toolbar tabs and keys of rendered native cells are read from the committed tree', () => {
  const tabEls = [{ id: 'plus' }, { id: 'emoji' }, { id: 'fav' }, { id: 'set' }];
  const tabFiber = (el, props, children) => {
    const host = panelFiber({ className: 'tab' }, { tag: 5, children: children || [] });
    host.stateNode = el;
    return panelFiber(props || {}, { children: [host] });
  };
  const cellEl = { id: 'cell' };
  const cellHost = panelFiber({ className: 'base-image sticker-img-wrapper' }, { tag: 5 });
  cellHost.stateNode = cellEl;
  const cellComp = panelFiber({ imageSource: { source: { key: 'img_v3_cell_a' } } }, { children: [cellHost] });
  const outerHost = panelFiber({ className: 'sticker-preview-img' }, { tag: 5, children: [cellComp] });
  const listComp = panelFiber({ image: { key: 'img_v3_outer' } }, { children: [outerHost] }); // 外层宿主节点之上的数据不算
  const host = panelFiber({ className: 'emoji' }, { tag: 5, children: [
    tabFiber(tabEls[0]), tabFiber(tabEls[1]), tabFiber(tabEls[2]),
    tabFiber(tabEls[3], { stickerSet: { stickerSetId: '9001', title: 't' } }),
    listComp,
  ] });
  assert.deepEqual(SHL.toolbarItemSetIds(host, tabEls), ['', '', '', '9001']);
  assert.deepEqual(SHL.nativeCellKeys(host), [{ node: cellEl, key: 'img_v3_cell_a' }]);
  // 贴纸本身带 stickerSetId（有图片 key）时不当作包
  const stickerTab = tabFiber(tabEls[0], { sticker: fakeNativeSticker('img_v3_x', { setId: '77' }) });
  assert.deepEqual(SHL.toolbarItemSetIds(panelFiber({}, { tag: 5, children: [stickerTab] }), tabEls.slice(0, 1)), ['']);
  assert.deepEqual(SHL.nativeCellKeys(null), []);
  assert.deepEqual(SHL.toolbarItemSetIds(null, tabEls), ['', '', '', '']);
});

test('per-cell image results are summarized without keys or addresses', () => {
  const out = SHL.summarizeCellResults([
    { section: 'favorites', index: 0, source: 'small', result: 'error', key: 'img_v3_secret' },
    { section: 'favorites', index: 1, source: 'live', result: 'ok' },
    { section: 'lark', index: 0, source: 'none', result: 'no_source', set: 1 },
    { section: 'evil', index: 0, source: 'x', result: 'y' },
  ]);
  assert.deepEqual(out.totals, { 'favorites.small.error': 1, 'favorites.live.ok': 1, 'lark.none.no_source': 1 });
  assert.equal(out.rows.length, 3);
  assert.equal(out.rows[2].set, 1);
  assert.ok(!JSON.stringify(out).includes('img_v3'));
  const full = SHL.summarizePanelData([], [], 0, 'stickers', {
    tabs: { method: 'set_count', emoji: 1, favorites: 2 }, harvest: { cells: 3 }, cells: [{ section: 'recent', index: 2, source: 'cache', result: 'ok' }],
  });
  assert.deepEqual(full.cells.rows, [{ section: 'recent', index: 2, source: 'cache', result: 'ok' }]);
  assert.equal(full.tabs.favorites, 2);
  assert.equal(full.harvest.cells, 3);
});

// ---------------------------------------------------------------- AKKIA-864：飞书收藏即时刷新与删除（虚构数据）

function fakeStore() {
  const seen = [];
  return { seen, getState() { return {}; }, subscribe() { return () => {}; }, dispatch(a) { seen.push(a); return 'ret:' + (a && a.type); } };
}

test('favoritesFromAction only accepts CUSTOMIZED_STICKERS_CHANGE with an object array payload', () => {
  const list = [fakeNativeSticker('img_v3_a')];
  assert.equal(SHL.favoritesFromAction({ type: 'CUSTOMIZED_STICKERS_CHANGE', payload: list }), list);
  assert.deepEqual(SHL.favoritesFromAction({ type: 'CUSTOMIZED_STICKERS_CHANGE', payload: [] }), []);
  assert.equal(SHL.favoritesFromAction({ type: 'OTHER', payload: list }), null);
  assert.equal(SHL.favoritesFromAction({ type: 'CUSTOMIZED_STICKERS_CHANGE', payload: {} }), null);
  assert.equal(SHL.favoritesFromAction({ type: 'CUSTOMIZED_STICKERS_CHANGE', payload: [null] }), null);
  assert.equal(SHL.favoritesFromAction(() => {}), null);
});

test('hookStoreDispatch passes every action through, reports favorites changes and restores cleanly', () => {
  const store = fakeStore();
  const origDispatch = store.dispatch;
  const pushed = [];
  const restore = SHL.hookStoreDispatch(store, (l) => pushed.push(l));
  const list = [fakeNativeSticker('img_v3_a')];
  assert.equal(store.dispatch({ type: 'X' }), 'ret:X');
  assert.equal(store.dispatch({ type: 'CUSTOMIZED_STICKERS_CHANGE', payload: list }), 'ret:CUSTOMIZED_STICKERS_CHANGE');
  assert.deepEqual(store.seen.map((a) => a.type), ['X', 'CUSTOMIZED_STICKERS_CHANGE']);
  assert.deepEqual(pushed, [list]);
  // 回调出错不影响飞书的派发
  const bad = fakeStore();
  SHL.hookStoreDispatch(bad, () => { throw new Error('boom'); });
  assert.equal(bad.dispatch({ type: 'CUSTOMIZED_STICKERS_CHANGE', payload: [] }), 'ret:CUSTOMIZED_STICKERS_CHANGE');
  restore();
  assert.equal(store.dispatch, origDispatch);
  // 被别人再包一层后还原：不拆别人的包装，只停止回调
  const s2 = fakeStore();
  const got = [];
  const r2 = SHL.hookStoreDispatch(s2, (l) => got.push(l));
  const ours = s2.dispatch;
  s2.dispatch = function (a) { return ours.call(this, a); };
  const theirs = s2.dispatch;
  r2();
  assert.equal(s2.dispatch, theirs);
  s2.dispatch({ type: 'CUSTOMIZED_STICKERS_CHANGE', payload: [] });
  assert.deepEqual(got, []);
});

// 虚构的 Fiber 树：Provider(store) > Connect(ex) > ex 实例（deleteSticker + props.customizedStickers）
function fakeFavoritesTree(list, opts) {
  const o = opts || {};
  const store = fakeStore();
  const inst = { props: { customizedStickers: list }, deleteSticker: o.deleteSticker || (async () => {}) };
  const exFiber = { tag: 1, stateNode: inst, memoizedProps: inst.props, child: null, sibling: null };
  const other = { tag: 0, memoizedProps: { context: { todoStore: fakeStore(), name: 'x' } }, child: null, sibling: null };
  const provider = { tag: 10, memoizedProps: { store }, child: exFiber, sibling: other };
  const root = { tag: 3, memoizedProps: null, child: provider, sibling: null };
  if (o.twoOwners) {
    const inst2 = { props: { customizedStickers: list }, deleteSticker: async () => {} };
    other.child = { tag: 1, stateNode: inst2, memoizedProps: inst2.props, child: null, sibling: null };
  }
  return { root, store, inst };
}

test('findStores finds props.store and stores inside props.context; findFavoritesOwner needs a unique list owner', () => {
  const list = [fakeNativeSticker('img_v3_a')];
  const t = fakeFavoritesTree(list);
  const stores = SHL.findStores(t.root);
  assert.equal(stores.length, 2);
  assert.ok(stores.includes(t.store));
  const owner = SHL.findFavoritesOwner(t.root);
  assert.equal(owner.inst, t.inst);
  assert.equal(owner.list, list);
  assert.equal(SHL.findFavoritesOwner(fakeFavoritesTree(list, { twoOwners: true }).root), null);
  assert.equal(SHL.findFavoritesOwner(null), null);
});

test('pickFavoriteTarget requires both image key and stickerId to match exactly one favorite', () => {
  const a = fakeNativeSticker('img_v3_a');
  const b = fakeNativeSticker('img_v3_b');
  const list = [a, b];
  assert.equal(SHL.pickFavoriteTarget(list, 'img_v3_b', 's-img_v3_b'), b);
  assert.equal(SHL.pickFavoriteTarget(list, 'img_v3_b', 's-img_v3_a'), null); // key 与编号不对应
  assert.equal(SHL.pickFavoriteTarget(list, 'img_v3_c', 's-img_v3_c'), null);
  assert.equal(SHL.pickFavoriteTarget([a, { ...a }], 'img_v3_a', 's-img_v3_a'), null); // 不唯一时不猜
  assert.equal(SHL.pickFavoriteTarget(list, '', 's-img_v3_a'), null);
});

// state：{ seq, pushed, ownerList, waits }；owner 为原生列表组件的替身
function favDeps(state, owner) {
  return {
    findOwner: () => owner,
    pushSeq: () => state.seq || 0,
    latestPush: () => state.pushed || null,
    ownerList: () => (state.ownerList === undefined ? (owner && owner.list) : state.ownerList),
    wait: () => { state.waits = (state.waits || 0) + 1; return Promise.resolve(); },
    stepMs: 100,
    timeoutMs: 500,
  };
}

const TARGET_B = { key: 'img_v3_b', stickerId: 's-img_v3_b' };

test('deleteNativeFavorite passes the original favorite object and a lock stub, then confirms by a list pushed after the call', async () => {
  const a = fakeNativeSticker('img_v3_a');
  const b = fakeNativeSticker('img_v3_b');
  const state = {};
  const calls = [];
  const owner = {
    list: [a, b],
    inst: {
      deleteSticker(sticker, lock) {
        calls.push(sticker);
        assert.equal(typeof lock.lock, 'function');
        assert.equal(typeof lock.unlock, 'function');
        lock.unlock();
        // 飞书在调用内同步派发 CUSTOMIZED_STICKERS_CHANGE：新列表去掉这一张
        state.seq = 1;
        state.pushed = owner.list.filter((s) => s !== sticker);
        return Promise.resolve();
      },
    },
  };
  const res = await SHL.deleteNativeFavorite(favDeps(state, owner), TARGET_B);
  assert.deepEqual(res, { ok: true, reason: '', list: [a] });
  assert.equal(res.list, state.pushed); // 返回确认用的那份新列表
  assert.deepEqual(calls, [b]);
  assert.deepEqual(state.pushed, [a]); // 只删了目标，列表即时更新
});

test('deleteNativeFavorite also accepts the native list component switching to a new array without the target', async () => {
  const a = fakeNativeSticker('img_v3_a');
  const b = fakeNativeSticker('img_v3_b');
  const state = {};
  const owner = { list: [a, b], inst: { deleteSticker() { state.ownerList = [a]; return new Promise(() => {}); } } };
  const res = await SHL.deleteNativeFavorite(favDeps(state, owner), TARGET_B);
  assert.equal(res.ok, true);
  assert.equal(res.list, state.ownerList);
});

test('deleteNativeFavorite times out from the call even if the native promise never settles, and swallows late rejections', async () => {
  const b = fakeNativeSticker('img_v3_b');
  const state = {};
  let reject;
  const owner = { list: [b], inst: { deleteSticker() { return new Promise((_, rj) => { reject = rj; }); } } };
  const res = await SHL.deleteNativeFavorite(favDeps(state, owner), TARGET_B);
  assert.deepEqual(res, { ok: false, reason: 'not_confirmed' });
  assert.equal(state.waits, 5); // 500 ms / 100 ms，从调用起计时
  reject(new Error('late'));
  await new Promise((r) => setImmediate(r)); // 迟到的拒绝不会成为未处理的 rejection
});

test('deleteNativeFavorite never trusts lists from before the call', async () => {
  const b = fakeNativeSticker('img_v3_b');
  const noopOwner = () => ({ list: [b], inst: { deleteSticker() { return Promise.resolve(); } } });
  // 调用前已有一份不含目标的旧推送 / 缓存，调用后没有新推送：不算成功
  const stalePush = { seq: 3, pushed: [] };
  assert.deepEqual(await SHL.deleteNativeFavorite(favDeps(stalePush, noopOwner()), TARGET_B), { ok: false, reason: 'not_confirmed' });
  // 原生列表组件的数组没换（旧缓存不变）：不算成功
  const sameList = {};
  assert.deepEqual(await SHL.deleteNativeFavorite(favDeps(sameList, noopOwner()), TARGET_B), { ok: false, reason: 'not_confirmed' });
  // 调用后来了新推送但仍含目标（别的变化）：继续等，最终未确认
  const owner = noopOwner();
  const unrelated = {};
  owner.inst.deleteSticker = () => { unrelated.seq = 1; unrelated.pushed = [b]; return Promise.resolve(); };
  assert.deepEqual(await SHL.deleteNativeFavorite(favDeps(unrelated, owner), TARGET_B), { ok: false, reason: 'not_confirmed' });
});

test('deleteNativeFavorite never calls delete without an exact target and reports failures for the fallback', async () => {
  const a = fakeNativeSticker('img_v3_a');
  let called = 0;
  const owner = { list: [a], inst: { deleteSticker() { called++; return Promise.resolve(); } } };
  // 找不到原生列表组件
  assert.deepEqual(await SHL.deleteNativeFavorite(favDeps({}, null), { key: 'img_v3_a', stickerId: 's-img_v3_a' }),
    { ok: false, reason: 'no_owner' });
  // 列表里没有对应的这一张：不调用删除
  assert.deepEqual(await SHL.deleteNativeFavorite(favDeps({}, owner), { key: 'img_v3_x', stickerId: 's-img_v3_x' }),
    { ok: false, reason: 'not_found' });
  assert.equal(called, 0);
  // 调用同步抛错
  const throwing = { list: [a], inst: { deleteSticker() { throw new Error('x'); } } };
  assert.deepEqual(await SHL.deleteNativeFavorite(favDeps({}, throwing), { key: 'img_v3_a', stickerId: 's-img_v3_a' }),
    { ok: false, reason: 'call_failed' });
  Object.keys(SHL.FAVORITE_DELETE_REASONS).forEach((k) => assert.ok(SHL.FAVORITE_DELETE_REASONS[k]));
});

test('favorites shown after a native change follow the pushed list, not the stale cached one', () => {
  // 实机探测：增删后原生面板外层缓存的列表落后一拍，派发的新列表才是最新的
  const stale = [fakeNativeSticker('img_v3_new'), fakeNativeSticker('img_v3_a')];
  const pushed = [fakeNativeSticker('img_v3_a')];
  const store = fakeStore();
  let latest = null;
  SHL.hookStoreDispatch(store, (l) => { latest = l; });
  store.dispatch({ type: SHL.FAVORITES_CHANGE_ACTION, payload: pushed });
  const shown = SHL.favoriteEntries(latest || stale).map((e) => e.item.key);
  assert.deepEqual(shown, ['img_v3_a']);
});

// ---- Emoji 搜索：中文名、英文 key、全拼与首字母（以下名称与 key 为测试用例）
test('emojiPinyin converts Han characters to full pinyin and initials', () => {
  assert.deepEqual(SHL.emojiPinyin('微笑'), { full: 'weixiao', initials: 'wx' });
  assert.deepEqual(SHL.emojiPinyin('吃瓜群众'), { full: 'chiguaqunzhong', initials: 'cgqz' });
  // 字母数字原样保留，Emoji 与标点作为分隔
  assert.deepEqual(SHL.emojiPinyin('OK！点赞😀'), { full: 'ok dianzan ', initials: 'ok dz ' });
  assert.deepEqual(SHL.emojiPinyin(''), { full: '', initials: '' });
});

test('normalizeEmojiQuery lowercases and strips tones and separators', () => {
  assert.deepEqual(SHL.normalizeEmojiQuery('  Wēi Xiào '), { raw: 'wei xiao', compact: 'weixiao' });
  assert.deepEqual(SHL.normalizeEmojiQuery('lǜ'), { raw: 'lv', compact: 'lv' });
  assert.deepEqual(SHL.normalizeEmojiQuery("xi'an"), { raw: "xi'an", compact: 'xian' });
});

test('searchEmojis matches name, key, full pinyin and initials, ranked by match quality', () => {
  const entries = [
    { key: 'LAUGH', name: '大笑' },
    { key: 'SMILE', name: '微笑' },
    { key: 'WATERMELON', name: '吃瓜群众' },
    { key: 'THUMBSUP', name: '赞' },
    { key: 'FINGERHEART', name: 'Fingerheart' },
  ];
  const keys = (q) => SHL.searchEmojis(entries, q, (e) => [e.name, e.key]).map((e) => e.key);
  assert.deepEqual(keys('微'), ['SMILE']);
  assert.deepEqual(keys('smile'), ['SMILE']);
  assert.deepEqual(keys('wx'), ['SMILE']);
  assert.deepEqual(keys('weixiao'), ['SMILE']);
  assert.deepEqual(keys('Wēi Xiào'), ['SMILE']);
  assert.deepEqual(keys('cgqz'), ['WATERMELON']);
  assert.deepEqual(keys('finger heart'), ['FINGERHEART']);
  // 完全相等优先于前缀，前缀优先于包含；同档保持原顺序
  assert.deepEqual(keys('xiao'), ['LAUGH', 'SMILE']);
  assert.deepEqual(keys('zan'), ['THUMBSUP']);
  assert.deepEqual(keys('不存在'), []);
  // 空搜索词原样返回（拷贝）
  assert.deepEqual(keys(''), ['LAUGH', 'SMILE', 'WATERMELON', 'THUMBSUP', 'FINGERHEART']);
  // 非 ASCII 搜索词不走拼音
  assert.deepEqual(SHL.emojiMatchRank(['微笑'], 'ｗｘ'), -1);
  assert.equal(SHL.emojiMatchRank(['SMILE'], 'SMILE'), 0);
  assert.equal(SHL.emojiMatchRank(['SMILE'], 'sm'), 1);
  assert.equal(SHL.emojiMatchRank(null, 'sm'), -1);
});

test('findNativeAddButton only returns the single native ＋ outside StickerHub nodes', () => {
  const btn = (inOurs) => ({ click() {}, closest: (sel) => (inOurs && sel === '[data-stickerhub]' ? {} : null) });
  const native = btn(false);
  const rootOf = (nodes) => ({ querySelectorAll: (sel) => { assert.equal(sel, SHL.NATIVE_ADD_FAVORITE_SEL); return nodes; } });
  assert.equal(SHL.findNativeAddButton(rootOf([native])), native);
  assert.equal(SHL.findNativeAddButton(rootOf([native, btn(true)])), native); // 我们自己的节点不算
  assert.equal(SHL.findNativeAddButton(rootOf([native, btn(false)])), null); // 不唯一时不点
  assert.equal(SHL.findNativeAddButton(rootOf([])), null);
  assert.equal(SHL.findNativeAddButton(null), null);
  assert.equal(SHL.NATIVE_ADD_FAVORITE_SEL, '.customized-sticker-item.add-sticker-btn');
});

// ---- AKKIA-868 Emoji 页：原生 Emoji、后端 Emoji 包、分区、插入回退链、最近使用编解码（以下数据均为虚构）
function fakeEmojis() {
  return {
    OK: { key: 'OK', text: 'OK', imageKey: 'emoji_ok_v2.png', isDeleted: false, skinKeys: [] },
    THUMBSUP: { key: 'THUMBSUP', text: '赞', imageKey: 'emoji_thumbsup_v2.png', isDeleted: false, skinKeys: ['LightThumbsup'] },
    LightThumbsup: { key: 'LightThumbsup', text: '赞', imageKey: 'emoji_lightthumbsup_v2.png', isDeleted: false, skinKeys: [] },
    FACEPALM: { key: 'FACEPALM', text: '捂脸', imageKey: 'emoji_facepalm.png', isDeleted: false, skinKeys: [] },
    GONE: { key: 'GONE', text: '下线', imageKey: 'emoji_gone.png', isDeleted: true, skinKeys: [] },
    BAD: { key: 'BAD', text: '坏图', imageKey: '../x.png', isDeleted: false, skinKeys: [] },
  };
}

test('emojiRecord validates key and image key and skips deleted emojis', () => {
  assert.deepEqual(SHL.emojiRecord({ key: 'OK', text: ' O  K ', imageKey: 'emoji_ok.png' }), { key: 'OK', text: 'O K', imageKey: 'emoji_ok.png' });
  assert.deepEqual(SHL.emojiRecord({ key: 'X1', imageKey: 'v3_fake' }), { key: 'X1', text: 'X1', imageKey: 'v3_fake' });
  assert.equal(SHL.emojiRecord({ key: 'A', imageKey: 'a.png', isDeleted: true }), null);
  assert.equal(SHL.emojiRecord({ key: 'a b', imageKey: 'a.png' }), null);
  assert.equal(SHL.emojiRecord({ key: 'A', imageKey: 'a/../b' }), null);
  assert.equal(SHL.emojiRecord(null), null);
});

test('nativeEmojiSet keeps native order, drops unknown keys and reads frequent list', () => {
  const emojis = fakeEmojis();
  const set = SHL.nativeEmojiSet(
    [{ type: 1, title: '默认表情', keys: ['OK', 'THUMBSUP', 'GONE', 'MISSING', 'BAD', 'FACEPALM', 'OK'], emojis }],
    { keys: ['FACEPALM', 'NOPE'], emojis },
  );
  assert.deepEqual(set.groups, [{ title: '默认表情', keys: ['OK', 'THUMBSUP', 'FACEPALM'] }]);
  assert.deepEqual(set.frequent, ['FACEPALM']);
  assert.equal(set.emojis.THUMBSUP.text, '赞');
  assert.equal(set.source, 'panel');
  assert.equal(SHL.nativeEmojiSet([], null), null);
  assert.equal(SHL.nativeEmojiSet([{ title: 'x', keys: ['NOPE'], emojis: {} }], null), null);
  // 本机缓存往返
  const restored = SHL.restoreNativeEmojiSet(JSON.parse(JSON.stringify(set)));
  assert.deepEqual(restored.groups, set.groups);
  assert.deepEqual(restored.frequent, ['FACEPALM']);
  assert.equal(SHL.restoreNativeEmojiSet({ groups: 'x' }), null);
});

test('nativeEmojiFromSdk drops deleted emojis and skin variants, keeps map order', () => {
  const set = SHL.nativeEmojiFromSdk({ contextId: 'c', data: { emojis: fakeEmojis(), version: 5 } });
  assert.deepEqual(set.groups, [{ title: '飞书表情', keys: ['OK', 'THUMBSUP', 'FACEPALM'] }]);
  assert.equal(set.source, 'sdk');
  assert.deepEqual(SHL.nativeEmojiFromSdk({ emojis: { OK: fakeEmojis().OK } }).groups[0].keys, ['OK']);
  assert.equal(SHL.nativeEmojiFromSdk({ data: {} }), null);
  assert.equal(SHL.nativeEmojiFromSdk(null), null);
});

// 虚构的 Fiber 树：弹层组件（类组件，addEmoji + props.editor）> 面板宿主 > 分组 hooks / 最常使用 hooks
function fakeEmojiTree(opts) {
  const o = opts || {};
  const calls = [];
  const editor = { execCommand(name, data) { calls.push(['execCommand', name, data]); return o.execResult; } };
  const owner = {
    props: { editor, onEmojiClick(e, t, k, l) { calls.push(['onEmojiClick', t, k, l]); } },
    addEmoji(t, k, l) { calls.push(['addEmoji', t, k, l, this === owner]); if (o.addThrows) throw new Error('x'); },
  };
  const emojis = fakeEmojis();
  const hook = (value, next) => ({ memoizedState: value, next: next || null });
  const groupsFiber = { tag: 0, memoizedProps: {}, memoizedState: hook(0, hook([{ type: 1, title: '默认表情', keys: ['OK', 'FACEPALM'], emojis }])) };
  const frequentFiber = { tag: 0, memoizedProps: {}, memoizedState: hook([{ keys: ['FACEPALM'], emojis }, () => {}]) };
  groupsFiber.sibling = frequentFiber;
  const host = { tag: 5, memoizedProps: {}, child: groupsFiber };
  const popup = { tag: 1, stateNode: owner, memoizedProps: owner.props };
  const mid = { tag: 0, memoizedProps: {} };
  return { host, path: [popup, mid, host], calls, editor, owner };
}

test('findNativeEmojiData finds groups, frequent list and the inserter without calling anything', () => {
  const t = fakeEmojiTree();
  const found = SHL.findNativeEmojiData(t.host, { path: t.path });
  assert.equal(found.groups[0].title, '默认表情');
  assert.deepEqual(found.frequent.keys, ['FACEPALM']);
  assert.equal(found.inserter.owner, t.owner);
  assert.equal(found.inserter.editor, t.editor);
  assert.equal(typeof found.inserter.onEmojiClick, 'function');
  assert.deepEqual(t.calls, []);
  const set = SHL.nativeEmojiSet(found.groups, found.frequent);
  assert.deepEqual(set.groups[0].keys, ['OK', 'FACEPALM']);
  assert.deepEqual(SHL.findNativeEmojiData(null), { groups: null, frequent: null, inserter: null });
  assert.equal(SHL.findNativeEmojiData(t.host, { path: [t.host] }).inserter, null);
});

test('insertEmoji tries addEmoji, then execCommand, then onEmojiClick', () => {
  const emoji = { key: 'FACEPALM', text: '捂脸' };
  let t = fakeEmojiTree();
  let ins = SHL.findNativeEmojiData(t.host, { path: t.path }).inserter;
  assert.equal(SHL.insertEmoji(ins, emoji), 'addEmoji');
  assert.deepEqual(t.calls, [['addEmoji', '[捂脸]', 'FACEPALM', 'FACEPALM', true]]);

  t = fakeEmojiTree({ addThrows: true });
  ins = SHL.findNativeEmojiData(t.host, { path: t.path }).inserter;
  assert.equal(SHL.insertEmoji(ins, emoji), 'execCommand');
  assert.deepEqual(t.calls[1], ['execCommand', 'emoji', { text: '[捂脸]', key: 'FACEPALM', larkEmojiKey: 'FACEPALM' }]);

  t = fakeEmojiTree({ addThrows: true, execResult: false });
  ins = SHL.findNativeEmojiData(t.host, { path: t.path }).inserter;
  assert.equal(SHL.insertEmoji(ins, emoji), 'onEmojiClick');
  assert.deepEqual(t.calls[2], ['onEmojiClick', '[捂脸]', 'FACEPALM', 'FACEPALM']);

  assert.equal(SHL.insertEmoji({ addEmoji: null, editor: null, onEmojiClick: null }, emoji), '');
  assert.equal(SHL.insertEmoji(null, emoji), '');
  assert.equal(SHL.insertEmoji(ins, { key: 'bad key', text: 'x' }), '');
  // 没有名称时用 key
  t = fakeEmojiTree();
  ins = SHL.findNativeEmojiData(t.host, { path: t.path }).inserter;
  SHL.insertEmoji(ins, { key: '7000000000000000001' });
  assert.equal(t.calls[0][1], '[7000000000000000001]');
});

test('emoji image sources are limited to the native channel and our own signed media URLs', () => {
  assert.equal(SHL.nativeEmojiSrc('emoji_ok_v2.png'), 'native-resource://sdk/image?key=emoji_ok_v2.png');
  assert.equal(SHL.nativeEmojiSrc('../x'), '');
  const server = 'https://sticker.example.com';
  const good = server + '/api/emoji-media/12?u=3&exp=1700000000&sig=abcdef0123';
  assert.equal(SHL.emojiMediaUrl(good, server + '/'), good);
  assert.equal(SHL.emojiMediaUrl('https://evil.example.com/api/emoji-media/12?sig=a', server), '');
  assert.equal(SHL.emojiMediaUrl(server + '/api/media/12?sig=a', server), '');
  assert.equal(SHL.emojiMediaUrl(server + '/api/emoji-media/12/../x', server), '');
  assert.equal(SHL.emojiMediaUrl(good, ''), '');
});

function fakeEmojiPacks(server) {
  return {
    version: 1, revision: 5,
    packs: [
      {
        id: 'fake-cats', name: '猫猫', groups: [{ id: 'cats', name: '猫猫日常' }],
        items: [
          { key: '7000000000000000001', label: '猫猫点头', group: 'cats', url: server + '/api/emoji-media/1?u=1&exp=2&sig=ab' },
          { key: '7000000000000000002', label: '猫猫摇头', group: 'cats', url: 'https://evil.example.com/x.png' },
          { key: 'bad key', label: 'x', url: server + '/api/emoji-media/3?u=1&exp=2&sig=ab' },
          { key: 'FACEPALM', label: '猫猫捂脸', url: server + '/api/emoji-media/4?u=1&exp=2&sig=ab' },
        ],
      },
      { id: 'empty', name: '空包', items: [] },
      { id: '../bad', name: 'x', items: [{ key: 'A', url: server + '/api/emoji-media/5?u=1&exp=2&sig=ab' }] },
    ],
  };
}

test('parseEmojiPacks keeps valid items with our own image URLs', () => {
  const server = 'https://sticker.example.com';
  const packs = SHL.parseEmojiPacks(fakeEmojiPacks(server), server);
  assert.equal(packs.length, 1);
  assert.deepEqual(packs[0].items.map((i) => [i.key, i.text, i.group]), [
    ['7000000000000000001', '猫猫点头', 'cats'],
    ['FACEPALM', '猫猫捂脸', ''],
  ]);
  assert.deepEqual(packs[0].groups, { cats: '猫猫日常' });
  assert.equal(SHL.parseEmojiPacks({}, server), null);
});

test('buildEmojiSections orders recent, native groups and packs, and searches across both', () => {
  const server = 'https://sticker.example.com';
  const emojis = fakeEmojis();
  const native = SHL.nativeEmojiSet([{ title: '默认表情', keys: ['OK', 'THUMBSUP', 'FACEPALM'], emojis }], null);
  const packs = SHL.parseEmojiPacks(fakeEmojiPacks(server), server);
  const sections = SHL.buildEmojiSections({ recent: ['7000000000000000001', 'UNKNOWN', 'OK'], native, packs, query: '' });
  assert.deepEqual(sections.map((s) => [s.key, s.kind, s.entries.length]), [
    ['e-recent', 'emoji-recent', 2],
    ['e-native:0', 'emoji-native', 3],
    ['e-pack:fake-cats', 'emoji-pack', 2],
  ]);
  assert.deepEqual(sections[0].entries.map((e) => [e.key, e.source]), [['7000000000000000001', 'pack'], ['OK', 'native']]);
  assert.equal(sections[1].entries[0].src, 'native-resource://sdk/image?key=emoji_ok_v2.png');
  assert.equal(sections[2].cover, sections[2].entries[0].src);
  // 同一 key 在原生与后端包里都有时，最近使用按原生显示
  const recent = SHL.buildEmojiSections({ recent: ['FACEPALM'], native, packs })[0].entries;
  assert.deepEqual(recent.map((e) => [e.text, e.source]), [['捂脸', 'native']]);
  // 搜索：中文、拼音首字母、英文 key；同一 key 只出现一次
  const search = (q) => SHL.buildEmojiSections({ native, packs, query: q })[0].entries.map((e) => e.key);
  assert.deepEqual(search('wl'), ['FACEPALM']);
  assert.deepEqual(search('猫猫'), ['7000000000000000001']);
  assert.deepEqual(search('mmdt'), ['7000000000000000001']);
  assert.deepEqual(search('thumbs'), ['THUMBSUP']);
  // 读不到原生 Emoji 时保留一个标记为不可用的分区
  const none = SHL.buildEmojiSections({ recent: [], native: null, packs: [] });
  assert.deepEqual(none.map((s) => [s.key, Boolean(s.unavailable)]), [['e-recent', false], ['e-native:none', true]]);
});

test('emoji recents reuse the recent store with their own codec and endpoint', () => {
  const codec = SHL.EMOJI_RECENT_CODEC;
  let store = SHL.recordRecentOp(null, { op: 'use', entry: 'OK' }, 'fp1', 1000, codec);
  store = SHL.recordRecentOp(store, { op: 'use', entry: 'FACEPALM' }, 'fp1', 2000, codec);
  store = SHL.recordRecentOp(store, { op: 'use', entry: '1:2' }, 'fp1', 3000, codec);
  store = SHL.recordRecentOp(store, { op: 'pack', id: 'pack:1' }, 'fp1', 4000, codec);
  assert.deepEqual(SHL.recentView(store, 'fp1'), ['FACEPALM', 'OK']);
  store = SHL.recordRecentOp(store, { op: 'remove', id: 'OK' }, 'fp1', 5000, codec);
  assert.deepEqual(SHL.recentView(store, 'fp1'), ['FACEPALM']);
  const migrated = SHL.migrateRecentStore(JSON.parse(JSON.stringify(store)), codec);
  assert.deepEqual(SHL.recentView(migrated, 'fp1'), ['FACEPALM']);
  assert.equal(codec.url('https://sticker.example.com/'), 'https://sticker.example.com/api/sync/recent-emoji');
});

test('emoji recent sync posts to the emoji endpoint and adopts the server list', async () => {
  const requests = [];
  let store = SHL.recordRecentOp(null, { op: 'use', entry: 'FACEPALM' }, 'fp1', 1000, SHL.EMOJI_RECENT_CODEC);
  const sync = SHL.createRecentSync({
    codec: SHL.EMOJI_RECENT_CODEC,
    fetch: async (url, init) => {
      requests.push([url, init.method, init.body && JSON.parse(init.body)]);
      return { ok: true, status: 200, json: async () => ({ account: '7', items: [{ id: 'FACEPALM', used_at: 1000 }, { id: 'OK', used_at: 900 }, { id: 'native:x', used_at: 1 }] }) };
    },
    now: () => 5000,
    context: () => ({ server: 'https://sticker.example.com', fp: 'fp1', token: 'shst_fake' }),
    getStore: () => store,
    setStore: (s) => { store = s; },
  });
  assert.equal(await sync.sync(), 'ok');
  assert.deepEqual(requests[0], ['https://sticker.example.com/api/sync/recent-emoji', 'POST', { used: [{ id: 'FACEPALM', used_at: 1000 }], removed: [] }]);
  assert.deepEqual(SHL.recentView(store, 'fp1'), ['FACEPALM', 'OK']);
});

test('describeEmojiNodes records how emoji nodes render without reading text', () => {
  const node = (tag, cls, extra) => Object.assign({ nodeType: 1, tagName: tag.toUpperCase(), className: cls, attributes: [{ name: 'class', value: cls }, { name: 'data-key', value: 'FACEPALM' }] }, extra || {});
  const img = node('img', 'larkw-emoji__img', { src: 'native-resource://x', complete: true, naturalWidth: 0, naturalHeight: 0 });
  const span = node('span', 'lark-emoji-wrapper');
  const scope = { querySelectorAll: (sel) => { assert.equal(sel, 'img, [class*="emoji"]'); return [span, img]; } };
  const rows = SHL.describeEmojiNodes(scope, () => ({ width: '20px', height: '20px', backgroundImage: 'none', display: 'inline-block' }), 4);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].natural, [0, 0]);
  assert.equal(rows[1].complete, true);
  assert.equal(rows[1].attrs['data-key'], 'FACEPALM');
  assert.equal(rows[0].style.w, '20px');
  assert.deepEqual(SHL.describeEmojiNodes(null), []);
});

test('emoji rows use their own grid column count', () => {
  assert.match(SHL.panelCss(), new RegExp('\\.shl-row-emoji\\{grid-template-columns:repeat\\(' + SHL.EMOJI_COLUMNS + ',1fr\\)'));
});

test('emoji grid matches the native panel: 9 columns, 24px icons, 36px rows', () => {
  assert.equal(SHL.EMOJI_COLUMNS, 9);
  assert.equal(SHL.EMOJI_ROW_PX, 36);
  assert.match(SHL.panelCss(), /\.shl-cell\.shl-emoji img\{width:24px;height:24px\}/);
});

test('emojiResourceKeys returns keys the client knows, batchKeys splits without duplicates', () => {
  const resp = { data: { emojis: { '7000000000000000001': { key: '7000000000000000001', imageKey: 'v3_fake' }, GONE: { isDeleted: true } } } };
  assert.deepEqual(SHL.emojiResourceKeys(resp, ['7000000000000000001', 'GONE', 'MISSING']), ['7000000000000000001']);
  assert.deepEqual(SHL.emojiResourceKeys({ emojiResources: { A: {} } }, ['A']), ['A']);
  assert.deepEqual(SHL.emojiResourceKeys(null, ['A']), []);
  assert.deepEqual(SHL.batchKeys(['a', 'b', 'a', 'c', 'd'], 2), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(SHL.batchKeys([], 2), []);
});
