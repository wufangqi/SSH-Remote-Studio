# ⚡ SSH Remote Studio

**简体中文** | [English](README.en.md)

**SSH 工作台，不止隧道**：在一个桌面应用里管理 SSH 连接、`-L/-R/-D` 端口转发、交互式终端、远端文件与 Markdown 预览，并在多台主机之间通过「文件中转站」搬运文件——**无需在远端安装任何 agent**。

跨平台桌面应用（**Windows 优先；macOS / Linux 为 beta**）。当前产品线基于 **Tauri 2（Rust 后端 + WebView2 / WKWebView / WebKitGTK 前端）**，前端为原生 HTML/CSS/JS（无打包器），终端使用本地打包的 `xterm.js`。本机终端依赖 Windows ConPTY，因此 **Windows 最低版本为 10 1809**（更早系统会在打开本机终端时返回明确错误）。

> **当前发布（0.6.5）**：[`tauri-v0.6.5` 未签名 prerelease](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.6.5)（终端页 `@` 任务派发、任务详情结果优先与折叠、Pi 裸模型名归一化，以及终端派发与快捷键修复；上一版为 [`tauri-v0.6.1`](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.6.1)）。Electron v0.3.1 已停止开发，仅作为历史版本保留（见 [历史版本与迁移](#历史版本与迁移)）。

## 下载

| 平台 | 产物 |
|---|---|
| Windows | `SSH.Remote.Studio_0.6.5_x64-setup.exe`（NSIS 安装包） |
| macOS | `SSH.Remote.Studio_0.6.5_aarch64.dmg`、`.app.zip`（未签名 beta） |
| Linux | `SSH.Remote.Studio_0.6.5_amd64.AppImage`、`.deb`、`.rpm`（未签名 beta） |

所有产物与 `SHA256SUMS` 见 [tauri-v0.6.5 release](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.6.5)。macOS 未签名产物受 Gatekeeper 限制；Windows 暂未配置代码签名。

## 产品定位

**适合谁**

- 需要长期、重复访问内网数据库、管理台、消息队列等服务的开发、后端、DBA 与运维/SRE。
- 需要在无法安装 VS Code Server 或任何 agent 的受限服务器上维护配置文件、执行排障命令的场景。
- 同时管理多条隧道、多个 SSH 会话，并需要在 A/B/C 多台主机之间搬运文件的用户。

**不适合谁**

- 以完整 IDE 为目标的重度开发场景：内置编辑器为轻量文本编辑，不替代 VS Code。
- 需要实时云同步、团队协作或网盘的用户：中转站是手动 store-and-forward，不是同步盘。

**与常见方案的关系**

- 相比 VS Code Remote-SSH：本工具以隧道、SSH 会话和多主机文件流转为一等公民，不需要在远端安装服务端。
- 相比 Termius / MobaXterm：同样提供交互式终端，但重点是 `-L/-R/-D` 转发、连接管理和文件中转站。
- 相比普通 SFTP 客户端：文件可以先进入本地持久中转站，再发往任意已连接主机；支持批量、拖拽和冲突决策。

## 核心能力

- **SSH 管理**：连接/跳板机/凭据/主机密钥统一管理，支持 `~/.ssh/config` 导入与重启恢复。
- **端口转发**：本地 `-L`、远程 `-R`、动态 SOCKS5 `-D`，带状态、流量、批量启停和定义持久化。
- **文件中转站**：远端/本机 → 本地缓存 → 任意远端；批量拖拽，冲突默认跳过，覆盖失败可回滚。
- **Markdown 预览**：安全子集、表格、代码块、Mermaid，以及本机/远端图片预览。
- **独立图片预览**：直接打开 png/jpg/gif/webp/svg/bmp/ico/avif，支持适应窗口与原始尺寸切换，只读展示，单张上限 20 MiB。
- **PDF 预览**：内置 pdf.js（本地随包，无网络请求），画布只读渲染、翻页与 25%–400% 缩放/适应宽度，单文件上限 20 MiB；加密或损坏文件回退到下载。
- **AI Agent 任务（可选）**：本地 agent bridge（`srs` CLI、`srs-mcp` stdio MCP、`srsd` 常驻）；可选远端适配器 `pi` / `codex` / `claude` / `cursor-agent` / `qoderclicn` / 自定义命令；`read-only` / `ask` 策略、审批队列与审计日志。状态栏右侧的任务中心汇总运行中/已完成任务并提醒失败与待审批；运行时页按主机探测已安装的 Agent CLI（结果缓存 30 分钟，仅显示已安装的 CLI），内置 Codex/Pi 与检测到的 Claude/Cursor/Qoder 都可直接派发，Gemini 仅检测；指定运行时后模型字段变为可搜索下拉框，自动获取该运行时的真实模型列表（30 分钟缓存，失败可手动输入）；自定义运行时保存在本机，也可从运行时行直接派发（可选择「目录跟随终端」）。本机派发可勾选可委派成员做串行委派，任务中心把委派子任务缩进显示并展示父子关系。基础 SSH 工作区**不需要任何远端组件**；可选适配器要求目标主机上已装对应 CLI 或提供自定义命令。

## 功能

### SSH 连接管理

- 保存并管理多个主机、跳板机与转发定义；连接状态、活动会话与终端数量可见。
- 认证支持密码、私钥文件、粘贴私钥、口令与 SSH Agent；RSA 使用 `rsa-sha2-*`。
- **ProxyJump**：最多 4 跳；每跳独立密码/私钥/Agent，整条链使用同一个主机密钥策略。
- `~/.ssh/config` 导入：Host / HostName / User / Port / IdentityFile / ProxyJump / LocalForward / RemoteForward / DynamicForward；`Include` / `Match` 暂不展开。
- 首次连接固定主机密钥指纹，后续变化拒绝；没有应用内重置入口，需清理系统凭据中的固定记录。
- 凭据写入平台凭据库（Windows Credential Manager + DPAPI overflow、macOS Keychain、Linux Secret Service）；配置原子写入，凭据不回传明文。
- 应用重启会恢复已保存的活动会话并重连；**网络闪断不会自动重连/自动重试**，需要手动重连或重启应用。
- 前端使用严格 CSP、不加载远程内容、无 Node 集成；自定义 SSH 命令仍拥有完整的 SSH 权限，渲染层安全边界依赖 CSP。

### 端口转发

- **本地 `-L`**：本地 `127.0.0.1:<端口>` → 经 SSH 由远端拨号到目标服务。
- **远程 `-R`**：远端 sshd 按 `bind_host` 监听 → 经 SSH 反向由本机拨号到目标服务。
- **动态 `-D`**：本地 SOCKS5 代理，经 SSH 访问远端网络；仅 TCP CONNECT，无认证，非回环监听有警告。
- 实时显示状态、连接数、上下行流量与速率；监听端口填 `0` 自动分配。
- 分组与批量启停；停止保留定义（状态「断开」），删除才移除记录。
- 「自动启动转发」按连接保存；关闭后保留定义但保持断开，可手动启动。
- 转发定义随连接持久化；应用重启或手动重连后可恢复。网络闪断后不会自动重连，1 秒轮询发现掉线后清理会话、终端和监听。

### 文件中转站

- **来源**：远端文件树中的文件，或本机文件（本机文件树 / 系统拖入 / 文件选择器）。
- **目标**：任意已连接的远端主机目录；本机在 MVP 中只作为来源，不支持本机目标。
- **批量**：复选框、Ctrl/Cmd 多选、Shift 范围；拖未选中行只拖单行，拖已选中行拖整组。
- **取回**：远端/本机 → 本地持久缓存，显示真实进度；支持取消、失败/中断重试和重启恢复。
- **发送**：中转站卡片拖到远端文件夹行或当前目录空白区；发送成功后条目保留，并记录目标徽标。
- **冲突**：目标同名时默认「跳过」，可选择覆盖、重命名或应用到本批剩余冲突；目录目标禁止覆盖，绝不默认覆盖。
- **覆盖安全**：上传到临时文件后，目标先改名备份，再替换；失败时回滚，正常成功删除备份。
- **缓存与清空**：中转站使用独立、可配置的本地目录，默认 10 GiB 硬配额，默认不自动删除；提供手动清空。
- **明文提示**：缓存内容**不加密**，首次使用会提示；请避免长期暂存敏感文件。
- **故障降级**：站点目录失效时回退到应用数据目录；仍不可用则进入 degraded 状态，应用照常启动，修复路径前不能新增/发送。
- **仅文件**：一期只支持文件，不支持文件夹递归；源目录/符号链接会被拒绝。

### Markdown 预览与远程文件

- 懒加载目录树、路径跳转、新建文件/文件夹、打开并编辑文本（Ctrl+S 保存）、上传/下载、重命名、递归删除；二进制与超大文件保护。
- **大文件与编码**：超过 8 MiB 的文本以 2 MiB 只读前缀打开，可下载完整文件；UTF-16/GB18030/未知或损坏编码只读预览，编码可手动切换；仅干净 UTF-8 可保存。
- 保存前校验远端 mtime，冲突时提示覆盖而非静默覆盖；删除符号链接只移除链接本身。
- **Markdown 预览**：安全子集，原始 HTML 不执行；支持表格、代码块与 ` ```mermaid ` 图；可一键切回编辑。
- **图片**：本机 Markdown 可读取本机 `C:/...` 图片；远端 Markdown 只加载经 SFTP 读取的远端相对图片（20 MiB 上限），不会读取本机文件；外部 `http(s)` 图片受 CSP 限制。
- **PDF**：打开 `.pdf` 直接进入只读画布预览（不再显示十六进制）；支持上一页/下一页、适应宽度与 25%–400% 缩放；加载或渲染中关闭、切换文件会取消渲染并丢弃过期读取结果（读取本身不可中断），同时释放画布；切回文件页会补绘被延迟或中断的页面，适应宽度按当前容器宽度重算；超过 20 MiB、加密、损坏或读取失败时给出说明并保留下载入口。内置 pdf.js 6.5.438 及字体/cMap 资源随包分发，不发起任何网络请求。
- **终端目录联动**：开启「跟随终端」后，终端 `cd` 会在切回文件页时同步目录；默认关闭。
- **终端路径直达**：Ctrl/Cmd 点击终端输出中的文件/目录路径，直接打开文件或切换目录；点击时才校验远端路径。
- 内置编辑器为轻量文本编辑，不替代 VS Code。

### 终端

- 每个已连接主机最多 **8 个** SSH PTY + 持久 shell，标签栏支持新建/切换/关闭；第 9 个由前端禁用与后端 `validation` 双重拒绝。
- 切换主机显示该主机的终端集合，各自 scrollback 保留；断开清理全部终端，重连按断开前数量与活动位置重建（内容清空；0 个保持空态）。
- 支持输入、Ctrl+C、`vim`/`top` 与窗口缩放；每个标签独立窗口尺寸。
- 服务端拒绝 PTY/shell 时保留明确错误与 Reopen，并主动发送 EOF/CHANNEL_CLOSE，不泄漏远端通道。
- 输出走 Tauri Channel 原始字节，Rust 侧有界队列合并后发送，不在 Rust 侧切分 UTF-8；控制事件区分 `started` / `exit` / `closed` / `error`。
- 另有本机终端，使用 Windows ConPTY / Unix `$SHELL`，与本机文件页共享工作区。
- **终端页任务派发**：终端页底部的输入区可直接输入 `@` 或点击目标入口，从当前主机可派发的运行时中选择「主机@智能体」，填写任务描述后发送（Enter 发送、Shift+Enter 换行）。请求以结构化的主机/智能体/prompt/工作目录字段走现有 `agent_start`、审批与策略链路，不向终端写入任何输入或注入命令；派发成功后打开对应任务详情，失败时保留输入并就地提示。本机主机需先在设置中启用本机派发，主机未连接时输入区禁用并说明原因。

### AI Agent 任务（srs / srsd / srs-mcp）

- **本地 bridge**：应用在本机回环地址上提供一个 token 保护的 IPC（`agent/endpoint.json` + token 文件，仅接受 `127.0.0.1`）；三个入口共用它：`srs` 命令行、`srs-mcp`（stdio MCP server）与 `srsd`（无界面常驻）。基础 SSH 工作区与本机文件功能不依赖这些组件。
- **任务接口**：`task.run` / `task.list` / `task.status` / `task.logs` / `task.cancel` / `task.delete` / `task.retry`、`agent.run` 与只读的 `runtimes.list` / `runtimes.models`；CLI 对应 `srs task ...`、`srs agent run ...`、`srs runtimes ...`（含 `srs runtimes models --host <id|name|local> --agent <codex|pi|cursor-agent|qoderclicn>`），`srs profiles` 在本地读取已存 Agent Profile；MCP 对应 `srs_task_run` / `srs_agent_run` / `srs_runtimes_list` 等工具集与只读的 `srs_profiles_list`，`srs_agent_run` 接受 `profileId`。`task.delete` 只删本地记录与日志，不触碰远端。
- **远程适配器（可选）**：`agent.run` 在目标主机上调用 `pi`、`codex`、`claude`、`cursor-agent`、`qoderclicn`，或用 `--custom-command` 执行自定义命令；prompt 经 SFTP 上传，远端从 `SRS_AGENT_PROMPT_FILE` 读取。工作目录留空时在远端 `~/.srs/sessions`（首次派发自动创建，0700）中运行，记录保存实际绝对路径。这要求目标主机已有对应 CLI 或可用命令，不是本工具的本地模型；检测到 CLI 只说明可执行文件存在，登录状态与模型可用性仍以远端 CLI 为准。
- **Prompt 不落盘**：prompt 只在请求与内存中传递，任务记录不保存 prompt 文本（agent 任务只保留命令模板/路径），因此 agent 任务只能通过 `srs agent run` 重新输入 prompt 再执行。
- **策略、审批与审计**：`agent-policy.json` 支持 `read-only`（拒绝 `ssh exec` / 转发 / 任务类写操作）与 `ask`（按主机/命令/网络规则放行后进入审批队列，等人批准，默认 300 秒超时）；每次决定追加到 `logs/agent-audit.jsonl`。审批用于防误操作与留痕，不是安全沙箱。
- **取消与重试**：`task.cancel` 关闭任务 SSH 通道并把记录标记为 cancelled（`read-only` 拒绝，`ask` 不排队等待）；普通任务的 `task.retry` 生成新任务并在记录里带 `retryOf` 指向原任务，原记录不变，重试重新走策略规则、`ask` 审批与审计。
- **日志**：`task.logs` 默认是一次性快照（成功或失败都退出 0）；`srs task logs --follow` 才持续跟随输出，并在任务结束时返回任务自身的退出码（124 超时 / 130 取消）。detached 任务同样支持 `--follow`：先发尾部快照，之后轮询远端 `output.log` 的新增字节，直到远程 runner 写出终态。MCP 的 `srs_task_logs` 始终是快照。
- **远端任务保留**：每个主机最多保留 **50 个已结束**的 detached 任务目录，且不保留超过 **7 天**的已结束目录（超过任一条件即清理）；bridge 启动对账和每次新建 detached 任务时执行，新建任务触发的清理在后台进行，单次最多删 100 个。正在运行、`state` 缺失或不可读的任务绝不删除。启动清理只覆盖启动对账实际触及的主机，其他主机等下次新建任务时清理。清理后对应旧任务的本机记录仍在，但远端日志不再可读。
- **状态栏任务中心**：状态栏右侧提供任务列表与通知入口，1 秒轮询（页面可见时），可查看任务详情、日志、取消与删除。失败 / 超时 / 错误 / 中断的任务与待审批请求会进入通知；成功默认不提醒。未读状态只保存在本机；删除仅移除本地任务记录与日志（running 任务需先取消）。
- **任务详情（结果优先）**：任务详情抽屉优先展示最终结果（依次取 `result` 事件、最后一条助手消息、错误事件或任务错误），运行中的任务只显示进度、不伪造结果；保留「复制结果 / 复制错误」「查看日志」以及原有的取消、删除。执行过程、完整日志与任务信息默认折叠，展开状态只属于当前查看的任务，切换或重新打开任务时重置。执行过程只列关键步骤（工具调用、助手消息、错误、最终结果、提示），reasoning / usage / raw 默认隐藏，可在「查看原始事件」中按需展开。
- **运行时页（Agents）**：按主机探测 `codex` / `pi` / `claude` / `cursor-agent` / `qoderclicn` / `gemini`（结果缓存 30 分钟，离线主机只显示缓存）；仅显示该主机**已安装**的运行时。内置 Codex/Pi 与检测到的结构化 CLI（Claude/Cursor/Qoder）都可直接派发，Gemini 仅检测；检测到只证明可执行文件存在，登录状态与模型可用性仍以远端 CLI 为准。自定义运行时保存在 `<data>/agent-runtimes.json`，从运行时行或属性面板打开已预填的派发表单。管理页提供「全部智能体 / 最近使用 / 运行时 / 任务统计」子导航；窄屏（≤980px）折叠属性面板并让表格横向滚动。
- **运行时真实模型列表**：`runtimes.models` 为只读接口，按目标主机与运行时执行各自唯一的固定列举命令（Codex 用 `codex debug models`，Pi / Cursor / Qoder 用 `--list-models`），解析为 `{id, label, provider?}`；15 秒超时、1 MiB 输出上限，输出仅用于解析，错误不回显原始输出；与探测同级受 `agent-policy.json` 的 host 规则与 `localMode` 约束并写审计（只记录命令长度与 sha256）。`claude`、`gemini` 与自定义运行时不支持自动获取，界面回退手动输入；Qoder 被截断的自定义模型 ID 行会被丢弃并在展开面板提示“部分模型不可用”。智能体编辑、派发对话框与智能体列表行内模型列共用可搜索下拉（固定定位 portal，滚动/缩放跟随并钳制在视口内），按「主机 + 运行时」缓存 30 分钟并对并发请求去重；失败时展示具体原因（截断 180 字符纯文本）并保留手动输入。Pi 模型名保存裸名、不携带 provider 前缀；旧值仅在当前模型快照精确匹配时归一化，保存与派发边界同样兜底归一化。
- **可复用 Agent Profile**：Profile 保存在 `<data>/agent-profiles.json`，包含名称、Agent、模型、沙箱、Shell、工作目录、超时、可选自定义命令与 instructions。Profile 是配置而非主机绑定：派发仍选择一台已保存主机，页面可新建/编辑/删除，本次请求显式填写的字段优先于 Profile 默认值。instructions 以 `<profile instructions: 名称>` 块放在 prompt 前面；合并后的文本仍受 48 KiB 上限约束，prompt 本身仍不落盘。任务记录保留派发时的 Profile id、名称与 revision。文件不存在视为空列表；文件不可读时报告错误且绝不覆盖；未知 Profile 在任何 SSH 连接前拒绝。
- **目录跟随终端**：派发表单内提供独立开关（默认开启，可记忆），提交时读取当前终端目录并阻止在等待/不支持时误派发；不会改变文件页的跟随开关。
- **本机串行委派（Squad-lite）**：仅当目标主机为本机时，派发表单才显示「可委派成员」，列出除当前 leader 外的已保存 Profile 供勾选（远端主机不显示该字段，也不会发送委派列表）。leader 运行期间通过 `srs task delegate` 一次一个地串行调用成员 Profile；默认委派深度 1（成员不能再委派），`agent-policy.json` 的 `maxDelegationDepth` 可提高到 2。任务中心把委派子任务按深度缩进并标记「委派」，详情抽屉展示父任务/根任务、委派深度、可委派成员与子任务摘要（Profile、状态、退出码）。委派目前只通过 `srs` CLI 与应用界面提供，未暴露为 `srs-mcp` 工具。
- **MCP 配置**：Agent 服务运行时，设置页可一键复制 `srs-mcp` 的 `mcpServers` 配置（含 `--allow-exec` 与 `SRS_DATA_DIR`）；粘贴到支持 MCP 的客户端即可，实际调用仍受 `agent-policy.json` 约束。**未创建该文件时默认 `allow`，没有额外主机/命令限制**；暴露给 MCP 客户端前建议先配置 `read-only` / `ask` 或 allowlist。Linux AppImage 的 sidecar 会先复制到应用数据目录下的 `bin/`，避免配置指向退出即消失的临时挂载路径。
- **Agent Skills**：`skills/` 维护随代码发布的 Agent Skill（当前为 `srs`）；`node scripts/sync-skills.mjs` 把仓库中的规范副本同步到本地 `.qoder/skills/`，本地副本不入库。

### 界面与个性化

- 4 套主题、中英双语、mini 小窗、连接面板/文件树/中转站宽度拖动、布局持久化、Windows 自启动开关。
- 中转站面板跨终端/文件/端口转发与跨连接常驻；窄窗切换为右侧抽屉。
- 状态栏显示连接状态、转发流量与会话数量，右侧为任务中心与通知入口。

## 架构与目录

```
tauri/
  src-tauri/        # Rust 后端：认证/主机密钥、ProxyJump、终端、SFTP、转发、中转站、持久化
    src/transfer/   # TransferManager、缓存/索引、取回/发送队列、冲突计划
    src/agent/      # agent bridge：回环 endpoint/token、任务注册表、策略/审批/审计、运行时探测与 pi/codex/claude/cursor-agent/qoderclicn/custom 适配器、srsd
    src/bin/        # ssh-remote-studio（应用）、srs（CLI）、srs-mcp（stdio MCP）、srsd（常驻）
  src/              # 原生 HTML/CSS/JS 前端（xterm.js 本地 vendor）
    transfer.js     # 中转站面板/事件/冲突/设置
    transfer-drag.js# Pointer 内部拖拽 + 系统文件拖入
    task-center.js  # 状态栏任务中心：任务/通知弹层、抽屉、删除与未读状态
    runtimes.js     # 智能体与运行时管理页：子导航、探测（仅已安装）、模型下拉与缓存、自定义配置与派发表单（支持目录跟随终端）
    approvals.js    # 审批条：pending 队列批准/拒绝
  test/             # renderer/contract 测试 + 进程内 SSH/SFTP/PTY 夹具
  smoke-server.js   # 真实 SSH 夹具启动器（供 smoke 与启动验收）
  accept-startup.cjs / accept-installed-startup.cjs
  build.cjs / build-mac.cjs / build-linux.cjs
  scripts/vendor/   # NSIS payload 校验用的 7z 与许可证
  evidence/         # 本机验收证据（gitignored，不随仓库分发）
.github/workflows/tauri.yml   # 三平台验证、打包与 prerelease
```

仓库根目录只保留 Tauri 应用、README、LICENSE 与 CI；根目录不再有 npm 包或 Electron 源码。

## 开发与测试

```bash
npm --prefix tauri ci                    # 只安装 Tauri CLI/API 与 ssh2 测试依赖
npm --prefix tauri run contract:check    # 契约快照校验
npm --prefix tauri run test:contract     # 契约测试 4 项
npm --prefix tauri run test:renderer     # renderer 520 项（含任务中心/终端派发/智能体与运行时管理/模型下拉与缓存回退/Agent Profile/派发目录跟随/审批/中转站/图片与 PDF 预览/JSON-CSV-hex/Markdown 阅读体验与代码高亮/Mermaid 图表缩放）
npm --prefix tauri test                  # renderer 520 + Rust 615 项（lib 599、host 8、srsd 8；1 ignored；Linux 完整套件，Windows 因 cfg(unix) 略少）；不含契约测试
npm --prefix tauri run smoke             # 真实 SSH/SFTP/PTY smoke（v0.5.0 期 76 项，当前分支以运行输出为准）
npm --prefix tauri run smoke:transfer    # 中转站 fetch/send/冲突/取消/断线/清空（v0.5.0 期 12 项）
# 本机 PTY 真实 smoke（ignored，默认不跑；Windows 发布前手动执行）：
cargo test --manifest-path tauri/src-tauri/Cargo.toml --lib smoke_local_pty_roundtrip -- --ignored
```

> CI 仅在推送 `tauri-v*` 发布标签或手动触发时运行；日常 PR 请在本地（Windows / Ubuntu / macOS）执行上述验证。发布工作流仍会在三平台重新跑全量测试、打包与安装启动 smoke。

测试使用进程内 SSH 服务（`tauri/test/test-server.js`），无需外部 SSH 服务器；Windows 上 Rust 测试需要 MSVC 工具链。

**Medium Integrity staging（主工作区被 D8050 / Low ACL 阻塞时）**：

```bash
npm --prefix tauri run prepare:medium
# 生成只包含 tauri/ 的 staging（不含 node_modules/target/evidence），
# 以 junction/目录符号链接复用 tauri/node_modules；随后在 staging 内执行
# cargo test / cargo run / node accept-startup.cjs。
```

## 构建

```bash
npm --prefix tauri run build:win    # Windows：release + NSIS，7z 校验 payload 与 canonical EXE 一致
npm --prefix tauri run build:mac    # macOS 原生：app + dmg（--no-sign）与 .app.zip
npm --prefix tauri run build:linux  # Linux 原生：AppImage / deb / rpm
```

Tauri CLI 与 7z 均从 `tauri/` 解析；构建产物位于 `tauri/src-tauri/target/<triple>/release/`。macOS / Linux 产物为未签名 beta。

## 验收

```bash
# 在 tauri/ 下执行（npm --prefix tauri run ... 亦可）
npm --prefix tauri run accept:startup -- --exe <EXE 绝对路径> \
  --config src-tauri/tauri.conf.json --evidence <证据目录>
npm --prefix tauri run accept:installed -- --installer <setup.exe 绝对路径> \
  --accept-script accept-startup.cjs --config src-tauri/tauri.conf.json \
  --expected-exe-sha256 <canonical EXE sha256> --evidence <证据目录>
```

`accept:startup` 与 `accept:installed` 面向 Windows x64：要求数据根为 EXE 同目录下**预先不存在**的 `startup-data`，验收结束会清理；`accept:installed` 在隔离目录安装/卸载并恢复既有注册表与快捷方式。macOS / Linux 仍没有等价的自动化安装验收脚本；0.6.0 / 0.6.1 / 0.6.5 的三平台安装验收与远端 detached / 留存验收记录见下方“当前证据”。

## 数据目录与平台

- **Windows**：数据目录固定为 EXE 同目录的 `startup-data`（便于便携运行与验收）；凭据使用 Credential Manager，超大私钥写入 DPAPI 加密 overflow。中转站默认位于该数据目录下的 `transfer-station`。
- **macOS / Linux**：通过 `tauri.macos.conf.json` / `tauri.linux.conf.json` 使用标准 `$CONFIG/$DATA/$LOCALDATA/$CACHE` 下的 `com.sshremotestudio.tauri`；凭据使用 Keychain / Secret Service，非 Windows 大私钥使用 AES-256-GCM overflow。
- Unix 数据目录 `0700`、配置文件 `0600`；配置为临时文件 + rename 原子写入。

## 验证状态（三平台）

**当前证据（0.6.5 发布，2026-12-18）**

| 检查 | 结果 |
|---|---|
| 契约测试 | 4/4 |
| renderer 单元测试 | 520/520（新增终端 `@` 任务派发、任务详情结果优先/折叠、Pi 模型裸名归一化，以及本轮派发/快捷键/UTF-8 边界修复的回归用例） |
| Rust 单元测试 | lib 599 passed + 1 ignored；bridge host 8、srsd 8 通过，合计 615 |
| 0.6.5 发布产物 | 由 `tauri-v0.6.5` 标签 CI 在三平台原生构建并上传（run `50238285424` 全绿）；六项产物 + 合并 `SHA256SUMS` 全部下载并通过 `sha256sum -c`（6/6 OK）：`x64-setup.exe` `9c0b730734c2b0acc49e55b9048a476af43d406f5e3917eeb4bfda235c89fbb4`、`aarch64.dmg` `91f596b0202d037d2c2775853470c5f2db9f13e35e6a23dcbe04ff4242f30764`、`arm64.app.zip` `51e7edbd5578419475ebd67eaef3111d28b34621bfeadc72bb910962c2dca011`、`amd64.AppImage` `747106deb4e738a33da56f667891fffb5b39bf08e12a599e0d204a4efa56b033`、`amd64.deb` `6770d59e00eb256547910f76ecbdbccd8bf7a3d4f8b514c8fd616c45484e6ab5`、`x86_64.rpm` `1a689d3b9b2af01209c8a0a14319c6ea913dba64db6919524bd58fbeecae600d` |
| 0.6.5 三平台安装验收（正式 CI 产物） | 2026-12-18 完成：三台机器均先卸载旧版 0.6.1、用户级安装 0.6.5、无 sudo。Windows：卸载 0.6.1 后静默安装；卸载注册表 `DisplayVersion` 0.6.5、`InstallLocation` 为默认用户目录，EXE 与 `srs` / `srsd` / `srs-mcp` 均为 0.6.5（宿主进程占用的旧 `srs-mcp` 已停止并替换为安装包内 sidecar 后复核），快捷方式指向默认安装目录；安装版 WebView2 CDP 冒烟通过（标题、App 对象、4 个导航入口、终端任务派发输入区可见）。Linux：移除 0.6.1 AppImage 并重建软链，AppImage 校验和匹配，解包 sidecar 0.6.5，xvfb 启动存活 12 秒（EXIT=124）。macOS：旧 app 替换并 `xattr -cr`，Info.plist 0.6.5、arm64 Mach-O、sidecar 0.6.5、进程运行 |

**历史证据（0.6.1 发布，2026-12-14，保留备查）**

| 检查 | 结果 |
|---|---|
| 契约测试 | 4/4 |
| renderer 单元测试 | 520/520（含终端 `@` 派发与任务详情结果优先/折叠、模型下拉自动获取、30 分钟缓存、失败回退手动输入、竞态与并发去重、行内菜单 portal 滚动跟随与冷开筛选、Pi 裸模型名与快照延迟归一化、智能体与运行时管理页重构、窄屏布局与 ARIA、i18n 文案统一） |
| Rust 单元测试 | lib 599 passed + 1 ignored（单线程运行；ignored 为真实 PTY smoke）；bridge host 8、srsd 8 同轮通过，合计 615 |
| 模型列表功能真机验收（本地 WebView2 CDP） | 本机真实列举 Codex 6、Pi 8、Cursor Agent 369 个模型（qoderclicn 本机未安装，解析仅单测覆盖）；冷开筛选（`deepseek` 2/2、`gpt-5` 18/18、无匹配提示）、行内 portal 菜单横向/纵向滚动跟随与视口钳制、rAF 合并（同帧 5 次滚动只定位 1 次）、菜单内滚动不重位、策略拒绝时状态条展示原因且审计仅含 commandLen/sha256（泄露扫描 0 命中）、派发模型透传与缓存去重、profile 删除/改名路径均通过；零控制台错误 |
| 0.6.1 发布产物 | 由 `tauri-v0.6.1` 标签 CI 在三平台原生构建并上传（run `49322150348`；macOS 打包因 GitHub 托管 runner 容量问题在第 4 次尝试成功）；六项产物 + 合并 `SHA256SUMS` 全部下载并通过 `sha256sum -c`（6/6 OK）：`x64-setup.exe` `b59d2c3ee230fd610dcf4f4727d4e8ea7436c5606e0e410a79bed740c2a331e4`、`aarch64.dmg` `049a7cd10fa5a463d5629772b67fe62cbde06f29ec6e7d9d177e4728a0187d33`、`arm64.app.zip` `11ee7c122e735734a28d052ddf5027383bc5053bd7a89cfd52f516fd753da61e`、`amd64.AppImage` `54669cb6161a70d42e16bcf2c58389c656b29aaa8db0fdf8a386d751414d4624`、`amd64.deb` `1c21ae4526bfca78aa8067618d48ba37c390de21faaaf513017cadc3a2f92adf`、`x86_64.rpm` `8a67531016a709fdb6945fe8d278389d644049a2f5e869100b837c141363be07` |
| 0.6.1 三平台安装验收（正式 CI 产物） | 2026-12-15 完成：三台机器均先卸载 0.6.0、用户级安装 0.6.1、无 sudo。Windows：注册表 `DisplayVersion`、EXE 版本与 `srs` / `srsd` / `srs-mcp` 均为 0.6.1；安装版 WebView2 CDP 冒烟（智能体页、运行时 4 个子页、派发弹窗模型下拉拉到 6 个 Codex 模型、零控制台错误）通过；隔离数据目录下安装版 sidecar 真实列举 Codex 6 / Pi 62 / Cursor Agent 369（qoderclicn 未安装按预期返回 `agent_not_installed`）。Linux：移除 0.6.0 AppImage 并重建软链，sidecar 0.6.1，xvfb 启动 EXIT=124，安装版 sidecar 真实列举 Codex 6 / Pi 14 / Cursor Agent 369 / Qoder 29。macOS：旧 app 替换并 `xattr -cr`，Info.plist 0.6.1、arm64 Mach-O、sidecar 0.6.1、进程运行，安装版 sidecar 真实列举 Pi 7（其余未安装按预期返回 `agent_not_installed`） |

**历史证据（0.6.0 发布，2026-12-14，保留备查）**

| 检查 | 结果 |
|---|---|
| 契约测试 | 4/4 |
| renderer 单元测试 | 469/469（含 Agent Profile、本机执行主机、任务中心委派子任务、通知与删除、运行时探测/自定义/派发、目录跟随终端、Needs-you 收件箱） |
| Rust 单元测试 | lib 571 passed + 1 ignored（单线程运行；ignored 为真实 PTY smoke）；bridge host 8、srsd 8 同轮通过，合计 587 |
| 0.6.0 发布产物 | 由 `tauri-v0.6.0` 标签 CI 在三平台原生构建并上传（run 49264829948 全绿）；六个产物与合并 `SHA256SUMS`（618 字节）经本地下载 `sha256sum -c` 校验全部 OK，三平台安装验收结果见 release 说明 |
| 结构化多 CLI（真机验收） | ZXdev 探测到 5 个 login-shell CLI（Codex 0.162.1 / Pi 1.9.0 / Claude 2.1.296 / Cursor 2026.12.10 / Qoder 1.1.97），Mac 仅 Pi 1.8.0；ZXdev Pi、Claude、Qoder 与 Mac Pi 真实结构化任务成功并写入事件；Cursor 因 workspace trust 预期失败，Codex 因远端未登录阻塞；UI 探测、预填、事件抽屉与 UI 派发 Pi 任务通过，零前端错误 |
| 0.6.0 三平台安装验收（正式 CI 产物） | 三台机器均先卸载旧版、用户级安装 0.6.0、无 sudo：Windows 卸载旧版后静默安装 `x64-setup.exe`，注册表与文件版本 0.6.0、三个 sidecar 0.6.0，CDP UI 委派验收通过（父/子任务 succeeded、childSummary、子行缩进与抽屉字段、0 控制台错误）；Linux 移除旧 0.5.3 AppImage 后安装到 `~/Applications` 并建软链，sidecar 0.6.0，xvfb 启动存活 15s，安装包二进制委派 E2E 3/3（12/4/8 项）；macOS 替换 `~/Applications` 旧应用并 `xattr -cr`，Info.plist 0.6.0、arm64、sidecar 0.6.0、进程运行，安装包二进制委派 E2E 3/3（12/4/8 项） |
| 真实 detached 验收（ZXdev / MacminiM6） | 启动、`status`、日志快照、`--follow`（取消时退出 130）、取消、超时、整进程重启后的运行态核对均通过；策略 `read-only` 拒绝写操作、`ask` 12s 超时并写入审计、审批队列与 Needs-you 栏/Agents 页可见 |
| 远端留存验收（7 天 + 每主机 50 个已完成） | ZXdev 启动任务触发的清理：61 个已完成 → 保留 50（移除 11 个最旧，其中 2 个超过 7 天）；应用启动扫描：62 → 50（移除 12 个）；MacminiM6 启动任务触发：60 → 50（移除 10 个）；过期 `running` 与无状态目录始终保留 |

**历史证据（v0.5.0 发布期，保留备查，不代表当前分支）**

| 检查 | 结果 |
|---|---|
| 中转站 smoke | 12/12（fetch SHA、send 字节、冲突、取消、断线、清空） |
| 真实 SSH/SFTP/PTY smoke | 76/76，`status: pass` |
| 真实 WebView2 启动验收 | 108/108，`exceptions`/console error/`cdpErrors` 均为 0 |
| 中转站专项 | 主流程 60/60；降级 16/16；硬化回归 41/42（唯一失败为 harness 取错 job，专项 2/2） |
| 构建 | release + NSIS；7z payload 校验通过；`tauri-v0.5.0` 三平台 CI 验证/打包成功 |

> 证据目录位于 `tauri/evidence/`（gitignored，需按上述命令重新生成）。0.6.0 / 0.6.1 / 0.6.5 的三平台安装验收覆盖 CI 产物在 Windows 的 UI 自动化和 Linux/macOS 安装包内 sidecar 的 E2E；macOS / Linux 仍未做 Windows 等价的 UI 自动化验收，不能据此声称跨平台对等。

## 里程碑

| 里程碑 | 状态 |
|---|---|
| B0 生产化基线 / 契约 / NSIS / 启动验收通道 | 已完成（Windows） |
| B1 认证、主机密钥、平台凭据存储 | 已完成（Windows） |
| B2 exec / 完整 SFTP / ProxyJump | 已完成（Windows） |
| B3 本地 `-L` / 远程 `-R` / 动态 `-D` 与转发恢复 | 已完成（Windows） |
| B4 持久化、连接与重启恢复 | 已完成（Windows） |
| B5 工作台 UI、主题/双语/mini/Markdown | 已完成（Windows） |
| 文件中转站（远端/本机 → 缓存 → 任意远端） | 已完成（Windows），`tauri-v0.5.0` prerelease |
| AI-native M0–M1b-7（`srs`/`srs-mcp`/`srsd`、策略/审批/审计、Agents 页、取消/重试、日志跟随） | 已完成，合并入 `main`（`48fe0f5`） |
| AI-native 发布门 0.5.1 | 已发布：`tauri-v0.5.1` prerelease（2026-12-07） |
| 文件预览与终端体验发布门 0.5.2 | 已发布：`tauri-v0.5.2` prerelease（2026-12-08；六项产物与合并 `SHA256SUMS` 校验通过） |
| Agent Profile、本机执行主机与串行委派发布门 0.6.0 | 已发布：`tauri-v0.6.0` prerelease（2026-12-14；三平台 CI 构建与正式产物安装验收全部通过） |
| 运行时真实模型列表与智能体/运行时管理页发布门 0.6.1 | 已发布：`tauri-v0.6.1` prerelease（2026-12-14；六项产物与合并 `SHA256SUMS` 校验通过，三平台卸载旧版安装 0.6.1 验收通过） |
| 终端任务派发、任务详情结果优先与审查修复发布门 0.6.5 | 已发布：`tauri-v0.6.5` prerelease（2026-12-18；六项产物与合并 `SHA256SUMS` 校验通过，三平台卸载旧版安装 0.6.5 验收通过） |
| B6 macOS / Linux 适配、签名与发布门 | beta / 部分完成（CI 原生构建并通过 dmg/deb 安装启动冒烟；未签名、未做 Windows 等价人工 UI 验收） |

多标签终端（每主机 8 个、重连恢复、拒绝处理与 0 标签语义）已合并并以 `tauri-v0.4.0` prerelease 发布。多主机文件中转站已合并并以 `tauri-v0.5.0` prerelease 发布；AI-native M0–M1b-7 已合并但尚未单独发版，0.5.1 是它们的第一个 prerelease。

## 已知限制

- 终端依赖服务端允许 PTY/shell；受限 sshd（ForceCommand、禁 PTY）只能显示后端拒绝错误。真实 Linux 主机上的 `vim/top`、CJK/IME 与物理键盘输入仍需人工验收。
- 本机文件：Windows 下虚拟路径为 `/C:/...`；拒绝 UNC 与 `\\?\` 设备路径，且不支持超长路径（>260）。非 UTF-8 文件名经有损转换后可能无法精确往返；macOS/Linux 本机终端的目录跟随（OSC 7）尚未实现。
- SFTP 文件页：上传有进度但无取消 UI；退出不主动清理遗留远端 `.part`（正常断开/失败会清理）；覆盖式 rename 非原子；递归删除超过 50,000 条目或 64 层返回 `ETREELIMIT` 且可能已部分删除；下载固定落到本地下载目录，没有原生「另存为」。文本预览超过 8 MiB 时只读取 2 MiB 前缀，截断预览、非 UTF-8 与损坏编码均只读；仅干净 UTF-8 可保存，超大文件需下载后编辑。
- 文件中转站：缓存以**明文**存放在本机指定目录，没有加密或自动过期；清空活动任务有 5 秒等待上限，远端读阻塞过久会返回 `EBUSY`；同一批次同名目标、计划生成后的远端并发改动仍可能冲突；重命名建议基于计划时快照。计划与任务记录只保存在内存，长时间大量发送会累积；同一站点目录被两个实例同时使用没有锁保护。正常失败/取消会清理临时文件，但进程崩溃或断电时远端可能留下隐藏的 `.srs-part-*` / `.srs-bak-*`（后者是覆盖前的原目标备份）。
- Markdown：原始 HTML 不执行；外部 `http(s)` 图片受 CSP 限制，不保证加载；远端 Markdown 不会读取本机文件，本机 Markdown 可读取 `C:/...` 图片；单张图片上限 20 MiB。
- AI Agent 任务：本地 bridge 只监听回环地址（`127.0.0.1` + token 文件），没有远程或多用户访问入口；只服务本机已经登录的 SSH 连接。
- AI Agent 任务：prompt 从不落盘，任务记录只有 id、命令模板与日志，因此 agent 任务无法重放，只能通过 `srs agent run` 重新输入 prompt 再执行；MCP 的任务日志是快照，不支持跟随。
- AI Agent 任务：人工审批用于防误操作与留痕，**不是安全边界**——队列是本地明文文件，决策人标签不校验；MCP/agent 调用方无法批准自己的请求。
- AI Agent 任务：远端适配器依赖目标主机上已有 `codex` / `pi` / `claude` / `cursor-agent` / `qoderclicn` 或自定义命令；检测到 CLI 不等于已登录或模型可用；策略只约束派发本身，远端 agent 之后在该主机上的行为不受本应用策略约束。Cursor 的 workspace trust 由 cursor-agent 自己决定，适配器不传 `-f`：默认工作目录 `~/.srs/sessions` 是新目录，首次派发可能停在信任提示或报错，需要在验收记录中注明，不要静默绕过。
- AI Agent 任务：`--detach` 让命令在远端 detached runner 中保活（`~/.srs/tasks/<task-id>`），但只支持 POSIX 的 Linux/macOS 远端；取消/超时只能尽力杀进程树（有 `setsid` 时杀整个进程组，否则用 `pgrep -P` 递归可见子进程），脱离进程树的 daemon 仍可能存活；日志跟随是轮询远端文件（约 1s 一次、单次最多 64 KiB、每轮最多 1 MiB），日志被轮转/截断时按“文件比偏移短”从 0 重读；runner 已写终态但仍有进程往继承的 stdout 写入时，跟随会继续读下去直到没有新字节。状态与结束时间仍靠 `task status` 按需读取。远端保留在已结束任务超过 50 个或超过 7 天时清理，单次最多删 100 个；超过部分留到下次启动/新建任务时继续，清理后旧的远端日志不可再读。runner 被 `kill -9` 或主机重启后若 `state` 永久停在 `running`，按策略不会自动删除，这类目录可能累积，需要人工清理。
- 没有单实例锁；同时启动两个实例可能互相覆盖配置或争抢监听端口。Windows 安装包安装完成后会自动启动应用，升级或重装请先手动关闭旧实例，不要依赖单实例保护。
- 升级不会结束仍在运行的旧版 `srsd`：Linux/macOS 升级时若旧版常驻进程仍存活，新版应用会沿用旧版本 bridge（0.5.1 验收时实测），需要手动结束旧 `srsd`；Windows 升级前请先结束 `srsd.exe`。
- ProxyJump：最多 4 跳；不支持 ProxyCommand、SOCKS 跳板与每跳独立主机密钥策略；建链不可取消。
- `-D` 仅 SOCKS5 TCP CONNECT，无 UDP/认证；没有持续健康检查，转发恢复只在应用重启/手动重连成功时执行。
- `~/.ssh/config` 的 `Include` / `Match` 暂不展开；导入跳板机密码认证暂无编辑入口。
- 没有自动重连/自动重试；网络闪断后由 1 秒轮询发现并清理，需要手动重连或重启应用恢复。
- 无应用内主机密钥重置入口；密钥变化需手动清理系统凭据中的固定记录。
- 常规会话事件仍以轮询与命令返回值驱动；中转站使用独立 Channel。应用重启时 Tauri 可能打印 callback id warning（warning，不是渲染错误）。
- macOS 未签名产物受 Gatekeeper 限制；Windows 未配置代码签名。macOS / Linux 的 Keychain / Secret Service 尚未真实手工验证；自启动未验证注销后重新登录的拉起。
- 真实外网 SSH、真实外部跳板/Agent 跳板与长期稳定性未验收。
- 主工作区 Rust 编译可能受 MSVC `D8050` / Low Integrity ACL 阻塞，需在 Medium staging 中构建与测试。

## 历史版本与迁移

Electron v0.3.1 已停止开发，发布页保留于 [`v0.3.1`](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/v0.3.1)。其源码、构建脚本、CI 与根 npm 依赖已从本仓库移除；当前仓库只维护 Tauri 产品线。

Tauri 版本**不会自动迁移** Electron 版本的连接、跳板机、转发定义与已保存凭据；升级后需要重新配置。若需要一次性迁移工具，应作为独立需求评估。

## 许可

MIT（见 [LICENSE](LICENSE)）

前端内置的第三方运行时资产保留各自许可：

- xterm.js + addon-fit — MIT，`tauri/src/vendor/xterm/`（LICENSE 随包）
- highlight.js 11.12.0 — BSD-3-Clause，`tauri/src/vendor/highlight/`（LICENSE 随包；仅在 Markdown 预览出现带语言标记的代码块时惰性加载）
- pdf.js (pdfjs-dist) 6.5.438 — Apache-2.0，`tauri/src/vendor/pdfjs/`（LICENSE 与 cmaps/standard_fonts/wasm 资源随包；仅在打开 PDF 时惰性加载）
