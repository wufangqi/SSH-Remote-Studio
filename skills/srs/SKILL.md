---
name: srs
version: 1.3.4
description: "通过 SSH Remote Studio 的 srs CLI / srs-mcp 操作已保存的 SSH 主机：列主机、执行远端命令、发起/查看/停止持久任务、远程 Agent 任务与可复用 Agent Profile、本机串行委派、端口转发和审批队列。当用户要求使用 srs、srs-mcp、SSH Remote Studio Agent bridge，或在远端主机执行任务时使用。"
metadata:
  requires:
    bins: ["srs"]
---

# srs Skill

`srs` 是 **SSH Remote Studio 本地 Agent bridge 的薄客户端**，不是远端 shell，也不是本地 Agent。所有能力来自正在运行的应用；`srs` 本身不读 keyring、`config.json` 或 token 文件。

## CRITICAL — 开始前

1. 先确认 bridge 可用：
   ```bash
   srs --version
   srs hosts list
   ```
   如果报 endpoint 不存在 / 连接被拒绝，请让用户打开 SSH Remote Studio 并启用 Agent 服务；**不要**去找 `endpoint.json`、token、`config.json` 或 keyring。
2. 先拿到主机 id 或名称。主机不明确时问用户，不要猜。
3. 任何写操作都可能被 `agent-policy.json` 拒绝或要求人工审批。**不要绕过**，也不要自动批准。
4. `ssh exec` 的命令是 `--` 之后的**一个参数**；请把整条命令放在一对引号里。
5. `agent run --host <已保存主机>` 是**远程派发**，不是本地模型；远端必须有 `pi`、`codex`、`claude`、`cursor-agent`、`qoderclicn` 之一或可用的自定义命令。`--host local` 是例外：它在本机启动同一个 CLI，见下文「本机执行主机（local）」。可派发不等于已登录：登录状态与模型可用性以 CLI 自己的输出为准。

## 命令选择

