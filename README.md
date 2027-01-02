# StickerHub

StickerHub 是一个 Telegram 表情素材（Sticker/Image/GIF/Video）转换与获取工具，支持可选的飞书转发功能。

![bind.gif](docs/bind.gif)

## 功能范围

### Telegram 核心功能（无需飞书配置）

- 发送单个贴纸，机器人自动回复转换后的原始图片（可直接保存到相册）
- 发送单个贴纸后，可选择整包获取方式：
  - **📦 下载 ZIP 包**：全部转换后打包为 ZIP 文件发送
  - **🖼 Telegram 图片组**：以图片组形式发送，方便批量保存
- 支持贴纸格式自动转换：
  - 视频/动图 → GIF（保留透明背景）
  - TGS 动态贴纸 → GIF
  - WebP 静态图 → PNG
- 发送过程中可点击「停止发送」按钮，任务在当前批次结束后停止

### 表情包登记与重新同步

- 发送单个贴纸后，可点击「⭐ 登记整个表情包」把整包收录到本地库；已登记的包显示为「🔄 重新同步已登记的表情包」
- 发送 `/packs` 查看已登记的表情包，并可逐个点击「🔄 重新同步」
- 登记时按每批 10 个并发拉取与转码（静态 WebP → PNG，TGS/视频贴纸 → GIF），素材保存在 SQLite 库同级的 `stickers/` 目录（默认 `data/stickers/`），并记录宽高、动/静态等元数据
- 登记默认只落盘入库，不依赖飞书：飞书 `image_key` 由 macOS 侧边栏在首次发送时经飞书客户端上传生成并上报缓存（见下文「飞书 macOS 侧边栏」）。如需沿用旧方式在登记时经飞书开放平台上传，设置 `PACK_FEISHU_UPLOAD_ENABLED=true`：超过飞书图片体积上限（10 MB）或上传失败的素材仍会入库，可稍后重新同步补传；单次同步中连续失败 3 次后，本次剩余素材跳过上传
- 重新同步为增量：已有素材不重复下载，来源包新增的贴纸会补齐，来源包已删除的贴纸标记为移除（保留记录），用户的启用、排序、分组名与单张屏蔽设置保持不变
- 同一账号同时只能运行一个整包任务，登记过程中同样可点击「停止发送」

### 飞书转发功能（可选）

配置飞书应用后，额外支持：

- `/bind` 双模式绑定（飞书机器人 / 飞书自定义机器人 Webhook）
- 绑定模式二选一：切换后仅新配置生效
- 单个贴纸自动转发到飞书；转发失败（如飞书接口拒绝或超时）时单独提示，原图回复与整包登记入口不受影响
- 整包发送时可选「📤 发送到飞书」，按每批 10 个并发发送
- 飞书事件接收方式：**长连接（Long Connection）**，接收飞书事件不需要对外开放 HTTP 端口

### Web 控制台 API 与飞书侧边栏同步 API（可选，默认关闭）

设置 `WEB_ENABLED=true` 后，同一进程内额外启动 HTTP 服务（未启用时保持纯出站运行，不监听端口）：

