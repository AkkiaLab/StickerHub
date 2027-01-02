/*
 * StickerHub 飞书（Lark）macOS 侧边栏。
 *
 * 由 stickerhub_lark.py 注入到 lark-api.asar 的 lark-api-injected.js 中，在聊天页渲染层运行：
 * 从 StickerHub 后端（/api/sync/packs，Bearer Sync Token）同步贴纸包，融合进飞书原生表情面板——
 * 面板顶部插入一行顶栏（Emoji / 表情两个页签，对齐 Telegram）：「表情」在顶栏以下覆盖显示统一滚动流
 * （最近使用 → 飞书收藏 ❤️ → 同步包 → 飞书原生贴纸包，底栏按分区跳转、同步包按最近发送排序），
 * 「Emoji」切回飞书原生面板（原生面板始终保持挂载，收藏与原生包从它的组件数据只读读取）；原生表情按钮
 * 改为七彩图标作为注入成功提示（有新版本时带红点）。
 * 点击贴纸经编辑器 Fiber 上的原生 sendStickerMessage 发出 type=10 贴纸。
 * 贴纸还没有飞书 key 时，读取原图经飞书客户端 SDK 命令 UPLOAD_SECURE_IMAGE 上传拿到 token，
 * 立即发送，并异步 PUT /api/sync/items/{id}/feishu-key 上报后端按账号缓存。
 * 「最近使用」按账号同步（/api/sync/recent）：本机 localStorage 为离线缓存，发送 / 移除后稍后合并上传，
 * 打开面板时拉取其他设备的更新；后端不可达时照常使用本机缓存（见 createRecentSync）。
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
 * - 热更新（渲染层，免终端、免改 App 包）：注入到 lark-api.asar 的本脚本同时是 Loader 与内置兜底版。
 *   运行中的侧边栏在后台向本机配置的后端固定路径（/api/lark-sidebar/hot 与 /api/lark-sidebar/sidebar.js）
 *   检查并下载更高版本的 sidebar.js，缓存到 localStorage；在安全时机（表情面板关闭、没有进行中的发送 / 上传）
 *   先调用本版本的 dispose() 撤销全部副作用，再当场执行并启动新版本，不用重开飞书（新版本启动失败时
 *   记为失败并重新启动切换前的版本）。打开飞书时由内置 Loader 执行缓存版本；
 *   未开启热更新、缓存缺失、协议不符或执行出错时运行内置版本（出错的版本记为失败，不再重试）。
 * - 卸载约定：UI 的全部副作用经 createEffects 登记器创建，dispose() 后页面恢复到未注入的状态；
 *   tests/lark_sidebar/effects_lint.test.cjs 静态检查登记器以外的直接调用（规则见 lark_sidebar/README.md）。
 *   传输安全由用户选择的 HTTP/HTTPS 承担，与同步接口一致；响应中的任何 URL 一律不使用。
 * - 注入工具本身（Loader）需要更新时，提示用户复制本地拼出的更新命令到终端执行
 *   （改写 App 包需要终端的「App 管理」权限，渲染层无法完成）。
 *
 * 文件末尾：在 Node（单测）中导出纯逻辑函数；在飞书渲染层中由 Loader 选择运行版本并启动 UI。
 */
var STICKERHUB_LARK_VERSION = '1.8.13';
// 热更新协议：内置 Loader 与远程 sidebar.js 之间的约定（见文件末尾 stickerhubLarkMain），不兼容变更时递增
var STICKERHUB_LARK_HOT_PROTOCOL = 1;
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

  // 只有与当前配置指纹一致的缓存才可使用，切换地址或 Token 后旧数据自动隔离
  function packsForConfig(cache, fp) {
    return fp && cache && cache.fp === fp && Array.isArray(cache.packs) ? cache.packs : [];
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
  // ---------------------------------------------------------------- 浏览器一键登录（Device Flow）

  // 侧边栏只负责发起与轮询：确认码在系统浏览器里由已登录的 Web 控制台核对并授权，
  // 授权后第一次轮询拿到本设备专属的 Sync Token 并保存在本机，用户无需接触令牌本身。
  var DEVICE_CLIENT_LABEL = '飞书侧边栏 · macOS';
  var DEVICE_USER_CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
  var DEVICE_DEFAULT_INTERVAL_S = 5;
  var DEVICE_SLOW_DOWN_STEP_S = 5;
  var DEVICE_MAX_INTERVAL_S = 60;
  var DEVICE_POLL_STATUSES = ['pending', 'slow_down', 'denied', 'expired', 'approved'];
  var DEVICE_SAVE_FAILED_MESSAGE = '登录凭据保存失败：飞书本地存储空间不足，原登录状态保持不变，请清理后重新登录';

  function deviceUrls(server) {
    var s = normalizeServer(server);
    if (!s) return null;
    return {
      start: s + '/api/auth/device/start',
      poll: s + '/api/auth/device/poll',
      me: s + '/api/sync/me',
      logout: s + '/api/sync/token',
    };
  }

  // 授权页地址优先用后端返回的（WEB_BASE_URL 可能与侧边栏访问的地址不同），不合法时按本机配置拼出；
  // 地址里只有确认码，绝不带设备码
  function parseDeviceStart(json, server) {
    if (!json || typeof json !== 'object') return null;
    var deviceCode = typeof json.device_code === 'string' ? json.device_code : '';
    var userCode = typeof json.user_code === 'string' ? json.user_code.toUpperCase() : '';
    if (!deviceCode || deviceCode.length > 128 || !DEVICE_USER_CODE_RE.test(userCode)) return null;
    var srv = normalizeServer(server);
    var verifyUrl = typeof json.verification_uri_complete === 'string' ? json.verification_uri_complete : '';
    if (!isHttpUrl(verifyUrl) || verifyUrl.indexOf(deviceCode) !== -1) {
      if (!srv) return null;
      verifyUrl = srv + '/#/device?code=' + encodeURIComponent(userCode);
    }
    var interval = toInt(json.interval, DEVICE_DEFAULT_INTERVAL_S);
    var expiresIn = toInt(json.expires_in, 300);
    return {
      deviceCode: deviceCode,
      userCode: userCode,
      verifyUrl: verifyUrl,
      interval: Math.min(Math.max(interval, 1), DEVICE_MAX_INTERVAL_S),
      expiresIn: Math.max(expiresIn, 1),
    };
  }

  function parseDevicePoll(json) {
    var status = json && typeof json.status === 'string' ? json.status : '';
    if (DEVICE_POLL_STATUSES.indexOf(status) === -1) return { status: 'error' };
    if (status !== 'approved') return { status: status };
    var token = typeof json.sync_token === 'string' ? json.sync_token.trim() : '';
    if (token.indexOf('shst_') !== 0) return { status: 'error' };
    var device = json.device && typeof json.device === 'object' ? json.device : {};
    return { status: 'approved', token: token, label: typeof device.label === 'string' ? device.label : '' };
  }

  function nextPollInterval(current, status) {
    var base = current > 0 ? current : DEVICE_DEFAULT_INTERVAL_S;
    if (status === 'slow_down') return Math.min(base + DEVICE_SLOW_DOWN_STEP_S, DEVICE_MAX_INTERVAL_S);
    return base;
  }

  function errorDetail(json, fallback) {
    var d = json && typeof json.detail === 'string' ? json.detail : '';
    return d ? truncate(d, 200) : fallback;
  }

  // 一键登录状态机：idle → starting → waiting → success / denied / expired / error。
  // deps：fetch、setTimeout、clearTimeout、now（毫秒）、onChange(state)、onSuccess({server, token, label})、
  // openUrl(url)（尝试唤起系统浏览器，失败也不影响流程，界面上始终保留打开与复制链接的按钮）。
  function createDeviceLogin(deps) {
    var gen = 0;
    var timer = null;
    var st = { phase: 'idle', userCode: '', verifyUrl: '', expiresAt: 0, message: '' };
    var flow = null; // { gen, server, urls, deviceCode, interval }

    function snapshot() {
      return { phase: st.phase, userCode: st.userCode, verifyUrl: st.verifyUrl, expiresAt: st.expiresAt, message: st.message };
    }
    function set(patch) {
      Object.keys(patch).forEach(function (k) { st[k] = patch[k]; });
      if (typeof deps.onChange === 'function') deps.onChange(snapshot());
    }
    function stopTimer() {
      if (timer !== null) { deps.clearTimeout(timer); timer = null; }
    }
    function finish(phase, message) {
      stopTimer();
      flow = null;
      set({ phase: phase, message: message || '' });
    }
    function post(url, body) {
      return deps.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      }).then(function (resp) {
        return resp.json().then(function (json) { return { status: resp.status, json: json }; }, function () {
          return { status: resp.status, json: null };
        });
      });
    }
    function schedule(f) {
      stopTimer();
      timer = deps.setTimeout(function () { timer = null; poll(f); }, f.interval * 1000);
    }
    function poll(f) {
      if (f.gen !== gen) return;
      if (deps.now() >= st.expiresAt) { finish('expired', '确认码已过期，请重新发起登录'); return; }
      post(f.urls.poll, { device_code: f.deviceCode }).then(function (res) {
        if (f.gen !== gen) return;
        if (res.status === 429) { f.interval = nextPollInterval(f.interval, 'slow_down'); schedule(f); return; }
        if (res.status === 400) { finish('error', errorDetail(res.json, '登录失败，请稍后重试')); return; }
        if (res.status < 200 || res.status >= 300) { schedule(f); return; }
        var r = parseDevicePoll(res.json);
        if (r.status === 'approved') {
          var server = f.server;
          stopTimer();
          flow = null;
          // onSuccess 返回 false 表示本机没能保存新凭据：流程以失败结束，界面可重新发起
          var saved = deps.onSuccess({ server: server, token: r.token, label: r.label });
          if (saved === false) finish('error', DEVICE_SAVE_FAILED_MESSAGE);
          else finish('success', '');
        } else if (r.status === 'denied') {
          finish('denied', '已在浏览器中拒绝这次登录');
        } else if (r.status === 'expired') {
          finish('expired', '确认码已过期或已使用，请重新发起登录');
        } else if (r.status === 'error') {
          finish('error', '后端返回了无法识别的结果，请确认后端已升级到支持一键登录的版本');
        } else {
          f.interval = nextPollInterval(f.interval, r.status);
          schedule(f);
        }
      }, function () {
        // 网络抖动时按原间隔继续，直到过期
        if (f.gen !== gen) return;
        schedule(f);
      });
    }

    return {
      state: snapshot,
      start: function (server) {
        var urls = deviceUrls(server);
        if (!urls) { finish('error', '后端地址无效：只填 http(s)://主机[:端口]'); return Promise.resolve(); }
        var myGen = ++gen;
        stopTimer();
        flow = null;
        set({ phase: 'starting', userCode: '', verifyUrl: '', expiresAt: 0, message: '' });
        return post(urls.start, { client_label: DEVICE_CLIENT_LABEL }).then(function (res) {
          if (myGen !== gen) return;
          if (res.status === 404) { finish('error', '后端暂不支持浏览器一键登录，请先升级后端，或在下方手动填写 Sync Token'); return; }
          if (res.status === 429) { finish('error', '发起登录过于频繁，请稍后再试'); return; }
          if (res.status < 200 || res.status >= 300) { finish('error', errorDetail(res.json, '发起登录失败（HTTP ' + res.status + '）')); return; }
          var started = parseDeviceStart(res.json, server);
          if (!started) { finish('error', '后端返回的登录信息无效'); return; }
          flow = { gen: myGen, server: normalizeServer(server), urls: urls, deviceCode: started.deviceCode, interval: started.interval };
          set({
            phase: 'waiting', userCode: started.userCode, verifyUrl: started.verifyUrl,
            expiresAt: deps.now() + started.expiresIn * 1000, message: '',
          });
          try { deps.openUrl(started.verifyUrl); } catch (e) { /* 界面上保留手动打开与复制链接 */ }
          schedule(flow);
        }, function () {
          if (myGen !== gen) return;
          finish('error', '网络请求失败：请检查后端地址是否正确、能否从本机访问');
        });
      },
      cancel: function () {
        gen++;
        stopTimer();
        flow = null;
        set({ phase: 'idle', userCode: '', verifyUrl: '', expiresAt: 0, message: '' });
      },
    };
  }

  // 登录状态与本机设置的衔接：授权成功前不改动任何已保存的设置，候选后端地址只存在于本次登录流程里；
  // 手动保存或退出登录会先作废进行中的流程，迟到的授权结果既不会覆盖新设置，也不会吊销新凭据。
  // deps：flow（createDeviceLogin 所需的 fetch / setTimeout / clearTimeout / now / openUrl / onChange）、
  // getSettings()、applySettings(next)、revoke(server, token)、onLoggedIn()。
  function createLoginController(deps) {
    var flowDeps = {};
    Object.keys(deps.flow || {}).forEach(function (k) { flowDeps[k] = deps.flow[k]; });
    flowDeps.onSuccess = function (r) {
      var cur = deps.getSettings() || {};
      var prevToken = String(cur.token || '').trim();
      var prevServer = normalizeServer(cur.server);
      // 保留其他本机设置（如热更新开关），只替换登录相关字段
      var next = {};
      Object.keys(cur).forEach(function (k) { next[k] = cur[k]; });
      next.server = r.server;
      next.token = r.token;
      next.deviceLabel = r.label;
      next.closeAfterSend = closeAfterSendEnabled(cur);
      var stored = deps.applySettings(next);
      if (stored && stored.ok === false) {
        // 新凭据没存下来：保留旧登录不动，尽力吊销这枚无人持有的新令牌，避免占用设备名额
        deps.revoke(r.server, r.token);
        return false;
      }
      // 写入成功后才吊销旧令牌：「重新登录」同一后端时吊销本设备旧令牌；其他后端的令牌不归新后端管，不吊销
      if (prevToken && prevToken !== r.token && prevServer === r.server) deps.revoke(r.server, prevToken);
      if (typeof deps.onLoggedIn === 'function') deps.onLoggedIn();
      return true;
    };
    var flow = createDeviceLogin(flowDeps);
    return {
      flow: flow,
      start: function (server) { return flow.start(server); },
      cancel: function () { flow.cancel(); },
      saveManual: function (next) {
        flow.cancel();
        return deps.applySettings(next);
      },
      // 先确认本机已清除登录状态，再吊销原令牌；清除失败时不吊销（否则本机仍持有一枚已失效的令牌），返回失败供重试
      logout: function () {
        flow.cancel();
        var cur = deps.getSettings() || {};
        var token = String(cur.token || '').trim();
        var next = {};
        Object.keys(cur).forEach(function (k) { next[k] = cur[k]; });
        next.token = '';
        next.deviceLabel = '';
        var stored = deps.applySettings(next);
        if (stored && stored.ok === false) return stored;
        deps.revoke(cur.server, token);
        return stored || { ok: true, clearedHot: false };
      },
    };
  }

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

  // ---------------------------------------------------------------- Emoji 搜索（中文名、英文 key、全拼与首字母）
  /*
   * 常用汉字拼音表（GB2312 常用字与表情名用字），按「音节 + 汉字串」以空格分隔。数据取自
   * Juns-g/lark-inline-emoji（MIT License，Copyright (c) 2026 Juns）内置的表，其读音由 Unicode ICU Han-Latin
   * 数据转写而来（Copyright © 1991-2022 Unicode, Inc.，Unicode License V3）。许可全文见仓库 NOTICE。
   * 多音字只取一个读音；不在表里的汉字不参与拼音匹配（仍可按中文原文匹配）。
   */
  var EMOJI_PINYIN_TABLE = [
    'a啊阿 ai哀哎唉埃挨捱欸爱癌皑矮碍艾蔼隘 an俺埯安岸按揞暗案氨胺谙鞍 ang昂盎肮 ao傲凹坳奥懊拗敖澳熬翱袄 ba八叭吧坝巴扒把拔捌爸疤笆罢耙芭茇菝跋霸靶 bai佰拜捭摆柏白百稗败 ban伴办半坂扮扳拌搬斑板版班瓣绊般阪颁 bang傍帮梆棒榜磅绑膀蒡蚌谤邦镑 ',
    'bao保勹包堡宝报抱暴爆胞苞葆薄褒豹雹饱鲍 bei倍北卑呗备孛悲惫杯焙狈碑背蓓被贝辈邶钡陂 ben坌奔本畚笨苯 beng崩泵甭绷蹦迸 bi俾匕吡哔壁币庇弊彼必敝比毕毖毙痹碧笔臂荜荸萆蓖蔽薜逼避鄙闭陛鼻 bian便匾卞变弁扁编苄贬辨辩辫边遍鞭 biao彪标膘表 ',
    'bie别憋瘪鳖 bin傧宾彬摈斌滨濒 bing丙兵冫冰并摒柄炳病禀秉邴饼 bo亳伯剥勃博卜帛拨搏播波渤玻箔脖膊舶菠钵铂驳 bu不卟哺埔埠布怖捕步簿补部 ca擦 cai彩才材猜睬菜蔡裁财踩采 can参惨惭掺残灿蚕餐 cang仓伧沧舱苍藏 cao操曹槽糙艹草 ce侧册厕测策 ',
    'ceng层曾蹭 cha叉察岔差插搽查碴茬茶诧 chai侪拆柴豺 chan产冁搀缠蒇蝉谄谗铲阐颤馋 chang伥倡偿厂唱场尝常敞昌猖畅肠苌菖鬯 chao吵嘲巢抄朝潮炒超钞 che坼彻扯掣撤澈车 chen尘忱抻晨沉臣衬谌谶趁辰郴陈 ',
    'cheng丞乘呈城埕惩成承撑橙澄秤称程诚逞骋 chi侈傺叱吃哧坻墀尺弛彳持斥池炽痴翅耻茌赤迟驰齿 chong充冲宠崇茺虫 chou丑仇俦愁抽畴瞅稠筹绸臭踌酬 chu亍储出刍初厨处搐楚橱滁畜矗础触躇锄除雏 chuai揣搋 chuan串传喘川椽穿船 chuang创幢床疮窗闯 ',
    'chui吹垂捶椎炊锤陲 chun唇春椿淳纯莼蠢醇 chuo戳绰 ci伺刺呲慈次此瓷疵磁茈茨词赐辞雌 cong丛从匆囱聪苁葱 cou凑 cu促簇粗蔟醋 cuan撺汆窜篡蹿 cui催啐崔摧淬瘁粹翠脆萃 cun存寸村 cuo厝挫措搓撮磋错 da哒大打搭瘩答耷达 ',
    'dai代傣呆呔埭带待怠戴歹殆甙袋贷逮 dan丹但儋单弹惮担掸旦氮淡耽胆萏蛋诞郸 dang党凼宕当挡档荡菪谠 dao倒刀刂到叨导岛悼捣盗祷稻蹈道 de地得德的 deng凳灯登瞪等蹬邓 di低堤嫡帝底弟抵敌氐涤滴狄笛第籴缔翟荻蒂诋谛迪递邸 ',
    'dian佃典坫垫奠店惦掂殿淀滇点电甸碘阽靛颠 diao凋刁叼吊掉碉调钓雕 die叠垤堞揲爹碟蝶谍跌迭 ding丁仃叮定盯订钉锭顶鼎 diu丢 dong东侗冬冻动咚垌恫懂栋洞董 dou兜抖斗痘蔸豆逗都陡 du嘟堵妒度杜毒渡犊独督睹肚芏读赌镀 duan断段短端缎锻 ',
    'dui兑堆对队 dun吨囤墩敦盾蹲遁钝顿 duo剁咄哆哚垛堕多夺惰掇朵舵跺躲 e俄厄呃噩垩娥峨恶扼苊莪萼蛾讹谔遏鄂额饿鹅 ei诶 en恩摁蒽 er二佴儿尔洱而耳贰饵 fa乏伐发垡法珐筏罚阀 fan凡反帆樊泛烦犯番矾繁翻范蕃藩蘩贩返钒饭 fang仿匚坊妨房放方纺肪芳访邡防 ',
    'fei匪吠啡废沸肥肺芾菲诽费非飞 fen份偾分吩坟奋忿愤氛汾焚粉粪纷芬酚 feng丰俸冯凤唪奉封峰枫烽疯缝葑蜂讽逢酆锋风 fou否 fu付伏佛俘俯傅凫副匐呋呒咐复夫妇孵富幅府弗扶抚拂拊敷斧服氟浮涪父甫福符缚肤腐腑腹芙苻茯莩菔袱覆讣负赋赴辅辐郛釜阜阝附 ga呷嘎噶尬 ',
    'gai丐垓改概溉盖该钙陔 gan坩尴干感擀敢杆柑甘秆竿肝苷赣赶 gang冈刚岗杠港纲缸肛钢 gao告搞皋睾稿篙糕羔膏藁诰郜镐高 ge个仡割各咯哥哿圪塥戈搁格歌疙胳葛铬阁隔革鬲鸽 gei给 gen亘哏根茛跟 geng哽埂庚更梗羹耕耿 ',
    'gong供公共功宫工巩廾弓恭拱攻汞贡躬龚 gou佝勾垢够构沟狗苟诟购钩 gu估古呱咕嘏固姑孤故沽箍股菇菰蛊诂谷辜雇顾骨鼓 gua刮剐卦寡挂瓜褂诖 guai乖怪拐掴 guan倌关冠官惯掼棺灌管罐莞观贯馆 guang光咣广逛 gui傀刽刿匦圭归柜桂炔瑰癸硅规诡贵跪轨闺鬼龟 ',
    'gun丨棍滚衮辊 guo呙国埚果裹过郭锅馘 ha哈蛤 hai亥咳嗨孩害氦海还骇骸 han函含喊寒悍憨憾捍撖撼旱汉汗涵焊罕翰菡邗邯酣韩 hang夯杭航 hao号嚎壕好毫浩耗蒿薅豪貉郝 he何劾合呵和喝壑核河涸盒禾荷菏褐诃贺赫阂鹤 hei嘿黑 hen很恨狠痕 ',
    'heng亨哼恒横蘅衡 hong哄宏弘洪烘红荭蕻薨虹訇讧轰鸿黉 hou侯候厚后吼喉堠猴 hu乎互冱呼唬唿壶弧忽户护沪湖狐瑚糊胡葫虎蝴 hua划化华哗滑猾画花话 huai坏徊怀槐淮 huan唤奂宦幻患换擐桓欢涣焕环痪缓萑豢郇 huang凰幌恍惶慌晃煌皇磺簧荒蝗谎隍黄 ',
    'hui会卉咴哕回徽恢悔惠慧挥晦毁汇灰烩秽绘茴荟蕙蛔讳诙诲贿辉 hun婚昏浑混荤诨魂 huo伙劐惑或攉活火祸获藿豁货霍 ji丌乩亟伎佶偈冀几击剂剞即及叽吉咭哜唧圾基墼妓姬嫉季寂寄己忌急悸技挤掎既机极棘汲济激畸疾祭积稽箕籍级纪继绩缉肌脊芨芰荠蒺蓟蕺藉计讥记诘辑迹际集饥鸡 ',
    'jia价伽佳假加嘉夹嫁家架枷甲稼茄荚葭贾郏钾颊驾 jian件俭健僭兼减剑剪坚奸尖建拣捡搛柬检歼涧渐溅煎监硷碱笺简箭缄肩舰艰茧荐菅蒹见谏谫贱践鉴键间饯 jiang僵匠奖姜将桨江浆疆茳蒋讲酱降 jiao交佼侥僬剿叫娇挢搅教椒浇焦狡矫礁窖绞缴胶脚艽茭蕉角轿较郊酵铰饺骄 ',
    'jie介借劫卩姐届戒截拮捷接揭杰洁界疥皆睫秸竭结节芥街解讦诫阶 jin仅今劲卺堇尽巾斤晋津浸烬禁筋紧荩襟谨近进金锦靳 jing井京儆兢净刭境径惊敬景晶痉睛竞竟粳精经茎荆菁警镜阱靓靖静颈鲸 jiong冂炯窘 jiu久九僦厩咎就揪救旧灸玖疚究纠臼舅酒韭 ',
    'ju举俱倨具剧句咀局居巨惧拒拘据掬桔沮炬狙疽矩聚苣苴莒菊菹讵距踞锯鞠驹 juan倦卷娟捐眷绢鄄鹃 jue倔决劂厥嚼抉掘撅攫爵矍绝蕨觉诀谲 jun俊军君均峻捃浚竣菌郡钧骏 ka佧卡咔咖喀 kai凯剀垲开慨揩楷蒈 kan侃刊勘坎堪槛看砍莰 kang亢伉康慷扛抗炕糠 ',
    'kao拷烤考靠 ke克刻可嗑坷壳客柯棵渴磕科苛课颗 ken啃垦恳肯 keng吭坑 kong倥孔恐控空 kou口叩寇扣抠芤蔻 ku刳哭堀库枯窟苦裤酷骷 kua侉垮夸挎胯跨 kuai侩哙块快筷蒯郐 kuan宽款 kuang况匡哐圹夼旷框狂眶矿筐诓诳邝 ',
    'kui亏匮夔奎岿愧揆溃盔窥葵蒉隗馈馗魁 kun困坤捆昆 kuo廓扩括阔 la剌啦喇垃拉腊蜡辣 lai来莱赖 lan兰婪懒拦揽栏滥澜烂篮缆蓝览谰阑 lang廊朗榔浪狼琅莨蒗郎 lao佬劳唠姥捞涝潦烙牢老酪 le乐了仂叻肋 lei儡勒垒擂泪磊类累羸蕾诔镭雷 leng冷塄棱楞 ',
    'li丽例俐俚俪傈利力励历厉厘吏呖哩坜李栗梨沥漓犁狸理璃痢砾礼离立篱粒苈荔莅莉蓠藜郦里隶鲤黎 lia俩 lian奁帘廉怜恋敛涟炼练联脸莲蔹连链镰 liang两亮凉墚晾梁粮粱良谅辆量 liao僚寥尥廖撂撩料燎疗聊蓼辽镣 lie冽列劣咧埒捩烈猎裂 ',
    'lin临凛吝啉拎林淋琳磷蔺赁邻霖鳞 ling令伶凌另呤岭灵玲羚苓菱酃铃陵零领龄 liu六刘柳榴流溜琉留瘤硫馏 long咙垄垅拢窿笼聋茏陇隆龙 lou偻娄搂楼漏篓蒌陋髅 lu侣卢卤吕垆屡履庐录律戮捋掳撸旅氯滤潞炉率碌禄绿缕芦虏虑赂路铝陆露颅驴鲁鹿麓 luan乱卵孪峦挛滦脔 ',
    'lun仑伦抡沦纶论轮 luo倮摞洛箩络罗荦萝落螺蠃裸逻锣骆骡 lve掠略 ma吗唛嘛妈玛码蚂马骂麻 mai买劢卖埋脉荬迈麦 man墁慢曼满漫瞒蔓蛮谩馒 mang忙氓盲芒茫莽邙 mao冒卯帽毛猫矛茂茅茆袤貌贸铆锚 me么 mei妹媒媚寐昧枚梅每没煤玫眉美莓酶镁霉 ',
    'men们扪门闷 meng勐孟梦檬猛甍盟瞢萌蒙锰 mi冖咪密幂弥泌眯秘米糜芈蘼蜜觅谜谧迷醚靡 mian免冕勉娩棉眠绵缅面 miao喵妙庙描渺瞄秒苗藐 mie乜咩灭蔑 min悯抿敏民皿苠闽 ming冥名命明茗螟铭鸣 miu谬 mo墨寞抹摩摸摹末模沫漠磨膜茉莫蓦蘑谟陌魔默 ',
    'mou侔哞某牟谋 mu亩仫募坶墓姆幕慕拇暮木母牡牧目睦穆苜 n嗯 na呐哪娜拿捺纳那钠 nai乃奈奶氖耐艿萘鼐 nan南男难 nang囊攮 nao呶垴孬恼挠淖脑闹 ne呢讷 nei内馁 nen嫩 neng能 ni伲你倪匿坭妮尼拟泥溺腻逆霓 nian埝年廿念拈捻撵碾蔫辗 ',
    'niang娘酿 niao尿茑鸟 nie啮孽捏涅聂蘖镊镍陧 nin您 ning佞凝咛宁拧柠泞狞 niu扭牛纽钮 nong侬农哝弄浓脓 nu努女奴怒 nuan暖 nuo傩喏懦挪搦糯诺 nve疟虐 o哦 ou偶呕欧殴沤藕讴鸥 pa啪帕怕爬琶葩趴 pai俳哌徘拍排派湃牌蒎 ',
    'pan判叛拚攀潘畔盘盼磐 pang乓庞旁耪胖 pao刨匏咆抛泡炮袍跑 pei佩呸培沛胚裴赔配陪 pen喷盆 peng堋彭抨捧朋棚澎烹砰硼碰篷膨蓬鹏 pi丕仳僻劈匹啤圮坯埤屁批披擗毗琵疲痞皮砒脾芘譬辟邳郫陴霹鼙 pian偏片篇谝骗 piao剽漂瓢票飘 pie丿撇瞥苤 ',
    'pin品拼聘贫频 ping乒俜凭坪屏平瓶苹萍评 po叵坡婆泊泼破粕迫鄱颇魄 pou剖掊裒 pu仆匍圃扑普曝朴浦瀑脯莆菩葡蒲谱铺 qi七乞亓企俟其凄启器圻奇契妻岂崎弃戚旗期柒栖棋欺歧气汽沏泣淇漆畦砌祁祈脐芑芪萁萋葺蕲讫起迄骑齐 qia恰掐洽葜 ',
    'qian乾仟佥倩凵前千堑嵌扦掮欠歉浅潜牵签芊芡茜谦谴迁遣钎钱钳铅阡黔 qiang呛墙强抢枪羌腔蔷 qiao乔侨俏劁峭巧悄撬敲桥橇瞧窍翘荞诮谯锹鞘 qie且切怯窃郄 qin亲侵勤吣寝揿擒沁琴禽秦芩芹钦 qing倾卿庆情擎晴氢氰清苘请轻青顷 qiong琼穷芎茕邛 ',
    'qiu丘俅囚巯求泅球秋邱酋 qu劬区去取娶屈曲渠蕖蘧蛆诎趋趣躯驱龋 quan全券劝圈拳权泉犬痊荃诠醛颧 que却榷瘸确缺雀鹊 qun群裙 ran冉染然燃苒 rang嚷壤攘瓤让 rao扰绕荛饶 re惹热 ren人亻仁仞任刃壬妊忍纫荏葚认韧 reng仍扔 ri日 ',
    'rong冗容戎溶熔绒茸荣蓉融 rou揉柔肉 ru乳儒入如孺汝茹蓐薷蠕褥辱 ruan软阮 rui瑞芮蕊蕤锐 run润闰 ruo偌弱若 sa仨卅撒洒萨 sai塞腮赛鳃 san三伞叁散 sang丧嗓搡桑 sao埽嫂扫搔骚 se啬涩瑟色 sen森 seng僧 ',
    'sha傻刹厦唼啥杀沙煞砂纱莎 shai晒筛 shan删剡善埏山扇擅杉汕煽珊缮膳芟苫衫讪赡鄯闪陕 shang上伤商垧墒尚晌裳赏 shao劭勺哨少捎梢烧稍绍芍苕邵韶 she佘厍奢射慑摄涉社舌舍蛇设赊赦 shei谁 shen什伸呻哂娠婶审慎沈深渗甚申砷神绅肾莘诜谂身 ',
    'sheng剩升圣声牲生甥盛省绳胜 shi世事仕似使侍势匙十史嗜噬埘士失始实室尸屎市师式弑恃拭拾施时是柿氏湿狮矢石示莳蓍虱蚀视誓识试诗谥适逝释食饰驶 shou兽受售守寿手扌授收瘦首 shu书倏叔塾墅孰属庶恕戍抒摅数暑曙术束枢树梳殊淑漱熟疏竖署舒菽蔬薯蜀赎输述黍鼠 ',
    'shua刷耍 shuai帅摔甩衰 shuan拴栓 shuang双爽霜 shui水睡税 shun吮瞬舜顺 shuo搠朔烁硕蒴说 si丝兕厮厶司咝嗣嘶四寺巳思撕斯死私肆饲 song凇宋怂松耸菘讼诵送颂 sou叟嗽搜擞艘薮 su俗僳塑夙宿溯粟素肃苏蔌诉谡速酥 suan算蒜酸 ',
    'sui岁碎祟穗绥荽虽谇遂隋随隧髓 sun孙损笋荪 suo唆唢所梭琐索缩蓑锁 ta他塌塔她它拓挞獭踏蹋 tai台太态抬汰泰胎苔薹邰酞 tan叹坍坛坦探摊檀毯滩潭炭痰瘫碳袒谈谭贪郯 tang倘傥唐堂塘搪棠汤淌烫糖膛趟躺 tao啕套掏桃涛淘滔绦萄讨逃陶鼗 te忒特 ',
    'teng疼腾藤誊 ti体倜剃剔啼嚏屉惕提替梯涕荑踢蹄锑题 tian填天恬掭添甜田腆舔 tiao佻挑条眺跳迢 tie帖萜贴铁 ting亭停厅听庭廷挺汀烃艇莛葶 tong仝佟僮同彤捅桐桶痛瞳童筒统茼通酮铜 tou亠偷头投透 tu兔凸吐图土堍屠徒涂秃突荼菟途 tuan团抟湍 ',
    'tui推腿蜕褪退颓 tun吞屯氽臀 tuo乇佗唾坨妥托拖椭脱陀驮驼鸵 wa佤哇娃挖洼瓦蛙袜 wai外歪 wan万丸剜婉完宛弯惋挽晚湾烷玩皖碗腕芄菀豌顽 wang亡妄往忘旺望枉汪王网罔 wei为伟伪位偎卫危味唯喂围圩委威尉尾巍微惟慰未桅渭潍畏纬维胃苇萎葳蔚薇诿谓违隈韦魏 ',
    'wen刎吻文温瘟稳紊纹蚊问闻 weng嗡瓮翁蓊蕹 wo倭卧我挝握斡沃涡窝莴蜗 wu乌五仵伍侮兀务勿午吴吾呜唔圬坞屋巫悟戊捂无晤梧武毋污物舞芜芴诬误邬钨阢雾 xi习僖兮吸唏喜嘻夕奚媳希席息悉惜戏昔晰析檄汐洗溪烯熄熙牺犀矽硒稀系细膝菥葸蓰袭西郗铣锡隙隰 ',
    'xia下侠匣吓夏峡暇狭瞎虾辖霞 xian仙先冼县咸嫌宪弦掀显涎献现纤线羡腺舷苋莶藓衔贤锨闲限险陷馅鲜 xiang乡享像厢向响巷想橡湘相祥箱翔芗葙襄详象镶项香 xiao哓哮啸嚣孝宵小效晓校消淆硝笑肖萧销霄 xie些亵偕写勰协卸屑懈挟携撷斜械楔歇泄泻燮胁薤蝎蟹谐谢邪鞋 ',
    'xin信囟心忻新欣芯薪衅辛锌馨 xing兴刑型姓幸形性惺擤星杏猩腥荇荥行邢醒陉 xiong兄凶匈汹熊胸雄 xiu休修咻嗅朽秀绣羞袖锈 xu勖叙吁嘘墟婿序徐恤戌旭絮绪续蓄蓿虚许诩酗需须 xuan儇喧宣悬揎旋炫玄癣眩绚萱谖轩选 xue削学穴薛血谑雪靴 ',
    'xun勋埙寻巡巽循旬殉汛熏荀荨蕈薰训讯询迅逊驯 ya丫亚伢压吖呀哑垭崖押揠涯牙芽蚜衙讶轧雅鸦鸭 yan严俨偃兖厌厣咽唁堰奄宴岩延彦掩沿淹演炎烟焉焰燕盐眼研砚艳芫菸蜒衍言讠谚谳赝郾鄢阉阎雁颜验 yang仰佯养央扬杨样殃氧洋漾疡痒秧羊阳鸯 ',
    'yao吆咬夭妖姚尧摇爻瑶窑耀腰舀药要谣遥邀钥 ye业也冶叶噎夜掖揶曳椰液爷耶腋谒邺野靥页 yi一义乙亦亿以仪伊佚佾依倚刈劓医呓咦咿圯埸壹夷奕姨宜屹已异弈弋彝役忆意懿抑挹揖易椅毅沂溢疑疫益矣移绎翌翼肄胰臆艺苡薏蚁衣裔议译诒诣谊逸遗邑铱颐 ',
    'yin印吟吲因垠堙姻寅尹廴引殷淫胤茚茵荫鄞银阴隐音饮 ying嘤婴嬴应影撄映樱盈硬缨英茔荧莹莺萤营萦蓥蝇赢迎郢颖鹰 yo哟 yong佣俑勇咏墉壅庸恿拥永泳涌用痈臃蛹踊雍 you优佑侑卣又友右呦尢尤幼幽忧悠攸有油游犹由莜莠莸诱邮酉釉铀 ',
    'yu与予于伛余俞俣喻域娱宇寓屿峪御愈愉愚揄榆欲毓浴淤渔渝煜狱玉盂禹禺羽育舆芋萸蓣虞裕誉语谀谕豫迂逾遇郁隅雨预驭鱼 yuan元冤原员园圆垣垸塬怨愿掾援渊源猿缘苑袁辕远院鸳 yue岳悦曰月粤约越跃阅龠 yun云允匀孕晕耘芸蕴运郓郧酝陨韵 za匝咂咋拶杂砸 ',
    'zai再哉在宰栽灾载 zan咱攒暂赞 zang奘脏葬赃 zao凿唣噪早枣澡灶燥皂糟藻蚤躁造遭 ze仄则啧择泽责赜 zei贼 zen怎谮 zeng增憎赠 zha乍吒咤哳喳扎揸札柞栅榨渣炸眨诈铡闸 zhai债宅寨摘斋窄 zhan占展崭战搌斩栈毡沾湛盏瞻站粘绽蘸詹谵 ',
    'zhang丈仉仗帐张彰掌杖樟涨漳瘴章胀账鄣长障 zhao兆召啁找招昭沼照爪罩肇诏赵 zhe哲折摺浙着者著蔗蛰谪辙这遮锗 zhen侦圳振斟枕珍甄疹真砧臻蓁诊贞针镇阵震 zheng争帧征怔拯挣政整正狰症睁蒸证诤郑 ',
    'zhi之侄值制卮只吱址埴峙帜志执指挚掷摭支旨智枝植止殖汁治滞炙痔直知秩稚窒纸织置职肢脂至致芝芷蜘质趾郅陟 zhong中仲众冢忠盅种终肿衷重钟 zhou周咒宙州帚昼洲皱粥肘舟荮诌轴骤 zhu丶主伫住侏助嘱拄朱柱株注烛煮猪珠瞩祝竹筑苎茱蛀蛛诛诸贮逐邾铸驻 zhua抓 ',
    'zhuai拽 zhuan专啭撰砖篆赚转 zhuang壮妆庄撞桩状装 zhui坠缀赘追锥 zhun准谆 zhuo倬卓啄拙捉擢桌浊灼茁诼酌 zi仔兹咨姿子字孜淄渍滋滓籽紫自谘资龇 zong偬宗总棕粽纵综踪鬃 zou奏揍诹走邹鄹陬 zu俎卒族祖租组诅足阻 zuan攥纂钻 ',
    'zui嘴最罪蕞醉 zun尊撙遵 zuo佐作做唑坐左座昨琢阼',
  ].join('');
  var emojiPinyinMap = null;
  var CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

  function emojiPinyinChars() {
    if (emojiPinyinMap) return emojiPinyinMap;
    emojiPinyinMap = Object.create(null);
    EMOJI_PINYIN_TABLE.split(' ').forEach(function (entry) {
      var m = /^[a-z]+/.exec(entry);
      if (!m) return;
      var chars = entry.slice(m[0].length);
      for (var i = 0; i < chars.length; i++) {
        if (!emojiPinyinMap[chars[i]]) emojiPinyinMap[chars[i]] = m[0];
      }
    });
    return emojiPinyinMap;
  }

  /*
   * 文本的拼音：{ full: 全拼串, initials: 首字母串 }，小写。字母数字原样保留，其余字符（标点、未收录的汉字、
   * Emoji）作为分隔（连续的只记一个空格），避免跨词误配。
   */
  function emojiPinyin(text) {
    var map = emojiPinyinChars();
    var full = '';
    var initials = '';
    var s = String(text || '').toLowerCase();
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      var py = map[ch];
      if (py) { full += py; initials += py[0]; }
      else if (/[a-z0-9]/.test(ch)) { full += ch; initials += ch; }
      else if (!/[\s'_-]/.test(ch) && full.slice(-1) !== ' ') { full += ' '; initials += ' '; }
    }
    return { full: full, initials: initials };
  }

  // 搜索词规范化：小写、去声调（ü 记作 v）、去掉空格与隔音符
  function normalizeEmojiQuery(query) {
    var q = String(query || '').trim().toLowerCase();
    if (typeof q.normalize === 'function') q = q.normalize('NFD').replace(/u\u0308/g, 'v').replace(/[\u0300-\u036f]/g, '');
    return { raw: q, compact: q.replace(/[\s'’_-]+/g, '') };
  }

  /*
   * 一个 Emoji 与搜索词的匹配度：0 完全相等、1 前缀、2 包含、-1 不匹配。
   * fields：中文名、英文 key、别名等字符串；只有 ASCII 搜索词才按拼音（全拼、首字母）匹配含汉字的字段。
   */
  function emojiMatchRank(fields, query) {
    var q = typeof query === 'string' ? normalizeEmojiQuery(query) : query;
    if (!q || !q.raw) return 0;
    var ascii = /^[a-z0-9]+$/.test(q.compact);
    var best = -1;
    var consider = function (text, needle) {
      if (!text || !needle) return;
      var at = text.indexOf(needle);
      if (at === -1) return;
      var rank = text === needle ? 0 : at === 0 ? 1 : 2;
      if (best === -1 || rank < best) best = rank;
    };
    (fields || []).forEach(function (f) {
      if (f == null || f === '') return;
      var text = String(f).toLowerCase();
      consider(text, q.raw);
      if (ascii) {
        consider(text.replace(/[\s_-]+/g, ''), q.compact);
        if (CJK_RE.test(text)) {
          var py = emojiPinyin(text);
          consider(py.full.replace(/ /g, ''), q.compact);
          consider(py.initials.replace(/ /g, ''), q.compact);
        }
      }
    });
    return best;
  }

  /*
   * 过滤并排序 Emoji：entries 为任意对象，fieldsOf(entry) 返回参与匹配的字符串数组。
   * 按匹配度（相等、前缀、包含）分档，同档内保持原有顺序；搜索词为空时原样返回。
   */
  function searchEmojis(entries, query, fieldsOf) {
    var list = Array.isArray(entries) ? entries : [];
    var q = normalizeEmojiQuery(query);
    if (!q.raw) return list.slice();
    var ranked = [];
    list.forEach(function (entry, i) {
      var rank = emojiMatchRank(fieldsOf(entry), q);
      if (rank !== -1) ranked.push({ entry: entry, rank: rank, i: i });
    });
    ranked.sort(function (a, b) { return a.rank - b.rank || a.i - b.i; });
    return ranked.map(function (r) { return r.entry; });
  }

  // ---------------------------------------------------------------- Emoji 页：原生 Emoji + 后端 Emoji 包（AKKIA-868）
  /*
   * 数据来源（实机诊断确认）：
   * - 飞书原生 Emoji：原生 Emoji 页签内容组件的 hooks 里有分组数组 [{ type, title: '默认表情', keys: [...],
   *   emojis: { key: { key, text, imageKey, isDeleted, skinKeys } }, skinKeyToDefaultKey }]（顺序与原生面板一致，
   *   只含默认肤色），「最常使用」组件的 hooks 里有 { keys, emojis }。只读数组与对象属性，不调用任何函数。
   *   读不到（原生 Emoji 页签未挂载且本机没有缓存）时退回 SDK：GET_EMOJIS 只读查询返回全量 map（含各肤色变体），去掉已删除与肤色变体后按 map 顺序作为一个分组。
   * - 图片：native-resource://sdk/image?key=<imageKey>（飞书客户端本机图片通道，实测可加载原图）；
   *   后端 Emoji 包的图片只用本后端 /api/emoji-media/ 的签名地址，其他地址一律丢弃。
   * - 插入（实机源码）：原生表情弹层组件实例的 addEmoji(text, key, larkEmojiKey) 调用
   *   editor.execCommand('emoji', { text, key, larkEmojiKey }) 并把焦点还给输入框，面板不关闭；
   *   onEmojiClick 会在插入后关闭面板，只作最后的退路。text 与原生一致，为 '[名称]'。
   */
  var EMOJI_IMAGE_KEY_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/;
  var EMOJI_TEXT_MAX = 64;
  // 尺寸对齐飞书原生 Emoji 面板（实机诊断：默认表情每行 9 个、图标 24px、行距约 36px）
  var EMOJI_COLUMNS = 9;
  var EMOJI_ICON_PX = 24;
  var EMOJI_ROW_PX = 36;
  var EMOJI_RESOURCE_BATCH = 50;
  var EMOJI_RECENT_SHOW = 24;
  var EMOJI_NATIVE_MAX = 1000;
  var EMOJI_COMMAND = 'emoji';
  var NATIVE_EMOJI_SRC_PREFIX = 'native-resource://sdk/image?key=';
  var GET_EMOJIS_CMD = '4140|im.v1.GetEmojisRequest|im.v1.GetEmojisResponse|1|GET_EMOJIS';

  function emojiText(v) {
    return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, EMOJI_TEXT_MAX) : '';
  }

  // 一条原生 Emoji：{ key, text, imageKey }；已删除或字段不合法时返回 null（只读数据属性）
  function emojiRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var key = dataProp(raw, 'key');
    var imageKey = dataProp(raw, 'imageKey');
    if (dataProp(raw, 'isDeleted') === true) return null;
    if (typeof key !== 'string' || !EMOJI_KEY_RE.test(key)) return null;
    if (typeof imageKey !== 'string' || !EMOJI_IMAGE_KEY_RE.test(imageKey) || imageKey.indexOf('..') !== -1) return null;
    return { key: key, text: emojiText(dataProp(raw, 'text')) || key, imageKey: imageKey };
  }

  function emojiKeysOf(list, emojis, out, seen) {
    var n = arrayLength(list);
    for (var i = 0; i < n && out.length < EMOJI_NATIVE_MAX; i++) {
      var k = dataProp(list, String(i));
      if (typeof k !== 'string' || seen[k] || !emojis[k]) continue;
      seen[k] = true;
      out.push(k);
    }
    return out;
  }

  function collectEmojiMap(map, into) {
    if (!map || typeof map !== 'object') return;
    var keys;
    try { keys = Object.keys(map).slice(0, EMOJI_NATIVE_MAX * 4); } catch (e) { return; }
    keys.forEach(function (k) {
      if (into[k]) return;
      var r = emojiRecord(dataProp(map, k));
      if (r && r.key === k) into[k] = r;
    });
  }

  /*
   * 原生面板里的 Emoji 数据 → { groups: [{ title, keys }], emojis: { key: { key, text, imageKey } }, frequent: [keys] }。
   * groupsRaw 为分组数组（元素含 title、keys、emojis），frequentRaw 为 { keys, emojis }（可为空）。
   * 分组里的 key 只保留在 emojis 里有有效记录的；没有任何可用分组时返回 null。
   */
  function nativeEmojiSet(groupsRaw, frequentRaw) {
    var emojis = {};
    var groups = [];
    var n = Array.isArray(groupsRaw) ? arrayLength(groupsRaw) : 0;
    for (var i = 0; i < n && i < 50; i++) {
      var g = dataProp(groupsRaw, String(i));
      if (!g || typeof g !== 'object') continue;
      collectEmojiMap(dataProp(g, 'emojis'), emojis);
    }
    var seen = {};
    for (var j = 0; j < n && j < 50; j++) {
      var grp = dataProp(groupsRaw, String(j));
      if (!grp || typeof grp !== 'object') continue;
      var keys = emojiKeysOf(dataProp(grp, 'keys'), emojis, [], seen);
      if (keys.length) groups.push({ title: emojiText(dataProp(grp, 'title')) || '飞书表情', keys: keys });
    }
    if (!groups.length) return null;
    var frequent = [];
    if (frequentRaw && typeof frequentRaw === 'object') {
      collectEmojiMap(dataProp(frequentRaw, 'emojis'), emojis);
      frequent = emojiKeysOf(dataProp(frequentRaw, 'keys'), emojis, [], {});
    }
    return { groups: groups, emojis: emojis, frequent: frequent, source: 'panel' };
  }

  /*
   * SDK 退路：GET_EMOJIS 响应（{ data: { emojis: map, version } } 或直接 { emojis }）→ 同 nativeEmojiSet 的结构，
   * 一个分组。去掉已删除的、作为其他 Emoji 肤色变体出现的（skinKeys）；没有可用条目时返回 null。
   */
  function nativeEmojiFromSdk(resp) {
    var data = resp && typeof resp === 'object' ? dataProp(resp, 'data') : null;
    var payload = data && typeof data === 'object' ? data : resp;
    var map = payload && typeof payload === 'object' ? dataProp(payload, 'emojis') : null;
    if (!map || typeof map !== 'object') return null;
    var emojis = {};
    collectEmojiMap(map, emojis);
    var variants = {};
    var order;
    try { order = Object.keys(map); } catch (e) { order = []; }
    order.forEach(function (k) {
      var raw = dataProp(map, k);
      var skins = raw && typeof raw === 'object' ? dataProp(raw, 'skinKeys') : null;
      var n = Array.isArray(skins) ? arrayLength(skins) : 0;
      for (var i = 0; i < n; i++) {
        var s = dataProp(skins, String(i));
        if (typeof s === 'string' && s !== k) variants[s] = true;
      }
    });
    var keys = order.filter(function (k) { return emojis[k] && !variants[k]; }).slice(0, EMOJI_NATIVE_MAX);
    if (!keys.length) return null;
    return { groups: [{ title: '飞书表情', keys: keys }], emojis: emojis, frequent: [], source: 'sdk' };
  }

  // 本机缓存的原生 Emoji（localStorage）还原：结构不符时返回 null
  function restoreNativeEmojiSet(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.groups)) return null;
    var groupsRaw = raw.groups.map(function (g) {
      return g && typeof g === 'object' ? { title: g.title, keys: g.keys, emojis: raw.emojis } : null;
    });
    var set = nativeEmojiSet(groupsRaw, { keys: raw.frequent, emojis: raw.emojis });
    if (set) set.source = raw.source === 'sdk' ? 'sdk' : 'panel';
    return set;
  }

  /*
   * 在原生面板宿主 Fiber（当前提交树，path 为从树根到它的路径）附近找 Emoji 数据与插入入口：
   * - 沿 path 向上（至多 60 层）找类组件实例自身的 addEmoji 函数（原生表情弹层组件），同时记下它的 props.editor
   *   （带 execCommand）与 onEmojiClick；
   * - 在子树里（限定节点数）找分组数组与「最常使用」数据。
   * 返回 { groups, frequent, inserter: { addEmoji, editor, onEmojiClick, owner } }，找不到的为 null。只读属性。
   */
  function findNativeEmojiData(hostFiber, options) {
    var out = { groups: null, frequent: null, inserter: null };
    if (!hostFiber) return out;
    var o = options || {};
    var path = Array.isArray(o.path) ? o.path : [hostFiber];
    for (var p = path.length - 1, k = 0; p >= 0 && k < 60 && !out.inserter; p--, k++) {
      var f = path[p];
      var inst = f && f.tag === 1 ? f.stateNode : null;
      if (!inst || typeof inst !== 'object') continue;
      var add = dataProp(inst, 'addEmoji');
      if (typeof add !== 'function') continue;
      var props = dataProp(inst, 'props');
      var editor = props && typeof props === 'object' ? dataProp(props, 'editor') : null;
      var click = props && typeof props === 'object' ? dataProp(props, 'onEmojiClick') : null;
      out.inserter = {
        owner: inst, addEmoji: add,
        editor: editor && typeof editor === 'object' && typeof dataProp(editor, 'execCommand') === 'function' ? editor : null,
        onEmojiClick: typeof click === 'function' ? click : typeof dataProp(inst, 'handleEmojiClick') === 'function' ?
          dataProp(inst, 'handleEmojiClick') : null,
      };
    }
    var limit = o.subtree || NATIVE_DATA_SUBTREE;
    var stack = hostFiber.child ? [hostFiber.child] : [];
    for (var n = 0; stack.length && n < limit && !(out.groups && out.frequent); n++) {
      var node = stack.pop();
      var holders;
      try { holders = nativeDataHolders(node); } catch (e) { holders = []; }
      for (var i = 0; i < holders.length; i++) {
        var h = holders[i];
        if (!h || typeof h !== 'object') continue;
        if (Array.isArray(h)) {
          var first = dataProp(h, '0');
          if (!out.groups && first && typeof first === 'object' && typeof dataProp(first, 'title') === 'string' &&
            Array.isArray(dataProp(first, 'keys')) && dataProp(first, 'emojis') && typeof dataProp(first, 'emojis') === 'object') {
            out.groups = h;
          }
        } else if (!out.frequent && dataProp(h, 'title') === undefined && Array.isArray(dataProp(h, 'keys')) &&
          dataProp(h, 'emojis') && typeof dataProp(h, 'emojis') === 'object') {
          out.frequent = h;
        }
      }
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
    return out;
  }

  /*
   * 诊断：输入框里（或任意节点下）Emoji 节点的呈现状态，用于排查「插入后显示空白方块」。
   * 只看 img 与类名含 emoji 的元素（不读文本内容），取最后 max 个：类名、属性、图片的 src / complete /
   * naturalWidth，以及计算样式里的尺寸与背景图（原样记录，诊断只进自己的后端）。
   */
  function describeEmojiNodes(scope, getStyle, max) {
    var out = [];
    if (!scope || typeof scope.querySelectorAll !== 'function') return out;
    var nodes;
    try { nodes = Array.prototype.slice.call(scope.querySelectorAll('img, [class*="emoji"]')); } catch (e) { return out; }
    nodes.slice(-(max || 4)).forEach(function (n) {
      var row = { tag: tagOf(n), cls: classOf(n).slice(0, 200), attrs: {} };
      try {
        Array.prototype.slice.call(n.attributes || [], 0, 20).forEach(function (a) {
          if (a.name !== 'class') row.attrs[a.name] = String(a.value).slice(0, 300);
        });
      } catch (e) { /* ignore */ }
      if (row.tag === 'img') {
        row.src = String(n.currentSrc || n.src || '').slice(0, 300);
        row.complete = Boolean(n.complete);
        row.natural = [toInt(n.naturalWidth, 0), toInt(n.naturalHeight, 0)];
      }
      try {
        var cs = getStyle ? getStyle(n) : null;
        if (cs) {
          row.style = { w: cs.width, h: cs.height, bg: String(cs.backgroundImage || '').slice(0, 300), bgPos: cs.backgroundPosition, display: cs.display };
        }
      } catch (e) { /* ignore */ }
      out.push(row);
    });
    return out;
  }

  /*
   * GET_EMOJIS 响应里有记录（未删除）的 key：用于确认企业自定义 Emoji 的资源已被飞书客户端加载。
   * 实机诊断：输入框里的 Emoji 节点按客户端本机的 Emoji 资源渲染，资源里还没有的 key（其他租户的自定义 Emoji）
   * 会渲染成没有图片的空白方块，且之后不会自动刷新；发送后由服务端解析，显示正常。
   */
  function emojiResourceKeys(resp, keys) {
    var data = resp && typeof resp === 'object' ? dataProp(resp, 'data') : null;
    var payload = data && typeof data === 'object' ? data : resp;
    var map = payload && typeof payload === 'object' ? (dataProp(payload, 'emojis') || dataProp(payload, 'emojiResources')) : null;
    if (!map || typeof map !== 'object') return [];
    return (keys || []).filter(function (k) {
      var e = dataProp(map, k);
      return Boolean(e && typeof e === 'object' && dataProp(e, 'isDeleted') !== true);
    });
  }

  // 把 key 列表按 n 个一批切分（去重，保持顺序）
  function batchKeys(keys, n) {
    var seen = {};
    var flat = (keys || []).filter(function (k) { if (typeof k !== 'string' || seen[k]) return false; seen[k] = true; return true; });
    var out = [];
    for (var i = 0; i < flat.length; i += n) out.push(flat.slice(i, i + n));
    return out;
  }

  function nativeEmojiSrc(imageKey) {
    return typeof imageKey === 'string' && EMOJI_IMAGE_KEY_RE.test(imageKey) && imageKey.indexOf('..') === -1
      ? NATIVE_EMOJI_SRC_PREFIX + encodeURIComponent(imageKey) : '';
  }

  // 后端下发的图片地址：只接受本后端 /api/emoji-media/<数字> 的签名地址
  function emojiMediaUrl(url, server) {
    var base = normalizeServer(server);
    if (!base || typeof url !== 'string' || url.length > 1024) return '';
    var prefix = base + '/api/emoji-media/';
    if (url.indexOf(prefix) !== 0) return '';
    return /^\d{1,18}\?[A-Za-z0-9=&%._-]*$/.test(url.slice(prefix.length)) ? url : '';
  }

  /*
   * 解析 /api/sync/emoji-packs 响应 → [{ id, name, groups: { id: name }, items: [{ key, text, group, src }] }]；
   * 非法条目（key 不合法、图片地址不是本后端签名地址）跳过，没有条目的包不保留。结构不符时返回 null。
   */
  function parseEmojiPacks(json, server) {
    if (!json || typeof json !== 'object' || !Array.isArray(json.packs)) return null;
    var out = [];
    json.packs.slice(0, 200).forEach(function (p) {
      if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(p.id)) return;
      var groups = {};
      (Array.isArray(p.groups) ? p.groups : []).forEach(function (g) {
        if (g && typeof g.id === 'string') groups[g.id] = emojiText(g.name) || g.id;
      });
      var seen = {};
      var items = [];
      (Array.isArray(p.items) ? p.items : []).slice(0, 5000).forEach(function (it) {
        if (!it || typeof it.key !== 'string' || !EMOJI_KEY_RE.test(it.key) || seen[it.key]) return;
        var src = emojiMediaUrl(it.url, server);
        if (!src) return;
        seen[it.key] = true;
        items.push({ key: it.key, text: emojiText(it.label) || it.key, group: typeof it.group === 'string' ? it.group : '', src: src });
      });
      if (items.length) out.push({ id: p.id, name: emojiText(p.name) || p.id, groups: groups, items: items });
    });
    return out;
  }

  function emojiEntry(key, text, src, source, packName) {
    return { id: key, key: key, text: text, src: src, source: source, packName: packName || '' };
  }

  // 按 key 查找一个 Emoji 的显示信息：先原生，再各后端包（同一 key 以先出现者为准）
  function emojiIndex(native, packs) {
    var index = {};
    if (native && native.emojis) {
      Object.keys(native.emojis).forEach(function (k) {
        var r = native.emojis[k];
        var src = nativeEmojiSrc(r.imageKey);
        if (src) index[k] = emojiEntry(k, r.text, src, 'native');
      });
    }
    (packs || []).forEach(function (p) {
      p.items.forEach(function (it) { if (!index[it.key]) index[it.key] = emojiEntry(it.key, it.text, it.src, 'pack', p.name); });
    });
    return index;
  }

  /*
   * Emoji 页的滚动流分区（与「表情」页同一套布局）：最近使用 → 原生各分组 → 各后端 Emoji 包。
   * input：{ recent: [key], native: nativeEmojiSet 的结果, packs: parseEmojiPacks 的结果, query }。
   * 有搜索词时只返回一个搜索结果分区（原生与后端包一起按中文名、key、全拼与首字母匹配，同一 key 只出现一次）。
   */
  function buildEmojiSections(input) {
    var inp = input || {};
    var native = inp.native || null;
    var packs = inp.packs || [];
    var index = emojiIndex(native, packs);
    if (String(inp.query || '').trim()) {
      var all = [];
      var seen = {};
      var push = function (e) { if (e && !seen[e.key]) { seen[e.key] = true; all.push(e); } };
      if (native) native.groups.forEach(function (g) { g.keys.forEach(function (k) { push(index[k]); }); });
      packs.forEach(function (p) {
        p.items.forEach(function (it) { push(emojiEntry(it.key, it.text, it.src, 'pack', p.name)); });
      });
      return [{
        key: 'e-search', kind: 'emoji-search', title: '搜索结果',
        entries: searchEmojis(all, inp.query, function (e) { return [e.text, e.key]; }),
      }];
    }
    var recent = [];
    (inp.recent || []).forEach(function (k) { if (index[k] && recent.length < EMOJI_RECENT_SHOW) recent.push(index[k]); });
    var sections = [{ key: 'e-recent', kind: 'emoji-recent', title: '最近使用', icon: '🕘', entries: recent }];
    if (native) {
      native.groups.forEach(function (g, i) {
        var entries = g.keys.map(function (k) { return index[k]; }).filter(Boolean);
        sections.push({ key: 'e-native:' + i, kind: 'emoji-native', title: g.title, count: entries.length, entries: entries });
      });
    } else {
      sections.push({ key: 'e-native:none', kind: 'emoji-native', title: '飞书表情', count: 0, entries: [], unavailable: true });
    }
    packs.forEach(function (p) {
      var entries = p.items.map(function (it) { return emojiEntry(it.key, it.text, it.src, 'pack', p.name); });
      sections.push({ key: 'e-pack:' + p.id, kind: 'emoji-pack', title: p.name, count: entries.length, cover: entries[0].src, entries: entries });
    });
    return sections;
  }

  /*
   * 插入一个 Emoji 到输入框：依次尝试 addEmoji（原生插入、面板不关闭）、editor.execCommand('emoji', …)、
   * onEmojiClick（会关闭面板）。inserter 见 findNativeEmojiData。成功返回所用入口名，全部失败返回 ''。
   * 入口返回 false 或抛错视为失败，继续下一个。
   */
  function insertEmoji(inserter, emoji) {
    if (!inserter || !emoji || !EMOJI_KEY_RE.test(String(emoji.key || ''))) return '';
    var text = '[' + (emojiText(emoji.text) || emoji.key) + ']';
    var key = emoji.key;
    var attempts = [
      ['addEmoji', function () { return inserter.addEmoji.call(inserter.owner, text, key, key); }, inserter.addEmoji],
      ['execCommand', function () {
        return inserter.editor.execCommand(EMOJI_COMMAND, { text: text, key: key, larkEmojiKey: key });
      }, inserter.editor],
      ['onEmojiClick', function () {
        return inserter.onEmojiClick.call(inserter.owner, { stopPropagation: function () {}, preventDefault: function () {} }, text, key, key);
      }, inserter.onEmojiClick],
    ];
    for (var i = 0; i < attempts.length; i++) {
      if (!attempts[i][2]) continue;
      try {
        if (attempts[i][1]() !== false) return attempts[i][0];
      } catch (e) { /* 试下一个入口 */ }
    }
    return '';
  }

  function recentId(packId, itemId) {
    return String(packId) + ':' + String(itemId);
  }

  /*
   * 「最近使用」列表按使用时间倒序混合保存两类记录（共用上限 RECENT_MAX）：
   * - StickerHub 贴纸：字符串 'packId:itemId'（与旧版本存储兼容）；
   * - 飞书原生贴纸：{ kind: 'native', key, width, height, preview }，以 'native:' + key 去重。
   */
  var NATIVE_PREFIX = 'native:';
  var NATIVE_PACK = { id: '__native__', name: '飞书原生贴纸' };
  var PREVIEW_MAX = 2048;

  // 预览图只保存 http(s) / blob: 地址（不保存 data: 等大块内容，也不保存任何可执行的 scheme）
  function safePreview(url) {
    var s = typeof url === 'string' ? url.trim() : '';
    return s.length <= PREVIEW_MAX && /^(https?:|blob:)/i.test(s) ? s : '';
  }

  /*
   * 原生贴纸的持久预览：记录时把格子里已加载的 <img> 缩放绘制成小尺寸 data:image 缩略图保存。
   * 飞书原生贴纸格的图片地址通常是会话内的 blob: 或带时效的地址，重启或过期后无法再加载，
   * 因此只保存这种自带像素的小图（限定 png / jpeg / webp、base64、长度上限），不保存其他 data: 内容。
   */
  // 兜底缩略图按 2x 像素密度生成：「最近使用」格子内的图约 52–64 CSS 像素，长边 128 像素；
  // 编码结果超过 NATIVE_THUMB_MAX（与后端同步字段上限一致）时依次降低质量 / 尺寸，长边不低于 104（52 的 2x）
  var NATIVE_THUMB_SIDE = 128;
  var NATIVE_THUMB_STEPS = [[128, 0.92], [128, 0.8], [116, 0.75], [104, 0.7], [104, 0.55]];
  var NATIVE_THUMB_MAX = 16384;
  var NATIVE_THUMB_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

  function safeThumb(url) {
    return typeof url === 'string' && url.length <= NATIVE_THUMB_MAX && NATIVE_THUMB_RE.test(url) ? url : '';
  }

  // 把已校验的缩略图 data URL 转成 Blob（渲染时再生成 blob: 地址，兼容不放行 data: 图片的页面 CSP）
  function dataUrlToBlob(url, atobFn, BlobCtor) {
    if (!safeThumb(url) || typeof atobFn !== 'function' || typeof BlobCtor !== 'function') return null;
    var comma = url.indexOf(',');
    var mime = url.slice(5, url.indexOf(';'));
    try {
      var bin = atobFn(url.slice(comma + 1));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new BlobCtor([bytes], { type: mime });
    } catch (e) {
      return null;
    }
  }

  // 可保存的原生贴纸预览：持久缩略图优先，其次 http(s) / blob: 地址
  function nativePreview(url) {
    return safeThumb(url) || safePreview(url);
  }

  /*
   * 从已加载完成的 <img> 生成缩略图；图片未加载、跨域被污染（toDataURL 抛错）、编码结果过大或格式不符时返回空串。
   * 先尝试 webp（保留透明且体积小），不支持时浏览器会退回 png。
   */
  function nativeThumbnail(img, doc, steps) {
    if (!img || !doc || typeof doc.createElement !== 'function') return '';
    var w = toInt(img.naturalWidth, 0);
    var h = toInt(img.naturalHeight, 0);
    if (!img.complete || !w || !h) return '';
    var list = Array.isArray(steps) && steps.length ? steps : NATIVE_THUMB_STEPS;
    try {
      for (var i = 0; i < list.length; i++) {
        var scale = Math.min(1, list[i][0] / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * scale));
        var ch = Math.max(1, Math.round(h * scale));
        var canvas = doc.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        var ctx = canvas.getContext && canvas.getContext('2d');
        if (!ctx) return '';
        if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, cw, ch);
        var out = safeThumb(canvas.toDataURL('image/webp', list[i][1]));
        if (out) return out;
      }
    } catch (e) {
      return ''; // 跨域被污染时 toDataURL 抛 SecurityError
    }
    return '';
  }

  /*
   * 飞书原生贴纸的图片来源（「最近使用」与 ❤️ 收藏区共用，渲染见 nativeStickerImg）：
   * 1. 原图缓存：记录时把原生格子经飞书自己的图片加载链路（imageSource）已加载出的原始图片字节，按图片 key
   *    存进本机 IndexedDB；清晰度与动图（GIF / 动态 webp）与原生面板一致，重启后仍可用；
   * 2. 贴纸数据里的原图地址（image.origin / source 等的 http(s) urls，不用 thumbnail 与 smallUrl 小图）；
   * 3. 持久缩略图 / 记录时的预览地址：只在前两者拿不到（离线、key 失效、未缓存）时兜底。
   * sticker 可以是最近使用里的原生记录 { kind: 'native', key, preview }，也可以是原生面板数据里的贴纸对象
   * （如 customizedStickers 的条目）。返回 { key, urls, thumb }；认不出 key 时返回 null。
   */
  function nativeImageSources(sticker) {
    if (!sticker || typeof sticker !== 'object') return null;
    var key = '';
    var urls = [];
    if (sticker.kind === 'native') {
      var n = nativeRecent(sticker);
      if (n) key = n.key;
    } else {
      var found = stickerImageOf(sticker);
      if (found) { key = found.key; urls = found.originalUrls.slice(); }
    }
    if (!key) return null;
    return { key: key, urls: urls, thumb: nativePreview(sticker.preview) };
  }

  // 原图缓存只收图片类型、大小有上限的 Blob（不收 svg 等可含脚本的格式）
  var NATIVE_IMAGE_MAX = 4 * 1024 * 1024;
  var NATIVE_IMAGE_CACHE_MAX = 80;
  var NATIVE_IMAGE_TYPE_RE = /^image\/(gif|png|apng|jpeg|webp)$/i;

  function acceptNativeImage(blob) {
    if (!blob || typeof blob !== 'object') return false;
    var size = blob.size;
    return typeof size === 'number' && size > 0 && size <= NATIVE_IMAGE_MAX &&
      NATIVE_IMAGE_TYPE_RE.test(String(blob.type || ''));
  }

  // 原图缓存超出上限时要删除的 key：按写入时间保留最新的 max 条
  function nativeImageEvictions(records, max) {
    var list = (Array.isArray(records) ? records : []).filter(function (r) {
      return r && typeof r.key === 'string' && typeof r.at === 'number';
    });
    var limit = typeof max === 'number' ? max : NATIVE_IMAGE_CACHE_MAX;
    if (list.length <= limit) return [];
    return list.slice().sort(function (a, b) { return b.at - a.at; }).slice(limit).map(function (r) { return r.key; });
  }

  /*
   * 一个原生贴纸图片的来源切换状态（纯逻辑，nativeStickerImg 使用）：
   * - 非缓存来源按 urls → thumb 的顺序排列，只有「当前来源加载失败」才前进到下一个；
   * - 原图缓存命中时叠加在当前来源之上，不消耗非缓存来源；缓存加载失败时撤掉缓存，恢复到原来的非缓存来源。
   * current() 返回 { kind: 'cache' | 'list' | 'none', url }，kind 为 'none' 时应显示占位。
   */
  function nativeSourceChain(src) {
    var list = src && Array.isArray(src.urls) ? src.urls.slice() : [];
    if (src && src.thumb) list.push(src.thumb);
    var idx = 0;
    var cache = '';
    var current = function () {
      if (cache) return { kind: 'cache', url: cache };
      return idx < list.length ? { kind: 'list', url: list[idx] } : { kind: 'none', url: '' };
    };
    return {
      current: current,
      useCache: function (url) {
        if (typeof url === 'string' && url) cache = url;
        return current();
      },
      // 换掉叠加层（空串为撤掉，恢复到原来的非缓存来源），不消耗非缓存来源
      setCache: function (url) {
        cache = typeof url === 'string' ? url : '';
        return current();
      },
      fail: function () {
        if (cache) cache = '';
        else if (idx < list.length) idx++;
        return current();
      },
    };
  }

  /*
   * 按 key 管理 blob: 地址：同一 key 重新生成时撤销旧地址；总数超过 max 时撤销最久未用的；
   * close() 撤销全部地址，之后 put 一律不再生成（卸载后迟到的异步结果不会新建地址）。
   */
  function createUrlPool(U, max) {
    var urls = {};
    var order = [];
    var closed = false;
    var limit = typeof max === 'number' && max > 0 ? max : NATIVE_IMAGE_CACHE_MAX;
    function revoke(k) {
      try { U.revokeObjectURL(urls[k]); } catch (e) { /* ignore */ }
      delete urls[k];
      var i = order.indexOf(k);
      if (i !== -1) order.splice(i, 1);
    }
    function touch(k) {
      var i = order.indexOf(k);
      if (i !== -1) order.splice(i, 1);
      order.push(k);
    }
    return {
      get: function (k) {
        if (!Object.prototype.hasOwnProperty.call(urls, k)) return '';
        touch(k);
        return urls[k];
      },
      put: function (k, blob) {
        if (closed || !U || typeof U.createObjectURL !== 'function') return '';
        if (Object.prototype.hasOwnProperty.call(urls, k)) revoke(k);
        var url;
        try { url = U.createObjectURL(blob); } catch (e) { return ''; }
        urls[k] = url;
        order.push(k);
        while (order.length > limit) revoke(order[0]);
        return url;
      },
      drop: function (k) {
        if (Object.prototype.hasOwnProperty.call(urls, k)) revoke(k);
      },
      size: function () { return order.length; },
      isClosed: function () { return closed; },
      close: function () {
        closed = true;
        order.slice().forEach(revoke);
      },
    };
  }

  /*
   * 借用原生格子图片地址的协议放行规则。飞书渲染层用自己的图片协议显示贴纸（1.8.6 实机诊断：协议归类为 other，
   * 借用一次都没成功），协议名随客户端版本可能变化，因此不写死：只在飞书自己的贴纸 <img> 已用某个协议加载成功时，
   * 才在本次会话内放行这个协议（learnImageScheme）。放行结果只存在内存：借来的地址只给我们的 <img> 显示、
   * 经登记器读取字节写入本机原图缓存，不写进最近使用记录、不随最近使用同步到后端。诊断另行原样记录格子与聊天贴纸
   * 的图片地址（含未放行的协议，见 gifProbe / seenSrc），只上传到自己的后端。
   * 脚本类、本地文件、浏览器内部页与非图片协议一律不放行，即使飞书页面里出现。
   */
  var IMAGE_SCHEME_RE = /^([a-z][a-z0-9+.-]{0,31}):/i;
  var BASE_IMAGE_SCHEMES = ['http', 'https', 'blob'];
  var BLOCKED_IMAGE_SCHEMES = [
    'javascript', 'vbscript', 'data', 'file', 'filesystem', 'about', 'view-source', 'chrome', 'chrome-extension',
    'chrome-untrusted', 'devtools', 'ws', 'wss', 'ftp', 'mailto', 'tel', 'sms', 'intent', 'jar',
  ];
  var LEARNED_SCHEMES_MAX = 4;
  // 借用地址只在内存使用，长度上限放宽（飞书地址可能带较长的播放 / 解密参数）
  var CAPTURE_SRC_MAX = 16384;

  // 地址的协议名（小写）；不是合法协议前缀时返回空串
  function imageScheme(src) {
    var m = IMAGE_SCHEME_RE.exec(typeof src === 'string' ? src.trim() : '');
    return m ? m[1].toLowerCase() : '';
  }

  // 可以从飞书已加载的贴纸 <img> 学习放行的协议：不是 http(s) / blob:，也不在禁止名单里
  function learnableScheme(src) {
    var s = imageScheme(src);
    return s && BASE_IMAGE_SCHEMES.indexOf(s) === -1 && BLOCKED_IMAGE_SCHEMES.indexOf(s) === -1 ? s : '';
  }

  // 把学到的协议加入放行列表（去重、限量）；返回是否新增
  function learnImageScheme(list, src) {
    var s = learnableScheme(src);
    if (!s || !Array.isArray(list) || list.indexOf(s) !== -1 || list.length >= LEARNED_SCHEMES_MAX) return false;
    list.push(s);
    return true;
  }

  // 可以借用 / 缓存的格子图片地址：blob: 与 http(s)，以及本次会话从飞书贴纸 <img> 学到的协议
  function nativeCaptureSrc(src, schemes) {
    var s = typeof src === 'string' ? src.trim() : '';
    if (!s || s.length > CAPTURE_SRC_MAX) return '';
    if (/^(https?:|blob:)/i.test(s)) return s;
    var scheme = learnableScheme(s);
    return scheme && Array.isArray(schemes) && schemes.indexOf(scheme) !== -1 ? s : '';
  }

  /*
   * 图片字节是不是动图（只看文件头，读不出时按静态处理）：
   * GIF 有两个以上图形控制扩展块，WebP 的 VP8X 头带动画标志，PNG 在首个 IDAT 前有 acTL（APNG）。
   */
  function isAnimatedImage(bytes) {
    var b = bytes && typeof bytes.length === 'number' ? bytes : null;
    if (!b || b.length < 16) return false;
    var at = function (i, s) {
      for (var j = 0; j < s.length; j++) if (b[i + j] !== s.charCodeAt(j)) return false;
      return true;
    };
    if (at(0, 'GIF8')) {
      var frames = 0;
      for (var i = 13; i + 2 < b.length; i++) {
        if (b[i] === 0x21 && b[i + 1] === 0xF9 && b[i + 2] === 0x04 && ++frames > 1) return true;
      }
      return false;
    }
    if (at(0, 'RIFF') && at(8, 'WEBP')) return at(12, 'VP8X') && b.length > 20 && (b[20] & 0x02) !== 0;
    if (b[0] === 0x89 && at(1, 'PNG')) {
      for (var p = 8; p + 8 <= b.length;) {
        var len = ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
        if (at(p + 4, 'acTL')) return true;
        if (at(p + 4, 'IDAT')) return false;
        p += 12 + len;
      }
    }
    return false;
  }

  /*
   * 格子里叠加在常规来源之上的图：原图缓存（cache）与借来的原生地址（live），各为 { url, anim } 或空。
   * 动图优先于静态图，同类时原图缓存优先（重启后仍在）。返回 { from: 'cache' | 'live', url, anim } 或 null。
   */
  function pickNativeOverlay(cache, live) {
    var ok = function (o) { return o && typeof o.url === 'string' && o.url ? o : null; };
    var c = ok(cache);
    var l = ok(live);
    var pick = function (o, from) { return { from: from, url: o.url, anim: Boolean(o.anim) }; };
    if (c && c.anim) return pick(c, 'cache');
    if (l && l.anim) return pick(l, 'live');
    if (c) return pick(c, 'cache');
    return l ? pick(l, 'live') : null;
  }

  // 借来的原生地址是否替换已有的：没有旧的、新的是动图而旧的不是，或同为静态 / 动图但地址变了（旧地址可能已失效）
  function shouldReplaceBorrowed(old, next) {
    if (!next || !next.url) return false;
    if (!old || !old.url) return true;
    if (Boolean(old.anim) !== Boolean(next.anim)) return Boolean(next.anim);
    return old.url !== next.url;
  }

  // 原生格子是否在播放动图的提示：飞书静态展示的格子带 sticker-wrapper-static（只作提示，字节判断优先）
  function nativeCellAnimHint(cls) {
    return !/(^|\s)sticker-wrapper-static(\s|$)/.test(typeof cls === 'string' ? cls : '');
  }

  // 规范化一条飞书原生贴纸记录；缺少有效 key 时返回 null
  function nativeRecent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var key = normalizeKey(raw.key);
    if (!isValidKey(key)) return null;
    return {
      kind: 'native',
      key: key,
      width: toInt(raw.width, 0),
      height: toInt(raw.height, 0),
      preview: nativePreview(raw.preview),
    };
  }

  // 记录的去重标识；无法识别的记录返回空串（读取时略过）
  function recentEntryId(entry) {
    if (typeof entry === 'string') return entry;
    var n = nativeRecent(entry);
    return n ? NATIVE_PREFIX + n.key : '';
  }

  /*
   * 「最近使用」按账号同步到后端（POST/GET /api/sync/recent，Bearer Sync Token）。
   *
   * 本机 localStorage 只是离线缓存，结构 { v: 3, list, listOwner, bindings, pending }：
   * - list / listOwner：最近一次从后端拿到的列表 [{ id, entry, at }]（entry 为 'packId:itemId' 或原生贴纸对象，
   *   at 为毫秒）及其所属账号（'<后端>|<账号>'）；
   * - bindings：已确认的「登录凭据指纹 → 账号」对应关系 [{ fp, account }]，只有后端用该凭据返回过账号才记录；
   * - pending：尚未确认上传的操作 [{ op: 'use'|'remove', id, entry, at, owner }]，每个归属下每条记录只保留最后一次操作。
   * 操作的 owner 标明归属：凭据已确认账号时为 'a:<后端>|<账号>'，否则为 'f:<凭据指纹>'。
   * 只有确认属于当前凭据对应账号的列表和操作才会显示和上传；未确认前只显示当前凭据自己的操作。
   * 换凭据或退出登录时不删除待上传操作：先用旧凭据补传（再吊销旧令牌），补传失败的留在本机，
   * 同一账号再次登录后补传；归属无法确认的操作既不显示也不交给其他账号。
   * 后端按记录取「使用 / 移除」中较新的时间戳，移除会留下墓碑；重试同一操作由后端去重。
   */
  var RECENT_STORE_VERSION = 3;
  var RECENT_SYNC_BATCH = 20; // 单次请求最多的操作数
  // 单次请求体的字节预算：原生贴纸可能带最长 16 KB 的缩略图，按字节分批，保证不超过后端 64 KB 的请求体上限
  var RECENT_SYNC_BYTES = 56 * 1024;
  var RECENT_PENDING_MAX = 60;
  var RECENT_BINDINGS_MAX = 8;
  // 旧版本（只存在本机、没有时间戳）的记录迁移时使用极早的时间戳：保持原有顺序，
  // 排在任何真实使用之后，也不会盖过其他设备已经同步的移除
  var RECENT_LEGACY_AT_BASE = 1000000;
  var HUB_RECENT_ID_RE = /^\d{1,18}:\d{1,18}$/;
  var MAX_SAFE_MS = 9007199254740991;

  function emptyRecentStore() {
    return { v: RECENT_STORE_VERSION, list: [], listOwner: '', bindings: [], pending: [], packs: [] };
  }

  /*
   * 贴纸包「最近发送」时间（底栏与分区按最近发送排序，对齐 Telegram），随最近使用一起按账号同步：
   * - 标识：StickerHub 同步包为 'pack:<包 ID>'，飞书原生贴纸包为 'larkpack:<stickerSetId>'；
   * - 本机缓存 packs：[{ id, at }]，与 list 同属 listOwner 账号；待上传操作为 { op: 'pack', id, at, owner }，
   *   与最近使用共用待上传队列、归属规则与分批上传（请求体 packs 字段）；
   * - 后端不支持（响应没有 packs 字段）或暂时不可达时，本机照常按这些时间排序（本地降级）。
   */
  var PACK_USE_ID_RE = /^(?:pack:\d{1,18}|larkpack:[A-Za-z0-9_-]{1,64})$/;
  var PACK_USE_MAX = 100;

  function validPackUseId(id) {
    return typeof id === 'string' && PACK_USE_ID_RE.test(id);
  }

  // 合并若干 [{ id, at }]：同一包取较新的时间，按时间倒序保留前 PACK_USE_MAX 个
  function mergePackUses(lists) {
    var map = {};
    (lists || []).forEach(function (list) {
      (Array.isArray(list) ? list : []).forEach(function (x) {
        var at = x && validAt(x.at);
        if (!at || !validPackUseId(x.id)) return;
        if (!map[x.id] || at > map[x.id]) map[x.id] = at;
      });
    });
    return Object.keys(map).map(function (id) { return { id: id, at: map[id] }; })
      .sort(function (a, b) { return b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); })
      .slice(0, PACK_USE_MAX);
  }

  function validRecentId(id) {
    var s = typeof id === 'string' ? id : '';
    if (HUB_RECENT_ID_RE.test(s)) return true;
    return s.indexOf(NATIVE_PREFIX) === 0 && isValidKey(s.slice(NATIVE_PREFIX.length));
  }

  /*
   * 最近使用的记录编解码：贴纸（默认）与 Emoji 共用同一套本机缓存、待上传队列、账号归属与同步控制器，
   * 只在记录格式与同步地址上不同。Emoji 记录就是飞书 Emoji key（字符串），同步到 /api/sync/recent-emoji，
   * 与贴纸最近使用分开存储（后端也是两张表）。
   */
  var EMOJI_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var STICKER_RECENT_CODEC = {
    record: function (entry) { return recentRecord(entry); },
    validId: function (id) { return validRecentId(id); },
    parseItem: function (x, id) {
      return id.indexOf(NATIVE_PREFIX) === 0
        ? recentRecord({ key: x.key, width: x.width, height: x.height, preview: x.preview })
        : recentRecord(id);
    },
    url: function (server) { return recentSyncUrl(server); },
  };
  var EMOJI_RECENT_CODEC = {
    record: function (entry) { return typeof entry === 'string' && EMOJI_KEY_RE.test(entry) ? { id: entry, entry: entry } : null; },
    validId: function (id) { return typeof id === 'string' && EMOJI_KEY_RE.test(id); },
    parseItem: function (x, id) { return EMOJI_RECENT_CODEC.record(id); },
    url: function (server) {
      var base = normalizeServer(server);
      return base ? base + '/api/sync/recent-emoji' : '';
    },
  };

  // 规范化一条记录为 { id, entry }；无法识别时返回 null
  function recentRecord(entry) {
    if (typeof entry === 'string') return HUB_RECENT_ID_RE.test(entry) ? { id: entry, entry: entry } : null;
    var n = nativeRecent(entry);
    return n ? { id: NATIVE_PREFIX + n.key, entry: n } : null;
  }

  function validAt(v) {
    var n = Number(v);
    return isFinite(n) && n >= 1 && n <= MAX_SAFE_MS ? Math.floor(n) : 0;
  }

  function validOwner(owner) {
    return typeof owner === 'string' && /^[af]:./.test(owner);
  }

  function copyRecentStore(store) {
    return {
      v: RECENT_STORE_VERSION, list: store.list.slice(), listOwner: store.listOwner,
      bindings: store.bindings.slice(), pending: store.pending.slice(),
      packs: Array.isArray(store.packs) ? store.packs.slice() : [],
    };
  }

  // 读取本机缓存：兼容旧结构 { fp, list }（只存在本机），旧记录转为待上传的使用操作（归属旧凭据）
  function migrateRecentStore(raw, codec) {
    var cd = codec || STICKER_RECENT_CODEC;
    var store = emptyRecentStore();
    if (raw && typeof raw === 'object' && raw.v === RECENT_STORE_VERSION) {
      store.listOwner = typeof raw.listOwner === 'string' ? raw.listOwner : '';
      (Array.isArray(raw.list) ? raw.list : []).forEach(function (x) {
        var r = x && cd.record(x.entry);
        var at = x && validAt(x.at);
        if (r && at) store.list.push({ id: r.id, entry: r.entry, at: at });
      });
      (Array.isArray(raw.bindings) ? raw.bindings : []).forEach(function (b) {
        if (b && typeof b.fp === 'string' && b.fp && typeof b.account === 'string' && b.account) {
          store.bindings.push({ fp: b.fp, account: b.account });
        }
      });
      store.bindings = store.bindings.slice(-RECENT_BINDINGS_MAX);
      (Array.isArray(raw.pending) ? raw.pending : []).forEach(function (x) {
        if (!x || !validOwner(x.owner) || !validAt(x.at)) return;
        if (x.op === 'use') {
          var r = cd.record(x.entry);
          if (r) store.pending.push({ op: 'use', id: r.id, entry: r.entry, at: validAt(x.at), owner: x.owner });
        } else if (x.op === 'remove' && cd.validId(x.id)) {
          store.pending.push({ op: 'remove', id: x.id, entry: null, at: validAt(x.at), owner: x.owner });
        } else if (x.op === 'pack' && validPackUseId(x.id)) {
          store.pending.push({ op: 'pack', id: x.id, entry: null, at: validAt(x.at), owner: x.owner });
        }
      });
      store.pending = store.pending.slice(-RECENT_PENDING_MAX);
      store.packs = mergePackUses([raw.packs]);
      return store;
    }
    if (cd === STICKER_RECENT_CODEC && raw && typeof raw === 'object' && typeof raw.fp === 'string' && raw.fp &&
      Array.isArray(raw.list)) {
      var n = 0;
      raw.list.forEach(function (entry) {
        var r = recentRecord(entry);
        if (!r || n >= RECENT_MAX) return;
        store.pending.push({ op: 'use', id: r.id, entry: r.entry, at: RECENT_LEGACY_AT_BASE - n, owner: 'f:' + raw.fp });
        n++;
      });
    }
    return store;
  }

  // 该凭据已确认的账号（'<后端>|<账号>'），未确认时为空串
  function recentAccountOf(store, fp) {
    if (!store || !fp) return '';
    for (var i = store.bindings.length - 1; i >= 0; i--) {
      if (store.bindings[i].fp === fp) return store.bindings[i].account;
    }
    return '';
  }

  // 属于当前凭据的操作归属：凭据自己的操作，以及（已确认时）该账号名下的操作
  function recentOwners(store, fp) {
    if (!fp) return [];
    var account = recentAccountOf(store, fp);
    return account ? ['f:' + fp, 'a:' + account] : ['f:' + fp];
  }

  // 本机显示用的最近使用列表（记录数组：字符串 ID 或原生贴纸对象），按使用时间倒序。
  // 只显示确认属于当前凭据的内容：凭据尚未确认账号（如刚换令牌、请求失败）时只显示该凭据自己的操作。
  function recentView(store, fp) {
    if (!store || !fp) return [];
    var account = recentAccountOf(store, fp);
    var owners = recentOwners(store, fp);
    var map = {};
    function touch(id) {
      if (!map[id]) map[id] = { id: id, entry: null, usedAt: 0, removedAt: 0 };
      return map[id];
    }
    if (account && store.listOwner === account) {
      store.list.forEach(function (x) {
        var m = touch(x.id);
        if (x.at > m.usedAt) { m.usedAt = x.at; m.entry = x.entry; }
      });
    }
    store.pending.forEach(function (x) {
      if (owners.indexOf(x.owner) === -1 || x.op === 'pack') return;
      var m = touch(x.id);
      if (x.op === 'use') {
        if (x.at > m.usedAt) { m.usedAt = x.at; m.entry = x.entry; }
      } else if (x.at > m.removedAt) {
        m.removedAt = x.at;
      }
    });
    return Object.keys(map).map(function (k) { return map[k]; })
      .filter(function (m) { return m.entry && m.usedAt > m.removedAt; })
      .sort(function (a, b) { return b.usedAt - a.usedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); })
      .slice(0, RECENT_MAX)
      .map(function (m) { return m.entry; });
  }

  // 当前凭据下各贴纸包的最近发送时间 { id: at }：已确认账号的本机缓存与属于当前凭据的待上传操作取较新值
  function packUseView(store, fp) {
    var out = {};
    if (!store || !fp) return out;
    var account = recentAccountOf(store, fp);
    var owners = recentOwners(store, fp);
    var lists = [];
    if (account && store.listOwner === account) lists.push(store.packs);
    lists.push(store.pending.filter(function (x) { return x.op === 'pack' && owners.indexOf(x.owner) !== -1; }));
    mergePackUses(lists).forEach(function (x) { out[x.id] = x.at; });
    return out;
  }

  // 超出上限时优先丢弃不属于当前凭据的最早操作，仍超出时才丢弃当前凭据的最早操作
  function capPending(pending, owners) {
    var out = pending.slice();
    while (out.length > RECENT_PENDING_MAX) {
      var idx = -1;
      for (var i = 0; i < out.length; i++) {
        if (owners.indexOf(out[i].owner) === -1 && (idx === -1 || out[i].at < out[idx].at)) idx = i;
      }
      if (idx === -1) idx = 0;
      out.splice(idx, 1);
    }
    return out;
  }

  // 记录一次本机操作：op 为 { op: 'use', entry }、{ op: 'remove', id } 或 { op: 'pack', id }（贴纸包最近发送）；
  // 返回新的缓存（不修改入参）。
  // 时间戳严格递增，保证同一毫秒内的多次操作仍按先后排序。
  function recordRecentOp(store, op, fp, nowMs, codec) {
    var cd = codec || STICKER_RECENT_CODEC;
    if (!fp || !op) return store;
    var base = store && store.v === RECENT_STORE_VERSION ? store : emptyRecentStore();
    var id;
    var entry = null;
    if (op.op === 'use') {
      var r = cd.record(op.entry);
      if (!r) return base;
      id = r.id;
      entry = r.entry;
    } else if ((op.op === 'remove' && cd.validId(op.id)) ||
      (op.op === 'pack' && cd === STICKER_RECENT_CODEC && validPackUseId(op.id))) {
      id = op.id;
    } else {
      return base;
    }
    var last = 0;
    base.list.forEach(function (x) { if (x.at > last) last = x.at; });
    base.pending.forEach(function (x) { if (x.at > last) last = x.at; });
    (base.packs || []).forEach(function (x) { if (x.at > last) last = x.at; });
    var at = Math.min(Math.max(Math.floor(Number(nowMs) || 0), last + 1), MAX_SAFE_MS);
    var account = recentAccountOf(base, fp);
    var owner = account ? 'a:' + account : 'f:' + fp;
    var owners = recentOwners(base, fp);
    var next = copyRecentStore(base);
    // 同一归属下同一条记录只保留最后一次操作
    next.pending = base.pending.filter(function (x) { return !(x.id === id && owners.indexOf(x.owner) !== -1); });
    next.pending.push({ op: op.op, id: id, entry: entry, at: at, owner: owner });
    next.pending = capPending(next.pending, owners);
    return next;
  }

  function utf8Length(text) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
    return text.length * 3;
  }

  // 本次要上传的一批操作（按时间先后，最多 RECENT_SYNC_BATCH 条、请求体不超过 RECENT_SYNC_BYTES）；
  // 没有时返回空数组（改为只读取）。第一条总会带上：单条操作远小于字节预算。
  function recentOpsToSend(store, fp) {
    if (!store || !fp) return [];
    var owners = recentOwners(store, fp);
    var sorted = store.pending
      .filter(function (x) { return owners.indexOf(x.owner) !== -1; })
      .sort(function (a, b) { return a.at - b.at; });
    var batch = [];
    var bytes = 32; // {"used":[],"removed":[]}
    for (var i = 0; i < sorted.length && batch.length < RECENT_SYNC_BATCH; i++) {
      var size = utf8Length(JSON.stringify(recentRequestBody([sorted[i]]))) - 24;
      if (batch.length && bytes + size > RECENT_SYNC_BYTES) break;
      batch.push(sorted[i]);
      bytes += size + 1;
    }
    return batch;
  }

  // 不属于当前凭据、暂时无法上传的操作数（属于其他账号，或旧凭据失效前没能确认归属）
  function recentHeldCount(store, fp) {
    if (!store) return 0;
    var owners = recentOwners(store, fp);
    return store.pending.filter(function (x) { return owners.indexOf(x.owner) === -1; }).length;
  }

  function recentRequestBody(ops) {
    var used = [];
    var removed = [];
    var packs = [];
    (ops || []).forEach(function (x) {
      if (x.op === 'pack') {
        packs.push({ id: x.id, used_at: x.at });
      } else if (x.op === 'use') {
        var item = { id: x.id, used_at: x.at };
        if (x.entry && typeof x.entry === 'object') {
          item.width = x.entry.width;
          item.height = x.entry.height;
          item.preview = x.entry.preview;
        }
        used.push(item);
      } else {
        removed.push({ id: x.id, removed_at: x.at });
      }
    });
    var body = { used: used, removed: removed };
    if (packs.length) body.packs = packs; // 只在有包操作时带上，请求体与旧版本保持一致
    return body;
  }

  // 解析后端返回的列表；结构不符时返回 null（按同步失败处理，不改本机缓存）
  function parseRecentResponse(json, codec) {
    var cd = codec || STICKER_RECENT_CODEC;
    if (!json || typeof json !== 'object' || !Array.isArray(json.items)) return null;
    var account = json.account == null ? '' : String(json.account);
    if (!account) return null;
    var list = [];
    json.items.forEach(function (x) {
      if (!x || typeof x !== 'object') return;
      var at = validAt(x.used_at);
      var id = typeof x.id === 'string' ? x.id : '';
      var r = id ? cd.parseItem(x, id) : null;
      if (r && at && r.id === id) list.push({ id: r.id, entry: r.entry, at: at });
    });
    // packs：贴纸包最近发送时间；旧版本后端没有这个字段时为 null（本机降级保存）
    var packs = null;
    if (Array.isArray(json.packs)) {
      packs = mergePackUses([json.packs.map(function (x) {
        return x && typeof x === 'object' ? { id: x.id, at: x.used_at } : null;
      })]);
    }
    return { account: account, list: list.slice(0, RECENT_MAX), packs: packs };
  }

  /*
   * 采用后端用某个凭据（server + fp）返回的结果：
   * - 记下「凭据 → 账号」的对应关系，该凭据自己的待上传操作改记到账号名下；
   * - 本次请求上传的操作（sent）已被后端合并，从待上传中移除；其他归属的操作原样保留；
   * - 只有 adoptList 为真（当前凭据、当前代次的同步）才用返回结果替换本机列表；旧凭据的补传、换凭据前发出的请求
   *   等迟到的结果只确认归属、清理已上传的操作，不会用较旧的列表覆盖当前列表（即使属于同一账号）。
   */
  function applyRecentResponse(store, parsed, server, fp, sent, adoptList) {
    var base = store && store.v === RECENT_STORE_VERSION ? store : emptyRecentStore();
    var account = server + '|' + parsed.account;
    var sentKeys = {};
    (sent || []).forEach(function (x) { sentKeys[x.op + '|' + x.id + '|' + x.at + '|' + x.owner] = true; });
    var next = copyRecentStore(base);
    next.pending = base.pending.filter(function (x) {
      return !sentKeys[x.op + '|' + x.id + '|' + x.at + '|' + x.owner];
    }).map(function (x) {
      return x.owner === 'f:' + fp ? { op: x.op, id: x.id, entry: x.entry, at: x.at, owner: 'a:' + account } : x;
    });
    next.bindings = base.bindings.filter(function (b) { return b.fp !== fp; });
    next.bindings.push({ fp: fp, account: account });
    next.bindings = next.bindings.slice(-RECENT_BINDINGS_MAX);
    var ownPacks = base.listOwner === account ? base.packs || [] : [];
    if (adoptList) {
      next.list = parsed.list.slice();
      next.listOwner = account;
    }
    if (parsed.packs) {
      if (adoptList) next.packs = parsed.packs.slice();
    } else if (next.listOwner === account) {
      // 后端不支持包排序同步：已上传的包操作不再重发，改为保存在本机缓存里继续参与排序
      var sentPacks = (sent || []).filter(function (x) { return x.op === 'pack'; });
      next.packs = mergePackUses([ownPacks, sentPacks]);
    }
    return next;
  }

  // 退出登录：清除本机列表（记录仍在后端），待上传操作保留到同一账号再次登录
  function dropRecentList(store) {
    var next = copyRecentStore(store && store.v === RECENT_STORE_VERSION ? store : emptyRecentStore());
    next.list = [];
    next.listOwner = '';
    next.packs = [];
    return next;
  }

  var RECENT_MAX_ROUNDS = 5;

  /*
   * 最近使用同步控制器。deps：fetch(url, init)、now()、context() → { server, fp, token }、getStore()、
   * setStore(store)、onApplied()。
   * - sync()：用当前凭据上传属于它的待同步操作（没有时只读取），采用后端返回的列表；
   * - flush(ctx)：凭据即将被替换或吊销前，用旧凭据补传属于它的操作并确认归属（不替换当前列表）。
   * 失败（网络、401、429、5xx、响应格式不符）时不改本机缓存，待上传操作保留到下次再试，不打扰用户；
   * 后端返回 404（尚未升级到支持同步的版本）时本次会话对该凭据不再请求，照常只用本机缓存。
   * 两者都返回 Promise，结果为 'ok' / 'failed' / 'skipped' / 'queued'。
   */
  function createRecentSync(deps) {
    var codec = deps.codec || STICKER_RECENT_CODEC;
    var st = { inflight: false, again: false, seq: 0, lastAttemptAt: 0, lastOkAt: 0, error: '', unsupportedFp: '' };

    function post(ctx, ops) {
      var init = {
        method: ops.length ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + ctx.token },
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      };
      if (ops.length) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(recentRequestBody(ops));
      }
      var request;
      try { request = Promise.resolve(deps.fetch(codec.url(ctx.server), init)); } catch (e) { request = Promise.reject(e); }
      return request.then(function (resp) {
        if (resp.status === 404) {
          st.unsupportedFp = ctx.fp;
          throw new Error('后端版本不支持最近使用同步');
        }
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.json();
      }).then(function (json) {
        var parsed = parseRecentResponse(json, codec);
        if (!parsed) throw new Error('响应格式不符');
        return parsed;
      });
    }

    function usable(ctx) {
      return Boolean(ctx && ctx.fp && ctx.token && codec.url(ctx.server) && st.unsupportedFp !== ctx.fp);
    }

    function sync(round) {
      var r = round || 0;
      var ctx = deps.context();
      if (!usable(ctx)) return Promise.resolve('skipped');
      if (st.inflight) { st.again = true; return Promise.resolve('queued'); }
      var ops = recentOpsToSend(deps.getStore(), ctx.fp);
      var seq = ++st.seq;
      st.inflight = true;
      st.again = false;
      st.lastAttemptAt = deps.now();
      return post(ctx, ops).then(function (parsed) {
        // 后端已合并本次上传的操作：即使凭据已在请求途中切换也要记下结果，
        // 但只有当前凭据、当前代次的响应才替换列表，迟到的旧响应不得覆盖更新的列表
        var current = seq === st.seq && deps.context().fp === ctx.fp;
        deps.setStore(applyRecentResponse(deps.getStore(), parsed, ctx.server, ctx.fp, ops, current));
        if (current) {
          st.lastOkAt = deps.now();
          st.error = '';
          if (typeof deps.onApplied === 'function') deps.onApplied();
        } else {
          refreshIfSameAccount(ctx.server + '|' + parsed.account);
        }
        return 'ok';
      }, function (e) {
        if (seq === st.seq) st.error = String((e && e.message) || e);
        return 'failed';
      }).then(function (result) {
        if (seq !== st.seq) return result;
        st.inflight = false;
        var again = st.again;
        st.again = false;
        // 成功后还有待上传的操作（超过单批上限，或请求期间又有新操作）时接着同步，单次触发最多 RECENT_MAX_ROUNDS 轮
        var more = result === 'ok' && (again || recentOpsToSend(deps.getStore(), ctx.fp).length > 0);
        if (more && r + 1 < RECENT_MAX_ROUNDS) return sync(r + 1).then(function () { return result; });
        return result;
      });
    }

    function flush(ctx) {
      if (!usable(ctx)) return Promise.resolve('skipped');
      var rounds = 0;
      function step() {
        var ops = recentOpsToSend(deps.getStore(), ctx.fp);
        if (!ops.length) return Promise.resolve(rounds ? 'ok' : 'skipped');
        rounds++;
        return post(ctx, ops).then(function (parsed) {
          deps.setStore(applyRecentResponse(deps.getStore(), parsed, ctx.server, ctx.fp, ops, false));
          refreshIfSameAccount(ctx.server + '|' + parsed.account);
          return rounds < RECENT_MAX_ROUNDS ? step() : 'ok';
        }, function () { return 'failed'; });
      }
      return step();
    }

    // 迟到的结果不替换列表，但清理了已上传的操作：当前凭据属于同一账号时重新拉取一次，
    // 以后端合并后的结果为准（同步进行中时排在其后）
    function refreshIfSameAccount(account) {
      var fp = deps.context().fp;
      if (fp && recentAccountOf(deps.getStore(), fp) === account) sync();
    }

    return {
      sync: sync,
      flush: flush,
      // 切换凭据时调用：放弃等待进行中的请求（其结果仍按所用凭据记录），下次触发立即重新同步
      reset: function () {
        st.seq++;
        st.inflight = false;
        st.again = false;
        st.lastAttemptAt = 0;
        st.error = '';
      },
      state: function () {
        return {
          inflight: st.inflight, lastAttemptAt: st.lastAttemptAt, lastOkAt: st.lastOkAt,
          error: st.error, unsupportedFp: st.unsupportedFp,
        };
      },
    };
  }

  /*
   * 把最近使用记录映射成可渲染、可发送的条目 [{ id, pack, item, native }]：
   * StickerHub 记录对照当前同步结果，已删除/已屏蔽的自动略过；飞书原生记录直接还原。
   */
  function resolveRecent(recent, packs) {
    var index = {};
    (packs || []).forEach(function (pack) {
      pack.items.forEach(function (item) { index[recentId(pack.id, item.id)] = { pack: pack, item: item }; });
    });
    var out = [];
    (Array.isArray(recent) ? recent : []).forEach(function (entry) {
      if (typeof entry === 'string') {
        if (index[entry]) out.push({ id: entry, pack: index[entry].pack, item: index[entry].item, native: false });
        return;
      }
      var n = nativeRecent(entry);
      if (!n) return;
      out.push({
        id: NATIVE_PREFIX + n.key,
        pack: NATIVE_PACK,
        native: true,
        item: {
          id: NATIVE_PREFIX + n.key, key: n.key, width: n.width, height: n.height,
          thumbUrl: n.preview, emoji: '', url: '', native: n,
        },
      });
    });
    return out;
  }

  // 「发送后自动关闭表情面板」：未显式保存布尔值时默认开启，用户显式关闭（false）时尊重设置
  function closeAfterSendEnabled(settings) {
    var v = settings && typeof settings === 'object' ? settings.closeAfterSend : undefined;
    return typeof v === 'boolean' ? v : true;
  }

  // ---------------------------------------------------------------- 表情面板：统一滚动流（对齐 Telegram 布局）
  /*
   * 表情页签是一条纵向连续滚动流：最近使用 → 飞书收藏 ❤️ → StickerHub 同步包 → 飞书原生贴纸包，
   * 底栏按分区跳转，滚动时高亮当前分区。以下为纯逻辑（分区构建、排序、按需渲染的行布局、右键菜单项），
   * UI 只负责把结果画出来。
   */
  var RECENT_SHOW = 20; // 最近使用显示 5 列 × 4 排（存储上限仍为 RECENT_MAX）
  var FAVORITES_PACK = { id: '__favorites__', name: '飞书收藏' };
  var NATIVE_SET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var NATIVE_DATA_ANCESTORS = 40;
  var NATIVE_DATA_SUBTREE = 4000;
  var NATIVE_DATA_HOOKS = 30;

  // 一张飞书原生贴纸（收藏或原生包内的贴纸对象）→ 可渲染、可发送的条目；没有有效 key 时返回 null
  // 显示图与「最近使用」共用 nativeImageSources（AKKIA-794）：原图缓存 → 原图地址 → 兜底缩略图，不用 thumbnail / smallUrl；
  // item.raw 保留原生贴纸对象交给 nativeStickerImg 渲染，item.url 为第一个原图地址（复制为图片、记录预览用）
  function nativeStickerEntry(raw, pack) {
    var found = stickerImageOf(raw);
    if (!found) return null;
    var url = found.originalUrls[0] || '';
    var n = nativeRecent({ key: found.key, width: found.width, height: found.height, preview: url });
    if (!n) return null;
    return {
      id: NATIVE_PREFIX + n.key,
      pack: pack || NATIVE_PACK,
      native: true,
      item: {
        id: NATIVE_PREFIX + n.key, key: n.key, width: n.width, height: n.height, thumbUrl: url, url: url, emoji: '',
        native: n, raw: raw,
      },
    };
  }

  // ❤️ 收藏（customizedStickers，原生顺序）→ 条目数组；入参不是数组时返回 null（表示没读到）
  function favoriteEntries(raw) {
    if (!Array.isArray(raw)) return null;
    var out = [];
    var seen = {};
    raw.forEach(function (s) {
      var e = nativeStickerEntry(s, FAVORITES_PACK);
      if (e && !seen[e.id]) { seen[e.id] = true; out.push(e); }
    });
    return out;
  }

  /*
   * ❤️ 收藏的增删与即时刷新（AKKIA-864，依据 1.8.7 实机探测）：
   * - 飞书每次收藏变化（无论在哪添加 / 删除）都向 Redux store 派发 CUSTOMIZED_STICKERS_CHANGE，payload 是完整的新收藏列表；
   *   原生面板外层组件 hooks 里缓存的 customizedStickers 会落后一拍（删除后仍是删除前的列表），所以刷新以这个 action 为准。
   * - 删除入口是原生 ❤️ 页列表组件实例上的 deleteSticker(sticker, lock)：sticker 为收藏列表里的原对象，lock 为
   *   { lock, unlock }（原生右键菜单用来锁定列表），函数内部捕获错误并自行提示，返回的 Promise 总是成功，
   *   因此删除结果以收藏列表里这张贴纸是否消失为准。它不带二次确认（原生右键菜单点「删除」即删），我们的面板与之一致。
   */
  var FAVORITES_CHANGE_ACTION = 'CUSTOMIZED_STICKERS_CHANGE';
  var FAVORITE_OWNER_SCAN = 20000;
  var STORE_SCAN = 20000;
  var STORES_MAX = 5;

  // CUSTOMIZED_STICKERS_CHANGE 的新收藏列表；不是这个 action 或 payload 不是对象数组时返回 null
  function favoritesFromAction(action) {
    if (!action || typeof action !== 'object' || action.type !== FAVORITES_CHANGE_ACTION) return null;
    var list = action.payload;
    if (!Array.isArray(list)) return null;
    for (var i = 0; i < list.length; i++) if (!list[i] || typeof list[i] !== 'object') return null;
    return list;
  }

  function isStoreLike(v) {
    return Boolean(v) && typeof v === 'object' && typeof v.dispatch === 'function' &&
      typeof v.getState === 'function' && typeof v.subscribe === 'function';
  }

  // 当前提交树里组件 props（含 props.context）上的 Redux store（去重，最多 STORES_MAX 个）
  function findStores(treeRoot, limit) {
    var out = [];
    var stack = treeRoot ? [treeRoot] : [];
    var add = function (v) { if (isStoreLike(v) && out.indexOf(v) === -1 && out.length < STORES_MAX) out.push(v); };
    for (var n = 0; stack.length && n < (limit || STORE_SCAN) && out.length < STORES_MAX; n++) {
      var f = stack.pop();
      var mp = f.memoizedProps;
      if (f.tag !== 5 && f.tag !== 6 && mp && typeof mp === 'object') {
        try {
          add(mp.store);
          if (mp.context && typeof mp.context === 'object') Object.keys(mp.context).slice(0, 80).forEach(function (k) { add(mp.context[k]); });
        } catch (e) { /* ignore */ }
      }
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return out;
  }

  /*
   * 包一层 store.dispatch：原样派发后，遇到收藏变化 action 调用 onFavorites(新列表)（回调出错不影响飞书）。
   * 返回还原函数：dispatch 仍是我们的包装时换回原函数；已被别人再包过一层时只停用回调，保持透传。
   */
  function hookStoreDispatch(store, onFavorites) {
    var orig = store.dispatch;
    var active = true;
    var wrapper = function (action) {
      var ret = orig.apply(this, arguments);
      if (active) {
        var list = null;
        try { list = favoritesFromAction(action); } catch (e) { list = null; }
        if (list) { try { onFavorites(list); } catch (e) { /* ignore */ } }
      }
      return ret;
    };
    store.dispatch = wrapper;
    return function restore() {
      active = false;
      try { if (store.dispatch === wrapper) store.dispatch = orig; } catch (e) { /* ignore */ }
    };
  }

  /*
   * 原生 ❤️ 页的收藏列表组件：类组件实例自带 deleteSticker 函数，props.customizedStickers 为数组。
   * 只在原生 ❤️ 页已渲染时存在；返回 { inst, list }，没有或不唯一时返回 null。
   */
  function findFavoritesOwner(treeRoot, limit) {
    var hit = null;
    var stack = treeRoot ? [treeRoot] : [];
    for (var n = 0; stack.length && n < (limit || FAVORITE_OWNER_SCAN); n++) {
      var f = stack.pop();
      if (f.tag === 1) {
        var inst = f.stateNode;
        var props = inst && inst.props;
        if (inst && typeof inst === 'object' && Object.prototype.hasOwnProperty.call(inst, 'deleteSticker') &&
          typeof inst.deleteSticker === 'function' && props && Array.isArray(props.customizedStickers)) {
          if (hit && hit.inst !== inst) return null;
          hit = { inst: inst, list: props.customizedStickers };
        }
      }
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return hit;
  }

  function favoriteIdOf(raw) {
    if (!raw || typeof raw !== 'object') return '';
    var id = raw.stickerId;
    return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
  }

  // 收藏列表里与我们面板上这张（图片 key + stickerId）完全对应的原对象；找不到或不唯一时返回 null，绝不猜
  function pickFavoriteTarget(list, key, stickerId) {
    if (!Array.isArray(list) || !key || !stickerId) return null;
    var hits = list.filter(function (s) {
      var found = s && typeof s === 'object' ? stickerImageOf(s) : null;
      return found && found.key === key && favoriteIdOf(s) === String(stickerId);
    });
    return hits.length === 1 ? hits[0] : null;
  }

  function favoriteListHas(list, stickerId) {
    return Array.isArray(list) && list.some(function (s) { return favoriteIdOf(s) === String(stickerId); });
  }

  /*
   * 删除一条飞书收藏。deps：
   *   findOwner() → { inst, list } | null（原生 ❤️ 页的列表组件，调用方负责必要时先切到原生 ❤️ 页）
   *   pushSeq() → 已收到的收藏变化 action 计数；latestPush() → 最近一次收到的完整收藏列表
   *   ownerList() → 此刻原生列表组件的 customizedStickers（重新从当前提交树读取，没有时返回 null）
   *   wait(ms) → Promise；stepMs 轮询间隔；timeoutMs 从调用删除起等待确认的总时长（默认 8 秒）
   * 删除成功只认本次调用之后的更新证据：调用后收到的完整列表里没有这张，或原生列表组件的数组换了新对象且没有这张。
   * 调用前就存在的缓存（无论是否含这张）都不算；飞书的 Promise 一直不结束也照样计时，迟到的拒绝被吞掉。
   * target：{ key, stickerId }。返回 Promise<{ ok, reason, list }>：成功时 list 为确认删除的那份新列表
   * （调用方用它立即刷新面板，不要再读可能落后的缓存），reason：
   *   no_owner 找不到原生列表组件 / not_found 列表里没有唯一对应的这一张（不调用删除）/
   *   call_failed 调用同步抛错 / not_confirmed 超时没有看到删除后的新列表（调用方不应重试）。
   */
  function deleteNativeFavorite(deps, target) {
    var t = target || {};
    var owner = null;
    try { owner = deps.findOwner(); } catch (e) { owner = null; }
    if (!owner) return Promise.resolve({ ok: false, reason: 'no_owner' });
    var before = owner.list;
    var raw = pickFavoriteTarget(before, t.key, t.stickerId);
    if (!raw) return Promise.resolve({ ok: false, reason: 'not_found' });
    var seq0 = Number(deps.pushSeq()) || 0;
    var noop = function () { /* 我们的面板不锁原生列表 */ };
    var called;
    try { called = owner.inst.deleteSticker(raw, { lock: noop, unlock: noop }); } catch (e) {
      return Promise.resolve({ ok: false, reason: 'call_failed' });
    }
    // 结果只看列表；飞书 Promise 的结算（含迟到的拒绝）一律忽略
    if (called && typeof called.then === 'function') { try { called.then(noop, noop); } catch (e) { /* ignore */ } }
    var step = deps.stepMs || 200;
    var total = deps.timeoutMs || 8000;
    // 返回确认删除的新列表；还没有证据时返回 null
    var confirmed = function () {
      try {
        if ((Number(deps.pushSeq()) || 0) > seq0) {
          var pushed = deps.latestPush();
          if (Array.isArray(pushed) && !favoriteListHas(pushed, t.stickerId)) return pushed;
        }
        var now = deps.ownerList();
        return Array.isArray(now) && now !== before && !favoriteListHas(now, t.stickerId) ? now : null;
      } catch (e) { return null; }
    };
    var poll = function (left) {
      var list = confirmed();
      if (list) return { ok: true, reason: '', list: list };
      if (left <= 0) return { ok: false, reason: 'not_confirmed' };
      return deps.wait(step).then(function () { return poll(left - step); });
    };
    return Promise.resolve().then(function () { return poll(total); });
  }

  /*
   * 原生 ❤️ 页列表第一格的 ＋（添加表情）：点击后由飞书弹出自己的选图窗口、上传并加入收藏，完成后派发
   * CUSTOMIZED_STICKERS_CHANGE（1.8.8 实机探测：按钮为 .customized-sticker-item.add-sticker-btn，onClick 是组件内部绑定的
   * 函数，上传走飞书客户端通道，页面里没有可直接调用的上传入口）。只认原生面板根节点内、不在我们节点里的唯一一个。
   */
  var NATIVE_ADD_FAVORITE_SEL = '.customized-sticker-item.add-sticker-btn';

  function findNativeAddButton(panelRoot) {
    if (!panelRoot || typeof panelRoot.querySelectorAll !== 'function') return null;
    var nodes;
    try { nodes = Array.prototype.slice.call(panelRoot.querySelectorAll(NATIVE_ADD_FAVORITE_SEL)); } catch (e) { return null; }
    nodes = nodes.filter(function (n) {
      try { return !(n.closest && n.closest('[data-stickerhub]')) && typeof n.click === 'function'; } catch (e) { return false; }
    });
    return nodes.length === 1 ? nodes[0] : null;
  }

  var FAVORITE_DELETE_REASONS = {
    no_owner: '没有找到飞书原生收藏列表',
    not_found: '飞书收藏里没有找到与这张完全对应的贴纸，未删除',
    call_failed: '调用飞书删除接口出错',
    not_confirmed: '飞书没有确认删除（可能网络异常）',
  };

  // 原生包封面：icon / cover / preview 可能是地址字符串或图片对象（底栏 24px 小图，缩略图也可用）；都没有时用第一张贴纸
  function coverUrlOf(value) {
    if (typeof value === 'string') return isHttpUrl(value) ? value : '';
    if (!value || typeof value !== 'object') return '';
    var image = value.image && typeof value.image === 'object' ? value.image : value;
    var holders = [image.origin, image, image.middle, image.thumbnail];
    for (var i = 0; i < holders.length; i++) {
      var u = holders[i] && typeof holders[i] === 'object' ? firstHttpUrl(holders[i].urls) : '';
      if (u) return u;
    }
    return '';
  }

  // 飞书原生贴纸包（userStickerSets）→ [{ id: 'larkpack:<stickerSetId>', setId, name, coverUrl, entries }]
  function nativeStickerSets(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    var seen = {};
    raw.forEach(function (set) {
      if (!set || typeof set !== 'object') return;
      var setId = set.stickerSetId == null ? '' : String(set.stickerSetId);
      if (!NATIVE_SET_ID_RE.test(setId) || seen[setId]) return;
      seen[setId] = true;
      var name = String(set.title == null ? '' : set.title).replace(/\s+/g, ' ').trim() || '飞书贴纸包';
      var pack = { id: 'larkpack:' + setId, name: name };
      var entries = [];
      var ids = {};
      (Array.isArray(set.stickers) ? set.stickers : []).forEach(function (s) {
        var e = nativeStickerEntry(s, pack);
        if (e && !ids[e.id]) { ids[e.id] = true; entries.push(e); }
      });
      var cover = coverUrlOf(set.icon) || coverUrlOf(set.cover) || coverUrlOf(set.preview) ||
        (entries[0] ? entries[0].item.thumbUrl : '');
      out.push({ id: pack.id, setId: setId, name: name, coverUrl: cover, entries: entries });
    });
    return out;
  }

  // 一个 Fiber 上可能带原生数据的值：props、类组件实例的 props / state、hooks 的状态（含数组首元素与 ref.current）
  function nativeDataHolders(fiber) {
    var out = [];
    var mp = fiber.memoizedProps;
    if (mp && typeof mp === 'object') out.push(mp);
    if (fiber.tag === 1) {
      var inst = fiber.stateNode;
      if (inst && typeof inst === 'object') { out.push(inst.props); out.push(inst.state); }
      return out;
    }
    var hook = fiber.memoizedState;
    for (var i = 0; hook && typeof hook === 'object' && i < NATIVE_DATA_HOOKS && 'next' in hook; i++) {
      var st = hook.memoizedState;
      if (st && typeof st === 'object') {
        out.push(st);
        if (Array.isArray(st) && st[0] && typeof st[0] === 'object') out.push(st[0]);
        if (st.current && typeof st.current === 'object') out.push(st.current);
      }
      hook = hook.next;
    }
    return out;
  }

  /*
   * 在原生表情面板的组件上找 ❤️ 收藏（customizedStickers）与原生贴纸包（userStickerSets）：
   * 先沿面板宿主 Fiber 向上（面板容器组件的 props / hooks），再在面板子树里找（限定节点数）。
   * 返回 { favorites, sets }，没找到的为 null。只读属性，不调用任何函数。
   */
  function findNativeStickerData(fiber, options) {
    var out = { favorites: null, sets: null };
    if (!fiber) return out;
    var visit = function (node) {
      var holders;
      try { holders = nativeDataHolders(node); } catch (e) { return false; }
      for (var i = 0; i < holders.length; i++) {
        var h = holders[i];
        if (!h || typeof h !== 'object') continue;
        if (!out.favorites && Array.isArray(h.customizedStickers)) out.favorites = h.customizedStickers;
        if (!out.sets && Array.isArray(h.userStickerSets)) out.sets = h.userStickerSets;
      }
      return Boolean(out.favorites && out.sets);
    };
    var maxUp = (options && options.ancestors) || NATIVE_DATA_ANCESTORS;
    var path = options && Array.isArray(options.path) ? options.path : null;
    if (path) {
      // 已在当前提交树里定位：沿这条路径向上（不用可能指向旧 Fiber 的 return 指针）
      for (var p = path.length - 1, k = 0; p >= 0 && k < maxUp; p--, k++) {
        if (visit(path[p])) return out;
      }
    } else {
      for (var up = fiber, d = 0; up && d < maxUp; up = up.return, d++) {
        if (visit(up)) return out;
      }
    }
    var limit = (options && options.subtree) || NATIVE_DATA_SUBTREE;
    var stack = fiber.child ? [fiber.child] : [];
    for (var n = 0; stack.length && n < limit; n++) {
      var node = stack.pop();
      if (visit(node)) return out;
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
    return out;
  }

  /*
   * 从当前提交的 Fiber 树（FiberRoot.current）读取原生面板数据：先在树里找到 stateNode 正好是面板根节点的
   * 宿主 Fiber，再沿这条路径向上、在它的子树里找。DOM 节点上的 Fiber 指针可能还指向上一次渲染的旧 Fiber
   * （React 双缓冲），直接从它读会拿到删除 / 添加收藏之前的数据。定位不到时返回 { favorites: null, sets: null }。
   */
  function nativeDataFromTree(treeRoot, el, options) {
    var path = treeRoot && el ? hostPathOf(treeRoot, el, options && options.limit) : null;
    if (!path || !path.length) return { favorites: null, sets: null };
    return findNativeStickerData(path[path.length - 1], {
      path: path, ancestors: options && options.ancestors, subtree: options && options.subtree,
    });
  }

  /*
   * 在原生面板宿主 Fiber（当前提交树）的子树里找出已渲染的原生贴纸格（.sticker-img-wrapper）及其图片 key：
   * 与 nativeStickerLookup 同样的归属规则——从格子的宿主 Fiber 沿路径向上，遇到外层宿主节点即停止，
   * 最多 NATIVE_FIBER_DEPTH 层，同一层出现多个不同 key 时不认。返回 [{ node: 格子 DOM, key }]。
   * 飞书原生格子经自己的图片加载链路（imageSource）显示原图，统一面板从这些格子收集原图缓存到本机。
   */
  var NATIVE_CELL_CLASS_RE = /(^|\s)sticker-img-wrapper(\s|$)/;
  var NATIVE_CELLS_SCAN = 6000;

  function nativeCellKeys(hostFiber, options) {
    var out = [];
    if (!hostFiber) return out;
    var limit = (options && options.limit) || NATIVE_CELLS_SCAN;
    var max = (options && options.max) || 200;
    var path = [hostFiber];
    var node = hostFiber.child;
    if (!node) return out;
    path.push(node);
    var visited = 0;
    while (node && visited < limit && out.length < max) {
      visited++;
      var mp = node.memoizedProps;
      if (node.tag === 5 && mp && typeof mp.className === 'string' && NATIVE_CELL_CLASS_RE.test(mp.className)) {
        for (var i = path.length - 1, d = 0; i >= 0 && d < NATIVE_FIBER_DEPTH; i--, d++) {
          var f = path[i];
          if (f.tag === 5 && f !== node) break;
          var found = stickerInProps(f.memoizedProps, plainProp);
          if (found === 'ambiguous') break;
          if (found) { out.push({ node: node.stateNode, key: found.key }); break; }
        }
      }
      if (node.child) {
        node = node.child;
        path.push(node);
        continue;
      }
      node = null;
      while (path.length > 1) {
        var cur = path.pop();
        if (cur.sibling) {
          node = cur.sibling;
          path.push(node);
          break;
        }
      }
    }
    return out;
  }

  /*
   * 聊天消息里已渲染的原生贴纸格（.sticker-img-wrapper）的图片 key：从格子自己的宿主 Fiber 往上找到最近的
   * 贴纸数据（不越过外层宿主节点，只读自身数据属性）。DOM 上挂的 Fiber 可能是上一轮提交的副本，
   * 所以它和 alternate 两侧都要能找到且一致才采用，否则返回空串（宁可不借用，不能借错图）。
   */
  function chatCellKey(cell) {
    var host = fiberOf(cell);
    if (!host || host.tag !== 5 || host.stateNode !== cell) return '';
    var keyFrom = function (f) {
      for (var node = f, d = 0; node && d < NATIVE_FIBER_DEPTH; node = node.return, d++) {
        if (node.tag === 3 || (node.tag === 5 && node !== f)) return '';
        var found = stickerInProps(node.memoizedProps, dataProp);
        if (found === 'ambiguous') return '';
        if (found) return found.key;
      }
      return '';
    };
    var key = keyFrom(host);
    var alt = host.alternate;
    if (!key || (alt && keyFrom(alt) !== key)) return '';
    return key;
  }

  // 形如原生贴纸包的对象上的包标识（stickerSetId）；props 里直接带，或某个 props 值上带
  function setIdInProps(mp) {
    if (!mp || typeof mp !== 'object') return '';
    var direct = mp.stickerSetId;
    if ((typeof direct === 'string' || typeof direct === 'number') && NATIVE_SET_ID_RE.test(String(direct))) {
      // 贴纸本身也带 stickerSetId：有图片 key 的是贴纸，不是包
      return stickerImageOf(mp) ? '' : String(direct);
    }
    var keys;
    try { keys = Object.keys(mp); } catch (e) { return ''; }
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] === 'children') continue;
      var v = mp[keys[i]];
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      var id = v.stickerSetId;
      if ((typeof id === 'string' || typeof id === 'number') && NATIVE_SET_ID_RE.test(String(id)) && !stickerImageOf(v)) {
        return String(id);
      }
    }
    return '';
  }

  /*
   * 原生底栏页签（nativeToolbarItems 的 DOM 节点）对应的包标识：在当前提交树里找到每个页签的宿主 Fiber，
   * 看它上方直到外层宿主节点的组件 props 与它的子树 props。找不到的为空串。返回与 items 等长的数组。
   */
  function toolbarItemSetIds(hostFiber, items, options) {
    var ids = (items || []).map(function () { return ''; });
    if (!hostFiber || !items || !items.length) return ids;
    var limit = (options && options.limit) || NATIVE_CELLS_SCAN;
    var path = [hostFiber];
    var node = hostFiber.child;
    if (!node) return ids;
    path.push(node);
    var visited = 0;
    var subtreeId = function (f) {
      var stack = f.child ? [f.child] : [];
      for (var n = 0; stack.length && n < 200; n++) {
        var x = stack.pop();
        var id = setIdInProps(x.memoizedProps);
        if (id) return id;
        if (x.sibling) stack.push(x.sibling);
        if (x.child) stack.push(x.child);
      }
      return '';
    };
    while (node && visited < limit) {
      visited++;
      var idx = node.tag === 5 ? items.indexOf(node.stateNode) : -1;
      if (idx !== -1 && !ids[idx]) {
        var id = '';
        for (var i = path.length - 2, d = 0; i >= 0 && d < NATIVE_FIBER_DEPTH && !id; i--, d++) {
          if (path[i].tag === 5) break;
          id = setIdInProps(path[i].memoizedProps);
        }
        ids[idx] = id || subtreeId(node);
      }
      if (node.child) {
        node = node.child;
        path.push(node);
        continue;
      }
      node = null;
      while (path.length > 1) {
        var cur = path.pop();
        if (cur.sibling) {
          node = cur.sibling;
          path.push(node);
          break;
        }
      }
    }
    return ids;
  }

  // 原生数据的内容指纹（条目标识与显示图、包名与封面），用于判断是否需要重画
  function nativeDataSignature(nat) {
    if (!nat) return '';
    var ids = function (list) { return (list || []).map(function (e) { return e.id + '=' + e.item.thumbUrl; }).join(','); };
    var fav = Array.isArray(nat.favorites) ? ids(nat.favorites) : '-';
    var sets = (nat.sets || []).map(function (s) { return s.id + '|' + s.name + '|' + s.coverUrl + '|' + ids(s.entries); });
    return fav + '#' + sets.join(';');
  }

  // 按最近发送排序：发送过的按时间倒序排在前面，没发送过的保持原有顺序
  function orderByUse(list, usage, idOf) {
    var use = usage || {};
    return (list || []).map(function (x, i) { return { x: x, i: i, at: Number(use[idOf(x)]) || 0 }; })
      .sort(function (a, b) { return b.at - a.at || a.i - b.i; })
      .map(function (o) { return o.x; });
  }

  function hubPackUseId(pack) { return 'pack:' + String(pack && pack.id); }

  /*
   * 发送后要移到组内最前的包：只有在该包自己的分区里点击发送才重排（对齐 Telegram），
   * 从「最近使用」、❤️ 收藏或搜索结果发送都不重排。返回包排序标识或空串。
   */
  function packTouchOf(section) {
    if (!section) return '';
    var id = section.kind === 'pack' ? hubPackUseId(section.pack) : section.kind === 'lark' ? section.key : '';
    return validPackUseId(id) ? id : '';
  }

  /*
   * 构建滚动流分区。input：{ recent: resolveRecent 的结果, favorites: favoriteEntries 的结果（null 为没读到）,
   * packs: 同步包, nativeSets: nativeStickerSets 的结果, usage: packUseView 的结果, query: 搜索词 }。
   * 有搜索词时只返回一个搜索结果分区（只搜 StickerHub 贴纸，飞书收藏不参与）。没有原生包时不出现原生包分区。
   */
  function buildSections(input) {
    var inp = input || {};
    var packs = inp.packs || [];
    if (String(inp.query || '').trim()) {
      return [{ key: 'search', kind: 'search', title: '搜索结果', entries: searchItems(packs, inp.query) }];
    }
    var sections = [
      { key: 'recent', kind: 'recent', title: '最近使用', icon: '🕘', entries: (inp.recent || []).slice(0, RECENT_SHOW) },
      {
        key: 'favorites', kind: 'favorites', title: '飞书收藏', icon: '❤️', entries: inp.favorites || [],
        addCell: true, unavailable: !Array.isArray(inp.favorites),
      },
    ];
    orderByUse(packs, inp.usage, hubPackUseId).forEach(function (pack) {
      sections.push({
        key: 'pack:' + pack.id, kind: 'pack', title: pack.name, count: pack.items.length, cover: pack.coverUrl,
        pack: pack,
        entries: pack.items.map(function (it) { return { id: recentId(pack.id, it.id), pack: pack, item: it, native: false }; }),
      });
    });
    orderByUse(inp.nativeSets || [], inp.usage, function (s) { return s.id; }).forEach(function (set) {
      sections.push({
        key: set.id, kind: 'lark', title: set.name, count: set.entries.length, cover: set.coverUrl, setId: set.setId,
        entries: set.entries,
      });
    });
    return sections;
  }

  // 最近使用里的飞书原生贴纸：仍在 ❤️ 收藏或原生包里时带上当前的原生贴纸对象（原图地址可能比记录时更新），
  // 渲染时与 ❤️ 区域走同一个来源函数，记录里的兜底缩略图保留
  function withLiveNativeImages(recent, liveLists) {
    var live = {};
    (liveLists || []).forEach(function (list) {
      (list || []).forEach(function (e) { if (e && e.native && e.item.raw && !live[e.id]) live[e.id] = e.item; });
    });
    return (recent || []).map(function (e) {
      var hit = e.native ? live[e.id] : null;
      if (!hit) return e;
      var item = {};
      Object.keys(e.item).forEach(function (k) { item[k] = e.item[k]; });
      item.raw = hit.raw;
      if (hit.url) { item.thumbUrl = hit.url; item.url = hit.url; }
      return { id: e.id, pack: e.pack, item: item, native: true };
    });
  }

  // 交给 nativeStickerImg 的原生贴纸：有原生贴纸对象时用它（带上记录的兜底缩略图），否则用最近使用记录
  // 兜底顺序：记录里的持久缩略图，其次原生数据里的 smallUrl（低清静态图，但总比「预览失效」好）。
  // 原图地址与本机原图缓存（含从已渲染的原生格子收集的原图）始终优先，见 nativeStickerImg
  function nativeImageInput(item) {
    if (!item) return null;
    if (!item.raw || typeof item.raw !== 'object') return item.native || null;
    var out = {};
    Object.keys(item.raw).forEach(function (k) { out[k] = item.raw[k]; });
    var thumb = item.native && item.native.preview && safeThumb(item.native.preview) ? item.native.preview : '';
    out.preview = thumb || (isHttpUrl(item.raw.smallUrl) ? String(item.raw.smallUrl) : '');
    return out;
  }

  /*
   * 一张原生贴纸当前显示的来源类别（诊断用，不含地址）：cache 本机原图缓存、original 原生数据里的原图地址、
   * thumb 持久缩略图、small smallUrl 等其他兜底地址、none 没有任何来源（显示占位）。
   */
  function nativeSourceKind(src, cur) {
    if (!cur || cur.kind === 'none') return 'none';
    if (cur.kind === 'cache') return 'cache';
    if (src && src.urls.indexOf(cur.url) !== -1) return 'original';
    return safeThumb(cur.url) ? 'thumb' : 'small';
  }

  /*
   * 按需渲染的行布局：每个分区一行标题，之后每 columns 格一行（❤️ 分区第一格是 ＋）；空分区一行提示。
   * 返回 { rows: [{ type: 'header'|'cells'|'empty', section, cells, top, height }], height, offsets: { 分区 key: top } }。
   */
  function layoutRows(sections, opts) {
    var o = opts || {};
    var columns = o.columns || GRID_COLUMNS;
    var cell = o.cellSize || 80;
    var header = o.headerHeight || 28;
    var empty = o.emptyHeight || 44;
    var rows = [];
    var offsets = {};
    var top = 0;
    (sections || []).forEach(function (s) {
      offsets[s.key] = top;
      rows.push({ type: 'header', section: s, top: top, height: header });
      top += header;
      var cells = s.addCell ? [{ add: true }].concat(s.entries) : s.entries.slice();
      for (var i = 0; i < cells.length; i += columns) {
        rows.push({ type: 'cells', section: s, cells: cells.slice(i, i + columns), top: top, height: cell });
        top += cell;
      }
      if (!s.entries.length) {
        rows.push({ type: 'empty', section: s, top: top, height: empty });
        top += empty;
      }
    });
    return { rows: rows, height: top, offsets: offsets };
  }

  /*
   * 滚动流的总高度：在行布局高度之外补足底部空白，保证最后一个分区（以及其他尾部短分区）也能滚到视口顶部，
   * 点底栏跳转后滚动位置不会被滚动上限截住、高亮回退到前一个分区；手动滚到底时高亮最后一个分区。
   */
  function flowHeight(layout, viewHeight) {
    var offsets = (layout && layout.offsets) || {};
    var last = 0;
    Object.keys(offsets).forEach(function (k) { if (offsets[k] > last) last = offsets[k]; });
    var h = (layout && layout.height) || 0;
    return Math.max(h, last + Math.max(0, Number(viewHeight) || 0));
  }

  // 可见区域（上下各多渲染 overscan 像素）内的行下标范围 [start, end)
  function visibleRows(layout, scrollTop, viewHeight, overscan) {
    var rows = (layout && layout.rows) || [];
    var pad = overscan == null ? 240 : overscan;
    var top = Number(scrollTop) || 0;
    var lo = Math.max(0, top - pad);
    var hi = top + (Number(viewHeight) || 0) + pad;
    var start = rows.length;
    var end = rows.length;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].top + rows[i].height > lo) { start = i; break; }
    }
    for (var j = start; j < rows.length; j++) {
      if (rows[j].top >= hi) { end = j; break; }
    }
    return { start: start, end: end };
  }

  // 当前滚动位置所在的分区 key（底栏高亮）：最后一个起点不晚于滚动位置的分区
  function sectionAt(layout, scrollTop) {
    var offsets = (layout && layout.offsets) || {};
    var key = '';
    var best = -1;
    var top = (Number(scrollTop) || 0) + 1;
    Object.keys(offsets).forEach(function (k) {
      if (offsets[k] <= top && offsets[k] > best) { best = offsets[k]; key = k; }
    });
    return key;
  }

  /*
   * 右键菜单项（整个面板的删除操作统一走右键）：所有贴纸都有「发送」与「复制为图片」
   * （飞书原生贴纸没有可读取的图片地址时不可复制）；最近使用外加「从最近使用移除」；
   * 飞书收藏外加「从飞书收藏删除」（点了直接调用飞书的删除，与原生右键菜单一致，见 SHL.deleteNativeFavorite）。
   */
  function contextMenuItems(kind, entry) {
    var canCopy = Boolean(entry && (!entry.native || (entry.item && isHttpUrl(entry.item.url))));
    var items = [{ id: 'send', label: '发送' }, { id: 'copy', label: '复制为图片', disabled: !canCopy }];
    if (kind === 'recent') items.push({ id: 'remove-recent', label: '从最近使用移除' });
    if (kind === 'favorites') items.push({ id: 'delete-favorite', label: '从飞书收藏删除', danger: true });
    return items;
  }

  /*
   * 诊断：统一面板读到的原生数据概况（数量与图片来源分布），用于确认 ❤️ 收藏 / 原生包是否读到、
   * 显示图来自原图还是退回了缩略图或 smallUrl。extra.gif 一节原样带图片地址与 key（见 gifDataProbe）。
   */
  function summarizePanelData(favRaw, setsRaw, nativeTabs, panelTab, extra) {
    // original：有原图地址；small：只有低清 smallUrl（不使用，显示兜底或占位）；none：都没有
    var sources = { original: 0, small: 0, none: 0 };
    var count = function (list) {
      (Array.isArray(list) ? list : []).slice(0, 500).forEach(function (s) {
        var src = nativeImageSources(s);
        var kind = src && src.urls.length ? 'original' : s && isHttpUrl(s.smallUrl) ? 'small' : 'none';
        sources[kind]++;
      });
    };
    count(favRaw);
    var setStickers = 0;
    (Array.isArray(setsRaw) ? setsRaw : []).slice(0, 50).forEach(function (set) {
      var list = set && Array.isArray(set.stickers) ? set.stickers : [];
      setStickers += list.length;
      count(list);
    });
    var x = extra || {};
    var out = {
      panelTab: panelTabOf(panelTab),
      favorites: Array.isArray(favRaw) ? favRaw.length : null,
      sets: Array.isArray(setsRaw) ? setsRaw.length : null,
      setStickers: setStickers,
      imageSources: sources,
      nativeTabs: toInt(nativeTabs, 0),
      // 原生数据里图片字段的形态（只有计数）：有没有 urls、有没有 smallUrl
      dataShape: dataShapeOf([].concat(Array.isArray(favRaw) ? favRaw.slice(0, 200) : [])),
    };
    if (x.tabs) out.tabs = x.tabs;
    if (x.harvest) out.harvest = x.harvest;
    if (Array.isArray(x.cells)) out.cells = summarizeCellResults(x.cells);
    if (x.gif) out.gif = x.gif;
    return out;
  }

  // 诊断：前几个收藏的原始数据（smallUrl 全文、image / origin / thumbnail 的全部字段值，含 key、crypto、type）
  function gifDataProbe(favRaw) {
    var list = Array.isArray(favRaw) ? favRaw.slice(0, 3) : [];
    return {
      smallUrl: list.map(function (s) { return s && typeof s.smallUrl === 'string' ? s.smallUrl : ''; }),
      image: list.map(function (s) { return s && typeof s === 'object' ? plainCopy(dataProp(s, 'image')) : null; }),
    };
  }

  function dataShapeOf(list) {
    var shape = { total: 0, originUrls: 0, thumbnailUrls: 0, smallUrl: 0, keyOnly: 0 };
    list.forEach(function (s) {
      var found = stickerImageOf(s);
      if (!found) return;
      shape.total++;
      if (found.originalUrls.length) shape.originUrls++;
      if (found.urls.length > found.originalUrls.length) shape.thumbnailUrls++;
      if (isHttpUrl(s.smallUrl)) shape.smallUrl++;
      if (!found.urls.length && !isHttpUrl(s.smallUrl)) shape.keyOnly++;
    });
    return shape;
  }

  /*
   * 每个原生贴纸格的显示结果：[{ section, index, source, result }]（section 为 favorites / lark / recent，
   * source 见 nativeSourceKind，result 为 ok / error / pending / no_source），只保留前 60 条并附汇总，不含 key 与地址。
   */
  var CELL_RESULTS_MAX = 60;
  var CELL_SECTIONS = ['favorites', 'lark', 'recent', 'nav'];
  var CELL_SOURCES = ['cache', 'cache_anim', 'live', 'live_anim', 'original', 'thumb', 'small', 'none'];
  var CELL_RESULTS = ['ok', 'error', 'pending', 'no_source'];

  function summarizeCellResults(cells) {
    var totals = {};
    var rows = [];
    cells.forEach(function (c) {
      if (!c || CELL_SECTIONS.indexOf(c.section) === -1) return;
      var source = CELL_SOURCES.indexOf(c.source) === -1 ? 'none' : c.source;
      var result = CELL_RESULTS.indexOf(c.result) === -1 ? 'pending' : c.result;
      var k = c.section + '.' + source + '.' + result;
      totals[k] = (totals[k] || 0) + 1;
      if (rows.length >= CELL_RESULTS_MAX) return;
      var row = { section: c.section, index: toInt(c.index, 0), source: source, result: result };
      if (typeof c.set === 'number' && c.set >= 0) row.set = Math.floor(c.set);
      rows.push(row);
    });
    return { totals: totals, rows: rows };
  }

  // 记住上次使用的顶栏页签：'stickers'（表情，默认）或 'emoji'（飞书原生小黄脸）
  function panelTabOf(value) {
    return value === 'emoji' ? 'emoji' : 'stickers';
  }

  /*
   * 从飞书原生贴纸格（.sticker-img-wrapper）读取再次发送所需的信息（只读 React Fiber 的 props）。
   * 归属必须可确认，否则返回 null（不记录，不影响原生发送）：
   * - 只在 FiberRoot.current 已提交的树里（child/sibling 遍历，不用 DOM 上可能过期的 Fiber 指针和 return 指针）
   *   找 stateNode 正好是该格子的宿主 Fiber，避免 DOM 已显示 B、旧 Fiber 仍是 A 时把 A 记成 B；
   * - 只看该宿主 Fiber 自身及其正上方直接包裹它的组件 Fiber，遇到第一个外层宿主 DOM 节点
   *   （无论其中有 1 格还是多格）立即停止，至多 NATIVE_FIBER_DEPTH 层，绝不读到列表 / 面板组件的数据；
   * - 取最近一层形如贴纸的 props 值（结构见 stickerImageOf：image.origin.key / image.key / image.source.key、
   *   imageSource.source.key、自身即图片对象 origin.key、resourceKey），同一层出现多个不同 key 时视为无法确认。
   * 小黄脸 Emoji 没有图片 key，不会被识别。
   */
  var NATIVE_FIBER_DEPTH = 15;
  var NATIVE_STICKER_SEL = '.sticker-img-wrapper';

  // 在已提交树中找 stateNode === el 的宿主 Fiber，返回根到它的路径；找不到、不唯一或遍历不完整时返回 null
  function hostPathOf(root, el, limit) {
    if (!root || !el) return null;
    var max = limit || FIBER_SCAN_LIMIT;
    var path = [root];
    var hit = null;
    var node = root;
    var visited = 0;
    while (node && visited < max) {
      visited++;
      if (node.tag === 5 && node.stateNode === el) {
        if (hit) return null;
        hit = path.slice();
      }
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
    if (node) return null;
    return hit;
  }

  function plainProp(obj, key) { return obj[key]; }

  // 只读自身数据属性：访问器（getter）与原型链上的属性都不读取，避免诊断时执行页面代码
  function dataProp(obj, key) {
    var d;
    try { d = Object.getOwnPropertyDescriptor(obj, key); } catch (e) { return undefined; }
    return d && 'value' in d ? d.value : undefined;
  }

  function objProp(obj, key, read) {
    var v = read(obj, key);
    return v && typeof v === 'object' ? v : null;
  }

  // 依次读取 objs 中第一个有效（正整数）的尺寸字段，读不到时返回 0
  function sizeOf(objs, field, read) {
    for (var i = 0; i < objs.length; i++) {
      if (!objs[i]) continue;
      var v = read(objs[i], field);
      // 只接受数字 / 字符串，避免对对象做隐式转换（触发 toString / valueOf）
      var n = typeof v === 'number' || typeof v === 'string' ? toInt(v, 0) : 0;
      if (n) return n;
    }
    return 0;
  }

  /*
   * 识别一个 props 值是否形如原生贴纸，返回 { key, width, height, urls }（urls 为候选预览地址数组，按优先级排列）。
   * 支持的结构（同一对象内按此优先级取 key，不会因为多种字段并存而判为歧义）：
   * - image.origin.key / image.key / image.source.key，或 sticker.image.*（旧结构与 P0 实测结构）；
   * - imageSource.source.key（v1.4.2 实机诊断：飞书原生 ❤️ 收藏 / 贴纸包的格子组件）；
   * - 自身即图片对象：origin.key；
   * - resourceKey（仅限 img_v<n>_ 前缀的字符串）。
   * 尺寸依次尝试 origin / source / image / imageSource / 自身 / sizeOptions / imageParams 上的 width、height。
   */
  function stickerImageOf(value, readProp) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    var read = readProp || plainProp;
    var image = objProp(value, 'image', read);
    var sticker = image ? null : objProp(value, 'sticker', read);
    if (sticker) image = objProp(sticker, 'image', read);
    if (!image && objProp(value, 'origin', read)) image = value;
    var imageSource = objProp(value, 'imageSource', read);
    var origin = image ? objProp(image, 'origin', read) : null;
    var source = image ? objProp(image, 'source', read) : null;
    var srcOfSource = imageSource ? objProp(imageSource, 'source', read) : null;
    var rawKey;
    if (image) rawKey = (origin && read(origin, 'key')) || read(image, 'key') || (source && read(source, 'key'));
    if (!rawKey && srcOfSource) rawKey = read(srcOfSource, 'key');
    // resourceKey 名字较泛（表情等资源也可能使用），只接受飞书图片 key 形态（img_v<n>_ 前缀）
    if (!rawKey) {
      var rk = read(value, 'resourceKey');
      if (typeof rk === 'string' && DIAG_KEY_VALUE_RE.test(rk.trim())) rawKey = rk;
    }
    if (!rawKey) return null;
    // 只读诊断（dataProp）下只接受字符串 key：对象 / 其他非原始值不做隐式字符串转换，避免触发 toString 等
    if (read === dataProp && typeof rawKey !== 'string') return null;
    if (typeof rawKey !== 'string' && typeof rawKey !== 'number') return null;
    var key = normalizeKey(rawKey);
    if (!isValidKey(key)) return null;
    var thumb = image ? objProp(image, 'thumbnail', read) : null;
    var sizeHolders = [origin, source, srcOfSource, image, imageSource, value,
      objProp(value, 'sizeOptions', read), objProp(value, 'imageParams', read)];
    var urlHolders = [thumb, origin, source, srcOfSource, image, imageSource, value];
    var urls = [];
    var originalUrls = [];
    // 只读诊断（dataProp）只需判断是否找到 key，不遍历 urls 数组元素（避免触发下标 getter）
    if (read !== dataProp) urlHolders.forEach(function (h) {
      if (!h) return;
      var u = read(h, 'urls');
      var first = Array.isArray(u) ? firstHttpUrl(u) : '';
      if (!first) return;
      urls.push(first);
      // 原图候选：不含 thumbnail（以及不在 urls 字段里的 smallUrl 等小图）
      if (h !== thumb && originalUrls.indexOf(first) === -1) originalUrls.push(first);
    });
    return {
      key: key,
      width: sizeOf(sizeHolders, 'width', read),
      height: sizeOf(sizeHolders, 'height', read),
      urls: urls,
      originalUrls: originalUrls,
    };
  }

  function firstHttpUrl(urls) {
    if (!Array.isArray(urls)) return '';
    for (var i = 0; i < urls.length; i++) if (isHttpUrl(urls[i])) return urls[i];
    return '';
  }

  // 某个 Fiber 的 props 里形如贴纸的值：唯一 key 时返回它，多个不同 key 时返回 'ambiguous'，没有时返回 null
  function stickerInProps(mp, readProp) {
    if (!mp || typeof mp !== 'object') return null;
    var read = readProp || plainProp;
    var candidates = [mp];
    var keys;
    try { keys = Object.keys(mp); } catch (e) { keys = []; }
    keys.forEach(function (k) { if (k !== 'children') candidates.push(read(mp, k)); });
    var picked = null;
    for (var i = 0; i < candidates.length; i++) {
      var found = stickerImageOf(candidates[i], read);
      if (!found) continue;
      if (picked && picked.key !== found.key) return 'ambiguous';
      if (!picked) picked = found;
    }
    return picked;
  }

  /*
   * 上溯查找并给出停止原因（诊断用的原因码与 nativeStickerFromTree 的判定完全一致）：
   * no_root / no_path / host_root / outer_host / ambiguous / depth_limit / path_end / found
   */
  function nativeStickerLookup(root, cell, options) {
    var out = { reason: 'no_root', hasRoot: Boolean(root), hasPath: false, depth: 0, found: null };
    if (!root) return out;
    var path = hostPathOf(root, cell, options && options.limit);
    if (!path) { out.reason = 'no_path'; return out; }
    out.hasPath = true;
    out.reason = 'path_end';
    for (var i = path.length - 1, d = 0; i >= 0; i--, d++) {
      out.depth = d;
      if (d >= NATIVE_FIBER_DEPTH) { out.reason = 'depth_limit'; return out; }
      var node = path[i];
      if (node.tag === 3) { out.reason = 'host_root'; return out; }
      // 遇到外层宿主 DOM 节点就停止：再往上的组件（列表、面板）不能确认只属于这个格子，宁可不记录
      if (node.tag === 5 && node.stateNode !== cell) { out.reason = 'outer_host'; return out; }
      var found = stickerInProps(node.memoizedProps, options && options.dataOnly ? dataProp : plainProp);
      if (found === 'ambiguous') { out.reason = 'ambiguous'; return out; }
      if (found) { out.reason = 'found'; out.found = found; return out; }
    }
    return out;
  }

  // options.trace（可选对象）：写入不含 key / URL 的查找结果 { reason, hasRoot, hasPath }，供诊断使用
  function nativeStickerFromTree(root, cell, domPreview, options) {
    var r = nativeStickerLookup(root, cell, options);
    var trace = options && options.trace;
    if (trace && typeof trace === 'object') {
      trace.reason = r.reason;
      trace.hasRoot = r.hasRoot;
      trace.hasPath = r.hasPath;
    }
    var found = r.found;
    if (!found) return null;
    // 尺寸读不到时用格子内 <img> 的 naturalWidth / naturalHeight 兜底（发送时仍缺失则按 240 处理）
    var dom = options && options.domSize && typeof options.domSize === 'object' ? options.domSize : {};
    return nativeRecent({
      key: found.key,
      width: found.width || toInt(dom.width, 0),
      height: found.height || toInt(dom.height, 0),
      // 持久缩略图优先；没有时退回 props 中的 http(s) 地址或格子 DOM 上的地址（可能随会话失效）
      preview: safeThumb(options && options.thumbnail) || found.urls[0] || safePreview(domPreview),
    });
  }

  // 原生贴纸再次发送的载荷：沿用已实测的 P0 结构（只用 image.origin.{key,width,height}）
  function buildNativeStickerPayload(entry) {
    var n = nativeRecent(entry);
    if (!n) throw new Error('这条飞书原生贴纸记录缺少发送所需的图片 key，请在原生面板重新发送一次');
    return buildStickerPayload(n);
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
        return dataProp(el, keys[i]) || null;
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

  // dataOnly：只读诊断用，只看自身数据属性，不触发 getter
  function sendFnOf(fiber, dataOnly) {
    var mp = fiber && fiber.memoizedProps;
    if (!mp || typeof mp !== 'object') return null;
    var fn = dataOnly ? dataProp(mp, 'sendStickerMessage') : mp.sendStickerMessage;
    return typeof fn === 'function' ? fn : null;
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
      var fn = sendFnOf(node, opts.dataOnly);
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

  function recentSyncUrl(server) {
    var base = normalizeServer(server);
    return base ? base + '/api/sync/recent' : '';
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
   *       afterSend(ctx, pack, item)（每次点击至多一次，且仅在发送成功后）/ report(ctx, item, key) /
   *       toast(text, ms) / copyAsImage(item, prefix)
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

    // native：飞书原生贴纸记录，没有原图可重传，失败时只提示，不重传、不复制
    function sendWithKey(ctx, fn, pack, item, allowRetry, native) {
      if (!live(ctx)) return Promise.resolve('stale');
      var payload;
      try { payload = native ? buildNativeStickerPayload(item) : buildStickerPayload(item); } catch (e) {
        deps.toast(String((e && e.message) || e), 4000);
        return Promise.resolve('error');
      }
      var onFail = function (e) {
        if (!live(ctx)) return 'stale';
        if (native) {
          deps.toast('飞书原生贴纸发送失败：' + String((e && e.message) || e) +
            '（记录可能已失效，可在 ❤️ 收藏或飞书贴纸包里重新发送，或右键移除这条记录）', 4500);
          return 'failed';
        }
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
      // afterSend（最近记录、可选关闭面板）只在本次发送确认成功后调用一次：
      // 异步被拒后的重传成功只由重传那一次调用，失败或配置已切换时不调用
      // 异步成功时配置可能已切换：此时丢弃最近记录、持久化与关窗等全部副作用
      var succeed = function () {
        if (!live(ctx)) return 'stale';
        deps.afterSend(ctx, pack, item);
        return 'sent';
      };
      if (ret && typeof ret.then === 'function') {
        return Promise.resolve(ret).then(succeed, onFail);
      }
      return Promise.resolve(succeed());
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
      // 「最近使用」中的飞书原生贴纸：直接用记录的 key 发送；成功后同样经 afterSend 排到最前
      sendNative: function (fn, pack, item) {
        return sendWithKey(deps.snapshot(), fn, pack, item, false, true);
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
  // 类名只保留形如 CSS 标识符的词：含网址、路径、图片 key、长数字串等动态数据的词整体丢弃
  var DIAG_CLS_TOKEN_RE = /^-?[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
  function safeClassToken(t) {
    return DIAG_CLS_TOKEN_RE.test(t) && !/img_v\d|^https?|\d{6,}/i.test(t);
  }

  function classOf(node) {
    var c;
    try { c = node && node.className; } catch (e) { c = ''; }
    if (c && typeof c === 'object' && typeof c.baseVal === 'string') c = c.baseVal;
    if (typeof c !== 'string') c = attrOf(node, 'class');
    return truncate(c.split(/\s+/).filter(safeClassToken).join(' '), DIAG_CLS_MAX);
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
        // 按钮外层与子级的结构特征，用于识别原生表情按钮
        parentCls: n.parentElement ? tagCls(n.parentElement) : '',
        childrenCls: elementChildren(n).slice(0, DIAG_CHILDREN_MAX).map(tagCls),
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

  var DIAG_BUTTON_METHODS = ['semantic', 'signature', 'none'];

  /*
   * 汇总诊断信息。env：{ version, viewport: {width,height,dpr}, doc, getStyle(node),
   *   editors: 可见输入框数组, editor: 当前输入框或 null, senderStatus: 发送入口解析状态字符串,
   *   areaRects: 聊天输入区矩形数组, emojiButton: { method, node, learned } 或 null,
   *   attached: 是否已注入原生表情面板, nativeClick: 最近一次原生贴纸点击的摘要或 null,
   *   runtimeProbe: runRuntimeProbe 的结果或 null }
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
      emojiPanel: diagSection(function () {
        return {
          attached: Boolean(env.attached),
          candidates: summarizeEmojiPanels(doc, getStyle, Array.isArray(env.areaRects) ? env.areaRects : []),
        };
      }),
      emojiButton: diagSection(function () {
        var b = env.emojiButton || {};
        var method = DIAG_BUTTON_METHODS.indexOf(b.method) !== -1 ? b.method : 'none';
        return {
          method: method,
          learned: Boolean(b.learned),
          rect: b.node ? rectOf(b.node) : null,
          parentCls: b.node && b.node.parentElement ? tagCls(b.node.parentElement) : '',
        };
      }),
      nativeStickerProbe: diagSection(function () {
        var probe = probeNativeStickers(doc, getStyle);
        probe.lastClick = summarizeNativeClick(env.nativeClick);
        return probe;
      }),
      runtimeProbe: diagSection(function () { return env.runtimeProbe || null; }),
    };
  }

  function toNumber(v) {
    var n = Number(v);
    return isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }

  // ---------------------------------------------------------------- diagnostics：原生贴纸 Fiber 结构（只读、脱敏）
  /*
   * nativeStickerProbe：定位「原生贴纸点击后没有记入最近使用」。取前 2 个可见的原生贴纸格，
   * 从格子的宿主 Fiber 向上最多 NATIVE_FIBER_DEPTH 层（诊断专用，不在外层宿主 DOM 处截断），
   * 每层只输出结构：tag、组件名（标识符形态）、宿主标签与类名、props 键名，以及「形如图片 key」的
   * 字段所在路径、长度与前缀类别。任何 key 值、URL、文本都不输出；名字不像代码标识符的键一律写成 *。
   */
  var DIAG_NATIVE_CELL_SELECTORS = [
    NATIVE_STICKER_SEL, '[class*="sticker-img"]', '[class*="sticker-item"]', '[class*="stickerItem"]',
    '[class*="sticker-cell"]', '[class*="stickerCell"]',
  ];
  var DIAG_NATIVE_SAMPLES = 2;
  var DIAG_PROP_KEYS_MAX = 40;
  var DIAG_KEY_LOC_MAX = 20;
  var DIAG_KEY_LOC_DEPTH = 5;
  var DIAG_KEY_LOC_NODES = 400;
  var DIAG_SEGMENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,39}$/;
  var DIAG_TYPE_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,59}$/;
  var DIAG_KEY_NAME_RE = /key$|token/i;
  var DIAG_KEY_VALUE_RE = /^img_v\d+_/;
  var DIAG_SKIP_PROPS = ['children', '_owner', '_store', 'return', 'stateNode', 'alternate', 'ref'];
  var NATIVE_STOP_REASONS = [
    'no_config', 'selector_mismatch', 'not_attached', 'outside_popup', 'no_root', 'no_path', 'host_root',
    'outer_host', 'ambiguous', 'depth_limit', 'path_end', 'found', 'pending', 'error',
  ];

  // 键名只保留代码标识符形态；疑似数据（img_ 前缀、长数字串）一律写成 *
  function safeSegment(name) {
    var s = String(name == null ? '' : name);
    return DIAG_SEGMENT_RE.test(s) && !/^img_/i.test(s) && !/\d{5,}/.test(s) ? s : '*';
  }

  function safeKeysOf(value, max) {
    var keys;
    try { keys = Object.keys(value); } catch (e) { return []; }
    var out = [];
    for (var i = 0; i < keys.length && out.length < (max || DIAG_PROP_KEYS_MAX); i++) {
      var seg = safeSegment(keys[i]);
      if (out.indexOf(seg) === -1 || seg !== '*') out.push(seg);
    }
    return out;
  }

  function nameOfType(t) {
    if (!t || (typeof t !== 'function' && typeof t !== 'object')) return '';
    return dataProp(t, 'displayName') || dataProp(t, 'name') || '';
  }

  function fiberTypeName(type) {
    var name = '';
    if (typeof type === 'string') name = type;
    else if (typeof type === 'function') name = nameOfType(type);
    else if (type && typeof type === 'object') {
      name = dataProp(type, 'displayName') || nameOfType(dataProp(type, 'render')) || nameOfType(dataProp(type, 'type'));
    }
    name = typeof name === 'string' ? name : '';
    return DIAG_TYPE_NAME_RE.test(name) ? name : '';
  }

  // 值本身不输出：只给长度、前缀类别（img_vN / other）与是否为可发送的 key
  function keyShape(value) {
    var m = /^(img_v\d{1,2})_/.exec(value);
    var key = normalizeKey(value);
    return { length: value.length, prefix: m ? m[1] : 'other', validKey: isValidKey(key) };
  }

  // DOM 节点、React 元素、Fiber 不展开；判断只看自身数据属性与原型，不触发 getter
  function isOpaqueValue(v) {
    try {
      if (typeof Node === 'function' && v instanceof Node) return true;
      return typeof dataProp(v, 'nodeType') === 'number' || dataProp(v, '$$typeof') !== undefined ||
        (typeof dataProp(v, 'tag') === 'number' && dataProp(v, 'memoizedProps') !== undefined);
    } catch (e) { return true; }
  }

  // 只看自身属性描述符：{ accessor: true } 表示是 getter / setter（不读取），否则给出数据值
  function describeProp(obj, key) {
    var d;
    try { d = Object.getOwnPropertyDescriptor(obj, key); } catch (e) { return { error: true }; }
    if (!d) return { missing: true };
    if (!('value' in d)) return { accessor: true };
    return { value: d.value };
  }

  // props 中形如图片 key 的字符串字段所在路径（例如 prop.sticker.image.origin.key）
  function imageKeyLocations(props) {
    var out = [];
    if (!props || typeof props !== 'object') return out;
    var seen = [];
    var budget = { nodes: 0 };
    (function walk(value, path, depth) {
      if (out.length >= DIAG_KEY_LOC_MAX || budget.nodes >= DIAG_KEY_LOC_NODES) return;
      if (!value || typeof value !== 'object' || depth > DIAG_KEY_LOC_DEPTH) return;
      if (seen.indexOf(value) !== -1 || isOpaqueValue(value)) return;
      seen.push(value);
      budget.nodes++;
      // 数组只按下标 0..2 取属性描述符，不调用 slice / length / 迭代器，也不直接下标取值
      var isArr = Array.isArray(value);
      var keys;
      if (isArr) keys = ['0', '1', '2'];
      else {
        try { keys = Object.keys(value); } catch (e) { return; }
      }
      for (var i = 0; i < keys.length && out.length < DIAG_KEY_LOC_MAX; i++) {
        var k = keys[i];
        if (!isArr && DIAG_SKIP_PROPS.indexOf(k) !== -1) continue;
        var seg = isArr ? '[' + k + ']' : '.' + safeSegment(k);
        var desc = describeProp(value, k);
        if (desc.accessor) {
          // getter 不执行，只标出位置（名字像 key 的才标）
          if (!isArr && DIAG_KEY_NAME_RE.test(k)) out.push({ path: path + seg, accessor: true });
          continue;
        }
        if (!('value' in desc)) continue;
        var v = desc.value;
        if (typeof v === 'string') {
          if ((!isArr && DIAG_KEY_NAME_RE.test(k)) || DIAG_KEY_VALUE_RE.test(v)) {
            var shape = keyShape(v);
            out.push({ path: path + seg, length: shape.length, prefix: shape.prefix, validKey: shape.validKey });
          }
        } else if (v && typeof v === 'object') {
          walk(v, path + seg, depth + 1);
        }
      }
    })(props, 'prop', 1);
    return out;
  }

  function summarizeFiber(node, depth) {
    var isHost = node.tag === 5;
    return {
      depth: depth,
      tag: typeof node.tag === 'number' ? node.tag : -1,
      typeName: fiberTypeName(node.type),
      hostTag: isHost ? tagOf(node.stateNode) : '',
      hostCls: isHost ? classOf(node.stateNode) : '',
      propKeys: node.memoizedProps && typeof node.memoizedProps === 'object' ? safeKeysOf(node.memoizedProps) : [],
      imageKeyLocations: imageKeyLocations(node.memoizedProps),
    };
  }

  // 已提交树里能找到格子时沿根路径上溯；找不到时退回 DOM 上 Fiber 的 return 链（并标明来源）
  function fiberChainOf(cell, root, max) {
    var limit = max || NATIVE_FIBER_DEPTH;
    var chain = [];
    var path = root ? hostPathOf(root, cell) : null;
    if (path) {
      for (var i = path.length - 1; i >= 0 && chain.length < limit; i--) chain.push(path[i]);
      return { source: 'committed', nodes: chain };
    }
    var f = fiberOf(cell);
    for (var n = f, j = 0; n && j < limit; n = n.return, j++) chain.push(n);
    return { source: chain.length ? 'return' : 'none', nodes: chain };
  }

  function visibleNativeCells(doc, getStyle) {
    for (var i = 0; i < DIAG_NATIVE_CELL_SELECTORS.length; i++) {
      var all = [];
      try { all = Array.prototype.slice.call(doc.querySelectorAll(DIAG_NATIVE_CELL_SELECTORS[i])); } catch (e) { all = []; }
      var visible = all.filter(function (n) { return isVisibleNode(n, getStyle); });
      if (visible.length) return { selector: DIAG_NATIVE_CELL_SELECTORS[i], total: visible.length, nodes: visible };
    }
    return null;
  }

  function probeNativeStickers(doc, getStyle) {
    var found = visibleNativeCells(doc, getStyle);
    if (!found) return { selector: '', visibleCount: 0, samples: [] };
    return {
      selector: found.selector,
      visibleCount: found.total,
      samples: found.nodes.slice(0, DIAG_NATIVE_SAMPLES).map(function (cell) {
        var start = nearestFiber(cell);
        var root = currentRootOf(start);
        var lookup = nativeStickerLookup(root, cell, { dataOnly: true });
        var chain = fiberChainOf(cell, root, NATIVE_FIBER_DEPTH);
        return {
          cellCls: classOf(cell),
          hasFiber: Boolean(fiberOf(cell)),
          lookup: { stopReason: lookup.reason, hasRoot: lookup.hasRoot, hasPath: lookup.hasPath,
            foundKey: Boolean(lookup.found) },
          source: chain.source,
          chain: chain.nodes.map(summarizeFiber),
        };
      }),
    };
  }

  // 点击格子时匹配到的原生贴纸选择器（只返回内置常量），没有匹配时返回 null
  function matchNativeCell(target) {
    if (!target || typeof target.closest !== 'function') return null;
    for (var i = 0; i < DIAG_NATIVE_CELL_SELECTORS.length; i++) {
      var cell = null;
      try { cell = target.closest(DIAG_NATIVE_CELL_SELECTORS[i]); } catch (e) { cell = null; }
      if (cell) return { selector: DIAG_NATIVE_CELL_SELECTORS[i], cell: cell };
    }
    return null;
  }

  /*
   * 点击目标所属的原生贴纸格（.sticker-img-wrapper）：点在格子内部时直接取祖先；点在格子外沿
   * （同一单格容器 .customized-sticker-item / .sticker-preview-img 的留白）时，只有容器里恰好一个格子才采用。
   */
  var NATIVE_CELL_HOSTS = ['.customized-sticker-item', '.sticker-preview-img'];

  function nativeCellOf(target) {
    if (!target || typeof target.closest !== 'function') return null;
    var cell = null;
    try { cell = target.closest(NATIVE_STICKER_SEL); } catch (e) { cell = null; }
    if (cell) return cell;
    for (var i = 0; i < NATIVE_CELL_HOSTS.length; i++) {
      var host = null;
      try { host = target.closest(NATIVE_CELL_HOSTS[i]); } catch (e) { host = null; }
      if (!host || typeof host.querySelectorAll !== 'function') continue;
      var inner = [];
      try { inner = host.querySelectorAll(NATIVE_STICKER_SEL); } catch (e) { inner = []; }
      return inner.length === 1 ? inner[0] : null;
    }
    return null;
  }

  /*
   * click 时决定记录哪条原生贴纸（纯函数，便于测试）：
   * - click 自身查找成功：用 click 的结果；
   * - 否则只在「按下时读到的格子已从页面移除」（飞书按下即发送并卸载了面板）且在 NATIVE_PENDING_MS 内时
   *   采用预读结果；click 落在另一个仍在页面上的格子、或同一格子仍在页面上（节点可能已被复用显示别的贴纸）时，
   *   一律保留 click 的拒绝结果（ambiguous 等），不记录。
   * 返回 { entry, fp, source: 'click' | 'pending' | 'none', summary }；summary 为 null 时不更新诊断摘要。
   */
  var NATIVE_PENDING_MS = 1500;

  function resolveNativeRecord(click, pending, now) {
    var clickSummary = click ? {
      matchedSelector: click.match && click.match.selector,
      hasRoot: click.lookup && click.lookup.hasRoot, hasPath: click.lookup && click.lookup.hasPath,
      stopReason: click.lookup && click.lookup.reason, foundKey: Boolean(click.entry),
    } : null;
    if (click && click.entry) return { entry: click.entry, fp: click.fp, source: 'click', summary: clickSummary };
    var usable = Boolean(pending && pending.entry && pending.cell && pending.cell.isConnected === false &&
      typeof now === 'number' && typeof pending.time === 'number' &&
      now >= pending.time && now - pending.time <= NATIVE_PENDING_MS);
    // click 命中了某个格子：只有它就是那个已移除的原格子才采用预读
    if (usable && click && click.cell !== pending.cell) usable = false;
    if (!usable) return { entry: null, fp: '', source: 'none', summary: clickSummary };
    return {
      entry: pending.entry, fp: pending.fp, source: 'pending',
      summary: { matchedSelector: pending.selector, hasRoot: pending.hasRoot, hasPath: pending.hasPath,
        stopReason: 'pending', foundKey: true },
    };
  }

  // 最近一次原生贴纸点击的脱敏摘要：只有选择器常量、两个布尔值、原因码与是否找到 key 这五项
  function summarizeNativeClick(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return {
      matchedSelector: DIAG_NATIVE_CELL_SELECTORS.indexOf(raw.matchedSelector) !== -1 ? raw.matchedSelector : '',
      hasRoot: Boolean(raw.hasRoot),
      hasPath: Boolean(raw.hasPath),
      stopReason: NATIVE_STOP_REASONS.indexOf(raw.stopReason) !== -1 ? raw.stopReason : 'error',
      foundKey: Boolean(raw.foundKey),
    };
  }

  // ---------------------------------------------------------------- diagnostics：渲染层能力探测（只读、即时清理）
  /*
   * runtimeProbe：为浏览器一键登录与渲染层热更新铺路，只测本机渲染层能力，不发任何网络请求。
   * - csp：<meta> CSP 原文（飞书自身策略）与 new Function / 内联 <script> / blob: <script> 是否可执行，
   *   测试脚本只设置一个探测标志，执行后立即移除节点、撤销 blob URL、删除标志；
   * - localStorage200k：写入 200 KB 测试键后立即删除；
   * - externalLinkApis：只读枚举 LarkAPI / ShellAPI 上名字像外链能力的属性路径与类型，不调用、不写入；
   * - 外链测试按钮的结果只记录返回值类型与异常名，不记录地址。
   */
  var PROBE_FLAG = '__stickerhub_lark_probe__';
  var PROBE_LS_KEY = 'stickerhub_lark_probe_200k';
  var PROBE_LS_BYTES = 200 * 1024;
  var PROBE_BLOB_TIMEOUT_MS = 1500;
  var PROBE_CSP_MAX = 2000;
  var PROBE_API_NAMES = ['LarkAPI', 'ShellAPI'];
  var PROBE_API_RE = /open|url|link|browser|external|shell/i;
  var PROBE_API_DEPTH = 3;
  var PROBE_API_SCAN_MAX = 600;
  var PROBE_API_HITS_MAX = 80;
  var PROBE_DIRECTIVE_RE = /^[a-z-]{1,40}$/;
  var EXTERNAL_TEST_FALLBACK = 'https://example.com';

  function errorName(e) {
    var n = e && typeof e === 'object' ? e.name : '';
    return typeof n === 'string' && /^[A-Za-z]{1,40}$/.test(n) ? n : 'Error';
  }

  // 外链测试的目标：已配置的后端根地址（只有 scheme + host，不带路径、参数与 Token），未配置时用 example.com
  function externalTestUrl(server) {
    var s = normalizeServer(server);
    return s ? s + '/' : EXTERNAL_TEST_FALLBACK;
  }

  function windowOpenOutcome(ret, err) {
    if (err) return { called: true, returnType: 'throws', errorName: errorName(err) };
    return { called: true, returnType: ret === null ? 'null' : typeof ret, errorName: '' };
  }

  function probeLocalStorage(storage) {
    if (!storage) return { ok: false, errorName: 'unavailable' };
    var res = { ok: false, errorName: '' };
    try {
      storage.setItem(PROBE_LS_KEY, new Array(PROBE_LS_BYTES + 1).join('x'));
      res.ok = true;
    } catch (e) {
      res.errorName = errorName(e);
    } finally {
      try { storage.removeItem(PROBE_LS_KEY); } catch (e) { /* ignore */ }
    }
    return res;
  }

  function cspMetas(doc) {
    var nodes = [];
    try { nodes = Array.prototype.slice.call(doc.querySelectorAll('meta[http-equiv]')); } catch (e) { nodes = []; }
    return nodes.filter(function (n) {
      return attrOf(n, 'http-equiv').toLowerCase() === 'content-security-policy';
    }).slice(0, 3).map(function (n) { return truncate(attrOf(n, 'content'), PROBE_CSP_MAX); });
  }

  function probeNewFunction(win) {
    try {
      var F = win.Function || Function;
      return new F('return 1')() === 1 ? { allowed: true, errorName: '' } : { allowed: false, errorName: 'unexpected' };
    } catch (e) { return { allowed: false, errorName: errorName(e) }; }
  }

  function scriptParent(doc) { return doc.head || doc.documentElement || doc.body; }

  function probeInlineScript(win, doc) {
    var script = null;
    try {
      delete win[PROBE_FLAG];
      script = doc.createElement('script');
      script.textContent = 'window["' + PROBE_FLAG + '"]="inline";';
      scriptParent(doc).appendChild(script); // fx-allow: 诊断探测的临时脚本，finally 中立即移除
      var ok = win[PROBE_FLAG] === 'inline';
      return { allowed: ok, errorName: ok ? '' : 'blocked' };
    } catch (e) {
      return { allowed: false, errorName: errorName(e) };
    } finally {
      if (script && script.parentNode) script.parentNode.removeChild(script);
      try { delete win[PROBE_FLAG]; } catch (e) { /* ignore */ }
    }
  }

  function probeBlobScript(win, doc, timeoutMs) {
    return new Promise(function (resolve) {
      var URLs = win.URL;
      if (typeof win.Blob !== 'function' || !URLs || typeof URLs.createObjectURL !== 'function') {
        resolve({ allowed: false, errorName: 'unsupported' });
        return;
      }
      var script = null;
      var url = '';
      var timer = null;
      var settled = false;
      function finish(res) {
        if (settled) return;
        settled = true;
        if (timer) win.clearTimeout(timer);
        if (script && script.parentNode) script.parentNode.removeChild(script);
        try { if (url) URLs.revokeObjectURL(url); } catch (e) { /* ignore */ }
        try { delete win[PROBE_FLAG]; } catch (e) { /* ignore */ }
        resolve(res);
      }
      try {
        delete win[PROBE_FLAG];
        url = URLs.createObjectURL(new win.Blob(['window["' + PROBE_FLAG + '"]="blob";'], { type: 'text/javascript' }));
        script = doc.createElement('script');
        script.onload = function () {
          var ok = win[PROBE_FLAG] === 'blob';
          finish({ allowed: ok, errorName: ok ? '' : 'blocked' });
        };
        script.onerror = function () { finish({ allowed: false, errorName: 'load_error' }); };
        timer = win.setTimeout(function () { finish({ allowed: false, errorName: 'timeout' }); }, timeoutMs || PROBE_BLOB_TIMEOUT_MS); // fx-allow: 诊断探测超时，finish 中清除
        script.src = url;
        scriptParent(doc).appendChild(script); // fx-allow: 诊断探测的临时脚本，finish 中移除
      } catch (e) {
        finish({ allowed: false, errorName: errorName(e) });
      }
    });
  }

  // CSP 拦截事件只记录指令名（如 script-src），不记录被拦截的地址
  function watchCspViolations(doc) {
    var directives = [];
    var handler = function (e) {
      var d = String((e && (e.effectiveDirective || e.violatedDirective)) || '').split(' ')[0];
      if (PROBE_DIRECTIVE_RE.test(d) && directives.indexOf(d) === -1) directives.push(d);
    };
    try { doc.addEventListener('securitypolicyviolation', handler); } catch (e) { /* ignore */ } // fx-allow: 诊断探测期间临时监听，stop() 中移除
    return function stop() {
      try { doc.removeEventListener('securitypolicyviolation', handler); } catch (e) { /* ignore */ }
      return directives;
    };
  }

  function probeCsp(win, doc, timeoutMs) {
    var stop = watchCspViolations(doc);
    var result = { meta: cspMetas(doc), newFunction: probeNewFunction(win), inlineScript: probeInlineScript(win, doc) };
    return probeBlobScript(win, doc, timeoutMs).then(function (blob) {
      result.blobScript = blob;
      result.violatedDirectives = stop();
      return result;
    });
  }

  function valueType(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v;
  }

  function ownNames(obj) {
    var names = [];
    try { names = Object.getOwnPropertyNames(obj); } catch (e) { names = []; }
    try {
      for (var k in obj) if (names.indexOf(k) === -1) names.push(k);
    } catch (e) { /* Proxy 可能拒绝枚举 */ }
    return names;
  }

  // 只读枚举：只通过属性描述符判断类型，不执行 getter、不调用函数、不写入；路径段一律按标识符过滤
  function probeExternalApi(win, name, nameRe) {
    var re = nameRe || PROBE_API_RE;
    var top = describeProp(win, name);
    if (top.accessor) return { type: 'accessor', candidates: [], scanned: 0, truncated: false };
    if (top.error) return { type: 'throws', candidates: [], scanned: 0, truncated: false };
    var rootObj = top.value;
    var out = { type: valueType(rootObj), candidates: [], scanned: 0, truncated: false };
    if (!rootObj || (typeof rootObj !== 'object' && typeof rootObj !== 'function')) return out;
    var seen = [rootObj];
    var queue = [{ obj: rootObj, path: name, depth: 1 }];
    while (queue.length) {
      var cur = queue.shift();
      var names = ownNames(cur.obj);
      for (var i = 0; i < names.length; i++) {
        if (out.scanned >= PROBE_API_SCAN_MAX) { out.truncated = true; return out; }
        out.scanned++;
        var seg = safeSegment(names[i]);
        if (seg === '*' || seg === 'prototype' || seg === 'constructor') continue;
        var path = cur.path + '.' + seg;
        // 只看属性描述符：getter / setter 标为 accessor 不执行；继承或描述不到的属性标为 unknown
        var desc = describeProp(cur.obj, names[i]);
        var v = desc.value;
        var type = desc.accessor ? 'accessor' : desc.error ? 'throws' : 'value' in desc ? valueType(v) : 'unknown';
        if (re.test(seg)) {
          if (out.candidates.length >= PROBE_API_HITS_MAX) { out.truncated = true; return out; }
          out.candidates.push({ path: path, type: type });
        }
        if (v && typeof v === 'object' && cur.depth < PROBE_API_DEPTH && seen.indexOf(v) === -1 && !isOpaqueValue(v)) {
          seen.push(v);
          queue.push({ obj: v, path: path, depth: cur.depth + 1 });
        }
      }
    }
    return out;
  }

  function probeExternalApis(win) {
    var out = {};
    PROBE_API_NAMES.forEach(function (name) {
      try { out[name] = probeExternalApi(win, name); } catch (e) { out[name] = { error: DIAG_ERROR_CODE }; }
    });
    return out;
  }

  function probeSection(fn) {
    try { return Promise.resolve(fn()).catch(function () { return { error: DIAG_ERROR_CODE }; }); } catch (e) {
      return Promise.resolve({ error: DIAG_ERROR_CODE });
    }
  }

  /*
   * env：{ win, doc, storage, windowOpen: windowOpenOutcome 结果或 null, anchorClicks: 点击 <a> 测试的次数,
   *   blobTimeoutMs }。每项独立兜底，单项出错只记录固定错误码。
   */
  function runRuntimeProbe(env) {
    var win = env.win;
    var doc = env.doc;
    return Promise.all([
      probeSection(function () { return probeCsp(win, doc, env.blobTimeoutMs); }),
      probeSection(function () { return probeLocalStorage(env.storage); }),
      probeSection(function () { return probeExternalApis(win); }),
    ]).then(function (r) {
      return {
        csp: r[0],
        localStorage200k: r[1],
        externalLinkApis: r[2],
        windowOpenResult: env.windowOpen || null,
        anchorTestClicks: toNumber(env.anchorClicks),
      };
    });
  }

  // ---------------------------------------------------------------- diagnostics：面板改版原生能力探测（只读、脱敏）
  /*
   * nativeCapabilities：表情面板改版前确认四项飞书原生能力，只定位入口，不调用任何写操作：
   * - readFavorites：不依赖原生面板界面，能否读到 ❤️ 收藏列表（key、缩略图、顺序）；
   * - addFavorite：原生「添加到收藏」（＋）入口；
   * - deleteFavorite：删除一条 ❤️ 收藏的入口（只定位，绝不调用）；
   * - listStickerSets：能否枚举其他原生贴纸包（包名、封面、贴纸列表）。
   * 线索来源（都只读自身数据属性，不执行 getter）：
   * 1. 所有 React 根的已提交 Fiber 树：组件 props、函数组件 hooks 的 memoizedState、类组件实例字段，
   *    按键名找函数入口，按结构找「元素形如贴纸」的数组（收藏列表）与「元素含贴纸数组」的数组（贴纸包）；
   *    遇到 Redux 形态的 store（自身带 getState / dispatch / subscribe 函数）时调用一次 getState()
   *    （Redux 约定的纯读取）再按同样规则查找，这是本探测唯一会调用的页面函数；
   * 2. webpack 模块工厂函数的源码文本（Function.prototype.toString，不执行模块）里的飞书 SDK 命令常量
   *    （形如 UPLOAD_SECURE_IMAGE_CMD 的 `编号|Request|Response|版本|命令名`）；
   * 3. LarkAPI / ShellAPI 上名字与贴纸、表情、收藏相关的属性路径（同 externalLinkApis 的只读枚举）。
   * 输出只有组件名、键名路径、命令常量、数组长度与字段名，不含任何 key、URL、文本取值。
   * 每项状态：available（读到完整数据结构）/ partial（读到数据但结构证据不全）/ entry_found（只找到可调用入口，
   * 未调用）/ unavailable；判定见 capFinalize。
   */
  var CAP_NAMES = ['readFavorites', 'addFavorite', 'deleteFavorite', 'listStickerSets'];
  var CAP_SUBJECT = '(sticker|emoji|emotion|face|favou?r|collect|meme)';
  var CAP_FN_RES = {
    readFavorites: new RegExp('^(on|handle)?(get|fetch|load|pull|query|list|refresh|sync|read)\\w*' + CAP_SUBJECT, 'i'),
    addFavorite: new RegExp('^(on|handle)?(add|create|save|collect|favou?r|upload|put|insert)\\w*' + CAP_SUBJECT, 'i'),
    deleteFavorite: new RegExp('^(on|handle)?(delete|remove|del|unfavou?r|uncollect|cancel|drop)\\w*' + CAP_SUBJECT, 'i'),
    listStickerSets: /(sticker|emotion|emoji)_?(set|pack|package|group|album|tab)s?/i,
  };
  var CAP_FAVORITE_NAME_RE = /favou?r|collect|custom|my|user|self|heart|like/i;
  var CAP_SET_FIELD_RE = /^(sticker_?set_?id|set_?id|pack_?id|package_?id|stickerSetId|stickerPackId)$/i;
  var CAP_SET_NAME_RE = /^(name|title|display_?name|set_?name|pack_?name|label)$/i;
  var CAP_SET_COVER_RE = /cover|icon|thumb|logo|preview|poster/i;
  var CAP_API_RE = /sticker|emoji|emotion|favou?r|collect/i;
  var CAP_CMD_RE = /(\d{1,5})\|([A-Za-z0-9_.]{1,80})\|([A-Za-z0-9_.]{1,80})\|(\d{1,3})\|([A-Z][A-Z0-9_]{2,60})/g;
  var CAP_CONST_RE = /["']([A-Z][A-Z0-9_]{0,40}(?:STICKER|EMOTION|FAVOR|COLLECT)[A-Z0-9_]{0,40})["']/g;
  var CAP_CMD_SUBJECT_RE = /STICKER|EMOJI|EMOTION|FAVOR|COLLECT|MEME/;
  var CAP_CMD_VERBS = {
    readFavorites: /GET|PULL|FETCH|MGET|LIST|QUERY|LOAD|SYNC/,
    addFavorite: /ADD|CREATE|PUT|UPLOAD|SAVE|PATCH|UPDATE/,
    deleteFavorite: /DELETE|REMOVE|DEL_|PATCH|UPDATE/,
  };
  var CAP_CMD_SET_RE = /STICKER_?SET|PACK|PACKAGE/;
  var CAP_HITS_MAX = 20;
  var CAP_FIELDS_MAX = 24;
  var CAP_WALK_DEPTH = 4;
  var CAP_WALK_BUDGET = 300000;
  var CAP_HOOKS_MAX = 30;
  var CAP_MODULES_MAX = 40000;
  var CAP_SOURCE_CHARS_MAX = 80 * 1024 * 1024;
  var CAP_CMDS_MAX = 80;

  // 已访问对象集合：优先 WeakSet（大树下避免数组 indexOf 的平方开销）
  function seenSet() {
    if (typeof WeakSet === 'function') return new WeakSet();
    var list = [];
    return {
      has: function (v) { return list.indexOf(v) !== -1; },
      add: function (v) { list.push(v); },
    };
  }

  function capResult() {
    var out = {};
    CAP_NAMES.forEach(function (n) { out[n] = { status: 'unavailable', entries: [] }; });
    return out;
  }

  function capAdd(result, name, entry) {
    var cap = result[name];
    if (cap.entries.length >= CAP_HITS_MAX) { cap.truncated = true; return; }
    if (cap.entries.some(function (e) { return e.kind === entry.kind && e.path === entry.path; })) return;
    cap.entries.push(entry);
  }

  // 形如贴纸的数组元素：只看第一个元素，结构判断同 stickerImageOf（只读数据属性）
  function stickerShape(value) {
    var found = stickerImageOf(value, dataProp);
    if (!found) return null;
    var image = objProp(value, 'image', dataProp) || objProp(value, 'imageSource', dataProp) || value;
    // 缩略图证据：thumbnail / middle 对象或 urls 数组（source 只是 key 所在位置，不算缩略图）
    var thumb = Boolean(objProp(image, 'thumbnail', dataProp) || Array.isArray(dataProp(image, 'urls')) ||
      objProp(image, 'middle', dataProp));
    return { hasKey: true, hasThumb: thumb };
  }

  function firstItem(arr) {
    var d = describeProp(arr, '0');
    return d.value && typeof d.value === 'object' ? d.value : null;
  }

  function arrayLength(arr) {
    var n = dataProp(arr, 'length');
    return typeof n === 'number' ? n : 0;
  }

  // 某个键名命中 re 且取值非空（只看取值类型，不输出取值）
  function hasFieldLike(value, keys, re, accept) {
    return keys.some(function (k) {
      if (!re.test(k)) return false;
      var v = dataProp(value, k);
      return accept(v);
    });
  }

  function isNonEmptyString(v) { return typeof v === 'string' && v.length > 0; }
  function isCoverValue(v) { return isNonEmptyString(v) || (v !== null && typeof v === 'object' && !Array.isArray(v)); }

  /*
   * 贴纸包结构证据：包标识（setId 类字段）、包名（字符串）、封面（字符串或对象）、贴纸列表（元素形如贴纸的数组）。
   * 既没有贴纸列表、也没有包标识的元素不算贴纸包；四项齐全才算 complete。
   */
  function stickerSetShape(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (stickerImageOf(value, dataProp)) return null; // 元素本身是贴纸，不是包
    var keys;
    try { keys = Object.keys(value).slice(0, 60); } catch (e) { return null; }
    var stickersField = '';
    for (var i = 0; i < keys.length && !stickersField; i++) {
      var v = dataProp(value, keys[i]);
      if (Array.isArray(v) && arrayLength(v) > 0 && stickerShape(firstItem(v))) stickersField = safeSegment(keys[i]);
    }
    var isId = function (v) { return isNonEmptyString(v) || typeof v === 'number'; };
    var hasExplicitId = hasFieldLike(value, keys, CAP_SET_FIELD_RE, isId);
    // 泛名 id 只在已有贴纸列表时算包标识，避免把任意带 id 的对象数组（消息、成员等）当成贴纸包
    if (!stickersField && !hasExplicitId) return null;
    var hasSetId = hasExplicitId || hasFieldLike(value, keys, /^id$/i, isId);
    var hasName = hasFieldLike(value, keys, CAP_SET_NAME_RE, isNonEmptyString);
    var hasCover = hasFieldLike(value, keys, CAP_SET_COVER_RE, isCoverValue);
    return {
      stickersField: stickersField, hasSetId: hasSetId, hasName: hasName, hasCover: hasCover,
      hasStickers: Boolean(stickersField), complete: Boolean(stickersField) && hasSetId && hasName && hasCover,
    };
  }

  function classifyFnName(name) {
    var hits = [];
    if (CAP_FN_RES.deleteFavorite.test(name)) hits.push('deleteFavorite');
    else if (CAP_FN_RES.addFavorite.test(name)) hits.push('addFavorite');
    else if (CAP_FN_RES.readFavorites.test(name)) hits.push('readFavorites');
    if (CAP_FN_RES.listStickerSets.test(name)) hits.push('listStickerSets');
    return hits;
  }

  function isReduxStore(v) {
    return typeof dataProp(v, 'getState') === 'function' && typeof dataProp(v, 'dispatch') === 'function' &&
      typeof dataProp(v, 'subscribe') === 'function';
  }

  /*
   * 在一个值里按键名 / 结构找线索。ctx：{ result, budget, seen, stores }；path 为已过滤的标识符路径。
   * 数组只看第一个元素，不遍历下标；DOM、React 元素与 Fiber 不展开。
   */
  function capWalk(ctx, value, path, depth) {
    if (!value || typeof value !== 'object' || depth > CAP_WALK_DEPTH) return;
    if (ctx.seen.has(value) || isOpaqueValue(value)) return;
    ctx.seen.add(value);
    if (isReduxStore(value)) {
      ctx.stores.push({ store: value, path: path });
      return;
    }
    if (Array.isArray(value)) {
      var first = firstItem(value);
      if (first) capWalk(ctx, first, path + '[0]', depth + 1);
      return;
    }
    var keys;
    try { keys = Object.keys(value); } catch (e) { return; }
    for (var i = 0; i < keys.length; i++) {
      if (ctx.budget.left-- <= 0) { ctx.budget.truncated = true; return; }
      var seg = safeSegment(keys[i]);
      if (seg === '*' || DIAG_SKIP_PROPS.indexOf(seg) !== -1) continue;
      var v = dataProp(value, keys[i]);
      var p = path + '.' + seg;
      if (typeof v === 'function') {
        classifyFnName(seg).forEach(function (cap) { capAdd(ctx.result, cap, { kind: 'function', path: p }); });
        continue;
      }
      if (Array.isArray(v) && arrayLength(v) > 0) {
        var item = firstItem(v);
        var shape = item ? stickerShape(item) : null;
        if (shape) {
          var list = {
            kind: 'sticker_list', path: p, length: arrayLength(v), fields: safeKeysOf(item, CAP_FIELDS_MAX),
            hasKey: shape.hasKey, hasThumb: shape.hasThumb, ordered: true,
          };
          // 名字像收藏的列表才归到 readFavorites；其他贴纸数组（最近使用、某个包的内容等）只作线索，不判定任何能力
          if (CAP_FAVORITE_NAME_RE.test(seg)) capAdd(ctx.result, 'readFavorites', list);
          else if (ctx.clues.length < CAP_HITS_MAX) ctx.clues.push(list);
          continue;
        }
        var set = item ? stickerSetShape(item) : null;
        if (set) {
          capAdd(ctx.result, 'listStickerSets', {
            kind: 'sticker_sets', path: p, length: arrayLength(v), fields: safeKeysOf(item, CAP_FIELDS_MAX),
            stickersField: set.stickersField, hasSetId: set.hasSetId, hasName: set.hasName,
            hasCover: set.hasCover, hasStickers: set.hasStickers, complete: set.complete,
          });
          continue;
        }
      }
      if (v && typeof v === 'object') capWalk(ctx, v, p, depth + 1);
    }
  }

  // 函数组件的 hooks 链（memoizedState.next），最多 CAP_HOOKS_MAX 个
  function hookStates(fiber) {
    var out = [];
    var hook = dataProp(fiber, 'memoizedState');
    for (var i = 0; hook && typeof hook === 'object' && i < CAP_HOOKS_MAX; i++) {
      if (!('next' in hook) || isOpaqueValue(hook)) break;
      out.push(dataProp(hook, 'memoizedState'));
      hook = dataProp(hook, 'next');
    }
    return out;
  }

  function fiberLabel(fiber) {
    return fiberTypeName(dataProp(fiber, 'type')) || ('tag' + String(dataProp(fiber, 'tag')));
  }

  function capScanFiberRoot(ctx, root, limit) {
    var stack = [root];
    var visited = 0;
    while (stack.length) {
      if (visited >= limit) { ctx.fiberTruncated = true; return visited; }
      var node = stack.pop();
      visited++;
      var tag = dataProp(node, 'tag');
      var label = fiberLabel(node);
      if (tag !== 5 && tag !== 6) {
        capWalk(ctx, dataProp(node, 'memoizedProps'), label + '.props', 1);
        if (tag === 0 || tag === 11 || tag === 15) {
          hookStates(node).forEach(function (st, i) { capWalk(ctx, st, label + '.hook' + i, 1); });
        } else if (tag === 1) {
          var inst = dataProp(node, 'stateNode');
          if (inst && typeof inst === 'object' && !isOpaqueValue(inst)) capWalk(ctx, inst, label + '.instance', 1);
        }
      }
      var sib = dataProp(node, 'sibling');
      if (sib) stack.push(sib);
      var child = dataProp(node, 'child');
      if (child) stack.push(child);
    }
    return visited;
  }

  // Redux store：调用一次 getState()（纯读取），再按同样规则查找
  function capScanStores(ctx) {
    var out = [];
    ctx.stores.slice(0, 5).forEach(function (s) {
      var state;
      try { state = dataProp(s.store, 'getState').call(s.store); } catch (e) {
        out.push({ path: s.path, error: errorName(e) });
        return;
      }
      var keys = state && typeof state === 'object' ? safeKeysOf(state, 60) : [];
      out.push({ path: s.path, stateKeys: keys });
      capWalk(ctx, state, s.path + '.getState()', 1);
    });
    return out;
  }

  function fnSource(fn) {
    try { return Function.prototype.toString.call(fn); } catch (e) { return ''; }
  }

  // webpack 模块工厂源码里的飞书 SDK 命令常量（只读源码文本，不执行模块）
  function capScanModules(win) {
    var out = { chunkGlobals: [], modules: 0, commands: [], constants: [], truncated: false };
    var chars = 0;
    ownNames(win).filter(function (n) { return /^webpack(Chunk|Jsonp)/.test(n); }).slice(0, 5).forEach(function (name) {
      out.chunkGlobals.push(safeSegment(name));
      var chunks = dataProp(win, name);
      if (!Array.isArray(chunks)) return;
      var n = arrayLength(chunks);
      for (var i = 0; i < n && !out.truncated; i++) {
        var chunk = dataProp(chunks, String(i));
        var mods = Array.isArray(chunk) ? dataProp(chunk, '1') : null;
        if (!mods || typeof mods !== 'object') continue;
        var ids;
        try { ids = Object.keys(mods); } catch (e) { continue; }
        for (var j = 0; j < ids.length; j++) {
          if (out.modules >= CAP_MODULES_MAX || chars >= CAP_SOURCE_CHARS_MAX) { out.truncated = true; break; }
          var fn = dataProp(mods, ids[j]);
          if (typeof fn !== 'function') continue;
          out.modules++;
          var src = fnSource(fn);
          chars += src.length;
          if (!CAP_CMD_SUBJECT_RE.test(src)) continue;
          var m;
          CAP_CMD_RE.lastIndex = 0;
          while ((m = CAP_CMD_RE.exec(src)) && out.commands.length < CAP_CMDS_MAX) {
            if (CAP_CMD_SUBJECT_RE.test(m[5]) && out.commands.indexOf(m[0]) === -1) out.commands.push(m[0]);
          }
          CAP_CONST_RE.lastIndex = 0;
          while ((m = CAP_CONST_RE.exec(src)) && out.constants.length < CAP_CMDS_MAX) {
            if (out.constants.indexOf(m[1]) === -1) out.constants.push(m[1]);
          }
        }
      }
    });
    return out;
  }

  function commandName(cmd) {
    var parts = String(cmd).split('|');
    return parts[parts.length - 1];
  }

  function classifyCommand(name) {
    var hits = [];
    if (CAP_CMD_SET_RE.test(name)) hits.push('listStickerSets');
    if (CAP_CMD_VERBS.deleteFavorite.test(name)) hits.push('deleteFavorite');
    if (CAP_CMD_VERBS.addFavorite.test(name)) hits.push('addFavorite');
    if (CAP_CMD_VERBS.readFavorites.test(name) && !CAP_CMD_SET_RE.test(name)) hits.push('readFavorites');
    return hits;
  }

  /*
   * 状态判定：
   * - readFavorites：名字像收藏、元素带 key 与缩略图的列表 → available；列表缺缩略图 → partial；
   * - listStickerSets：包标识、包名、封面、贴纸列表四项齐全的包列表 → available；只有部分字段 → partial；
   * - 其余：只找到函数 / 命令 / 接口入口 → entry_found；什么都没有 → unavailable。
   */
  function capFinalize(result) {
    CAP_NAMES.forEach(function (name) {
      var cap = result[name];
      var data = cap.entries.filter(function (e) { return e.kind === 'sticker_list' || e.kind === 'sticker_sets'; });
      var complete = data.some(function (e) { return e.kind === 'sticker_sets' ? e.complete : e.hasKey && e.hasThumb; });
      if (complete) cap.status = 'available';
      else if (data.length) cap.status = 'partial';
      else if (cap.entries.length) cap.status = 'entry_found';
    });
    return result;
  }

  /*
   * env：{ win, roots: FiberRoot.current 数组, panelOpen: 采集时原生表情面板是否打开, fiberLimit }
   */
  function probeNativeCapabilities(env) {
    var win = env.win;
    var result = capResult();
    var ctx = {
      result: result, budget: { left: CAP_WALK_BUDGET, truncated: false }, seen: seenSet(), stores: [], clues: [],
    };
    var roots = (env.roots || []).filter(Boolean).slice(0, 5);
    var fibers = 0;
    roots.forEach(function (root) { fibers += capScanFiberRoot(ctx, root, env.fiberLimit || FIBER_SCAN_LIMIT); });
    var stores = capScanStores(ctx);
    var modules = diagSection(function () { return capScanModules(win); });
    (modules.commands || []).forEach(function (cmd) {
      classifyCommand(commandName(cmd)).forEach(function (cap) { capAdd(result, cap, { kind: 'sdk_command', path: cmd }); });
    });
    (modules.constants || []).forEach(function (c) {
      classifyCommand(c).forEach(function (cap) { capAdd(result, cap, { kind: 'sdk_constant', path: c }); });
    });
    var apis = {};
    PROBE_API_NAMES.forEach(function (name) {
      try { apis[name] = probeExternalApi(win, name, CAP_API_RE); } catch (e) { apis[name] = { error: DIAG_ERROR_CODE }; }
      (apis[name].candidates || []).forEach(function (c) {
        var seg = c.path.split('.').pop();
        var caps = c.type === 'function' ? classifyFnName(seg) : [];
        caps.forEach(function (cap) { capAdd(result, cap, { kind: 'lark_api', path: c.path }); });
      });
    });
    return {
      panelOpen: Boolean(env.panelOpen),
      capabilities: capFinalize(result),
      scan: {
        roots: roots.length, fibers: fibers, fiberTruncated: Boolean(ctx.fiberTruncated),
        walkTruncated: ctx.budget.truncated, stores: stores, modules: modules, larkApis: apis,
        // 非收藏名的贴纸数组：只作线索（可能是最近使用或某个包的内容），不计入任何能力的判定
        stickerListClues: ctx.clues,
      },
    };
  }

  // 页面上所有 React 根（从 body 下前若干元素的 Fiber 上溯得到，去重）
  function reactRootsOf(doc, max) {
    var roots = [];
    var nodes = [];
    try { nodes = Array.prototype.slice.call(doc.body.querySelectorAll('*'), 0, max || 800); } catch (e) { nodes = []; }
    nodes.forEach(function (n) {
      var f = fiberOf(n);
      var root = f ? currentRootOf(f) : null;
      if (root && roots.indexOf(root) === -1) roots.push(root);
    });
    return roots;
  }

  // ---------------------------------------------------------------- diagnostics：一键上传（去掉登录凭据）
  /*
   * 设置页「上传诊断」：把脱敏诊断 JSON 以本设备 Sync Token 上传到后端，换回一个短编号。
   * 只上传允许的结构化分区（DIAG_UPLOAD_SECTIONS，与后端白名单一致）；调试控制台只上传行数与各级别计数，
   * 不上传任何代码、输出、命令或返回值文本（可能含聊天正文）。
   * 上传前在本机去掉登录凭据（后端入库前还会兜底一次）：本机 Sync Token 与后端地址按原文抹去，
   * 另去掉 shst_ 令牌、Bearer 凭据与 Cookie。图片地址、key 等排查信息原样保留（只进自己的后端，内部读取）。
   */
  var DIAG_UPLOAD_MAX = 256 * 1024;
  var DIAG_UPLOAD_SECTIONS = [
    'version', 'viewport', 'editors', 'nativePanel', 'toolbarScope', 'toolbarButtons', 'themeVars', 'emojiPanel',
    'emojiButton', 'nativeStickerProbe', 'runtimeProbe', 'hotUpdate', 'nativeCapabilities', 'stickerPanel',
  ];
  var CONSOLE_SUMMARY_LEVELS = ['input', 'result', 'info', 'log', 'warn', 'error'];
  var DIAG_REDACTED = '[REDACTED]';
  var DIAG_REDACTIONS = [
    [/shst_[A-Za-z0-9_-]+/g, 'shst_' + DIAG_REDACTED],
    [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ' + DIAG_REDACTED],
    [/\b(set-cookie|cookie)(\s*[:=]\s*)[^\r\n"\\]*/gi, '$1$2' + DIAG_REDACTED],
  ];
  var DIAG_CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;

  function redactText(text, secrets) {
    var out = String(text == null ? '' : text);
    // 先按规则去掉凭据，再按原文抹去本机令牌与后端地址
    DIAG_REDACTIONS.forEach(function (r) { out = out.replace(r[0], r[1]); });
    (secrets || []).forEach(function (s) {
      var v = String(s == null ? '' : s);
      if (v.length >= 8) out = out.split(v).join(DIAG_REDACTED);
    });
    return out;
  }

  function redactValue(value, secrets, depth) {
    var d = depth || 0;
    if (typeof value === 'string') return redactText(value, secrets);
    if (!value || typeof value !== 'object' || d > 40) return value;
    if (Array.isArray(value)) return value.map(function (v) { return redactValue(v, secrets, d + 1); });
    var out = {};
    Object.keys(value).forEach(function (k) { out[redactText(k, secrets)] = redactValue(value[k], secrets, d + 1); });
    return out;
  }

  // 调试控制台摘要：只有行数、被丢弃的行数、各级别计数与是否被 CSP 拦截，不含任何文本
  function summarizeConsole(lines, dropped) {
    var out = { lines: 0, dropped: Math.max(0, toInt(dropped, 0)), csp_blocked: false };
    CONSOLE_SUMMARY_LEVELS.forEach(function (l) { out[l] = 0; });
    (Array.isArray(lines) ? lines : []).forEach(function (line) {
      if (!line) return;
      out.lines++;
      if (CONSOLE_SUMMARY_LEVELS.indexOf(line.level) !== -1) out[line.level]++;
      if (line.level === 'error' && line.text === CONSOLE_CSP_HINT) out.csp_blocked = true;
    });
    return out;
  }

  /*
   * opts：{ report: 诊断对象, consoleLines: runner.lines(), consoleDropped, version, secrets: [token, server] }
   * 返回 { body, bytes }；bytes 超过 DIAG_UPLOAD_MAX 时调用方应提示而非上传。
   */
  function buildDiagnosticUpload(opts) {
    var o = opts || {};
    var secrets = (o.secrets || []).filter(function (s) { return typeof s === 'string' && s; });
    var report = o.report && typeof o.report === 'object' ? o.report : {};
    var allowed = {};
    DIAG_UPLOAD_SECTIONS.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(report, k)) allowed[k] = report[k];
    });
    var body = {
      diagnostics: redactValue(allowed, secrets),
      console: summarizeConsole(o.consoleLines, o.consoleDropped),
      sidebar_version: VERSION_RE.test(String(o.version || '')) ? String(o.version) : '',
    };
    return { body: body, bytes: utf8Length(JSON.stringify(body)) };
  }

  function diagnosticsUrl(server, code) {
    var srv = normalizeServer(server);
    if (!srv) return '';
    var base = srv + '/api/sync/diagnostics';
    if (code == null) return base;
    var c = String(code).toUpperCase();
    return DIAG_CODE_RE.test(c) ? base + '/' + c : '';
  }

  function parseDiagnosticUpload(json) {
    var code = json && typeof json.code === 'string' ? json.code.toUpperCase() : '';
    if (!DIAG_CODE_RE.test(code)) throw new Error('上传诊断返回格式无效');
    return { code: code, createdAt: toInt(json.created_at, 0), expiresAt: toInt(json.expires_at, 0) };
  }

  function parseDiagnosticList(json) {
    var list = json && Array.isArray(json.diagnostics) ? json.diagnostics : [];
    return list.filter(function (d) { return d && typeof d.code === 'string' && DIAG_CODE_RE.test(d.code.toUpperCase()); })
      .map(function (d) {
        return {
          code: d.code.toUpperCase(), createdAt: toInt(d.created_at, 0), size: toInt(d.size, 0),
          version: typeof d.sidebar_version === 'string' ? d.sidebar_version : '',
        };
      });
  }

  // ---------------------------------------------------------------- 轻量调试控制台（设置页「调试控制台（高级）」）
  /*
   * 飞书桌面端没有 DevTools：在设置页折叠区里执行一段 JS 并查看输出，仅供排查。
   * 代码经 new Function 编译：先按表达式（return (...)）编译以显示返回值，语法不成立时按语句块执行；
   * 运行时传入局部 console（捕获 log/info/debug/dir/warn/error 并同步转发原生 console）；
   * 支持同步返回值、Promise 结果与异常；CSP 禁止 new Function（unsafe-eval）时给出中文提示，不抛出。
   * 输出按行限长、总行数封顶，旧行丢弃并计数，避免卡顿。
   */
  var CONSOLE_MAX_LINES = 500;
  var CONSOLE_LINE_MAX = 4000;
  var CONSOLE_FORMAT_DEPTH = 3;
  var CONSOLE_FORMAT_ITEMS = 50;
  var CONSOLE_METHODS = { log: 'log', info: 'info', debug: 'log', dir: 'log', warn: 'warn', error: 'error' };
  var CONSOLE_CSP_HINT = '无法执行：飞书的内容安全策略（CSP）禁止 new Function（unsafe-eval），' +
    '轻量控制台在当前客户端不可用。可把「立即采集并复制」的诊断信息发给维护者。';

  function errorText(e) {
    if (e && typeof e === 'object') {
      var name = '';
      var msg = '';
      try { name = String(e.name || 'Error'); msg = String(e.message == null ? '' : e.message); } catch (x) { name = 'Error'; }
      return msg ? name + ': ' + msg : name;
    }
    return 'Uncaught ' + formatConsoleValue(e, 1);
  }

  function isCspEvalError(e) {
    var name = '';
    var msg = '';
    try { name = String((e && e.name) || ''); msg = String((e && e.message) || ''); } catch (x) { return false; }
    return name === 'EvalError' || /unsafe-eval|Content Security Policy|CSP/i.test(msg);
  }

  function formatConsoleValue(value, depth, seen) {
    var d = depth == null ? 0 : depth;
    var stack = seen || [];
    if (value === null) return 'null';
    var t = typeof value;
    if (t === 'undefined') return 'undefined';
    if (t === 'string') return d === 0 ? value : JSON.stringify(value);
    if (t === 'number' || t === 'boolean') return String(value);
    if (t === 'bigint') return String(value) + 'n';
    if (t === 'symbol') { try { return value.toString(); } catch (e) { return 'Symbol()'; } }
    if (t === 'function') {
      var fname = '';
      try { fname = value.name || ''; } catch (e) { fname = ''; }
      return 'ƒ ' + (fname || '(anonymous)') + '()';
    }
    if (stack.indexOf(value) !== -1) return '[Circular]';
    try {
      if (value instanceof Error) return errorText(value);
      if (value instanceof Date) return isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
      if (typeof value.nodeType === 'number' && typeof value.nodeName === 'string') {
        return '<' + tagOf(value) + (classOf(value) ? '.' + classOf(value).split(' ').join('.') : '') + '>';
      }
      if (typeof value.then === 'function') return 'Promise {…}';
    } catch (e) { return '[Unreadable]'; }
    var isArr = Array.isArray(value);
    if (d >= CONSOLE_FORMAT_DEPTH) return isArr ? '[Array(' + value.length + ')]' : '[Object]';
    var next = stack.concat([value]);
    var parts = [];
    var keys;
    try { keys = isArr ? null : Object.keys(value); } catch (e) { return '[Unreadable]'; }
    var total = isArr ? value.length : keys.length;
    for (var i = 0; i < total && parts.length < CONSOLE_FORMAT_ITEMS; i++) {
      var k = isArr ? i : keys[i];
      var v;
      try { v = value[k]; } catch (e) { parts.push((isArr ? '' : k + ': ') + '[Throws]'); continue; }
      parts.push((isArr ? '' : (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)) + ': ') +
        formatConsoleValue(v, d + 1, next));
    }
    if (total > parts.length) parts.push('…' + (total - parts.length) + ' more');
    if (isArr) return '[' + parts.join(', ') + ']';
    var ctor = '';
    try {
      var proto = Object.getPrototypeOf(value);
      ctor = proto && proto !== Object.prototype && proto.constructor && proto.constructor.name ? proto.constructor.name + ' ' : '';
    } catch (e) { ctor = ''; }
    return ctor + '{' + parts.join(', ') + '}';
  }

  // 编译为函数：返回 { fn } 或 { error, cspBlocked }
  function compileConsoleCode(code, FunctionCtor) {
    var F = FunctionCtor || Function;
    var src = String(code == null ? '' : code);
    try { return { fn: new F('console', 'return (' + src + '\n);') }; } catch (e) {
      if (isCspEvalError(e)) return { error: e, cspBlocked: true };
    }
    try { return { fn: new F('console', src) }; } catch (e) {
      return { error: e, cspBlocked: isCspEvalError(e) };
    }
  }

  function clipLine(text) {
    var s = String(text);
    return s.length > CONSOLE_LINE_MAX ? s.slice(0, CONSOLE_LINE_MAX) + '…（已截断 ' + (s.length - CONSOLE_LINE_MAX) + ' 字符）' : s;
  }

  /*
   * opts：{ FunctionCtor, nativeConsole, onChange(), maxLines }
   * 返回 { run(code) → Promise, clear(), lines(), text(), console }
   */
  function createConsoleRunner(opts) {
    var o = opts || {};
    var max = o.maxLines || CONSOLE_MAX_LINES;
    var buf = [];
    var dropped = 0;
    function push(level, text) {
      buf.push({ level: level, text: clipLine(text) });
      while (buf.length > max) { buf.shift(); dropped++; }
      if (typeof o.onChange === 'function') { try { o.onChange(); } catch (e) { /* ignore */ } }
    }
    var local = {};
    Object.keys(CONSOLE_METHODS).forEach(function (m) {
      local[m] = function () {
        var args = Array.prototype.slice.call(arguments);
        push(CONSOLE_METHODS[m], args.map(function (a) { return formatConsoleValue(a, 0); }).join(' '));
        var nc = o.nativeConsole;
        try { if (nc && typeof nc[m] === 'function') nc[m].apply(nc, args); } catch (e) { /* ignore */ }
      };
    });
    function run(code) {
      var src = String(code == null ? '' : code);
      if (!src.trim()) return Promise.resolve();
      push('input', '› ' + src);
      var compiled = compileConsoleCode(src, o.FunctionCtor);
      if (compiled.error) {
        push('error', compiled.cspBlocked ? CONSOLE_CSP_HINT : '语法错误：' + errorText(compiled.error));
        return Promise.resolve();
      }
      var result;
      try { result = compiled.fn.call(undefined, local); } catch (e) {
        push('error', '✖ ' + errorText(e));
        return Promise.resolve();
      }
      var thenable = false;
      try { thenable = result != null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function'; } catch (e) {
        thenable = false;
      }
      if (!thenable) {
        push('result', '← ' + formatConsoleValue(result, 1));
        return Promise.resolve();
      }
      push('info', '⏳ Promise 等待中…');
      return Promise.resolve(result).then(function (v) {
        push('result', '← Promise 完成：' + formatConsoleValue(v, 1));
      }, function (e) {
        push('error', '✖ Promise 拒绝：' + errorText(e));
      });
    }
    return {
      run: run,
      console: local,
      clear: function () { buf = []; dropped = 0; if (typeof o.onChange === 'function') o.onChange(); },
      lines: function () { return buf.slice(); },
      dropped: function () { return dropped; },
      text: function () {
        var head = dropped ? ['…已丢弃较早的 ' + dropped + ' 行'] : [];
        return head.concat(buf.map(function (l) { return l.text; })).join('\n');
      },
    };
  }

  /*
   * 构建设置页「调试控制台（高级）」的 DOM（el(tag, attrs, children) 由调用方提供，便于假 DOM 单测）。
   * state：{ code, open } 跨重绘保留；输出区在创建时就写入 runner 缓冲的全部文本，
   * 因此设置页切走再返回、节点尚未挂载时也能看到已有输出。
   */
  // 可拖选复制的自有区域（isolate 不对其中的 mousedown 调 preventDefault）
  var SELECTABLE_CLASS = 'shl-selectable';

  function buildConsoleView(opts) {
    var el = opts.el;
    var runner = opts.runner;
    var st = opts.state;
    var details = el('details', { class: 'shl-console', ontoggle: function () { st.open = details.open; } });
    if (st.open) details.open = true;
    // 按键不冒泡到飞书（避免触发快捷键或关闭表情面板）；⌘/Ctrl+Enter 运行
    var stopKey = function (e) { e.stopPropagation(); };
    var input = el('textarea', {
      class: 'shl-console-in', spellcheck: 'false', rows: '5',
      placeholder: '输入 JS，⌘+Enter 运行。例如：navigator.userAgent',
      oninput: function () { st.code = input.value; },
      onkeydown: function (e) {
        e.stopPropagation();
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          opts.onRun();
        }
      },
      onkeyup: stopKey,
      onkeypress: stopKey,
    });
    input.value = st.code;
    var out = el('pre', { class: 'shl-console-out ' + SELECTABLE_CLASS });
    out.textContent = runner.text();
    details.appendChild(el('summary', { text: '调试控制台（高级）' }));
    details.appendChild(el('div', {
      class: 'shl-hint',
      text: '在飞书页面里直接执行 JS，仅供排查。不要粘贴来源不明的代码；输出可能含聊天内容或 Token，转发前请自行检查。' +
        '单个表达式会显示返回值，多条语句需要返回值时写 return；Promise 会等待结果。',
    }));
    details.appendChild(input);
    details.appendChild(el('div', { class: 'shl-row' }, [
      el('button', { class: 'shl-primary', text: '运行', onclick: opts.onRun }),
      el('button', { text: '清空', onclick: function () { runner.clear(); } }),
      el('button', { text: '复制全部输出', onclick: opts.onCopy }),
    ]));
    details.appendChild(out);
    return { details: details, input: input, out: out };
  }

  // ---------------------------------------------------------------- native emoji panel（原生表情面板融合）
  /*
   * 依据 macOS 飞书实机诊断（补丁 1.3.0）：
   * - 原生表情面板内容区为 .emoji-panel-scroller（420×364），切换任意原生 Tab 时都存在，作为主锚点；
   * - 内容区下方是原生底部 Tab 栏与弹窗外框（实测内容区底边到聊天输入区顶边 45px）；
   * - 聊天输入区为 .lark__editor--chat，工具栏按钮无 aria-label / title，只能靠语义类名或图标特征识别。
   * 注入只在面板根容器末尾追加 StickerHub 节点、改写少量内联样式，不删除、不替换飞书 React 节点；
   * 关闭面板时 React 卸载整个弹窗，追加的节点随之移除。
   */
  var PANEL_SCROLLER_SEL = '.emoji-panel-scroller';
  var CHAT_AREA_SEL = '.lark__editor--chat';
  var BAR_HEIGHT = 38;
  var GRID_COLUMNS = 5;
  var PANEL_ROOT_DEPTH = 5;
  var PANEL_TABBAR_MIN = 20; // 面板根容器底边至少比内容区底边低这么多（即包含了原生 Tab 栏）
  var CHAT_GAP_MAX = 160; // 内容区底边到聊天输入区顶边的最大距离（实测 45px，注入后约 83px）
  var CLICK_WINDOW_MS = 3000;
  var SHIFT_MAX = BAR_HEIGHT * 2;
  var REACTION_RE = /reaction/i;
  var EMOJI_HINT_RE = /emoji|sticker|smile|表情/i;
  var SEND_BTN_RE = /send-button|schedule-button/i;
  var TOOLBAR_BUTTON_SEL = 'button, [role="button"]';
  var ICON_SHAPE_SEL = 'path, circle, rect, ellipse, polygon, line, polyline';
  var RAINBOW_ID = 'shl-rainbow-grad';
  var RAINBOW_STOPS = ['#ff4d4f', '#ff9f1a', '#ffd21f', '#34c759', '#14c9c9', '#3370ff', '#9b5de5'];
  var RAINBOW_CLASS = 'shl-rainbow';
  var UPDATE_CLASS = 'shl-has-update';

  function fnv1a(text) {
    var h = 0x811c9dc5;
    var s = String(text == null ? '' : text);
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(16);
  }

  function computed(node, getStyle) {
    try { return getStyle(node) || null; } catch (e) { return null; }
  }

  // 从内容区向上 1–5 层，找到同时包含内容区与其下方原生 Tab 栏的面板根容器
  function panelRootOf(scroller) {
    var s = rectOf(scroller);
    if (!s) return null;
    var cur = scroller;
    for (var i = 1; i <= PANEL_ROOT_DEPTH; i++) {
      cur = cur.parentElement;
      if (!cur || cur.nodeType !== 1 || tagOf(cur) === 'body' || tagOf(cur) === 'html') return null;
      var r = rectOf(cur);
      if (r && r.y + r.h >= s.y + s.h + PANEL_TABBAR_MIN && r.w >= s.w - 2) return { node: cur, depth: i };
    }
    return null;
  }

  function isPositioned(cs) {
    if (!cs) return false;
    if (cs.position === 'absolute' || cs.position === 'fixed') return true;
    return Boolean(cs.transform) && cs.transform !== 'none';
  }

  // 面板根容器本身或其上 5 层内第一个绝对/固定定位或带 transform 的外层弹窗；都没有时就是根容器
  function popupOf(root, getStyle) {
    var cur = root;
    for (var i = 0; cur && cur.nodeType === 1 && i <= PANEL_ROOT_DEPTH; i++, cur = cur.parentElement) {
      if (tagOf(cur) === 'body' || tagOf(cur) === 'html') break;
      if (isPositioned(computed(cur, getStyle))) return { node: cur, depth: i };
    }
    return { node: root, depth: 0 };
  }

  // 消息 Reaction 浮层的祖先通常带 reaction 字样的类名或 data-testid；maxDepth 含节点自身
  function inReactionContext(node, maxDepth) {
    var limit = maxDepth || 8;
    for (var cur = node, i = 0; cur && cur.nodeType === 1 && i < limit; cur = cur.parentElement, i++) {
      if (REACTION_RE.test(classOf(cur)) || REACTION_RE.test(attrOf(cur, 'data-testid'))) return true;
    }
    return false;
  }

  // 聊天输入框的表情面板：内容区位于某个聊天输入区正上方不远处，且水平方向有重叠
  function isChatPanelGeometry(scrollerRect, areaRects) {
    if (!scrollerRect) return false;
    var bottom = scrollerRect.y + scrollerRect.h;
    return (areaRects || []).some(function (a) {
      if (!a) return false;
      var gap = a.y - bottom;
      var overlap = Math.min(a.x + a.w, scrollerRect.x + scrollerRect.w) - Math.max(a.x, scrollerRect.x);
      return gap >= -4 && gap <= CHAT_GAP_MAX && overlap > 0;
    });
  }

  /*
   * 判定一个原生表情面板是不是聊天输入框的表情面板：'chat' | 'reaction' | 'unknown'。
   * info：{ reaction, geometry, lastClick: { kind: 'toolbar'|'panel'|'other', time }, now }
   * 面板打开前最近一次点击若落在聊天工具栏或已注入的面板之外（如消息上的 Reaction 按钮），按 Reaction 处理。
   */
  function classifyPanel(info) {
    if (!info || info.reaction) return 'reaction';
    if (!info.geometry) return 'unknown';
    var c = info.lastClick;
    if (c && info.now - c.time <= CLICK_WINDOW_MS && c.kind === 'other') return 'reaction';
    return 'chat';
  }

  /*
   * 本次打开的表情面板绑定到哪个输入框（发送目标）。areas：[{ node: 聊天输入区, rect, editor }]，
   * lastClick：{ kind, time, area }。面板打开前刚点过某个聊天工具栏时，只认该工具栏所在的输入区，
   * 且它必须就在面板正下方；否则只有恰好一个输入区在面板正下方时才绑定。其余情况返回 null（不发送）。
   * 不使用「最近聚焦过的输入框」：先聚焦 A 再直接点 B 的表情按钮时焦点仍在 A。
   */
  function bindPanelEditor(scrollerRect, areas, lastClick, now) {
    var near = (areas || []).filter(function (a) {
      return a && a.editor && isChatPanelGeometry(scrollerRect, [a.rect]);
    });
    var c = lastClick;
    if (c && c.kind === 'toolbar' && c.area && now - c.time <= CLICK_WINDOW_MS) {
      var hit = near.filter(function (a) { return a.node === c.area; });
      return hit.length === 1 ? hit[0].editor : null;
    }
    return near.length === 1 ? near[0].editor : null;
  }

  /*
   * 发送前核对目标：att 为当前注入的面板，info：{ attached, connected: 绑定输入框仍在页面上,
   * near: 绑定输入框所在输入区仍在面板正下方 }。返回 'ok' | 'no-panel' | 'unbound' | 'moved'。
   */
  function sendTargetStatus(att, info) {
    var i = info || {};
    if (!att || !i.attached) return 'no-panel';
    if (!att.editor) return 'unbound';
    if (!i.connected || !i.near) return 'moved';
    return 'ok';
  }

  // 「发送后关闭表情面板」：只关闭点击时的那个面板，且它此刻仍打开（open 由 isPanelOpen 同步得出）、
  // 还没因本功能关过
  function shouldClosePanel(ctx, currentAtt, open) {
    var panel = ctx && ctx.panel;
    return Boolean(panel && panel === currentAtt && open === true && !panel.closedBySend);
  }

  // 页面上所有可见的原生表情面板候选（最多 limit 个），附带定位结果，供注入与诊断共用
  function describeEmojiPanels(doc, getStyle, areaRects, limit) {
    var nodes = [];
    try { nodes = Array.prototype.slice.call(doc.querySelectorAll(PANEL_SCROLLER_SEL)); } catch (e) { nodes = []; }
    var out = [];
    for (var i = 0; i < nodes.length && out.length < (limit || 3); i++) {
      var scroller = nodes[i];
      if (!isVisibleNode(scroller, getStyle)) continue;
      var rect = rectOf(scroller);
      var rootInfo = panelRootOf(scroller);
      var popupInfo = rootInfo ? popupOf(rootInfo.node, getStyle) : null;
      out.push({
        scroller: scroller,
        rect: rect,
        root: rootInfo ? rootInfo.node : null,
        rootDepth: rootInfo ? rootInfo.depth : 0,
        popup: popupInfo ? popupInfo.node : null,
        popupDepth: popupInfo ? popupInfo.depth : 0,
        // 只看内容区到外层弹窗（再往上 2 层）之间的节点，避免命中应用外层布局上无关的类名
        reaction: inReactionContext(scroller, rootInfo ? rootInfo.depth + popupInfo.depth + 3 : 8),
        geometry: isChatPanelGeometry(rect, areaRects),
      });
    }
    return out;
  }

  // ---- 原生表情按钮识别

  function closestWithin(node, scope, re, depth) {
    for (var cur = node, i = 0; cur && cur !== scope && i < depth; cur = cur.parentElement, i++) {
      if (re.test(classOf(cur))) return true;
    }
    return false;
  }

  // 聊天输入区里的工具栏按钮：跳过输入框内部、发送/定时发送按钮与嵌套按钮
  function toolbarButtonsOf(scope, editor) {
    if (!scope) return [];
    var all;
    try { all = Array.prototype.slice.call(scope.querySelectorAll(TOOLBAR_BUTTON_SEL)); } catch (e) { return []; }
    var out = [];
    all.forEach(function (n) {
      if (editor && (n === editor || containsNode(editor, n))) return;
      if (closestWithin(n, scope, SEND_BTN_RE, 3)) return;
      if (out.some(function (p) { return containsNode(p, n); })) return;
      out.push(n);
    });
    return out;
  }

  // 按钮本身、外层与子级（class、data-testid、aria-label）是否带表情语义
  function hasEmojiHint(btn) {
    var nodes = [btn, btn.parentElement];
    try { nodes = nodes.concat(Array.prototype.slice.call(btn.querySelectorAll('*'), 0, 20)); } catch (e) { /* ignore */ }
    return nodes.some(function (n) {
      if (!n || n.nodeType !== 1) return false;
      return EMOJI_HINT_RE.test(classOf(n)) || EMOJI_HINT_RE.test(attrOf(n, 'data-testid')) ||
        EMOJI_HINT_RE.test(attrOf(n, 'aria-label'));
    });
  }

  // 图标特征：SVG viewBox 与各图形的几何属性取 FNV 指纹（只存本机，用于下次启动前识别）
  function iconSignature(btn) {
    var svg = btn ? firstSvg(btn) : null;
    if (!svg) return '';
    var shapes = [];
    try { shapes = Array.prototype.slice.call(svg.querySelectorAll(ICON_SHAPE_SEL)); } catch (e) { shapes = []; }
    if (!shapes.length) return '';
    var parts = [attrOf(svg, 'viewBox').trim()];
    shapes.forEach(function (s) {
      parts.push(tagOf(s) + ':' + (attrOf(s, 'd') || attrOf(s, 'points') || attrOf(s, 'r')).replace(/\s+/g, ' ').trim());
    });
    return 'v1:' + fnv1a(parts.join('|')) + ':' + shapes.length;
  }

  /*
   * 在聊天输入区里找原生表情按钮：语义特征恰好命中一个时直接采用；否则用上次「点击后弹出表情面板」
   * 学到的图标指纹匹配，也必须恰好一个。返回 { node, method: 'semantic'|'signature' } 或 null。
   * 不使用 aria-label/title 以外的文本，也不按下标猜测。
   */
  function findEmojiButton(scope, editor, signature) {
    var list = toolbarButtonsOf(scope, editor);
    var hinted = list.filter(hasEmojiHint);
    if (hinted.length === 1) return { node: hinted[0], method: 'semantic' };
    if (signature) {
      var matched = list.filter(function (b) { return iconSignature(b) === signature; });
      if (matched.length === 1) return { node: matched[0], method: 'signature' };
    }
    return null;
  }

  function toggleClass(node, name, on) {
    var list = node && node.classList;
    if (!list) return;
    // 已是目标状态时不写：classList 的写操作即使值不变也会产生 attribute 变更
    if (on && !list.contains(name)) list.add(name);
    else if (!on && list.contains(name)) list.remove(name);
  }

  // 七彩图标（方案 2）与更新红点只通过类名生效，按钮自身的点击行为不受影响
  function setRainbow(btn, on, hasUpdate) {
    toggleClass(btn, RAINBOW_CLASS, Boolean(on));
    toggleClass(btn, UPDATE_CLASS, Boolean(on && hasUpdate));
  }

  // ---- 面板注入与几何

  // 追加 38px 后面板根容器若没有长高（固定高度），需要显式把高度加上
  function needsRootHeight(beforeH, afterH, barH) {
    return afterH - beforeH < (barH || BAR_HEIGHT) - 2;
  }

  // 让弹窗底边保持在注入前的位置（整体向上长高）：返回新的累计上移量（px，负数为上移），限制在 ±76px 内
  function nextShift(shift, currentBottom, anchorBottom) {
    var delta = currentBottom - anchorBottom;
    var next = Math.abs(delta) > 1 ? shift - delta : shift;
    return Math.max(-SHIFT_MAX, Math.min(SHIFT_MAX, Math.round(next)));
  }

  // 覆盖层相对面板根容器的位置：顶栏以下的整个面板（原生内容区与原生底栏都被盖住，原生面板保持挂载）
  function overlayBox(barRect, rootRect) {
    if (!barRect || !rootRect) return null;
    var top = barRect.y + barRect.h - rootRect.y;
    return { left: 0, top: top, width: rootRect.w, height: rootRect.h - top };
  }

  function isOwnTarget(target, owners) {
    return (owners || []).some(function (o) { return o && (o === target || containsNode(o, target)); });
  }

  function px(n) { return Math.round(n) + 'px'; }

  /*
   * 把 StickerHub 顶栏（Emoji / 表情页签）插到面板根容器最前面，覆盖层追加到末尾（绝对定位，盖住顶栏以下）。
   * parts：{ root, popup }；own：{ bar, overlay }；onNativeClick()（可选）：点击面板内任意非 StickerHub 节点
   * （即飞书原生 Tab、原生贴纸等）时回调，用于隐藏覆盖层。返回 attachment，交给 settle / detach。
   */
  function attachToPanel(parts, own, getStyle, onNativeClick) {
    var root = parts.root;
    var popup = parts.popup || root;
    var beforeRoot = rectOf(root) || { h: 0 };
    var beforePopup = rectOf(popup) || { y: 0, h: 0 };
    var cs = computed(root, getStyle);
    var att = {
      root: root,
      popup: popup,
      own: own,
      anchorBottom: beforePopup.y + beforePopup.h,
      shift: 0,
      baseMargin: parseFloat((computed(popup, getStyle) || {}).marginTop) || 0,
      saved: {
        position: root.style.position, height: root.style.height,
        popupHeight: popup.style.height, marginTop: popup.style.marginTop,
      },
      listener: null,
    };
    if (!cs || cs.position === 'static' || !cs.position) root.style.position = 'relative';
    root.insertBefore(own.bar, root.firstChild || null);
    root.appendChild(own.overlay);
    var afterRoot = rectOf(root) || { h: 0 };
    if (needsRootHeight(beforeRoot.h, afterRoot.h, BAR_HEIGHT)) root.style.height = px(beforeRoot.h + BAR_HEIGHT);
    // 外层弹窗是固定高度时同样加高，否则顶栏会被裁掉
    var afterPopup = rectOf(popup) || { h: 0 };
    if (popup !== root && needsRootHeight(beforePopup.h, afterPopup.h, BAR_HEIGHT)) {
      popup.style.height = px(beforePopup.h + BAR_HEIGHT);
    }
    att.listener = function (e) {
      if (!isOwnTarget(e && e.target, [own.bar, own.overlay]) && onNativeClick) onNativeClick(e);
    };
    root.addEventListener('click', att.listener, true); // fx-allow: 飞书面板根容器上的监听，detachFromPanel 移除（卸载时经 fx.onDispose 执行）
    settlePanel(att);
    return att;
  }

  // 校正弹窗位置并对齐覆盖层；弹窗或飞书定位库重排后再次调用即可收敛
  function settlePanel(att) {
    if (!att) return;
    var pr = rectOf(att.popup);
    if (pr) {
      var next = nextShift(att.shift, pr.y + pr.h, att.anchorBottom);
      if (next !== att.shift) {
        att.shift = next;
        att.popup.style.marginTop = px(att.baseMargin + next);
      }
    }
    var box = overlayBox(rectOf(att.own.bar), rectOf(att.root));
    if (box && box.width > 0 && box.height > 0) {
      var st = att.own.overlay.style;
      st.left = px(box.left);
      st.top = px(box.top);
      st.width = px(box.width);
      st.height = px(box.height);
    }
  }

  // 移除 StickerHub 节点并还原改写过的内联样式（弹窗已被卸载时只做移除）
  function detachFromPanel(att) {
    if (!att) return;
    try { att.root.removeEventListener('click', att.listener, true); } catch (e) { /* ignore */ }
    [att.own.bar, att.own.overlay].forEach(function (n) {
      if (n && n.parentElement === att.root) att.root.removeChild(n);
    });
    att.root.style.position = att.saved.position;
    att.root.style.height = att.saved.height;
    if (att.popup !== att.root) att.popup.style.height = att.saved.popupHeight;
    att.popup.style.marginTop = att.saved.marginTop;
  }

  /*
   * 面板此刻是否真的仍打开：同步检查根容器与外层弹窗仍在文档中且可见（有尺寸、未 display:none /
   * visibility:hidden），且 StickerHub 节点仍挂在根容器下。用户关闭面板后到下一帧清理前，
   * 子节点父级关系仍在，不能只看 isAttached。
   */
  function isPanelOpen(att, getStyle) {
    if (!att || !isAttached(att)) return false;
    return [att.root, att.popup].every(function (n) {
      return n && n.isConnected === true && isVisibleNode(n, getStyle);
    });
  }

  function isAttached(att) {
    return Boolean(att && att.own.bar.parentElement === att.root && att.own.overlay.parentElement === att.root);
  }

  /*
   * 飞书原生表情面板底栏（.sticker-set-toolbar）。实机结构（1.8.5 诊断）：
   *   .sticker-store（＋，点了打开表情包商店 / 管理）| .sticker-sets-scroller（页签：😀 小黄脸、❤️ 收藏、各原生包）
   *   | .sticker-setting（齿轮，表情包管理）
   * 页签只在 .sticker-sets-scroller 里认；.sticker-store、.sticker-setting 以及类名像商店 / 设置 / 管理 / 添加的节点
   * 一律排除，永远不点（见 isSafeNativeTab）。找不到 scroller 时返回空数组，不再按结构猜。
   */
  var NATIVE_TOOLBAR_SEL = '.sticker-set-toolbar';
  var NATIVE_TABS_SCROLLER_SEL = '.sticker-sets-scroller';
  var NATIVE_TAB_FORBIDDEN_RE = /(store|setting|manage|market|shop|add|plus|more)/i;
  var NATIVE_TAB_EMOJI = 'emoji';
  var NATIVE_TAB_FAVORITES = 'favorites';
  var NATIVE_TAB_HINTS = {
    add: /(^|[-_\s])(add|plus|upload|store|market|shop)([-_\s]|$)/i,
    favorites: /(custom|favou?rite|collect|heart)/i,
    emoji: /(^|[-_\s])(emoji|smile|face)([-_\s]|$)/i,
  };

  /*
   * 识别 .sticker-sets-scroller 里的页签。tabs：[{ cls: 类名与子节点类名, setId: 组件数据认出的包标识（可为空） }]；
   * setCount：读到的原生包数量（读不到为 -1）。滚动区的顺序固定为：😀 小黄脸、❤️ 收藏、各原生包。
   * 分三步，互不覆盖：
   *   ① 分别收集证据：类名提示（小黄脸 / 收藏各命中哪些页签）、组件数据认出的包页签位置（全部或部分）、页签数与包数；
   *   ② 定候选：有任何位置证据（认出包页签或读到包数）时候选固定为 (0, 1)；完全没有位置证据时，才用两种类名提示
   *      各自唯一命中的位置兜底；
   *   ③ 对候选做一次一致性校验（nativeTabConflict）：任一路证据与候选矛盾就两个都不认，原因写进 reason 直接返回。
   * 返回 { emoji, favorites, method, reason }（下标，认不出为 -1）。
   */
  function nativeTabEvidence(tabs, setCount) {
    var list = Array.isArray(tabs) ? tabs : [];
    var ev = { count: list.length, emoji: [], favorites: [], sets: [], setCount: typeof setCount === 'number' && setCount >= 0 ? setCount : -1 };
    list.forEach(function (t, i) {
      var cls = String((t && t.cls) || '');
      if (NATIVE_TAB_HINTS.emoji.test(cls)) ev.emoji.push(i);
      if (NATIVE_TAB_HINTS.favorites.test(cls)) ev.favorites.push(i);
      if (t && t.setId) ev.sets.push(i);
    });
    return ev;
  }

  // 候选 (emoji, favorites) 与各路证据是否矛盾：矛盾时返回原因，否则返回 ''
  function nativeTabConflict(ev, emoji, favorites) {
    if (emoji === favorites || emoji < 0 || favorites < 0 || emoji >= ev.count || favorites >= ev.count) return 'bad_candidate';
    // 页签数恰好是包数加 2 时，除候选外的页签数就等于包数；认出的包页签又不能落在候选上，所以不会多于包数
    if (ev.setCount !== -1 && ev.count !== ev.setCount + 2) return 'count_mismatch';
    if (ev.sets.indexOf(emoji) !== -1 || ev.sets.indexOf(favorites) !== -1) return 'set_conflict';
    if (ev.emoji.length > 1 || ev.favorites.length > 1) return 'class_ambiguous';
    if (ev.emoji.length && ev.emoji[0] !== emoji) return 'class_conflict';
    if (ev.favorites.length && ev.favorites[0] !== favorites) return 'class_conflict';
    return '';
  }

  function pickNativeTabs(tabs, setCount) {
    var ev = nativeTabEvidence(tabs, setCount);
    var none = function (reason) { return { emoji: -1, favorites: -1, method: 'none', reason: reason }; };
    if (!ev.count) return none('no_tabs');
    var emoji;
    var favorites;
    var method;
    if (ev.sets.length || ev.setCount !== -1) {
      emoji = 0;
      favorites = 1;
      method = ev.sets.length ? 'set_fiber' : 'set_count';
    } else if (ev.emoji.length === 1 && ev.favorites.length === 1) {
      emoji = ev.emoji[0];
      favorites = ev.favorites[0];
      method = 'class';
    } else {
      return none('no_set_data');
    }
    var conflict = nativeTabConflict(ev, emoji, favorites);
    if (conflict) return none(conflict);
    return { emoji: emoji, favorites: favorites, method: method, reason: '' };
  }




  function nativeToolbarItems(panelRoot) {
    var bar = panelRoot && typeof panelRoot.querySelector === 'function' ? panelRoot.querySelector(NATIVE_TOOLBAR_SEL) : null;
    var scroller = bar && typeof bar.querySelector === 'function' ? bar.querySelector(NATIVE_TABS_SCROLLER_SEL) : null;
    if (!scroller) return [];
    // scroller 里可能套了几层只有一个子元素的包装（滚动容器）
    var box = scroller;
    for (var depth = 0; depth < 4; depth++) {
      var kids = elementChildren(box);
      if (kids.length !== 1) break;
      box = kids[0];
    }
    return elementChildren(box).filter(function (n) { return !NATIVE_TAB_FORBIDDEN_RE.test(classOf(n)); });
  }

  /*
   * 点击前的最后一道检查：目标必须在底栏的 .sticker-sets-scroller 里面，且从目标到 scroller 的每一层类名都不像
   * 商店 / 设置 / 管理 / 添加入口。不满足时不点。
   */
  function isSafeNativeTab(node, panelRoot) {
    var bar = panelRoot && typeof panelRoot.querySelector === 'function' ? panelRoot.querySelector(NATIVE_TOOLBAR_SEL) : null;
    var scroller = bar && typeof bar.querySelector === 'function' ? bar.querySelector(NATIVE_TABS_SCROLLER_SEL) : null;
    if (!node || !scroller || node === scroller) return false;
    for (var cur = node, d = 0; cur && d < 12; cur = cur.parentElement || cur.parentNode, d++) {
      if (cur === scroller) return true;
      if (NATIVE_TAB_FORBIDDEN_RE.test(classOf(cur))) return false;
    }
    return false;
  }


  // 诊断：原生底栏的结构摘要（只有类名、尺寸、是否含图片 / SVG，不含文本与地址）
  function describeNativeToolbar(panelRoot) {
    var bar = panelRoot && typeof panelRoot.querySelector === 'function' ? panelRoot.querySelector(NATIVE_TOOLBAR_SEL) : null;
    if (!bar) return { found: false, tabs: [] };
    var tabs = nativeToolbarItems(panelRoot).slice(0, 30).map(function (n) {
      var r = rectOf(n) || { w: 0, h: 0 };
      var has = function (sel) { try { return Boolean(n.querySelector(sel)); } catch (e) { return false; } };
      return { cls: classOf(n), w: r.w, h: r.h, img: has('img'), svg: has('svg'), children: elementChildren(n).length };
    });
    var scroller = null;
    try { scroller = bar.querySelector(NATIVE_TABS_SCROLLER_SEL); } catch (e) { scroller = null; }
    return {
      found: true, scroller: Boolean(scroller), children: elementChildren(bar).slice(0, 10).map(tagCls),
      scrollerChildren: scroller ? elementChildren(scroller).slice(0, 10).map(tagCls) : [], tabs: tabs,
    };
  }

  /*
   * 诊断：原生贴纸格子里图片的呈现方式，原样输出（诊断只上传到自己的后端、由研发小队内部读取）：
   * <img> 的 src / currentSrc / srcset 全文、协议名、是否加载完成与像素尺寸、完整类名、是否用背景图或 canvas 绘制；
   * keyOf（可选）给出格子的图片 key。
   */
  function probeStickerCells(nodes, getStyle, max, keyOf) {
    return Array.prototype.slice.call(nodes || [], 0, max || 5).map(function (cell) {
      var img = null;
      var canvas = false;
      try { img = cell.querySelector('img'); canvas = Boolean(cell.querySelector('canvas')); } catch (e) { img = null; }
      var src = img ? String(img.currentSrc || img.src || '') : '';
      var scheme = !img ? 'no_img' : !src ? 'none' : /^blob:/i.test(src) ? 'blob' : /^https?:/i.test(src) ? 'http' :
        /^data:/i.test(src) ? 'data' : 'other';
      var bg = '';
      try {
        var cs = getStyle ? getStyle(cell) : null;
        bg = cs ? String(cs.backgroundImage || '') : '';
      } catch (e) { bg = ''; }
      var out = {
        cls: classOf(cell), img: Boolean(img), complete: Boolean(img && img.complete),
        loaded: Boolean(img && img.naturalWidth > 0), scheme: scheme, schemeName: imageScheme(src),
        background: /url\(/i.test(bg), canvas: canvas, anim: nativeCellAnimHint(classOf(cell)),
      };
      if (img) {
        out.src = String(img.getAttribute ? img.getAttribute('src') || '' : img.src || '');
        out.currentSrc = String(img.currentSrc || '');
        out.srcset = String(img.srcset || '');
        out.naturalWidth = toInt(img.naturalWidth, 0);
        out.naturalHeight = toInt(img.naturalHeight, 0);
        out.imgCls = classOf(img);
      }
      if (out.background) out.backgroundImage = bg;
      if (typeof keyOf === 'function') {
        try { out.key = keyOf(cell) || ''; } catch (e) { out.key = ''; }
      }
      return out;
    });
  }

  // 诊断用的只读拷贝：原样保留字符串、数组与字段（不截断，总量由上传上限约束）；只读自身数据属性（不触发 getter），
  // 函数记为 '[function]'，循环引用记为 '[cycle]'，超过 8 层记为 '[depth]'
  function plainCopy(value, depth, seen) {
    var d = depth || 0;
    if (value === null || typeof value !== 'object') return typeof value === 'function' ? '[function]' : value;
    var stack = seen || [];
    if (stack.indexOf(value) !== -1) return '[cycle]';
    if (d >= 8) return '[depth]';
    stack.push(value);
    var out;
    if (Array.isArray(value)) {
      out = value.map(function (v) { return plainCopy(v, d + 1, stack); });
    } else {
      out = {};
      var keys;
      try { keys = Object.keys(value); } catch (e) { stack.pop(); return '[unreadable]'; }
      keys.forEach(function (k) { out[k] = plainCopy(dataProp(value, k), d + 1, stack); });
    }
    stack.pop();
    return out;
  }

  // ---- 样式（全部优先引用飞书原生主题变量，带浅色 fallback）

  function panelCss() {
    var stops = RAINBOW_STOPS.join(',');
    return [
      // 顶栏：Emoji / 表情两个页签
      '.shl-bar{display:flex;align-items:center;box-sizing:border-box;width:100%;height:' + BAR_HEIGHT + 'px;',
      'flex:0 0 ' + BAR_HEIGHT + 'px;padding:0 8px;gap:4px;',
      'border-bottom:1px solid var(--line-divider-default,rgba(31,35,41,.15));background:var(--bg-float,#fff);',
      'color:var(--text-title,#1f2329);font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif}',
      '.shl-bar button,.shl-overlay button{border:0;background:transparent;color:inherit;cursor:pointer;',
      'border-radius:6px;font:inherit}',
      '.shl-bar button:hover,.shl-overlay button:hover{background:var(--fill-hover,rgba(31,35,41,.08))}',
      '.shl-bar .shl-mode{height:26px;padding:0 12px;color:var(--text-caption,#646a73)}',
      '.shl-bar .shl-mode.active{color:var(--text-title,#1f2329);font-weight:600;',
      'background:var(--fill-selected,rgba(51,112,255,.15))}',
      '.shl-dot{position:relative}',
      '.shl-dot::after{content:"";position:absolute;top:3px;right:3px;width:6px;height:6px;border-radius:3px;',
      'background:#f54a45}',
      '.shl-overlay{position:absolute;z-index:20;display:none;flex-direction:column;box-sizing:border-box;',
      'overflow:hidden;background:var(--bg-float,#fff);color:var(--text-title,#1f2329);',
      'font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif}',
      '.shl-overlay.open{display:flex}',
      '.shl-overlay .shl-search{display:none;flex:0 0 auto;gap:6px;align-items:center;padding:6px 8px 2px}',
      '.shl-overlay .shl-search.open{display:flex}',
      '.shl-overlay input{box-sizing:border-box;padding:4px 8px;border-radius:6px;color:inherit;',
      'border:1px solid var(--line-border-component,rgba(31,35,41,.15));',
      'background:var(--udtoken-component-outlined-bg,transparent)}',
      '.shl-overlay input::placeholder{color:var(--text-placeholder,#8f959e)}',
      '.shl-overlay .shl-search input{flex:1;min-width:0;height:28px}',
      '.shl-overlay .shl-content{flex:1;min-height:0;overflow-y:auto;position:relative}',
      // 滚动流：按需渲染的行（绝对定位），分区标题 + 5 列格子
      '.shl-overlay .shl-vlist{position:relative;width:100%}',
      '.shl-overlay .shl-row-h{position:absolute;left:0;right:0;display:flex;align-items:flex-end;gap:6px;',
      'box-sizing:border-box;padding:0 12px 4px;font-size:12px;color:var(--text-caption,#646a73)}',
      '.shl-overlay .shl-row-h .shl-sec-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;',
      'white-space:nowrap;font-weight:600}',
      '.shl-overlay .shl-row-h .shl-sec-count{flex:0 0 auto}',
      '.shl-overlay .shl-row-c{position:absolute;left:0;right:0;display:grid;box-sizing:border-box;',
      'grid-template-columns:repeat(' + GRID_COLUMNS + ',1fr);gap:4px;padding:2px 8px}',
      // Emoji 页每行 EMOJI_COLUMNS 格（与 layoutRows 的列数一致），否则一行 8 格会在 5 列网格里折成 5 + 3 两行
      '.shl-overlay .shl-row-c.shl-row-emoji{grid-template-columns:repeat(' + EMOJI_COLUMNS + ',1fr);gap:0}',
      '.shl-overlay .shl-row-e{position:absolute;left:0;right:0;box-sizing:border-box;padding:6px 12px;',
      'white-space:pre-wrap;color:var(--text-caption,#646a73);font-size:12px}',
      '.shl-overlay .shl-cell{padding:4px;position:relative;min-width:0;min-height:0}',
      '.shl-overlay .shl-cell img{width:100%;height:100%;object-fit:contain}',
      '.shl-overlay .shl-cell.shl-emoji{padding:0;display:flex;align-items:center;justify-content:center}',
      '.shl-overlay .shl-cell.shl-emoji img{width:' + EMOJI_ICON_PX + 'px;height:' + EMOJI_ICON_PX + 'px}',
      '.shl-overlay .shl-add{font-size:24px;color:var(--text-caption,#646a73);',
      'box-shadow:inset 0 0 0 1px var(--line-border-card,rgba(31,35,41,.15))}',
      '.shl-overlay .shl-cell .shl-ph{display:flex;flex-direction:column;align-items:center;justify-content:center;',
      'width:100%;height:100%;font-size:22px;line-height:1.1;color:var(--text-caption,#646a73)}',
      '.shl-overlay .shl-cell .shl-ph-text{font-size:10px;margin-top:2px}',
      // 底栏：⚙ | 🕘 ❤️ 同步包封面 飞书原生包封面（横向滚动）
      '.shl-overlay .shl-nav{display:flex;align-items:center;flex:0 0 ' + BAR_HEIGHT + 'px;height:' + BAR_HEIGHT + 'px;',
      'box-sizing:border-box;padding:0 6px;gap:2px;border-top:1px solid var(--line-divider-default,rgba(31,35,41,.15))}',
      '.shl-overlay .shl-nav-tabs{flex:1;min-width:0;display:flex;align-items:center;gap:2px;overflow-x:auto;',
      'overflow-y:hidden;scrollbar-width:none}',
      '.shl-overlay .shl-nav-tabs::-webkit-scrollbar{display:none}',
      '.shl-overlay .shl-nav-sep{flex:0 0 1px;height:20px;margin:0 4px;',
      'background:var(--line-divider-default,rgba(31,35,41,.15))}',
      '.shl-overlay .shl-navbtn{flex:0 0 auto;width:30px;height:30px;padding:0;display:flex;align-items:center;',
      'justify-content:center;font-size:16px;color:var(--icon-n2,#646a73)}',
      '.shl-overlay .shl-navbtn img{width:24px;height:24px;object-fit:contain}',
      '.shl-overlay .shl-navbtn span{font-size:11px;color:var(--text-caption,#646a73)}',
      '.shl-overlay .shl-navbtn.active{background:var(--fill-selected,rgba(51,112,255,.15))}',
      // 右键菜单
      '.shl-overlay .shl-menu{position:absolute;z-index:30;min-width:140px;padding:4px;border-radius:8px;',
      'background:var(--bg-float,#fff);box-shadow:var(--shadow-s4-down,0 4px 12px rgba(0,0,0,.18));',
      'border:1px solid var(--line-border-card,rgba(31,35,41,.15))}',
      '.shl-overlay .shl-menu button{display:block;width:100%;text-align:left;padding:5px 10px}',
      '.shl-overlay .shl-menu .danger{color:var(--function-danger-500,#f54a45)}',
      '.shl-overlay .shl-back{align-self:flex-start;padding:2px 8px!important}',
      '.shl-overlay .shl-msg{padding:8px 12px;grid-column:1/-1;white-space:pre-wrap;color:var(--text-caption,#646a73)}',
      '.shl-overlay .shl-update{display:flex;gap:6px;align-items:center;flex:0 0 auto;padding:4px 8px;',
      'background:var(--fill-selected,rgba(51,112,255,.1));',
      'border-bottom:1px solid var(--line-divider-default,rgba(31,35,41,.15))}',
      '.shl-overlay .shl-update span{flex:1}',
      '.shl-overlay .shl-settings{padding:10px 12px;display:flex;flex-direction:column;gap:8px}',
      '.shl-overlay .shl-settings code{user-select:all;word-break:break-all;padding:2px 4px;',
      'background:var(--bg-filler,rgba(31,35,41,.05))}',
      '.shl-overlay .shl-primary{background:var(--primary-pri-500,#3370ff)!important;color:#fff!important;',
      'padding:5px 10px!important}',
      '.shl-overlay button:disabled{opacity:.6;cursor:default}',
      '.shl-overlay .shl-section{font-weight:600;margin-top:6px;padding-top:10px;',
      'border-top:1px solid var(--line-divider-default,rgba(31,35,41,.15))}',
      '.shl-overlay .shl-hint{color:var(--text-caption,#646a73)}',
      '.shl-overlay .shl-row{display:flex;gap:6px;flex-wrap:wrap}',
      '.shl-overlay .shl-login{display:flex;flex-direction:column;gap:6px}',
      '.shl-overlay .shl-user-code{font:600 20px/1.3 ui-monospace,Menlo,monospace;letter-spacing:.12em;user-select:all}',
      '.shl-overlay .shl-error{color:var(--function-danger-500,#f54a45)}',
      '.shl-overlay .shl-console summary{cursor:pointer;color:var(--text-caption,#646a73)}',
      '.shl-overlay .shl-console[open]{display:flex;flex-direction:column;gap:6px}',
      '.shl-overlay .shl-console-in,.shl-overlay .shl-console-out{width:100%;box-sizing:border-box;padding:6px;',
      'border-radius:6px;border:1px solid var(--line-border-component,rgba(31,35,41,.15));background:transparent;',
      'color:inherit;font:11px/1.4 ui-monospace,Menlo,monospace}',
      '.shl-overlay .shl-console-in{min-height:90px;resize:vertical}',
      '.shl-overlay .shl-console-out{margin:0;min-height:40px;max-height:220px;overflow:auto;white-space:pre-wrap;',
      'word-break:break-all;user-select:text}',
      '.shl-overlay .shl-link-btn{padding:1px 6px;border-radius:6px;color:inherit;text-decoration:none;',
      'background:var(--fill-hover,rgba(31,35,41,.08))}',
      '.shl-overlay .shl-diag-out{width:100%;box-sizing:border-box;min-height:120px;padding:6px;border-radius:6px;',
      'border:1px solid var(--line-border-component,rgba(31,35,41,.15));background:transparent;color:inherit;',
      'font:11px/1.4 ui-monospace,Menlo,monospace}',
      '#shl-toast{position:fixed;z-index:2147483002;left:50%;bottom:96px;transform:translateX(-50%);max-width:420px;',
      'background:rgba(31,35,41,.92);color:#fff;padding:8px 14px;border-radius:8px;font-size:13px;display:none;',
      'box-shadow:var(--shadow-s4-down,0 4px 12px rgba(0,0,0,.18))}',
      // 方案 2：七彩线性描边（图标图形改用渐变填充）+ 极淡半透明柔光七彩微底
      '.' + RAINBOW_CLASS + '{position:relative}',
      '.' + RAINBOW_CLASS + '::before{content:"";position:absolute;inset:1px;border-radius:6px;pointer-events:none;',
      'background:linear-gradient(135deg,' + stops + ');opacity:.16;filter:blur(1.5px)}',
      '.' + RAINBOW_CLASS + ' svg{position:relative;z-index:1}',
      '.' + RAINBOW_CLASS + ' svg path,.' + RAINBOW_CLASS + ' svg circle,.' + RAINBOW_CLASS + ' svg rect,',
      '.' + RAINBOW_CLASS + ' svg ellipse,.' + RAINBOW_CLASS + ' svg polygon{fill:url(#' + RAINBOW_ID + ')!important}',
      '.' + RAINBOW_CLASS + '.' + UPDATE_CLASS + '::after{content:"";position:absolute;top:1px;right:1px;z-index:2;',
      'width:7px;height:7px;border-radius:4px;background:#f54a45;pointer-events:none;',
      'box-shadow:0 0 0 1.5px var(--bg-body,#fff)}',
    ].join('');
  }

  // 诊断：原生表情面板候选的定位结果与外层容器摘要
  function summarizeEmojiPanels(doc, getStyle, areaRects) {
    return describeEmojiPanels(doc, getStyle, areaRects, 3).map(function (c) {
      return {
        rect: c.rect,
        rootDepth: c.rootDepth,
        popupDepth: c.popupDepth,
        reaction: c.reaction,
        chatGeometry: c.geometry,
        root: c.root ? summarizeNode(c.root, getStyle) : null,
        popup: c.popup && c.popup !== c.root ? summarizeNode(c.popup, getStyle) : null,
        ancestors: ancestorChain(c.scroller, getStyle, 8),
      };
    });
  }



  // ---------------------------------------------------------------- effects（副作用登记器与卸载约定）
  /*
   * 卸载约定：UI 的全部副作用（页面级事件监听、observer、定时器、动画帧、插入 document 的节点与样式、
   * 网络请求）只经 createEffects 创建并登记，dispose() 按登记表全部撤销，页面恢复到未注入的状态。
   * tests/lark_sidebar/effects_lint.test.cjs 静态扫描本文件：登记器实现（fx-registry:begin / end 之间）
   * 以外直接出现这些调用即判失败；确有必要的例外在同一行写 `fx-allow: 原因` 放行，检查会报出例外数量。
   * dispose() 之后：所有登记入口变为空操作；进行中的请求被中止，且经登记器返回的 Promise 不再结算，
   * 旧版本的异步回调不会在卸载后改写页面。
   */
  // fx-registry:begin
  function createEffects(win) {
    var disposed = false;
    var timers = []; // { kind: 'timeout' | 'interval' | 'frame', id }
    var listeners = []; // { target, type, fn, capture }
    var observers = [];
    var nodes = [];
    var requests = []; // AbortController（不支持中止时为占位对象）
    var cleanups = [];
    var holds = 0;

    function drop(list, item) {
      var i = list.indexOf(item);
      if (i !== -1) list.splice(i, 1);
    }

    function cancelTimer(rec) {
      try {
        if (rec.kind === 'interval') win.clearInterval(rec.id);
        else if (rec.kind === 'frame') win.cancelAnimationFrame(rec.id);
        else win.clearTimeout(rec.id);
      } catch (e) { /* ignore */ }
    }

    // 卸载后 Promise 不再结算：旧版本的 then / catch 不会在新版本运行时执行
    function guard(promise) {
      return new Promise(function (resolve, reject) {
        Promise.resolve(promise).then(function (v) { if (!disposed) resolve(v); }, function (e) { if (!disposed) reject(e); });
      });
    }

    /*
     * 响应头到达后请求仍保持登记（可中止）：正文读取结束才移除。调用方在同一轮事件循环内没有读取正文
     * （如只看状态码）时，下一轮移除。正文读取方法同样经 guard，卸载后不再结算。
     */
    function wrapResponse(resp, done) {
      var reading = false;
      var out = {
        ok: resp.ok, status: resp.status, statusText: resp.statusText, headers: resp.headers,
        url: resp.url, redirected: resp.redirected, type: resp.type,
      };
      ['json', 'text', 'blob', 'arrayBuffer'].forEach(function (m) {
        out[m] = function () {
          reading = true;
          var r;
          try { r = Promise.resolve(resp[m]()); } catch (e) { r = Promise.reject(e); }
          r.then(done, done);
          return guard(r);
        };
      });
      var rec = { kind: 'timeout', id: null };
      rec.id = win.setTimeout(function () {
        drop(timers, rec);
        if (!reading) done();
      }, 0);
      timers.push(rec);
      return out;
    }

    function captureOf(opts) {
      return Boolean(opts === true || (opts && typeof opts === 'object' && opts.capture));
    }

    return {
      isDisposed: function () { return disposed; },

      timeout: function (fn, ms) {
        if (disposed) return null;
        var rec = { kind: 'timeout', id: null };
        rec.id = win.setTimeout(function () {
          drop(timers, rec);
          if (!disposed) fn();
        }, ms);
        timers.push(rec);
        return rec;
      },

      interval: function (fn, ms) {
        if (disposed) return null;
        var rec = { kind: 'interval', id: null };
        rec.id = win.setInterval(function () { if (!disposed) fn(); }, ms);
        timers.push(rec);
        return rec;
      },

      frame: function (fn) {
        if (disposed) return null;
        var rec = { kind: 'frame', id: null };
        rec.id = win.requestAnimationFrame(function (t) {
          drop(timers, rec);
          if (!disposed) fn(t);
        });
        timers.push(rec);
        return rec;
      },

      // 取消 timeout / interval / frame 返回的句柄；句柄为空或已结束时忽略
      clear: function (rec) {
        if (!rec || timers.indexOf(rec) === -1) return;
        drop(timers, rec);
        cancelTimer(rec);
      },

      // 页面级（document / window / 飞书原生节点）事件监听；返回单独移除的函数
      listen: function (target, type, fn, opts) {
        if (disposed || !target) return function () {};
        var rec = { target: target, type: type, fn: fn, capture: captureOf(opts) };
        target.addEventListener(type, fn, opts);
        listeners.push(rec);
        return function () {
          if (listeners.indexOf(rec) === -1) return;
          drop(listeners, rec);
          try { target.removeEventListener(type, fn, rec.capture); } catch (e) { /* ignore */ }
        };
      },

      observe: function (Ctor, callback, target, options) {
        if (disposed) return null;
        var obs = new Ctor(callback);
        observers.push(obs);
        obs.observe(target, options);
        return obs;
      },

      // 把节点插入页面容器（document.head / body 等），卸载时移除
      mount: function (parent, node) {
        if (disposed) return node;
        nodes.push(node);
        parent.appendChild(node);
        return node;
      },

      // 可中止的请求：卸载时中止（含正文读取阶段）并丢弃结果
      fetch: function (url, init) {
        if (disposed) return new Promise(function () {});
        var ctrl = typeof win.AbortController === 'function' ? new win.AbortController() : { abort: function () {} };
        var opts = {};
        Object.keys(init || {}).forEach(function (k) { opts[k] = init[k]; });
        if (ctrl.signal) opts.signal = ctrl.signal;
        requests.push(ctrl);
        var done = function () { drop(requests, ctrl); };
        var p;
        try { p = Promise.resolve(win.fetch(url, opts)); } catch (e) { p = Promise.reject(e); }
        return guard(p.then(function (resp) {
          if (disposed) return resp;
          return wrapResponse(resp, done);
        }, function (e) {
          done();
          throw e;
        }));
      },

      // 登记进行中的操作（发送、上传、复制图片）：busy() 为 true 时不切换版本
      hold: function (promise) {
        holds++;
        var release = function () { holds--; };
        Promise.resolve(promise).then(release, release);
        return guard(promise);
      },

      busy: function () { return holds > 0; },

      // 卸载时执行的还原步骤（如还原改写过的飞书原生节点），按登记的逆序最先执行
      onDispose: function (fn) {
        if (!disposed) cleanups.push(fn);
      },

      counts: function () {
        return {
          timers: timers.length, listeners: listeners.length, observers: observers.length,
          nodes: nodes.length, requests: requests.length, cleanups: cleanups.length,
        };
      },

      dispose: function () {
        if (disposed) return;
        disposed = true;
        cleanups.splice(0).reverse().forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
        timers.splice(0).forEach(cancelTimer);
        listeners.splice(0).forEach(function (l) {
          try { l.target.removeEventListener(l.type, l.fn, l.capture); } catch (e) { /* ignore */ }
        });
        observers.splice(0).forEach(function (o) { try { o.disconnect(); } catch (e) { /* ignore */ } });
        requests.splice(0).forEach(function (c) { try { c.abort(); } catch (e) { /* ignore */ } });
        nodes.splice(0).forEach(function (n) {
          var parent = n && (n.parentNode || n.parentElement);
          try { if (parent) parent.removeChild(n); } catch (e) { /* ignore */ }
        });
      },
    };
  }
  // fx-registry:end

  // 运行中切换版本的时机：返回空串表示可以切换，否则返回阻塞原因
  function hotSwapBlocker(s) {
    if (!s || s.disposed) return 'disposed';
    if (s.panelOpen) return 'panel_open';
    if (s.sending) return 'sending';
    if (s.hotBusy) return 'hot_busy';
    if (s.diagBusy) return 'diag_busy';
    if (s.loginBusy) return 'login_busy';
    if (s.recentBusy) return 'recent_busy';
    return '';
  }

  // 运行中应切换到的缓存版本：与内置 Loader 启动时的选择一致（hotCandidate），且不是当前运行的版本
  function hotSwapTarget(store, opts) {
    var pick = hotCandidate(store, opts);
    if (!pick.entry || pick.entry.version === opts.running) return null;
    return pick.entry;
  }

  // ---------------------------------------------------------------- hot update（热更新）

  var STORAGE_KEYS = { settings: 'stickerhub_lark_settings', hot: 'stickerhub_lark_hot' };
  var HOT_META_PATH = '/api/lark-sidebar/hot';
  var HOT_SCRIPT_PATH = '/api/lark-sidebar/sidebar.js';
  // 注入块上限 640 KiB，远程脚本同样不应超过
  var HOT_SCRIPT_MAX_BYTES = 640 * 1024;
  var HOT_VERSION_LINE_RE = /^var STICKERHUB_LARK_VERSION = '(\d+\.\d+\.\d+)';$/m;
  var HOT_PROTOCOL_LINE_RE = /^var STICKERHUB_LARK_HOT_PROTOCOL = (\d+);$/m;

  // 热更新开关：注入时 --no-hot-update 写入的配置优先；侧边栏设置未显式保存时默认开启
  function hotUpdateEnabled(settings, config) {
    if (config && typeof config === 'object' && config.hotUpdate === false) return false;
    var v = settings && typeof settings === 'object' ? settings.hotUpdate : undefined;
    return typeof v === 'boolean' ? v : true;
  }

  // 元信息与脚本只从本机配置的后端固定路径获取
  function hotMetaUrl(server) {
    var srv = normalizeServer(server);
    return srv ? srv + HOT_META_PATH : '';
  }

  function hotScriptUrl(server, version) {
    var srv = normalizeServer(server);
    return srv && VERSION_RE.test(String(version || '')) ? srv + HOT_SCRIPT_PATH + '?v=' + version : '';
  }

  // 整理 /api/lark-sidebar/hot 的响应：{ protocol, version, size }；其他字段（含任何 URL）一律忽略
  function parseHotMeta(json) {
    if (!json || typeof json !== 'object') throw new Error('热更新元信息格式无效');
    var version = typeof json.version === 'string' ? json.version : '';
    if (!VERSION_RE.test(version)) throw new Error('热更新元信息版本号无效');
    var size = json.size;
    if (typeof size !== 'number' || Math.floor(size) !== size || size <= 0 || size > HOT_SCRIPT_MAX_BYTES) {
      throw new Error('热更新元信息脚本大小无效');
    }
    var protocol = typeof json.protocol === 'number' && Math.floor(json.protocol) === json.protocol ? json.protocol : 0;
    return { protocol: protocol, version: version, size: size };
  }

  // 后台检查的下一步：'download' 需要下载；其余为不下载的原因
  function planHotUpdate(meta, store, server, bundledVersion, protocol) {
    if (!meta || meta.protocol !== protocol) return 'protocol';
    if (!isNewerVersion(meta.version, bundledVersion)) return 'not_newer';
    var srv = normalizeServer(server);
    var failed = store && typeof store === 'object' ? store.failed : null;
    if (failed && failed.version === meta.version && store.server === srv) return 'failed_before';
    if (store && store.server === srv && store.version === meta.version && typeof store.source === 'string') {
      return 'cached';
    }
    return 'download';
  }

  // UTF-8 字节数（与后端按字节计的 size 对齐）
  function utf8Length(text) {
    var n = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length) { n += 4; i++; } else n += 3;
    }
    return n;
  }

  // 校验下载的脚本与元信息一致（防截断与缓存错位）；通过返回空串，否则返回原因码
  function validateHotScript(source, meta, protocol) {
    if (typeof source !== 'string' || !source) return 'empty';
    if (utf8Length(source) !== meta.size) return 'size_mismatch';
    var v = HOT_VERSION_LINE_RE.exec(source);
    if (!v || v[1] !== meta.version) return 'version_mismatch';
    var p = HOT_PROTOCOL_LINE_RE.exec(source);
    if (!p || parseInt(p[1], 10) !== protocol) return 'protocol_mismatch';
    return '';
  }

  function hotStoreEntry(server, meta, source, protocol, nowMs) {
    return {
      server: normalizeServer(server),
      version: meta.version,
      protocol: protocol,
      size: meta.size,
      fetchedAt: nowMs,
      source: source,
    };
  }

  // 执行失败的版本：丢弃脚本正文，只记录版本与原因，直到后端提供另一个版本才会再次下载
  function markHotFailed(store, reason, nowMs) {
    return {
      server: store && store.server ? store.server : '',
      failed: { version: store && store.version ? String(store.version) : '', reason: String(reason || ''), at: nowMs },
    };
  }

  // 启动时选择要执行的缓存版本：返回 { entry } 或 { reason }
  function hotCandidate(store, opts) {
    if (!opts.enabled) return { reason: 'disabled' };
    if (!store || typeof store !== 'object' || typeof store.source !== 'string' || !store.source) {
      return { reason: store && store.failed ? 'failed_before' : 'no_cache' };
    }
    var srv = normalizeServer(opts.server);
    if (!srv || store.server !== srv) return { reason: 'server_changed' };
    if (store.protocol !== opts.protocol) return { reason: 'protocol' };
    if (!isNewerVersion(store.version, opts.bundledVersion)) return { reason: 'not_newer' };
    return { entry: store };
  }

  /*
   * 执行远程脚本但不启动：脚本末尾的 stickerhubLarkMain 发现 win.__STICKERHUB_LARK_HOT__.pending 时
   * 只导出 { protocol, version, boot }。形参 module 遮蔽渲染层可能存在的 CommonJS 全局，
   * 避免远程脚本走单测导出分支。
   */
  function evaluateHotScript(source, win, doc) {
    var slot = { pending: true, exported: null };
    var had = Object.prototype.hasOwnProperty.call(win, '__STICKERHUB_LARK_HOT__');
    var prev = win.__STICKERHUB_LARK_HOT__;
    win.__STICKERHUB_LARK_HOT__ = slot;
    try {
      // eslint-disable-next-line no-new-func
      new Function('module', 'window', 'document', source)(undefined, win, doc);
    } finally {
      if (had) win.__STICKERHUB_LARK_HOT__ = prev;
      else delete win.__STICKERHUB_LARK_HOT__;
    }
    var exp = slot.exported;
    if (!exp || typeof exp.boot !== 'function') throw new Error('热更新脚本未按约定导出启动入口');
    return exp;
  }

  /*
   * 保存侧边栏设置：写入失败（如 localStorage 已满）时先删除已下载的热更新脚本腾出空间再重试一次。
   * 返回 { ok, clearedHot }；ok 为 false 时调用方不得把新设置当作已生效。
   */
  function persistSettings(storage, settings) {
    var text = JSON.stringify(settings);
    try {
      storage.setItem(STORAGE_KEYS.settings, text);
      return { ok: true, clearedHot: false };
    } catch (e) { /* 继续尝试腾出空间 */ }
    var hadHot = false;
    try {
      hadHot = storage.getItem(STORAGE_KEYS.hot) != null;
      if (hadHot) storage.removeItem(STORAGE_KEYS.hot);
    } catch (e) { hadHot = false; }
    if (!hadHot) return { ok: false, clearedHot: false };
    try {
      storage.setItem(STORAGE_KEYS.settings, text);
      return { ok: true, clearedHot: true };
    } catch (e) { return { ok: false, clearedHot: true }; }
  }

  // 后台下载完成后的界面刷新方式：设置页只刷新热更新区域（保留未保存的输入），其他视图整体重绘
  function hotRefreshMode(view) {
    return view === 'settings' ? 'hot_only' : 'render';
  }

  // 设置页与诊断用的热更新状态文案
  function hotStatusText(loader) {
    var info = loader || {};
    var text;
    if (info.source === 'remote') text = '当前运行热更新版本 v' + info.running + '（内置 v' + info.bundled + '）';
    else if (info.source === 'fallback') text = '热更新版本执行失败，已回退内置版本 v' + info.bundled;
    else text = '当前运行内置版本 v' + (info.bundled || '');
    // 运行中切换失败：失败的版本已标记，不再重试，继续运行切换前的版本
    if (info.swapFailed) text += '；v' + info.swapFailed + ' 切换失败，继续运行当前版本';
    return text;
  }

  return {
    BAR_HEIGHT: BAR_HEIGHT,
    GRID_COLUMNS: GRID_COLUMNS,
    PANEL_SCROLLER_SEL: PANEL_SCROLLER_SEL,
    CHAT_AREA_SEL: CHAT_AREA_SEL,
    RAINBOW_ID: RAINBOW_ID,
    RAINBOW_STOPS: RAINBOW_STOPS,
    RAINBOW_CLASS: RAINBOW_CLASS,
    UPDATE_CLASS: UPDATE_CLASS,
    rectOf: rectOf,
    panelRootOf: panelRootOf,
    popupOf: popupOf,
    inReactionContext: inReactionContext,
    isChatPanelGeometry: isChatPanelGeometry,
    classifyPanel: classifyPanel,
    bindPanelEditor: bindPanelEditor,
    sendTargetStatus: sendTargetStatus,
    shouldClosePanel: shouldClosePanel,
    describeEmojiPanels: describeEmojiPanels,
    summarizeEmojiPanels: summarizeEmojiPanels,
    toolbarButtonsOf: toolbarButtonsOf,
    hasEmojiHint: hasEmojiHint,
    iconSignature: iconSignature,
    findEmojiButton: findEmojiButton,
    setRainbow: setRainbow,
    needsRootHeight: needsRootHeight,
    nextShift: nextShift,
    overlayBox: overlayBox,
    isOwnTarget: isOwnTarget,
    classOf: classOf,
    attachToPanel: attachToPanel,
    settlePanel: settlePanel,
    detachFromPanel: detachFromPanel,
    isAttached: isAttached,
    nativeToolbarItems: nativeToolbarItems,
    isSafeNativeTab: isSafeNativeTab,
    probeStickerCells: probeStickerCells,
    gifDataProbe: gifDataProbe,
    plainCopy: plainCopy,
    describeNativeToolbar: describeNativeToolbar,
    NATIVE_TAB_EMOJI: NATIVE_TAB_EMOJI,
    NATIVE_TAB_FAVORITES: NATIVE_TAB_FAVORITES,
    isPanelOpen: isPanelOpen,
    panelCss: panelCss,
    collectDiagnostics: collectDiagnostics,
    formatConsoleValue: formatConsoleValue,
    compileConsoleCode: compileConsoleCode,
    createConsoleRunner: createConsoleRunner,
    buildConsoleView: buildConsoleView,
    CONSOLE_CSP_HINT: CONSOLE_CSP_HINT,
    CONSOLE_MAX_LINES: CONSOLE_MAX_LINES,
    CONSOLE_LINE_MAX: CONSOLE_LINE_MAX,
    nativeStickerLookup: nativeStickerLookup,
    nativeCellOf: nativeCellOf,
    nativeThumbnail: nativeThumbnail,
    nativeImageSources: nativeImageSources,
    acceptNativeImage: acceptNativeImage,
    nativeImageEvictions: nativeImageEvictions,
    nativeCaptureSrc: nativeCaptureSrc,
    imageScheme: imageScheme,
    learnableScheme: learnableScheme,
    learnImageScheme: learnImageScheme,
    isAnimatedImage: isAnimatedImage,
    pickNativeOverlay: pickNativeOverlay,
    shouldReplaceBorrowed: shouldReplaceBorrowed,
    nativeCellAnimHint: nativeCellAnimHint,
    chatCellKey: chatCellKey,
    nativeSourceChain: nativeSourceChain,
    createUrlPool: createUrlPool,
    NATIVE_IMAGE_CACHE_MAX: NATIVE_IMAGE_CACHE_MAX,
    NATIVE_IMAGE_MAX: NATIVE_IMAGE_MAX,
    NATIVE_THUMB_STEPS: NATIVE_THUMB_STEPS,
    safeThumb: safeThumb,
    dataUrlToBlob: dataUrlToBlob,
    resolveNativeRecord: resolveNativeRecord,
    NATIVE_PENDING_MS: NATIVE_PENDING_MS,
    probeNativeStickers: probeNativeStickers,
    summarizeFiber: summarizeFiber,
    imageKeyLocations: imageKeyLocations,
    matchNativeCell: matchNativeCell,
    summarizeNativeClick: summarizeNativeClick,
    runRuntimeProbe: runRuntimeProbe,
    probeNativeCapabilities: probeNativeCapabilities,
    reactRootsOf: reactRootsOf,
    classifyFnName: classifyFnName,
    classifyCommand: classifyCommand,
    redactText: redactText,
    redactValue: redactValue,
    buildDiagnosticUpload: buildDiagnosticUpload,
    diagnosticsUrl: diagnosticsUrl,
    parseDiagnosticUpload: parseDiagnosticUpload,
    parseDiagnosticList: parseDiagnosticList,
    summarizeConsole: summarizeConsole,
    DIAG_UPLOAD_SECTIONS: DIAG_UPLOAD_SECTIONS,
    DIAG_UPLOAD_MAX: DIAG_UPLOAD_MAX,
    probeLocalStorage: probeLocalStorage,
    probeExternalApis: probeExternalApis,
    externalTestUrl: externalTestUrl,
    windowOpenOutcome: windowOpenOutcome,
    DIAG_NATIVE_CELL_SELECTORS: DIAG_NATIVE_CELL_SELECTORS,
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
    isHttpUrl: isHttpUrl,
    parseSyncResponse: parseSyncResponse,
    latestSidebarVersion: latestSidebarVersion,
    compareVersions: compareVersions,
    isNewerVersion: isNewerVersion,
    updateCommand: updateCommand,
    isCacheStale: isCacheStale,
    configFingerprint: configFingerprint,
    packsForConfig: packsForConfig,
    shouldApplySync: shouldApplySync,
    searchItems: searchItems,
    emojiPinyin: emojiPinyin,
    normalizeEmojiQuery: normalizeEmojiQuery,
    emojiMatchRank: emojiMatchRank,
    searchEmojis: searchEmojis,
    EMOJI_COLUMNS: EMOJI_COLUMNS,
    EMOJI_ICON_PX: EMOJI_ICON_PX,
    EMOJI_ROW_PX: EMOJI_ROW_PX,
    EMOJI_RESOURCE_BATCH: EMOJI_RESOURCE_BATCH,
    emojiResourceKeys: emojiResourceKeys,
    batchKeys: batchKeys,
    EMOJI_RECENT_CODEC: EMOJI_RECENT_CODEC,
    GET_EMOJIS_CMD: GET_EMOJIS_CMD,
    emojiRecord: emojiRecord,
    nativeEmojiSet: nativeEmojiSet,
    nativeEmojiFromSdk: nativeEmojiFromSdk,
    restoreNativeEmojiSet: restoreNativeEmojiSet,
    findNativeEmojiData: findNativeEmojiData,
    nativeEmojiSrc: nativeEmojiSrc,
    emojiMediaUrl: emojiMediaUrl,
    parseEmojiPacks: parseEmojiPacks,
    buildEmojiSections: buildEmojiSections,
    insertEmoji: insertEmoji,
    describeEmojiNodes: describeEmojiNodes,
    recentId: recentId,
    recentEntryId: recentEntryId,
    nativeRecent: nativeRecent,
    resolveRecent: resolveRecent,
    migrateRecentStore: migrateRecentStore,
    recentView: recentView,
    recordRecentOp: recordRecentOp,
    recentOpsToSend: recentOpsToSend,
    recentRequestBody: recentRequestBody,
    parseRecentResponse: parseRecentResponse,
    applyRecentResponse: applyRecentResponse,
    dropRecentList: dropRecentList,
    recentHeldCount: recentHeldCount,
    recentSyncUrl: recentSyncUrl,
    RECENT_SYNC_BYTES: RECENT_SYNC_BYTES,
    createRecentSync: createRecentSync,
    closeAfterSendEnabled: closeAfterSendEnabled,
    validPackUseId: validPackUseId,
    mergePackUses: mergePackUses,
    packUseView: packUseView,
    PACK_USE_MAX: PACK_USE_MAX,
    RECENT_SHOW: RECENT_SHOW,
    nativeImageInput: nativeImageInput,
    nativeStickerEntry: nativeStickerEntry,
    favoriteEntries: favoriteEntries,
    FAVORITES_CHANGE_ACTION: FAVORITES_CHANGE_ACTION,
    SELECTABLE_CLASS: SELECTABLE_CLASS,
    favoritesFromAction: favoritesFromAction,
    findStores: findStores,
    hookStoreDispatch: hookStoreDispatch,
    findFavoritesOwner: findFavoritesOwner,
    pickFavoriteTarget: pickFavoriteTarget,
    favoriteListHas: favoriteListHas,
    deleteNativeFavorite: deleteNativeFavorite,
    FAVORITE_DELETE_REASONS: FAVORITE_DELETE_REASONS,
    NATIVE_ADD_FAVORITE_SEL: NATIVE_ADD_FAVORITE_SEL,
    findNativeAddButton: findNativeAddButton,
    nativeStickerSets: nativeStickerSets,
    findNativeStickerData: findNativeStickerData,
    nativeDataFromTree: nativeDataFromTree,
    hostPathOf: hostPathOf,
    flowHeight: flowHeight,
    orderByUse: orderByUse,
    packTouchOf: packTouchOf,
    buildSections: buildSections,
    withLiveNativeImages: withLiveNativeImages,
    layoutRows: layoutRows,
    visibleRows: visibleRows,
    sectionAt: sectionAt,
    contextMenuItems: contextMenuItems,
    panelTabOf: panelTabOf,
    summarizePanelData: summarizePanelData,
    summarizeCellResults: summarizeCellResults,
    nativeSourceKind: nativeSourceKind,
    nativeCellKeys: nativeCellKeys,
    toolbarItemSetIds: toolbarItemSetIds,
    pickNativeTabs: pickNativeTabs,
    nativeTabEvidence: nativeTabEvidence,
    nativeDataSignature: nativeDataSignature,
    STORAGE_KEYS: STORAGE_KEYS,
    hotUpdateEnabled: hotUpdateEnabled,
    hotMetaUrl: hotMetaUrl,
    hotScriptUrl: hotScriptUrl,
    parseHotMeta: parseHotMeta,
    planHotUpdate: planHotUpdate,
    utf8Length: utf8Length,
    validateHotScript: validateHotScript,
    hotStoreEntry: hotStoreEntry,
    markHotFailed: markHotFailed,
    hotCandidate: hotCandidate,
    evaluateHotScript: evaluateHotScript,
    hotStatusText: hotStatusText,
    createEffects: createEffects,
    hotSwapBlocker: hotSwapBlocker,
    hotSwapTarget: hotSwapTarget,
    persistSettings: persistSettings,
    hotRefreshMode: hotRefreshMode,
    nativeStickerFromTree: nativeStickerFromTree,
    buildNativeStickerPayload: buildNativeStickerPayload,
    NATIVE_STICKER_SEL: NATIVE_STICKER_SEL,
    RECENT_MAX: RECENT_MAX,
    buildStickerPayload: buildStickerPayload,
    fiberOf: fiberOf,
    nearestFiber: nearestFiber,
    currentRootOf: currentRootOf,
    findSendStickerMessage: findSendStickerMessage,
    cachedSender: cachedSender,
    DEVICE_CLIENT_LABEL: DEVICE_CLIENT_LABEL,
    deviceUrls: deviceUrls,
    parseDeviceStart: parseDeviceStart,
    parseDevicePoll: parseDevicePoll,
    nextPollInterval: nextPollInterval,
    createDeviceLogin: createDeviceLogin,
    createLoginController: createLoginController,
  };
})();

// ==================================================================== UI（仅飞书渲染层）

// config：注入时写入的配置；热更新脚本由内置 Loader 传入内置版本的配置（远程脚本自身的占位符为 null）
function stickerhubLarkBoot(win, doc, config) {
  'use strict';
  if (win.__STICKERHUB_LARK__) return;
  // 全部副作用经 fx 登记；instance.dispose() 撤销后页面恢复到未注入的状态，可以当场启动另一个版本
  var fx = SHL.createEffects(win);
  var instance = { version: STICKERHUB_LARK_VERSION, dispose: dispose };
  win.__STICKERHUB_LARK__ = instance;

  var CONFIG = config || STICKERHUB_LARK_CONFIG || {};
  // 内置 Loader 记录的运行来源；缺失时（如旧 Loader）视为内置版本。运行中切换版本时由前后两个版本共享
  var LOADER = win.__STICKERHUB_LARK_LOADER__;
  if (!LOADER || typeof LOADER !== 'object') {
    LOADER = {
      bundled: STICKERHUB_LARK_VERSION, protocol: STICKERHUB_LARK_HOT_PROTOCOL,
      source: 'bundled', running: STICKERHUB_LARK_VERSION, reason: '',
    };
    win.__STICKERHUB_LARK_LOADER__ = LOADER;
  }
  var LS_SETTINGS = SHL.STORAGE_KEYS.settings;
  var LS_HOT = SHL.STORAGE_KEYS.hot;
  var HOT_FIRST_CHECK_MS = 15 * 1000;
  var HOT_CHECK_INTERVAL_MS = 6 * 3600 * 1000;
  var LS_CACHE = 'stickerhub_lark_cache';
  var LS_RECENT = 'stickerhub_lark_recent';
  var LS_UPDATE_DISMISSED = 'stickerhub_lark_update_dismissed';
  var LS_EMOJI_ICON = 'stickerhub_lark_emoji_icon';
  var EDITOR_SEL = '.lark__editor--chat .editor-kit-container, .editor-kit-container[contenteditable="true"]';
  var LS_PANEL_TAB = 'stickerhub_lark_panel_tab';
  // Emoji 页：原生 Emoji 的本机缓存（下次打开在原生页签挂载前即可显示）、后端 Emoji 包缓存、Emoji 最近使用
  var LS_EMOJI_NATIVE = 'stickerhub_lark_emoji_native';
  var LS_EMOJI_PACKS = 'stickerhub_lark_emoji_packs';
  var LS_EMOJI_RECENT = 'stickerhub_lark_emoji_recent';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var POLL_MS = 400;

  var state = {
    overlayOpen: false, // StickerHub 内容层是否覆盖在原生内容区上
    view: 'grid', // grid | settings
    panelTab: SHL.panelTabOf(load(LS_PANEL_TAB, 'stickers')), // 顶栏页签：stickers（表情）| emoji（Emoji 页）
    // Emoji 页数据：native 原生 Emoji（见 SHL.nativeEmojiSet）、packs 后端 Emoji 包、inserter 原生插入入口
    emoji: {
      native: SHL.restoreNativeEmojiSet(load(LS_EMOJI_NATIVE, null)), nativeSig: '',
      packs: [], packsFp: '', packsAt: 0, packsLoading: false, inserter: null, sdkTried: false, scanAt: 0,
    },
    emojiRecentStore: SHL.migrateRecentStore(load(LS_EMOJI_RECENT, null), SHL.EMOJI_RECENT_CODEC),
    emojiRecentSnapshot: null, // 本次打开 Emoji 页时的最近使用：连续点选时不重排，下次打开生效
    emojiUsedThisOpen: false,
    query: '',
    section: 'recent', // 滚动流当前所在分区（底栏高亮）
    // 原生面板上读到的 ❤️ 收藏与原生贴纸包（raw 为原始数组，用于判断是否变化）
    native: { favRaw: null, setsRaw: null, favorites: null, sets: [] },
    // 最近一次 CUSTOMIZED_STICKERS_CHANGE 带来的完整收藏列表（比原生面板组件里缓存的列表新），null 表示还没收到
    favPush: null,
    favPushSeq: 0,
    favDeleting: false,
    favAdding: false,
    usageSnapshot: null, // 本次打开面板时的包排序依据：面板打开期间发送不立即重排，下次打开生效
    sentThisOpen: false,
    loading: false,
    error: '',
    cache: load(LS_CACHE, null),
    recentStore: SHL.migrateRecentStore(load(LS_RECENT, null)), // 见 migrateRecentStore：本机离线缓存 + 待上传操作
    syncSeq: 0,
    loadingFp: '',
    settings: load(LS_SETTINGS, {}) || {},
    lastEditor: null,
    nativeClick: null, // 最近一次原生贴纸点击的查找结果（只含原因码与布尔值，供诊断）
    nativePending: null, // 按下时读到的原生贴纸记录（只在内存，click 时使用一次即清除）
    updateDismissed: load(LS_UPDATE_DISMISSED, ''), // 已点「稍后」的版本号
    sendCache: null, // { fn, editor, editorId }
    emojiSignature: load(LS_EMOJI_ICON, '') || '', // 运行时确认过的原生表情按钮图标指纹
    lastClick: null, // { kind: 'toolbar'|'panel'|'other', time, button }
  };
  if (!state.settings.server && CONFIG.defaultServer) state.settings.server = CONFIG.defaultServer;

  function load(key, fallback) {
    try {
      var raw = win.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  // 卸载后不再写本机缓存：切换版本后旧实例迟到的结果不能覆盖新版本的数据
  function save(key, value) {
    if (fx.isDisposed()) return;
    try { win.localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }

  function el(tag, attrs, children) {
    var node = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'class') node.className = attrs[k];
      else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), attrs[k]); // fx-allow: 自有节点上的监听，随节点移除
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function getStyle(node) { return win.getComputedStyle(node); }

  // ---------------------------------------------------------------- shell

  var root = { att: null, emojiButtons: [] };

  function isTextField(node) {
    var tag = String((node && node.tagName) || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'label';
  }

  // 允许选中文字的自有区域（如调试控制台输出区）：mousedown 不阻止默认行为，否则无法拖选
  function isSelectable(node) {
    try { return Boolean(node && node.closest && node.closest('.' + SHL.SELECTABLE_CLASS)); } catch (e) { return false; }
  }

  // StickerHub 节点上的事件不冒泡到飞书（React 根容器与全局快捷键）；按钮上的 mousedown 不抢走输入框焦点，
  // 与原生表情面板的行为一致
  function isolate(node) {
    ['mousedown', 'click', 'keydown', 'keyup', 'keypress', 'input', 'contextmenu'].forEach(function (type) {
      node.addEventListener(type, function (e) { // fx-allow: 自有节点（顶栏 / 覆盖层）上的监听，随节点移除
        e.stopPropagation();
        if (type === 'mousedown' && !isTextField(e.target) && !isSelectable(e.target)) e.preventDefault();
      });
    });
  }

  function mount() {
    if (root.bar) return;
    fx.mount(doc.head, el('style', { text: SHL.panelCss() }));
    fx.mount(doc.body, rainbowDefs());
    root.toast = fx.mount(doc.body, el('div', { id: 'shl-toast' }));
    root.modeEmoji = el('button', {
      class: 'shl-mode', text: 'Emoji', title: '飞书原生表情',
      onclick: function () { choosePanelTab('emoji'); },
    });
    root.modeStickers = el('button', {
      class: 'shl-mode', text: '表情', title: 'StickerHub 贴纸、飞书收藏与贴纸包',
      onclick: function () { choosePanelTab('stickers'); },
    });
    root.bar = el('div', { class: 'shl-bar', 'data-stickerhub': 'bar' }, [root.modeEmoji, root.modeStickers]);
    root.searchInput = el('input', {
      type: 'search', placeholder: '搜索 StickerHub 贴纸（emoji 或包名）',
      oninput: function () {
        state.query = root.searchInput.value;
        resetScroll();
        renderContent();
      },
    });
    root.search = el('div', { class: 'shl-search' }, [root.searchInput]);
    root.banner = el('div', {});
    root.content = el('div', { class: 'shl-content', onscroll: onContentScroll });
    root.navSettings = el('button', { class: 'shl-navbtn', text: '⚙', onclick: toggleSettings });
    root.navTabs = el('div', { class: 'shl-nav-tabs', onwheel: onNavWheel });
    root.nav = el('div', { class: 'shl-nav' }, [root.navSettings, el('span', { class: 'shl-nav-sep' }), root.navTabs]);
    root.overlay = el('div', {
      class: 'shl-overlay', 'data-stickerhub': 'overlay', onmousedown: onOverlayMouseDown, onkeydown: onOverlayKey,
    }, [root.search, root.banner, root.content, root.nav]);
    isolate(root.bar);
    isolate(root.overlay);
  }

  // 七彩线性渐变（方案 2）：隐藏的 <svg><defs> 供原生表情图标的 fill:url(#…) 引用
  function rainbowDefs() {
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden');
    var defs = doc.createElementNS(SVG_NS, 'defs');
    var grad = doc.createElementNS(SVG_NS, 'linearGradient');
    grad.setAttribute('id', SHL.RAINBOW_ID);
    grad.setAttribute('x1', '0');
    grad.setAttribute('y1', '0');
    grad.setAttribute('x2', '1');
    grad.setAttribute('y2', '1');
    SHL.RAINBOW_STOPS.forEach(function (color, i) {
      var stop = doc.createElementNS(SVG_NS, 'stop');
      stop.setAttribute('offset', String(Math.round((i / (SHL.RAINBOW_STOPS.length - 1)) * 100)) + '%');
      stop.setAttribute('stop-color', color);
      grad.appendChild(stop);
    });
    defs.appendChild(grad);
    svg.appendChild(defs);
    return svg;
  }

  var toastTimer = null;
  function toast(text, ms) {
    if (!root.toast || fx.isDisposed()) return;
    root.toast.textContent = text;
    root.toast.style.display = 'block';
    fx.clear(toastTimer);
    toastTimer = fx.timeout(function () { root.toast.style.display = 'none'; }, ms || 2600);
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

  function chatAreas() {
    var all = doc.querySelectorAll(SHL.CHAT_AREA_SEL);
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
      otherEditors: others, dataOnly: true,
    });
    return SHL.peekSenderStatus(found, state.sendCache, editor, editorIdentity(editor), editor.isConnected);
  }

  // ---------------------------------------------------------------- native emoji button（七彩图标）

  function editorIn(area) {
    try { return area.querySelector('.editor-kit-container'); } catch (e) { return null; }
  }

  // 给每个聊天输入区识别出的原生表情按钮加七彩样式，失效的旧按钮去掉样式
  function markEmojiButtons() {
    if (fx.isDisposed()) return;
    var hasUpdate = Boolean(pendingUpdate());
    var next = [];
    chatAreas().forEach(function (area) {
      var found = SHL.findEmojiButton(area, editorIn(area), state.emojiSignature);
      if (found) next.push(found);
    });
    root.emojiButtons.forEach(function (old) {
      if (!next.some(function (n) { return n.node === old.node; })) SHL.setRainbow(old.node, false, false);
    });
    next.forEach(function (n) { SHL.setRainbow(n.node, true, hasUpdate); });
    root.emojiButtons = next;
  }

  function emojiButtonForDiag() {
    var editor = currentEditor();
    var area = editor && editor.closest ? editor.closest(SHL.CHAT_AREA_SEL) : null;
    var found = area ? SHL.findEmojiButton(area, editor, state.emojiSignature) : null;
    return { method: found ? found.method : 'none', node: found ? found.node : null, learned: Boolean(state.emojiSignature) };
  }

  // 捕获阶段记录最近一次点击落在哪里，用于区分聊天输入框表情面板与消息 Reaction 浮层
  function onDocClick(e) {
    var t = e.target;
    if (!t || t.nodeType !== 1) return;
    if (SHL.isOwnTarget(t, [root.bar, root.overlay])) return;
    var inPopup = Boolean(root.att && SHL.isOwnTarget(t, [root.att.popup]));
    recordNativeSticker(t, inPopup);
    if (inPopup) {
      state.lastClick = { kind: 'panel', time: Date.now(), button: null };
      return;
    }
    var area = t.closest && t.closest(SHL.CHAT_AREA_SEL);
    var editor = area ? editorIn(area) : null;
    var button = area && !(editor && editor.contains(t)) && t.closest('button, [role="button"]');
    state.lastClick = button && area.contains(button) ?
      { kind: 'toolbar', time: Date.now(), button: button, area: area } :
      { kind: 'other', time: Date.now(), button: null, area: null };
  }

  /*
   * 在已注入的聊天表情面板里点了飞书原生贴纸（❤️ 收藏 / 原生贴纸包）：只读取该格子的 Fiber props 记入「最近使用」。
   * 不拦截、不改写原生点击，发送仍由飞书完成；Reaction 浮层不会被注入，因此不会记录。
   * 点到任何形如原生贴纸格的节点时，在内存里留一份不含 key / URL 的未命中原因（state.nativeClick），供诊断采集。
   * 按下（pointerdown，捕获阶段）时先读一次并暂存，click 时由 SHL.resolveNativeRecord 决定是否采用。
   */

  function lookupNativeSticker(target, inPopup) {
    var match = SHL.matchNativeCell(target);
    if (!match) return null;
    var lookup = {}; // 查找过程的临时结果，只在调用方内使用
    var entry = null;
    var fp = '';
    var cell = SHL.nativeCellOf(target);
    if (!cell) lookup.reason = 'selector_mismatch';
    else if (!root.att) lookup.reason = 'not_attached';
    else if (!inPopup || !SHL.isOwnTarget(cell, [root.att.popup])) lookup.reason = 'outside_popup';
    else if (!(fp = currentFp())) lookup.reason = 'no_config';
    else {
      try {
        var image = cell.querySelector && cell.querySelector('img');
        var treeRoot = SHL.currentRootOf(SHL.nearestFiber(cell));
        entry = SHL.nativeStickerFromTree(treeRoot, cell, image ? image.currentSrc || image.src : '', {
          trace: lookup,
          domSize: image ? { width: image.naturalWidth, height: image.naturalHeight } : null,
          thumbnail: image ? SHL.nativeThumbnail(image, doc) : '',
        });
      } catch (e) { entry = null; lookup.reason = 'error'; }
    }
    // 原生格子里飞书已加载出的图片地址（会话内有效），记录成功后用于缓存原图
    var captureSrc = entry && image ? SHL.nativeCaptureSrc(image.currentSrc || image.src, harvest.schemes) : '';
    return { match: match, lookup: lookup, entry: entry, fp: fp, cell: cell, captureSrc: captureSrc };
  }

  function onDocPointerDown(e) {
    var t = e.target;
    state.nativePending = null;
    if (!t || t.nodeType !== 1 || !root.att) return;
    if (!SHL.isOwnTarget(t, [root.att.popup])) return;
    var r = lookupNativeSticker(t, true);
    if (r && r.entry) {
      state.nativePending = {
        cell: r.cell, entry: r.entry, fp: r.fp, time: Date.now(),
        selector: r.match.selector, hasRoot: r.lookup.hasRoot, hasPath: r.lookup.hasPath,
        captureSrc: r.captureSrc,
      };
    }
  }

  function recordNativeSticker(target, inPopup) {
    var r = lookupNativeSticker(target, inPopup);
    var pending = state.nativePending;
    var decision = SHL.resolveNativeRecord(r, pending, Date.now());
    state.nativePending = null; // 预读结果只属于这一次按下，无论是否采用都只用一次
    if (decision.summary) state.nativeClick = SHL.summarizeNativeClick(decision.summary);
    var entry = decision.entry;
    var fp = decision.fp;
    if (!entry || !fp || fp !== currentFp()) return;
    recordRecent({ op: 'use', entry: entry });
    captureNativeImage(entry.key, decision.source === 'pending' ? pending.captureSrc : r.captureSrc);
  }


  // 点工具栏按钮后弹出了聊天表情面板：确认该按钮就是原生表情按钮，记下图标指纹供下次启动直接识别
  function learnEmojiButton() {
    var c = state.lastClick;
    if (!c || c.kind !== 'toolbar' || !c.button || Date.now() - c.time > 3000) return;
    var area = c.button.closest && c.button.closest(SHL.CHAT_AREA_SEL);
    if (area && SHL.findEmojiButton(area, editorIn(area), state.emojiSignature)) return;
    var sig = SHL.iconSignature(c.button);
    if (!sig || sig === state.emojiSignature) return;
    state.emojiSignature = sig;
    save(LS_EMOJI_ICON, sig);
  }

  // ---------------------------------------------------------------- native emoji panel（顶栏与覆盖层）

  var decisions = typeof win.WeakMap === 'function' ? new win.WeakMap() : null;

  function locateChatPanel() {
    var areas = chatAreas().map(SHL.rectOf);
    var list = SHL.describeEmojiPanels(doc, getStyle, areas, 3);
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c.root) continue;
      var kind = decisions && decisions.get(c.root);
      if (!kind) {
        kind = SHL.classifyPanel({ reaction: c.reaction, geometry: c.geometry, lastClick: state.lastClick, now: Date.now() });
        // 'unknown' 可能只是弹出动画未结束，下次再判；确定的结论缓存到该面板卸载为止
        if (kind !== 'unknown' && decisions) decisions.set(c.root, kind);
      }
      if (kind === 'chat') return c;
    }
    return null;
  }

  var settleTimers = [];
  function areaInfos() {
    return chatAreas().map(function (area) { return { node: area, rect: SHL.rectOf(area), editor: editorIn(area) }; });
  }

  function attach(found) {
    // 面板绑定的发送目标在挂载前按打开面板的工具栏确定（不随之后的焦点变化）
    var bound = SHL.bindPanelEditor(found.rect, areaInfos(), state.lastClick, Date.now());
    root.att = SHL.attachToPanel({ root: found.root, popup: found.popup }, { bar: root.bar, overlay: root.overlay }, getStyle);
    root.att.editor = bound;
    root.scroller = found.scroller;
    root.senderResolved = false;
    state.view = 'grid';
    state.query = '';
    state.usageSnapshot = packUsage();
    state.sentThisOpen = false;
    installFavoriteHooks();
    refreshNativeData();
    harvest.sig = '';
    harvest.host = null;
    cellLog = {};
    resetScroll();
    // 两个页签都盖住原生面板（原生面板保持挂载，❤️ 收藏、原生包与原生 Emoji 从它读取）
    state.overlayOpen = true;
    if (state.panelTab === 'emoji') enterEmojiTab();
    learnEmojiButton();
    render();
    // 飞书定位库可能在弹窗长高后重新定位，稍后再校正几次
    settleTimers.forEach(function (t) { fx.clear(t); });
    settleTimers = [50, 200, 600].map(function (ms) { return fx.timeout(settle, ms); });
    // 打开面板时自动同步（缓存未过期时不请求）
    syncPacks(false);
    maybeSyncRecent();
  }

  function settle() {
    if (root.att && SHL.isAttached(root.att)) SHL.settlePanel(root.att);
  }

  function dropAttachment() {
    cancelFavAdd();
    cancelEmojiQueue();
    state.emoji.inserter = null;
    state.emojiUsedThisOpen = false;
    closeMenu();
    SHL.detachFromPanel(root.att);
    root.att = null;
    root.scroller = null;
    state.overlayOpen = false;
    state.usageSnapshot = null;
  }

  function tick() {
    if (fx.isDisposed()) return;
    markEmojiButtons();
    var found = locateChatPanel();
    if (!found) {
      if (root.att) dropAttachment();
      // 面板已关闭：已下载的新版本在这里当场切换（会卸载本版本，必须是本轮最后一步）
      maybeSwap();
      return;
    }
    if (!root.att || root.att.root !== found.root || !SHL.isAttached(root.att)) {
      if (root.att) dropAttachment();
      attach(found);
    } else {
      root.scroller = found.scroller;
      settle();
      // 飞书收藏 / 原生贴纸包有变化（例如在原生面板里添加或删除了收藏）时重画滚动流
      var nativeChanged = refreshNativeData();
      if (state.overlayOpen && state.panelTab === 'emoji' && state.view === 'grid') {
        if (refreshNativeEmoji(false)) renderContent();
      } else if (nativeChanged && state.overlayOpen && state.view === 'grid') {
        renderContent();
      }
      harvestNativeImages();
    }
    // 原生表情面板打开时预先解析一次绑定输入框的发送入口
    if (!root.senderResolved && root.att.editor) root.senderResolved = Boolean(resolveSender(root.att.editor).fn);
  }

  function setOverlay(open) {
    state.overlayOpen = open;
    closeMenu();
    render();
    if (open) settle();
  }

  // ---------------------------------------------------------------- 顶栏页签与飞书原生面板

  // 点顶栏页签：记住选择；Emoji 显示 Emoji 页（原生 Emoji + 后端 Emoji 包），表情显示 StickerHub 统一面板
  function choosePanelTab(tab) {
    state.panelTab = SHL.panelTabOf(tab);
    if (state.panelTab === 'emoji') cancelFavAdd();
    save(LS_PANEL_TAB, state.panelTab);
    state.view = 'grid';
    state.query = '';
    if (state.panelTab === 'emoji') enterEmojiTab();
    resetScroll();
    setOverlay(true);
  }

  // ---------------------------------------------------------------- Emoji 页（AKKIA-868）

  // 进入 Emoji 页：原生面板在覆盖层下切到小黄脸页签（原生 Emoji 分组数据随该页签挂载），读取数据并同步
  function enterEmojiTab() {
    state.emojiRecentSnapshot = emojiRecentList();
    clickNativeTab(SHL.NATIVE_TAB_EMOJI);
    refreshNativeEmoji(true);
    // 原生页签切换后下一帧才挂载
    fx.timeout(function () { if (refreshNativeEmoji(true) && state.panelTab === 'emoji') renderContent(); }, 150);
    loadEmojiPacks(false);
    maybeSyncEmojiRecent();
    prefetchEmojiResources();
  }

  /*
   * 从原生面板读取原生 Emoji 与插入入口（见 SHL.findNativeEmojiData）。读到分组时更新并缓存到本机；
   * 原生页签没挂载且本机没有缓存时，本次会话退回 SDK 查询一次（GET_EMOJIS，只读）。
   * force 为假时最多每 2 秒扫描一次。内容有变化时返回 true。
   */
  function refreshNativeEmoji(force) {
    var now = Date.now();
    if (!force && now - state.emoji.scanAt < 2000) return false;
    state.emoji.scanAt = now;
    var found = { groups: null, frequent: null, inserter: null };
    try { if (state.nativeHost) found = SHL.findNativeEmojiData(state.nativeHost, { path: state.nativePath }); } catch (e) { /* 保持空 */ }
    if (found.inserter) state.emoji.inserter = found.inserter;
    var changed = false;
    var set = found.groups ? SHL.nativeEmojiSet(found.groups, found.frequent) : null;
    if (set) {
      var sig = JSON.stringify([set.groups, set.emojis]);
      if (sig !== state.emoji.nativeSig) {
        changed = state.emoji.native === null || JSON.stringify([state.emoji.native.groups, state.emoji.native.emojis]) !== sig;
        state.emoji.nativeSig = sig;
        state.emoji.native = set;
        save(LS_EMOJI_NATIVE, set);
      }
    } else if (!state.emoji.native && !state.emoji.sdkTried) {
      loadNativeEmojiFromSdk();
    }
    return changed;
  }

  function loadNativeEmojiFromSdk() {
    var call = sdkUploader();
    state.emoji.sdkTried = true;
    if (!call) return;
    var pending;
    try {
      pending = Promise.resolve(call(SHL.GET_EMOJIS_CMD, { triggerKeys: [] }, { parentContextId: '', collectTrace: false }));
    } catch (e) { return; }
    pending.then(function (resp) {
      var set = SHL.nativeEmojiFromSdk(resp);
      if (!set || fx.isDisposed() || (state.emoji.native && state.emoji.native.source === 'panel')) return;
      state.emoji.native = set;
      save(LS_EMOJI_NATIVE, set);
      if (state.overlayOpen && state.panelTab === 'emoji' && state.view === 'grid') renderContent();
    }, function () { /* 读不到时 Emoji 页只显示后端 Emoji 包与提示 */ });
  }

  var EMOJI_PACKS_TTL_MS = 30 * 60 * 1000;

  // 后端 Emoji 包：按凭据缓存，30 分钟内不重复请求（签名图片地址至少 6 小时有效）；后端未升级（404）时为空
  function loadEmojiPacks(force) {
    var fp = currentFp();
    var server = SHL.normalizeServer(state.settings.server);
    var token = String(state.settings.token || '').trim();
    var em = state.emoji;
    if (!fp || !server || !token) { em.packs = []; em.packsFp = ''; return; }
    if (em.packsFp !== fp) {
      var cached = load(LS_EMOJI_PACKS, null);
      var parsed = cached && cached.fp === fp ? SHL.parseEmojiPacks(cached.json, server) : null;
      em.packs = parsed || [];
      em.packsAt = parsed ? Number(cached.at) || 0 : 0;
      em.packsFp = fp;
    }
    if (em.packsLoading || (!force && Date.now() - em.packsAt < EMOJI_PACKS_TTL_MS)) return;
    em.packsLoading = true;
    var request;
    try {
      request = Promise.resolve(fx.fetch(server + '/api/sync/emoji-packs', {
        headers: { Authorization: 'Bearer ' + token }, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      }));
    } catch (e) { request = Promise.reject(e); }
    request.then(function (resp) {
      if (resp.status === 404) return { packs: [] };
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      return resp.json();
    }).then(function (json) {
      em.packsLoading = false;
      var packsNow = SHL.parseEmojiPacks(json, server);
      if (!packsNow || currentFp() !== fp || fx.isDisposed()) return;
      em.packs = packsNow;
      em.packsAt = Date.now();
      save(LS_EMOJI_PACKS, { fp: fp, at: em.packsAt, json: json });
      if (state.panelTab === 'emoji' && root.att) prefetchEmojiResources();
      if (state.overlayOpen && state.panelTab === 'emoji' && state.view === 'grid') renderContent();
    }, function () { em.packsLoading = false; });
  }

  function emojiRecentList() {
    return SHL.recentView(state.emojiRecentStore, currentFp());
  }

  var emojiRecentTimer = null;
  var emojiRecentSync = SHL.createRecentSync({
    codec: SHL.EMOJI_RECENT_CODEC,
    fetch: function (url, init) { return fx.fetch(url, init); },
    now: function () { return Date.now(); },
    context: function () {
      return { server: SHL.normalizeServer(state.settings.server), fp: currentFp(), token: String(state.settings.token || '').trim() };
    },
    getStore: function () { return state.emojiRecentStore; },
    setStore: function (store) {
      state.emojiRecentStore = store;
      save(LS_EMOJI_RECENT, store);
    },
    onApplied: function () {
      // 其他设备的最近使用：本次还没有点选过时才刷新（连续点选时不重排）
      if (!state.emojiUsedThisOpen) state.emojiRecentSnapshot = emojiRecentList();
      if (state.overlayOpen && state.panelTab === 'emoji' && state.view === 'grid') renderContent();
    },
  });

  function maybeSyncEmojiRecent() {
    if (Date.now() - emojiRecentSync.state().lastAttemptAt < RECENT_PULL_INTERVAL_MS) return;
    emojiRecentSync.sync();
  }

  // 记一次 Emoji 使用：立即写入本机（未登录或后端不可达时只存本机），稍后合并上传
  function recordEmojiRecent(key) {
    state.emojiRecentStore = SHL.recordRecentOp(state.emojiRecentStore, { op: 'use', entry: key }, currentFp(), Date.now(),
      SHL.EMOJI_RECENT_CODEC);
    save(LS_EMOJI_RECENT, state.emojiRecentStore);
    state.emojiUsedThisOpen = true;
    fx.clear(emojiRecentTimer);
    emojiRecentTimer = fx.timeout(function () { emojiRecentTimer = null; emojiRecentSync.sync(); }, RECENT_PUSH_DELAY_MS);
  }

  /*
   * 点选 Emoji：插入输入框（不发送，面板保持打开，可以连续点），见 SHL.insertEmoji 的回退顺序。
   * 全部入口都不可用时提示，并切回飞书原生 Emoji 页由用户在原生面板里点选。
   */
  /*
   * 企业自定义 Emoji（后端 Emoji 包里不在原生 Emoji 里的 key）：插入前先经 GET_EMOJIS（只读）让飞书客户端加载
   * 它的资源，否则输入框里显示为空白方块。进入 Emoji 页时按批预取，点选时还没确认的单独查询一次（最多等
   * EMOJI_RESOURCE_WAIT_MS，超时照常插入）。结果按会话记在内存。
   */
  var EMOJI_RESOURCE_WAIT_MS = 1500;
  var emojiResources = { known: {}, requested: {}, calls: 0, returned: 0, failed: 0 };

  function queryEmojiResources(keys) {
    var call = sdkUploader();
    var todo = keys.filter(function (k) { return !emojiResources.known[k]; });
    if (!call || !todo.length) return Promise.resolve([]);
    todo.forEach(function (k) { emojiResources.requested[k] = true; });
    emojiResources.calls++;
    var pending;
    try {
      pending = Promise.resolve(call(SHL.GET_EMOJIS_CMD, { triggerKeys: todo }, { parentContextId: '', collectTrace: false }));
    } catch (e) { pending = Promise.reject(e); }
    return pending.then(function (resp) {
      var got = SHL.emojiResourceKeys(resp, todo);
      got.forEach(function (k) { emojiResources.known[k] = true; });
      emojiResources.returned += got.length;
      return got;
    }, function () { emojiResources.failed++; return []; });
  }

  function customEmojiKeys() {
    var nat = state.emoji.native;
    var keys = [];
    state.emoji.packs.forEach(function (p) {
      p.items.forEach(function (it) { if (!(nat && nat.emojis[it.key])) keys.push(it.key); });
    });
    return keys;
  }

  // 按批顺序预取（一次会话每个 key 只请求一次），不阻塞界面
  function prefetchEmojiResources() {
    var batches = SHL.batchKeys(customEmojiKeys().filter(function (k) { return !emojiResources.requested[k]; }),
      SHL.EMOJI_RESOURCE_BATCH);
    batches.reduce(function (chain, batch) {
      return chain.then(function () { return fx.isDisposed() ? null : queryEmojiResources(batch); });
    }, Promise.resolve());
  }

  /*
   * 点选队列：同一次挂载（同一面板、同一绑定输入框）内按点击顺序逐个插入。排在前面的自定义 Emoji 等待资源确认时，
   * 后面的点选（原生或已确认的）也排队，不会越过它。每个操作绑定点击时的挂载与插入入口：面板关闭或换了挂载 /
   * 输入框后整条队列作废，迟到的查询结果和超时都不会写入新的输入框，也不记最近使用。
   * 每个等待只完成一次：超时插入后，迟到的查询结果不会再插入一次。
   */
  var emojiQueue = { att: null, editor: null, jobs: [], busy: false };

  function emojiQueueLive(q) {
    return q === emojiQueue && !fx.isDisposed() && root.att === q.att && root.att.editor === q.editor;
  }

  function cancelEmojiQueue() {
    emojiQueue.jobs = [];
    emojiQueue = { att: null, editor: null, jobs: [], busy: false };
  }

  function useEmoji(e) {
    if (!root.att) return;
    if (!emojiQueueLive(emojiQueue)) emojiQueue = { att: root.att, editor: root.att.editor, jobs: [], busy: false };
    emojiQueue.jobs.push({ e: e, inserter: state.emoji.inserter, done: false });
    pumpEmojiQueue(emojiQueue);
  }

  function pumpEmojiQueue(q) {
    if (q.busy || !q.jobs.length) return;
    if (!emojiQueueLive(q)) { q.jobs = []; return; }
    var job = q.jobs[0];
    q.busy = true;
    var finish = function () {
      if (job.done) return;
      job.done = true;
      q.busy = false;
      q.jobs.shift();
      if (!emojiQueueLive(q)) { q.jobs = []; return; }
      insertNow(job.e, job.inserter);
      pumpEmojiQueue(q);
    };
    var custom = !(state.emoji.native && state.emoji.native.emojis[job.e.key]);
    if (!custom || emojiResources.known[job.e.key] || !sdkUploader()) { finish(); return; }
    queryEmojiResources([job.e.key]).then(finish, finish);
    fx.timeout(finish, EMOJI_RESOURCE_WAIT_MS);
  }

  // 用点击时的插入入口插入；失败时（同一挂载内）刷新入口再试一次
  function insertNow(e, inserter) {
    var how = SHL.insertEmoji(inserter || state.emoji.inserter, e);
    if (!how) {
      refreshNativeData();
      refreshNativeEmoji(true);
      how = SHL.insertEmoji(state.emoji.inserter, e);
    }
    if (how) {
      recordEmojiRecent(e.key);
      noteEmojiInsert(e, how);
      return;
    }
    toast('没能把 Emoji 插入输入框，已切回飞书原生 Emoji 页', 3500);
    showNativeEmoji();
  }

  /*
   * 诊断：最近几次插入后输入框里 Emoji 节点的呈现状态（插入后立即、0.8 秒、3 秒各采一次，只在内存），
   * 用于排查首次插入显示空白方块。
   */
  var emojiInsertLog = [];
  function noteEmojiInsert(e, how) {
    var rec = {
      at: Date.now(), how: how, key: e.key, source: e.source, first: emojiInsertLog.length === 0, samples: [],
      resourceKnown: Boolean(emojiResources.known[e.key]),
    };
    var ed = (root.att && root.att.editor) || currentEditor();
    var image = state.emoji.native && state.emoji.native.emojis[e.key];
    rec.imageKey = image ? image.imageKey : '';
    emojiInsertLog.push(rec);
    if (emojiInsertLog.length > 5) emojiInsertLog.shift();
    [0, 800, 3000].forEach(function (ms) {
      fx.timeout(function () {
        rec.samples.push({ after: ms, nodes: SHL.describeEmojiNodes(ed, getStyle, 3) });
      }, ms);
    });
  }

  // Emoji 页诊断摘要：数据来源、分组与包数量、插入入口、当前渲染的 Emoji 格子图片状态、最近几次插入
  function emojiDiagnostics() {
    var nat = state.emoji.native;
    var ins = state.emoji.inserter;
    return {
      source: nat ? nat.source : '', groups: nat ? nat.groups.map(function (g) { return g.keys.length; }) : [],
      packs: state.emoji.packs.map(function (p) { return p.items.length; }),
      inserter: { addEmoji: Boolean(ins && ins.addEmoji), editor: Boolean(ins && ins.editor), onEmojiClick: Boolean(ins && ins.onEmojiClick) },
      cells: SHL.describeEmojiNodes(root.content, getStyle, 12),
      inserts: emojiInsertLog.slice(),
      resources: {
        known: Object.keys(emojiResources.known).length, requested: Object.keys(emojiResources.requested).length,
        calls: emojiResources.calls, returned: emojiResources.returned, failed: emojiResources.failed,
      },
    };
  }

  // 露出飞书原生 Emoji 页（收起覆盖层并切到原生小黄脸页签）；点顶栏任一页签回到 StickerHub 面板
  function showNativeEmoji() {
    setOverlay(false);
    clickNativeTab(SHL.NATIVE_TAB_EMOJI);
  }

  function emojiImg(src, alt) {
    var node = el('img', { alt: alt || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', draggable: 'false' });
    node.src = src;
    return node;
  }

  function emojiCellNode(e) {
    return el('button', {
      class: 'shl-cell shl-emoji', title: e.text + (e.packName ? ' · ' + e.packName : ''),
      onclick: function () { useEmoji(e); },
    }, [emojiImg(e.src, e.text)]);
  }

  // 点原生底栏的某个页签（0 小黄脸、1 ❤️ 收藏）；找不到时返回 false
  // 原生底栏页签与识别结果（不按序号：见 SHL.pickNativeTabs）
  function nativeTabs() {
    var items = SHL.nativeToolbarItems(root.att && root.att.root);
    var setIds = items.map(function () { return ''; });
    try { setIds = SHL.toolbarItemSetIds(state.nativeHost, items); } catch (e) { /* 保持空 */ }
    var tabs = items.map(function (n, i) { return { cls: tabClassText(n), setId: setIds[i] }; });
    var setCount = Array.isArray(state.native.setsRaw) ? state.native.setsRaw.length : -1;
    var pick = SHL.pickNativeTabs(tabs, setCount);
    // 没有从 Fiber 读到包标识时，原生包页签按顺序排在 ❤️ 后面
    if (pick.favorites !== -1) {
      (state.native.sets || []).forEach(function (set, j) {
        var i = pick.favorites + 1 + j;
        if (setIds.indexOf(set.setId) === -1 && i < items.length && !setIds[i]) setIds[i] = set.setId;
      });
    }
    return { items: items, setIds: setIds, pick: pick };
  }

  // 页签自身与前几个子节点的类名（只用于识别，不输出）
  function tabClassText(n) {
    var parts = [String((n && n.className && n.className.baseVal) || (n && n.className) || '')];
    try {
      Array.prototype.slice.call(n.querySelectorAll('*'), 0, 12).forEach(function (c) {
        parts.push(String((c.className && c.className.baseVal) || c.className || ''));
      });
    } catch (e) { /* ignore */ }
    return parts.join(' ');
  }

  // 点原生底栏的页签：'emoji' 小黄脸、'favorites' ❤️ 收藏，或 { setId } 某个原生包；认不出时返回 false
  function clickNativeTab(which) {
    var t = nativeTabs();
    var idx = which === SHL.NATIVE_TAB_EMOJI ? t.pick.emoji : which === SHL.NATIVE_TAB_FAVORITES ? t.pick.favorites :
      which && which.setId ? t.setIds.indexOf(which.setId) : -1;
    var target = idx >= 0 ? t.items[idx] : null;
    // 认不出或目标不在页签区（例如 ＋ 商店、齿轮管理）时一律不点
    if (!target || typeof target.click !== 'function' || !SHL.isSafeNativeTab(target, root.att && root.att.root)) return false;
    try { target.click(); } catch (e) { return false; }
    return true;
  }

  /*
   * 原生贴纸的原图：飞书原生格子经自己的图片加载链路（imageSource + key）显示原图，数据里的 smallUrl 等地址
   * 在我们的节点里加载不了（1.8.4 实机诊断）。因此从当前已渲染的原生格子收集图片：先直接借用格子里已加载的地址
   * 显示，同时经 AKKIA-794 的原图缓存写入本机，之后重开面板直接用缓存。
   */
  /*
   * 借用地址：key → { url, anim }，anim 先按格子类名提示，读取字节后按 SHL.isAnimatedImage 校正；动图优先于静态图。
   * 除面板里的格子，还从聊天消息里已渲染的贴纸格借用（聊天里的贴纸通常在播放动图，面板格子是静态首帧）。
   * schemes：本次会话从飞书贴纸 <img> 学到的图片协议（见 SHL.nativeCaptureSrc），只在内存。
   */
  var harvest = {
    sig: '', host: null, srcByKey: {}, captured: 0, cells: 0, icons: {}, schemes: [],
    chatSig: '', chatCells: 0, chatKeyed: 0, fetchOk: 0, fetchFail: 0, animBytes: 0,
  };
  var CHAT_HARVEST_MAX = 60;

  /*
   * 诊断：每个 key 见过的原生图片地址（原样，含未放行的协议）与来源（panel / chat）、当时的动图提示，
   * 用于对比面板静态首帧和聊天里播放动图时的地址变化。只在内存、限量（40 个 key，每个最多 4 个地址）。
   */
  var seenSrc = { order: [], byKey: {} };
  function noteSeen(key, from, img, anim) {
    if (!key || !img) return;
    var raw = String(img.currentSrc || img.src || '');
    if (!raw) return;
    var list = seenSrc.byKey[key];
    if (!list) {
      if (seenSrc.order.length >= 40) return;
      list = seenSrc.byKey[key] = [];
      seenSrc.order.push(key);
    }
    if (list.length >= 4 || list.some(function (x) { return x.src === raw && x.from === from; })) return;
    list.push({
      from: from, src: raw, anim: Boolean(anim), loaded: Boolean(img.complete && img.naturalWidth),
      w: toIntUi(img.naturalWidth), h: toIntUi(img.naturalHeight),
    });
  }

  // 飞书自己的贴纸 <img>（面板格子、聊天消息、原生页签）已加载完成时读取地址；顺带学习它使用的图片协议
  function nativeImgSrc(img) {
    if (!img || !img.complete || !img.naturalWidth) return '';
    var raw = String(img.currentSrc || img.src || '');
    SHL.learnImageScheme(harvest.schemes, raw);
    return SHL.nativeCaptureSrc(raw, harvest.schemes);
  }

  // 记下借来的地址：动图优先，替换时更新正在显示这个 key 的格子，并尝试写入本机原图缓存
  function borrowNative(key, src, anim) {
    var next = { url: src, anim: Boolean(anim) };
    if (!key || !src || !SHL.shouldReplaceBorrowed(harvest.srcByKey[key], next)) return;
    harvest.srcByKey[key] = next;
    harvest.captured++;
    nativeViewsFor(key).forEach(function (v) { v.useLive(next.url, next.anim); });
    captureNativeImage(key, src);
  }

  function harvestNativeImages() {
    var att = root.att;
    if (!att || !state.nativeHost || fx.isDisposed()) return;
    harvestChatImages();
    var imgs;
    try { imgs = att.root.querySelectorAll(SHL.NATIVE_STICKER_SEL + ' img, ' + NATIVE_TOOLBAR_IMG_SEL); } catch (e) { return; }
    // 按实际地址与当前提交树识别变化：换页后格子数量、地址长度都可能不变，但地址或格子归属（宿主 Fiber 重新提交）会变
    var sig = imgs.length + '|' + Array.prototype.map.call(imgs, function (i) {
      return (i.complete && i.naturalWidth ? 1 : 0) + ':' + String(i.currentSrc || i.src || '');
    }).join('\n');
    if (sig === harvest.sig && state.nativeHost === harvest.host) return;
    harvest.sig = sig;
    harvest.host = state.nativeHost;
    var cells = [];
    try { cells = SHL.nativeCellKeys(state.nativeHost); } catch (e) { cells = []; }
    harvest.cells = cells.length;
    cells.forEach(function (c) {
      var img = c.node && typeof c.node.querySelector === 'function' ? c.node.querySelector('img') : null;
      var anim = SHL.nativeCellAnimHint(SHL.classOf(c.node));
      noteSeen(c.key, 'panel', img, anim);
      var src = nativeImgSrc(img);
      if (src) borrowNative(c.key, src, anim);
    });
    harvestToolbarIcons();
  }

  // 聊天消息里已渲染的原生贴纸（不含表情面板和我们自己的节点）：按 key 借用地址，只取最近的若干条
  function harvestChatImages() {
    var att = root.att;
    var cells;
    try { cells = doc.querySelectorAll(SHL.NATIVE_STICKER_SEL); } catch (e) { return; }
    var own = [att && att.root, root.overlay, root.bar].filter(Boolean);
    var list = Array.prototype.filter.call(cells, function (n) { return !SHL.isOwnTarget(n, own); }).slice(-CHAT_HARVEST_MAX);
    var imgs = list.map(function (n) { try { return n.querySelector('img'); } catch (e) { return null; } });
    // key 每轮都重新判定（Fiber 两侧可能在下一次提交才一致，地址不变也要能从「跳过」恢复到借用），
    // 判定结果计入签名：地址、加载状态与 key 都没变时才跳过
    var keys = list.map(function (cell) {
      try { return SHL.chatCellKey(cell); } catch (e) { return ''; }
    });
    var sig = list.length + '|' + imgs.map(function (i, n) {
      return keys[n] + '=' + (i ? (i.complete && i.naturalWidth ? 1 : 0) + ':' + String(i.currentSrc || i.src || '') : '-');
    }).join('\n');
    if (sig === harvest.chatSig) return;
    harvest.chatSig = sig;
    harvest.chatCells = list.length;
    var keyed = 0;
    list.forEach(function (cell, i) {
      var key = keys[i];
      if (!key) return;
      keyed++;
      var anim = SHL.nativeCellAnimHint(SHL.classOf(cell));
      noteSeen(key, 'chat', imgs[i], anim);
      var src = nativeImgSrc(imgs[i]);
      if (src) borrowNative(key, src, anim);
    });
    harvest.chatKeyed = keyed;
  }

  var NATIVE_TOOLBAR_IMG_SEL = '.sticker-set-toolbar img';

  // 原生包页签上的图标（底栏封面用）
  function harvestToolbarIcons() {
    var t = nativeTabs();
    var changed = false;
    t.items.forEach(function (n, i) {
      var setId = t.setIds[i];
      if (!setId) return;
      var img = typeof n.querySelector === 'function' ? n.querySelector('img') : null;
      var src = nativeImgSrc(img);
      if (src && harvest.icons[setId] !== src) { harvest.icons[setId] = src; changed = true; }
    });
    if (changed && state.overlayOpen && state.view === 'grid' && flow.sections) {
      renderNav(state.query ? currentSections('') : flow.sections);
    }
  }

  function needsImages(entries) {
    return (entries || []).some(function (e) {
      return e && e.item && !nativeImagePool.get(e.item.key) && !harvest.srcByKey[e.item.key];
    });
  }




  // 从原生面板读取 ❤️ 收藏与原生贴纸包；有变化时返回 true
  function refreshNativeData() {
    var raw = { favorites: null, sets: null };
    if (root.att) {
      state.nativeHost = null;
      state.nativePath = null;
    try {
      var tree = SHL.currentRootOf(SHL.nearestFiber(root.att.root));
      var path = tree ? SHL.hostPathOf(tree, root.att.root) : null;
      if (path && path.length) {
        state.nativeHost = path[path.length - 1];
        state.nativePath = path;
        raw = SHL.findNativeStickerData(state.nativeHost, { path: path });
      }
    } catch (e) { raw = { favorites: null, sets: null }; }
    }
    // 收藏以飞书最近一次派发的收藏变化为准：原生面板外层缓存的列表在增删后会落后一拍
    if (state.favPush) raw.favorites = state.favPush;
    var nat = state.native;
    if (raw.favorites === nat.favRaw && raw.sets === nat.setsRaw) return false;
    var next = {
      favRaw: raw.favorites, setsRaw: raw.sets,
      favorites: SHL.favoriteEntries(raw.favorites), sets: SHL.nativeStickerSets(raw.sets),
    };
    // 飞书重新渲染时数组可能换了新对象但内容不变：按内容比较，内容不变时不重画（不打断滚动与右键菜单）
    var changed = SHL.nativeDataSignature(next) !== SHL.nativeDataSignature(nat);
    state.native = next;
    return changed;
  }

  // ---------------------------------------------------------------- ❤️ 收藏的即时刷新与删除（见 SHL.deleteNativeFavorite）

  var hookedStores = [];
  // 在飞书 Redux store 上监听收藏变化（每个 store 只包一次，卸载时还原）
  function installFavoriteHooks() {
    if (!root.att || fx.isDisposed()) return;
    var stores = [];
    try { stores = SHL.findStores(SHL.currentRootOf(SHL.nearestFiber(root.att.root))); } catch (e) { stores = []; }
    stores.forEach(function (store) {
      if (hookedStores.indexOf(store) !== -1) return;
      hookedStores.push(store);
      var restore = SHL.hookStoreDispatch(store, onFavoritesPushed);
      fx.onDispose(restore);
    });
  }

  // 飞书派发了新的收藏列表：在派发之外的下一轮刷新，避免在飞书的 reducer 调用栈里重画
  function onFavoritesPushed(list) {
    state.favPush = list;
    state.favPushSeq++;
    fx.timeout(function () {
      if (root.att && refreshNativeData() && state.overlayOpen && state.view === 'grid') renderContent();
    }, 0);
  }

  function favoriteOwner() {
    if (!root.att) return null;
    try { return SHL.findFavoritesOwner(SHL.currentRootOf(SHL.nearestFiber(root.att.root))); } catch (e) { return null; }
  }

  function wait(ms) {
    return new Promise(function (resolve) { fx.timeout(resolve, ms); });
  }

  // 原生 ❤️ 页的列表组件只在该页渲染时存在：没有时在我们的面板下面切到原生 ❤️ 页，最多等 1.5 秒
  function ensureFavoriteOwner() {
    var owner = favoriteOwner();
    if (owner) return Promise.resolve(owner);
    if (!clickNativeTab(SHL.NATIVE_TAB_FAVORITES)) return Promise.resolve(null);
    var poll = function (left) {
      var o = favoriteOwner();
      if (o || left <= 0 || fx.isDisposed()) return o;
      return wait(100).then(function () { return poll(left - 100); });
    };
    return wait(100).then(function () { return poll(1400); });
  }

  /*
   * ＋ 添加收藏：在我们的面板下面切到原生 ❤️ 页，点它的 ＋，由飞书弹出选图窗口、上传并加入收藏；
   * 我们的面板保持打开，飞书派发收藏变化后立即显示新收藏。找不到原生 ＋ 时退回切到原生 ❤️ 页。
   */
  // 进行中的一次添加：{ att }。用户切到 Emoji、离开统一面板或原面板解绑后失效，迟到的结果一律丢弃
  var favAddOp = null;

  function favAddLive(op) {
    return Boolean(op) && op === favAddOp && !fx.isDisposed() && root.att === op.att &&
      state.overlayOpen && state.panelTab === 'stickers';
  }

  function cancelFavAdd() {
    favAddOp = null;
    state.favAdding = false;
  }

  function ensureNativeAddButton(op) {
    var find = function () { return favAddLive(op) ? SHL.findNativeAddButton(op.att.root) : null; };
    var btn = find();
    if (btn) return Promise.resolve(btn);
    if (!clickNativeTab(SHL.NATIVE_TAB_FAVORITES)) return Promise.resolve(null);
    var poll = function (left) {
      var b = find();
      if (b || left <= 0 || !favAddLive(op)) return b;
      return wait(100).then(function () { return poll(left - 100); });
    };
    return wait(100).then(function () { return poll(1400); });
  }

  function addFavorite() {
    if (state.favAdding || !root.att) return;
    var op = { att: root.att };
    favAddOp = op;
    state.favAdding = true;
    ensureNativeAddButton(op).then(function (btn) {
      if (op !== favAddOp) return; // 已被取消（之后可能已开始新的添加），不动状态
      var live = favAddLive(op);
      cancelFavAdd();
      if (!live) return; // 用户已离开：不点迟到的 ＋，也不走退路或提示
      var ok = false;
      if (btn) { try { btn.click(); ok = true; } catch (e) { ok = false; } }
      if (ok) { toast('请在飞书弹出的窗口里选择图片：上传完成后会自动出现在 ❤️ 飞书收藏', 4500); return; }
      addFavoriteInNative();
    });
  }

  // 退路：切回飞书原生 ❤️ 收藏，由用户点里面的 ＋
  function addFavoriteInNative() {
    setOverlay(false);
    var ok = clickNativeTab(SHL.NATIVE_TAB_FAVORITES);
    toast(ok ? '已切换到飞书原生收藏：点里面的 ＋ 添加表情，完成后点顶栏「表情」回来' :
      '请在飞书原生面板底栏点 ❤️ 收藏，再点 ＋ 添加表情；完成后点顶栏「表情」回来', 5000);
  }

  // 删除失败时的退路：切回飞书原生 ❤️ 收藏，把这张贴纸滚动到可见处，由用户右键删除
  function deleteFavoriteInNative(entry, why) {
    setOverlay(false);
    var ok = clickNativeTab(SHL.NATIVE_TAB_FAVORITES);
    toast((why ? why + '。' : '') + (ok ? '已切换到飞书原生收藏：' : '请在飞书原生面板底栏点 ❤️ 收藏，') +
      '右键这张贴纸选择删除；完成后点顶栏「表情」回来', 6000);
    if (ok) fx.timeout(function () { revealNativeSticker(entry.item.key); }, 250);
  }

  // 右键「从飞书收藏删除」：与飞书原生右键菜单一致，点了就删（右键 → 删除已是两步），不再弹确认层
  function deleteFavorite(entry) {
    if (state.favDeleting || !entry || !entry.item || !root.overlay) return;
    runDeleteFavorite(entry);
  }

  function runDeleteFavorite(entry) {
    var att = root.att;
    // 用户已离开统一面板或原面板已解绑：退路只提示，不再切原生页签
    var stillHere = function () { return root.att === att && state.overlayOpen && state.panelTab === 'stickers'; };
    var raw = entry.item.raw;
    var stickerId = raw && raw.stickerId != null ? String(raw.stickerId) : '';
    if (!stickerId) { deleteFavoriteInNative(entry, '这张收藏缺少飞书贴纸编号'); return; }
    state.favDeleting = true;
    toast('正在从飞书收藏删除…', 8000);
    var job = ensureFavoriteOwner().then(function (owner) {
      return SHL.deleteNativeFavorite({
        findOwner: function () { return owner && favoriteOwner(); },
        pushSeq: function () { return state.favPushSeq; },
        latestPush: function () { return state.favPush; },
        ownerList: function () { var o = favoriteOwner(); return o ? o.list : null; },
        wait: wait,
      }, { key: entry.item.key, stickerId: stickerId });
    }).then(function (res) {
      state.favDeleting = false;
      if (fx.isDisposed()) return;
      if (res.ok) {
        // 用确认删除的新列表刷新，直到飞书派发更新的收藏变化（外层缓存落后，不能再读它）
        if (Array.isArray(res.list)) state.favPush = res.list;
        toast('已从飞书收藏删除', 2500);
        if (refreshNativeData() && state.overlayOpen && state.view === 'grid') renderContent();
        return;
      }
      var why = SHL.FAVORITE_DELETE_REASONS[res.reason] || '删除失败';
      // 没调用过删除（找不到列表或这一张）时切回原生页由用户删除；已调用但没确认时只提示，避免重复删除
      if (res.reason === 'not_confirmed') toast(why + '：请稍后重开表情面板确认，仍在时到飞书原生 ❤️ 收藏里右键删除', 6000);
      else if (stillHere()) deleteFavoriteInNative(entry, why);
      else toast(why + '：请到飞书原生 ❤️ 收藏里右键删除', 6000);
    }, function () {
      state.favDeleting = false;
      if (fx.isDisposed()) return;
      if (stillHere()) deleteFavoriteInNative(entry, '删除失败');
      else toast('删除失败：请到飞书原生 ❤️ 收藏里右键删除', 6000);
    });
    fx.hold(job);
  }

  // 把原生收藏里对应 key 的格子滚动到可见处，方便右键删除
  var REVEAL_CELLS_MAX = 80;
  function revealNativeSticker(key) {
    var att = root.att;
    if (!att || fx.isDisposed() || !key) return false;
    var cells;
    try { cells = att.root.querySelectorAll(SHL.NATIVE_STICKER_SEL); } catch (e) { return false; }
    var tree = null;
    for (var i = 0; i < cells.length && i < REVEAL_CELLS_MAX; i++) {
      var entry = null;
      try {
        tree = tree || SHL.currentRootOf(SHL.nearestFiber(cells[i]));
        entry = SHL.nativeStickerFromTree(tree, cells[i], '', {});
      } catch (e) { entry = null; }
      if (entry && entry.key === key) {
        try { cells[i].scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) { /* ignore */ }
        return true;
      }
    }
    return false;
  }

  // 关闭原生表情面板：优先再点一次绑定输入区的原生表情按钮（与用户操作一致），否则发 Escape
  function closeNativePanel(att) {
    att.closedBySend = true;
    var editor = att.editor;
    var area = editor && editor.closest ? editor.closest(SHL.CHAT_AREA_SEL) : null;
    var found = area ? SHL.findEmojiButton(area, editor, state.emojiSignature) : null;
    var btn = found && found.node;
    if (btn && btn.isConnected && typeof btn.click === 'function') { btn.click(); return; }
    var target = editor || doc.body;
    try {
      target.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- sync

  function currentFp() {
    return SHL.configFingerprint(state.settings.server, state.settings.token);
  }

  function syncPacks(force) {
    var fp = currentFp();
    if (!fp) {
      state.error = '请先点左下角 ⚙ 填写后端地址并点「浏览器一键登录」';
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
    return fx.fetch(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + String(state.settings.token).trim() },
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    }).then(function (resp) {
      if (resp.status === 401) {
        var err = new Error('登录已失效或本设备已在 Web 控制台吊销，请点左下角 ⚙ 重新「浏览器一键登录」');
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
      markEmojiButtons();
      maybeSyncRecent();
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

  // 需要提示（红点 / 横幅）的新版本：用户点过「稍后」的版本不再提示
  function pendingUpdate() {
    var latest = availableUpdate();
    return latest && latest !== state.updateDismissed ? latest : '';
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
      setOverlay(true);
      toast('无法写入剪贴板，请在设置页手动选中并复制更新命令', 4000);
    });
  }

  function renderUpdateBanner() {
    var latest = pendingUpdate();
    if (!latest) return null;
    var ready = hotDownloaded(latest);
    return el('div', { class: 'shl-update' }, [
      el('span', {
        text: ready
          ? '新版本 v' + latest + ' 已通过热更新下载，关闭表情面板后自动切换'
          : '新版本 v' + latest + '（当前 v' + STICKERHUB_LARK_VERSION + '）',
      }),
      ready ? null : el('button', { class: 'shl-primary', text: '复制更新命令', onclick: copyUpdateCommand }),
      el('button', {
        title: '这个版本先不提示', text: '稍后',
        onclick: function () {
          state.updateDismissed = latest;
          save(LS_UPDATE_DISMISSED, latest);
          markEmojiButtons();
          render();
        },
      }),
    ]);
  }

  // ---------------------------------------------------------------- hot update

  var hot = { busy: false, status: '', latest: '', checkedAt: 0 };

  function hotStore() { return load(LS_HOT, null); }

  // 该版本是否已下载到本机且对应当前后端地址（下次打开飞书生效）
  function hotDownloaded(version) {
    var store = hotStore();
    return Boolean(
      version && store && typeof store.source === 'string' && store.version === version &&
      store.server === SHL.normalizeServer(state.settings.server) &&
      SHL.hotUpdateEnabled(state.settings, CONFIG)
    );
  }

  function hotError(code) {
    var err = new Error(code);
    err.code = code;
    return err;
  }

  var HOT_STATUS_TEXT = {
    disabled: '热更新已关闭（安全模式）',
    no_server: '未配置后端地址',
    protocol: '后端版本需要重新执行终端更新命令才能使用',
    not_newer: '已是最新',
    current: '已是最新（正在运行热更新版本）',
    failed_before: '后端当前版本执行失败过，等待后端提供新版本',
    cached: '新版本已下载，关闭表情面板后自动切换',
    downloaded: '新版本已下载，关闭表情面板后自动切换',
    unavailable: '后端未提供热更新',
    rate_limited: '检查过于频繁，稍后再试',
    network: '网络请求失败',
    storage_full: '本地存储空间不足，无法缓存新版本',
  };

  function hotStatusLine() {
    if (hot.busy) return '正在检查热更新…';
    if (!hot.status) return '';
    var text = HOT_STATUS_TEXT[hot.status] || ('检查失败（' + hot.status + '）');
    return (hot.latest ? '后端 v' + hot.latest + '：' : '') + text;
  }

  function hotFetch(url) {
    // redirect: 'error'：两个固定路径一旦返回重定向即按失败处理，请求不会离开配置的后端
    return fx.fetch(url, {
      method: 'GET', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
    })
      .then(function (resp) {
        if (resp.status === 404) throw hotError('unavailable');
        if (resp.status === 429) throw hotError('rate_limited');
        if (!resp.ok) throw hotError('http_' + resp.status);
        return resp;
      }, function () { throw hotError('network'); });
  }

  // 后台检查并下载新版本到 localStorage；下载完成后在面板关闭时当场切换（见 maybeSwap）
  function checkHotUpdate(manual) {
    if (hot.busy) return Promise.resolve();
    hot.latest = '';
    var server = SHL.normalizeServer(state.settings.server);
    var skip = !SHL.hotUpdateEnabled(state.settings, CONFIG) ? 'disabled' : (!server ? 'no_server' : '');
    if (skip) {
      hot.status = skip;
      paintHot();
      if (manual) toast(hotStatusLine(), 3000);
      return Promise.resolve();
    }
    hot.busy = true;
    paintHot();
    var meta = null;
    return hotFetch(SHL.hotMetaUrl(server)).then(function (resp) {
      return resp.json();
    }).then(function (json) {
      meta = SHL.parseHotMeta(json);
      hot.latest = meta.version;
      var store = hotStore();
      var plan = SHL.planHotUpdate(meta, store, server, LOADER.bundled, LOADER.protocol);
      if (plan === 'not_newer' && store) {
        // 后端版本不高于内置版本：清掉旧缓存，避免将来误用
        try { win.localStorage.removeItem(LS_HOT); } catch (e) { /* ignore */ }
      }
      if (plan === 'cached' && LOADER.source === 'remote' && LOADER.running === meta.version) plan = 'current';
      if (plan !== 'download') { hot.status = plan; return null; }
      return hotFetch(SHL.hotScriptUrl(server, meta.version)).then(function (resp) {
        return resp.text();
      }).then(function (source) {
        var bad = SHL.validateHotScript(source, meta, LOADER.protocol);
        if (bad) throw hotError(bad);
        if (SHL.normalizeServer(state.settings.server) !== server || fx.isDisposed()) return;
        try {
          win.localStorage.setItem(LS_HOT, JSON.stringify(SHL.hotStoreEntry(server, meta, source, LOADER.protocol, Date.now())));
        } catch (e) { throw hotError('storage_full'); }
        hot.status = 'downloaded';
        markEmojiButtons();
        // 设置页里可能有未保存的输入：只刷新热更新状态行，不重建表单
        if (SHL.hotRefreshMode(state.view) === 'render') render();
      });
    }).catch(function (e) {
      hot.status = (e && e.code) || 'invalid_meta';
    }).then(function () {
      hot.busy = false;
      hot.checkedAt = Date.now();
      paintHot();
      if (hot.status === 'downloaded' || hot.status === 'cached') {
        // 面板关着就当场切换；开着则提示，等面板关闭后由 tick 切换
        if (requestSwap()) return;
        if (hot.status === 'downloaded' || manual) {
          toast('StickerHub v' + meta.version + ' 已下载，关闭表情面板后自动切换', 4000);
          return;
        }
      }
      if (manual && hot.status !== 'downloaded') toast(hotStatusLine(), 3000);
    });
  }

  // ---------------------------------------------------------------- 运行中切换版本（热更新当场生效）

  var swap = { wanted: false };

  function swapBlocker() {
    var phase = login.flow ? login.flow.flow.state().phase : 'idle';
    return SHL.hotSwapBlocker({
      disposed: fx.isDisposed(),
      panelOpen: Boolean(root.att) || state.overlayOpen,
      sending: fx.busy(),
      hotBusy: hot.busy,
      diagBusy: diag.busy || diag.countdown > 0 || up.busy,
      loginBusy: phase === 'starting' || phase === 'waiting',
      // 最近使用有待上传或正在同步的操作：等上传完成再切换
      recentBusy: recentTimer !== null || recentSync.state().inflight || Object.keys(recentFlushes).length > 0 ||
        emojiRecentTimer !== null || emojiRecentSync.state().inflight,
    });
  }

  function swapTarget() {
    return SHL.hotSwapTarget(hotStore(), {
      enabled: SHL.hotUpdateEnabled(state.settings, CONFIG),
      server: state.settings.server || CONFIG.defaultServer || '',
      bundledVersion: LOADER.bundled,
      protocol: LOADER.protocol,
      running: LOADER.running || STICKERHUB_LARK_VERSION,
    });
  }

  // 登记「有新版本待切换」并立即尝试一次；已切换返回 true
  function requestSwap() {
    if (!swapTarget()) return false;
    swap.wanted = true;
    return maybeSwap();
  }

  // 安全时机（面板关闭、没有进行中的发送 / 上传 / 热更新检查 / 诊断 / 登录）才切换
  function maybeSwap() {
    if (!swap.wanted || swapBlocker()) return false;
    swap.wanted = false;
    var entry = swapTarget();
    if (!entry) return false;
    switchTo(entry);
    return true;
  }

  /*
   * 卸载本版本后执行并启动新版本。新版本启动失败时：先调用它自己的 dispose()（若已登记），
   * 把该版本记为失败（与内置 Loader 的回退规则一致，不再执行），再重新启动本版本（切换前正在运行、
   * 已验证可用的版本）。下次打开飞书由内置 Loader 按原规则选择版本。
   */
  function switchTo(entry) {
    var before = { source: LOADER.source, running: LOADER.running, reason: LOADER.reason, error: LOADER.error };
    dispose();
    try {
      var exp = SHL.evaluateHotScript(entry.source, win, doc);
      if (exp.version !== entry.version || exp.protocol !== LOADER.protocol) {
        throw new Error('热更新脚本版本或协议与缓存记录不符');
      }
      LOADER.source = 'remote';
      LOADER.running = exp.version;
      LOADER.reason = '';
      LOADER.error = '';
      LOADER.swapFailed = '';
      LOADER.notice = { kind: 'switched', version: exp.version };
      exp.boot(win, doc, CONFIG);
      if (!win.__STICKERHUB_LARK__) throw new Error('热更新脚本没有启动');
    } catch (e) {
      var broken = win.__STICKERHUB_LARK__;
      if (broken && broken !== instance && typeof broken.dispose === 'function') {
        try { broken.dispose(); } catch (_) { /* ignore */ }
      }
      clearInstanceSlot();
      var name = String((e && e.name) || 'Error');
      Object.keys(before).forEach(function (k) { LOADER[k] = before[k]; });
      LOADER.swapFailed = entry.version;
      LOADER.swapError = name;
      LOADER.notice = { kind: 'failed', version: entry.version };
      try { win.localStorage.setItem(LS_HOT, JSON.stringify(SHL.markHotFailed(entry, name, Date.now()))); } catch (_) { /* ignore */ }
      try { console.error('[StickerHub] 切换到热更新版本失败，继续运行 v' + STICKERHUB_LARK_VERSION, e); } catch (_) { /* ignore */ }
      stickerhubLarkBoot(win, doc, CONFIG);
    }
  }

  // 启动后提示上一次运行中切换的结果（由切换前的版本写入共享的 LOADER.notice）
  function showSwapNotice() {
    var n = LOADER.notice;
    if (!n || typeof n !== 'object') return;
    LOADER.notice = null;
    if (n.kind === 'switched' && n.version === STICKERHUB_LARK_VERSION) {
      toast('StickerHub 已更新到 v' + STICKERHUB_LARK_VERSION, 3000);
    } else if (n.kind === 'failed') {
      toast('StickerHub v' + n.version + ' 启动失败，已继续使用 v' + STICKERHUB_LARK_VERSION, 4500);
    }
  }

  function clearInstanceSlot() {
    try { delete win.__STICKERHUB_LARK__; } catch (e) { win.__STICKERHUB_LARK__ = undefined; }
  }

  // 卸载约定：撤销本版本登记的全部副作用，页面恢复到未注入的状态；重复调用无副作用
  function dispose() {
    if (fx.isDisposed()) return;
    fx.dispose();
    if (win.__STICKERHUB_LARK__ === instance) clearInstanceSlot();
  }

  function clearHotCache() {
    try { win.localStorage.removeItem(LS_HOT); } catch (e) { /* ignore */ }
    hot.status = '';
    hot.latest = '';
    paintHot();
    toast('已清除下载的热更新版本，重新打开飞书后运行内置版本', 3500);
  }

  function hotSummary() {
    var store = hotStore();
    return {
      enabled: SHL.hotUpdateEnabled(state.settings, CONFIG),
      lockedOff: Boolean(CONFIG.hotUpdate === false),
      source: String(LOADER.source || ''),
      running: String(LOADER.running || STICKERHUB_LARK_VERSION),
      bundled: String(LOADER.bundled || ''),
      protocol: LOADER.protocol,
      reason: String(LOADER.reason || ''),
      error: String(LOADER.error || ''),
      cachedVersion: store && typeof store.source === 'string' ? String(store.version || '') : '',
      failedVersion: store && store.failed ? String(store.failed.version || '') : '',
      swapFailed: String(LOADER.swapFailed || ''),
      swapError: String(LOADER.swapError || ''),
      lastStatus: hot.status,
    };
  }

  function paintHot() {
    var line = root.hotLine;
    if (!line) return;
    line.textContent = hotStatusLine();
    line.style.display = line.textContent ? '' : 'none';
  }

  function renderHotSettings(box, hotBox) {
    box.appendChild(el('div', { class: 'shl-section', text: '热更新' }));
    var locked = CONFIG.hotUpdate === false;
    if (locked) hotBox.disabled = true;
    box.appendChild(el('label', {}, [hotBox, doc.createTextNode(' 启用热更新（自动从后端获取新版侧边栏）')]));
    box.appendChild(el('div', {
      class: 'shl-hint',
      text: (locked ? '注入时已用 --no-hot-update 关闭热更新；之后的更新与重注会沿用该选择，需在更新命令末尾加 --hot-update 才能重新开启。' :
        '新版本在后台下载，关闭表情面板后自动切换，不用重开飞书；关闭即安全模式，只运行注入时的内置版本。' +
        '热更新版本出错时自动回退，出错的版本不再使用。') +
        ' ' + SHL.hotStatusText(LOADER) + '。',
    }));
    root.hotLine = el('div', { class: 'shl-hint' });
    box.appendChild(root.hotLine);
    var store = hotStore();
    box.appendChild(el('div', { class: 'shl-row' }, [
      el('button', { text: '检查热更新', onclick: function () { checkHotUpdate(true); } }),
      store ? el('button', { text: '清除已下载版本', onclick: clearHotCache }) : null,
    ]));
    paintHot();
  }

  function recentList() {
    return SHL.recentView(state.recentStore, currentFp());
  }

  // ---------------------------------------------------------------- 最近使用同步

  var RECENT_PUSH_DELAY_MS = 1500;
  var RECENT_PULL_INTERVAL_MS = 20 * 1000;
  var recentTimer = null;

  var recentSync = SHL.createRecentSync({
    fetch: function (url, init) { return fx.fetch(url, init); },
    now: function () { return Date.now(); },
    context: function () {
      return {
        server: SHL.normalizeServer(state.settings.server),
        fp: currentFp(),
        token: String(state.settings.token || '').trim(),
      };
    },
    getStore: function () { return state.recentStore; },
    setStore: function (store) {
      state.recentStore = store;
      save(LS_RECENT, store);
    },
    onApplied: function () {
      // 其他设备的包排序：本次打开面板后还没有发送过时才采用（不在用户浏览时重排）
      if (!state.sentThisOpen && root.att) state.usageSnapshot = packUsage();
      if (state.overlayOpen && state.view === 'grid') renderContent();
    },
  });

  // 记录一次本机操作（使用 / 移除）：立即写入本机缓存，稍后合并上传
  function recordRecent(op) {
    state.recentStore = SHL.recordRecentOp(state.recentStore, op, currentFp(), Date.now());
    save(LS_RECENT, state.recentStore);
    fx.clear(recentTimer);
    recentTimer = fx.timeout(function () { recentTimer = null; recentSync.sync(); }, RECENT_PUSH_DELAY_MS);
  }

  // 打开表情面板、同步贴纸包后：节流拉取其他设备的更新
  function maybeSyncRecent() {
    if (Date.now() - recentSync.state().lastAttemptAt < RECENT_PULL_INTERVAL_MS) return;
    recentSync.sync();
  }

  function findPack(id) {
    var list = packs();
    for (var i = 0; i < list.length; i++) if (String(list[i].id) === String(id)) return list[i];
    return null;
  }

  // ---------------------------------------------------------------- send

  var sendFlow = SHL.createSendFlow({
    snapshot: function () {
      return {
        fp: currentFp(), server: state.settings.server, token: String(state.settings.token || '').trim(),
        panel: root.att, // 点击时所在的面板，用于「发送后关闭」只关这一个
        touch: sendTouch, // 发送成功后要移到组内最前的包（只在包自己的分区里发送时有值）
      };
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
  // 发送目标核对：绑定输入框仍在页面上，且其输入区仍在当前面板正下方
  function checkTarget() {
    var att = root.att;
    var editor = att && att.editor;
    var area = editor && editor.closest ? editor.closest(SHL.CHAT_AREA_SEL) : null;
    var scroller = root.scroller ? SHL.rectOf(root.scroller) : null;
    return SHL.sendTargetStatus(att, {
      attached: SHL.isPanelOpen(att, getStyle),
      connected: Boolean(editor && editor.isConnected),
      near: Boolean(area && SHL.isChatPanelGeometry(scroller, [SHL.rectOf(area)])),
    });
  }

  var sendTouch = '';

  // touch：发送成功后要移到组内最前的包排序标识（SHL.packTouchOf），从最近使用 / 收藏 / 搜索发送时为空
  function sendItem(pack, item, asImage, forceUpload, native, touch) {
    if (asImage) {
      if (native && !SHL.isHttpUrl(item.url)) toast('这张飞书原生贴纸没有可读取的图片，无法复制，请直接点击发送', 3000);
      else copyAsImage(item, '');
      return;
    }
    var status = checkTarget();
    if (status !== 'ok') {
      toast(status === 'unbound' || status === 'moved'
        ? '无法确认这个表情面板属于哪个会话：请关闭面板后在目标会话的输入框工具栏重新点开表情按钮'
        : '表情面板已关闭，请重新点开表情按钮', 4000);
      return;
    }
    var editor = root.att.editor;
    var resolved = resolveSender(editor);
    if (!resolved.fn) {
      toast(resolved.status === 'none'
        ? '未找到发送入口：请关闭表情面板后重新点开一次，再点贴纸'
        : '无法确认要发送到哪个会话：请先点一下目标会话的输入框，再点贴纸', 4000);
      return;
    }
    // 发送与上传期间登记为进行中：切换版本要等它们结束。snapshot() 在 send 开始时同步读取 sendTouch
    sendTouch = touch || '';
    try {
      if (native) fx.hold(sendFlow.sendNative(resolved.fn, pack, item));
      else fx.hold(sendFlow.send(resolved.fn, pack, item, forceUpload));
    } finally {
      sendTouch = '';
    }
  }

  // 从 ❤️ 收藏 / 原生包发送的原生贴纸只带原图地址（可能过期）：最近使用里已有同一张的持久缩略图时保留它
  function keepRecentPreview(n) {
    if (SHL.safeThumb(n.preview)) return n;
    var old = recentList().filter(function (e) { return e && typeof e === 'object' && e.key === n.key; })[0];
    if (!old || !SHL.safeThumb(old.preview)) return n;
    return { kind: 'native', key: n.key, width: n.width || old.width, height: n.height || old.height, preview: old.preview };
  }

  function afterSend(ctx, pack, item) {
    var entry = item.native ? keepRecentPreview(item.native) : SHL.recentId(pack.id, item.id);
    // 从统一面板发送的原生贴纸：把原图缓存到本机，「最近使用」与原生面板一样清晰（同 AKKIA-794 的原图缓存）
    if (item.native && item.raw && SHL.isHttpUrl(item.url)) captureNativeImage(item.key, item.url);
    // 发送途中切换了登录凭据时不记录，避免把上一个账号的使用记到新账号名下
    if (ctx.fp === currentFp()) {
      recordRecent({ op: 'use', entry: entry });
      // 在包自己的分区里发送：记下该包的最近发送时间（下次打开面板时移到组内最前）
      if (ctx.touch) {
        recordRecent({ op: 'pack', id: ctx.touch });
        state.sentThisOpen = true;
      }
    }
    var att = root.att;
    if (SHL.closeAfterSendEnabled(state.settings) && SHL.shouldClosePanel(ctx, att, SHL.isPanelOpen(att, getStyle))) {
      closeNativePanel(att);
    } else {
      render();
    }
  }

  // 读取原图并经飞书客户端上传，返回 { key, width, height }
  function uploadItem(item) {
    var call = sdkUploader();
    if (!call) return Promise.reject(new Error('当前飞书版本不支持客户端上传'));
    return fx.fetch(item.url, { credentials: 'omit', cache: 'force-cache', referrerPolicy: 'no-referrer' })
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
      fx.fetch(url, {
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
    fx.hold(copyImage(item, prefix));
  }

  function copyImage(item, prefix) {
    return fx.fetch(item.url, { credentials: 'omit', cache: 'force-cache', referrerPolicy: 'no-referrer' })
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

  function img(src, alt) {
    // 签名 URL 过期时自动刷新一次
    var node = el('img', {
      alt: alt || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer',
      onerror: function () {
        if (packs().length && !state.loading && Date.now() - state.cache.fetchedAt > 60 * 1000) syncPacks(true);
      },
    });
    node.src = src;
    return node;
  }

  var NATIVE_PREVIEW_HINT = '这张飞书原生贴纸暂时没有可用的预览图，点击仍会发送原来那张贴纸。\n' +
    '在 ❤️ 收藏或飞书贴纸包里再发送一次这张贴纸，即可刷新预览；不需要的记录可右键选择「从最近使用移除」。';

  function nativePlaceholder() {
    return el('span', { class: 'shl-ph', title: NATIVE_PREVIEW_HINT }, [
      el('span', { text: '🖼' }),
      el('span', { class: 'shl-ph-text', text: '预览失效' }),
    ]);
  }

  /*
   * 飞书原生贴纸的图片（「最近使用」与 ❤️ 收藏区共用）：来源顺序见 SHL.nativeImageSources。
   * 先同步显示贴纸数据里的原图地址或兜底缩略图，再异步查原图缓存，命中后换成原图 / 动图；
   * 当前来源加载失败时换下一个，全部失败时换成「预览失效」占位（点击照常按 key 重发）。
   */
  /*
   * 飞书原生贴纸的图片（「最近使用」、❤️ 收藏与原生包共用）：来源顺序见 SHL.nativeImageSources，
   * 另外叠加两层：本机原图缓存，以及从已渲染的原生格子借来的地址（harvest）。
   * 当前来源加载失败时换下一个，全部失败时换成占位（点击照常按 key 重发）。
   * meta：{ section, index, placeholder }，section / index 用于诊断里每格的加载结果，placeholder 为自定义占位。
   */
  var cellLog = {};
  function nativeStickerImg(sticker, meta) {
    var m = meta || {};
    var makePh = typeof m.placeholder === 'function' ? m.placeholder : nativePlaceholder;
    // 同一分区类别下按包序号（set，原生包在列表中的位置，不是包标识）与格子序号区分
    var setNo = typeof m.set === 'number' && m.set >= 0 ? Math.floor(m.set) : -1;
    var logKey = m.section ? m.section + ':' + setNo + ':' + toIntUi(m.index) : '';
    var lastFailed = ''; // 最后一个加载失败的来源：所有来源都失败时记为「该来源 / error」，与从未有来源区分
    var log = function (source, result) {
      if (!logKey) return;
      var row = { section: m.section, index: toIntUi(m.index), source: source, result: result };
      if (setNo >= 0) row.set = setNo;
      cellLog[logKey] = row;
    };
    var src = SHL.nativeImageSources(sticker);
    if (!src) { log('none', 'no_source'); return makePh(); }
    var chain = SHL.nativeSourceChain(src);
    // 叠加在常规来源之上的两层：原图缓存与借来的原生地址，各为 { url, anim }；按 SHL.pickNativeOverlay 取用
    var over = { cache: null, live: null };
    var visible = null; // 当前挂在格子里的节点：图片或占位
    var view = {};
    var kindOf = function (cur) {
      if (cur.kind !== 'cache') return SHL.nativeSourceKind(src, cur);
      var top = SHL.pickNativeOverlay(over.cache, over.live);
      return (top && top.from === 'live' ? 'live' : 'cache') + (top && top.anim ? '_anim' : '');
    };
    var node = el('img', {
      alt: '', decoding: 'async', referrerpolicy: 'no-referrer', 'data-shl-native-key': src.key,
      onload: function () { log(kindOf(chain.current()), 'ok'); },
      onerror: function () {
        var cur = chain.current();
        lastFailed = kindOf(cur);
        log(lastFailed, 'error');
        if (cur.kind !== 'cache') return show(chain.fail());
        // 叠加层加载失败：借来的地址只撤掉借用，原图缓存删掉这条；再看另一层，都没有时回到常规来源
        var top = SHL.pickNativeOverlay(over.cache, over.live);
        if (top && top.from === 'live') {
          over.live = null;
          var b = harvest.srcByKey[src.key];
          if (b && b.url === top.url) delete harvest.srcByKey[src.key];
        } else {
          over.cache = null;
          nativeImageBroken(src.key);
        }
        applyOverlay();
      },
    });
    var ph = makePh();
    ph.setAttribute('data-shl-native-key', src.key);
    node.shlNativeView = view;
    ph.shlNativeView = view;
    var show = function (cur) {
      var next = cur.kind === 'none' ? ph : node;
      if (cur.kind !== 'none') {
        node.src = cur.kind === 'cache' ? cur.url : thumbSrc(cur.url);
        log(kindOf(cur), 'pending');
      } else if (lastFailed) {
        log(lastFailed, 'error'); // 所有来源都加载失败：保留最后失败的来源
      } else {
        log('none', 'no_source');
      }
      if (visible && visible !== next && visible.parentNode) visible.parentNode.replaceChild(next, visible);
      visible = next;
    };
    var applyOverlay = function () {
      var top = SHL.pickNativeOverlay(over.cache, over.live);
      var cur = chain.current();
      // 没有变化时不重设 src（避免同一张图重新加载）
      if (visible && (top ? cur.kind === 'cache' && cur.url === top.url : cur.kind !== 'cache')) return;
      show(chain.setCache(top ? top.url : ''));
    };
    // 原图缓存（首次渲染时查库，或记录后缓存刚写入）到达时叠加显示；加载失败由 onerror 恢复
    view.useCache = function (url, anim) {
      if (!url) return;
      over.cache = { url: url, anim: Boolean(anim) };
      applyOverlay();
    };
    // 从已渲染的原生格子 / 聊天消息借来的地址：静态图不盖过原图缓存，动图盖过静态的原图缓存
    view.useLive = function (url, anim) {
      if (!url) return;
      over.live = { url: url, anim: Boolean(anim) };
      applyOverlay();
    };
    var cached = nativeImagePool.get(src.key);
    var borrowed = harvest.srcByKey[src.key];
    if (cached) over.cache = { url: cached, anim: Boolean(nativeImageAnim[src.key]) };
    if (borrowed) over.live = { url: borrowed.url, anim: borrowed.anim };
    applyOverlay();
    if (!cached) nativeImageUrl(src.key).then(function (url) { view.useCache(url, nativeImageAnim[src.key]); });
    return visible;
  }

  function toIntUi(v) {
    var n = Number(v);
    return isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }


  // ---------------------------------------------------------------- native image cache（原生贴纸原图，IndexedDB）
  /*
   * 以图片 key 为主键缓存原生贴纸原图（Blob），供「最近使用」与 ❤️ 收藏区显示原图 / 动图。
   * 只在本机保存，不上传、不同步；条目数超过上限时按写入时间淘汰最旧的。数据库不可用时全部退化为无缓存。
   */
  var NATIVE_IMAGE_DB = 'stickerhub-lark';
  var NATIVE_IMAGE_STORE = 'nativeImages';
  var nativeImageDbPromise = null;
  // key → 原图 blob: 地址（限量，超出时撤销最久未用的；卸载时 close 全部撤销且不再生成）
  var nativeImagePool = SHL.createUrlPool(win.URL, SHL.NATIVE_IMAGE_CACHE_MAX);
  var nativeImageMiss = {}; // key → true：本次会话已确认没有缓存，避免每次渲染都查库
  var nativeImageAnim = {}; // key → true：本机原图缓存里的是动图（写入时按字节判断）
  var nativeCapturing = {}; // 正在读取的借用地址，避免同一地址重复请求

  function nativeImageDb() {
    if (nativeImageDbPromise) return nativeImageDbPromise;
    nativeImageDbPromise = new Promise(function (resolve) {
      var idb = win.indexedDB;
      if (!idb || typeof idb.open !== 'function' || fx.isDisposed()) return resolve(null);
      var req;
      try { req = idb.open(NATIVE_IMAGE_DB, 1); } catch (e) { return resolve(null); }
      req.onupgradeneeded = function () {
        try {
          if (!req.result.objectStoreNames.contains(NATIVE_IMAGE_STORE)) {
            req.result.createObjectStore(NATIVE_IMAGE_STORE, { keyPath: 'key' });
          }
        } catch (e) { /* ignore */ }
      };
      req.onsuccess = function () {
        var db = req.result;
        if (fx.isDisposed()) { try { db.close(); } catch (e) { /* ignore */ } return resolve(null); }
        fx.onDispose(function () { try { db.close(); } catch (e) { /* ignore */ } });
        resolve(db);
      };
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
    return nativeImageDbPromise;
  }

  // 在一个事务里执行 fn(store)，结束后以 fn 设置的 result 结算；任何失败都结算为 null
  function nativeImageTx(mode, fn) {
    return nativeImageDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        var box = { result: null };
        var tx;
        try {
          tx = db.transaction(NATIVE_IMAGE_STORE, mode);
          fn(tx.objectStore(NATIVE_IMAGE_STORE), box);
        } catch (e) { return resolve(null); }
        tx.oncomplete = function () { resolve(box.result); };
        tx.onerror = function () { resolve(null); };
        tx.onabort = function () { resolve(null); };
      });
    });
  }

  // 按 key 取原图缓存的 blob: 地址；没有缓存、数据库不可用或已卸载时结算为空串
  function nativeImageUrl(key) {
    var have = nativeImagePool.get(key);
    if (have) return Promise.resolve(have);
    if (nativeImageMiss[key]) return Promise.resolve('');
    return fx.hold(nativeImageTx('readonly', function (store, box) {
      var req = store.get(key);
      req.onsuccess = function () { box.result = req.result || null; };
    })).then(function (rec) {
      if (fx.isDisposed()) return '';
      if (!rec || !SHL.acceptNativeImage(rec.blob)) { nativeImageMiss[key] = true; return ''; }
      nativeImageAnim[key] = rec.anim === true;
      return nativeImagePool.get(key) || nativeImagePool.put(key, rec.blob);
    }, function () { return ''; });
  }

  // 缓存的原图无法解码：撤销地址并删掉这条缓存，之后按其他来源显示
  function nativeImageBroken(key) {
    nativeImagePool.drop(key);
    nativeImageMiss[key] = true;
    delete nativeImageAnim[key];
    nativeImageTx('readwrite', function (store) { store.delete(key); });
  }

  // 面板里正在显示这个 key 的原生贴纸图片（含占位）的切换控制
  function nativeViewsFor(key) {
    if (!root.overlay) return [];
    var out = [];
    Array.prototype.forEach.call(root.overlay.querySelectorAll('[data-shl-native-key]'), function (n) {
      if (n.getAttribute('data-shl-native-key') === key && n.shlNativeView && out.indexOf(n.shlNativeView) === -1) {
        out.push(n.shlNativeView);
      }
    });
    return out;
  }

  /*
   * 缓存原图：读取原生格子 / 聊天消息里飞书已加载出的图片（blob:、http(s) 或学到的飞书图片协议，经登记器请求），
   * 类型与大小合规才写入，并按字节记下是不是动图：已缓存动图时不用静态图覆盖；写入后淘汰超出上限的旧条目。
   * 读出的动图标志同时校正借用记录（类名提示可能不准）。只有面板里正显示这个 key 时才生成 blob: 地址并
   * 经各自的切换控制换上，否则留给下次渲染按需读取。写入经登记器保护，卸载后不再结算、不生成地址。
   * 自定义协议不支持读取时（请求失败）只记失败计数，格子照常显示借来的地址，缓存兜底保持现状。
   */
  function captureNativeImage(key, src) {
    if (!key || !src || nativeImageAnim[key] || nativeCapturing[src]) return;
    nativeCapturing[src] = true;
    var done = function () { delete nativeCapturing[src]; };
    var got = null;
    fx.fetch(src).then(function (resp) {
      return resp && resp.ok ? resp.blob() : null;
    }).then(function (blob) {
      if (!SHL.acceptNativeImage(blob)) { harvest.fetchFail++; return null; }
      harvest.fetchOk++;
      got = { blob: blob, anim: false };
      return typeof blob.arrayBuffer === 'function' ? blob.arrayBuffer() : null;
    }, function () { harvest.fetchFail++; return null; }).then(function (buf) {
      if (!got || fx.isDisposed()) return null;
      got.anim = Boolean(buf) && SHL.isAnimatedImage(new Uint8Array(buf));
      if (got.anim) harvest.animBytes++;
      var b = harvest.srcByKey[key];
      if (b && b.url === src && b.anim !== got.anim) {
        b.anim = got.anim;
        nativeViewsFor(key).forEach(function (v) { v.useLive(b.url, b.anim); });
      }
      return fx.hold(nativeImageTx('readwrite', function (store, box) {
        var old = store.get(key);
        old.onsuccess = function () {
          if (old.result && old.result.anim === true && !got.anim) return; // 已缓存动图，不用静态图覆盖
          store.put({ key: key, blob: got.blob, at: Date.now(), anim: got.anim });
          box.result = got;
          var all = store.getAll();
          all.onsuccess = function () {
            SHL.nativeImageEvictions((all.result || []).map(function (r) { return { key: r.key, at: r.at }; }))
              .forEach(function (k) { if (k !== key) { store.delete(k); nativeImagePool.drop(k); delete nativeImageAnim[k]; } });
          };
        };
      }));
    }).then(function (saved) {
      done();
      if (!saved || fx.isDisposed()) return;
      delete nativeImageMiss[key];
      nativeImageAnim[key] = saved.anim;
      nativeImagePool.drop(key); // 旧地址指向旧字节，换新
      var views = nativeViewsFor(key);
      if (!views.length) return;
      var url = nativeImagePool.put(key, saved.blob);
      if (url) views.forEach(function (v) { v.useCache(url, saved.anim); });
    }).catch(function () { done(); /* 缓存是增强项：失败时保持兜底预览 */ });
  }

  // 持久缩略图按内容复用 blob: 地址（页面 CSP 通常放行 blob: 图片）；无法转换时直接使用 data: 地址
  var thumbUrls = {};
  var thumbOrder = [];
  function thumbSrc(src) {
    if (!SHL.safeThumb(src)) return src;
    if (thumbUrls[src]) return thumbUrls[src];
    var U = win.URL;
    var blob = U && typeof U.createObjectURL === 'function' ? SHL.dataUrlToBlob(src, win.atob, win.Blob) : null;
    if (!blob) return src;
    var url;
    try { url = U.createObjectURL(blob); } catch (e) { return src; }
    thumbUrls[src] = url;
    thumbOrder.push(src);
    while (thumbOrder.length > 80) {
      var old = thumbOrder.shift();
      try { U.revokeObjectURL(thumbUrls[old]); } catch (e) { /* ignore */ }
      delete thumbUrls[old];
    }
    return url;
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  // 底栏封面（不触发同步刷新）；加载失败时换成包名前两个字
  function coverImg(src, name, hub) {
    if (hub) return img(src, name);
    var node = el('img', {
      alt: name || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer',
      onerror: function () { if (node.parentNode) node.parentNode.replaceChild(el('span', { text: String(name || '').slice(0, 2) }), node); },
    });
    node.src = src;
    return node;
  }

  function render() {
    if (!root.bar || fx.isDisposed()) return;
    renderTop();
    root.overlay.className = 'shl-overlay' + (state.overlayOpen ? ' open' : '');
    if (!state.overlayOpen) return;
    var grid = state.view === 'grid';
    root.search.className = 'shl-search' + (grid ? ' open' : '');
    root.searchInput.placeholder = state.panelTab === 'emoji' ? '搜索 Emoji（中文名、拼音或英文）' : '搜索 StickerHub 贴纸（emoji 或包名）';
    if (root.searchInput.value !== state.query) root.searchInput.value = state.query;
    renderContent();
  }

  // 内容区上方：更新横幅与状态提示（未登录、同步中、出错）。不放进滚动区，滚动流坐标从 0 开始
  function paintBanner() {
    clear(root.banner);
    if (!state.overlayOpen || state.view !== 'grid') return;
    var banner = renderUpdateBanner();
    if (banner) root.banner.appendChild(banner);
    var msg = statusMessage();
    if (msg) root.banner.appendChild(el('div', { class: 'shl-msg', text: msg }));
  }

  // 顶栏：当前页签高亮（覆盖层关闭、露出原生面板时「Emoji」高亮）；有新版本时「表情」带红点
  function renderTop() {
    var stickers = state.overlayOpen && state.panelTab === 'stickers';
    root.modeStickers.className = 'shl-mode' + (stickers ? ' active' : '') + (pendingUpdate() ? ' shl-dot' : '');
    root.modeEmoji.className = 'shl-mode' + (stickers ? '' : ' active');
  }

  function toggleSettings() {
    state.view = state.view === 'settings' ? 'grid' : 'settings';
    state.query = '';
    render();
  }

  function backToGrid() {
    state.view = 'grid';
    render();
  }

  // ---------------------------------------------------------------- 滚动流（按需渲染）

  var flow = { sections: [], layout: null, rendered: {}, list: null };
  var CELL_GAP_PX = 16;

  function packUsage() { return SHL.packUseView(state.recentStore, currentFp()); }

  function currentSections(query) {
    if (state.panelTab === 'emoji') {
      return SHL.buildEmojiSections({
        recent: state.emojiRecentSnapshot || emojiRecentList(), native: state.emoji.native, packs: state.emoji.packs, query: query,
      });
    }
    var nat = state.native;
    var live = [nat.favorites].concat(nat.sets.map(function (s) { return s.entries; }));
    return SHL.buildSections({
      recent: SHL.withLiveNativeImages(SHL.resolveRecent(recentList(), packs()), live),
      favorites: nat.favorites,
      packs: packs(),
      nativeSets: nat.sets,
      usage: state.usageSnapshot || packUsage(),
      query: query,
    });
  }

  function resetScroll() {
    if (root.content) root.content.scrollTop = 0;
    var emoji = state.panelTab === 'emoji';
    state.section = state.query ? (emoji ? 'e-search' : 'search') : (emoji ? 'e-recent' : 'recent');
  }

  function statusMessage() {
    if (state.error) return state.error;
    if (!currentFp()) return '未登录 StickerHub：点左下角 ⚙ 登录后同步贴纸（飞书收藏与飞书贴纸包不需要登录）';
    if (state.loading && !packs().length) return '同步中…';
    return '';
  }

  function renderContent() {
    var content = root.content;
    root.diag = null;
    closeMenu();
    var keep = content.scrollTop || 0;
    clear(content);
    flow.rendered = {};
    flow.list = null;
    flow.layout = null;
    paintBanner();
    if (state.view === 'settings') {
      content.appendChild(renderSettings());
      renderNav(currentSections(''));
      return;
    }
    flow.sections = currentSections(state.query);
    var width = content.clientWidth || (SHL.rectOf(root.overlay) || {}).w || 420;
    var emojiTab = state.panelTab === 'emoji';
    var columns = emojiTab ? SHL.EMOJI_COLUMNS : SHL.GRID_COLUMNS;
    // Emoji 行高固定为原生面板的行距；贴纸格子按宽度均分
    var cellSize = emojiTab ? SHL.EMOJI_ROW_PX : Math.max(40, Math.floor((width - CELL_GAP_PX) / columns));
    flow.layout = SHL.layoutRows(flow.sections, { cellSize: cellSize, columns: columns });
    flow.list = el('div', { class: 'shl-vlist' });
    flow.list.style.height = px(SHL.flowHeight(flow.layout, content.clientHeight));
    content.appendChild(flow.list);
    content.scrollTop = keep;
    paintRows();
    renderNav(state.query ? currentSections('') : flow.sections);
  }

  // 只渲染可见区域附近的行：移出范围的行删除，进入范围的行补上（已渲染的保留，图片不重新加载）
  function paintRows() {
    if (!flow.list || !flow.layout) return;
    var c = root.content;
    // 视口高度可能在面板重新定位后变化：同步补足底部空白
    var h = px(SHL.flowHeight(flow.layout, c.clientHeight));
    if (flow.list.style.height !== h) flow.list.style.height = h;
    var range = SHL.visibleRows(flow.layout, c.scrollTop, c.clientHeight || 400);
    Object.keys(flow.rendered).forEach(function (k) {
      var i = Number(k);
      if (i >= range.start && i < range.end) return;
      var n = flow.rendered[k];
      if (n.parentNode) n.parentNode.removeChild(n);
      delete flow.rendered[k];
    });
    for (var i = range.start; i < range.end; i++) {
      if (!flow.rendered[i]) flow.rendered[i] = flow.list.appendChild(rowNode(flow.layout.rows[i]));
    }
  }

  function onContentScroll() {
    if (state.view !== 'grid' || !flow.layout) return;
    closeMenu();
    paintRows();
    if (state.query) return;
    var key = SHL.sectionAt(flow.layout, root.content.scrollTop);
    if (key && key !== state.section) {
      state.section = key;
      highlightNav();
    }
  }

  function emptyHint(s) {
    if (s.kind === 'search') return '没有匹配的贴纸';
    if (s.kind === 'emoji-search') return '没有匹配的 Emoji';
    if (s.kind === 'emoji-recent') return '还没有最近使用的 Emoji';
    if (s.kind === 'emoji-native') return '暂时没读到飞书表情，可以先在飞书原生 Emoji 页里点选';
    if (s.kind === 'recent') {
      return packs().length || state.native.favorites ? '还没有最近使用的贴纸' :
        currentFp() ? '暂无贴纸包：在 Telegram 机器人登记表情包，并在 Web 控制台启用同步' : '还没有最近使用的贴纸';
    }
    if (s.kind === 'favorites') {
      return s.unavailable ? '暂时没读到飞书收藏：点顶栏「Emoji」，在飞书原生面板里打开一次 ❤️ 收藏后再回来' :
        '还没有飞书收藏，点 ＋ 添加';
    }
    return '这个包里没有可用的贴纸';
  }

  function rowNode(row) {
    var style = 'top:' + row.top + 'px;height:' + row.height + 'px';
    var s = row.section;
    if (row.type === 'header') {
      var count = s.kind === 'search' || s.kind === 'emoji-search' ? s.entries.length : s.count;
      return el('div', { class: 'shl-row-h', style: style, title: s.kind === 'pack' || s.kind === 'lark' ? s.title : '' }, [
        el('span', { class: 'shl-sec-name', text: (s.icon ? s.icon + ' ' : '') + s.title }),
        count != null ? el('span', { class: 'shl-sec-count', text: String(count) }) : null,
      ]);
    }
    if (row.type === 'empty') {
      // 原生 Emoji 读不到（分组、本机缓存与 SDK 都不可用）时给出直接切回飞书原生 Emoji 页的按钮
      if (s.kind === 'emoji-native' && s.unavailable) {
        return el('div', { class: 'shl-row-e', style: style }, [
          el('span', { text: emptyHint(s) + ' ' }),
          el('button', { class: 'shl-link-btn shl-native-emoji', text: '打开飞书原生 Emoji', onclick: showNativeEmoji }),
        ]);
      }
      return el('div', { class: 'shl-row-e', style: style, text: emptyHint(s) });
    }
    var emojiRow = String(s.kind).indexOf('emoji') === 0;
    return el('div', { class: 'shl-row-c' + (emojiRow ? ' shl-row-emoji' : ''), style: style }, row.cells.map(function (e) {
      return emojiRow ? emojiCellNode(e) : cellNode(s, e);
    }));
  }

  function cellTitle(e) {
    if (e.native) return e.pack.name + '\n右键：更多操作';
    return (e.item.emoji || '') + ' · ' + e.pack.name + (e.item.key ? '' : '（首次发送会先上传到飞书）') +
      '\nShift+点击：复制为图片；Alt+点击：重新上传后发送；右键：更多操作';
  }

  function cellNode(section, e) {
    if (e.add) {
      return el('button', { class: 'shl-cell shl-add', title: '添加到飞书收藏（由飞书选择并上传图片）', text: '＋', onclick: addFavorite });
    }
    return el('button', {
      class: 'shl-cell', title: cellTitle(e),
      onclick: function (ev) { sendEntry(section, e, ev.shiftKey, ev.altKey); },
      oncontextmenu: function (ev) { openMenu(ev, section, e); },
    }, [e.native ? nativeStickerImg(SHL.nativeImageInput(e.item), {
      section: cellSection(section), index: section.entries.indexOf(e), set: setOrdinal(section),
    }) :
      img(e.item.thumbUrl, e.item.emoji)]);
  }

  // 发送：只有在包自己的分区里发送才把该包移到组内最前（见 SHL.packTouchOf）
  function sendEntry(section, e, asImage, forceUpload) {
    sendItem(e.pack, e.item, asImage, forceUpload, e.native, SHL.packTouchOf(section));
  }

  // ---------------------------------------------------------------- 底栏

  function navTitle(s) {
    if (s.kind === 'recent' || s.kind === 'emoji-recent') return '最近使用';
    if (s.kind === 'emoji-native') return '飞书表情 · ' + s.title;
    if (s.kind === 'emoji-pack') return 'Emoji 包 · ' + s.title + '（' + s.count + '）';
    if (s.kind === 'favorites') return '飞书收藏';
    return (s.kind === 'lark' ? '飞书贴纸包 · ' : 'StickerHub · ') + s.title + '（' + s.count + '）';
  }

  // 原生包在读到的包列表里的位置（诊断用，不输出包标识）；不是原生包时为 -1
  function setOrdinal(section) {
    if (!section || section.kind !== 'lark') return -1;
    var sets = state.native.sets || [];
    for (var i = 0; i < sets.length; i++) if (sets[i].setId === section.setId) return i;
    return -1;
  }

  // 诊断里的分区类别：原生格子只会出现在 ❤️、原生包与最近使用（搜索只搜 StickerHub 贴纸）
  function cellSection(section) {
    return section.kind === 'favorites' ? 'favorites' : section.kind === 'lark' ? 'lark' : 'recent';
  }

  /*
   * 原生包的底栏封面：优先用原生底栏该包页签上已加载的图标；没有时用包里第一张贴纸（走原生贴纸图片来源，
   * 可用原图缓存 / 借来的地址）；都不行时显示包名前两个字。封面数据里的地址在我们的节点里通常加载不了。
   */
  function larkCover(s) {
    var text = function () { return el('span', { text: s.title.slice(0, 2) }); };
    var fromSticker = function () {
      if (s.entries[0]) {
        return nativeStickerImg(SHL.nativeImageInput(s.entries[0].item), { section: 'nav', index: 0, set: setOrdinal(s), placeholder: text });
      }
      return text();
    };
    var live = harvest.icons[s.setId];
    if (live) {
      var node = el('img', {
        alt: s.title, decoding: 'async', referrerpolicy: 'no-referrer',
        onerror: function () {
          if (harvest.icons[s.setId] === live) delete harvest.icons[s.setId];
          if (node.parentNode) node.parentNode.replaceChild(fromSticker(), node);
        },
      });
      node.src = live;
      return node;
    }
    if (s.entries[0]) return fromSticker();
    return s.cover ? coverImg(s.cover, s.title, false) : text();
  }


  function renderNav(sections) {
    var update = pendingUpdate();
    root.navSettings.className = 'shl-navbtn' + (state.view === 'settings' ? ' active' : '') + (update ? ' shl-dot' : '');
    root.navSettings.title = update ? 'StickerHub 设置（有新版本）' : 'StickerHub 设置';
    clear(root.navTabs);
    root.navButtons = {};
    (sections || []).forEach(function (s) {
      var icon = s.icon ? el('span', { text: s.icon, style: 'font-size:16px;color:inherit' }) :
        (s.kind === 'emoji-native' || s.kind === 'emoji-pack') && s.entries[0] ? emojiImg(s.entries[0].src, s.title) :
        s.kind === 'emoji-native' ? el('span', { text: '😀', style: 'font-size:16px;color:inherit' }) :
        s.kind === 'lark' ? larkCover(s) :
          s.cover ? coverImg(s.cover, s.title, s.kind === 'pack') : el('span', { text: s.title.slice(0, 2) });
      var btn = el('button', { class: 'shl-navbtn', title: navTitle(s), onclick: function () { jumpTo(s.key); } }, [icon]);
      root.navButtons[s.key] = btn;
      root.navTabs.appendChild(btn);
    });
    highlightNav();
  }

  function highlightNav() {
    var btns = root.navButtons || {};
    var active = state.view === 'grid' && !state.query ? state.section : '';
    Object.keys(btns).forEach(function (k) {
      var b = btns[k];
      var on = k === active;
      b.className = 'shl-navbtn' + (on ? ' active' : '');
      if (on) keepNavVisible(b);
    });
  }

  // 当前分区的底栏图标滚动到可见处（只改底栏自己的横向滚动）
  function keepNavVisible(b) {
    var t = root.navTabs;
    var left = (b.offsetLeft || 0) - (t.offsetLeft || 0);
    var w = b.offsetWidth || 0;
    if (!t.clientWidth) return;
    if (left < t.scrollLeft) t.scrollLeft = left;
    else if (left + w > t.scrollLeft + t.clientWidth) t.scrollLeft = left + w - t.clientWidth;
  }

  // 底栏上的竖向滚轮改为横向滚动
  function onNavWheel(e) {
    if (!e.deltaY || Math.abs(e.deltaX || 0) > Math.abs(e.deltaY)) return;
    root.navTabs.scrollLeft += e.deltaY;
    e.preventDefault();
  }

  // 点底栏图标：滚动到对应分区（在搜索或设置页时先回到滚动流）
  function jumpTo(key) {
    if (state.view !== 'grid' || state.query) {
      state.view = 'grid';
      state.query = '';
      render();
    }
    var top = flow.layout && flow.layout.offsets[key];
    if (top == null) return;
    root.content.scrollTop = top;
    state.section = key;
    paintRows();
    highlightNav();
  }

  // ---------------------------------------------------------------- 右键菜单

  function closeMenu() {
    if (root.menu && root.menu.parentNode) root.menu.parentNode.removeChild(root.menu);
    root.menu = null;
  }

  function onOverlayMouseDown(e) {
    if (root.menu && !root.menu.contains(e.target)) closeMenu();
  }

  function onOverlayKey(e) {
    if (e.key === 'Escape' && root.menu) closeMenu();
  }

  function openMenu(ev, section, e) {
    ev.preventDefault();
    ev.stopPropagation();
    closeMenu();
    var items = SHL.contextMenuItems(section.kind, e);
    var menu = el('div', { class: 'shl-menu', 'data-stickerhub': 'menu' });
    items.forEach(function (it) {
      var b = el('button', {
        class: it.danger ? 'danger' : '', text: it.label,
        onclick: function (x) {
          x.stopPropagation();
          closeMenu();
          runMenu(it.id, section, e);
        },
      });
      if (it.disabled) b.disabled = true;
      menu.appendChild(b);
    });
    var box = SHL.rectOf(root.overlay) || { x: 0, y: 0, w: 0, h: 0 };
    var left = Math.max(4, Math.min((ev.clientX || 0) - box.x, box.w - 150));
    var top = Math.max(4, Math.min((ev.clientY || 0) - box.y, box.h - (items.length * 30 + 12)));
    menu.style.left = px(left);
    menu.style.top = px(top);
    root.overlay.appendChild(menu);
    root.menu = menu;
  }

  function px(n) { return Math.round(n) + 'px'; }

  function runMenu(id, section, e) {
    if (id === 'send') sendEntry(section, e, false, false);
    else if (id === 'copy') sendItem(e.pack, e.item, true, false, e.native, '');
    else if (id === 'remove-recent') {
      if (!currentFp()) return;
      recordRecent({ op: 'remove', id: e.id });
      renderContent();
    } else if (id === 'delete-favorite') deleteFavorite(e);
  }

  // 设置变化统一走这里：地址或凭据变化时丢弃旧账号的缓存、最近记录与进行中的请求结果
  // 写入失败（飞书本地存储空间不足）时不改内存中的设置，避免界面与重开飞书后的实际设置不一致；
  // 空间不足时 persistSettings 会先清除已下载的热更新版本再重试。返回 { ok, clearedHot }。
  function applySettings(next) {
    var stored = SHL.persistSettings(win.localStorage, next);
    if (!stored.ok) {
      toast('设置保存失败：飞书本地存储空间不足，设置未生效（可先点「清除已下载版本」再保存）', 5000);
      return stored;
    }
    if (stored.clearedHot) {
      hot.status = '';
      toast('本地存储空间不足，已清除下载的热更新版本后保存设置', 4000);
    }
    var prev = {
      server: SHL.normalizeServer(state.settings.server),
      fp: currentFp(),
      token: String(state.settings.token || '').trim(),
    };
    state.settings = next;
    if (currentFp() !== prev.fp) {
      dropCache();
      // 最近使用的待上传操作不随凭据变化删除：先用旧凭据补传并确认归属（吊销旧令牌会等补传结束），
      // 补传失败的留在本机，同一账号再次登录后补传；退出登录时只清除本机列表（记录仍在后端）
      flushRecentFor(prev);
      if (!currentFp()) {
        state.recentStore = SHL.dropRecentList(state.recentStore);
        save(LS_RECENT, state.recentStore);
        state.emojiRecentStore = SHL.dropRecentList(state.emojiRecentStore);
        save(LS_EMOJI_RECENT, state.emojiRecentStore);
      }
      state.emoji.packs = [];
      state.emoji.packsFp = '';
      state.emoji.packsAt = 0;
      state.emojiRecentSnapshot = null;
      resetRecentSync();
      state.syncSeq++;
      state.loading = false;
      state.loadingFp = '';
      state.query = '';
      state.usageSnapshot = root.att ? packUsage() : null;
    }
    return stored;
  }

  // 旧凭据的补传：按令牌记下进行中的补传，吊销该令牌前等待它结束（最多 RECENT_FLUSH_WAIT_MS）
  var RECENT_FLUSH_WAIT_MS = 5000;
  var recentFlushes = {};

  function flushRecentFor(ctx) {
    if (!ctx.fp || !ctx.token) return;
    // 贴纸与 Emoji 的最近使用一起补传，吊销旧令牌前等两者都结束
    var done = Promise.all([
      recentSync.flush(ctx).catch(function () { return 'failed'; }),
      emojiRecentSync.flush(ctx).catch(function () { return 'failed'; }),
    ]);
    recentFlushes[ctx.token] = done;
    done.then(function () { if (recentFlushes[ctx.token] === done) delete recentFlushes[ctx.token]; });
  }

  function waitRecentFlush(token) {
    var pending = recentFlushes[token];
    if (!pending) return Promise.resolve();
    return Promise.race([pending, new Promise(function (resolve) { fx.timeout(resolve, RECENT_FLUSH_WAIT_MS); })]);
  }

  // 放弃等待进行中的最近使用同步（其结果仍按所用凭据记录），下次触发立即重新同步
  function resetRecentSync() {
    recentSync.reset();
    fx.clear(recentTimer);
    recentTimer = null;
    emojiRecentSync.reset();
    fx.clear(emojiRecentTimer);
    emojiRecentTimer = null;
  }

  // ---------------------------------------------------------------- 浏览器一键登录

  var login = { flow: null, logoutArmed: false };

  function deviceLogin() {
    if (!login.flow) {
      login.flow = SHL.createLoginController({
        flow: {
          fetch: function (url, init) { return fx.fetch(url, init); },
          setTimeout: function (fn, ms) { return fx.timeout(fn, ms); },
          clearTimeout: function (id) { fx.clear(id); },
          now: function () { return Date.now(); },
          openUrl: openExternal,
          onChange: paintLogin,
        },
        getSettings: function () { return state.settings; },
        applySettings: applySettings,
        revoke: revokeOwnToken,
        onLoggedIn: function () {
          toast('登录成功，正在同步贴纸', 2600);
          state.view = 'grid';
          render();
          syncPacks(true);
        },
      });
    }
    return login.flow;
  }

  // 实机（飞书 8.13+）window.open 与 <a target=_blank> 都会交给系统默认浏览器打开
  function openExternal(url) {
    win.open(url, '_blank', 'noopener,noreferrer');
  }

  function copyLink(text, okText) {
    var pending;
    try { pending = win.navigator.clipboard.writeText(text); } catch (e) { pending = Promise.reject(e); }
    Promise.resolve(pending).then(function () { toast(okText, 2200); }, function () {
      toast('无法写入剪贴板，请手动选中链接复制', 3500);
    });
  }

  function startLogin(serverInput) {
    var s = SHL.normalizeServer(serverInput.value);
    if (!s) { toast('后端地址无效：只填 http(s)://主机[:端口]'); return; }
    // 候选地址只交给本次登录流程，授权成功后才连同新令牌一起保存；取消、失败或过期都保留原设置
    deviceLogin().start(s);
  }

  function logout() {
    if (!login.logoutArmed) {
      login.logoutArmed = true;
      paintLogin();
      return;
    }
    login.logoutArmed = false;
    var stored = deviceLogin().logout();
    if (stored && stored.ok === false) {
      // 本机登录状态未清除，令牌也未吊销；按钮保持可用以便清理空间后重试
      toast('退出登录失败：飞书本地存储空间不足，本机仍保持登录，请清理后重试', 5000);
      paintLogin();
      return;
    }
    toast('已退出登录', 2000);
    render();
  }

  // 尽力吊销本设备令牌；网络失败时本机仍然退出，令牌可在 Web 控制台「飞书设备」页吊销。
  // 先等该令牌的最近使用补传结束，避免吊销抢在补传之前导致待上传操作无法确认归属
  function revokeOwnToken(server, token) {
    var urls = SHL.deviceUrls(server);
    if (!urls || !token) return;
    waitRecentFlush(token).then(function () {
      try {
        return fx.fetch(urls.logout, {
          method: 'DELETE', headers: { Authorization: 'Bearer ' + token },
          credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        });
      } catch (e) { return null; }
    }).catch(function () { /* ignore */ });
  }

  function loggedIn() { return Boolean(String(state.settings.token || '').trim()); }

  // 只更新登录区块，不整页重绘，避免冲掉设置页里尚未保存的输入
  function paintLogin() {
    var box = root.loginBox;
    if (!box) return;
    clear(box);
    var st = login.flow ? login.flow.flow.state() : { phase: 'idle' };
    if (loggedIn()) {
      box.appendChild(el('div', {
        text: '已登录' + (state.settings.deviceLabel ? '（本设备：' + state.settings.deviceLabel + '）' : ''),
      }));
    } else {
      box.appendChild(el('div', { class: 'shl-hint', text: '未登录：点「浏览器一键登录」，在弹出的浏览器页面确认授权后自动完成登录。' }));
    }
    var busy = st.phase === 'starting' || st.phase === 'waiting';
    var row = [el('button', {
      class: 'shl-primary', text: st.phase === 'starting' ? '正在发起…' : (loggedIn() ? '重新登录' : '浏览器一键登录'),
      onclick: function () { if (root.serverInput) startLogin(root.serverInput); },
    })];
    if (busy) row[0].disabled = true;
    if (loggedIn() && !busy) {
      row.push(el('button', { text: login.logoutArmed ? '确认退出登录？' : '退出登录', onclick: logout }));
    }
    box.appendChild(el('div', { class: 'shl-row' }, row));

    if (st.phase === 'waiting') {
      box.appendChild(el('div', { text: '确认码' }));
      box.appendChild(el('div', { class: 'shl-user-code', text: st.userCode }));
      box.appendChild(el('div', {
        class: 'shl-hint',
        text: '已尝试在系统浏览器打开授权页：登录 StickerHub 后核对确认码与上面一致，点「授权」即可，5 分钟内有效。' +
          '浏览器没有自动打开时，点下面的按钮或复制链接到浏览器。',
      }));
      box.appendChild(el('div', { class: 'shl-row' }, [
        el('a', { class: 'shl-link-btn', href: st.verifyUrl, target: '_blank', rel: 'noopener noreferrer', text: '在浏览器中打开授权页' }),
        el('button', { text: '复制链接', onclick: function () { copyLink(st.verifyUrl, '链接已复制，请粘贴到浏览器打开'); } }),
        el('button', { text: '取消', onclick: function () { deviceLogin().cancel(); } }),
      ]));
    } else if (st.message) {
      box.appendChild(el('div', { class: 'shl-error', text: st.message }));
    }
  }

  function recentSyncHint() {
    var rs = recentSync.state();
    var fp = currentFp();
    var store = state.recentStore;
    var held = SHL.recentHeldCount(store, fp);
    var pending = (store ? store.pending.length : 0) - held;
    if (rs.unsupportedFp && rs.unsupportedFp === fp) return '最近使用：后端版本不支持多设备同步，仅保存在本机';
    var text = '最近使用按账号同步到后端，多台设备共享';
    if (rs.error) text += '；上次同步失败（' + rs.error + '），稍后自动重试';
    else if (rs.lastOkAt) text += '；上次同步 ' + new Date(rs.lastOkAt).toLocaleTimeString();
    if (pending) text += '；待上传 ' + pending + ' 条';
    if (held) text += '；另有 ' + held + ' 条属于其他账号或未能确认归属，保留在本机，不显示也不上传';
    return text;
  }

  function renderSettings() {
    var box = el('div', { class: 'shl-settings' });
    var server = el('input', { type: 'url', placeholder: 'https://sticker.example.com', value: state.settings.server || '' });
    var token = el('input', { type: 'password', placeholder: '在 Web 控制台手动签发的 Sync Token', value: state.settings.token || '' });
    var close = el('input', { type: 'checkbox' });
    close.checked = SHL.closeAfterSendEnabled(state.settings);
    var hotBox = el('input', { type: 'checkbox' });
    hotBox.checked = SHL.hotUpdateEnabled(state.settings, CONFIG);
    box.appendChild(el('button', { class: 'shl-back', text: '← 返回', onclick: backToGrid }));
    box.appendChild(el('div', { style: 'font-weight:600', text: 'StickerHub 设置' }));
    var banner = renderUpdateBanner();
    if (banner) box.appendChild(banner);
    box.appendChild(el('label', { text: '后端地址（只填协议与主机）' }));
    box.appendChild(server);
    root.serverInput = server;

    box.appendChild(el('div', { class: 'shl-section', text: '登录' }));
    var loginBox = el('div', { class: 'shl-login' });
    box.appendChild(loginBox);
    root.loginBox = loginBox;
    login.logoutArmed = false;
    paintLogin();
    if (loggedIn()) box.appendChild(el('div', { class: 'shl-hint', text: recentSyncHint() }));

    var manual = el('details', { class: 'shl-console' });
    if (loggedIn() && !state.settings.deviceLabel) manual.open = true;
    manual.appendChild(el('summary', { text: '高级：手动填写 Sync Token' }));
    manual.appendChild(el('div', {
      class: 'shl-hint',
      text: '无法使用浏览器一键登录时，在 Web 控制台「飞书设备」页手动签发 Sync Token 并填在这里，再点「保存并同步」。',
    }));
    manual.appendChild(token);
    box.appendChild(manual);

    box.appendChild(el('div', { class: 'shl-row' }, [
      el('button', {
        text: state.loading ? '同步中…' : '立即同步',
        onclick: function () { if (!state.loading) syncPacks(true); },
      }),
      el('span', { class: 'shl-hint', text: '打开表情面板时会自动同步贴纸包' }),
    ]));

    box.appendChild(el('div', { class: 'shl-section', text: '使用' }));
    box.appendChild(el('label', {}, [close, doc.createTextNode(' 发送后自动关闭表情面板')]));
    renderHotSettings(box, hotBox);
    box.appendChild(el('button', {
      class: 'shl-primary', text: '保存并同步',
      onclick: function () {
        var s = SHL.normalizeServer(server.value);
        if (!s) { toast('后端地址无效：只填 http(s)://主机[:端口]'); return; }
        var prevHot = SHL.hotUpdateEnabled(state.settings, CONFIG);
        var nextToken = String(token.value || '').trim();
        var sameToken = nextToken === String(state.settings.token || '').trim() && s === state.settings.server;
        var nextSettings = {
          server: s, token: nextToken, closeAfterSend: close.checked,
          deviceLabel: sameToken ? (state.settings.deviceLabel || '') : '',
        };
        // 注入时锁定关闭的情况下保留用户原有选择，不写入被禁用复选框的状态
        nextSettings.hotUpdate = CONFIG.hotUpdate === false ? state.settings.hotUpdate !== false : hotBox.checked;
        // 手动保存优先：先作废进行中的一键登录，迟到的授权结果不会覆盖或吊销这里保存的令牌
        var stored = deviceLogin().saveManual(nextSettings);
        if (!stored.ok) return;
        if (!stored.clearedHot && SHL.hotUpdateEnabled(state.settings, CONFIG) !== prevHot) {
          toast(prevHot ? '已关闭热更新：重新打开飞书后只运行内置版本' : '已开启热更新：新版本下载后重新打开飞书生效', 3500);
        }
        state.view = 'grid';
        render();
        syncPacks(true);
      },
    }));
    box.appendChild(el('div', {
      class: 'shl-hint',
      text: '侧边栏只凭本设备的登录凭据访问后端，后端无需配置跨域白名单（WEB_CORS_ALLOWED_ORIGINS）。',
    }));
    box.appendChild(el('div', {
      text: '使用说明：点输入框工具栏的表情按钮（七彩图标表示 StickerHub 已注入）。顶栏「表情」是统一面板：' +
        '最近使用、飞书收藏 ❤️、StickerHub 同步包与飞书贴纸包连续滚动，点底栏图标跳到对应分区，同步包按最近发送排序；' +
        '顶栏「Emoji」回到飞书原生表情。点击贴纸直接发送原生贴纸（首次发送会先经飞书客户端上传，之后复用）；' +
        'Alt+点击重新上传后发送；Shift+点击把贴纸复制为图片（⌘V 粘贴）；右键可发送、复制、移除最近使用或删除飞书收藏。',
    }));
    var latest = availableUpdate();
    box.appendChild(el('div', {
      class: 'shl-hint',
      text: 'StickerHub Lark Sidebar v' + STICKERHUB_LARK_VERSION +
        (LOADER.source === 'remote' ? '（热更新，内置 v' + LOADER.bundled + '）' : '') +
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

  var diag = { countdown: 0, timer: null, output: '', busy: false, windowOpen: null, anchorClicks: 0 };
  // 一键上传：mine 为「我上传的诊断」列表（null 表示未加载）
  var up = { busy: false, code: '', expiresAt: 0, error: '', mine: null, listing: false };

  function renderDiagnostics(box) {
    box.appendChild(el('div', { class: 'shl-section', text: '诊断信息' }));
    box.appendChild(el('div', {
      class: 'shl-hint',
      text: '采集飞书界面结构（元素类名、位置、样式、工具栏图标、表情面板外层容器与主题色），用于适配新版飞书。只读，' +
        '不含聊天内容、昵称、会话名、后端地址或 Token；贴纸的图片地址与图片 key 按排查需要原样采集。需要采集原生贴纸页时请用' +
        '「3 秒后采集」，点击后立即切到飞书原生贴纸 Tab。另含渲染层能力探测（CSP、本地存储容量、外链相关接口名）与原生贴纸的' +
        '组件结构摘要；原生贴纸没有记进「最近」时，先在原生面板点一次贴纸再采集。',
    }));
    var delayBtn = el('button', { class: 'shl-primary', onclick: function () { runDiagnostics(3); } });
    var nowBtn = el('button', { text: '立即采集并复制', onclick: function () { runDiagnostics(0); } });
    var out = el('div', {});
    box.appendChild(el('div', { class: 'shl-row' }, [delayBtn, nowBtn]));
    var testUrl = SHL.externalTestUrl(state.settings.server);
    box.appendChild(el('div', {
      class: 'shl-hint',
      text: '外链测试：分别点下面两个按钮，看是否在系统默认浏览器打开 ' + testUrl + '（只打开地址本身，不带 Token），' +
        '把结果连同诊断信息一起反馈。',
    }));
    box.appendChild(el('div', { class: 'shl-row' }, [
      el('a', {
        class: 'shl-link-btn', href: testUrl, target: '_blank', rel: 'noopener noreferrer', text: '测试 <a> 打开浏览器',
        onclick: function () { diag.anchorClicks++; },
      }),
      el('button', { text: '测试 window.open', onclick: function () { testWindowOpen(testUrl); } }),
    ]));
    box.appendChild(out);
    renderUpload(box);
    renderConsole(box);
    root.diag = { delayBtn: delayBtn, nowBtn: nowBtn, out: out };
    paintDiagnostics();
  }

  // ---------------------------------------------------------------- 一键上传诊断

  function renderUpload(box) {
    box.appendChild(el('div', {
      class: 'shl-hint',
      text: '上传诊断：把上面的诊断信息（另含面板改版所需的原生能力探测）以本设备的登录凭据上传到 StickerHub 后端，' +
        '成功后显示一个编号，把编号告诉维护者即可，不用再复制粘贴。只上传界面结构与探测结果；调试控制台只上传行数与各级别' +
        '计数，不上传代码和输出内容。上传前会在本机去掉 Token、Cookie、后端地址与链接参数。诊断在后端保留 7 天后自动删除，' +
        '也可以随时在下面删除。',
    }));
    var uploadBtn = el('button', { class: 'shl-primary', onclick: uploadDiagnostics });
    var mineBtn = el('button', { onclick: loadMyDiagnostics });
    var status = el('div', {});
    box.appendChild(el('div', { class: 'shl-row' }, [uploadBtn, mineBtn]));
    box.appendChild(status);
    root.up = { uploadBtn: uploadBtn, mineBtn: mineBtn, status: status };
    paintUpload();
  }

  // 只更新上传区块，不整页重绘
  function paintUpload() {
    var u = root.up;
    if (!u) return;
    var busy = up.busy || diag.busy || diag.countdown > 0;
    u.uploadBtn.textContent = up.busy ? '正在上传…' : '上传诊断';
    u.uploadBtn.disabled = busy || !loggedIn();
    u.mineBtn.textContent = up.listing ? '正在加载…' : '我上传的诊断';
    u.mineBtn.disabled = up.listing || !loggedIn();
    while (u.status.firstChild) u.status.removeChild(u.status.firstChild);
    if (!loggedIn()) {
      u.status.appendChild(el('div', { class: 'shl-hint', text: '登录后才能上传诊断。' }));
      return;
    }
    if (up.error) u.status.appendChild(el('div', { class: 'shl-hint', text: up.error }));
    if (up.code) {
      u.status.appendChild(el('div', {}, [
        doc.createTextNode('已上传，诊断编号：'),
        el('code', { text: up.code }),
        doc.createTextNode(' '),
        el('button', { text: '复制编号', onclick: function () { copyText(up.code, '编号已复制'); } }),
      ]));
    }
    if (up.mine) {
      if (!up.mine.length) u.status.appendChild(el('div', { class: 'shl-hint', text: '当前账号没有已上传的诊断。' }));
      up.mine.forEach(function (d) {
        u.status.appendChild(el('div', { class: 'shl-row' }, [
          el('code', { text: d.code }),
          doc.createTextNode(' ' + formatTime(d.createdAt) + ' · ' + Math.ceil(d.size / 1024) + ' KB'),
          el('button', { text: '删除', onclick: function () { deleteMyDiagnostic(d.code); } }),
        ]));
      });
    }
  }

  function formatTime(sec) {
    if (!sec) return '';
    try { return new Date(sec * 1000).toLocaleString(); } catch (e) { return ''; }
  }

  function copyText(text, okMsg) {
    var pending;
    try { pending = win.navigator.clipboard.writeText(text); } catch (e) { pending = Promise.reject(e); }
    Promise.resolve(pending).then(function () { toast(okMsg, 2000); }, function () {
      toast('无法写入剪贴板，请手动选中复制', 3000);
    });
  }

  function diagRequest(url, method, body) {
    var init = {
      method: method,
      headers: { Authorization: 'Bearer ' + String(state.settings.token).trim() },
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fx.fetch(url, init).then(function (resp) {
      if (resp.status === 204) return null;
      return resp.json().catch(function () { return {}; }).then(function (json) {
        if (resp.ok) return json;
        if (resp.status === 401) throw new Error('登录已失效或本设备已被吊销，请重新「浏览器一键登录」');
        if (resp.status === 404) throw new Error(json && json.detail ? String(json.detail) : '后端未启用诊断上传，请先升级后端');
        if (resp.status === 429) throw new Error('操作过于频繁，请稍后再试');
        throw new Error(json && typeof json.detail === 'string' ? json.detail : '请求失败（HTTP ' + resp.status + '）');
      });
    }, function () {
      throw new Error('网络请求失败：请检查后端地址是否正确、能否从本机访问');
    });
  }

  function uploadDiagnostics() {
    if (up.busy || diag.busy || diag.countdown > 0 || !loggedIn()) return;
    var url = SHL.diagnosticsUrl(state.settings.server);
    if (!url) { toast('后端地址无效'); return; }
    up.busy = true;
    up.error = '';
    up.code = '';
    paintUpload();
    runtimeProbe().then(function (runtime) {
      var payload = SHL.buildDiagnosticUpload({
        report: diagnosticsReport(runtime),
        consoleLines: consoleRunner().lines(),
        consoleDropped: consoleRunner().dropped(),
        version: STICKERHUB_LARK_VERSION,
        secrets: [String(state.settings.token || '').trim(), SHL.normalizeServer(state.settings.server)],
      });
      if (payload.bytes > SHL.DIAG_UPLOAD_MAX) {
        throw new Error('诊断内容过大（' + Math.ceil(payload.bytes / 1024) + ' KB），请联系维护者处理，不要改为转发截图或日志（其中的内容未经脱敏）');
      }
      return diagRequest(url, 'POST', payload.body);
    }).then(function (json) {
      var res = SHL.parseDiagnosticUpload(json);
      up.code = res.code;
      up.expiresAt = res.expiresAt;
      up.mine = null;
      toast('诊断已上传，编号 ' + res.code, 4000);
    }).catch(function (e) {
      up.error = '上传失败：' + String((e && e.message) || e);
    }).then(function () {
      up.busy = false;
      paintUpload();
    });
  }

  function loadMyDiagnostics() {
    var url = SHL.diagnosticsUrl(state.settings.server);
    if (!url || up.listing) return;
    up.listing = true;
    up.error = '';
    paintUpload();
    diagRequest(url, 'GET').then(function (json) {
      up.mine = SHL.parseDiagnosticList(json);
    }).catch(function (e) {
      up.error = '加载失败：' + String((e && e.message) || e);
    }).then(function () {
      up.listing = false;
      paintUpload();
    });
  }

  function deleteMyDiagnostic(code) {
    var url = SHL.diagnosticsUrl(state.settings.server, code);
    if (!url) return;
    diagRequest(url, 'DELETE').then(function () {
      if (up.mine) up.mine = up.mine.filter(function (d) { return d.code !== code; });
      if (up.code === code) up.code = '';
      toast('已删除诊断 ' + code, 2500);
    }).catch(function (e) {
      up.error = '删除失败：' + String((e && e.message) || e);
    }).then(paintUpload);
  }

  // 只更新诊断区块，不整页重绘，避免冲掉设置页里尚未保存的输入
  // ---------------------------------------------------------------- 轻量调试控制台

  // 输入、输出与折叠状态跨设置页重绘保留
  var dbg = { runner: null, code: '', open: false };

  function consoleRunner() {
    if (!dbg.runner) {
      dbg.runner = SHL.createConsoleRunner({ FunctionCtor: win.Function, nativeConsole: win.console, onChange: paintConsole });
    }
    return dbg.runner;
  }

  function renderConsole(box) {
    var view = SHL.buildConsoleView({
      el: el, runner: consoleRunner(), state: dbg, onRun: runConsole, onCopy: copyConsoleOutput,
    });
    box.appendChild(view.details);
    root.dbg = view;
    // 设置页在 renderSettings() 返回后才挂载：输出文本已在创建时写入，这里挂载后再滚到底部
    fx.frame(paintConsole);
  }

  function runConsole() {
    var code = root.dbg ? root.dbg.input.value : dbg.code;
    dbg.code = code;
    consoleRunner().run(code);
  }

  function paintConsole() {
    var d = root.dbg;
    if (!d) return;
    d.out.textContent = consoleRunner().text();
    d.out.scrollTop = d.out.scrollHeight;
  }

  function selectConsoleOutput() {
    var out = root.dbg && root.dbg.out;
    if (!out || !out.isConnected) return false;
    try {
      var range = doc.createRange();
      range.selectNodeContents(out);
      var sel = win.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch (e) { return false; }
  }

  function execCopy() {
    try { return Boolean(doc.execCommand('copy')); } catch (e) { return false; }
  }

  function copyConsoleOutput() {
    var text = consoleRunner().text();
    if (!text) { toast('输出为空', 2000); return; }
    var pending;
    try { pending = win.navigator.clipboard.writeText(text); } catch (e) { pending = Promise.reject(e); }
    Promise.resolve(pending).then(function () { toast('输出已复制（' + text.length + ' 字符）', 2500); }, function () {
      // 剪贴板接口不可用时选中整个输出区，再用 execCommand 复制；仍失败时保留选中，由用户按 ⌘C
      var ok = selectConsoleOutput() && execCopy();
      toast(ok ? '输出已复制（' + text.length + ' 字符）' : '无法写入剪贴板：已选中全部输出，请按 ⌘C 复制', 3500);
    });
  }

  function testWindowOpen(url) {
    var res;
    try { res = SHL.windowOpenOutcome(win.open(url, '_blank', 'noopener,noreferrer'), null); } catch (e) {
      res = SHL.windowOpenOutcome(undefined, e);
    }
    diag.windowOpen = res;
    toast('window.open 返回 ' + res.returnType + (res.errorName ? '（' + res.errorName + '）' : '') +
      '；noopener 时返回 null 属正常，请以浏览器是否打开为准', 4000);
  }

  function paintDiagnostics() {
    paintUpload();
    var d = root.diag;
    if (!d) return;
    var busy = diag.countdown > 0 || diag.busy;
    d.delayBtn.textContent = busy ? diag.countdown + ' 秒后采集：请立即切到飞书原生贴纸 Tab' : '3 秒后采集并复制';
    d.delayBtn.disabled = busy;
    d.nowBtn.disabled = busy;
    while (d.out.firstChild) d.out.removeChild(d.out.firstChild);
    if (!diag.output) return;
    var area = el('textarea', {
      class: 'shl-diag-out', readonly: 'readonly', spellcheck: 'false', onfocus: function () { area.select(); },
    });
    area.value = diag.output;
    d.out.appendChild(el('div', { class: 'shl-hint', text: '无法写入剪贴板，请全选下面的内容复制：' }));
    d.out.appendChild(area);
  }

  function runDiagnostics(delaySec) {
    if (diag.countdown > 0 || diag.busy) return;
    if (!delaySec) { finishDiagnostics(); return; }
    diag.countdown = delaySec;
    toast('请立即切到飞书原生贴纸 Tab', delaySec * 1000);
    paintDiagnostics();
    diag.timer = fx.interval(function () {
      diag.countdown--;
      if (diag.countdown > 0) { paintDiagnostics(); return; }
      fx.clear(diag.timer);
      diag.timer = null;
      diag.countdown = 0;
      finishDiagnostics();
    }, 1000);
  }

  function nativeCapabilitiesProbe() {
    var open = false;
    try { open = Boolean(root.att && SHL.isAttached(root.att) && SHL.isPanelOpen(root.att, getStyle)); } catch (e) { open = false; }
    return SHL.probeNativeCapabilities({ win: win, roots: SHL.reactRootsOf(doc), panelOpen: open });
  }

  function diagnosticsText(runtime) {
    return JSON.stringify(diagnosticsReport(runtime), null, 2);
  }

  function diagnosticsReport(runtime) {
    var editor = currentEditor();
    var status = 'no-editor';
    if (editor) {
      try { status = peekSender(editor); } catch (e) { status = 'error'; }
    }
    var report = SHL.collectDiagnostics({
      version: STICKERHUB_LARK_VERSION,
      viewport: { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio || 1 },
      doc: doc,
      getStyle: getStyle,
      editors: visibleEditors(),
      editor: editor,
      senderStatus: status,
      areaRects: chatAreas().map(SHL.rectOf),
      emojiButton: emojiButtonForDiag(),
      attached: Boolean(root.att && SHL.isAttached(root.att)),
      nativeClick: state.nativeClick || null,
      runtimeProbe: runtime || null,
    });
    try { report.hotUpdate = hotSummary(); } catch (e) { report.hotUpdate = { error: 'section_failed' }; }
    try { report.nativeCapabilities = nativeCapabilitiesProbe(); } catch (e) {
      report.nativeCapabilities = { error: 'section_failed' };
    }
    try {
      if (root.att) refreshNativeData();
      var tabs = root.att ? nativeTabs() : { items: [], setIds: [], pick: { emoji: -1, favorites: -1, method: 'none' } };
      report.stickerPanel = SHL.summarizePanelData(state.native.favRaw, state.native.setsRaw, tabs.items.length, state.panelTab, {
        tabs: {
          method: tabs.pick.method, reason: tabs.pick.reason || '', emoji: tabs.pick.emoji, favorites: tabs.pick.favorites,
          setTabs: tabs.setIds.filter(Boolean).length, toolbar: SHL.describeNativeToolbar(root.att && root.att.root),
        },
        harvest: {
          cells: harvest.cells, captured: harvest.captured, borrowed: Object.keys(harvest.srcByKey).length,
          icons: Object.keys(harvest.icons).length,
          // harvest 只汇总协议名与计数；图片地址与 key 原样记录在 gif 一节
          schemes: harvest.schemes.slice(), borrowedAnim: Object.keys(harvest.srcByKey).filter(function (k) {
            return harvest.srcByKey[k].anim;
          }).length,
          chatCells: harvest.chatCells, chatKeyed: harvest.chatKeyed,
          fetchOk: harvest.fetchOk, fetchFail: harvest.fetchFail, animBytes: harvest.animBytes,
          cachedAnim: Object.keys(nativeImageAnim).filter(function (k) { return nativeImageAnim[k]; }).length,
        },
        cells: Object.keys(cellLog).map(function (k) { return cellLog[k]; }),
        gif: gifProbe(),
      });
      try { report.stickerPanel.emoji = emojiDiagnostics(); } catch (e) { report.stickerPanel.emoji = { error: 'section_failed' }; }
    } catch (e) { report.stickerPanel = { error: 'section_failed' }; }
    return report;
  }

  // 诊断：原生面板格子与聊天消息里贴纸的图片呈现方式，以及数据里的地址形态（用于找动图来源）
  function gifProbe() {
    var out = { native: [], chat: [] };
    var getStyle = function (n) { return win.getComputedStyle ? win.getComputedStyle(n) : null; };
    var panel = root.att && root.att.root;
    var panelKeys = [];
    try { panelKeys = state.nativeHost ? SHL.nativeCellKeys(state.nativeHost) : []; } catch (e) { panelKeys = []; }
    var panelKeyOf = function (cell) {
      for (var i = 0; i < panelKeys.length; i++) if (panelKeys[i].node === cell) return panelKeys[i].key;
      return '';
    };
    try { if (panel) out.native = SHL.probeStickerCells(panel.querySelectorAll(SHL.NATIVE_STICKER_SEL), getStyle, 8, panelKeyOf); } catch (e) { out.native = []; }
    try {
      var own = [panel, root.overlay, root.bar].filter(Boolean);
      var chat = Array.prototype.filter.call(doc.querySelectorAll(SHL.NATIVE_STICKER_SEL + ', .message-sticker, .sticker-message'), function (n) {
        return !SHL.isOwnTarget(n, own);
      }).slice(-8);
      out.chat = SHL.probeStickerCells(chat, getStyle, 8, SHL.chatCellKey);
    } catch (e) { out.chat = []; }
    try { out.data = SHL.gifDataProbe(state.native.favRaw); } catch (e) { out.data = { error: 'section_failed' }; }
    // 同一 key 在面板与聊天里见过的地址（播放动图时的地址变化）
    out.seen = seenSrc.order.map(function (k) { return { key: k, srcs: seenSrc.byKey[k] }; });
    return out;
  }

  function runtimeProbe() {
    var storage = null;
    try { storage = win.localStorage; } catch (e) { storage = null; }
    try {
      return SHL.runRuntimeProbe({
        win: win, doc: doc, storage: storage, windowOpen: diag.windowOpen, anchorClicks: diag.anchorClicks,
      }).catch(function () { return { error: 'section_failed' }; });
    } catch (e) { return Promise.resolve({ error: 'section_failed' }); }
  }

  function finishDiagnostics() {
    diag.busy = true;
    paintDiagnostics();
    runtimeProbe().then(function (runtime) {
      diag.busy = false;
      var text;
      try { text = diagnosticsText(runtime); } catch (e) {
        paintDiagnostics();
        toast('采集失败：' + String((e && e.message) || e), 4000);
        return;
      }
      copyDiagnostics(text);
    });
  }

  function copyDiagnostics(text) {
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

  function start() {
    if (!doc.body || !doc.head) return false;
    // 卸载时最先还原改写过的飞书原生节点：摘下顶栏与覆盖层、去掉表情按钮的七彩样式、释放缩略图地址
    fx.onDispose(function () {
      if (root.att) dropAttachment();
      root.emojiButtons.forEach(function (b) { SHL.setRainbow(b.node, false, false); });
      root.emojiButtons = [];
      var U = win.URL;
      Object.keys(thumbUrls).forEach(function (k) {
        try { U.revokeObjectURL(thumbUrls[k]); } catch (e) { /* ignore */ }
      });
      thumbUrls = {};
      thumbOrder = [];
      nativeImagePool.close();
    });
    mount();
    fx.listen(doc, 'focusin', function (e) {
      var ed = e.target && e.target.closest && e.target.closest(EDITOR_SEL);
      if (ed) state.lastEditor = ed;
    }, true);
    fx.listen(doc, 'pointerdown', onDocPointerDown, true);
    fx.listen(doc, 'click', onDocClick, true);
    var pending = false;
    var schedule = function () {
      if (pending) return;
      pending = true;
      fx.frame(function () {
        pending = false;
        tick();
      });
    };
    // 面板挂载/卸载靠 DOM 变更触发；弹出动画结束、按钮类名被 React 重写等不产生节点变更的情况靠低频轮询兜底
    fx.observe(win.MutationObserver, schedule, doc.body, { childList: true, subtree: true });
    fx.interval(schedule, POLL_MS);
    fx.listen(win, 'resize', schedule);
    schedule();
    fx.timeout(function () { checkHotUpdate(false); }, HOT_FIRST_CHECK_MS);
    fx.interval(function () { checkHotUpdate(false); }, HOT_CHECK_INTERVAL_MS);
    showSwapNotice();
    return true;
  }

  // 启动中途出错时先撤销已登记的副作用再抛出，内置 Loader 回退时页面上不会残留半套界面
  function safeStart() {
    try { return start(); } catch (e) {
      dispose();
      throw e;
    }
  }

  if (!safeStart()) fx.listen(doc, 'DOMContentLoaded', safeStart, { once: true });
  return instance;
}

// ==================================================================== Loader（仅飞书渲染层）

/*
 * 内置 Loader：注入到 lark-api.asar 的本脚本启动时，若开启热更新且本地缓存了后端提供的更高版本
 * （后端地址一致、协议一致），先执行缓存版本；缓存缺失、执行出错或未按约定导出时运行内置版本，
 * 出错的版本记为失败（不再执行，等后端提供新版本）。不发起任何网络请求，下载由运行中的侧边栏完成。
 */
function stickerhubLarkLoad(win, doc, bundledBoot) {
  'use strict';
  if (win.__STICKERHUB_LARK__) return;
  // 等 DOM 就绪后再选择版本并启动：缓存版本的首次挂载与选择在同一个 try 内，挂载出错也能回退内置版本
  if (!doc.body || !doc.head) {
    doc.addEventListener('DOMContentLoaded', function () { stickerhubLarkLoad(win, doc, bundledBoot); }, { once: true }); // fx-allow: 内置 Loader 在任何版本启动前登记一次（once）
    return;
  }
  var bootBundled = bundledBoot || stickerhubLarkBoot;
  var config = STICKERHUB_LARK_CONFIG || {};
  var loader = {
    bundled: STICKERHUB_LARK_VERSION, protocol: STICKERHUB_LARK_HOT_PROTOCOL,
    source: 'bundled', running: STICKERHUB_LARK_VERSION, reason: '', error: '',
  };
  win.__STICKERHUB_LARK_LOADER__ = loader;

  function read(key) {
    try {
      var raw = win.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  var settings = read(SHL.STORAGE_KEYS.settings) || {};
  var store = read(SHL.STORAGE_KEYS.hot);
  var pick = SHL.hotCandidate(store, {
    enabled: SHL.hotUpdateEnabled(settings, config),
    server: settings.server || config.defaultServer || '',
    bundledVersion: STICKERHUB_LARK_VERSION,
    protocol: STICKERHUB_LARK_HOT_PROTOCOL,
  });
  if (pick.entry) {
    try {
      var exp = SHL.evaluateHotScript(pick.entry.source, win, doc);
      if (exp.version !== pick.entry.version || exp.protocol !== STICKERHUB_LARK_HOT_PROTOCOL) {
        throw new Error('热更新脚本版本或协议与缓存记录不符');
      }
      // DOM 已就绪，boot 会同步完成首次挂载；挂载抛出的异常在这里捕获
      exp.boot(win, doc, config);
      if (!win.__STICKERHUB_LARK__) throw new Error('热更新脚本没有启动');
      loader.source = 'remote';
      loader.running = exp.version;
      return;
    } catch (e) {
      try { delete win.__STICKERHUB_LARK__; } catch (_) { win.__STICKERHUB_LARK__ = undefined; }
      loader.source = 'fallback';
      loader.reason = 'exec_error';
      loader.error = String((e && e.name) || 'Error');
      try { win.localStorage.setItem(SHL.STORAGE_KEYS.hot, JSON.stringify(SHL.markHotFailed(pick.entry, loader.error, Date.now()))); } catch (_) { /* ignore */ }
      try { console.error('[StickerHub] 热更新版本执行失败，已回退内置版本', e); } catch (_) { /* ignore */ }
    }
  } else {
    loader.reason = pick.reason;
  }
  bootBundled(win, doc, config);
}

// 被内置 Loader 当作热更新脚本执行时只导出启动入口（协议 1），否则作为 Loader 启动
function stickerhubLarkMain(win, doc) {
  var slot = win.__STICKERHUB_LARK_HOT__;
  if (slot && slot.pending) {
    slot.pending = false;
    slot.exported = {
      protocol: STICKERHUB_LARK_HOT_PROTOCOL,
      version: STICKERHUB_LARK_VERSION,
      boot: stickerhubLarkBoot,
    };
    return;
  }
  stickerhubLarkLoad(win, doc);
}

if (typeof module === 'object' && module && module.exports) {
  module.exports = SHL;
  module.exports.stickerhubLarkMain = stickerhubLarkMain;
  module.exports.stickerhubLarkLoad = stickerhubLarkLoad;
} else if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  stickerhubLarkMain(window, document);
}
