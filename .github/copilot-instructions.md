# StickerHub 仓库级 Copilot 指令

本文件为仓库级指令，适用于整个 StickerHub 代码库。

## 项目范围

- 项目是 `StickerHub`，用于 Telegram 表情素材转换与获取，支持可选的飞书转发。
- 飞书配置为可选，仅配置 Telegram Bot Token 即可使用核心功能。
- 飞书事件接收必须使用长连接模式。
- 不要为接收飞书/Telegram 事件新增 HTTP Webhook 监听端口。
- 可选的 Web 控制台 API 与飞书侧边栏同步 API（`WEB_ENABLED`，默认关闭）是唯一的 HTTP 服务，实现在 `src/stickerhub/adapters/web_app.py`。

## 技术栈

- 语言与运行时：Python 3.13。
- 包管理与任务执行：`uv`。
- 本地调试应支持直接终端运行。
- Docker Compose 主要用于分发和快速启动。

## 架构规则

- `src/stickerhub/core/` 仅放领域模型与端口协议。
- `src/stickerhub/services/` 仅放业务逻辑编排。
- `src/stickerhub/adapters/` 仅放平台 SDK、HTTP、I/O 细节。
- `src/stickerhub/main.py` 仅负责依赖装配与启动。
- `lark_sidebar/` 是运行在用户 macOS 上的飞书侧边栏注入工具（只用 Python 标准库 + 原生 JS），不属于服务端包，不得从 `src/` 引用；它只读取飞书页面的 React Fiber，不写入 `LarkAPI`/`ShellAPI` 等只读对象，后端地址与 Sync Token 只来自用户本机配置。
- `lark_sidebar/build_bundle.py` 把注入工具确定性打包为补丁包，Docker 镜像内置（`/app/lark-sidebar`），发版 workflow 从镜像取出同一份产物上传到 GitHub Release；修改 `sidebar.js` 或 `stickerhub_lark.py` 时必须同步提升两者的版本号，侧边栏只按版本号提示更新。
- 侧边栏不得下载或执行任何远程脚本（包括热更新），更新只提示用户在终端执行本地拼出的安装命令。
- 扩展能力优先走端口抽象，不要在适配器中堆跨平台硬编码分支。

## 不可破坏的业务行为

- 配置 `FEISHU_APP_ID`/`FEISHU_APP_SECRET` 时，Telegram `/bind`（无参数）应先展示两种绑定方式按钮：`飞书机器人`、`飞书 Webhook`。
- 选择 `飞书机器人` 后，流程与原有魔法字符串一致：生成魔法字符串并提示在飞书机器人执行 `/bind <code>`。
- 选择 `飞书 Webhook` 后，应提示用户输入 webhook 地址并完成绑定。
- `/bind <code>` 应将当前平台账号绑定到该魔法字符串对应身份。
- 绑定冲突策略为可覆盖：以魔法字符串所属身份为高优先级。
- 飞书机器人绑定与 webhook 绑定互斥，切换方式后仅新方式生效。
- 未配置 `FEISHU_APP_ID`/`FEISHU_APP_SECRET` 时，不支持 webhook 绑定（与飞书能力关闭保持一致）。
- Telegram 单贴纸流程必须保持两步：
  - 先立即转发表情。
  - 再提示是否发送整包。
- 整包发送保持分批（每批 `10` 个）并发，带进度更新和停止按钮。
- 用户点击停止后，应在当前批次结束后生效。
- 不支持的命令或消息类型必须返回清晰使用说明。
- 启动时注册 Telegram 命令：`/bind`、`/packs`、`/help`、`/start`。
- 单贴纸整包提示中提供「登记整个表情包」（已登记时为「重新同步」）；`/packs` 列出已登记的包并可重新同步。
- 重新同步必须是增量的：已有素材不重复下载，来源包已删除的贴纸只标记移除，不覆盖用户的启用、排序、分组名与单张屏蔽设置；任务被停止时不判定移除。

## Web API 安全规则

- 管理接口只认会话 Cookie，侧边栏同步接口只认 Sync Token，两者不得互通。
- 所有查询与写入必须带 `user_id` 条件做账号隔离，新增接口需补跨账号访问测试。
- 令牌、会话与绑定码只存哈希；日志中不得输出明文令牌、密码或带签名的素材 URL。
- 侧边栏补丁包接口（`/api/lark-sidebar*`）匿名只读、按 IP 限流、不开放跨域；补丁包与安装脚本不得包含任何实例地址或配置。
- 监听地址、端口、Base URL、注册开关与 CORS 来源只能通过环境变量配置，代码与文档不得写入实际部署的域名或主机。

## 数据库规则

- schema 版本记录在 SQLite `PRAGMA user_version`，迁移集中在 `src/stickerhub/services/database.py`，只增不删且必须幂等。
- 升级 schema 时同步提升 `SCHEMA_VERSION`，并补充旧库迁移测试。

## 媒体转换规则

- 必须支持 TGS 动态贴纸，并转换为 GIF。
- 视频或动图转发到飞书前应转换为 GIF。
- WebP 需要时应转换为 PNG。
- 转换失败必须输出可定位日志。
- 临时文件必须在 `finally` 中清理。

## 配置规则

- 环境配置统一通过 `src/stickerhub/config.py` 中的 `Settings` 读取。
- 新增配置项时必须同步更新：
  - `.env.example`
  - `README.md`
  - 对应测试
- 不要引入未被需求明确要求的配置项。

## 编码规范

- 注释、文档、用户可见提示默认使用中文。
- 新增或修改代码应保持完整类型标注。
- 避免泛化使用 `hasattr/getattr`；仅在第三方 SDK 动态对象场景做局部封装。
- `except Exception` 必须记录上下文日志，禁止静默吞错。
- 日志应带关键上下文（`platform`、`user`、`task_id`、`batch`）。
- 日志中禁止输出密钥、Token 等敏感信息。

## 测试与质量门禁

- 任何行为变化都必须新增或更新 `tests/`。
- 优先覆盖：`/bind` 解析、绑定冲突覆盖策略、Telegram 任务状态与消息解析。
- 完成修改前运行：
  - `uv run pytest`
  - `uv run pre-commit run --all-files`

## 变更自检清单

- 复用现有命名和实现模式，避免平行实现。
- 改动函数签名或契约时，同步更新调用方和测试。
- 用户可见流程变化时，同步更新 `README.md`。
- 保持改动聚焦，避免无关重构。
