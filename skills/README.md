# Agent Skills

本目录维护随 SSH Remote Studio 代码一起发布的 Agent Skill。Skill 是给本地 Agent 的说明书，不包含可执行代码，也不包含凭据。

## 目录约定

```text
skills/
  <name>/
    SKILL.md        # 唯一规范来源；frontmatter 至少包含 name、version、description
```

- **仓库中的 `skills/` 是唯一来源**，与代码同版本维护。
- `.qoder/skills/`、`~/.qoder/skills/` 等是本地安装目标，**不要提交到仓库**（`.qoder/skills/` 已加入 `.gitignore`）。
- 本地安装副本只用于当前 Agent 会话，更新时以仓库中的 `skills/<name>/SKILL.md` 为准。

## 同步到本地 Agent

```bash
# 复制/更新所有 skill 到 Qoder 项目级目录（默认 .qoder/skills）
node scripts/sync-skills.mjs

# 只检查本地副本是否与仓库一致；不一致时退出码 1
node scripts/sync-skills.mjs --check

# 指定其它安装目录（例如 Claude Code 项目目录）
node scripts/sync-skills.mjs --target .claude/skills
```

脚本只复制 `SKILL.md`，不生成或修改任何配置。其它 Agent 的 skills 目录不同，请用 `--target` 或手动复制。

## 更新规则

- **同批更新**：修改 `srs` / `srs-mcp` 的命令、参数、限制或策略语义时，必须在同一批改动中更新 `skills/srs/SKILL.md`。
- **版本号**：Skill 的 `version` 随行为变化递增；只改文案可保持版本。
- **描述触发**：`description` 要包含“何时使用”的关键词，便于 Agent 发现。
- **安全**：Skill 不得包含 token、私钥、密码、真实主机地址或用户数据；不得教 Agent 绕过 `read-only` / `ask` 或自动批准。
- **发布**：Skill 跟随仓库发布；release notes 如涉及 Agent 能力变化，应同时说明 Skill 是否更新。

## 当前 Skill

| Skill | 用途 | 依赖 |
|---|---|---|
| `srs` | 通过 `srs` CLI / `srs-mcp` 使用 SSH Remote Studio 的本地 bridge：主机、远端命令、任务、远程 Agent、端口转发、审批 | `srs`（可选 `srs-mcp`） |