| 需求 | 命令 | 说明 |
|---|---|---|
| 看主机 | `srs hosts list [--json]` | 拿 id/名称 |
| 看运行时 | `srs runtimes [--host <id\|name>] [--probe] [--json]` | 内置 Codex/Pi + `agent-runtimes.json` 自定义；`--probe` 需 `--host`，执行固定探测脚本（`command -v` + `--version`，检测 codex/pi/claude/cursor-agent/qoderclicn/gemini），受 policy host 规则约束。内置 Codex/Pi 与检测到的 Claude/Cursor/Qoder 都可派发；Gemini 只检测；检测到只证明可执行文件存在 |
| 看真实模型列表 | `srs runtimes models --host <id\|name\|local> --agent <codex\|pi\|cursor-agent\|qoderclicn> [--json]` | 只读：在目标主机上执行该运行时唯一的固定命令（`codex debug models` / `pi --list-models` / `cursor-agent --list-models` / `qoderclicn --list-models`），返回 `{hostId, agent, models: [{id, label, provider?}]}`；表格列为 `ID / LABEL / PROVIDER`（无 provider 时显示 `-`）。`claude`、`gemini`、`custom` 不支持自动获取，返回 `validation`；不缓存、不读任何凭据/配置文件，错误信息不含 CLI 原始输出。远端 CLI 不在非交互 PATH 时会像 `--probe` 一样回退到登录 shell 的 PATH；本机（`local`）跑固定命令并受 `localHost`、host 规则与 `localMode` 约束 |
| 看 Agent Profile | `srs profiles [--json]` | 只读本地 `<data>/agent-profiles.json`，返回名称、Agent、模型、沙箱、目录、超时与 revision；不连远端。Prompt 与 instructions 的合计上限仍是 48 KiB |
| 一次性远端命令 | `srs ssh exec --host <id\|name> -- "<command>"` | 与 srs 进程同生命周期，退出即取消 |
| 长时间 / 需后台存活 | `srs task run --host <id\|name\|local> --command <command> [--cwd <dir>] [--shell posix\|cmd\|powershell] [--timeout <seconds>]` | srs 退出后任务继续，可查状态/日志/取消；`--host local` 在本机执行 |
| 应用退出后仍要活的命令 | `srs task run ... --detach` | 远端 detached runner：srs 打印 `task: <id>` 即返回 0；**只支持 Linux/macOS POSIX 远端**，`--shell cmd/powershell` 被拒绝；取消/超时尽力杀进程树 |
| Agent 任务（远端或本机） | `srs agent run --host <id\|name\|local> (--agent pi\|codex\|claude\|cursor-agent\|qoderclicn\|custom \| --profile <profile-id>) --prompt-file <file> [--cwd <dir>] [--model <model>] [--sandbox read-only\|workspace-write] [--shell ...] [--timeout <seconds>] [--custom-command <cmd>] [--delegate <profile-id>]...` | prompt 上传到远端；`--host local` 则交给本机的同一 CLI。目标需有对应 CLI。`--profile` 用已保存 Profile 填未显式给出的字段，其 instructions 拼在 prompt 之前；显式参数优先，`--sandbox` 省略时跟随 Profile（无 Profile 时由 bridge 用 `workspace-write`）。任务记录保留 profile id/name/revision，但 prompt 与 instructions 不落盘。`--cwd` 留空时在目标的 `~/.srs/sessions`（自动创建）中运行，记录的 cwd 是该绝对路径。`--delegate` 见下文「本机串行委派」 |
| 委派子任务（仅本机 leader） | `srs task delegate --profile <profile-id> --prompt-file <file> [--parent-task-id <id>] [--cwd <dir>] [--timeout <seconds>] [--json]` | 在运行中的 local leader 任务下串行执行一个成员 Profile；调用身份由环境变量 `SRS_TASK_TOKEN` 绑定（`--parent-task-id` 可选，给出时须与之一致）；输出子任务结果，退出码按子任务状态（0/1/124/130） |
| 查任务 | `srs task status <task-id> [--json]` / `srs task logs <task-id> [--follow]` | `--follow` 持续跟随；快照日志退出 0。detached 任务：status 先读远端 runner 状态，logs 读远端 `output.log` 的尾部，`--follow` 同样可用（轮询远端日志，直到 runner 写出终态） |
| 列任务 | `srs task list [--limit N] [--host <id\|name>] [--status <status>] [--json]` | 只读；按 startedAt 倒序，默认 50 条（1..=200）；policy 拒绝的主机记录在截断前被剔除 |
| 停任务 | `srs task cancel <task-id> [--json]` | 只对 running 有效；`ask` 模式下不会排队等审批。detached 任务先 reconcile，仍 running 才写远端 `cancel` 文件，记录等 runner 自己变成 cancelled |
| 删任务（仅本地） | `srs task delete <task-id> [--json]` | 删除本地 `tasks/<id>/`（记录+日志），远端不做任何删除；只支持终态，running 返回 `task_not_deletable`（先 cancel）；id 已不存在返回 `deleted: false` 且退出 0；`read-only` 模式下被拒绝 |
| 重跑普通任务 | `srs task retry <task-id>` | 只支持普通任务的终态；**agent 任务不能 retry**（prompt 不落盘） |
| 端口转发 | `srs net open --host <id\|name> --dest <host:port> [--ttl 5m]` | 省略 TTL 时默认 600s，或被 policy 的 `maxTtlSec` 限制 |
| 审批队列 | `srs approvals list [--json]` | 只读；批准/拒绝见下文 |

## 常用示例

```bash
# 列主机并取 id
srs hosts list --json

# 一次性命令：整条命令作为一个参数
srs ssh exec --host web -- "uptime && df -h /"

# 持久任务：跑测试，随后用 status/logs 跟进
srs task run --host web --command "npm test" --cwd /srv/app --timeout 600
srs task status task-123 --json
srs task logs task-123 --follow

# 列任务：按主机与状态过滤，只读
srs task list --host web --status running --limit 20

# 应用退出后仍要跑：远端后台 runner（仅 Linux/macOS POSIX 远端）
srs task run --host web --command "/srv/app/deploy.sh --slow" --detach

# 远端 Agent：先把 prompt 写到私有临时文件，再派发，最后删除
umask 077
cat > "$TMPDIR/srs-prompt.md" <<'EOF'
Review the failing tests and propose a minimal fix.
EOF
srs agent run --host web --agent codex --prompt-file "$TMPDIR/srs-prompt.md" \
  --cwd /srv/app --sandbox read-only --timeout 600
rm -f "$TMPDIR/srs-prompt.md"

# 已有 Profile：先看 id，再按 Profile 填默认值
srs profiles --json
srs agent run --host web --profile ap-0123456789ab --prompt-file "$TMPDIR/srs-prompt.md"

# Windows 远端：shell 必须匹配
srs task run --host win --command "npm test" --shell powershell --cwd 'C:\app'

# 端口转发：5 分钟后自动关闭
srs net open --host web --dest 127.0.0.1:5432 --ttl 5m

# 真实模型列表：远端主机或本机（只读，不排队审批）
srs runtimes models --host web --agent codex
srs runtimes models --host local --agent pi --json
```

