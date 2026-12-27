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

function fakeEl(name, descendants) {
  return { nodeType: 1, name, contains: (o) => o === this || descendants.includes(o) };
}

test('findSendStickerMessage picks the sender closest to the active editor', () => {
  const editorA = { nodeType: 1, name: 'editorA' };
  const editorB = { nodeType: 1, name: 'editorB' };
  const hostA = fakeEl('chatA', [editorA]);
  const hostB = fakeEl('chatB', [editorB]);
  const sendA = () => 'A';
  const sendB = () => 'B';

  const root = fiber(3);
  const app = fiber(0);
  const chatA = fiber(5, {}, hostA);
  const toolbarA = fiber(0, { sendStickerMessage: sendA });
  const chatB = fiber(5, {}, hostB);
  const toolbarB = fiber(0, { sendStickerMessage: sendB });
  link(root, [app]);
  link(app, [chatA, chatB]);
  link(chatA, [toolbarA]);
  link(chatB, [toolbarB]);

  assert.equal(SHL.findSendStickerMessage(root, editorA).fn, sendA);
  assert.equal(SHL.findSendStickerMessage(root, editorB).fn, sendB);
  // 找不到输入框且有多个候选时不猜，避免发错会话
  assert.equal(SHL.findSendStickerMessage(root, { nodeType: 1 }), null);
  assert.equal(SHL.findSendStickerMessage(null, editorA), null);
});

test('findSendStickerMessage returns the only sender when editor is unknown', () => {
  const root = fiber(3);
  const send = () => 1;
  const a = fiber(0);
  const b = fiber(0, { sendStickerMessage: send });
  link(root, [a]);
  link(a, [fiber(0), b]);
  assert.equal(SHL.findSendStickerMessage(root, null).fn, send);
});

test('findSendStickerMessage traverses siblings without relying on return pointers', () => {
  const root = fiber(3);
  const send = () => 1;
  const a = fiber(0);
  const deep = fiber(0);
  const target = fiber(0, { sendStickerMessage: send });
  link(root, [a, fiber(0), fiber(0)]);
  link(a, [deep]);
  link(deep, [fiber(0)]);
  root.child.sibling.sibling.child = target; // 第三个子节点下
  target.return = null; // 旧/缺失的 return 指针不影响遍历
  assert.equal(SHL.findSendStickerMessage(root, null).fn, send);
  assert.equal(SHL.findSendStickerMessage(root, null, 3), null); // 节点数上限生效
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
