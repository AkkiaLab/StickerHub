## 飞书侧边栏开发说明

本目录是飞书 macOS 桌面端侧边栏补丁：`sidebar.js`（渲染层脚本，同时是内置 Loader 与内置版本）、`stickerhub_lark.py`（注入工具）、`build_bundle.py`（打包）与 `install.sh`（安装引导）。用法见仓库根目录 README「飞书 macOS 桌面端侧边栏」。

### 版本号

修改 `sidebar.js` 或 `stickerhub_lark.py` 时同步提升两者的版本号（`STICKERHUB_LARK_VERSION` 与 `VERSION`，`build_bundle.py` 与单测会校验一致）。侧边栏只按版本号判断是否有更新。

### 卸载约定

热更新下载新版本后，运行中的版本先调用自己的 `dispose()`，再在同一页面执行并启动新版本。任何版本留下的副作用都会和新版本叠在一起，所以 UI 的副作用只能经 `createEffects` 登记器创建：

| 副作用 | 登记入口 |
|---|---|
| `document` / `window` / 飞书原生节点上的事件监听 | `fx.listen(target, type, fn, opts)` |
| `MutationObserver` 等 observer | `fx.observe(Ctor, callback, target, options)` |
| 定时器与动画帧 | `fx.timeout` / `fx.interval` / `fx.frame`，用 `fx.clear` 取消 |
| 插入 `document.head` / `body` 的节点与样式 | `fx.mount(parent, node)` |
| 网络请求 | `fx.fetch(url, init)`：返回包装后的响应，`json()` / `text()` / `blob()` / `arrayBuffer()` 同样受保护；请求一直登记到正文读完（不读正文时下一轮移除），卸载时中止，之后 Promise 不再结算 |
| 进行中的发送、上传、复制图片 | `fx.hold(promise)`：`fx.busy()` 时不切换版本 |
| 改写过的飞书原生节点（二层 Tab 栏、七彩图标等） | `fx.onDispose(fn)` 登记还原步骤 |

StickerHub 自己创建的节点上的监听（经 `el()` 的 `on*` 属性）随节点一起移除，不需要登记。

`dispose()` 按登记表撤销全部副作用，页面恢复到未注入的状态；之后登记入口都是空操作，本机缓存写入（`save()`）也不再执行。启动中途抛错时 `boot` 会先撤销已登记的部分再抛出。

运行中切换只在安全时机进行：表情面板关闭，且没有进行中的发送、上传、热更新检查、诊断采集、浏览器登录，最近使用也没有待上传或正在同步的操作。新版本启动失败时调用它自己的 `dispose()`（若已登记），把该版本记为失败（与内置 Loader 的规则一致，不再执行），当前页重新启动切换前的版本（从内置版本或热更新版本出发都一样）；下次打开飞书时由内置 Loader 按原规则回退内置版本。远程脚本拿不到内置版本的启动入口（要拿到须改内置 Loader），所以当前页不直接回到内置版本。

### 检查

两项检查由 `node --test` 执行，本地 `pytest`（`tests/test_lark_sidebar_js.py`）与 `pre-commit`（CI 必需检查）都会运行：

- **静态检查** `tests/lark_sidebar/effects_lint.test.cjs`：扫描 `sidebar.js`，登记器实现（`// fx-registry:begin` 与 `// fx-registry:end` 之间）以外出现 `addEventListener`、`setTimeout` / `setInterval` / `requestAnimationFrame`、`new MutationObserver` / `ResizeObserver` / `IntersectionObserver`、`fetch`，或往 `document` / `body` / `head` 插入节点，即判失败。裸调用（全局 `addEventListener(...)`、`fetch(...)`）与成员调用都算；链式调用分多行写（下一行以 `.` 开头或本行以 `.` 结尾）时合并成一条再检查；注释与字符串里的字样不算。经依赖注入的 `deps.fetch` / `deps.setTimeout` 不检查，由调用方传入登记器的方法。把节点容器先赋给别名再插入（如 `var b = doc.body; b.appendChild(x)`）扫描不出来，由运行时检查兜底。确有必要的例外在同一行写 `// fx-allow: 原因`；例外数量固定在测试的 `EXPECTED_ALLOWS`，增删例外都要改这个数，评审能在 diff 中看到。检查输出会列出每个例外及原因。
- **运行时检查** `tests/lark_sidebar/dispose.test.cjs`：用假的 `window` / `document` 启动真实的 `sidebar.js`，统计监听、observer、定时器、请求与注入节点，要求 `dispose()` 后全部归零、连续两轮「启动 → 卸载」无残留、连续两次运行中切换版本不累积，新版本启动失败时回退（从内置版本出发与远程到远程两种路径），以及响应头已到、正文未读完时卸载会中止请求且不再回调。

本地运行：

```sh
node --test tests/lark_sidebar/sidebar.test.cjs tests/lark_sidebar/effects_lint.test.cjs tests/lark_sidebar/dispose.test.cjs
```
