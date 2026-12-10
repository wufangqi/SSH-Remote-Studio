---
name: srs
version: 1.0.0
description: "通过 SSH Remote Studio 的 srs CLI / srs-mcp 操作已保存的 SSH 主机：列主机、执行远端命令、发起/查看/停止持久任务、远程 Agent 任务、端口转发和审批队列。当用户要求使用 srs、srs-mcp、SSH Remote Studio Agent bridge，或在远端主机执行任务时使用。"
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
5. `agent run` 是**远程派发**，不是本地模型；远端必须有 `pi`、`codex` 或可用的自定义命令。

## 命令选择

| 需求 | 命令 | 说明 |
|---|---|---|
| 看主机 | `srs hosts list [--json]` | 拿 id/名称 |
| 一次性远端命令 | `srs ssh exec --host <id\|name> -- "<command>"` | 与 srs 进程同生命周期，退出即取消 |
| 长时间 / 需后台存活 | `srs task run --host <id\|name> --command <command> [--cwd <dir>] [--shell posix\|cmd\|powershell] [--timeout <seconds>]` | srs 退出后任务继续，可查状态/日志/取消 |
| 远端 Agent 任务 | `srs agent run --host <id\|name> --agent pi\|codex\|custom --prompt-file <file> [--cwd <dir>] [--model <model>] [--sandbox read-only\|workspace-write] [--shell ...] [--timeout <seconds>] [--custom-command <cmd>]` | prompt 上传到远端；远端需有对应 CLI |
| 查任务 | `srs task status <task-id> [--json]` / `srs task logs <task-id> [--follow]` | `--follow` 持续跟随；快照日志退出 0 |
| 停任务 | `srs task cancel <task-id> [--json]` | 只对 running 有效；`ask` 模式下不会排队等审批 |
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

# 远端 Agent：先把 prompt 写到私有临时文件，再派发，最后删除
umask 077
cat > "$TMPDIR/srs-prompt.md" <<'EOF'
Review the failing tests and propose a minimal fix.
EOF
srs agent run --host web --agent codex --prompt-file "$TMPDIR/srs-prompt.md" \
  --cwd /srv/app --sandbox read-only --timeout 600
rm -f "$TMPDIR/srs-prompt.md"

# Windows 远端：shell 必须匹配
srs task run --host win --command "npm test" --shell powershell --cwd 'C:\app'

# 端口转发：5 分钟后自动关闭
srs net open --host web --dest 127.0.0.1:5432 --ttl 5m
```

### Agent prompt 约束

- 本地文件必须是 UTF-8、非空，原始大小 **≤ 49152 字节**；JSON 转义后也 ≤ 49152 字节。
- prompt 不要包含 token、私钥、密码；不要为了“让它记住”而把敏感内容写进 prompt 文件。
- 远端 `custom` 命令必须提供 `--custom-command`，并从 `SRS_AGENT_PROMPT_FILE` 读取 prompt（POSIX：`$SRS_AGENT_PROMPT_FILE`；PowerShell：`$env:SRS_AGENT_PROMPT_FILE`；cmd：`%SRS_AGENT_PROMPT_FILE%`）。
- `agent run` 启动后，远端 Agent 在该主机上的后续行为不再受本应用 policy 约束；高风险场景先提醒用户。

## 审批与策略

- `read-only`：`ssh exec`、`net open`、`task run`、`task retry`、`agent run`、`task cancel` 会被拒绝；`hosts list`、`task status`、`task logs` 可用。被拒绝时如实报告，不要尝试换命令绕过。
- `ask`：写操作先通过 host/command/network 规则，然后停在审批队列，等人在应用顶部审批条批准；默认 300s 超时。`task cancel` 不会排队。
- `srs approvals approve <id> [--by <label>]` / `deny <id> [--reason <text>]` **只在用户明确要求时执行**。默认让用户在应用里审批；不要自动批准自己的请求。
- 审批队列是本地明文文件，`--by` 不校验；它是防误操作和留痕，**不是安全沙箱**。

## 使用 srs-mcp 时

如果 Agent 暴露了 srs-mcp 工具，优先用结构化 MCP 调用，而不是拼 CLI：

- 只读：`srs_hosts_list`、`srs_task_status`、`srs_task_logs`
- 写操作（需要 `srs-mcp --allow-exec`）：`srs_ssh_exec`、`srs_net_open`、`srs_task_run`、`srs_agent_run`、`srs_task_cancel`、`srs_task_retry`

MCP 的 `srs_task_run` / `srs_agent_run` / `srs_task_retry` 会立即返回 task id，不会等命令结束；用 `srs_task_status` / `srs_task_logs` 轮询。`srs-mcp` 不能批准自己的请求；`ask` 模式下会阻塞到人工审批或超时。

## 错误处理

| 现象 | 处理 |
|---|---|
| endpoint 不存在 / 连接被拒绝 | 让用户启动应用和 Agent 服务；不要读 token/config |
| `policy_denied` / read-only 拒绝 | 如实报告；让用户改 policy 或换只读操作 |
| `approval_timeout` | 用户没有及时审批；说明后让用户决定是否重试 |
| `task_not_running` | 任务已结束或不是 running；先 `task status` 刷新 |
| `not_found` | 主机或任务 id 不对；`hosts list` / `task status` 重新确认 |
| 退出码 124 / 130 | 124 超时；130 被取消；报告给用户 |
| 远端缺少 pi/codex | 让用户安装或在远端提供自定义命令，不要假装已执行 |

## 不要做

- 不要读取、打印或上传 `endpoint.json`、token、`config.json`、keyring、SSH 私钥。
- 不要在 `read-only` 下尝试“换一种写法”绕过 policy。
- 不要自动执行 `srs approvals approve/deny`。
- 不要把 `srs agent run` 说成本地 Agent；它是远端派发。
- 不要把 `task run` / `agent run` 当成一次性命令；它们会继续运行，必须用 `task status/logs/cancel` 管理。
- 不要把 `ssh exec` 的多段命令拆成多个参数；`--` 后只放一个完整命令字符串。