# ⚡ SSH Remote Studio

**SSH 隧道工作台**：图形化管理本地 `-L`、远程 `-R` 与动态 SOCKS `-D` 转发——隧道可保存、断线可恢复、流量可观测；**无需在远端安装任何 agent**。支持从 `~/.ssh/config` 导入主机、跳板机与转发规则，提供远程文件浏览/编辑与最多 8 个/主机的交互式 SSH 终端。

跨平台桌面应用（**Windows 优先；macOS / Linux 为 beta**）。当前产品线基于 **Tauri 2（Rust 后端 + WebView2 / WKWebView / WebKitGTK 前端）**，前端为原生 HTML/CSS/JS（无打包器），终端使用本地打包的 `xterm.js`。本机终端依赖 Windows ConPTY，因此 **Windows 最低版本为 10 1809**（更早系统会在打开本机终端时返回明确错误）。

> **当前发布**：[`tauri-v0.5.0` 未签名 prerelease](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.5.0)。Electron v0.3.1 已停止开发，仅作为历史版本保留（见 [历史版本与迁移](#历史版本与迁移)）。

## 产品定位

**适合谁**

- 需要长期、重复访问内网数据库、管理台、消息队列等服务的开发、后端、DBA 与运维/SRE。
- 需要在无法安装 VS Code Server 或任何 agent 的受限服务器上维护配置文件、执行排障命令的场景。
- 同时管理多条隧道与多个 SSH 会话，且关心连接状态、流量与断线恢复的用户。

**不适合谁**

- 以完整 IDE 为目标的重度开发场景：内置编辑器为轻量文本编辑，不替代 VS Code。
- 需要文件同步、网盘或团队协作/云同步的用户。

**与常见方案的关系**

- 相比 VS Code Remote-SSH：本工具以隧道为一等公民，覆盖 `-L/-R/-D`，支持定义持久化与重启恢复，且不需要在远端安装服务端。
- 相比 Termius / MobaXterm 等终端工具：本工具同样提供交互式终端，但重点是隧道的创建、恢复与可观测性。

## 功能

### 端口转发（核心）

- **本地 `-L`**：本地端口 → 远程可达的目标服务。
- **远程 `-R`**：远程主机端口 → 本地服务。
- **动态 `-D`**：本地 SOCKS5 代理，经 SSH 隧道访问远程网络（仅 TCP CONNECT，无认证；非回环监听有常驻警告）。
- 实时显示状态、连接数、上下行流量与速率；监听端口填 `0` 自动分配。
- 失败自动重试（上限 5 次）；断线按退避策略自动重连并恢复转发；三类转发均复用经 ProxyJump 建立的最终会话。
- 分组与批量启停；停止保留定义（状态「断开」），删除才移除记录。
- 「自动启动转发」按连接保存；关闭后仍保留定义但保持断开，可手动启动。

### 交互式终端

- 每个已连接主机最多 **8 个** SSH PTY + 持久 shell，标签栏支持新建/切换/关闭；第 9 个由前端禁用与后端 `validation` 双重拒绝。
- 切换主机显示该主机的终端集合，各自 scrollback 保留；断开清理全部终端，重连按断开前数量与活动位置重建（内容清空；0 个保持空态，可手动新建）。
- 支持输入、Ctrl+C、`vim`/`top` 与窗口缩放；每个标签独立窗口尺寸。
- 服务端拒绝 PTY/shell 时保留明确错误与 Reopen，并主动发送 EOF/CHANNEL_CLOSE，不泄漏远端通道。
- 输出走 Tauri Channel 原始字节，Rust 侧有界队列合并后发送，不在 Rust 侧切分 UTF-8；控制事件区分 `started` / `exit` / `closed`（remote/local/transport/replaced/rejected）/ `error`。
- CSP 仅对样式元素允许 `unsafe-inline`（xterm 运行时主题需要），`script-src` 保持严格。

### 远程文件

- 懒加载目录树、路径跳转、新建文件/文件夹、打开并编辑文本（Ctrl+S 保存）、上传/下载、重命名、递归删除；二进制与超大文件保护。
- 保存前校验远端 mtime，冲突时提示覆盖而非静默覆盖；删除符号链接只移除链接本身。
- **Markdown 预览**：安全子集（原始 HTML 不执行），支持表格、代码块、` ```mermaid ` 图与远端图片（20 MiB 上限）；可切回编辑。
- **终端目录联动**：开启“跟随终端”后，终端 `cd` 会在切回文件页时同步目录；默认关闭，按需开启。
- **终端路径直达**：Ctrl/Cmd 点击终端输出中的文件/目录路径，直接打开文件或切换目录；点击时才校验远端路径。
- **文件中转站**：远端文件或本机文件先进入本机持久缓存，再从任意已连接主机的文件树发送；支持批量选择、拖拽、冲突时跳过/覆盖/重命名（可应用到本批）、容量上限与手动清空。覆盖使用同目录备份式替换，失败时回滚。缓存默认保留、**不加密**；启动目录不可用时会降级到应用数据目录并在面板提示，不会覆盖用户配置的路径。

### 连接与安全

- 密码 / 私钥文件 / 粘贴私钥 / 口令 / SSH Agent；RSA 使用 `rsa-sha2-*`。
- **ProxyJump**：最多 4 跳，每跳独立密码/私钥/Agent 与主机密钥策略；exec、SFTP 与三类转发均复用经链的最终会话。
- `~/.ssh/config` 导入：Host / HostName / User / Port / IdentityFile / ProxyJump / LocalForward / RemoteForward / DynamicForward。
- 主机密钥 TOFU / 严格 / 接受新密钥（已固定密钥变化仍拒绝）。
- 凭据写入平台凭据库（Windows Credential Manager + DPAPI overflow、macOS Keychain、Linux Secret Service）；配置原子写入，凭据不回传明文。
- 前端 CSP、`contextIsolation` 等 Tauri 安全基线；无内联脚本。

### 界面与个性化

- 4 套主题、中英双语、mini 小窗、连接面板/文件树收起与拖动宽度、布局持久化、Windows 自启动开关。

## 架构与目录

```
tauri/
  src-tauri/        # Rust 后端：认证/主机密钥、ProxyJump、终端、SFTP、转发、持久化
  src/              # 原生 HTML/CSS/JS 前端（xterm.js 本地 vendor）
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
npm --prefix tauri run test:renderer     # renderer 92 项
npm --prefix tauri test                  # renderer 92 + Rust 单元测试 104 项（1 ignored）
npm --prefix tauri run smoke             # 真实 SSH/SFTP/PTY smoke（76 项）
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

`accept:startup` 与 `accept:installed` 面向 Windows x64：要求数据根为 EXE 同目录下**预先不存在**的 `startup-data`，验收结束会清理；`accept:installed` 在隔离目录安装/卸载并恢复既有注册表与快捷方式。macOS / Linux 目前没有对应的安装验收脚本或实机记录。

## 数据目录与平台

- **Windows**：数据目录固定为 EXE 同目录的 `startup-data`（便于便携运行与验收）；凭据使用 Credential Manager，超大私钥写入 DPAPI 加密 overflow。
- **macOS / Linux**：通过 `tauri.macos.conf.json` / `tauri.linux.conf.json` 使用标准 `$CONFIG/$DATA/$LOCALDATA/$CACHE` 下的 `com.sshremotestudio.tauri`；凭据使用 Keychain / Secret Service，非 Windows 大私钥使用 AES-256-GCM overflow。
- Unix 数据目录 `0700`、配置文件 `0600`；配置为临时文件 + rename 原子写入。

## 验证状态（Windows x64）

| 检查 | 结果 |
|---|---|
| 契约测试 | 4/4 |
| renderer 单元测试 | 92/92 |
| Rust 单元测试 | 104/104（staging + pinned MSVC；1 个真实 PTY smoke ignored） |
| 真实 SSH/SFTP/PTY smoke | 76/76，`status: pass` |
| 真实 WebView2 启动验收 | 108/108，`exceptions`/console error/`cdpErrors` 均为 0 |
| 构建 | release + NSIS；7z payload 校验通过 |

> 证据目录位于 `tauri/evidence/`（gitignored，需按上述命令重新生成）。最近一次隔离安装验收对应较早的 88 项验收版本，108 项版本的安装包验收尚未重跑。macOS / Linux 已由 CI 原生构建并通过 dmg 挂载启动 / deb 安装启动冒烟，但未做 Windows 等价人工 UI 验收，不能据此声称跨平台对等。

## 里程碑

| 里程碑 | 状态 |
|---|---|
| B0 生产化基线 / 契约 / NSIS / 启动验收通道 | 已完成（Windows） |
| B1 认证、主机密钥、平台凭据存储 | 已完成（Windows） |
| B2 exec / 完整 SFTP / ProxyJump | 已完成（Windows） |
| B3 本地 `-L` / 远程 `-R` / 动态 `-D` 与转发恢复 | 已完成（Windows） |
| B4 持久化、连接与重启恢复 | 已完成（Windows） |
| B5 工作台 UI、主题/双语/mini/Markdown | 已完成（Windows） |
| B6 macOS / Linux 适配、签名与发布门 | beta / 部分完成（CI 原生构建并通过 dmg/deb 安装启动冒烟；未签名、未做 Windows 等价人工 UI 验收） |

多标签终端（每主机 8 个、重连恢复、拒绝处理与 0 标签语义）已合并并以 `tauri-v0.4.0` prerelease 发布。

多主机文件中转站（远端/本机 → 本地持久缓存 → 任意远端、批量拖拽、冲突跳过/覆盖/重命名、手动清空）已合并并以 `tauri-v0.5.0` prerelease 发布。

## 已知限制

- 终端依赖服务端允许 PTY/shell；受限 sshd（ForceCommand、禁 PTY）只能显示后端拒绝错误。真实 Linux 主机上的 `vim/top`、CJK/IME 与物理键盘输入仍需人工验收。
- 本机文件：Windows 下虚拟路径为 `/C:/...`；拒绝 UNC 与 `\\?\` 设备路径，且不支持超长路径（>260）。非 UTF-8 文件名经有损转换后可能无法精确往返；macOS/Linux 本机终端的目录跟随（OSC 7）尚未实现。
- SFTP 文件页：上传有进度但无取消 UI；退出不主动清理遗留远端 `.part`（正常断开/失败会清理）；覆盖式 rename 非原子；递归删除超过 50,000 条目或 64 层返回 `ETREELIMIT` 且可能已部分删除；下载固定落到本地下载目录，没有原生「另存为」。
- 文件中转站：缓存内容以**明文**存放在本机指定目录，没有加密或自动过期；请避免长期暂存敏感文件，并在不需要时手动清空。缓存目录不可用时启动只做安全降级（应用仍可打开），修复路径前无法新增/发送。同一批次的同名目标、远端在计划生成后的并发改动仍可能冲突；重命名建议基于计划时快照。计划与任务记录只保存在内存，长时间大量发送会累积，建议定期清空；同一站点被两个实例同时使用没有锁保护（见下条单实例限制）。正常失败/取消会清理临时文件，但进程崩溃或断电时远端可能留下隐藏的 `.srs-part-*` / `.srs-bak-*`（后者是覆盖前的原目标备份）。
- ProxyJump：最多 4 跳；不支持 ProxyCommand、SOCKS 跳板与每跳独立策略；建链不可取消。
- `-D` 仅 SOCKS5 TCP CONNECT，无 UDP/认证；没有持续健康检查，转发恢复只在连接/重连成功时执行一次。
- `~/.ssh/config` 的 `Include` / `Match` 暂不展开；导入跳板机密码认证暂无编辑入口。
- 无应用内主机密钥重置入口；密钥变化需手动清理系统凭据中的固定记录。
- 没有单实例锁；同时启动两个实例可能互相覆盖配置。
- 事件桥为空（`window.api.on` 为 no-op），状态由前端轮询与 command 调用驱动；应用重启时 Tauri 可能打印 callback id warning（warning，不是渲染错误）。
- macOS 未签名产物受 Gatekeeper 限制；Windows 未配置代码签名。macOS / Linux 的 Keychain / Secret Service 尚未真实手工验证；自启动未验证注销后重新登录的拉起。
- 真实外网 SSH、真实外部跳板/Agent 跳板与长期稳定性未验收。
- 主工作区 Rust 编译可能受 MSVC `D8050` / Low Integrity ACL 阻塞，需在 Medium staging 中构建与测试。

## 历史版本与迁移

Electron v0.3.1 已停止开发，发布页保留于 [`v0.3.1`](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/v0.3.1)。其源码、构建脚本、CI 与根 npm 依赖已从本仓库移除；当前仓库只维护 Tauri 产品线。

Tauri 版本**不会自动迁移** Electron 版本的连接、跳板机、转发定义与已保存凭据；升级后需要重新配置。若需要一次性迁移工具，应作为独立需求评估。

## 许可

MIT（见 [LICENSE](LICENSE)）