### detached 任务的状态 / 日志 / 取消

`--detach` 的任务在远端 runner 里跑，本机只按需读取 `~/.srs/tasks/<task-id>/`：

- `task status`：记录仍是 `running` 时，先连远端（可复用已有会话）读 `state` / `exit_code` / `finished_at` / `pid`。`succeeded`/`failed` 会写入退出码与结束时间（远端是秒，记录是毫秒）；`timeout`/`cancelled` 只有状态和结束时间，没有退出码。`state` 仍为 `running` 或还没写时再看 `pid`：远端 `kill -0 <pid>` 说进程还在 -> 保持 `running` 并刷新 `lastCheckedAt`；`pid` 文件还没写 -> 也保持 `running`；**`kill -0` 说进程已经不在 -> 记录写成 `interrupted`**（没有退出码，`finishedAt` 是发现的时间，`error` 说明 runner 没写终态就消失了），不再永远挂着 running。远端不可达、读失败或检查本身做不了（不是 0/1）都返回 error，记录保持原样。已经是终态时直接返回记录，不再连 SSH。
- 远端 `state` 内容非法（不是 running/succeeded/failed/timeout/cancelled）时按 `running` 处理，诊断写在 `srsd` 日志里；非法 `exit_code` 会被忽略，缺失或非法的 `finished_at`（含 0）改记发现时间。不要据此改写或“猜”任务结果。
- 注意 `interrupted` 是本地判断：`pid` 可能被别的进程复用，所以它只会把“已死但没写终态”的任务收掉，不会把活任务判死。
- `task logs`：读远端 `output.log` 的尾部，最多 1 MiB；文件更大时 stderr 上会有 notice 说明只显示尾部，快照退出码恒为 0（结果看 `task status`）。detached 任务也支持 `--follow`：先发同一段尾部快照，之后约每 1s 对账一次 runner 状态并读取上次偏移之后的新字节（单次最多 64 KiB、每轮最多 1 MiB，大日志分批发）；日志被截断或轮转（文件比偏移短）时从 0 重读并在 stderr 上给 notice；runner 写出终态且没有新字节后结束，退出码规则与普通任务一致（124 超时 / 130 取消 / 否则 runner 的退出码）。读远端失败会直接返回 error，不会伪造结束。
- `task cancel`：先 reconcile 一次再写远端 `cancel` 文件（0600）并返回 `{id, status:"cancel_requested"}`。runner 已经自己结束（succeeded/failed/timeout/cancelled）或 runner 已消失（`interrupted`）时返回 `task_not_running`，**不会**给已经结束的任务补一个 cancel 文件；reconcile 失败直接返回 error，不要当成取消成功。写成功后记录也不会立刻变 `cancelled`：runner 自己停止并写 `cancelled` 后，下一次 `task status` 才反映出来。
- 停止是尽力而为：命令有 `setsid` 时是独立进程组，取消/超时会杀整个进程组；没有 `setsid`（macOS）时按 `pgrep -P` 递归杀可见子进程。脱离进程树的 daemon 可能存活——不要承诺“一定杀干净”。
- 平台限制：只有 Linux/macOS 的 POSIX 远端支持 detached；bridge（应用 / `srsd`）启动时会在后台对账最多 50 条 `detached` 且仍 `running` 的记录（串行连主机、被策略拒绝或不可达的主机跳过、失败只写 `srsd` 日志且记录不变），对账到终态会补一条 completion 审计。仍未收尾的记录保持 `running`，可再 `task status` 刷新，不要因为启动后短暂看到旧状态就宣称任务还在跑或已经失败。
- 远端保留：每台主机最多保留最近 50 个**已结束**的 detached 任务目录，且已结束目录超过 7 天就清理（超过任一条件即删除）；新建任务触发的清理在后台进行，bridge 启动对账也会清理其触及的主机，单次最多删 100 个。正在运行、`state` 缺失/不可读或状态未知的任务不会删除。清理后旧任务的远端日志不可再读；不要据此判断任务失败，也不要尝试恢复已清理的目录。

### Agent prompt 约束

