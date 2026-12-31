import { useEffect, useState } from "react";

import { api, type LarkSidebarBundle } from "../api";
import { CopyButton, Spinner, useNotice } from "../components/common";
import { buildManualSidebarCommands, buildSidebarCommands, type SidebarCommands } from "../util";

function CommandBlock({ title, command, hint }: { title: string; command: string; hint?: string }) {
  return (
    <div className="command-block">
      <h4>{title}</h4>
      {hint && <p className="muted">{hint}</p>}
      <pre className="snippet">{command}</pre>
      <CopyButton text={command} label="复制命令" />
    </div>
  );
}

function MaintenanceCommands({ commands }: { commands: SidebarCommands }) {
  return (
    <>
      <CommandBlock
        title="飞书更新后重注"
        command={commands.reinject}
        hint="飞书自动更新会替换 lark-api.asar，侧边栏随之消失时执行；沿用上次安装的飞书 App 与后端地址。"
      />
      <CommandBlock title="查看状态" command={commands.status} />
      <CommandBlock
        title="还原原版飞书"
        command={commands.restore}
        hint="可整包还原时按字节恢复首次安装前的备份，否则只移除侧边栏。"
      />
    </>
  );
}

export function LarkSidebarPage() {
  const { notifyError } = useNotice();
  const [loaded, setLoaded] = useState(false);
  const [bundle, setBundle] = useState<LarkSidebarBundle | null>(null);

  useEffect(() => {
    api.larkSidebar().then(
      (info) => {
        setBundle(info);
        setLoaded(true);
      },
      notifyError,
    );
  }, [notifyError]);

  if (!loaded) return <Spinner />;

  const origin = window.location.origin;
  const oneLine = buildSidebarCommands(origin);

  return (
    <section className="page">
      <h2>飞书 macOS 侧边栏</h2>
      <p className="muted">
        注入到 macOS 飞书桌面端的贴纸侧边栏，浏览器一键登录后同步已启用的贴纸包，首次发送时经飞书客户端上传并缓存贴纸。
        补丁包随服务端版本发布，与当前运行的后端一致。
      </p>

      {!bundle ? (
        <div className="card">
          <p>当前部署未内置侧边栏补丁包。使用官方 Docker 镜像部署时会自动内置。</p>
        </div>
      ) : (
        <>
          <div className="card" data-testid="sidebar-bundle">
            <dl className="kv">
              <dt>当前版本</dt>
              <dd>
                <code>v{bundle.version}</code>
              </dd>
              <dt>补丁包</dt>
              <dd>
                {bundle.file}（{Math.max(1, Math.round(bundle.size / 1024))} KB）
              </dd>
              <dt>SHA-256</dt>
              <dd>
                <code className="secret">{bundle.sha256}</code>
              </dd>
            </dl>
            <p className="muted">
              以下两种安装方式任选其一，之后的更新、重注与还原请沿用同一种方式。命令需在 Mac
              本机「终端」执行，终端需在「系统设置 → 隐私与安全性 → App 管理」中授权。
            </p>
          </div>

          <div className="card" data-testid="sidebar-one-line">
            <h3>方式一：一行安装（推荐）</h3>
            {oneLine ? (
              <>
                <CommandBlock
                  title="安装 / 更新"
                  command={oneLine.install}
                  hint="脚本会校验 SHA-256，解压到 ~/.stickerhub-lark/app/ 并注入，飞书会自动重启；侧边栏提示有新版本时执行同一条命令即可更新。"
                />
                <MaintenanceCommands commands={oneLine} />
              </>
            ) : (
              <p>当前访问地址无法拼成安装命令，请使用方式二手动安装。</p>
            )}
          </div>

          <ManualInstall bundle={bundle} origin={origin} />

          <div className="card">
            <h3>安装后</h3>
            <ol>
              <li>
                打开飞书任一聊天，点输入框工具栏的表情按钮，在表情面板底部 StickerHub 栏点「⚙」，确认后端地址为{" "}
                <code>{origin}</code>，点「浏览器一键登录」。
              </li>
              <li>
                系统浏览器会打开授权页：核对确认码与侧边栏显示一致后点「授权」，侧边栏几秒内自动完成登录并同步贴纸。
                已授权的设备可在「<a href="#/token">飞书设备</a>」页查看与吊销。
              </li>
              <li>
                点击贴纸即可发送原生贴纸；首次发送某张贴纸时会先上传到飞书，稍等片刻。若提示网络请求失败，请检查后端地址能否从本机访问（无需配置跨域白名单）。
              </li>
            </ol>
          </div>
        </>
      )}
    </section>
  );
}

function ManualInstall({ bundle, origin }: { bundle: LarkSidebarBundle; origin: string }) {
  const manual = buildManualSidebarCommands(origin, bundle.version);
  return (
    <div className="card" data-testid="sidebar-manual">
      <h3>方式二：手动安装</h3>
      <p className="muted">
        不通过管道执行脚本：下载补丁包后用 <code>shasum -a 256 {bundle.file}</code>{" "}
        与上面的 SHA-256（或 GitHub Release 中同版本的 .sha256 文件）比对。
      </p>
      <div className="actions">
        <a className="btn btn-primary" href="/api/lark-sidebar/download" download>
          下载补丁包
        </a>
      </div>
      <CommandBlock
        title="解压并安装"
        command={manual.install}
        hint="在补丁包所在目录执行。请保留解压目录，以下维护命令都在该目录中执行；更新时下载新版本，在新目录重新安装。"
      />
      <MaintenanceCommands commands={manual} />
    </div>
  );
}
