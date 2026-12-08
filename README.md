# HTML Vault

把本地文件夹变成知识库的轻量 Web 服务。它会扫描指定文件夹里的 `.html` / `.pdf` 文件，在侧边栏整理成目录树，点击即可像阅读笔记一样查看。PDF 使用项目自带的 PDF.js 渲染，不依赖浏览器插件，平板和手机上的 Chrome 也能直接阅读。

![HTML Vault 预览](docs/preview.png)

- **零依赖**：只用 Node.js 标准库，不需要安装任何 npm 包
- **原样渲染**：HTML 笔记里的 CSS、图片、脚本、相对路径资源都会一起加载；PDF 用内置阅读器翻页、缩放、下载
- **多知识库**：可以添加任意多个文件夹，随时切换
- **搜索与折叠**：按文件名、路径搜索，展开/收起子目录
- **可折叠侧边栏**：桌面端点左上角菜单按钮即可收起，阅读区占满全宽，状态会被记住；手机上则是抽屉式目录
- **阅读进度**：自动记住并恢复每篇 HTML / PDF 的位置；刷新、重开或换设备访问都能接着读，进度保存在服务端
- **只读安全**：只读取已登记的文件夹，路径越界和符号链接逃逸都会被拒绝
- **远程友好**：内置文件夹浏览器，也可以直接粘贴路径，远程访问时无需打开远程桌面

## 访问

服务已经作为后台服务常驻，直接打开：

- 本机：<http://localhost:7788>
- 局域网 / Tailscale：<http://100.66.1.2:7788>

首次打开会看到「添加知识库」引导：

1. 点击 **选择文件夹**，或在侧边栏点 **＋**，打开「添加知识库」弹窗；
2. 在弹窗里直接输入远程 Mac 上的文件夹路径（支持 `~/Notes`、`/Volumes/...`），或从主目录开始逐层点击进入；
3. 确认后，左侧会列出该文件夹下所有 `.html` / `.htm` / `.pdf` 文件，点击任意一篇即可阅读。

弹窗会显示当前目录里有多少 HTML 文件，并标出哪些文件夹已经添加过。整个过程只走浏览器，不需要远程桌面或系统文件选择窗口。

## 后台服务（开机自启）

项目已安装为 macOS LaunchAgent 并由 launchd 托管：

- 配置文件：`~/Library/LaunchAgents/local.html-vault.plist`
- 服务标签：`local.html-vault`
- 开机 / 登录后自动启动；进程意外退出时由 launchd 自动拉起（KeepAlive）
- 日志：`~/Library/Logs/html-vault/service.log`、`~/Library/Logs/html-vault/service-error.log`

常用命令：

```bash
# 查看状态与 PID
launchctl print gui/$(id -u)/local.html-vault | grep -E "state|pid|runs"

# 改代码后重启进程（重新读取 server.js / public/）
launchctl kickstart -k gui/$(id -u)/local.html-vault

# 改了 plist 后重新加载配置
launchctl bootout gui/$(id -u)/local.html-vault
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.html-vault.plist

# 暂停（本次登录内；下次登录仍会自启）
launchctl bootout gui/$(id -u)/local.html-vault

# 永久关闭自启
launchctl disable gui/$(id -u)/local.html-vault
launchctl bootout gui/$(id -u)/local.html-vault

# 重新启用
launchctl enable gui/$(id -u)/local.html-vault
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.html-vault.plist
```

这台 Mac 当前开启了自动登录，所以重启后服务会在自动登录完成后恢复，不需要远程桌面。如果以后关闭了自动登录，服务会在用户登录后启动。

> plist 里写死了项目路径和 Homebrew 的 node 路径。如果移动了项目目录或更换了 Node 版本，需要同步修改 plist 后重新加载。

### 关于桌面 / 文稿 / 下载

LaunchAgent 里的 node 同样受 macOS 隐私保护（TCC）限制。浏览或添加这几个目录时，系统可能在等待权限确认，表现为 5 秒后提示读取超时。

如果知识库确实在这些目录里，需要在本机打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」，添加 `/opt/homebrew/bin/node` 并启用，然后重启服务。远程无法完成这一步；把笔记放在 `~/Projects`、`~/Notes` 等不受保护的目录会更省事。

## 手动运行（开发用）

前台调试时，先停掉后台服务，否则 7788 端口会被占用：

```bash
launchctl bootout gui/$(id -u)/local.html-vault   # 可选：暂停后台服务
cd /Users/aaron/Projects/html-vault
npm start
```

