import { useEffect, useState } from "react";

import { api, type LarkSidebarBundle } from "../api";
import { CopyButton, Spinner, useNotice } from "../components/common";
import { buildSidebarCommands } from "../util";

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

  const commands = buildSidebarCommands(window.location.origin);

  return (
    <section className="page">
      <h2>飞书 macOS 侧边栏</h2>
      <p className="muted">
        注入到 macOS 飞书桌面端的贴纸侧边栏，用 Sync Token 只读同步已启用的贴纸包。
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
            <div className="actions">
              <a className="btn btn-primary" href="/api/lark-sidebar/download" download>
                下载补丁包
              </a>
            </div>
            <p className="muted">
              下载后可用 <code>shasum -a 256</code> 与上面的 SHA-256（或 GitHub Release
              中同版本的 .sha256 文件）比对，解压后执行{" "}
              <code>python3 stickerhub_lark.py install --server {window.location.origin}</code>。
            </p>
          </div>

          <div className="card">
            <h3>安装与更新</h3>
            {commands ? (
              <>
                <CommandBlock
                  title="一行安装 / 更新"
                  command={commands.install}
                  hint="在 Mac 本机「终端」执行（终端需在「系统设置 → 隐私与安全性 → App 管理」中授权）。脚本会校验 SHA-256，解压到 ~/.stickerhub-lark/app/ 并注入，飞书会自动重启；侧边栏提示有新版本时执行同一条命令即可更新。"
                />
                <CommandBlock
                  title="飞书更新后重注"
                  command={commands.reinject}
                  hint="飞书自动更新会替换 lark-api.asar，侧边栏随之消失时执行。"
                />
                <CommandBlock title="查看状态" command={commands.status} />
                <CommandBlock
                  title="还原原版飞书"
                  command={commands.restore}
                  hint="可整包还原时按字节恢复首次安装前的备份，否则只移除侧边栏。"
                />
              </>
            ) : (
              <p>当前访问地址无法拼成安装命令，请下载补丁包后按上面的说明手动安装。</p>
            )}
          </div>

          <div className="card">
            <h3>安装后</h3>
            <ol>
              <li>
                在「<a href="#/token">Sync Token</a>」页签发令牌。
              </li>
              <li>
                打开飞书任一聊天，点输入框旁的「贴」按钮（或 ⌥⇧S）→「⚙ 设置」，填入后端地址{" "}
                <code>{window.location.origin}</code> 与 Sync Token，点「保存并同步」。
              </li>
              <li>
                若提示网络请求失败，请管理员把侧边栏设置页底部显示的页面来源加入后端
                WEB_CORS_ALLOWED_ORIGINS。
              </li>
            </ol>
          </div>
        </>
      )}
    </section>
  );
}