- 本地文件必须是 UTF-8、非空，原始大小 **≤ 49152 字节**；JSON 转义后也 ≤ 49152 字节。
- 使用 `--profile` 时，Profile 的 instructions 会在本地拼在 prompt 之前（`<profile instructions: 名称>…</profile instructions>`），**合计**仍受上述两个 48 KiB 上限约束。
- prompt 与 instructions 都不会写入任务记录；任务只保留 profile id/name/revision。
- prompt 不要包含 token、私钥、密码；不要为了“让它记住”而把敏感内容写进 prompt 文件。
- 远端 `custom` 命令必须提供 `--custom-command`，并从 `SRS_AGENT_PROMPT_FILE` 读取 prompt（POSIX：`$SRS_AGENT_PROMPT_FILE`；PowerShell：`$env:SRS_AGENT_PROMPT_FILE`；cmd：`%SRS_AGENT_PROMPT_FILE%`）。任务通道的 stdin 一直打开，自定义命令不能等待 stdin；会读 stdin 的命令需自行加 `</dev/null`。
- 内置 Codex/Pi 与检测到的 Claude/Cursor/Qoder 都能派发；Gemini 只检测。检测到 CLI 只说明可执行文件存在，登录状态、模型与 workspace 信任仍由远端 CLI 决定，失败要如实转述。
- `agent run` 启动后，远端 Agent 在该主机上的后续行为不再受本应用 policy 约束；高风险场景先提醒用户。

## 本机执行主机（local）

`local` 是**合成主机**：运行应用 / `srsd` 的这台机器，不是已保存的连接，没有 profile 也没有凭据。id 就是 `local`，任何保存的连接都不会被路由到这里。

- 开关：应用「设置 → 允许本机作为执行主机」（`settings.localHost`）。关着时 `--host local` 与未知主机一样返回 `not_found`；打开后 `srs hosts list` 多出一行 `id: local`、`authType: local` 的「本机」（英文界面为 This machine），不可删除。
- 派发：`srs task run --host local --command "<command>"` 在本机 shell 执行（Windows 默认 cmd、其他默认 posix，`--shell` 选解释器）；`srs agent run --host local ...` 在本机跑 Agent。
- 内置 Agent（pi/codex/claude/cursor-agent/qoderclicn）**直接以 argv 启动**，不经过 shell：prompt 走 stdin 或作为位置参数，所以 `--shell` 只对 `--agent custom` 有意义。
- `--agent custom` 走 `--shell` 指定的 shell，prompt 放在 `<data>/agent/prompts` 下的私有文件里，命令通过 `SRS_AGENT_PROMPT_FILE` 读取（POSIX `$SRS_AGENT_PROMPT_FILE`、PowerShell `$env:SRS_AGENT_PROMPT_FILE`、cmd `%SRS_AGENT_PROMPT_FILE%`）。文件在策略与审批通过后才写入，任务结束或启动失败即删除；Unix 上是 0600（目录 0700），Windows 上依赖数据目录 ACL。
- 目录：省略 `--cwd` 时在本机 `~/.srs/sessions`（自动创建，记录写绝对路径）；显式 `--cwd` 必须是本机已存在的绝对路径，相对路径或不存在直接 `validation` 拒绝。
- `--detach` 在本机被拒绝（`validation`）：detached 是远端 POSIX runner，本机任务由 bridge 自己管理。
- 策略：先过 `agent-policy.json` 的 host 规则（host id/名称是 `local`）与 command 规则，再过 `localMode`（`read-only` / `ask` / `allow`，默认 `read-only`）；**有效模式取全局 `mode` 与 `localMode` 中更严格的一个**，所以全局 `allow` 也可能在本机被拒。`read-only` 下 `hosts list`、`runtimes --probe`、`runtimes models` 这类只读操作仍可用，派发被拒。
- 模型列表：`srs runtimes models --host local --agent codex|pi|cursor-agent|qoderclicn` 只在本机跑对应的固定命令（Windows 经 `cmd.exe /D /S /C` 执行 `.cmd` shim，POSIX 直接执行并在需要时回退登录 shell PATH），同样先过 host 规则与 `localMode`，每次调用都真实执行、不缓存。
- `ask` 与远端一样停在审批队列（`srs approvals list`），批准后才启动进程；每次派发都写审计（host 为 `local`）。
- 任务记录的 `hostId` 是 `local`，`task status/logs/cancel/delete` 与远端一致；`task retry` 会在本机重放记录并重新过门禁与审批。

### 本机串行委派（Squad-lite）

