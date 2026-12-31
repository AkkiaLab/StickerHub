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