调试完成后重新加载 LaunchAgent 即可恢复后台运行。

## 配置

后台服务从 plist 的 `EnvironmentVariables` 读取配置；手动运行时使用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `7788` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址。默认允许局域网访问；设为 `127.0.0.1` 则仅本机可用 |

修改 plist 后需要重新加载配置（`bootout` + `bootstrap`，命令见上文）。手动运行示例：

```bash
PORT=7799 HOST=127.0.0.1 npm start
```

## 使用说明

- 以 `.` 开头的文件和目录、`node_modules`、`.git` 等会被跳过。
- 支持 `.html`、`.htm` 和 `.pdf`；PDF 用内置的 PDF.js 阅读器展示，可连续滚动、输入页码跳转、缩放、适应宽度或下载，不依赖浏览器自带的 PDF 插件。
- 笔记中的图片、样式等资源只要位于同一个知识库文件夹内，就能通过相对路径正常加载。
- 页面在 `iframe` 中渲染，笔记里的脚本无法修改外层界面，也不会跳转整个应用。
- 点击右上角 **新标签页** 可以单独打开当前笔记；**Finder** 可以在文件管理器中定位当前文件。
- 知识库条目可以重命名或移除。移除只会删掉索引记录，**不会删除磁盘上的任何文件**。
- 桌面端点左上角的菜单按钮可以收起 / 展开侧边栏，刷新后保持上次状态。
- 打开知识库时会自动回到最近阅读的一篇笔记和上次的位置。PDF 记录页码和页内比例，HTML 记录滚动比例；跨设备换屏幕宽度也能大致对应。
- 滚动时进度会防抖保存（约 1 秒），切换到其他笔记、刷新或关闭页面时会立即保存。两个设备同时读同一篇时，以最后写入的进度为准。

## 项目结构

```
html-vault/
├── server.js            # HTTP 服务、扫描、路径校验、文件响应
├── public/
│   ├── index.html       # 页面骨架
│   ├── app.js           # 前端逻辑（目录树、搜索、路由、PDF 阅读器）
│   ├── styles.css       # 界面样式
│   ├── favicon.svg
│   └── vendor/pdfjs/    # 自带 PDF.js 运行时（Apache-2.0）
├── demo/                # 「试用示例知识库」使用的示例笔记
├── data/vaults.json     # 已添加的知识库列表（运行时生成，已被 .gitignore 忽略）
├── data/progress.json   # 阅读进度（运行时生成，已被 .gitignore 忽略）
└── package.json
```

## 实现说明

- 扫描到 20,000 篇笔记时停止，避免误选超大目录拖慢界面。
- 扫描结果缓存 4 秒；点击侧边栏的 **刷新** 会强制重新扫描。
- HTML 的字符编码会读取文件头部的 `<meta charset>`，所以 GBK 等编码的旧页面也能正确显示。
- 访问笔记的 URL 形如 `/v/<知识库 id>/<相对路径>`，服务端会用 `realpath` 校验最终路径必须位于知识库根目录之内。
- 文件响应支持 HTTP Range 请求，PDF.js 只按需读取需要渲染的页面对应的数据，几十 MB 的 PDF 也不用整份下载。
- PDF.js 运行在项目内（`public/vendor/pdfjs/`），通过 Canvas 连续渲染页面；滚动时只渲染可视区域附近的页，并回收离视口较远的 canvas，几百页的 PDF 也能保持内存可控。Android Chrome 不支持内嵌原生 PDF，所以统一用这种方式，桌面和移动端表现一致。
- 界面状态保存在浏览器的 `localStorage`；知识库列表保存在 `data/vaults.json`。
- 阅读进度按「知识库真实路径 + 文件相对路径」存放在 `data/progress.json`，所以移除后重新添加知识库仍能恢复；进度写在服务端，不依赖某台设备的浏览器。

## 安全提示

默认监听 `0.0.0.0`，同一局域网（或 Tailscale 网络）内的设备都能访问这个阅读器，而且**没有登录验证**。除了能读取已添加的知识库，访问者还可以通过「添加知识库」弹窗浏览这台机器上的目录列表，并能读取/改写阅读进度。请只在你信任的网络中使用；如果只想本机访问：

```bash
# 手动运行
HOST=127.0.0.1 npm start

# 或修改 LaunchAgent 的 HOST 后重启服务
```

服务本身是只读的：除了把知识库加入/移出列表、重命名之外，不会写入或删除你的笔记文件。