- Leader 用 `srs agent run --host local --profile <leader> --delegate <member-id> [--delegate <member-id> ...] --prompt-file <file>` 派发；`--delegate` 只接受已保存的成员 Profile id（不可重复、不能是 leader 自己），非 `local` 主机带 `--delegate` 会 `validation` 拒绝。
- 派发时 prompt 末尾会追加 `<delegation>` 块，列出可委派成员和调用方式（成员名/描述里的尖括号会被替换，无法伪造块结束标签）；leader 环境里有 `SRS_TASK_ID`、`SRS_TASK_DEPTH`、`SRS_TASK_TOKEN`、`SRS_DATA_DIR`，同目录有 `srs(.exe)` 时该目录会被放到 `PATH` 最前。
- 成员调用 `srs task delegate --profile <member-id> --prompt-file <file> [--timeout <seconds>]`；调用身份由环境里的 `SRS_TASK_TOKEN` 决定（桥接器为每个本机任务注入并在任务结束时撤销），`--parent-task-id` 可选，若给出必须与 token 所属任务一致。因此成员无法用父任务的 id 冒名委派（`validation` + `member_denied`）。每次只委派一个并等它结束；同一父任务有运行中的子任务或并发委派请求会冲突，最多 6 个子任务；默认委派深度 1（成员不能再委派），`agent-policy.json` 的 `maxDelegationDepth` 可设为 2。
- `task.delegate` 本身不排队审批，但受 host/command/localMode 静态门禁；实际子任务 `agent.run` 仍走完整策略与审批（`ask` 时子任务在审批队列等待），并写入独立任务记录（带 `parentTaskId`、`rootTaskId`、`delegationDepth`、`delegates`）。
- 子任务继承父任务剩余超时与 cwd（未显式给出时），审批等待结束后会按父任务剩余时间再次收紧；父任务已结束/取消时子任务不会启动。父任务进入终态时写 `childSummary`（等待约 2s 让被取消的子任务写入终态，仍未结束的记为 `cancelled`）并取消仍在运行的子任务；`task cancel <parent>` 会级联取消所有运行中的后代任务。
- 子任务失败不会自动让父任务失败：`task delegate` 如实返回 `{childTaskId, status, exitCode, profileId, profileName}`，由 leader 决定下一步。`--json` 只输出该结果 JSON。

## 审批与策略

- `read-only`：`ssh exec`、`net open`、`task run`、`task retry`、`agent run`、`task delegate`、`task cancel`、`task delete` 会被拒绝；`hosts list`、`runtimes`（不带 `--probe`）、`runtimes models`、`profiles`、`task list`、`task status`、`task logs` 可用。被拒绝时如实报告，不要尝试换命令绕过。
- `ask`：写操作先通过 host/command/network 规则，然后停在审批队列，等人在应用顶部审批条批准；默认 300s 超时。`task cancel` 与 `task delete` 不会排队。
- `srs approvals approve <id> [--by <label>]` / `deny <id> [--reason <text>]` **只在用户明确要求时执行**。默认让用户在应用里审批；不要自动批准自己的请求。
- 审批队列是本地明文文件，`--by` 不校验；它是防误操作和留痕，**不是安全沙箱**。

## 使用 srs-mcp 时

如果 Agent 暴露了 srs-mcp 工具，优先用结构化 MCP 调用，而不是拼 CLI：

- 只读：`srs_hosts_list`、`srs_runtimes_list`（不带 `probe`）、`srs_profiles_list`、`srs_task_list`、`srs_task_status`、`srs_task_logs`
- `srs_runtimes_list` 带 `"probe": true` 且给 `host` 时会在远端跑一次固定探测脚本，需要 `srs-mcp --allow-exec`
- 写操作（需要 `srs-mcp --allow-exec`）：`srs_ssh_exec`、`srs_net_open`、`srs_task_run`、`srs_agent_run`、`srs_task_cancel`、`srs_task_retry`

MCP 的 `srs_task_run` / `srs_agent_run` / `srs_task_retry` 会立即返回 task id，不会等命令结束；用 `srs_task_status` / `srs_task_logs` 轮询。`srs_agent_run` 可传 `"profileId"`（此时 `agent` 可省略）并可用 `srs_profiles_list` 先查 id。`srs_task_run` 可加 `"detached": true`，命令在远端后台 runner 中执行（应用退出后仍存活），返回的记录带 `remotePid` / `remoteDir`；同样只支持 POSIX shell（Linux/macOS 远端），`cmd`/`powershell` 会被 validation 拒绝。`srs_task_list` 与 `srs task list --json` 返回同一份 `{ "tasks": [...] }`，参数为 `limit` / `host` / `status`。`srs-mcp` 不能批准自己的请求；`ask` 模式下会阻塞到人工审批或超时。

