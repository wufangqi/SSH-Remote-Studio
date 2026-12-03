# ⚡ SSH Remote Studio

**SSH 隧道工作台**：图形化管理本地 `-L`、远程 `-R` 与动态 SOCKS `-D` 转发——隧道可保存、断线可恢复、流量可观测；**无需在远端安装任何 agent**。支持从 `~/.ssh/config` 导入主机、跳板机与转发规则，内置远程文件浏览与轻量编辑，方便隧道排障时直接修改远端配置。

跨平台桌面应用（**Windows 优先；macOS / Linux 为 beta**），技术栈：**Electron + Node.js + [ssh2](https://github.com/mscdex/ssh2)**，渲染层为原生 HTML/CSS/JS（无前端框架、无打包器），主进程与核心逻辑完全解耦、可独立测试。

> **Tauri 2 迁移中**：仓库同时包含 `tauri/` 迁移分支。B0 生产化基线、B1 认证/主机密钥、B2 exec/完整 SFTP/ProxyJump 跳板机、B3 三类转发（本地 `-L` / 远程 `-R` / 动态 SOCKS5 `-D`）与转发自动恢复、B4 持久化/连接管理、B5 工作台 UI 已实现，并在 Windows x64 通过真实 WebView2 与 NSIS 安装验收。B6 跨平台骨架已实现（平台 keyring、macOS LaunchAgent / Linux XDG 自启动、Unix `0700/0600`、非 Windows 标准数据目录、跨平台图标与构建脚本、Tauri CI），但 macOS / Linux 没有实机构建、启动与安装验收，产物为**未签名 beta**，B6 仍为**部分完成**。**下文功能、测试与打包说明均描述当前 Electron 产品线**；Tauri 的实现范围、证据、哈希、已知限制与命令见 [Tauri 2 迁移状态](#tauri-2-迁移状态)。

![文件浏览与编辑](build/screenshot-files.png)
![端口转发面板](build/screenshot-ports.png)
![小窗隧道监控](build/screenshot-mini.png)

---

## 产品定位

**适合谁**

- 需要长期、重复访问内网数据库、管理台、消息队列等服务的开发、后端、DBA 与运维/SRE。
- 需要在无法安装 VS Code Server 或任何 agent 的受限服务器上维护配置文件的场景。
- 同时管理多条隧道，且关心连接状态、流量与断线恢复的用户。

**不适合谁**

- 需要交互式远程终端或完整 IDE 的用户：当前版本**不提供远程 shell**，也不试图替代 VS Code。
- 需要文件同步、网盘或团队协作/云同步的用户：当前不做这些方向。

**与常见方案的关系**

- 相比 VS Code Remote-SSH：它是 IDE 优先的远程开发工具，Ports 面板主要覆盖 `-L`，且转发随窗口会话结束；本工具以隧道为一等公民，覆盖 `-L/-R/-D`，支持定义持久化与重启恢复，且不需要在远端安装服务端。
- 相比 Termius / MobaXterm / FinalShell / WindTerm：它们以终端为中心，端口转发只是其中一项功能；本工具当前不做终端，专注隧道的创建、恢复与可观测性。

## 功能

### 端口转发（核心）

- **本地 `-L`**：本地端口 → 远程可达的目标服务（如把远程数据库映射到本地）。
- **远程 `-R`**：远程主机端口 → 本地服务。
- **动态 `-D`**：本地 SOCKS5 代理，经 SSH 隧道访问远程网络。
- 实时显示状态、连接数、上下行流量与实时速率；监听端口填 `0` 自动分配。
- **失败重试上限**：监听失败自动重试 5 次，仍未成功则标记为**断开**并停止重试；列表保留该记录，可手动「启动」重试。
- **自动重连与健康检查**：意外断线按退避策略重连并恢复转发；健康检查与绑定重试分离，异常时可标记状态并按预算恢复。
- **分组与批量启停**：转发可分组保存，支持按分组或选中项批量启动/停止，并分别报告成功与失败项。
- **停止不删除**：停止转发只断开监听、记录保留（状态「断开」）；只有「删除」才会移除记录，断开 SSH 连接也不删除记录。
- 监听地址非回环时（如 `0.0.0.0`）表单会提示端口将对局域网开放。

### 持久化与隧道监控

- 转发定义随连接保存；重启后恢复配置并自动重连上次的会话。「自动启动转发」按连接单独保存：开启时这条连接重连后会重新监听；关闭时配置仍保留为断开状态，可随时手动启动。其他连接不受影响。
- **小窗模式（隧道监控）**：`Ctrl+M` 或顶栏按钮把窗口收成一个置顶小窗——实时显示活动会话、每条转发的状态 / 连接数 / 上下行速率与累计流量、聚合吞吐趋势图，支持快速连接、断开会话、停止转发；一键展开回主窗口。

### 连接与安全

- **连接管理**：保存多个连接配置；支持 **密码 / 私钥文件 / SSH Agent** 三种认证；私钥口令可选；支持 **ProxyJump 跳板机** 多级链路；可为每个连接设置**主目录**（绝对路径或 `~`，留空使用服务端默认目录）。
- **`~/.ssh/config` 导入**：读取 Host / HostName / User / Port / IdentityFile / ProxyJump，以及 LocalForward / RemoteForward / DynamicForward；通配符与否定匹配按 OpenSSH 语义处理，导入后可直接连接并恢复转发。
- **主机密钥 TOFU**（首次信任并记录，再次连接校验，不一致则拒绝并告警）；可按连接选择 **严格** 或 **接受新密钥**（仅未固定过的首选密钥会被接受；已固定密钥发生变化仍拒绝）。
- 密码/私钥口令用系统加密存储（Windows DPAPI / macOS Keychain / Linux libsecret，经 Electron `safeStorage`）；配置文件以 `0600` 写入，回退明文时也不会被其他本地用户读取。
- 渲染层 `contextIsolation` + `sandbox` 开启、`nodeIntegration` 关闭，仅暴露白名单 `window.api`；禁止页面导航与内嵌新窗口。
- 配置列表接口**不回传明文密钥**；已保存的密码/口令可显式清除。

### 远程文件（辅助）

- 懒加载目录树、路径跳转、新建文件/文件夹、**打开并编辑文本文件（Ctrl+S 保存回远程）**、上传/下载、重命名、递归删除；二进制文件检测与超大文件保护。
- **保存前校验远端是否已被改动**，冲突时提示覆盖而非静默覆盖；**删除符号链接只移除链接本身**，不会波及链接目标目录。
- 用于隧道排障时快速查看/修改远端配置，不定位为完整 IDE。
- **Markdown 预览**：打开 `.md` / `.markdown` 文件默认进入安全预览（原始 HTML 不执行），支持标题、列表、表格、代码块、引用、链接与图片；` ```mermaid ` 代码块渲染为图（失败时保留源码）；相对/绝对远端图片经 SFTP 读取后以 data URL 展示，也支持 `http(s)` 图片；可一键切回编辑。

### 布局与个性化

- **面板最小化**：连接面板可从侧栏或顶栏收起/恢复；文件树可从工具栏收起/恢复。
- **拖动调整宽度**：鼠标拖动连接面板与文件树的分隔条调整宽度，双击分隔条恢复默认；宽度与收起状态本地持久化。
- **4 套主题**：午夜终端（默认）/ 日光纸白 / 复古荧光 / 星云紫，顶栏一键切换并持久化。
- **中 / 英双语**：界面全量国际化（含菜单与错误提示），顶栏切换并持久化。

## 目录结构

```
src/
  core/            # 与 Electron 解耦的核心（可纯 Node 测试）
    ssh-session.js     # SSH 连接生命周期 / 认证 / TOFU / ProxyJump / exec / SFTP 复用
    ssh-config.js      # ~/.ssh/config 解析、Host 匹配与导入画像
    sftp-service.js    # 远程文件操作
    forward-service.js # 本地/远程/动态 SOCKS5 转发
    store.js           # 配置持久化 + 可选加密
    remote-manager.js  # 会话聚合门面（IPC 的唯一对接面）
    util.js
  main/            # Electron 主进程
    main.js            # 窗口/菜单（双语）/单实例/safeStorage
    ipc.js             # IPC 处理器 + 事件推送 + 小窗窗口管理
    preload.js         # 安全桥接 window.api
    safe-storage.js    # 系统加密存储适配
  renderer/        # 渲染层 UI（原生 JS）
    index.html / styles.css   # 4 主题设计系统（CSS 变量）
    i18n.js            # 中/英字典与 data-i18n 应用
    layout.js          # 面板最小化 / 拖动宽度 / 布局持久化
    markdown.js        # 安全 Markdown 渲染（图片保留远端路径）
    ui.js / connections.js / files.js / ports.js / app.js
    mini.js            # 小窗「隧道监控」+ 每秒流量监控引擎
test/
  test-server.js       # 进程内测试 SSH 服务（ssh2.Server + fs 后端 SFTP + 转发）
  integration.test.js  # 核心集成测试（含 ProxyJump、符号链接删除、保存冲突、转发持久化与重启恢复）
  ssh-config.test.js   # SSH config 解析 / 匹配 / 导入测试
  markdown.test.js     # Markdown 渲染与安全转义测试
  ui-smoke.js          # 端到端 UI 冒烟测试（真实 UI+IPC+核心+SSH）
scripts/
  make-icon.py         # 生成图标（Pillow）
  build-win.sh         # 本机交叉构建 Windows 安装包
tauri/                 # Tauri 2 迁移分支（Rust 后端 + WebView2 前端，B0/B1/B2 exec+SFTP+ProxyJump/B3 -L/-R/-D/B4/B5）
  src-tauri/           # Rust 后端：认证 / 主机密钥 / ProxyJump 逐跳凭据 / exec / 完整 SFTP（上传下载与目录维护）/ -L/-R/-D 转发与恢复
  src/                 # 前端（原生 HTML/CSS/JS，经 Tauri command 调用后端）
  accept-startup.cjs           # 真实 WebView2 启动验收（88 项）
  accept-installed-startup.cjs # NSIS 隔离安装验收（外层 11 项 + 内嵌 88 项）
  build.cjs                    # 构建 NSIS 并断言 payload 与 canonical EXE 字节一致
  scripts/prepare-medium-workspace.cjs  # 生成 Medium Integrity staging 工作区
  evidence/                    # 本地验收证据（已 gitignore，不随仓库分发）
.github/workflows/ci.yml  # 三平台集成测试 + Linux 无头冒烟配置
LICENSE                  # MIT
```

## 开发

```bash
npm install
npm start              # 启动应用
```

> 本机（Linux）若 npm 缓存目录有 root 文件导致 EACCES，或 Electron 二进制下载失败，
> 见下方「构建环境注意事项」，用工作区缓存 + 镜像即可。

## 测试

```bash
npm test               # 核心测试（集成 + SSH config 解析 + Markdown 渲染，进程内真实 SSH 协议）
npm run smoke:headless # 端到端 UI 冒烟（Linux 无头，需 xvfb-run）
npm run smoke          # 端到端 UI 冒烟（有桌面环境）
```

> 测试基于进程内 SSH 服务，无需外部 SSH 服务器；核心测试可在 Windows / macOS / Linux 运行。
> `.github/workflows/ci.yml` 提供 Ubuntu / macOS / Windows 集成测试与 Ubuntu xvfb UI 冒烟配置，但远程 CI 当前状态未知。
> 极少数断言依赖平台能力（POSIX 权限位、符号链接），在不支持的平台上会自动跳过。

**当前未提交工作区验证结果**：核心测试共 **82 项，81 通过、0 失败、1 项跳过**；跳过项为 POSIX owner-only 权限位检查，原因是该权限语义在 Windows 不适用。Electron UI smoke **125/125 通过**，renderer console errors **0**。这些结果仅对应当前工作区，不代表安装包验收、最终复审通过或基线已提交。

核心测试覆盖：密码/密钥认证、错误密码拒绝、exec（含输出上限）、SFTP 增删改查/二进制检测/大小保护/上传下载、**递归删除不跟随符号链接**、**保存冲突检测**、**本地/动态/远程三种转发端到端**、**端口 0 重启重新分配**、**关闭自动启动时转发配置仍可见并可手动启动**、**重复端点不产生重复定义**、TOFU 主机密钥、**ProxyJump 跳板机连接、失败定位与取消清理**、**自动重连、离线配置切换、转发健康恢复**、**分组/批量启停与失败统计**、**SSH config 解析/通配符/首值优先/转发与跳板机导入**、**Markdown 渲染/HTML 转义/危险链接过滤/图片占位**、**凭据显式清除**、**配置文件权限**、存储加密不泄漏。
UI 冒烟覆盖：真实渲染层启动 → 连接 → 目录树 → 打开/编辑/保存远程文件 → **保存冲突提示** → **清除凭据与主机密钥策略入口** → **监听地址暴露警告** → 添加转发 → **转发真实隧道连通** → **主题切换与持久化** → **中英文切换与持久化** → **小窗模式与展开还原** → **SSH config 导入 → 跳板机连接 → 导入转发恢复** → **自定义主目录生效且 Home 按钮返回该目录** → **Markdown 预览与远端图片 data URL** → **Sidebar/文件树最小化、拖动宽度与恢复** → **关闭自动启动后已保存转发仍显示并可手动启动** → 零控制台错误，并输出截图到 `build/`（无显示表面时截图自动跳过，不影响断言）。

## 打包

在**目标平台**上构建对应产物（electron-builder 不支持跨平台构建 macOS/Linux 安装包）：

```bash
npm install

# Windows（在 Windows 上）
npm run dist:win        # NSIS 安装包 + 便携版 → release/

# Linux（在 Linux 上）
npm run dist:linux      # AppImage + .deb → release/

# macOS（在 macOS 上）
npm run dist:mac        # .dmg + .zip（x64 + arm64）→ release/
```

产物示例（版本号随 `package.json`）：

| 平台 | 产物 |
|---|---|
| Windows | `release/SSH Remote Studio-0.3.1-x64.exe`（NSIS 安装包）、`…-portable.exe` |
| Linux | `release/SSH Remote Studio-0.3.1-x64.AppImage`、`…-x64.deb`（beta，需在 Linux 构建验证） |
| macOS | `release/SSH Remote Studio-0.3.1-x64.dmg` / `…-arm64.dmg`（beta，需在 macOS 构建验证） |

> **下载现成版本**：前往 [GitHub Releases](https://github.com/wufangqi/SSH-Remote-Studio/releases) 获取各平台安装包。
> **历史 Windows 0.3.1 安装验收为 14/14 通过、卸载成功，但不对应当前未提交工作区。** macOS 有本地产物，但缺少对应当前 SHA 的真实启动验收；Linux 无产物；远程 CI 状态未知。macOS / Linux 仍标记为 beta。

> **Windows 在 Linux 上交叉构建**（无需 wine，产出 zip 便携版）：`bash scripts/build-win.sh`，等价于 `npm run dist:win:zip`。
> NSIS 安装器最后一步需要 wine，Linux 上通常没有，因此交叉构建默认产出 zip 便携版（功能完全一致）。
> 无论哪种方式，`release/win-unpacked/` 都是可直接运行的完整 Windows 应用目录。

### 各平台说明

| 项 | Windows | macOS | Linux |
|---|---|---|---|
| 状态 | 优先支持 | beta | beta |
| 凭据加密 | DPAPI | Keychain | libsecret / gnome-keyring（无则回退明文并提示） |
| SSH Agent | Pageant / OpenSSH Agent | `SSH_AUTH_SOCK` | `SSH_AUTH_SOCK` |
| 运行 | 双击 exe | `open -a "SSH Remote Studio"` | `./SSH Remote Studio-*.AppImage` |
| 签名 | 未配置（跳过） | 未配置（跳过，需自行签名/公证） | 不适用 |

- **Linux 以 root 运行时**需加 `--no-sandbox`（Chromium 沙箱限制），或在普通用户下运行。
- **Linux 无桌面/无密钥环**：凭据加密不可用时自动回退明文存储，状态栏会显示「明文存储」。

### 构建环境注意事项（受限网络）

- npm 缓存改用工作区目录，避免 `~/.npm` 的 root 文件导致 `EACCES`：
  `export npm_config_cache=$PWD/../.npm-cache`
- Electron 二进制与 electron-builder 二进制走 npmmirror 镜像：
  ```bash
  export ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/
  export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
  export electron_config_cache=$PWD/../.cache/electron   # 避免 ~/.cache 不可写
  ```
- 图标由 `python3 scripts/make-icon.py` 生成（需 Pillow）：`build/icon.png` 1024×1024（macOS/视网膜）+ `build/icon.ico`（Windows）。

## 使用说明

1. **新建连接**：左侧 `＋`（或 Ctrl+N，macOS 为 ⌘N）→ 填主机/端口/用户名 → 选认证方式 → 「保存并连接」。编辑已有连接时，可勾选「清除已保存的密码/口令」；「主机密钥校验」可按连接选择 TOFU / 严格 / 接受新密钥（已固定密钥变化仍拒绝）；「主目录」可填写 `/var/www`、`~/projects` 等起始目录，留空使用服务端默认主目录。
   - **从 SSH config 导入**：点击侧栏的服务器图标，选择要导入的 Host。私钥路径、跳板机与转发规则会一并导入；主连接密码需在连接设置中补充，跳板机使用配置中的私钥 / Agent。
2. **端口转发**：切到「端口转发」页 → 「转发端口」→ 选类型并填端口 → 「转发」。列表可看状态/流量/实时速率；「停止」保留记录（状态断开），「启动」重新监听，「删除」才会移除记录。悬停行可复制本地地址。
3. **小窗模式**：`Ctrl+M`（macOS ⌘M；或顶栏「小窗模式」、视图菜单）进入置顶隧道监控小窗；图钉按钮可取消置顶；`Ctrl+M` 或展开按钮回到主窗口。
4. **浏览/编辑文件**：连接后在「文件」页展开目录树，点文件打开，编辑后 `Ctrl+S`（macOS ⌘S）保存；工具栏可新建/上传/下载/改名/删除。该能力用于隧道排障时的配置查看与修改。
5. **Markdown 预览**：打开 `.md` / `.markdown` 文件默认显示预览；编辑器头部的「编辑 / 预览」按钮切换。相对路径图片会经当前 SSH 会话读取，远端不存在的图片会显示失败提示。` ```mermaid ` 代码块会画成图，渲染失败时仍显示源码。
6. **面板布局**：顶栏最左侧按钮或侧栏 `‹` 收起连接面板；文件工具栏最左侧按钮收起文件树；拖动两条分隔条调整宽度，双击分隔条恢复默认。布局自动保存。
7. **主题与语言**：顶栏右侧调色板按钮切换 4 套主题；`中文 / EN` 分段按钮切换界面语言；两者均自动保存。

## 已知限制与路线图

**当前非目标**

- 不提供远程终端（shell），不替代 VS Code 或其他 IDE；是否加入终端将根据目标用户验证结果再评估。
- 不做文件同步、网盘、团队协作或云同步。

**已知限制**

- 远程路径按 POSIX 处理（面向 Linux/Unix 远程主机）。
- 自定义主目录必须存在且为目录；无效路径会回退到服务端默认主目录并提示。
- 编辑器为轻量文本编辑（等宽 + 行号 + Tab 缩进），未集成语法高亮。
- Markdown 预览为内置安全子集：不执行原始 HTML；Mermaid 只输出经过清理的 SVG，不执行图中的 HTML 或脚本；单张远端图片读取上限 20 MiB（文本编辑器默认读取上限 8 MiB）；支持相对/绝对远端路径与 `http(s)` 图片。
- 主机密钥固定后没有应用内重置入口：密钥变化会持续被拒绝（即使选择「接受新密钥」），也不会自动恢复；需要换机时请手动清理系统凭据中对应主机的固定记录后重连。
- `~/.ssh/config` 的 `Include` 与 `Match` 暂不展开；导入时会提示，相关 Host 需直接写入主配置。
- 导入的跳板机认证沿用 SSH config（私钥 / Agent）；跳板机密码认证暂未提供编辑入口，清除后可重新导入。
- 断线后的自动重连、转发健康检查、隧道分组与批量启停已实现，并已有当前工作区验证；相关最终复审和安装包验收仍待完成。
- Windows 有历史 0.3.1 安装验收记录；macOS 有本地产物但缺当前 SHA 的真实启动验收，Linux 无产物，三平台当前安装包验收尚未完成（beta）。
- 安装包当前未配置代码签名。

**路线图（隧道优先）**

1. **M2 已完成**：ProxyJump 多级跳板机、`~/.ssh/config` 导入（Host / ProxyJump / LocalForward / RemoteForward）、导入转发随连接恢复。
2. **M2 后续**：自动重连与健康检查、隧道分组与批量启停、失败原因诊断已实现并通过当前工作区测试；`Include` / `Match` 展开仍待实现。
3. **当前固化**：最终复审、安装包验证与基线提交仍待完成，P0 尚未关闭。
4. **M3 分发与验证**：三平台 CI 跑通与产物验证、Windows 代码签名、目标用户场景验证。
5. **后续评估**：语法高亮编辑器、终端、团队共享；在目标用户验证前不默认投入。

## Tauri 2 迁移状态

> 本节只描述 `tauri/` 分支；不代表 Electron 产品线。所列数字、哈希与证据目录来自本机 Medium Integrity staging 与 CI，换机器或换源码后需重新验证。最新 Tauri 产物：[`tauri-v0.4.0` 未签名 prerelease](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.4.0)。

项目正把 Electron 桌面端迁移到 **Tauri 2（Rust 后端 + WebView2 前端）**，里程碑为 B0–B6。当前分支的真实现状是：**B0–B5 已实现（B2 含 exec、完整 SFTP 与 ProxyJump 跳板机；B3 含本地 `-L` / 远程 `-R` / 动态 SOCKS5 `-D` 与转发自动恢复），并通过 Windows x64 真实 WebView2 与 NSIS 安装验收（最终 EXE 与安装包均已完成 88 项验收）；B6 跨平台骨架已实现，macOS / Linux 产物已由 CI 原生构建并通过安装启动冒烟，但未做 Windows 等价人工验收，且无签名/公证，因此 B6 仍标为 beta / 部分完成。** 最后一轮 Windows 对等验收证据：Rust 71/71、renderer 32/32、契约 4/4、真实 SSH/SFTP smoke 74/74、真实 WebView2 UI 88/88、NSIS 隔离安装外层 11/11 + 内嵌 88/88。

### 里程碑矩阵

| 里程碑 | 范围 | 状态 | 真实证据 |
|---|---|---|---|
| **B0 生产化基线** | Tauri 2 工程、Rust/前端契约、NSIS 构建、真实启动验收通道 | **已完成（Windows）** | 契约 4/4；真实 WebView2 88/88；canonical EXE 与 NSIS 哈希见下 |
| **B1 认证与主机密钥** | 密码 / 私钥文件 / 粘贴私钥 / 口令 / Agent；RSA `rsa-sha2`；TOFU / 严格 / 接受新密钥；平台 keyring + 加密 overflow | **已实现，已验收（Windows）** | Rust 单测 71/71；SSH/SFTP smoke 74/74；真实 WebView2 88/88（含真实 RSA 私钥 UI 登录与 DPAPI 大私钥） |
| **B2 exec / 完整 SFTP / ProxyJump** | 远程命令执行、上传/下载/新建/重命名/删除、跳板机 | **已完成（Windows；exec、完整 SFTP 与 ProxyJump 均已验收）** | 88/88 中 `execTabRoundTrip`、`directoryMaintenanceRoundTrip`、`uploadViaFileInput`、`downloadWritesLocalFile`、`symlinkRemoveKeepsTarget`、`proxyJumpUiEditorRoundTrip`、`proxyJumpChainConnectAndSftp`、`proxyJumpExecThroughChain`、`proxyJumpUploadReachesServer`、`proxyJumpWrongPasswordRejected`、`proxyJumpTooManyHopsRejected`、`proxyJumpHostKeyPerHopRejected`、`proxyJumpClearHopsConnectsDirect`、`proxyJumpSecretsNotPersistedInConfig` 全部通过；Rust 71/71 与 smoke 74/74 覆盖 exec 上限/超时、`ETREELIMIT`、512 MiB 传输上限、上传中断清理，以及 ProxyJump 链路断言 |
| **B3 远程 `-R` / 动态 `-D` / 转发自动恢复** | 三类转发对等、经 ProxyJump 建链、重启恢复 | **已完成（Windows）** | 88/88 中 `localForwardEcho`、`remoteForwardUiAndEcho`、`dynamicSocksUiProxy`、`remoteForwardStopReleasesPort`、`restoreForwardsToggleEnabled`、`restoreForwardsAfterRestart`、`restoreForwardsSwitchOffKeepsStopped` 全部通过；Rust 71/71 与 smoke 74/74 覆盖 `-L` / `-R` / `-D` 端到端、远程 `-R` 与动态 `-D` 经 ProxyJump 链路、固定端口 `-R` 请求超时不断开会话、SOCKS5 握手拒绝路径与 stop 竞态；本地 `-L` 复用同一最终会话 |
| **B4 持久化与连接管理** | 原子保存与凭据补偿、重启恢复连接/转发/设置/recent/mini pin/activeSessions | **已实现，已验收（Windows）** | 88/88 中 `configCompleteAfterSaveAndRestart`、`autoPortConfiguredZeroAfterRestart`、`sessionRestartRecovery`、`deletedConnectionConfigAndCredentialsRemovedNoOrphans`、`f2SaveConnectRebuildsSessionTarget`、`f11DeleteClearsDisconnectedAndReapedSessions` 等全部通过 |
| **B5 工作台 UI** | 4 主题、中英、mini 小窗、布局、SFTP 树与文本编辑、Markdown/Mermaid 预览、实时流量 | **已实现，已验收（Windows）** | 88/88（`bilingualThemeInteraction`、`miniWindowRoundTrip`、`markdownMermaidSafePreview`、`liveForwardTraffic`、`f1DirectoryTreeExpandAndDescend` 等） |
| **B6 跨平台对等与发布门** | macOS / Linux 平台适配、非 Windows 大私钥 overflow、签名与发布验收 | **beta / 部分完成** | 已实现：平台 keyring（Windows Credential Manager + DPAPI、macOS Keychain、Linux Secret Service）、非 Windows AES-256-GCM overflow、macOS LaunchAgent / Linux XDG 自启动、Unix `0700/0600`、非 Windows 标准数据目录、`icons-cross`、`build:win/mac/linux`、Tauri CI 与 `tauri/package-lock.json`。**未完成**：macOS / Linux 仅由 CI 原生构建并通过安装启动冒烟，未做 Windows 等价人工 UI 验收；Keychain / Secret Service 未真实手工验证；未签名/未公证。`tauri-v0.4.0` 已发布为未签名 prerelease |

### 已实现并已验证（Windows x64）

- **认证**：密码、私钥文件、粘贴私钥、私钥口令、SSH Agent；RSA 使用 `rsa-sha2-*` 签名算法，并通过真实 RSA 私钥 UI 登录验收。
- **主机密钥**：TOFU 首次记录、再次连接校验；按连接可选严格 / 接受新密钥；`accept` 只接受未固定过的新密钥，**已固定密钥发生变化仍拒绝**。
- **凭据存储**：Windows Credential Manager 保存小凭据，超大私钥写入 DPAPI 加密的 overflow 文件并在重启后可继续登录；配置文件原子写入，凭据写入失败时回滚配置（补偿），删除连接时同时清理配置与凭据。
- **连接与恢复**：连接、转发定义、设置、最近文件、小窗置顶、活动会话状态在重启后恢复；重启验收含二次启动与优雅关闭。
- **ProxyJump 跳板机**：最多 4 跳，从最外层跳板开始逐跳建链；每跳独立选择密码 / 私钥（含口令）/ Agent，并使用独立系统凭据条目；逐跳执行主机密钥 TOFU / 严格 / 接受新密钥；任一跳失败会清理已建立的所有跳；连接、断开与重启恢复均覆盖跳板链路，exec、SFTP 与 `-L` / `-R` / `-D` 转发均复用经链的最终会话。
- **ProxyJump UI**：连接编辑器可添加、删除、排序跳板，展示 `local → jump → … → target` 路由；每跳可配置密码、私钥、口令与 Agent；凭据只写入系统凭据库（keyring/DPAPI），配置无明文；跳板身份或凭据变化后需重新输入。
- **本地 `-L` 转发**：分组与批量启停、`0` 端口自动分配后展示真实端口且保存值仍为 `0`（分组保存与重启后均保持 `0`）、实时上下行流量与连接数可见；停止/删除会终止活动连接，删除同时释放监听端口、清理会话状态与转发定义。
- **远程 `-R` 转发**：在远程 SSH 主机监听端口并转发回本地可达的目标服务；远程监听端口填 `0` 时由远程主机分配并回传真实端口；远端拒绝或 5 s 内无响应会在该转发上记录本地化错误，固定端口请求超时只标记失败并尽力取消远端监听、**不断开会话**，临时端口超时因无法事后定位监听才断开该会话；停止/删除会真实取消远端监听并释放端口。
- **动态 SOCKS5 `-D`**：本地 SOCKS5 代理经当前 SSH 会话访问远程网络，支持 IPv4 / IPv6 / 域名目标的 TCP CONNECT，监听端口填 `0` 自动分配；仅支持 TCP CONNECT、无认证；监听地址非回环时表单与转发列表行常驻警告，并标注「SOCKS5 未认证，将对网络开放」。
- **转发自动恢复**：`restoreForwards` 已解禁并在连接/重连成功后真实恢复该连接保存的本地、远程与动态转发；单个转发失败不影响会话；关闭开关时定义仍保留但保持断开，可手动启动。三类转发均复用经 ProxyJump 建立的最终会话。
- **转发错误与停止**：新建转发启动失败会回滚刚保存的定义（不残留半成品），并保留原始错误供表单/行本地化；停止与在途建链/通道的竞态通过 abandoned 标记收敛，停止后不再接受新通道；转发错误码在界面本地化。
- **exec（后端保留）**：在活动会话上执行单条远程命令，返回 stdout / stderr / exit code / 信号与耗时；默认 30 s 超时（上限 300 s）、默认 1 MiB 输出（上限 4 MiB，超出截断并提示）；超时返回 `ETIMEDOUT` 且会话仍可复用。原「命令」页已由交互式终端取代；后端 exec 与 `api.exec` 保留，供 smoke、ProxyJump 验收与内部断言使用。
- **交互式终端**：每个已连接主机最多 8 个 SSH PTY + 持久 shell（`xterm.js`，随应用本地打包），标签栏支持新建/切换/关闭，第 9 个由前端禁用与后端校验双重拒绝；切换主机保留该主机各终端的 scrollback，断开清理全部终端，重连成功后按断开前数量与活动位置重建（内容清空；0 个则保持空态，可手动新建）。支持输入、Ctrl+C、vim/top 与窗口缩放。输出走 Tauri Channel 原始字节，Rust 侧以有界队列合并后发送、不在 Rust 侧切分 UTF-8（Tauri Channel 无投递确认，渲染端积压由 WebView 消息队列吸收）；控制事件区分 started / exit / closed（remote/local/transport/replaced/rejected）/ error，服务端拒绝 PTY/shell 时保留错误原因。仅样式元素获得 `unsafe-inline`（xterm 运行时主题需要），脚本仍为严格 `script-src 'self'`。
- **SFTP（读写全量）**：懒加载目录树（含排序、符号链接标记、展开与下钻）、真实 `realpath` / `stat`、打开与保存远端文本、保存前冲突检测与覆盖确认、递归新建目录、重命名（覆盖确认）、删除文件与递归删除目录（**不跟随符号链接**）、分片上传（多文件、进度、覆盖确认）与下载到本地下载目录（覆盖确认、路径与文件名校验）。上传与下载共用 512 MiB 上限，图片读取上限 20 MiB、文本读取上限 8 MiB；`EACCES` / `ENOENT` / `ETOOLARGE` / `ETREELIMIT` 等错误码在界面本地化。
- **界面与安全**：Markdown/Mermaid 安全预览（原始 HTML 不执行）、4 套主题、中英双语、mini 小窗、面板布局持久化、auto-start 注册表开关；CSP 不含 inline script。
- **B2 / B3 完成状态**：exec、完整 SFTP 与 ProxyJump 跳板机，以及本地 `-L` / 远程 `-R` / 动态 SOCKS5 `-D` 与转发自动恢复均已实现并验收，无剩余延期项。

本轮覆盖要点（均含在 88 项 WebView2 验收中）：

- 目录树展开与逐级下钻；保存连接后点按重建会话目标，普通点按不重建已连接会话。
- 服务端主动断开后标记断开并 reap，手动重连可恢复；手动重连单飞（并发触发只建一条会话）。
- 凭据清除：清除已保存密码；内联私钥改为私钥路径时清除内联 key；通过 Browse 原样保存私钥路径时保留内联 key。
- 删除已断开 / 已被 reap 的连接会同时清理会话与凭据；文件面板标题随语言切换保持一致（`f5` / `f8` 断言已改为文件标题本地化）。
- 保存冲突（取消保留远端内容 / 覆盖写入 UI 内容）；自动端口 `0` 的配置持久化；20 MiB 图片读取上限。
- **B2 目录维护往返**：新建目录 → 重命名 → 递归删除；删除符号链接只移除链接本身、保留目标。
- **B2 传输**：通过文件选择器上传的文件真实写入服务端；下载写入本地下载目录。
- **B2 命令 tab（历史验收，对应旧 UI）**：在真实会话上执行命令，展示 stdout / stderr 与 exit code；该页面现已被交互式终端替换，同等后端 exec 覆盖仍保留在 smoke 与 Rust 测试中。
- **ProxyJump 编辑器与路由**：保存含两跳的链路后，编辑器展示跳板顺序与 `local → jump → target` 路由，每跳凭据字段独立保存。
- **ProxyJump 建链与复用**：经两跳链路连接并浏览 SFTP；exec 与上传通过同一链路成功；错误跳板密码、超过 4 跳、逐跳主机密钥变化分别被拒绝；清空跳板后可直接连接。
- **ProxyJump 重启恢复与无明文**：重启后跳板链路恢复为已连接并可继续 exec；跳板密码不出现在配置文件中。
- **B3 三类转发**：真实会话上本地 `-L`、远程 `-R`、动态 SOCKS5 `-D` 均连通并可观测流量；远程转发停止后监听端口可重新绑定；动态 SOCKS5 经代理完成 IPv4 与域名 CONNECT。
- **B3 恢复与跳板复用**：重启后已保存的本地、远程与动态转发自动恢复并继续连通；关闭 `restoreForwards` 后保持断开且可手动启动；Rust 单测覆盖固定端口 `-R` 超时不断开会话与 stop 竞态，smoke 覆盖远程 `-R` 与动态 `-D` 经 ProxyJump 链路及 SOCKS5 拒绝路径，本地 `-L` 复用同一最终会话。

### B6 跨平台骨架（已实现，未验收）

- **凭据**：Windows 使用 Credential Manager，超限值写入 DPAPI 加密 overflow；macOS 使用 Keychain；Linux 使用 Secret Service。非 Windows 超过 2048 UTF-8 字节的私钥写入 AES-256-GCM 加密 overflow 文件（`SRS1` 格式），32 字节主密钥保存在平台 keyring，AAD 绑定凭据身份；主密钥缺失或损坏时直接报错，不回退明文。
- **文件权限**：Unix 下数据目录与 `secrets/` 设为 `0700`，`config.json` 与 overflow 文件设为 `0600`；配置仍为临时文件 + rename 的原子写入。
- **自启动**：Windows 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`；macOS 写 LaunchAgent `com.sshremotestudio.tauri.autostart`（`RunAtLoad`、无 `KeepAlive`，App Translocation 下拒绝启用）；Linux 写 XDG autostart `.desktop`（AppImage 使用 `$APPIMAGE` 绝对路径）。
- **数据目录**：Windows 仍使用 EXE 同目录的 `startup-data`（便携运行与验收定位）；macOS / Linux 通过 `tauri.macos.conf.json` / `tauri.linux.conf.json` 覆盖为 `$CONFIG` / `$DATA` / `$LOCALDATA` / `$CACHE` 下的 `com.sshremotestudio.tauri`。
- **构建与图标**：`icons-cross/` 提供跨平台图标（含 `.icns` / `.ico`）；`build:win`（NSIS）、`build:mac`（`app` + `dmg`，`--no-sign`，另打 `.app.zip`）、`build:linux`（AppImage / deb / rpm）；新增 `tauri/package-lock.json` 固定 CLI 依赖。
- **CI**：`.github/workflows/tauri.yml` 在 Windows / macOS / Ubuntu 上执行契约检查、renderer 测试、Rust 测试（Linux 使用 mock keyring）与 Linux smoke；`tauri-v*` tag 时构建三平台未签名产物并创建 prerelease。
- **平台差异收敛**：Windows 专用文件名规则仅在 Windows 生效；Unix 单测断言目录/文件权限，smoke 额外断言 overflow 为 `SRS1` 密文、无重复副本。
- **边界**：以上只有 Windows 侧完成真实 WebView2 人工验收；macOS / Linux 已由 CI 原生构建并通过 dmg 挂载启动 / deb 安装启动冒烟，未做 Windows 等价人工 UI 验收，不能据此声称跨平台对等。

### 尚未实现 / 未覆盖

- **B2 已知限制**：上传有进度但**没有取消 UI**（后端已提供 `sftp_upload_abort`，前端未接线）；应用退出不会主动清理遗留的远端 `.part` 上传临时文件（正常断开、失败与后端 abort 会清理）；覆盖已有文件的 rename 非原子（先删目标再改名，失败窗口内两端可能都不存在）；递归删除超过 **50,000 条目或 64 层** 时返回 `ETREELIMIT`，且可能已部分删除（错误信息会给出已删数量）；下载固定落到本地下载目录（用户 Downloads，回退临时目录），没有原生「另存为」；非 Windows 平台未做实机验收。
- **ProxyJump 已知限制**：最多 4 跳；不支持 ProxyCommand、SOCKS 跳板与每跳独立策略；建链过程不可取消；IPv6 地址方括号会被规范化；同一 `host:port` 的不同 `username` 允许并存；真实外部跳板机与 Agent 跳板尚未验收。
- **B3 已知限制**：动态 `-D` 仅支持 SOCKS5 TCP CONNECT，不支持 UDP ASSOCIATE，也没有客户端认证（非回环监听会在表单与转发列表行常驻警告，并标注「SOCKS5 未认证，将对网络开放」）；没有持续健康检查或断线自动重连，转发恢复只在连接/重连成功时执行一次；`forward_start` 的单飞、失败状态与错误面仍有少量收尾；真实外部 sshd 与外部跳板机尚未验收；非 Windows 平台未做实机验收。
- **B6 未完成项**：macOS / Linux 产物由 CI 原生构建，打包任务内的 dmg 挂载启动、deb 安装启动通过，但未做 Windows 等价人工 UI 验收；macOS Keychain 与 Linux Secret Service 没有真实手工验证（CI 的 Linux 测试使用 mock keyring）；自启动只覆盖生成/清理逻辑，未验证注销后重新登录的真实拉起；无签名证书，macOS / Windows 产物均为 beta / unsigned；未做签名与公证。`tauri-v0.4.0` 已发布为未签名 prerelease；Electron 线仍为 `0.3.1`。
- 无应用内主机密钥重置入口：密钥变化需手工清理 Windows 凭据中的固定记录（与 Electron 版相同）。
- 数据目录在 Windows 通过 `appDirectoriesOverride: "./startup-data"` 固定到 EXE 同目录（便于便携运行与验收定位），非 Windows 使用标准数据目录。Windows 若安装到 `Program Files`、使用 allusers 安装或卸载清理，仍存在数据残留/写入失败风险，发布前需决策数据目录策略。
- 没有单实例锁：同时启动两个实例可能互相覆盖配置（与 Electron 版的单实例行为不同）。
- 事件桥为空（`window.api.on` 为 no-op）：状态由前端轮询与 command 调用驱动，没有后端主动推送。
- 跨用户 DPAPI 迁移不可解密：Windows overflow 私钥只能由写入它的 Windows 用户读取。
- macOS 未签名产物受 Gatekeeper 限制，首次启动需用户手动放行；发布前需要签名与公证。
- Linux 在无桌面会话 / headless 环境中 Secret Service 可能不可用或不稳定；平台 keyring 缺失时凭据读写直接报错，不回退明文。
- Tauri CI 工作流已在 PR #9 / #10 与 `tauri-v0.4.0` tag 实跑：三平台 verify 通过，三平台未签名打包与安装启动冒烟通过。
- 真实外网 SSH（含真实外部跳板与 Agent 跳板）、长期稳定性未验收。
- 主工作区 Rust 编译受 MSVC `D8050` / Low Integrity ACL 阻塞，需在 Medium Integrity staging 中构建与测试（见下）。
- 多标签终端改动已合并到 `main` 并以 `tauri-v0.4.0` prerelease 发布；README 中的验收数字来自本机 staging 与 CI，换机器需重跑。

### 本轮可复现证据

主工作区受 MSVC `D8050` / Low Integrity ACL 限制，下列 Rust、smoke 与验收结果均在 `prepare:medium` 生成的 staging 中运行；契约与 renderer 测试为纯 Node，可直接在主工作区执行。

| 检查 | 结果 | 命令 / 位置 |
|---|---|---|
| Rust 单元测试 | **71/71 通过**（staging，pinned `stable-x86_64-pc-windows-msvc`） | `npm --prefix tauri test` |
| renderer 单元测试 | **32/32 通过** | `npm --prefix tauri run test:renderer` |
| 契约测试 | **4/4 通过** | `npm --prefix tauri run test:contract` |
| 真实 SSH/SFTP smoke | **74/74**，`status: pass` | `npm --prefix tauri run smoke` |
| 真实 WebView2 UI 验收 | **88/88**，`cdpErrors` 0，`noRendererConsoleErrors` 通过 | `tauri/evidence/debug19333/`（最终 canonical EXE `1bdee70…`） |
| NSIS 隔离安装验收 | 外层 **11/11** + 内嵌 **88/88**，安装/卸载、注册表与快捷方式恢复全部通过，HKCU: 快照/恢复自检通过，既有安装 EXE 恢复后逐字节一致 | `tauri/evidence/debug19334/`（最终 EXE `1bdee70…` 与安装包 `f2e539…`） |

`tauri/evidence/` 已在 `tauri/.gitignore` 中忽略，克隆仓库后这些证据目录不存在，需按上面的命令重新运行。

本轮 `accept:installed` 额外执行 HKCU: 注册表快照/恢复自检：先验证目标键的存在与不存在探针，再执行导出 → 删除 → 导入往返并比对前后 SHA256；验收后既有安装 EXE 的 SHA256 与验收前一致（逐字节恢复）。`accept:startup.cjs` 的 ProxyJump exec/upload 断言已绑定该链路的 jump session id，确保结果来自跳板链路而非直连会话。

证据对应关系：canonical 最终 88/88 验收为 `debug19333`（EXE `1bdee70…`）；NSIS 隔离安装验收 `debug19334` 外层 11/11、内嵌 88/88，安装后 EXE 哈希与最终 canonical `1bdee70…` 一致。

产物哈希（最终 staging 复算）：

| 产物 | 大小 | SHA256 |
|---|---|---|
| canonical EXE `ssh-remote-studio.exe` | 10,987,008 B | `1bdee70f2e647dd2f3abc6347b46a87cf40c30354d6dcaf87e20e96529f18682` |
| NSIS 安装包 `SSH Remote Studio_0.3.1_x64-setup.exe` | 3,662,318 B | `f2e539f9d42bd0916dc26384a9702d8f71bd8e192232deb7a2c420c29a4dba46` |

`build.cjs` 会用 7z 解包 NSIS 安装包，断言其中的 payload 与 canonical EXE **字节一致**（不一致时用 payload 回写 canonical 后再次比对），最后打印 `Canonical EXE equals NSIS payload: <sha256>`，并把 EXE 与安装包设为 Medium Integrity。本轮最终构建已通过该断言（payload 与 canonical EXE `1bdee70…` 一致）；上表安装包 `f2e539…` 即 `debug19334` 隔离安装验收使用的安装包。

### 开发 / 测试 / 构建 / 验收命令

以下命令在仓库根目录执行；也可以 `cd tauri` 后去掉 `npm --prefix tauri` 前缀。

```bash
npm --prefix tauri install              # 只安装 @tauri-apps/cli 与 @tauri-apps/api（不安装 Electron 依赖）
npm --prefix tauri run contract:check   # 校验生成的契约与 canonical JSON 一致
npm --prefix tauri run test:contract    # 契约测试（4 项）
npm --prefix tauri run test:renderer    # renderer 单元测试（32 项）
npm --prefix tauri test                 # renderer 32 项 + Rust 单元测试（71 项，pinned MSVC toolchain）
npm --prefix tauri run smoke            # 真实 SSH/SFTP smoke（进程内 test-server，74 项）
npm --prefix tauri run build:win        # Windows：release + NSIS，并校验 payload 哈希
npm --prefix tauri run build:mac        # macOS 原生：app + dmg（--no-sign）与 .app.zip
npm --prefix tauri run build:linux      # Linux 原生：AppImage / deb / rpm
# 验收脚本的 cwd 是 tauri/，相对路径按该目录解析；--evidence 目录需预先存在。
npm --prefix tauri run accept:startup -- --exe <EXE 绝对路径> --config src-tauri/tauri.conf.json --evidence <证据目录>
npm --prefix tauri run accept:installed -- --installer <setup.exe 绝对路径> --accept-script accept-startup.cjs \
  --config src-tauri/tauri.conf.json --expected-exe-sha256 <canonical EXE 的 sha256> --evidence <证据目录>
```

**Medium Integrity staging（主工作区被 D8050 / Low ACL 阻塞时）**：

```bash
npm --prefix tauri run prepare:medium
# 在 %TEMP% 生成 srs-tauri-medium-* 工作区：复制 tauri/ 源码（不含 node_modules/target/evidence），
# Windows 以 junction、POSIX 以目录符号链接复用依赖，不安装或升级任何包；
# 随后在该目录内执行 cargo test / cargo run / node accept-startup.cjs。
```

> `accept:startup` 与 `accept:installed` 面向 Windows x64：要求数据根为 EXE 同目录下**预先不存在**的 `startup-data`，验收结束会清理；`accept:installed` 会把安装包装进隔离目录、跑完整 88 项、卸载并恢复原有注册表项与快捷方式。macOS / Linux 目前没有对应的安装验收脚本或实机记录。
>
> `.github/workflows/tauri.yml` 在 Windows / macOS / Ubuntu 执行验证，并在 `tauri-v*` tag 构建三平台未签名产物、创建 prerelease；该工作流已在 `tauri-v0.4.0` 实跑。

### 与 Electron 版本的关系

`src/`（Electron + ssh2）仍是当前产品线，功能覆盖见上文；`tauri/` 是同一 UI 思路的 Rust 重写分支。两者不共享运行时，验收也相互独立；B6 仍为 beta / 部分完成（macOS / Linux 未实机验收、产物未签名），Tauri 分支**不应替换** Electron 版本对外分发。

## 许可

MIT（见 [LICENSE](LICENSE)）
