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

test('recent list dedupes, caps and resolves against current packs', () => {
  let recent = [];
  recent = SHL.pushRecent(recent, 1, 10);
  recent = SHL.pushRecent(recent, 2, 20);
  recent = SHL.pushRecent(recent, 1, 10);
  assert.deepEqual(recent, ['1:10', '2:20']);
  assert.equal(SHL.pushRecent(['a', 'b', 'c'], 9, 9, 2).length, 2);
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
  assert.deepEqual(SHL.recentForConfig({ fp: a, list: ['1:1'] }, a), ['1:1']);
  assert.deepEqual(SHL.recentForConfig({ fp: a, list: ['1:1'] }, b), []);
  assert.deepEqual(SHL.recentForConfig(['1:1'], a), []);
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
  let node = fakeEl('div', { class: 'leaf ' + 'x'.repeat(300) });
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
  const body = /function diagnosticsText\(\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(body.includes('peekSender('));
  assert.ok(!body.includes('resolveSender('));
  const peek = /function peekSender\(editor\) \{([\s\S]*?)\n {2}\}/.exec(js)[1];
  assert.ok(!/sendCache\s*=/.test(peek));
});
