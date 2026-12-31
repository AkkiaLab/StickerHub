/*
 * StickerHub 飞书（Lark）macOS 侧边栏。
 *
 * 由 stickerhub_lark.py 注入到 lark-api.asar 的 lark-api-injected.js 中，在聊天页渲染层运行：
 * 从 StickerHub 后端（/api/sync/packs，Bearer Sync Token）同步贴纸包，提供多包 Tab、搜索、
 * 最近使用与手动刷新，点击贴纸经编辑器 Fiber 上的原生 sendStickerMessage 发出 type=10 贴纸。
 * 贴纸还没有飞书 key 时，读取原图经飞书客户端 SDK 命令 UPLOAD_SECURE_IMAGE 上传拿到 token，
 * 立即发送，并异步 PUT /api/sync/items/{id}/feishu-key 上报后端按账号缓存。
 *
 * 注入方式参考 Juns-g/lark-inline-emoji（MIT）：https://github.com/Juns-g/lark-inline-emoji
 *
 * 约束（P0 实测结论）：
 * - 不写入 window.LarkAPI / ShellAPI：两者在飞书 8.x 是不可写、不可配置的只读 Proxy，
 *   本脚本只读取 React Fiber 树，并调用 LarkAPI.transport.callSdkApi 上传图片，不挂钩任何通信层。
 * - 上传（飞书 8.13 实测）：callSdkApi('2108|…|UPLOAD_SECURE_IMAGE', {image: 去掉 data: 前缀的 base64,
 *   path: '', type: 2(POST)}) 返回 {data: {token: 'img_v3_…', width, height}}，token 可直接作为
 *   sendStickerMessage 的 image.origin.key 发出原生贴纸（PNG 与 GIF 均可，GIF 保持动画）。
 * - 飞书桌面端聊天页是 file:// 页面，不做 CORS 拦截，请求也不带可匹配的 Origin：
 *   后端无需配置跨域白名单，鉴权只靠 Sync Token。
 * - 发送用的 key 一律去掉首尾空白与引号，否则网关会以 call kite service fail 拒绝。
 * - 后端地址与 Sync Token 只来自本机配置（侧边栏设置，保存在飞书渲染层 localStorage），
 *   脚本内不写死任何域名。
 * - 版本检测只读取同步接口返回的补丁版本号，不下载或执行任何远程脚本；有新版本时提示用户
 *   复制本地拼出的更新命令到终端执行（改写 App 包需要终端的「App 管理」权限，渲染层无法完成）。
 *
 * 文件末尾：在 Node（单测）中导出纯逻辑函数；在飞书渲染层中启动 UI。
 */
var STICKERHUB_LARK_VERSION = '1.3.0';
var STICKERHUB_LARK_CONFIG = /*__STICKERHUB_LARK_CONFIG__*/null;