- **账号**：账号密码注册/登录/登出（密码使用 Argon2id 哈希，会话为 HttpOnly Cookie）；注册默认关闭，可通过 `WEB_ADMIN_USERNAME` / `WEB_ADMIN_PASSWORD` 在启动时创建初始管理员
- **Telegram 绑定**：在 Web 端生成一次性绑定码，在 Telegram 机器人发送 `/bind <绑定码>` 完成关联；Telegram 账号原有的飞书绑定与已登记的表情包会一起并入 Web 账号
- **贴纸包管理**：查看已登记的包与贴纸、启用/隐藏包、屏蔽/恢复单张贴纸、修改分组名、调整排序、删除包、触发重新同步
- **浏览器一键登录（Device Flow）**：飞书侧边栏发起登录后唤起系统浏览器，用户在已登录的 Web 控制台核对确认码并点「授权」，侧边栏轮询拿到本设备专属的 Sync Token 自动保存，用户无需手动复制令牌。确认码 5 分钟内有效、只能使用一次；库中只保存设备码与确认码的哈希，令牌明文只在授权后的第一次轮询中返回
- **多设备 Sync Token**：每台设备一个独立的 Sync Token（一键登录自动签发，也可在控制台手动签发，明文只在签发时返回一次），可按设备查看最近使用时间并单独吊销，吊销一台不影响其他设备；每个账号最多 20 台。Sync Token 专供飞书桌面端侧边栏拉取贴纸并上报客户端上传得到的 `image_key`，不能访问管理接口
- **一键上传诊断**：飞书侧边栏设置页「上传诊断」以本设备 Sync Token 上传脱敏诊断 JSON，返回短编号（`XXXX-XXXX`）；用户只能列出与删除自己的诊断。只保留结构化诊断：`diagnostics` 只留白名单分区（界面结构、渲染层与原生能力探测、热更新状态等），调试控制台只接受行数与各级别计数的摘要，任何代码、输出、命令或返回值文本都会被拒绝（422）或丢弃，不会入库。单条入库内容不超过 256 KB、单个字符串截断到 2000 字符（`stickerPanel` 分区除外：完整图片地址与原生数据字段原样保留），每个账号最多保留 20 条，服务端每小时清理超过 7 天的诊断；入库前再兜底去掉 `shst_` 令牌、Bearer 凭据与 Cookie（图片地址、图片 key 等排查信息原样保留，诊断只由维护者读取）。维护者用独立的管理令牌（`WEB_DIAGNOSTICS_ADMIN_TOKEN`）跨账号读取与清理，管理令牌与 Sync Token、会话 Cookie 互不通用
- **飞书行内 Emoji 包**：后端从 Emoji 市场（默认 [Juns-g/lark-inline-emoji-market](https://github.com/Juns-g/lark-inline-emoji-market)，`EMOJI_MARKET_REGISTRY_URL` 可改）同步 Emoji 包的清单与图片到本库与数据目录，全站共用，经 `/api/sync/emoji-packs` 下发给飞书侧边栏；图片经本后端的签名地址读取，侧边栏不直接访问第三方 CDN 或 GitHub。首次启动库里没有 Emoji 包时自动在后台同步一次（`EMOJI_MARKET_AUTO_SYNC=false` 可关闭），之后由管理员在管理接口重新同步、停用 / 排序或删除包。同步可重跑：管理员的启用与排序设置保留，来源里已删除的条目不再下发，已下载的图片不重复下载，下载失败的图片在下次同步时重试；包文件只接受与 registry 同源的 https 地址，图片只从飞书 CDN（`*.feishucdn.com`）下载，不跟随重定向，按文件头只接受 png / gif / webp / jpeg。侧边栏 Emoji 的「最近使用」按账号同步（`/api/sync/recent-emoji`），与贴纸的最近使用分开存储
- **安全基线**：所有接口按账号隔离；登录、注册、一键登录、同步与素材接口带限流；会话写操作（含一键登录的核对、批准与拒绝）校验请求来源（Origin）；`/api/sync/` 下的写请求只认 Sync Token、一键登录的发起与轮询只凭设备码，两者都不读会话 Cookie，因此不做来源校验；跨域响应头只对同步、素材与一键登录发起/轮询接口、且仅对 `WEB_CORS_ALLOWED_ORIGINS` 中列出的来源返回

主要接口（JSON）：

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/health`、`GET /api/meta` | 无 | 健康检查；是否开放注册等前端所需信息 |
| `POST /api/auth/register`、`/login`、`/logout` | 无 / 会话 | 注册、登录、登出 |
| `GET /api/me` | 会话 | 当前账号与 Telegram 绑定状态 |
| `POST /api/telegram/bind-code`、`GET`/`DELETE /api/telegram/binding` | 会话 | 生成绑定码、查看/解除 Telegram 绑定 |
| `GET /api/packs`、`GET`/`PATCH`/`DELETE /api/packs/{id}` | 会话 | 列出、详情、启用与分组名、删除 |
| `PUT /api/packs/order` | 会话 | 按给定顺序重排全部包（`{"pack_ids": [...]}`） |
| `POST /api/packs/{id}/resync` | 会话 | 后台重新同步（返回 202，可轮询包的 `last_sync_status`） |
| `PATCH /api/packs/{id}/items/{item_id}` | 会话 | 屏蔽/恢复单张贴纸（`{"is_disabled": true}`） |
| `GET`/`POST /api/sync-tokens`、`DELETE /api/sync-tokens/{id}` | 会话 | 列出各设备的令牌（脱敏）、手动签发一台新设备的令牌（`{"label": "设备名"}`）、按设备吊销 |
| `POST /api/auth/device/start` | 无（按 IP 限流） | 侧边栏发起一键登录：返回 `device_code`、`user_code`（`XXXX-XXXX`）、授权页地址 `verification_uri_complete`（`<WEB_BASE_URL>/#/device?code=...`，只含确认码）、`expires_in`、`interval` |
| `POST /api/auth/device/poll` | 无（凭 `device_code`） | 侧边栏轮询（`{"device_code": "..."}`）：`status` 为 `pending` / `slow_down`（轮询过快）/ `denied` / `expired` / `approved`；`approved` 时一次性返回 `sync_token` 与设备信息 |
| `POST /api/auth/device/lookup`、`/approve`、`/deny` | 会话 | 授权页核对确认码对应的设备名、批准（可改设备名）或拒绝 |
| `GET /api/sync/me`、`DELETE /api/sync/token` | `Authorization: Bearer <Sync Token>` | 侧边栏查看当前账号与本设备信息；「退出登录」时吊销本设备的令牌 |
| `GET /api/sync/packs` | `Authorization: Bearer <Sync Token>` | 侧边栏同步：启用的包与可用贴纸（宽高、动/静态、`feishu_image_key`、素材 URL） |
| `PUT /api/sync/items/{item_id}/feishu-key` | `Authorization: Bearer <Sync Token>` | 侧边栏上报经飞书客户端上传得到的 key（`{"image_key": "..."}`，仅字母、数字、`_`、`-`，最长 128）；只能写自己启用包内未屏蔽的贴纸，其他情况一律 404 |
| `GET`/`POST /api/sync/recent` | `Authorization: Bearer <Sync Token>` | 侧边栏「最近使用」按账号同步：`GET` 读取，`POST` 合并本机的使用 / 移除事件后返回合并结果（见下文） |
| `GET /api/sync/emoji-packs` | `Authorization: Bearer <Sync Token>` | 侧边栏读取启用的 Emoji 包：`{"version": 1, "revision": 版本号, "packs": [{"id", "name", "scope", "groups": [{"id", "name"}], "items": [{"key", "label", "group", "url"}]}]}`，只含图片已就绪的条目，`url` 为短期签名地址 |
| `GET`/`POST /api/sync/recent-emoji` | `Authorization: Bearer <Sync Token>` | 侧边栏 Emoji「最近使用」按账号同步：请求体 `{"used": [{"id": "<Emoji key>", "used_at": 毫秒}], "removed": [{"id", "removed_at"}]}`，`id` 为飞书 Emoji key（字母、数字、`_`、`-`，最长 64）；合并、截断、重试与墓碑规则与贴纸「最近使用」相同，每个账号保留最近 40 条，响应不含 `packs` |
| `GET /api/emoji-media/{item_id}` | 签名 URL | 读取 Emoji 图片；签名只绑定账号与过期时间，与贴纸素材签名不能互换；所在包停用或删除后返回 404 |
| `GET /api/admin/emoji-packs` | 会话（管理员） | 列出全部 Emoji 包（含停用与已删除）、同步状态与上次同步结果；上次同步结果中任一包失败或缺图时 `status` 为 `partial`，并给出缺图包数 `incomplete_packs`、缺图条目数 `missing_items`，以及每包按原因汇总的下载失败数 `failure_reasons`（逐条失败的条目与原因写在服务日志里） |
| `POST /api/admin/emoji-packs/sync` | 会话（管理员） | 后台同步（返回 202，正在同步时 409）：`{}` 同步市场里全部未删除的包；`{"pack_ids": [...]}` 只同步这些包，并恢复其中已删除的 |
| `PATCH`/`DELETE /api/admin/emoji-packs/{id}` | 会话（管理员） | 停用 / 启用与排序（`{"is_enabled": false, "sort_order": 3}`）；删除包（删掉条目并留下标记，全量同步不再加回） |
| `POST`/`GET /api/sync/diagnostics`、`DELETE /api/sync/diagnostics/{code}` | `Authorization: Bearer <Sync Token>` | 侧边栏上传诊断（`{"diagnostics": {...}, "console": {"lines": 0, "dropped": 0, "input": 0, "result": 0, "info": 0, "log": 0, "warn": 0, "error": 0, "csp_blocked": false}, "sidebar_version": "x.y.z"}`，`console` 只接受这些计数字段，返回 `code` 与 `expires_at`；超过大小上限 413、达到条数上限 409）、列出本账号的诊断（不含内容）、删除自己的诊断 |
| `GET /api/admin/diagnostics`、`GET`/`DELETE /api/admin/diagnostics/{code}` | `Authorization: Bearer <WEB_DIAGNOSTICS_ADMIN_TOKEN>` | 管理端：跨账号列出诊断（含上传账号）、按编号读取内容、删除；未配置管理令牌时返回 404 |
| `DELETE /api/admin/diagnostics?before=<Unix 秒>` | `Authorization: Bearer <WEB_DIAGNOSTICS_ADMIN_TOKEN>` | 管理端按时间批量清理：删除早于 `before` 上传的全部诊断，返回 `{"deleted": n}` |
| `GET /api/media/{item_id}` | 签名 URL / Sync Token / 会话 | 读取素材原图；同步接口返回的 URL 自带短期签名，可直接用于 `<img>` |
| `GET /api/lark-sidebar`、`/download`、`/install.sh` | 无 | 内置的飞书侧边栏补丁包：版本与 SHA-256、补丁包下载、安装脚本；未内置时返回 404 |
| `GET /api/lark-sidebar/hot`、`/sidebar.js` | 无 | 侧边栏热更新：元信息（热更新协议版本、版本号、`sidebar.js` 字节数与 SHA-256，不含任何 URL）与 `sidebar.js` 原文；未内置时返回 404 |

「最近使用」同步（`/api/sync/recent`）：同一账号的所有设备共享一份列表，重新登录或换设备后不丢失。`POST` 请求体为 `{"used": [{"id": "12:345", "used_at": 毫秒}], "removed": [{"id": "native:<key>", "removed_at": 毫秒}], "packs": [{"id": "pack:12", "used_at": 毫秒}]}`，`id` 为 `packId:itemId`（StickerHub 贴纸）或 `native:<飞书图片 key>`（飞书原生贴纸，可附 `width`、`height` 与预览：png / jpeg / webp 的 base64 缩略图最长 16 KB，或最长 2048 的 `http(s)` / `blob:` 地址，其他内容一律丢弃）；单次最多 50 条使用、100 条移除，请求体受 64 KB 上限约束（侧边栏按字节分批上传）。后端对每条记录分别保留最近一次使用与最近一次移除的时间，两者较新者决定记录是否可见（移除即墓碑），因此事件按任意顺序、重复上报结果都相同，其他设备的旧缓存合并上传时也不会把已移除的条目加回来；晚于服务端当前时间的时间戳按当前时间截断。每条记录还分别记住最近处理过的 8 个原始时间戳，响应丢失后重试同一操作会被识别并忽略，沿用首次生效时间，不会因为按更晚的接收时刻重新截断而盖过其他设备之后的操作。每个账号只保留最近 40 条可见记录，墓碑保留 90 天内最近 200 条。响应为 `{"version": 1, "account": "<账号标识>", "max": 40, "server_time": 毫秒, "items": [{"id", "used_at", ...}], "packs": [{"id", "used_at"}]}`，均按时间倒序。`packs`（可选，单次最多 50 条）是贴纸包的最近发送时间，`id` 为 `pack:<包 ID>`（StickerHub 同步包）或 `larkpack:<飞书 stickerSetId>`（飞书原生贴纸包），侧边栏据此排序底栏与分区；合并、截断与重试规则同上，每个账号保留最近 100 个包，与最近使用存在同一张表（不新增 schema 版本），不占最近使用的条数。

`GET /api/sync/packs` 的响应带 `lark_sidebar.version`（后端内置的补丁版本，未内置时为 `null`），侧边栏据此提示更新。侧边栏补丁包接口不需要登录：补丁包内容与本仓库 `lark_sidebar/` 源码一致，不含后端地址、令牌等任何实例配置（后端地址由安装命令参数传入），匿名可下载才能用终端一行命令安装；这些接口按 IP 限流（热更新接口单独计数），不开放跨域。

### Web 控制台（浏览器）

前端源码在 `web/`（React + TypeScript + Vite），Docker 镜像构建时自动编译并挂载在 `/` 下，与 API 同源提供服务；浏览器访问 `WEB_BASE_URL` 即可使用：

- **登录**：账号密码登录/登出；后端开放注册时显示注册入口
- **Telegram 绑定**：生成绑定码并复制 `/bind <绑定码>` 命令，在机器人中发送后页面自动刷新为已绑定
- **贴纸包**：封面、贴纸数量、动/静标识与同步状态；开关是否同步到飞书侧边栏、修改 Tab 显示名、拖拽或 ↑ ↓ 调整顺序、重新同步、删除；包详情页预览贴纸并屏蔽/恢复单张
- **授权飞书侧边栏登录**（`/#/device`）：飞书侧边栏一键登录跳转到这里，未登录时先登录；页面预填确认码并显示请求来源，核对与侧边栏一致后手动点「授权」（可填设备名）或「拒绝」，不会自动授权
- **飞书设备**：列出已授权的设备（设备名、一键登录/手动签发、令牌脱敏提示、授权与最近使用时间），按设备吊销；「高级」中可手动签发 Sync Token（明文只显示一次并可复制）并复制供侧边栏注入工具使用的配置片段（服务地址取自当前访问地址）
- **飞书侧边栏**：查看后端内置的补丁版本与 SHA-256，下载补丁包，复制 macOS 一行安装/更新命令以及重注、还原、查看状态命令（命令中的地址取自当前访问地址）

控制台使用 hash 路由（如 `/#/packs`），不依赖后端 SPA 回退；所有请求走同源会话 Cookie，写请求由浏览器携带 `Origin`，需与 `WEB_BASE_URL` 一致（请通过 `WEB_BASE_URL` 对应的地址访问控制台）。

本地开发：

```bash
# 1. 启动后端（.env 中 WEB_ENABLED=true，WEB_BASE_URL=http://localhost:5173）
uv run stickerhub
# 2. 启动前端开发服务器，/api 转发到 http://127.0.0.1:8080（可用 STICKERHUB_API_TARGET 覆盖）
cd web && npm ci && npm run dev
# 检查与构建
npm run typecheck && npm test && npm run build
```

非 Docker 部署时，`npm run build` 后将 `WEB_STATIC_DIR` 指向 `web/dist`。

### 飞书 macOS 桌面端侧边栏（可选）

`lark_sidebar/` 提供一个注入到飞书 macOS 桌面端的贴纸补丁，从上面的同步接口拉取已启用的贴纸包，融合进飞书原生表情面板：

- 打开方式：点聊天输入框工具栏的飞书原生表情按钮。补丁注入成功后该按钮显示为七彩图标（七彩线性描边 + 极淡七彩柔光底，适配浅色/深色主题），有补丁新版本时图标右上角带红点。首次使用时按钮还没有被识别，点开一次表情面板后会记住它的图标特征，之后打开飞书即显示七彩图标
- 表情面板布局对齐 Telegram（v1.8.4 起）：面板顶部新增一行 38px 的顶栏，两个页签 `Emoji` / `表情`，弹窗整体向上长高 38px（底边位置不变，不遮挡输入框工具栏）。`表情` 在顶栏以下覆盖显示 StickerHub 统一面板（飞书原生面板保持挂载，藏在下面）。记住上次使用的页签。
- `Emoji` 页（v1.8.10 起）：与「表情」页同一套交互，一条纵向无限滚动流：最近使用 → 飞书原生 Emoji（按原生面板的分组与顺序）→ 后端下发的各 Emoji 包（见上文「飞书行内 Emoji 包」）；顶部常驻搜索，支持中文名、英文 key、全拼与首字母；底栏切换与跳转分区，滚动时高亮当前分区。原生 Emoji 从原生 Emoji 页签的组件数据只读读取（进入 Emoji 页时原生面板在下面切到小黄脸页签）并缓存到本机，读不到时退回飞书 SDK 的只读查询 `GET_EMOJIS`；原生 Emoji 图片经飞书客户端本机图片通道 `native-resource://sdk/image` 显示，后端 Emoji 包的图片只用本后端的签名地址。点选后插入输入框而不是发送，面板保持打开可以连续点：依次尝试原生表情弹层的 `addEmoji`、编辑器的 `execCommand('emoji', …)`、`onEmojiClick`（会关闭面板），都不可用时提示并切回飞书原生 Emoji 页。Emoji 格子尺寸对齐飞书原生 Emoji 面板：每行 9 个、图标 24px、行距 36px，最近使用与下方网格同尺寸（v1.8.13 起）。企业自定义 Emoji（后端 Emoji 包里不在原生 Emoji 里的 key）在插入前先经 `GET_EMOJIS` 只读查询让飞书客户端加载资源，否则输入框里会显示空白方块（进入 Emoji 页时按批预取，点选时还没确认的单独查询，最多等 1.5 秒，v1.8.13 起）。设置页「上传诊断」的 `stickerPanel.emoji` 记录 Emoji 数据来源、插入入口、已渲染格子的图片状态，以及最近几次插入后输入框里 Emoji 节点的呈现状态（只看图片与 Emoji 元素的类名、属性和尺寸，不读文本，v1.8.12 起）。Emoji 的最近使用按账号跨设备同步（`/api/sync/recent-emoji`，与贴纸的最近使用分开），未登录或后端不可达时只存本机，之后补传。补丁只在面板首尾插入自己的节点，不删改飞书的界面节点；消息上的 Reaction 表情浮层不会被注入
- 统一面板是一条纵向连续滚动流：「🕘 最近使用」（5 列 × 最多 4 排）→「❤️ 飞书收藏」（第一格 ＋）→ StickerHub 同步的各贴纸包 → 飞书原生贴纸包（没有时不显示）。每个包一行标题（包名单行显示，超长省略，悬停显示全名，右侧为贴纸数）；只渲染可见区域附近的格子，滚到哪加载到哪
- 顶部常驻搜索框，按贴纸 emoji 和包名搜索 StickerHub 贴纸（飞书收藏不参与），有输入时滚动区换成搜索结果
- 底栏从左到右：`⚙` 设置（有新版本时带红点）｜`🕘` 最近使用｜`❤️` 飞书收藏｜同步包封面｜飞书原生包封面，可横向滚动；点图标滚动到对应分区，滚动时高亮当前分区。同步包按最近发送排序：只有在该包自己的分区里点击发送才把它移到同步包组最前（下次打开面板生效），从「最近使用」、收藏或搜索结果发送不重排；飞书原生包在自己的组内按同一规则排序。排序随「最近使用」按账号同步到后端，后端不可用时按本机记录排序
- `⚙` 切换到设置页（顶部「← 返回」）；打开面板时自动同步贴纸包，设置页保留「立即同步」
- 飞书收藏与原生贴纸包从飞书原生表情面板的组件数据里读取（只读，不调用飞书函数）。原生数据里只有飞书内部的图片 key，附带的 `smallUrl` 在 v1.8.5 实机上能加载但只是静态小图（GIF 不动），所以原图优先取自飞书已渲染的原生格子（飞书经自己的图片加载链路显示）：补丁从当前提交的组件树里认出每个原生格子的图片 key，先借用格子里已加载的图片地址显示，同时写入本机原图缓存（与「最近使用」共用，最多 80 张），之后重开面板直接用缓存。补丁不会自动切换藏在下面的原生面板（v1.8.6 起；v1.8.5 的自动切页会误点到飞书的表情包商店 / 管理入口），只收集飞书已渲染的格子，拿不到时依次退到持久缩略图、`smallUrl`，最后显示占位。飞书渲染层用自己的图片协议显示贴纸（v1.8.7 起）：补丁只在飞书自己的贴纸图片已用某个协议加载成功时，才在本次运行中放行这个协议借用地址（脚本、本地文件、浏览器内部页等协议永远不放行；借来的地址只在内存里给面板显示和写入本机原图缓存，不写进最近使用记录、不同步到后端）。面板格子平时是静态首帧，聊天消息里同一张贴纸在播放动图，所以补丁也从当前会话里已渲染的贴纸消息按图片 key 借用地址；动图优先于静态图，写入原图缓存时按文件头判断是不是动图，已缓存的动图不会被静态图覆盖。`smallUrl` 是静态小图：拿不到动图来源时显示为静态图，不报错。原生包的底栏封面优先用原生底栏该包页签上已加载的图标（v1.8.5 起）
- 右键菜单（整个面板的删除操作统一走右键）：所有贴纸都有「发送」「复制为图片」（没有可读取图片地址的原生贴纸不可复制）；「最近使用」外加「从最近使用移除」；飞书收藏外加「从飞书收藏删除」：与飞书原生右键菜单一致，点了直接调用飞书自己的删除，不再弹确认层（v1.8.11 起；v1.8.8–1.8.10 有二次确认），只删与这张图片 key 和贴纸编号都对应的那一条，以飞书派发的新收藏列表确认删除成功（v1.8.8 起）；找不到飞书原生收藏列表或对应的这一张时不删除，改为切回飞书原生 ❤️ 收藏由你右键删除。飞书收藏在任何地方增删后（包括原生面板里），回到「表情」页立即显示最新列表，不用重开面板（v1.8.8 起，以飞书的收藏变化通知为准）。点 ＋ 添加收藏时，补丁在面板下面切到飞书原生 ❤️ 收藏并点它的 ＋，由飞书弹出选图窗口、上传并加入收藏，面板保持打开，添加完成后立即出现在 ❤️ 飞书收藏（v1.8.9 起；找不到原生 ＋ 时退回切到飞书原生 ❤️ 收藏，由你点里面的 ＋）；切原生页签时（原生底栏页签只在页签滚动区 `.sticker-sets-scroller` 里认：滚动区里依次是小黄脸、❤️ 收藏与各原生包，补丁先分别收集三路证据：页签类名里的小黄脸 / 收藏提示、按组件数据认出的原生包页签位置（全部或部分认出）、页签数与原生包数。有任何位置证据时候选固定为第 1、2 个页签；完全没有位置证据时，才用两种类名提示各自唯一命中的位置兜底。之后对候选做一次一致性校验：页签数不等于原生包数加 2、认出的包页签落在候选上、类名提示多处命中或不在候选位置，任何一处矛盾都不认、不点，原因记进诊断。左边的 ＋ 表情包商店与右边的齿轮管理入口永远不点，v1.8.6 起），删除的退路同样切到飞书原生 ❤️ 收藏，并把那张贴纸滚动到可见处）
- 点击贴纸直接发出飞书原生贴纸消息（静图与 GIF 动图都以贴纸气泡发送，GIF 保持动画）
- 贴纸还没有飞书 `image_key` 时，侧边栏读取原图（PNG / GIF），经飞书客户端自身的上传通道上传拿到 key 后立即发送，并在后台上报后端缓存（上报失败不影响发送，下次发送会再上传）；之后同一账号再发送不用重新上传
- 发送时如果飞书拒绝已缓存的 key，侧边栏会重新上传一次再发送并覆盖上报；Alt（⌥）+点击可手动强制重新上传
- Shift+点击（或上传失败时）改为把贴纸复制为 PNG 图片，按 ⌘V 粘贴发送；GIF 此时只保留首帧
- 发送后自动关闭表情面板：默认开启，可在设置页取消勾选（取消后按用户设置保留，不会被新版本改回）
- 「🕘 最近」按使用时间倒序混合展示 StickerHub 贴纸与在飞书原生面板（❤️ 收藏、原生贴纸包）里发送过的单个贴纸（不含小黄脸 Emoji），与 StickerHub 贴纸共用 40 条上限；在「最近」里点原生贴纸记录会用记录的飞书图片 key 直接再次发送，发送失败（如贴纸已失效）时只提示，不会重传或复制。记录原生贴纸时会把原生格子里飞书已加载出的原图（含 GIF 等动图）按图片 key 缓存在本机 IndexedDB（只在本机、不上传，最多 80 张、单张不超过 4 MB），「最近」与原生面板一样清晰、动图会动，重启飞书后仍可显示；同时生成一张按 2x 像素密度的兜底缩略图（长边约 128 像素，随最近使用记录同步），只在原图缓存不可用（如换了设备、缓存被清理或读取失败）时显示。都不可用时显示「预览失效」占位（悬停有说明），点击仍发送原来那张，在 ❤️ 收藏或原生贴纸包里再发送一次即可刷新预览。补丁只从飞书当前已渲染的界面数据里读取被点击那一格的贴纸，无法确认是哪一张时不记录，原生发送不受影响
- 「🕘 最近」按 StickerHub 账号保存在后端，同一账号的所有设备看到同一份列表（含移除），重新登录或换设备后不丢失。本机保留一份离线缓存：后端不可达时照常显示与记录，恢复后自动补传；从只存本机的旧版本升级后，第一次同步会把本机已有的记录合并上传（排在其他设备的真实使用记录之后）。设置页「登录」下方显示最近一次同步状态与待上传条数
- 设置页「诊断信息」：一键采集飞书界面结构（元素类名、位置、计算样式、输入框工具栏的按钮与 SVG 图标结构及其外层容器、原生表情面板的内容区 / 根容器 / 外层弹窗定位结果、原生表情按钮识别方式、主题 CSS 变量）为 JSON 并复制，用于飞书客户端升级后排查适配（飞书桌面端没有开发者控制台）。设置页本身就在表情面板里，「立即采集并复制」直接采集当前页面；需要采集原生贴纸页时用「3 秒后采集并复制」，点击后在倒计时内切到飞书原生贴纸 Tab。剪贴板不可用时改为在设置页显示只读文本框供手动复制。采集只读：不改动页面，也不改动侧边栏的发送状态；不读取聊天文本、输入框内容、Cookie 或 localStorage 中的数据，因此不含聊天内容、昵称、会话名、后端地址和 Sync Token。贴纸的图片地址与图片 key 按排查需要原样采集（见下文 `stickerPanel` 的 `gif` 一节），不做脱敏，诊断只上传到自己的后端。按钮的 `aria-label` / `title` 只保留内置白名单中的通用界面标签（如「表情」「图片」「Emoji」），其他一律置空；SVG 只记录是否使用 fill / stroke，不记录取值；样式与主题变量中含 `url(...)` 或网址的值会被丢弃；某一项采集出错时只记录固定错误码。原生表情面板只认可见的节点，已隐藏的残留节点不算
- 诊断信息还附带两项排查数据（同样只读、脱敏）：`runtimeProbe` 探测渲染层能力——`<meta>` CSP 原文、`new Function` / 内联 `<script>` / `blob:` `<script>` 能否执行（测试脚本只设置一个探测标志，执行后立即移除并撤销 blob 地址）、能否写入 200 KB 本地存储（测试键写入后立即删除）、`LarkAPI` / `ShellAPI` 上名字与外链相关的属性路径及类型（只读枚举，不调用）；`nativeStickerProbe` 取前 2 个可见的原生贴纸格，从其 React Fiber 向上最多 15 层输出组件类型、宿主标签与类名、props 键名，以及形如图片 key 的字段路径、长度和前缀类别，另附最近一次点击原生贴纸的摘要（只有匹配的选择器、是否找到树根 / 格子路径、停止原因码、是否找到 key 五项）；不输出任何 key 值、图片地址或文本。枚举 props、组件名、`LarkAPI` / `ShellAPI` 以及诊断用的发送入口检查都只看自身属性描述符：getter 只标记为 accessor、不执行，数组只按下标 0–2 取描述符，非字符串的 key 不做字符串转换；类名中含网址、图片 key 或长数字串的词整体丢弃。设置页另有「测试 <a> 打开浏览器」「测试 window.open」两个外链测试按钮，只打开已配置的后端根地址（未配置时为 `https://example.com`），不带 Token 或其他参数，`window.open` 只记录返回值类型与异常名。
- 设置页「诊断信息」的「上传诊断」：采集与「立即采集并复制」相同的诊断 JSON（另含下面的 `nativeCapabilities`），以本设备的 Sync Token 上传到后端，成功后显示诊断编号（`XXXX-XXXX`），把编号告诉维护者即可，不用复制粘贴。只上传白名单内的结构化分区；调试控制台只上传行数、被丢弃行数、各级别计数与是否被 CSP 拦截，不上传代码和输出内容（输出可能含聊天正文）。上传前在本机去掉本设备 Sync Token、后端地址、`shst_` 令牌、Bearer 凭据与 Cookie，其余排查信息（含图片地址与图片 key）原样上传。「我上传的诊断」列出本账号已上传的编号并可逐条删除，诊断在后端保留 7 天后自动删除
- 诊断信息中的 `nativeCapabilities` 为表情面板改版探测四项飞书原生能力：`readFavorites`（不依赖原生面板能否读到 ❤️ 收藏列表的 key、缩略图与顺序）、`addFavorite`（原生「添加到收藏」入口）、`deleteFavorite`（删除一条收藏的入口，只定位，**绝不调用**）、`listStickerSets`（能否枚举其他原生贴纸包），每项给出 `available` / `partial` / `entry_found`（只找到函数、命令或接口入口，未调用）/ `unavailable` 与入口路径：`readFavorites` 需要名字像收藏、元素带 key 与缩略图的列表才算 `available`；`listStickerSets` 需要包标识、包名、封面与贴纸列表四项结构证据齐全才算 `available`，只有部分字段时为 `partial`；其他贴纸数组（如最近使用）只记入 `scan.stickerListClues` 作为线索，不参与判定。线索来自所有 React 根的 Fiber（组件 props、hooks 状态、类组件实例字段，只看自身数据属性）、Redux 形态 store 的 `getState()`（唯一会调用的页面函数，纯读取）、webpack 模块源码中的飞书 SDK 命令常量（只读源码文本，不执行模块）以及 `LarkAPI` / `ShellAPI` 的属性路径；输出只有组件名、键名路径、命令常量、数组长度与字段名，不含 key、图片地址或文本；`panelOpen` 标明采集时原生表情面板是否打开（探测「不依赖面板」时请关闭面板后在设置页采集）
- 诊断信息中的 `stickerPanel`（v1.8.4 起）是统一面板读到的原生数据概况：当前页签、飞书收藏数、原生贴纸包数与包内贴纸数、显示图来源分布与原生数据的图片字段形态（只有计数）；v1.8.5 起另含原生底栏页签识别结果与底栏结构（只有类名、尺寸、是否含图片）、原图收集计数，以及每个原生格子的显示来源（本机缓存 / 借用原生格子 / 原图地址 / 缩略图 / smallUrl / 无）与加载结果（成功 / 失败 / 等待 / 无来源）；v1.8.6 起另含页签认不出的原因、页签滚动区结构，以及找动图来源用的 `gif` 一节；v1.8.7 起 `gif` 一节原样记录原生格子与聊天消息里贴纸图片的 `src` / `currentSrc` / `srcset`、协议名、像素尺寸、完整类名与图片 key，前几个飞书收藏的 `smallUrl` 全文与 `image`（含 `origin` / `thumbnail`）全部字段值，以及同一 key 在面板与聊天里见过的地址（对比静态首帧与动图）；`harvest` 另含本次学到的图片协议名、借到的动图数、聊天贴纸格数与认出 key 的数量、原图读取成功 / 失败数与按文件头认出的动图数；格子显示来源另分「本机缓存动图 / 借用动图」
- 设置页「诊断信息」下方有默认收起的「调试控制台（高级）」，供没有开发者工具时排查：多行输入框（⌘+Enter 或「运行」执行，按键不会传给飞书快捷键）、「清空」「复制全部输出」（剪贴板不可用时改为选中全部输出，按 ⌘C 复制），输出区限长并在内部滚动，可以用鼠标选中部分文字复制。代码通过 `new Function` 执行：单个表达式显示返回值，多条语句需要返回值时写 `return`，Promise 会等待结果，异常会显示出来；代码中的 `console.log` / `warn` / `error` 会显示在输出区，同时转发给飞书原生 console。飞书 CSP 禁止 `new Function` 时会提示不可用，不会崩溃。这里执行的是任意 JS，不要粘贴来源不明的代码；输出可能包含聊天内容或 Token，转发前请自行检查。

工具只依赖 macOS 自带的 Python 3 标准库，修改的唯一文件是飞书 App 内的 `lark-api.asar`（在其中的 `lark-api-injected.js` 末尾追加一段带标记的脚本），不修改 `Info.plist`。

**前提**

- 后端已启用 `WEB_ENABLED`，并有可登录的 Web 控制台账号（侧边栏通过浏览器一键登录获取本设备的 Sync Token，无需事先签发）；不需要飞书开放平台应用，也不需要配置 `WEB_CORS_ALLOWED_ORIGINS`（飞书桌面端聊天页以 `file://` 加载，不做跨域拦截，请求也不带可匹配的 Origin）
- 运行命令的终端已在「系统设置 → 隐私与安全性 → App 管理」中获得授权（修改 `/Applications` 下的 App 需要此权限）；请在 Mac 本机终端执行，不要通过 SSH

**安装**

补丁包随 StickerHub 发版构建：Docker 镜像内置当前版本，GitHub Release 附同一份 `stickerhub-lark-sidebar-<版本>.tar.gz`、`.sha256` 与版本清单 `manifest.json`（版本、文件名、大小、补丁包与安装脚本的 SHA-256，以及供热更新的 `sidebar.js` 大小、SHA-256 与热更新协议版本）。登录 Web 控制台打开「飞书侧边栏」页，可以看到版本号与 SHA-256、下载补丁包并复制命令。两种安装方式任选其一，**之后的更新、重注、还原请沿用同一种方式**：

方式一：一行安装（推荐）。复制控制台中已填好当前访问地址的命令，在 Mac 本机终端执行：

```bash
curl -fsSL https://sticker.example.com/api/lark-sidebar/install.sh | sh -s -- --server https://sticker.example.com
```

安装脚本从后端获取版本信息并下载补丁包，校验 SHA-256 后解压到 `~/.stickerhub-lark/app/`，再执行 `stickerhub_lark.py install --server <后端地址>`；`--server` 之后的参数（如 `--app`、`--no-restart`、`--dry-run`、`--watch`）原样传给注入工具。之后的维护命令都使用 `~/.stickerhub-lark/app/stickerhub_lark.py`。

方式二：手动安装（不通过管道执行脚本）。在控制台下载补丁包，用 `shasum -a 256` 与页面（或 GitHub Release 中同版本的 `.sha256`）比对，解压后在解压目录执行：

```bash
cd stickerhub-lark-sidebar-<版本>
python3 stickerhub_lark.py install --server https://sticker.example.com
```

之后的维护命令都在这个解压目录执行 `python3 stickerhub_lark.py <命令>`，请保留该目录；更新时下载新版本，在新目录重复上面的 `install`。也可以直接从源码目录 `lark_sidebar/` 运行，用法相同。

两种方式都适用：

- `--server` 只填协议和主机（可带端口），作为侧边栏的默认后端地址；也可以不填，之后在侧边栏设置页里填写
- 首次安装会把原版 `lark-api.asar` 按字节备份到 `~/.stickerhub-lark/backup/<飞书版本>/`，同时生成不依赖 Python 的 `restore.sh`
- 安装记录（`~/.stickerhub-lark/state.json`）保存所装的飞书 App 路径与所用的注入工具版本和路径；之后不带 `--app` 的 `install`、`reinject`、`status`、`restore` 都沿用该 App，不会改写另一份飞书；记录的 App 不存在时会报错并提示用 `--app` 指定。`status` 的 `lastToolPath` 显示上次安装所用的脚本，混用两种方式时，用旧版脚本执行 `reinject` 会被拒绝并提示改用该脚本
- 安装后飞书会自动重启。打开任一聊天，点输入框工具栏的表情按钮，在顶栏选「表情」后点底栏左下角「⚙」，确认后端地址（安装时传了 `--server` 会自动填好），点「浏览器一键登录」：系统默认浏览器会打开授权页，登录 Web 控制台后核对确认码与侧边栏显示一致，点「授权」，几秒内侧边栏自动完成登录并开始同步。浏览器没有自动打开时，用设置页的「在浏览器中打开授权页」或「复制链接」
- 无法使用一键登录时，可在 Web 控制台「飞书设备」页手动签发 Sync Token，填进设置页「高级：手动填写 Sync Token」后点「保存并同步」
- 设置页「退出登录」会吊销本设备的令牌并清除本机登录状态；「重新登录」成功后会吊销本设备之前的令牌。不再使用的设备也可以在 Web 控制台「飞书设备」页单独吊销
- 登录凭据（本设备的 Sync Token）只保存在本机飞书渲染层的 `localStorage` 中，不会写进 App 包或 `~/.stickerhub-lark/`

**更新侧边栏**

侧边栏每次同步时读取后端内置的补丁版本；比当前注入的版本新时，七彩表情图标与二层栏的 `⚙` 出现红点，StickerHub 内容区与设置页顶部提示新版本，点「复制更新命令」后粘贴到终端执行即可（即方式一的安装命令，已注入时会更新脚本并保留原有备份），飞书重启后提示消失；「稍后」只隐藏当前这个版本的提示。设置页也会显示当前版本与更新命令。手动安装的用户按方式二下载新版本后重新 `install`。

**热更新（v1.6.0 起，默认开启）**：注入的 `sidebar.js` 同时是极简 Loader 与内置兜底版。运行中的侧边栏启动约 15 秒后及之后每 6 小时，向本机配置的后端固定路径 `/api/lark-sidebar/hot` 查询；后端版本高于内置版本且热更新协议一致时，从 `/api/lark-sidebar/sidebar.js` 下载脚本，校验字节数与脚本内的版本号、协议号后缓存到飞书本地 localStorage，**关闭表情面板后当场切换到新版本**（提示「已更新到 x.y.z」），不用终端、不用重开飞书；之后打开飞书时由内置 Loader 直接执行缓存的版本。传输安全与同步接口一样由所配后端地址的 HTTP/HTTPS 承担；元信息里的任何 URL 一律不使用，脚本只从本机配置的后端拉取。

- 当场切换（v1.8.2 起）：运行中的版本在安全时机（表情面板关闭，没有进行中的发送、上传、热更新检查、诊断采集、浏览器登录或最近使用同步）先调用自己的 `dispose()` 撤销全部副作用，再执行新版本。v1.8.1 及更早的版本没有卸载能力：首次升级到 v1.8.2 后需重开飞书一次，后续更新在空闲时自动切换，无需重装。卸载约定与检查见 [`lark_sidebar/README.md`](lark_sidebar/README.md)
- 缓存版本执行出错或未按约定导出启动入口时，自动回退内置版本并把该版本记为失败（不再执行，等后端提供另一个版本）；运行中切换时新版本启动失败，同样记为失败，当前页继续运行切换前的版本（下次打开飞书由内置 Loader 回退内置版本）；缓存与后端地址绑定，换地址后不再使用；后端版本回退到不高于内置版本时清除缓存
- 设置页「热更新」：开关（关闭即安全模式，只运行注入时的内置版本，重新打开飞书后生效）、当前运行来源、「检查热更新」与「清除已下载版本」；诊断信息附带热更新状态摘要（不含脚本内容与地址）
- 注入时加 `--no-hot-update`（如 `sh -s -- --server <后端地址> --no-hot-update`）可在本机彻底关闭热更新，设置页不能再开启；之后的 `install` / `reinject` 沿用该选择，加 `--hot-update` 重新开启；`status` 输出 `hotUpdate`
- 热更新协议（Loader 与远程脚本之间的约定，`STICKERHUB_LARK_HOT_PROTOCOL`）变化或注入工具本身需要更新时，仍按上面的方式在终端执行更新命令

更新命令由本机配置的后端地址在本地拼出；改写 App 包需要终端的「App 管理」权限，所以注入工具的更新必须在终端执行。修改 `sidebar.js` 或 `stickerhub_lark.py` 时需同步提升两者的版本号（`build_bundle.py` 会校验一致），侧边栏只按版本号判断是否有更新；`sidebar.js` 的副作用须遵守卸载约定（见 [`lark_sidebar/README.md`](lark_sidebar/README.md)，由 `node --test` 检查）。

**飞书更新后重注、查看状态与还原**

飞书自动更新会替换 `lark-api.asar`，侧边栏随之消失。以下以方式一为例；方式二在解压目录把 `~/.stickerhub-lark/app/stickerhub_lark.py` 换成 `stickerhub_lark.py`：

```bash
python3 ~/.stickerhub-lark/app/stickerhub_lark.py status     # needsReinject 为 true 表示需要重注
python3 ~/.stickerhub-lark/app/stickerhub_lark.py reinject   # 按上次安装的 App 路径与后端地址重新注入，并为新版本单独备份
python3 ~/.stickerhub-lark/app/stickerhub_lark.py restore    # 还原
# 还原也可以不依赖 Python：
sh ~/.stickerhub-lark/backup/<飞书版本目录>/restore.sh
```

侧边栏设置、Token 与最近使用的本机缓存保存在飞书本地，重注后仍然保留；最近使用同时按账号保存在后端。

**飞书升级提醒（可选）**

飞书更新覆盖补丁后不会有任何提示，可以启用一个只读的 macOS LaunchAgent，在补丁失效时弹出系统通知提醒重注（默认不启用）：

```bash
python3 ~/.stickerhub-lark/app/stickerhub_lark.py watch install     # 启用；也可在 install / reinject 时加 --watch
python3 ~/.stickerhub-lark/app/stickerhub_lark.py watch status      # 查看是否启用、最近一次检查时间与结果
python3 ~/.stickerhub-lark/app/stickerhub_lark.py watch uninstall   # 关闭并删除 LaunchAgent
```

- 一行安装时可以直接启用：`curl -fsSL https://sticker.example.com/api/lark-sidebar/install.sh | sh -s -- --server https://sticker.example.com --watch`
- `watch install` 在 `~/Library/LaunchAgents/io.github.akkialab.stickerhub-lark-watch.plist` 写入 LaunchAgent 并加载，不需要管理员权限。它在登录时、飞书 App 的 `Info.plist` 变化时（飞书更新）以及每 6 小时执行一次 `watch check`，检查完即退出，不常驻
- `watch check` 只读取飞书 App 的 `Info.plist`、可执行文件与 `lark-api.asar`，判断侧边栏标记是否还在；已安装侧边栏但标记消失时发送一次系统通知，同一飞书版本只提醒一次，重注后再遇到飞书更新会重新提醒。执行过 `restore` 或 `restore.sh` 主动还原后不再提醒（`restore.sh` 会留下标记文件 `~/.stickerhub-lark/restored-by-script`，下次 `install` / `reinject` 时清除）。唯一写入的文件是检查记录 `~/.stickerhub-lark/watch.json`；`watch check --dry-run` 只输出判断结果，不发通知也不写文件
- `watch uninstall` 只有确认 LaunchAgent 已不在加载时才删除 plist；`launchctl` 卸载失败时报错并保留 plist，可直接重试
- 提醒不会自动重注或修改飞书 App，也不需要「App 管理」权限；收到通知后仍在终端执行 `reinject`
- LaunchAgent 记录的是启用时所用的 `stickerhub_lark.py` 路径；手动安装的用户删除或移动解压目录后，请在新目录重新执行 `watch install`（`watch status` 的 `toolExists` 为 `false` 表示路径已失效）

`restore` 只有同时满足两个条件时才按字节恢复备份：① 最近一次 `install` / `reinject` 注入前的 `lark-api.asar`（去掉本侧边栏后）与备份内容一致；② 当前 `lark-api.asar` 与那次注入写入的结果完全一致。只要安装后有其他插件或改动写入过该文件（包括改动后又执行过 `reinject`），或找不到对应版本的备份，就只剥离本侧边栏的标记块，其他插件与 asar 内其他文件保持不变；标记块不完整时直接中止，不做任何修改。`restore.sh` 按同样条件校验，不满足时拒绝覆盖并提示改用 `python3 stickerhub_lark.py restore`。`status` 中的 `fullRestoreAvailable` 表示当前能否整包还原。所有命令都支持 `--app <飞书 App 路径>`、`--no-restart`（不自动退出/重启飞书）与 `--dry-run`（只检查不写入）。

**说明与限制**

- 发送走飞书聊天输入框组件自带的贴纸发送入口，只发到最近聚焦的输入框所在会话。首次使用若提示「未找到发送入口」，先在该会话点开一次飞书原生表情面板（😊）再点贴纸；同时开着主会话与话题等多个输入框时，若提示「无法确认要发送到哪个会话」，先点一下目标输入框再点贴纸
- 修改后端地址、重新登录或退出登录后，旧配置的贴纸缓存会被清除，不会混用。「最近使用」只显示已确认属于当前登录账号的内容：换了登录凭据后，在后端确认账号之前只显示新凭据自己记录的使用。换凭据或退出登录时，尚未上传的使用 / 移除先用旧凭据补传，吊销旧令牌会等补传结束；补传失败的记录保留在本机，不显示也不交给其他账号，同一账号再次登录后自动补传。退出登录时清除本机列表，后端的记录保留
- 侧边栏不修改飞书的「我的表情」收藏，也不会写入飞书的内部接口对象；上传使用飞书客户端自带的 SDK 命令 `UPLOAD_SECURE_IMAGE`，图片上传到当前登录的飞书账号所在租户
- 依赖飞书客户端的内部页面结构与 SDK 命令，飞书大版本更新后可能需要升级本工具；原生贴纸发送在 macOS 飞书 8.12 上验证过，客户端上传后直发在飞书 8.13（147.0.7727.149）上验证过
- `image_key` 按 StickerHub 账号缓存一份：在多个飞书租户之间切换使用时，另一租户的 key 可能发送失败，侧边栏会自动重新上传并覆盖；若聊天里显示发送失败而侧边栏未察觉，可 Alt+点击强制重新上传，或 Shift+点击改为复制图片发送
- 如果已经装过早期验证用的 PoC 注入（`STICKERHUB_POC` 标记），请先用 PoC 工具执行 `restore` 再安装

注入与还原方式参考 [Juns-g/lark-inline-emoji](https://github.com/Juns-g/lark-inline-emoji)（MIT License），`stickerhub_lark.py` 中的 asar 读写与 quarantine 处理改编自该项目，感谢原作者。

## 环境要求

- Python 3.13
- [uv](https://docs.astral.sh/uv/)
- Docker + Docker Compose（推荐部署方式）
- `ffmpeg`（Docker 镜像已内置）
- `lottie_convert.py`（由 `lottie` 依赖提供）

## 配置环境变量

复制示例文件：

```bash
cp .env.example .env
```

编辑 `.env`：

```env
TELEGRAM_BOT_API_TOKEN=...

# 飞书配置（可选，留空则仅使用 Telegram 功能）
FEISHU_APP_ID=
FEISHU_APP_SECRET=

BINDING_DB_PATH=data/stickerhub.db
BIND_MAGIC_TTL_SECONDS=600

# 飞书 Webhook 域名白名单（JSON 格式的字符串数组）
# 不设置：使用默认白名单 ["open.feishu.cn","open.larksuite.com"]
# 设为 []：禁用白名单校验（允许任意域名，请谨慎使用）
# 设为自定义列表：如 ["open.feishu.cn","custom.domain.com"]
FEISHU_WEBHOOK_ALLOWED_HOSTS=

LOG_LEVEL=INFO
PACK_FEISHU_UPLOAD_ENABLED=false

# Web 控制台 API 与飞书侧边栏同步 API（可选，默认关闭）
WEB_ENABLED=false
WEB_HOST=127.0.0.1
WEB_PORT=8080
WEB_BASE_URL=
WEB_REGISTRATION_ENABLED=false
WEB_ADMIN_USERNAME=
WEB_ADMIN_PASSWORD=
WEB_CORS_ALLOWED_ORIGINS=
WEB_FORWARDED_ALLOW_IPS=127.0.0.1
WEB_STATIC_DIR=
WEB_LARK_SIDEBAR_DIR=
WEB_DIAGNOSTICS_ADMIN_TOKEN=
# 飞书行内 Emoji 包（随 Web 启用；留空使用默认值）
EMOJI_MARKET_REGISTRY_URL=
EMOJI_MARKET_AUTO_SYNC=
```

说明：

- `TELEGRAM_BOT_API_TOKEN`：必填，Telegram Bot API Token
- `FEISHU_APP_ID` / `FEISHU_APP_SECRET`：可选，填写后启用飞书转发和 `/bind` 功能（包括 webhook 绑定所需的图片上传能力）
- `PACK_FEISHU_UPLOAD_ENABLED`：整包登记时是否经飞书开放平台上传素材并缓存 `image_key`，默认 `false`（`image_key` 由侧边栏发送时生成）；需同时配置飞书应用
- `FEISHU_WEBHOOK_ALLOWED_HOSTS`：飞书 Webhook 域名白名单（JSON 格式，防止 SSRF 攻击）
  - 不设置：使用默认白名单 `["open.feishu.cn", "open.larksuite.com"]`
  - 设为 `[]`：禁用白名单校验（允许任意域名，**请谨慎使用**）
  - 设为自定义列表：如 `["open.feishu.cn", "custom.domain.com"]`
- `LOG_LEVEL`：日志级别，默认 `INFO`。`httpx` / `httpcore` 的请求日志固定为 `WARNING` 及以上（其 `INFO` 日志会输出含 Bot Token 的请求 URL），日志输出中的 Telegram Bot Token 会被统一替换为 `<telegram_bot_token>`
- `WEB_ENABLED`：是否启动 Web 控制台 API 与侧边栏同步 API，默认 `false`
- `WEB_HOST` / `WEB_PORT`：HTTP 监听地址与端口，默认 `127.0.0.1:8080`；在容器内运行并由反向代理或隧道转发时设为 `0.0.0.0`
- `WEB_BASE_URL`：对外访问地址（如 `https://sticker.example.com`，不带路径），启用 Web 时必填；用于生成素材链接、校验写请求来源，`https` 时会话 Cookie 带 `Secure`
- `WEB_REGISTRATION_ENABLED`：是否开放自助注册，默认 `false`
- `WEB_ADMIN_USERNAME` / `WEB_ADMIN_PASSWORD`：同时配置时，启动时若该用户名不存在则创建管理员；已存在时不修改其密码
- `WEB_CORS_ALLOWED_ORIGINS`：对同步与素材接口返回跨域响应头的来源（JSON 数组，如 `["https://sidebar.example.com"]`），默认不允许任何跨域来源，不支持 `*`；飞书 macOS 侧边栏不需要配置
- `WEB_FORWARDED_ALLOW_IPS`：信任其 `X-Forwarded-For` / `X-Forwarded-Proto` 头的反向代理 IP（逗号分隔），默认 `127.0.0.1`；用于限流识别真实客户端 IP
- `WEB_STATIC_DIR`：Web 控制台前端构建产物目录；留空时 Docker 镜像使用内置的控制台（`/app/web`），本地 `uv run` 不挂载
- `WEB_LARK_SIDEBAR_DIR`：飞书 macOS 侧边栏补丁包目录（`python3 lark_sidebar/build_bundle.py --out <目录>` 的产物）；留空时 Docker 镜像使用内置的补丁包（`/app/lark-sidebar`），本地 `uv run` 不提供下载。启动时按 `manifest.json` 校验大小与 SHA-256，不符时不对外提供
- `WEB_DIAGNOSTICS_ADMIN_TOKEN`：诊断管理接口（`/api/admin/diagnostics`）的管理令牌，至少 32 位（可用 `openssl rand -hex 32` 生成）；留空时管理接口关闭（返回 404），侧边栏仍可上传与删除自己的诊断。只在服务端配置，不要发给侧边栏用户
- `EMOJI_MARKET_REGISTRY_URL`：Emoji 市场的 `registry.json` 地址（必须 https），默认 lark-inline-emoji-market 的 GitHub 原始文件地址；包文件须与它同源
- `EMOJI_MARKET_AUTO_SYNC`：启动时库里还没有任何 Emoji 包则在后台同步一次，默认 `true`
- 环境变量留空（如 `KEY=`）等同于未设置，使用默认值
- 飞书需在应用后台开启机器人收发消息权限(im:message)以及获取与上传图片或文件资源权限(im:resource) ![lark_permission.png](docs/lark_permission.png)
- 飞书事件添加接收消息(im.message.receive_v1)并启用长连接事件能力。 ![lark_event.png](docs/lark_event.png)


## 使用 Docker Compose 部署（默认拉取 GHCR 镜像）

```bash
docker compose up -d
```

查看日志：

```bash
docker compose logs -f stickerhub
```

默认会拉取并运行：`ghcr.io/akkialab/stickerhub:latest`。

## 本地构建测试（不依赖远程镜像）

```bash
docker compose -f docker-compose.local.yml up -d --build
```

查看日志：

```bash
docker compose -f docker-compose.local.yml logs -f stickerhub
```

## 绑定流程（需配置飞书 App）

1. 在 Telegram 发送：`/bind`
2. 选择绑定方式：
   - `飞书机器人`：走魔法字符串绑定
   - `飞书 Webhook`：输入飞书自定义机器人的 webhook 地址
3. `飞书机器人`流程：
   - Telegram 返回魔法字符串
   - 在飞书机器人里发送 `/bind <魔法字符串>` 完成绑定
4. `飞书 Webhook`流程：
   - Telegram 提示输入 webhook 地址
   - 输入后立即生效，后续素材通过 webhook 发送
5. 两种绑定方式互斥，切换后仅新方式生效
6. Telegram 账号在飞书侧生成的魔法字符串上执行 `/bind <code>`（即换绑到另一身份）时，已登记的表情包会随 Telegram 账号一起转移；若两边登记了同名表情包，绑定会被拒绝并提示冲突的包名，原绑定与两边的表情包都保持不变，魔法字符串也不会被消费

> 注意：未配置 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` 时，不支持飞书 webhook 绑定与飞书转发。

### 关联 Web 账号（需启用 `WEB_ENABLED`）

1. 登录 Web 控制台后生成绑定码（`POST /api/telegram/bind-code`），有效期与 `BIND_MAGIC_TTL_SECONDS` 相同
2. 在 Telegram 机器人发送 `/bind <绑定码>`
3. Telegram 账号原有身份下的飞书绑定（机器人或 Webhook）与已登记的表情包会并入 Web 账号；Web 账号已有飞书绑定时以 Web 账号的为准
4. 以下情况绑定会被拒绝且不做任何改动、不消费绑定码：Web 账号已绑定其他 Telegram 账号；该 Telegram 账号已关联其他 Web 账号；两边登记了同名表情包
5. 已关联 Web 账号的 Telegram 账号不能再通过飞书侧生成的魔法字符串换绑；如需绑定飞书，请在 Telegram 发送 `/bind` 生成魔法字符串，再到飞书机器人执行 `/bind <code>`
6. 在 Web 端解除 Telegram 绑定后，已登记的表情包仍归属 Web 账号

## 数据存储与升级

- 绑定关系、多账号身份与已登记的表情包均保存在 `BINDING_DB_PATH` 指向的 SQLite 库中（默认 `data/stickerhub.db`），素材文件保存在同级 `stickers/` 目录。
- 程序启动时自动升级库结构（版本记录在 SQLite `user_version`）。已有数据的库升级前会在同目录生成 `stickerhub.db.bak-v<旧版本>-<时间戳>` 备份（如 `bak-v0-…`、`bak-v2-…`），原有绑定会自动关联到新的账号记录，升级后可确认运行正常再自行删除备份。
- schema v3 把 `sync_tokens` 从每个账号一个令牌改为每台设备一个（同一事务内重建该表），已签发的令牌原样保留，已连接的侧边栏无需重新登录；同时新增一键登录的授权请求表 `device_auth_requests`。v3 库无法被旧版本程序打开，回退旧版本需要恢复升级前的备份。
- schema v4 只新增「最近使用」同步表 `recent_stickers`，不改动已有表与数据；v4 库同样无法被旧版本程序打开，回退需要恢复升级前的 `bak-v3-…` 备份。
- schema v5 只新增一键上传诊断表 `diagnostic_reports`，不改动已有表与数据（`recent_stickers` 原样保留）；v5 库同样无法被旧版本程序打开，回退需要恢复升级前的 `bak-v4-…` 备份。
- schema v6 只新增飞书行内 Emoji 包表 `emoji_packs`、`emoji_items` 与 Emoji「最近使用」表 `recent_emojis`，不改动已有表与数据；Emoji 图片保存在库文件同级的 `emoji/` 目录（以内容哈希命名，可由重新同步恢复）。v6 库同样无法被旧版本程序打开，回退需要恢复升级前的 `bak-v5-…` 备份。
- 降级到旧版本前请先恢复升级前的备份；新版本程序拒绝打开高于自身支持版本的库。
- 使用 Docker Compose 时，`./data` 已挂载到容器内 `/app/data`，库与素材都会持久化。
- 启用 Web 后，会话、Sync Token、绑定码以及一键登录的设备码与确认码在库中只保存哈希；素材签名 URL 的密钥在首次启动时随机生成并保存在库中，更换库会使已签发的素材链接失效。

## 已知限制

- 个别复杂 `TGS` 贴纸可能因渲染差异转换失败。
- 飞书侧的表情“入库”仍需用户手动执行（本阶段目标如此）。
- 同步接口的 `thumbnail_url` 暂与原图相同，尚未单独生成缩略图。
- 限流计数保存在进程内存中，只适用于单实例部署，重启后清零。
