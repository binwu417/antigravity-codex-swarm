---
name: codex-swarm
description: >-
  用本机 Codex CLI 作为 Worker 替代 Antigravity 原生蜂群模式（/swarm），大幅节省 Antigravity 额度。
  当用户说「用 codex 蜂群」「启动 codex-swarm」「让 codex 并行干活」「省额度蜂群模式」或希望把复杂多模块任务并行委派给多个本机 Codex subagent 时使用。
---

# Codex Swarm（Codex 替代蜂群协作协议）

本技能让 **Gemini（Antigravity 主对话）仅担任轻量级协调者（Coordinator）**，将所有重度代码调研、并行开发、分片重构、代码审查与测试验证全部委派给本机运行的 **Codex CLI Workers**，从而把 Antigravity 额度消耗降到最低，同时保留完整的多 Agent 蜂群协作体验（共享消息板、Overview 规划、Git Worktree 隔离、多轮追问与可视化看板）。

## 黄金原则（省额度核心）

1. **绝不调用 Antigravity 原生 `swarm` 工具**，也不要把大段代码搜索/重构留在主对话自己做——一律通过 `codex_swarm` MCP 工具委派给本机 Codex CLI。
2. **主对话保持极简**：每轮只做拆解、派发、等待聚合与最终验收，避免反复短间隔轮询浪费 Gemini 轮次。
3. **始终绑定当前对话信息**：初始化时务必把当前会话 ID（`<user_information>` 中的 `Conversation ID`）、简洁可读的对话标题与工作区路径传给 `codex_swarm(action="init", ...)`，这样左侧栏的 **Codex Swarm 总览看板** 就能准确按对话归类展示。

---

## 标准执行流程

### 1. 初始化蜂群并规划 Workstreams
调用 `codex_swarm`：
```json
{
  "action": "init",
  "title": "简短蜂群标题（4-8字）",
  "conversation_id": "<当前 Conversation ID>",
  "conversation_title": "本对话的简短主题",
  "workspace_cwd": "<项目绝对路径>",
  "goal": {
    "title": "明确目标标题",
    "line": "一句话验收标准"
  },
  "threads": [
    {
      "id": "t-1",
      "title": "按交付结果分组（不要按角色名分组）",
      "goal": "该组要产出的具体结果",
      "tasks": ["worker-a", "worker-b"]
    }
  ]
}
```
如需把看板推到用户侧边栏，可紧接着调用一次 `codex_swarm_open({ swarm_id })`。

### 2. 并行派发 Codex Workers（`add`）
按任务性质选择工作区隔离策略：
* **并行改代码 / 构建 / 跑测试的作者型 Worker**：设置 `"workspace": "worktree"`（每个 Worker 自动拥有独立 Git worktree 与专属分支 `codex-swarm/...`，互不覆盖文件）。
* **只读调研 / 架构分析 / 审查 / 验收型 Worker**：保持默认 `"workspace": "inherit"`，并可设 `"sandbox": "read-only"`。
* **同类分片任务**：传入 `"tasks": ["分片1目标", "分片2目标", ...]`，自动拉起 `<name>-1` .. `<name>-k`。
* **需要延续某 Worker 上下文**：传入 `"fork": "<原worker名>"`。
* **默认不开启 `ephemeral`**：保留 Codex session ID，方便后续用 `send` 对同一个 Worker 追问续跑；仅对一次性纯查询才传 `"ephemeral": true`。

每个 `brief` 必须写清楚：**负责范围（目录/文件）、约束条件、验收命令、完成标准**。

### 3. 高效等待结果（`wait`，禁止高频空轮询）
派发完一批 Worker 后，使用：
```json
{
  "action": "wait",
  "swarm_id": "<swarm_id>",
  "since_seq": "<最新已知 board seq>",
  "timeout_sec": 90
}
```
* 只要任意 Worker 完成或报错，`wait` 会立刻返回新消息与所有成员状态，无需空转。
* 若 `timed_out: true` 且 `any_working: true`，向用户输出一句简短进度即可再次调用 `wait`，直到关键 Worker 完成。

### 4. 追问续跑、审查 Diff 与合并落地
* 需要某 Worker 补充修改或修复测试：调用 `codex_swarm(action="send", name="<worker>", message="...")`（自动 `codex exec resume` 恢复该 Worker 的上下文）。
* 验收隔离分支改动：先调用 `codex_swarm(action="diff", name="<worker>")` 检查变更；确认无误后调用 `codex_swarm(action="merge", name="<worker>", cleanup=true)` 合并回主工作区并清理 worktree。
* 任务全部收尾后：调用 `codex_swarm(action="kill", name="<worker>", cleanup=true)` 释放资源，并在消息板 `post` 一条最终总结。

---

## 常用动作速查
* `init` / `title` / `plan`：初始化蜂群、重命名、更新 Overview 分组计划
* `models` / `model`：列出本机可用 Codex 模型 / 切换 `waiting` Worker 的模型（保留原 Codex 会话上下文并可继续执行）
* `add`：拉起单个 / `n` 个 / `tasks` 分片 / `fork` 继承会话的 Codex Worker（作者型支持 `workspace="worktree"`）
* `wait` / `status`：事件驱动阻塞等待完成 / 获取全员状态、Token 与 Codex 剩余额度
* `send` / `post`：定向追问唤醒 Worker（自动 `codex exec resume`） / 在共享消息板发帖（设 `wake=true` 可自动唤醒 `@` 的成员）
* `diff` / `merge` / `kill`：查看 worktree 差异 / 合并分支回主工作区 / 终止并清理
* `list`：查看跨对话的所有 Codex Swarm