var SHL = (function () {
  'use strict';

  var CACHE_MAX_AGE_MS = 50 * 60 * 1000; // 素材签名 URL 有效期 1 小时，提前刷新
  var RECENT_MAX = 40;
  var FIBER_SCAN_LIMIT = 200000;
  var QUOTES = '"\'`“”‘’';
  var VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
  // 拼进终端命令的后端地址只允许 ASCII 主机名与端口，避免任何 shell 元字符
  var COMMAND_SERVER_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/;

  var UPLOAD_SECURE_IMAGE_CMD =
    '2108|media.v1.UploadSecureImageRequest|media.v1.UploadSecureImageResponse|1|UPLOAD_SECURE_IMAGE';
  var UPLOAD_IMAGE_TYPE_POST = 2; // 飞书图片类型枚举 JR：NORMAL=1、POST=2（与编辑器发图一致）
  var FEISHU_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

  // ---------------------------------------------------------------- pure logic

  function normalizeKey(raw) {
    var key = String(raw == null ? '' : raw).trim();
    var changed = true;
    while (key && changed) {
      changed = false;
      if (QUOTES.indexOf(key.charAt(0)) !== -1) { key = key.slice(1).trim(); changed = true; }
      if (key && QUOTES.indexOf(key.charAt(key.length - 1)) !== -1) {
        key = key.slice(0, -1).trim();
        changed = true;
      }
    }
    return key;
  }

  function normalizeServer(raw) {
    var value = String(raw == null ? '' : raw).trim().replace(/\/+$/, '');
    if (!value) return '';
    var m = /^(https?):\/\/([^/?#@\s]+)$/i.exec(value);
    if (!m) return '';
    return m[1].toLowerCase() + '://' + m[2];
  }

  function isHttpUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url);
  }

  function toInt(value, fallback) {
    var n = parseInt(value, 10);
    return isFinite(n) && n > 0 ? n : fallback;
  }

  // 把 /api/sync/packs 的响应整理成侧边栏使用的结构；字段缺失或类型不符的条目被丢弃
  function parseSyncResponse(json) {
    if (!json || typeof json !== 'object' || !Array.isArray(json.packs)) {
      throw new Error('同步接口返回格式无效');
    }
    if (json.version !== 1) throw new Error('同步接口版本不受支持：' + json.version);
    var packs = [];
    json.packs.forEach(function (p) {
      if (!p || typeof p !== 'object' || p.id == null) return;
      var items = [];
      (Array.isArray(p.items) ? p.items : []).forEach(function (it) {
        if (!it || it.id == null || !isHttpUrl(it.url)) return;
        items.push({
          id: it.id,
          packId: p.id,
          emoji: typeof it.emoji === 'string' ? it.emoji : '',
          width: toInt(it.width, 0),
          height: toInt(it.height, 0),
          isAnimated: Boolean(it.is_animated),
          key: normalizeKey(it.feishu_image_key || ''),
          url: it.url,
          thumbUrl: isHttpUrl(it.thumbnail_url) ? it.thumbnail_url : it.url,
        });
      });
      packs.push({
        id: p.id,
        name: String(p.name || p.display_name || p.title || p.set_name || '未命名'),
        coverUrl: isHttpUrl(p.cover_url) ? p.cover_url : (items[0] ? items[0].thumbUrl : ''),
        items: items,
      });
    });
    return {
      generatedAt: toInt(json.generated_at, 0),
      packs: packs,
      latestSidebar: latestSidebarVersion(json),
    };
  }

  // 同步响应中后端内置的侧边栏补丁版本（lark_sidebar.version）；缺失或格式不符时返回空串
  function latestSidebarVersion(json) {
    var info = json && json.lark_sidebar;
    var version = info && typeof info === 'object' && typeof info.version === 'string' ? info.version : '';
    return VERSION_RE.test(version) ? version : '';
  }

  // 比较 X.Y.Z 版本：a>b 返回 1，相等 0，a<b 返回 -1；任一格式无效返回 null
  function compareVersions(a, b) {
    var ma = VERSION_RE.exec(String(a == null ? '' : a));
    var mb = VERSION_RE.exec(String(b == null ? '' : b));
    if (!ma || !mb) return null;
    for (var i = 1; i <= 3; i++) {
      var x = parseInt(ma[i], 10);
      var y = parseInt(mb[i], 10);
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  function isNewerVersion(latest, current) {
    return compareVersions(latest, current) === 1;
  }

  // 侧边栏「复制更新命令」：由本机配置的后端地址在本地拼出，不使用服务端返回的任何文本
  function updateCommand(server) {
    var srv = normalizeServer(server);
    if (!srv || !COMMAND_SERVER_RE.test(srv)) return '';
    return 'curl -fsSL ' + srv + '/api/lark-sidebar/install.sh | sh -s -- --server ' + srv;
  }

  // 后端地址 + Token 的指纹（FNV-1a，仅用于区分配置，不用于安全校验）；缺任一项返回空串
  function configFingerprint(server, token) {
    var srv = normalizeServer(server);
    var tok = String(token == null ? '' : token).trim();
    if (!srv || !tok) return '';
    var h = 0x811c9dc5;
    for (var i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return srv + '|' + h.toString(16);
  }

  // 只有与当前配置指纹一致的缓存/最近记录才可使用，切换地址或 Token 后旧数据自动隔离
  function packsForConfig(cache, fp) {
    return fp && cache && cache.fp === fp && Array.isArray(cache.packs) ? cache.packs : [];
  }

  function recentForConfig(stored, fp) {
    return fp && stored && stored.fp === fp && Array.isArray(stored.list) ? stored.list : [];
  }

  // 同步响应只在仍是最新一次请求、且配置未变化时写回
  function shouldApplySync(reqSeq, latestSeq, reqFp, currentFp) {
    return reqSeq === latestSeq && Boolean(reqFp) && reqFp === currentFp;
  }

  function isCacheStale(cache, nowMs) {
    if (!cache || !cache.fetchedAt || !Array.isArray(cache.packs)) return true;
    return nowMs - cache.fetchedAt > CACHE_MAX_AGE_MS;
  }

  // 搜索：按 emoji 或包名（不区分大小写）；返回 [{pack, item}]
  function searchItems(packs, query) {
    var q = String(query || '').trim().toLowerCase();
    var out = [];
    if (!q) return out;
    (packs || []).forEach(function (pack) {
      var packHit = pack.name.toLowerCase().indexOf(q) !== -1;
      pack.items.forEach(function (item) {
        if (packHit || (item.emoji && item.emoji.indexOf(q) !== -1)) out.push({ pack: pack, item: item });
      });
    });
    return out;
  }

  function recentId(packId, itemId) {
    return String(packId) + ':' + String(itemId);
  }

  function pushRecent(recent, packId, itemId, max) {
    var id = recentId(packId, itemId);
    var list = (Array.isArray(recent) ? recent : []).filter(function (x) { return x !== id; });
    list.unshift(id);
    return list.slice(0, max || RECENT_MAX);
  }

  // 把最近使用记录映射回当前同步结果中的贴纸，已删除/已屏蔽的自动略过
  function resolveRecent(recent, packs) {
    var index = {};
    (packs || []).forEach(function (pack) {
      pack.items.forEach(function (item) { index[recentId(pack.id, item.id)] = { pack: pack, item: item }; });
    });
    var out = [];
    (Array.isArray(recent) ? recent : []).forEach(function (id) { if (index[id]) out.push(index[id]); });
    return out;
  }

  // 与 P0 实测成功的 S5 载荷一致：只有 image.origin.{key,width,height} 被消息内容使用，stickerId 可空
  function buildStickerPayload(item) {
    var key = normalizeKey(item && item.key);
    if (!key) throw new Error('该贴纸没有飞书 image_key');
    var w = toInt(item.width, 240);
    var h = toInt(item.height, 240);
    var empty = { key: '', urls: [], width: 0, height: 0, type: 1, exifOrientation: 0, crypto: '', fsUnit: '' };
    return {
      image: {
        key: key,
        origin: { key: key, urls: [], width: w, height: h, type: 1, exifOrientation: 0, crypto: '', fsUnit: '' },
        thumbnail: empty,
        inlinePreview: '',
        isDestroyed: false,
        sceneId: '0',
      },
      description: '',
      mode: 1,
      hasPaid: false,
      stickerSetId: '',
      stickerId: '',
    };
  }

  // ---------------------------------------------------------------- fiber lookup

  function fiberOf(el) {
    if (!el) return null;
    var keys;
    try { keys = Object.keys(el); } catch (e) { return null; }
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('__reactFiber$') === 0 || keys[i].indexOf('__reactInternalInstance$') === 0) {
        return el[keys[i]];
      }
    }
    return null;
  }

  // 从任意 fiber 上溯到 HostRoot（tag 3），返回当前提交的树根 FiberRoot.current
  function currentRootOf(fiber) {
    var node = fiber;
    for (var i = 0; node && i < 5000; i++) {
      if (node.tag === 3 && node.stateNode && node.stateNode.current) return node.stateNode.current;
      if (!node.return) break;
      node = node.return;
    }
    return null;
  }

  function sendFnOf(fiber) {
    var mp = fiber && fiber.memoizedProps;
    if (mp && typeof mp === 'object' && typeof mp.sendStickerMessage === 'function') return mp.sendStickerMessage;
    return null;
  }

  function commonPrefix(a, b) {
    var n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  }

  /*
   * 在当前提交的 Fiber 树里找 props.sendStickerMessage，返回 { status, fn }：
   * - ok：唯一确定属于当前输入框所在会话的发送入口；
   * - none：树中没有发送入口（例如原生表情面板未挂载）；
   * - ambiguous：有多个同样接近的入口，或入口离其他输入框（如话题侧栏）不比离当前输入框更远；
   * - unlocated：在树里定位不到当前输入框；
   * - incomplete：遍历达到节点上限，结果不完整。
   * 只有 ok 可以发送；其余情况由调用方提示用户重新聚焦，避免发到别的会话。
   * 只遍历 FiberRoot.current 的 child/sibling，避开旧的 alternate，也不依赖 return 指针。
   */
  function findSendStickerMessage(root, editorEl, options) {
    var opts = options || {};
    if (!root || !editorEl) return { status: 'unlocated', fn: null };
    var max = opts.limit || FIBER_SCAN_LIMIT;
    var others = (opts.otherEditors || []).filter(function (e) { return e && e !== editorEl; });
    var path = [root]; // 根到当前节点（含）
    var editorPath = null;
    var otherPaths = others.map(function () { return null; });
    var matches = [];
    var node = root;
    var visited = 0;
    while (node && visited < max) {
      visited++;
      var host = node.stateNode;
      // 输入框本身可能不是 React 管理的节点：取包含它的最深宿主节点作为定位点
      if (node.tag === 5 && host && host.nodeType === 1 && typeof host.contains === 'function') {
        if (host.contains(editorEl) && (!editorPath || path.length > editorPath.length)) editorPath = path.slice();
        for (var i = 0; i < others.length; i++) {
          if (host.contains(others[i]) && (!otherPaths[i] || path.length > otherPaths[i].length)) {
            otherPaths[i] = path.slice();
          }
        }
      }
      var fn = sendFnOf(node);
      if (fn) matches.push({ fn: fn, path: path.slice() });
      if (node.child) {
        node = node.child;
        path.push(node);
        continue;
      }
      node = null;
      while (path.length) {
        var cur = path.pop();
        if (cur === root) break;
        if (cur.sibling) {
          node = cur.sibling;
          path.push(node);
          break;
        }
      }
    }
    if (node) return { status: 'incomplete', fn: null };
    if (!editorPath) return { status: 'unlocated', fn: null };
    if (!matches.length) return { status: 'none', fn: null };
    var bestScore = -1;
    matches.forEach(function (m) {
      m.score = commonPrefix(m.path, editorPath);
      if (m.score > bestScore) bestScore = m.score;
    });
    var best = matches.filter(function (m) { return m.score === bestScore; });
    var fns = best.map(function (m) { return m.fn; }).filter(function (f, idx, arr) { return arr.indexOf(f) === idx; });
    if (fns.length !== 1) return { status: 'ambiguous', fn: null };
    // 入口必须离当前输入框严格更近：与任一其他输入框的公共祖先不能同样深或更深
    var closerToOther = otherPaths.some(function (op) {
      return op && best.some(function (m) { return commonPrefix(m.path, op) >= bestScore; });
    });
    if (closerToOther) return { status: 'ambiguous', fn: null };
    return { status: 'ok', fn: fns[0] };
  }

  /*
   * 原生表情面板关闭后发送入口可能不在树中（status=none），此时才允许复用缓存：
   * 必须是同一个仍在页面上的输入框，且编辑器实例 ID 非空并与缓存时一致。
   */
  function cachedSender(cache, editor, editorId, status, connected) {
    if (status !== 'none' || !cache || !editorId || !connected) return null;
    if (cache.editor !== editor || cache.editorId !== editorId) return null;
    return cache.fn;
  }

  /*
   * 只读地判断发送入口状态（诊断用）：与 resolveSender 的结论一致，但不写入、不清空发送缓存。
   * found 为 findSendStickerMessage 的结果；返回状态字符串。
   */
  function peekSenderStatus(found, cache, editor, editorId, connected) {
    var status = found && found.status ? String(found.status) : 'unlocated';
    if (status === 'ok') return 'ok';
    return cachedSender(cache, editor, editorId, status, connected) ? 'cached' : status;
  }

  // 输入框或其最近的 React 管理祖先节点的 fiber
  function nearestFiber(el) {
    for (var node = el, i = 0; node && i < 40; node = node.parentNode, i++) {
      var f = fiberOf(node);
      if (f) return f;
    }
    return null;
  }

  // data:image/...;base64,XXXX -> XXXX（与飞书 uploadSecureImage 服务的处理一致）
  function stripDataUrl(dataUrl) {
    return String(dataUrl == null ? '' : dataUrl).replace(/^(.*)?,/, '');
  }

  function buildUploadPayload(base64) {
    if (!base64) throw new Error('图片内容为空');
    return { image: base64, path: '', type: UPLOAD_IMAGE_TYPE_POST };
  }

  // UPLOAD_SECURE_IMAGE 的返回：{ data: { token, width, height } }
  function parseUploadResponse(ret) {
    var data = ret && typeof ret === 'object' ? (ret.data && typeof ret.data === 'object' ? ret.data : ret) : null;
    var key = normalizeKey(data && (data.token || data.key || data.imageKey));
    if (!isValidKey(key)) throw new Error('飞书上传未返回有效的图片 key');
    return { key: key, width: toInt(data.width, 0), height: toInt(data.height, 0) };
  }

  function isValidKey(key) {
    return typeof key === 'string' && FEISHU_KEY_RE.test(key);
  }

  function feishuKeyUrl(server, itemId) {
    var base = normalizeServer(server);
    if (!base || itemId == null || !/^\d+$/.test(String(itemId))) return '';
    return base + '/api/sync/items/' + String(itemId) + '/feishu-key';
  }

  // 在同步缓存里更新某张贴纸的 key（侧边栏上传或失效清除后调用），返回是否找到该贴纸
  function setCachedKey(cache, packId, itemId, key) {
    if (!cache || !Array.isArray(cache.packs)) return false;
    var found = false;
    cache.packs.forEach(function (pack) {
      if (String(pack.id) !== String(packId)) return;
      pack.items.forEach(function (item) {
        if (String(item.id) === String(itemId)) { item.key = key; found = true; }
      });
    });
    return found;
  }

  /*
   * 点击贴纸后的发送流程（上传 → 发送 → 失败重传 → 写缓存 / 最近记录 → 上报）。
   * 每次点击绑定点击时的配置快照 ctx（指纹、后端地址、Token）：任何异步步骤完成时，
   * 只要当前配置指纹已经变化，就丢弃后续的重试、发送、缓存、最近记录与上报，
   * 避免切换后端或 Token 后把旧账号的上传结果写进新配置。
   * deps：snapshot() / currentFp() / upload(item) / updateKey(ctx, pack, item, key) /
   *       afterSend(ctx, pack, item) / report(ctx, item, key) / toast(text, ms) / copyAsImage(item, prefix)
   * 各入口返回 Promise，结果为 'sent' | 'stale' | 'failed' | 'copied' | 'error'。
   */
  function createSendFlow(deps) {
    var uploads = {};

    function live(ctx) { return Boolean(ctx.fp) && deps.currentFp() === ctx.fp; }

    function upload(ctx, item) {
      var id = ctx.fp + '|' + item.id;
      if (uploads[id]) return uploads[id];
      var pending = Promise.resolve().then(function () { return deps.upload(item); });
      uploads[id] = pending;
      var clear = function () { if (uploads[id] === pending) delete uploads[id]; };
      pending.then(clear, clear);
      return pending;
    }

    function sendWithKey(ctx, fn, pack, item, allowRetry) {
      if (!live(ctx)) return Promise.resolve('stale');
      var payload;
      try { payload = buildStickerPayload(item); } catch (e) {
        deps.toast(String((e && e.message) || e));
        return Promise.resolve('error');
      }
      var onFail = function (e) {
        if (!live(ctx)) return 'stale';
        if (allowRetry) {
          deps.updateKey(ctx, pack, item, '');
          deps.toast('已缓存的飞书 key 发送失败，正在重新上传…', 2500);
          return uploadAndSend(ctx, fn, pack, item);
        }
        deps.toast('发送失败：' + String((e && e.message) || e) + '（Shift+点击可改为复制图片）', 4000);
        return 'failed';
      };
      var ret;
      try {
        ret = fn(payload, {
          fromPanel: 'customized',
          onMessageSent: function () { /* 原生回调，发送结果以聊天气泡为准 */ },
        });
      } catch (e) {
        return Promise.resolve(onFail(e));
      }
      deps.afterSend(ctx, pack, item);
      if (ret && typeof ret.then === 'function') {
        return Promise.resolve(ret).then(function () { return 'sent'; }, onFail);
      }
      return Promise.resolve('sent');
    }

    function uploadAndSend(ctx, fn, pack, item) {
      deps.toast('首次发送，正在上传到飞书…', 2000);
      return upload(ctx, item).then(function (res) {
        if (!live(ctx)) return 'stale';
        if (res.width && res.height) { item.width = res.width; item.height = res.height; }
        deps.updateKey(ctx, pack, item, res.key);
        return sendWithKey(ctx, fn, pack, item, false).then(function (result) {
          if (result === 'sent' && live(ctx)) deps.report(ctx, item, res.key);
          return result;
        });
      }, function () {
        if (!live(ctx)) return 'stale';
        deps.copyAsImage(item, '上传到飞书失败，');
        return 'copied';
      });
    }

    return {
      // fn 为已解析的原生发送入口；forceUpload 时忽略已缓存的 key
      send: function (fn, pack, item, forceUpload) {
        var ctx = deps.snapshot();
        if (item.key && !forceUpload) return sendWithKey(ctx, fn, pack, item, true);
        return uploadAndSend(ctx, fn, pack, item);
      },
    };
  }

  // ---------------------------------------------------------------- diagnostics（只读、脱敏）
  /*
   * 设置页「诊断信息」：采集飞书界面结构，供适配飞书新版本时排查（飞书桌面端没有 DevTools Console）。
   * 只读取标签名、类名、role、data-testid、子节点数量、几何位置、计算样式、SVG 结构与主题 CSS 变量；
   * 不读取任何文本节点、input/textarea 的值、src/href/alt 等属性，也不读取 localStorage、Cookie
   * 与侧边栏配置（后端地址、Sync Token）。按钮的 aria-label/title 只保留短 UI 标识。
   * 所有函数只依赖传入的节点与 getStyle(node)，便于在 Node 中用假 DOM 单测。
   */
  var DIAG_CLS_MAX = 160;
  var DIAG_ANCESTORS_MAX = 12;
  var DIAG_CHILDREN_MAX = 10;
  var DIAG_TOOLBAR_MAX = 30;
  var DIAG_TOOLBAR_DEPTH = 4;
  // 工具栏 aria-label / title 白名单：只输出这些已知 UI 标签（不区分大小写、精确匹配），其余一律置空，
  // 避免把昵称、会话名等私有文本带进诊断结果
  var DIAG_KNOWN_LABELS = [
    '表情', '表情包', '贴纸', '图片', '文件', '截图', '发送', '更多', '格式', '文本格式', '字体', '提及', '语音',
    '视频', '视频会议', '日程', '任务', '投票', '文档', '云文档', '红包', '位置', '链接', '代码块', '加粗', '斜体',
    '下划线', '删除线', '引用', '有序列表', '无序列表', '展开', '收起', '全屏', '退出全屏', '关闭', '设置',
    'emoji', 'sticker', 'stickers', 'image', 'images', 'picture', 'file', 'files', 'screenshot', 'send', 'more',
    'format', 'font', 'mention', 'voice', 'video', 'calendar', 'task', 'vote', 'poll', 'docs', 'document', 'link',
    'code', 'bold', 'italic', 'underline', 'strikethrough', 'quote', 'expand', 'collapse', 'fullscreen', 'close',
    'settings',
  ];
  // 分区出错时只输出固定错误码，不输出异常原文
  var DIAG_ERROR_CODE = 'section_failed';
  var DIAG_URL_RE = /url\(|:\/\//i;
  var DIAG_STYLE_PROPS = [
    'position', 'top', 'bottom', 'left', 'right', 'transform', 'display', 'flexDirection', 'overflow',
    'zIndex', 'backgroundColor', 'borderRadius', 'boxShadow',
  ];
  var DIAG_THEME_VARS = [
    '--bg-body', '--bg-base', '--bg-float', '--bg-float-base', '--bg-float-overlay', '--bg-filler',
    '--bg-content-base', '--bg-body-overlay', '--line-divider-default', '--line-border-card',
    '--line-border-component', '--text-title', '--text-caption', '--text-placeholder', '--icon-n1',
    '--icon-n2', '--icon-n3', '--fill-hover', '--fill-active', '--fill-selected', '--primary-pri-500',
    '--udtoken-component-outlined-bg', '--shadow-s4-down',
  ];
  // 原生表情面板的定位特征：优先贴纸格，其次常见表情面板类名
  var DIAG_PANEL_SELECTORS = [
    '.sticker-img-wrapper', '[class*="emoji-panel"]', '[class*="emojiPanel"]', '[class*="EmojiPanel"]',
    '[class*="sticker-panel"]', '[class*="stickerPanel"]', '[class*="emoji-picker"]', '[class*="emojiPicker"]',
  ];
  var DIAG_TOOLBAR_SEL = 'button, [role="button"], [class*="icon"], [class*="Icon"]';
  var DIAG_EDITOR_AREA_SEL = '.lark__editor--chat';

  function truncate(value, max) {
    var s = String(value == null ? '' : value);
    return s.length > max ? s.slice(0, max) : s;
  }

  function attrOf(node, name) {
    try {
      var v = node && typeof node.getAttribute === 'function' ? node.getAttribute(name) : null;
      return v == null ? '' : String(v);
    } catch (e) { return ''; }
  }

  function tagOf(node) {
    return String((node && (node.tagName || node.nodeName)) || '').toLowerCase();
  }

  // SVG 元素的 className 是 SVGAnimatedString，统一取字符串
  function classOf(node) {
    var c = node && node.className;
    if (c && typeof c === 'object' && typeof c.baseVal === 'string') c = c.baseVal;
    if (typeof c !== 'string') c = attrOf(node, 'class');
    return truncate(c.replace(/\s+/g, ' ').trim(), DIAG_CLS_MAX);
  }

  function rectOf(node) {
    try {
      var r = node.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    } catch (e) { return null; }
  }

  function styleOf(node, getStyle) {
    var out = {};
    try {
      var cs = getStyle(node);
      DIAG_STYLE_PROPS.forEach(function (p) { out[p] = safeValue(cs && cs[p] != null ? cs[p] : ''); });
    } catch (e) { return null; }
    return out;
  }

  function elementChildren(node) {
    var list = node && node.children;
    return list ? Array.prototype.slice.call(list) : [];
  }

  function tagCls(node) {
    var cls = classOf(node);
    return truncate(tagOf(node) + (cls ? '.' + cls.split(' ').join('.') : ''), DIAG_CLS_MAX);
  }

  // aria-label / title 只保留白名单中的已知 UI 标签，未知标签置空
  function safeLabel(raw) {
    var s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    return s && DIAG_KNOWN_LABELS.indexOf(s.toLowerCase()) !== -1 ? s : '';
  }

  // 样式与主题变量的取值：含 url(...) 或 scheme:// 的值整体丢弃（可能是图片或资源地址）
  function safeValue(raw) {
    var v = String(raw == null ? '' : raw).trim();
    return DIAG_URL_RE.test(v) ? '' : truncate(v, 200);
  }

  // 可见：有尺寸，且自身计算样式不是 display:none / visibility:hidden
  function isVisibleNode(node, getStyle) {
    var r = rectOf(node);
    if (!r || r.w <= 0 || r.h <= 0) return false;
    try {
      var cs = getStyle ? getStyle(node) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
    } catch (e) { /* 取不到样式时只按尺寸判断 */ }
    return true;
  }

  function summarizeNode(node, getStyle) {
    var children = elementChildren(node);
    return {
      tag: tagOf(node),
      cls: classOf(node),
      role: truncate(attrOf(node, 'role'), 40),
      dataTestId: truncate(attrOf(node, 'data-testid'), 80),
      childCount: typeof node.childElementCount === 'number' ? node.childElementCount : children.length,
      childrenCls: children.slice(0, DIAG_CHILDREN_MAX).map(tagCls),
      rect: rectOf(node),
      style: styleOf(node, getStyle),
    };
  }

  // 从 node 本身起向上最多 max 层（到 <html> 为止）
  function ancestorChain(node, getStyle, max) {
    var out = [];
    var limit = max || DIAG_ANCESTORS_MAX;
    for (var cur = node; cur && cur.nodeType === 1 && out.length < limit; cur = cur.parentElement) {
      if (tagOf(cur) === 'html') break;
      out.push(summarizeNode(cur, getStyle));
    }
    return out;
  }

  // 按选择器优先级遍历候选，返回第一个可见节点；隐藏（未打开或已关闭）的面板节点不算
  function findNativePanel(doc, getStyle) {
    for (var i = 0; i < DIAG_PANEL_SELECTORS.length; i++) {
      var nodes = [];
      try { nodes = Array.prototype.slice.call(doc.querySelectorAll(DIAG_PANEL_SELECTORS[i])); } catch (e) { nodes = []; }
      for (var j = 0; j < nodes.length; j++) {
        if (isVisibleNode(nodes[j], getStyle)) return { selector: DIAG_PANEL_SELECTORS[i], node: nodes[j] };
      }
    }
    return null;
  }

  // SVG 结构摘要：viewBox、子元素标签计数、是否使用 fill/stroke（只输出标志，不输出取值）
  function summarizeSvg(svg) {
    var counts = {};
    var usesFill = false;
    var usesStroke = false;
    var nodes = [svg];
    try { nodes = nodes.concat(Array.prototype.slice.call(svg.querySelectorAll('*'))); } catch (e) { /* ignore */ }
    nodes.forEach(function (n) {
      if (n !== svg) {
        var t = tagOf(n);
        counts[t] = (counts[t] || 0) + 1;
      }
      var f = attrOf(n, 'fill').trim();
      var s = attrOf(n, 'stroke').trim();
      if (f && f !== 'none') usesFill = true;
      if (s && s !== 'none') usesStroke = true;
    });
    var viewBox = attrOf(svg, 'viewBox').trim();
    return {
      viewBox: /^[-\d.\s,]{1,60}$/.test(viewBox) ? viewBox : '',
      counts: counts,
      usesFill: usesFill,
      usesStroke: usesStroke,
    };
  }

  function firstSvg(node) {
    if (tagOf(node) === 'svg') return node;
    try { return node.querySelector('svg'); } catch (e) { return null; }
  }

  function containsNode(outer, inner) {
    try { return outer !== inner && typeof outer.contains === 'function' && outer.contains(inner); } catch (e) {
      return false;
    }
  }

  // 编辑器所在的工具栏范围：.lark__editor--chat，找不到时取编辑器向上第 4 层祖先
  function toolbarScopeOf(editor) {
    if (!editor) return null;
    try {
      var area = typeof editor.closest === 'function' ? editor.closest(DIAG_EDITOR_AREA_SEL) : null;
      if (area) return area;
    } catch (e) { /* ignore */ }
    var node = editor;
    for (var i = 0; i < DIAG_TOOLBAR_DEPTH && node && node.parentElement; i++) node = node.parentElement;
    return node;
  }

  // 工具栏按钮与图标摘要：跳过输入框内部（草稿正文）与已选元素的后代，最多 max 项
  function summarizeToolbar(scope, editor, max) {
    if (!scope) return [];
    var limit = max || DIAG_TOOLBAR_MAX;
    var all;
    try { all = Array.prototype.slice.call(scope.querySelectorAll(DIAG_TOOLBAR_SEL)); } catch (e) { return []; }
    var picked = [];
    for (var i = 0; i < all.length && picked.length < limit; i++) {
      var n = all[i];
      if (editor && (n === editor || containsNode(editor, n))) continue;
      if (picked.some(function (p) { return containsNode(p, n); })) continue;
      picked.push(n);
    }
    return picked.map(function (n) {
      var svg = firstSvg(n);
      return {
        tag: tagOf(n),
        cls: classOf(n),
        ariaLabel: safeLabel(attrOf(n, 'aria-label')),
        title: safeLabel(attrOf(n, 'title')),
        hasSvg: Boolean(svg),
        svgSummary: svg ? summarizeSvg(svg) : null,
        rect: rectOf(n),
      };
    });
  }

  // 主题 CSS 变量：targets = { root: <html>, body: <body> }，只输出非空值
  function collectThemeVars(targets, getStyle, names) {
    var out = {};
    Object.keys(targets || {}).forEach(function (k) {
      var node = targets[k];
      var vars = {};
      if (node) {
        var cs = null;
        try { cs = getStyle(node); } catch (e) { cs = null; }
        (names || DIAG_THEME_VARS).forEach(function (name) {
          var v = '';
          try { v = cs && typeof cs.getPropertyValue === 'function' ? String(cs.getPropertyValue(name) || '') : ''; } catch (e) {
            v = '';
          }
          v = safeValue(v);
          if (v) vars[name] = v;
        });
      }
      out[k] = vars;
    });
    return out;
  }

  function diagSection(fn) {
    try { return fn(); } catch (e) { return { error: DIAG_ERROR_CODE }; }
  }

  /*
   * 汇总诊断信息。env：{ version, viewport: {width,height,dpr}, doc, getStyle(node),
   *   editors: 可见输入框数组, editor: 当前输入框或 null, senderStatus: 发送入口解析状态字符串 }
   * 每个分区独立 try，单个分区出错只记录 error，不影响其他分区。
   */
  function collectDiagnostics(env) {
    var doc = env.doc;
    var getStyle = env.getStyle;
    var editor = env.editor || null;
    var vp = env.viewport || {};
    var editors = Array.isArray(env.editors) ? env.editors : [];
    return {
      version: String(env.version || ''),
      viewport: { width: toNumber(vp.width), height: toNumber(vp.height), dpr: toNumber(vp.dpr) },
      editors: diagSection(function () {
        return { count: editors.length, rects: editors.map(rectOf), senderStatus: String(env.senderStatus || '') };
      }),
      nativePanel: diagSection(function () {
        var found = findNativePanel(doc, getStyle);
        if (!found) return null;
        return { anchor: found.selector, ancestors: ancestorChain(found.node, getStyle, DIAG_ANCESTORS_MAX) };
      }),
      toolbarScope: diagSection(function () {
        var scope = toolbarScopeOf(editor);
        return scope ? { tag: tagOf(scope), cls: classOf(scope), rect: rectOf(scope) } : null;
      }),
      toolbarButtons: diagSection(function () {
        return summarizeToolbar(toolbarScopeOf(editor), editor, DIAG_TOOLBAR_MAX);
      }),
      themeVars: diagSection(function () {
        return collectThemeVars({ root: doc.documentElement, body: doc.body }, getStyle, DIAG_THEME_VARS);
      }),
    };
  }

  function toNumber(v) {
    var n = Number(v);
    return isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }

  return {
    collectDiagnostics: collectDiagnostics,
    findNativePanel: findNativePanel,
    ancestorChain: ancestorChain,
    summarizeNode: summarizeNode,
    summarizeSvg: summarizeSvg,
    summarizeToolbar: summarizeToolbar,
    toolbarScopeOf: toolbarScopeOf,
    collectThemeVars: collectThemeVars,
    safeLabel: safeLabel,
    safeValue: safeValue,
    peekSenderStatus: peekSenderStatus,
    DIAG_THEME_VARS: DIAG_THEME_VARS,
    UPLOAD_SECURE_IMAGE_CMD: UPLOAD_SECURE_IMAGE_CMD,
    createSendFlow: createSendFlow,
    stripDataUrl: stripDataUrl,
    buildUploadPayload: buildUploadPayload,
    parseUploadResponse: parseUploadResponse,
    isValidKey: isValidKey,
    feishuKeyUrl: feishuKeyUrl,
    setCachedKey: setCachedKey,
    CACHE_MAX_AGE_MS: CACHE_MAX_AGE_MS,
    normalizeKey: normalizeKey,
    normalizeServer: normalizeServer,
    parseSyncResponse: parseSyncResponse,
    latestSidebarVersion: latestSidebarVersion,
    compareVersions: compareVersions,
    isNewerVersion: isNewerVersion,
    updateCommand: updateCommand,
    isCacheStale: isCacheStale,
    configFingerprint: configFingerprint,
    packsForConfig: packsForConfig,
    recentForConfig: recentForConfig,
    shouldApplySync: shouldApplySync,
    searchItems: searchItems,
    pushRecent: pushRecent,
    resolveRecent: resolveRecent,
    buildStickerPayload: buildStickerPayload,
    fiberOf: fiberOf,
    nearestFiber: nearestFiber,
    currentRootOf: currentRootOf,
    findSendStickerMessage: findSendStickerMessage,
    cachedSender: cachedSender,
  };
})();

// ==================================================================== UI（仅飞书渲染层）

function stickerhubLarkBoot(win, doc) {
  'use strict';
  if (win.__STICKERHUB_LARK__) return;
  win.__STICKERHUB_LARK__ = { version: STICKERHUB_LARK_VERSION };

  var CONFIG = STICKERHUB_LARK_CONFIG || {};
  var LS_SETTINGS = 'stickerhub_lark_settings';
  var LS_CACHE = 'stickerhub_lark_cache';
  var LS_RECENT = 'stickerhub_lark_recent';
  var LS_UPDATE_DISMISSED = 'stickerhub_lark_update_dismissed';
  var EDITOR_SEL = '.lark__editor--chat .editor-kit-container, .editor-kit-container[contenteditable="true"]';
  var NATIVE_STICKER_SEL = '.sticker-img-wrapper';
  var TAB_RECENT = '__recent__';

  var state = {
    open: false,
    view: 'grid', // grid | settings
    tab: TAB_RECENT,
    query: '',
    loading: false,
    error: '',
    cache: load(LS_CACHE, null),
    recentStore: load(LS_RECENT, null), // { fp, list }
    syncSeq: 0,
    loadingFp: '',
    settings: load(LS_SETTINGS, {}) || {},
    lastEditor: null,
    updateDismissed: load(LS_UPDATE_DISMISSED, ''), // 已点「稍后」的版本号
    sendCache: null, // { fn, editor, editorId }
  };
  if (!state.settings.server && CONFIG.defaultServer) state.settings.server = CONFIG.defaultServer;

  function load(key, fallback) {
    try {
      var raw = win.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function save(key, value) {
    try { win.localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }

  function el(tag, attrs, children) {
    var node = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'class') node.className = attrs[k];
      else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), attrs[k]);
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  // ---------------------------------------------------------------- styles & shell

  var CSS = [
    '#shl-launcher{position:fixed;z-index:2147483000;width:30px;height:30px;border-radius:15px;border:0;',
    'background:#3370ff;color:#fff;font-size:13px;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.2);display:none}',
    '#shl-panel{position:fixed;z-index:2147483001;top:64px;right:12px;bottom:84px;width:340px;display:none;',
    'flex-direction:column;background:var(--bg-body,#fff);color:var(--text-title,#1f2329);border-radius:10px;',
    'box-shadow:0 6px 24px rgba(0,0,0,.18);font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;overflow:hidden}',
    '#shl-panel.open{display:flex}',
    '#shl-panel .shl-head{display:flex;gap:6px;align-items:center;padding:8px;border-bottom:1px solid rgba(0,0,0,.08)}',
    '#shl-panel .shl-head input{flex:1;min-width:0;padding:5px 8px;border:1px solid rgba(0,0,0,.15);border-radius:6px;',
    'background:transparent;color:inherit}',
    '#shl-panel button{border:0;background:transparent;color:inherit;cursor:pointer;border-radius:6px;padding:4px 6px}',
    '#shl-panel button:hover{background:rgba(0,0,0,.06)}',
    '#shl-panel .shl-tabs{display:flex;gap:2px;overflow-x:auto;padding:4px 6px;border-bottom:1px solid rgba(0,0,0,.08)}',
    '#shl-panel .shl-tab{flex:0 0 auto;width:36px;height:36px;padding:3px}',
    '#shl-panel .shl-tab.active{background:rgba(51,112,255,.15)}',
    '#shl-panel .shl-tab img{width:30px;height:30px;object-fit:contain}',
    '#shl-panel .shl-title{padding:6px 10px 0;font-weight:600;opacity:.75}',
    '#shl-panel .shl-grid{flex:1;overflow-y:auto;display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:8px;',
    'align-content:start}',
    '#shl-panel .shl-cell{aspect-ratio:1;padding:4px;position:relative}',
    '#shl-panel .shl-cell img{width:100%;height:100%;object-fit:contain}',
    '#shl-panel .shl-msg{padding:16px;opacity:.7;grid-column:1/-1;white-space:pre-wrap}',
    '#shl-panel .shl-settings{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px}',
    '#shl-panel .shl-settings input,#shl-panel .shl-settings select{padding:5px 8px;border:1px solid rgba(0,0,0,.15);',
    'border-radius:6px;background:transparent;color:inherit}',
    '#shl-panel .shl-settings code{user-select:all;word-break:break-all;background:rgba(0,0,0,.05);padding:2px 4px}',
    '#shl-panel .shl-primary{background:#3370ff!important;color:#fff!important;padding:6px 10px!important}',
    '#shl-panel .shl-update{display:flex;gap:6px;align-items:center;padding:6px 10px;background:rgba(51,112,255,.1);',
    'border-bottom:1px solid rgba(0,0,0,.08)}',
    '#shl-panel .shl-update span{flex:1}',
    '#shl-launcher.has-update{box-shadow:0 0 0 2px #f54a45,0 2px 6px rgba(0,0,0,.2)}',
    '#shl-panel button:disabled{opacity:.6;cursor:default}',
    '#shl-panel .shl-section{font-weight:600;margin-top:6px;padding-top:10px;border-top:1px solid rgba(0,0,0,.08)}',
    '#shl-panel .shl-row{display:flex;gap:6px;flex-wrap:wrap}',
    '#shl-panel .shl-diag-out{width:100%;box-sizing:border-box;min-height:140px;padding:6px;border-radius:6px;',
    'border:1px solid rgba(0,0,0,.15);background:transparent;color:inherit;font:11px/1.4 ui-monospace,Menlo,monospace}',
    '#shl-toast{position:fixed;z-index:2147483002;left:50%;bottom:96px;transform:translateX(-50%);max-width:420px;',
    'background:rgba(31,35,41,.92);color:#fff;padding:8px 14px;border-radius:8px;font-size:13px;display:none}',
  ].join('');

  var root = {};

  function mount() {
    if (root.panel) return;
    doc.head.appendChild(el('style', { text: CSS }));
    root.launcher = el('button', { id: 'shl-launcher', title: 'StickerHub 贴纸（⌥⇧S）', text: '贴', onclick: toggle });
    root.panel = el('div', { id: 'shl-panel' });
    root.toast = el('div', { id: 'shl-toast' });
    // 面板内点击不冒泡到飞书，避免触发其「点外部关闭」等全局处理
    ['mousedown', 'click', 'keydown'].forEach(function (type) {
      root.panel.addEventListener(type, function (e) { e.stopPropagation(); });
    });
    doc.body.appendChild(root.launcher);
    doc.body.appendChild(root.panel);
    doc.body.appendChild(root.toast);
  }

  var toastTimer = null;
  function toast(text, ms) {
    if (!root.toast) return;
    root.toast.textContent = text;
    root.toast.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { root.toast.style.display = 'none'; }, ms || 2600);
  }

  // ---------------------------------------------------------------- editor tracking

  function visible(node) {
    if (!node || !node.isConnected) return false;
    var r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function currentEditor() {
    var active = doc.activeElement && doc.activeElement.closest && doc.activeElement.closest(EDITOR_SEL);
    if (active) return active;
    if (state.lastEditor && visible(state.lastEditor)) return state.lastEditor;
    // 没有聚焦记录时，只有页面上恰好一个可见输入框才认定为目标
    var shown = visibleEditors();
    return shown.length === 1 ? shown[0] : null;
  }

  function visibleEditors() {
    var all = doc.querySelectorAll(EDITOR_SEL);
    var out = [];
    for (var i = 0; i < all.length; i++) if (visible(all[i])) out.push(all[i]);
    return out;
  }

  // 编辑器实例上的 editorUniqueId 用于识别会话；切换会话后缓存的发送入口失效
  function editorIdentity(editor) {
    var node = SHL.nearestFiber(editor);
    for (var d = 0; node && d < 50; d++, node = node.return) {
      var mp = node.memoizedProps;
      if (!mp || typeof mp !== 'object') continue;
      var keys = Object.keys(mp);
      for (var i = 0; i < keys.length; i++) {
        var v = mp[keys[i]];
        if (v && typeof v === 'object' && typeof v.execCommand === 'function' && v.editorUniqueId != null) {
          return String(v.editorUniqueId);
        }
      }
    }
    return '';
  }

  function placeLauncher() {
    var editor = currentEditor();
    if (!root.launcher) return;
    if (!editor) { root.launcher.style.display = 'none'; return; }
    var r = editor.getBoundingClientRect();
    root.launcher.style.display = 'block';
    root.launcher.style.top = Math.max(4, r.top - 34) + 'px';
    root.launcher.style.left = Math.max(4, r.right - 34) + 'px';
  }

  // 返回 { fn, status }；fn 为空时 status 说明原因
  function resolveSender(editor) {
    var others = Array.prototype.slice.call(doc.querySelectorAll(EDITOR_SEL));
    var found = SHL.findSendStickerMessage(SHL.currentRootOf(SHL.nearestFiber(editor)), editor, {
      otherEditors: others,
    });
    var id = editorIdentity(editor);
    if (found.status === 'ok') {
      state.sendCache = id ? { fn: found.fn, editor: editor, editorId: id } : null;
      return found;
    }
    if (found.status !== 'none') state.sendCache = null;
    var fn = SHL.cachedSender(state.sendCache, editor, id, found.status, editor.isConnected);
    return { fn: fn, status: fn ? 'cached' : found.status };
  }

  // 诊断用：只读解析发送入口状态，不改动 state.sendCache
  function peekSender(editor) {
    var others = Array.prototype.slice.call(doc.querySelectorAll(EDITOR_SEL));
    var found = SHL.findSendStickerMessage(SHL.currentRootOf(SHL.nearestFiber(editor)), editor, {
      otherEditors: others,
    });
    return SHL.peekSenderStatus(found, state.sendCache, editor, editorIdentity(editor), editor.isConnected);
  }

  // ---------------------------------------------------------------- sync

  function currentFp() {
    return SHL.configFingerprint(state.settings.server, state.settings.token);
  }

  function syncPacks(force) {
    var fp = currentFp();
    if (!fp) {
      state.error = '请先在设置中填写后端地址与 Sync Token';
      render();
      return Promise.resolve();
    }
    if (state.loading && state.loadingFp === fp) return Promise.resolve();
    var cacheUsable = state.cache && state.cache.fp === fp && !SHL.isCacheStale(state.cache, Date.now());
    if (!force && cacheUsable) return Promise.resolve();
    var seq = ++state.syncSeq;
    state.loading = true;
    state.loadingFp = fp;
    state.error = '';
    render();
    var url = SHL.normalizeServer(state.settings.server) + '/api/sync/packs';
    return win.fetch(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + String(state.settings.token).trim() },
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    }).then(function (resp) {
      if (resp.status === 401) {
        var err = new Error('Sync Token 无效或已吊销，请在 Web 控制台重新签发');
        err.unauthorized = true;
        throw err;
      }
      if (resp.status === 429) throw new Error('同步过于频繁，请稍后再试');
      if (!resp.ok) throw new Error('同步失败（HTTP ' + resp.status + '）');
      return resp.json();
    }, function () {
      throw new Error('网络请求失败：请检查后端地址是否正确、能否从本机访问');
    }).then(function (json) {
      var parsed = SHL.parseSyncResponse(json);
      if (!SHL.shouldApplySync(seq, state.syncSeq, fp, currentFp())) return;
      state.cache = { fp: fp, fetchedAt: Date.now(), packs: parsed.packs, latestSidebar: parsed.latestSidebar };
      save(LS_CACHE, state.cache);
      markLauncher();
      if (state.tab !== TAB_RECENT && !findPack(state.tab)) state.tab = TAB_RECENT;
    }).catch(function (e) {
      if (!SHL.shouldApplySync(seq, state.syncSeq, fp, currentFp())) return;
      if (e && e.unauthorized) dropCache();
      state.error = String((e && e.message) || e);
    }).then(function () {
      if (seq !== state.syncSeq) return;
      state.loading = false;
      state.loadingFp = '';
      render();
    });
  }

  function dropCache() {
    state.cache = null;
    try { win.localStorage.removeItem(LS_CACHE); } catch (e) { /* ignore */ }
  }

  function packs() { return SHL.packsForConfig(state.cache, currentFp()); }

  // ---------------------------------------------------------------- update check

  // 后端内置的补丁比当前注入的新时返回新版本号，否则空串（版本号来自当前配置的同步结果）
  function availableUpdate() {
    var cache = state.cache;
    if (!cache || cache.fp !== currentFp()) return '';
    return SHL.isNewerVersion(cache.latestSidebar, STICKERHUB_LARK_VERSION) ? cache.latestSidebar : '';
  }

  function markLauncher() {
    if (!root.launcher) return;
    var latest = availableUpdate();
    root.launcher.className = latest && latest !== state.updateDismissed ? 'has-update' : '';
  }

  function copyUpdateCommand() {
    var cmd = SHL.updateCommand(state.settings.server);
    if (!cmd) {
      toast('后端地址无法直接拼成终端命令，请到 Web 控制台「飞书侧边栏」页复制更新命令', 4000);
      return;
    }
    var pending;
    try { pending = win.navigator.clipboard.writeText(cmd); } catch (e) { pending = Promise.reject(e); }
    Promise.resolve(pending).then(function () {
      toast('已复制更新命令：粘贴到 Mac「终端」执行，完成后飞书会自动重启', 4500);
    }, function () {
      state.view = 'settings';
      render();
      toast('无法写入剪贴板，请在设置页手动选中并复制更新命令', 4000);
    });
  }

  function renderUpdateBanner() {
    var latest = availableUpdate();
    if (!latest || latest === state.updateDismissed) return null;
    return el('div', { class: 'shl-update' }, [
      el('span', { text: '侧边栏有新版本 v' + latest + '（当前 v' + STICKERHUB_LARK_VERSION + '）' }),
      el('button', { class: 'shl-primary', text: '复制更新命令', onclick: copyUpdateCommand }),
      el('button', {
        title: '这个版本先不提示', text: '稍后',
        onclick: function () {
          state.updateDismissed = latest;
          save(LS_UPDATE_DISMISSED, latest);
          markLauncher();
          render();
        },
      }),
    ]);
  }

  function recentList() { return SHL.recentForConfig(state.recentStore, currentFp()); }

  function findPack(id) {
    var list = packs();
    for (var i = 0; i < list.length; i++) if (String(list[i].id) === String(id)) return list[i];
    return null;
  }

  // ---------------------------------------------------------------- send

  var sendFlow = SHL.createSendFlow({
    snapshot: function () {
      return { fp: currentFp(), server: state.settings.server, token: String(state.settings.token || '').trim() };
    },
    currentFp: currentFp,
    upload: uploadItem,
    updateKey: updateKey,
    afterSend: afterSend,
    report: reportKey,
    toast: toast,
    copyAsImage: copyAsImage,
  });

  // 点击贴纸：asImage=Shift（复制为图片），forceUpload=Alt（忽略已缓存的 key，重新上传）
  function sendItem(pack, item, asImage, forceUpload) {
    var editor = currentEditor();
    if (!editor) { toast('请先打开一个聊天'); return; }
    if (asImage) { copyAsImage(item, ''); return; }
    var resolved = resolveSender(editor);
    if (!resolved.fn) {
      toast(resolved.status === 'none'
        ? '未找到发送入口：请先在要发送的会话中点开一次飞书原生表情面板（😊），再点贴纸'
        : '无法确认要发送到哪个会话：请先点一下目标会话的输入框，再点贴纸', 4000);
      return;
    }
    sendFlow.send(resolved.fn, pack, item, forceUpload);
  }

  function afterSend(ctx, pack, item) {
    state.recentStore = { fp: ctx.fp, list: SHL.pushRecent(recentList(), pack.id, item.id) };
    save(LS_RECENT, state.recentStore);
    if (state.settings.closeAfterSend) setOpen(false);
    else render();
  }

  // 读取原图并经飞书客户端上传，返回 { key, width, height }
  function uploadItem(item) {
    var call = sdkUploader();
    if (!call) return Promise.reject(new Error('当前飞书版本不支持客户端上传'));
    return win.fetch(item.url, { credentials: 'omit', cache: 'force-cache', referrerPolicy: 'no-referrer' })
      .then(function (r) {
        if (!r.ok) throw new Error('读取原图失败 HTTP ' + r.status);
        return r.blob();
      })
      .then(blobToBase64)
      .then(function (b64) {
        return call(SHL.UPLOAD_SECURE_IMAGE_CMD, SHL.buildUploadPayload(b64), { parentContextId: '', collectTrace: false });
      })
      .then(SHL.parseUploadResponse);
  }

  function sdkUploader() {
    try {
      var tr = win.LarkAPI && win.LarkAPI.transport;
      if (tr && typeof tr.callSdkApi === 'function') return tr.callSdkApi.bind(tr);
    } catch (e) { /* ignore */ }
    return null;
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new win.FileReader();
      reader.onload = function () { resolve(SHL.stripDataUrl(reader.result)); };
      reader.onerror = function () { reject(new Error('读取原图失败')); };
      reader.readAsDataURL(blob);
    });
  }

  // 更新本地缓存中的 key：只写入点击时那份配置的缓存（发送流程已保证配置未切换）
  function updateKey(ctx, pack, item, key) {
    if (ctx.fp !== currentFp()) return;
    item.key = key;
    if (state.cache && state.cache.fp === ctx.fp && SHL.setCachedKey(state.cache, pack.id, item.id, key)) {
      save(LS_CACHE, state.cache);
    }
  }

  // 异步上报后端按账号缓存；失败只影响下次是否需要重新上传，不提示用户
  // 使用点击时的后端地址与 Token，且仅在配置未切换时上报
  function reportKey(ctx, item, key) {
    var url = SHL.feishuKeyUrl(ctx.server, item.id);
    var token = ctx.token;
    if (ctx.fp !== currentFp() || !url || !token || !SHL.isValidKey(key)) return;
    try {
      win.fetch(url, {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_key: key }),
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      }).then(function (resp) {
        if (!resp.ok && win.console) win.console.warn('[StickerHub] 上报飞书 key 失败：HTTP ' + resp.status);
      }, function () {
        if (win.console) win.console.warn('[StickerHub] 上报飞书 key 失败：网络错误');
      });
    } catch (e) { /* ignore */ }
  }

  // 降级：把素材转成 PNG 写入剪贴板，由用户 ⌘V 粘贴发送（GIF 会变为静态首帧）
  function copyAsImage(item, prefix) {
    win.fetch(item.url, { credentials: 'omit', cache: 'force-cache', referrerPolicy: 'no-referrer' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      })
      .then(function (blob) {
        return new Promise(function (resolve, reject) {
          var src = win.URL.createObjectURL(blob);
          var img = new win.Image();
          img.onload = function () {
            var canvas = doc.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d').drawImage(img, 0, 0);
            win.URL.revokeObjectURL(src);
            canvas.toBlob(function (png) { png ? resolve(png) : reject(new Error('转码失败')); }, 'image/png');
          };
          img.onerror = function () { win.URL.revokeObjectURL(src); reject(new Error('图片解码失败')); };
          img.src = src;
        });
      })
      .then(function (png) {
        return win.navigator.clipboard.write([new win.ClipboardItem({ 'image/png': png })]);
      })
      .then(function () {
        toast((prefix || '') + '已复制为图片，按 ⌘V 粘贴发送', 4000);
      })
      .catch(function (e) {
        toast('复制图片失败：' + String((e && e.message) || e));
      });
  }

  // ---------------------------------------------------------------- render

  function setOpen(open) {
    state.open = open;
    if (!root.panel) return;
    root.panel.className = open ? 'open' : '';
    if (open) {
      render();
      syncPacks(false);
    }
  }

  function toggle() { setOpen(!state.open); }

  function img(src, alt) {
    var node = el('img', { alt: alt || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
    node.addEventListener('error', function () {
      // 签名 URL 过期时自动刷新一次
      if (packs().length && !state.loading && Date.now() - state.cache.fetchedAt > 60 * 1000) syncPacks(true);
    });
    node.src = src;
    return node;
  }

  function render() {
    if (!root.panel || !state.open) return;
    var panel = root.panel;
    root.diag = null;
    while (panel.firstChild) panel.removeChild(panel.firstChild);
    if (state.view === 'settings') { panel.appendChild(renderHead(false)); panel.appendChild(renderSettings()); return; }
    panel.appendChild(renderHead(true));
    var banner = renderUpdateBanner();
    if (banner) panel.appendChild(banner);
    panel.appendChild(renderTabs());
    var grid = el('div', { class: 'shl-grid' });
    var entries;
    if (state.query) {
      entries = SHL.searchItems(packs(), state.query);
    } else if (state.tab === TAB_RECENT) {
      entries = SHL.resolveRecent(recentList(), packs());
    } else {
      var pack = findPack(state.tab);
      entries = pack ? pack.items.map(function (it) { return { pack: pack, item: it }; }) : [];
    }
    if (state.error) grid.appendChild(el('div', { class: 'shl-msg', text: state.error }));
    else if (state.loading && !packs().length) grid.appendChild(el('div', { class: 'shl-msg', text: '同步中…' }));
    else if (!entries.length) {
      var hint = state.query ? '没有匹配的贴纸' :
        state.tab === TAB_RECENT ? (packs().length ? '还没有最近使用的贴纸，切换到上方的包选一个吧' :
          '暂无贴纸包：在 Telegram 机器人登记表情包，并在 Web 控制台启用同步') : '这个包里没有可用的贴纸';
      grid.appendChild(el('div', { class: 'shl-msg', text: hint }));
    }
    entries.forEach(function (e) {
      var cell = el('button', {
        class: 'shl-cell',
        title: (e.item.emoji || '') + ' · ' + e.pack.name + (e.item.key ? '' : '（首次发送会先上传到飞书）') +
          '\nShift+点击：复制为图片；Alt+点击：重新上传后发送',
        onclick: function (ev) { sendItem(e.pack, e.item, ev.shiftKey, ev.altKey); },
      }, [img(e.item.thumbUrl, e.item.emoji)]);
      grid.appendChild(cell);
    });
    panel.appendChild(grid);
  }

  function renderHead(withSearch) {
    var head = el('div', { class: 'shl-head' });
    if (withSearch) {
      var input = el('input', { type: 'search', placeholder: '搜索 emoji 或包名', value: state.query });
      input.addEventListener('input', function () {
        state.query = input.value;
        render();
        var again = root.panel.querySelector('.shl-head input');
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      });
      head.appendChild(input);
      head.appendChild(el('button', {
        title: '刷新同步', text: state.loading ? '…' : '⟳', onclick: function () { syncPacks(true); },
      }));
    } else {
      head.appendChild(el('div', { style: 'flex:1;font-weight:600', text: 'StickerHub 设置' }));
    }
    head.appendChild(el('button', {
      title: state.view === 'settings' ? '返回' : '设置',
      text: state.view === 'settings' ? '←' : '⚙',
      onclick: function () { state.view = state.view === 'settings' ? 'grid' : 'settings'; render(); },
    }));
    head.appendChild(el('button', { title: '关闭（Esc）', text: '✕', onclick: function () { setOpen(false); } }));
    return head;
  }

  function renderTabs() {
    var tabs = el('div', { class: 'shl-tabs' });
    tabs.appendChild(el('button', {
      class: 'shl-tab' + (state.tab === TAB_RECENT && !state.query ? ' active' : ''),
      title: '最近使用', text: '🕘',
      onclick: function () { state.tab = TAB_RECENT; state.query = ''; render(); },
    }));
    packs().forEach(function (pack) {
      tabs.appendChild(el('button', {
        class: 'shl-tab' + (String(state.tab) === String(pack.id) && !state.query ? ' active' : ''),
        title: pack.name + '（' + pack.items.length + '）',
        onclick: function () { state.tab = pack.id; state.query = ''; render(); },
      }, [pack.coverUrl ? img(pack.coverUrl, pack.name) : el('span', { text: pack.name.slice(0, 2) })]));
    });
    return tabs;
  }

  function renderSettings() {
    var box = el('div', { class: 'shl-settings' });
    var server = el('input', { type: 'url', placeholder: 'https://sticker.example.com', value: state.settings.server || '' });
    var token = el('input', { type: 'password', placeholder: '在 Web 控制台签发的 Sync Token', value: state.settings.token || '' });
    var close = el('input', { type: 'checkbox' });
    close.checked = Boolean(state.settings.closeAfterSend);
    box.appendChild(el('label', { text: '后端地址（只填协议与主机）' }));
    box.appendChild(server);
    box.appendChild(el('label', { text: 'Sync Token' }));
    box.appendChild(token);
    box.appendChild(el('label', {}, [close, doc.createTextNode(' 发送后自动关闭侧边栏')]));
    box.appendChild(el('button', {
      class: 'shl-primary', text: '保存并同步',
      onclick: function () {
        var s = SHL.normalizeServer(server.value);
        if (!s) { toast('后端地址无效：只填 http(s)://主机[:端口]'); return; }
        var prevFp = currentFp();
        state.settings = { server: s, token: String(token.value || '').trim(), closeAfterSend: close.checked };
        save(LS_SETTINGS, state.settings);
        if (currentFp() !== prevFp) {
          // 地址或凭据变化：丢弃旧账号的缓存、最近记录与进行中的请求结果
          dropCache();
          state.recentStore = null;
          try { win.localStorage.removeItem(LS_RECENT); } catch (e) { /* ignore */ }
          state.syncSeq++;
          state.loading = false;
          state.loadingFp = '';
          state.tab = TAB_RECENT;
        }
        state.view = 'grid';
        syncPacks(true);
      },
    }));
    box.appendChild(el('div', {
      style: 'opacity:.7',
      text: '侧边栏只凭 Sync Token 访问后端，后端无需配置跨域白名单（WEB_CORS_ALLOWED_ORIGINS）。',
    }));
    box.appendChild(el('div', {
      text: '使用说明：点击贴纸直接发送原生贴纸（首次发送会先经飞书客户端上传，之后复用）；Alt+点击重新上传后发送；' +
        'Shift+点击把贴纸复制为图片（⌘V 粘贴）。快捷键 ⌥⇧S 开关侧边栏。' +
        '首次发送若提示未找到发送入口，先点开一次飞书原生表情面板。',
    }));
    var latest = availableUpdate();
    box.appendChild(el('div', {
      style: 'opacity:.6',
      text: 'StickerHub Lark Sidebar v' + STICKERHUB_LARK_VERSION +
        (latest ? '（后端已提供 v' + latest + '）' : (state.cache && state.cache.latestSidebar ? '（已是最新）' : '')),
    }));
    var cmd = SHL.updateCommand(state.settings.server);
    if (cmd) {
      box.appendChild(el('div', { text: '安装 / 更新命令（在 Mac「终端」执行，飞书会自动重启）：' }));
      box.appendChild(el('code', { text: cmd }));
      box.appendChild(el('button', { text: '复制更新命令', onclick: copyUpdateCommand }));
    }
    renderDiagnostics(box);
    return box;
  }

  // ---------------------------------------------------------------- diagnostics

  var diag = { countdown: 0, timer: null, output: '' };

  function renderDiagnostics(box) {
    box.appendChild(el('div', { class: 'shl-section', text: '诊断信息' }));
    box.appendChild(el('div', {
      style: 'opacity:.7',
      text: '采集飞书界面结构（元素类名、位置、样式、工具栏图标与主题色），用于适配新版飞书。只读，' +
        '不含聊天内容、昵称、会话名、后端地址、Token 或图片地址。采集原生表情面板时请用「3 秒后采集」，' +
        '点击后立即点开飞书原生表情面板并切到贴纸页。',
    }));
    var delayBtn = el('button', { class: 'shl-primary', onclick: function () { runDiagnostics(3); } });
    var nowBtn = el('button', { text: '立即采集并复制', onclick: function () { runDiagnostics(0); } });
    var out = el('div', {});
    box.appendChild(el('div', { class: 'shl-row' }, [delayBtn, nowBtn]));
    box.appendChild(out);
    root.diag = { delayBtn: delayBtn, nowBtn: nowBtn, out: out };
    paintDiagnostics();
  }

  // 只更新诊断区块，不整页重绘，避免冲掉设置页里尚未保存的输入
  function paintDiagnostics() {
    var d = root.diag;
    if (!d) return;
    var busy = diag.countdown > 0;
    d.delayBtn.textContent = busy ? diag.countdown + ' 秒后采集：请立即点开飞书原生表情面板并切到贴纸页' :
      '3 秒后采集并复制';
    d.delayBtn.disabled = busy;
    d.nowBtn.disabled = busy;
    while (d.out.firstChild) d.out.removeChild(d.out.firstChild);
    if (!diag.output) return;
    var area = el('textarea', { class: 'shl-diag-out', readonly: 'readonly', spellcheck: 'false' });
    area.value = diag.output;
    area.addEventListener('focus', function () { area.select(); });
    d.out.appendChild(el('div', { style: 'opacity:.7', text: '无法写入剪贴板，请全选下面的内容复制：' }));
    d.out.appendChild(area);
  }

  function runDiagnostics(delaySec) {
    if (diag.countdown > 0) return;
    if (!delaySec) { finishDiagnostics(); return; }
    diag.countdown = delaySec;
    toast('请立即点开飞书原生表情面板并切到贴纸页', delaySec * 1000);
    paintDiagnostics();
    diag.timer = setInterval(function () {
      diag.countdown--;
      if (diag.countdown > 0) { paintDiagnostics(); return; }
      clearInterval(diag.timer);
      diag.timer = null;
      diag.countdown = 0;
      finishDiagnostics();
    }, 1000);
  }

  function diagnosticsText() {
    var editor = currentEditor();
    var status = 'no-editor';
    if (editor) {
      try { status = peekSender(editor); } catch (e) { status = 'error'; }
    }
    var report = SHL.collectDiagnostics({
      version: STICKERHUB_LARK_VERSION,
      viewport: { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio || 1 },
      doc: doc,
      getStyle: function (node) { return win.getComputedStyle(node); },
      editors: visibleEditors(),
      editor: editor,
      senderStatus: status,
    });
    return JSON.stringify(report, null, 2);
  }

  function finishDiagnostics() {
    var text;
    try { text = diagnosticsText(); } catch (e) {
      paintDiagnostics();
      toast('采集失败：' + String((e && e.message) || e), 4000);
      return;
    }
    var pending;
    try { pending = win.navigator.clipboard.writeText(text); } catch (e) { pending = Promise.reject(e); }
    Promise.resolve(pending).then(function () {
      diag.output = '';
      paintDiagnostics();
      toast('诊断信息已复制（' + text.length + ' 字符），可直接粘贴发送', 3500);
    }, function () {
      diag.output = text;
      paintDiagnostics();
      toast('无法写入剪贴板，请在设置页「诊断信息」的文本框中全选复制', 4000);
    });
  }

  // ---------------------------------------------------------------- wiring

  function onKey(e) {
    if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && (e.code === 'KeyS' || e.key === 'S' || e.key === 's')) {
      if (!currentEditor()) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    } else if (e.key === 'Escape' && state.open) {
      setOpen(false);
    }
  }

  function start() {
    if (!doc.body || !doc.head) return false;
    mount();
    doc.addEventListener('focusin', function (e) {
      var ed = e.target && e.target.closest && e.target.closest(EDITOR_SEL);
      if (ed) state.lastEditor = ed;
    }, true);
    win.addEventListener('keydown', onKey, true);
    // 原生表情面板打开时（其贴纸格出现）预先解析一次发送入口
    var pending = false;
    var nativePanelResolved = false;
    new win.MutationObserver(function () {
      if (pending) return;
      pending = true;
      win.requestAnimationFrame(function () {
        pending = false;
        placeLauncher();
        var panelOpen = Boolean(doc.querySelector(NATIVE_STICKER_SEL));
        if (panelOpen && !nativePanelResolved) {
          var editor = currentEditor();
          if (editor) nativePanelResolved = Boolean(resolveSender(editor).fn);
        } else if (!panelOpen) {
          nativePanelResolved = false;
        }
      });
    }).observe(doc.body, { childList: true, subtree: true });
    win.addEventListener('resize', placeLauncher);
    placeLauncher();
    markLauncher();
    return true;
  }

  if (!start()) doc.addEventListener('DOMContentLoaded', start, { once: true });
}

if (typeof module === 'object' && module && module.exports) {
  module.exports = SHL;
} else if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  stickerhubLarkBoot(window, document);
}