委派（`agent run --delegate` 与 `task delegate`）目前只通过 `srs` CLI 与应用派发表单提供，未暴露为 `srs-mcp` 工具；需要委派时改用 `srs` CLI。

## 错误处理

| 现象 | 处理 |
|---|---|
| endpoint 不存在 / 连接被拒绝 | 让用户启动应用和 Agent 服务；不要读 token/config |
| `policy_denied` / read-only 拒绝 | 如实报告；让用户改 policy 或换只读操作 |
| `approval_timeout` | 用户没有及时审批；说明后让用户决定是否重试 |
| `task_not_running` | 任务已结束或不是 running；先 `task status` 刷新 |
| `task delete` 返回 `task_not_deletable` | 任务仍是 running（含 detached 仍在远端跑）；先 `task cancel`，等记录终态后再删，不要手删目录 |
| `task delete` 返回 `deleted: false` | 该 id 已经没有本地记录（例如删过两次）；不是错误，退出码仍是 0 |
| `not_found` | 主机或任务 id 不对；`hosts list` / `task status` 重新确认 |
| `task list` 的 `validation` | `--limit` 超出 1..=200 或 `--status` 不是已知状态；按提示改正，不要改用别的写法绕过 |
| 退出码 124 / 130 | 124 超时；130 被取消；报告给用户 |
| 远端缺少 pi/codex/claude/cursor-agent/qoderclicn | 让用户安装或在远端提供自定义命令，不要假装已执行 |
| `runtimes models` 返回 `validation` | `--agent` 不是 codex/pi/cursor-agent/qoderclicn 之一（claude/gemini/custom 不支持自动获取），或缺少 `--host`/`--agent`；按提示改正，不要改用其他命令猜模型 |
| `runtimes models` 返回 `agent_not_installed` | 该 CLI 不在目标的非交互 PATH 或登录 shell PATH 上；让用户安装或检查登录配置，不要伪造模型列表 |
| `runtimes models` 返回 `agent_not_logged_in` | 该 CLI 在目标上未登录（Cursor 常见）；让用户在目标主机上先登录，不要读取或复制其凭据/配置文件 |
| `runtimes models` 返回其他 error（含超时） | CLI 输出无法解析、为空、超过 1 MiB 或命令失败/超时（15s）；错误只有固定描述、不含原始输出；如实报告，不要读取配置文件或换命令绕过 |
| `agent run` 停在登录/信任提示或报错 | 远端 CLI 未登录、模型不可用或工作目录未被信任（如 Cursor 默认 cwd 是新目录）；如实报告，不要用绕过信任的 flag“修复” |
| `--detach` 的 `validation` | detached 只支持 POSIX shell 的 Linux/macOS 远端；Windows 远端改用普通 `task run`（会随 srs 退出而取消），如实说明限制 |
| detached 的 `task.logs --follow` 报 notice | `output.log` 还没写、或日志被截断/轮转后从 0 重读；继续跟随即可，不要据此判断任务失败 |
| detached 的 `task status` 报错 | 远端不可达、读失败或 `kill -0` 检查失败；记录仍是 running，稍后重试，不要据此宣称任务失败或取消 |
| detached 的 `task cancel` 返回 `task_not_running` | 取消前已经 reconcile 到终态（含 runner 已消失的 `interrupted`）：不要重试取消，改为 `task status` 取真实结果 |
| detached 的 `task cancel` 返回 error | reconcile 或写 `cancel` 文件失败，停止**没有**发生；如实报告，不要声称已取消 |

## 不要做

- 不要读取、打印或上传 `endpoint.json`、token、`config.json`、keyring、SSH 私钥，也不要读取各运行时自己的凭据或配置文件（`endpoint.json`、`token`、`config.json` 等）来拼凑模型列表。
- 不要在 `read-only` 下尝试“换一种写法”绕过 policy。
- 不要自动执行 `srs approvals approve/deny`。
- 不要把 `srs agent run` 说成本地 Agent：对已保存主机它是远端派发，只有显式 `--host local` 才在这台机器上执行。
- 不要把 `task run` / `agent run` 当成一次性命令；它们会继续运行，必须用 `task status/logs/cancel` 管理。
- 不要在没有用户确认时用 `--detach`：它绕开 srs 进程生命周期，远端会留下一个后台 runner（目录 `~/.srs/tasks/<task-id>`）。
- 不要把 `ssh exec` 的多段命令拆成多个参数；`--` 后只放一个完整命令字符串。