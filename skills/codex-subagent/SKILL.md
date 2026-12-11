---
name: codex-subagent
description: >-
  用本机 Codex CLI 作为轻量级普通 Subagent（单兵或独立并行任务，不建蜂群消息板），大幅节省 Antigravity 额度。
  当用户说「用 codex subagent」「派一个 codex 帮我查/改/修」「启动 codex-subagent」「让 codex 单独做这个」或需要轻量点对点委派给本机 Codex CLI 时使用。
---

# Codex Subagent（轻量单兵 / 并行 Subagent 模式）

本技能让 **Gemini 直接调用本机 Codex CLI 作为普通 Subagent**（对标 Antigravity 的 `invoke_subagent`），无需创建 Swarm 蜂群规划与共享消息板，适合**单点排错、代码调研、独立审查、单模块改造或 1–3 个互不依赖的并行子任务**。

所有唤起的 Codex Subagent 都会实时记录并呈现在左侧栏 **`Codex Swarm`** 看板的 **「🤖 普通 Subagent」** 视图下（按当前对话归类，可实时查看轮次、活动、日志、Git Diff、Token 与剩余额度，并支持直接在看板内追问续跑或终止）。

> 若任务需要多角色分工协作、共享消息板、Overview 分组规划与拓扑回放，请改用 **`codex-swarm`** 技能。

---

## 核心原则

1. **绝不改用 Antigravity 内置高消耗 subagent 跑重活**，统一通过 `codex_subagent` MCP 工具委派给本机 Codex CLI。
2. **务必传入当前对话信息**：每次 `run` 时把 `<user_information>` 中的 `Conversation ID`、简短 `conversation_title` 与 `cwd` 传入，确保左侧栏看板能准确按对话归类监控。
3. **默认单次同步拿结果，省 Gemini 轮次**：单任务保持默认 `wait: true`（1 次工具调用直接拿回完整结论）；需要一次拉起多个独立 Subagent 并行时，先全部 `wait: false` 拉起，再用一次 `codex_subagent(action="wait", subagent_ids=[...])` 汇总等待。

---

## 标准用法

### 1. 单任务直接委派（同步一步到位）
```json
{
  "action": "run",
  "role": "Test Debugger",
  "conversation_id": "<当前 Conversation ID>",
  "conversation_title": "本对话简短主题",
  "cwd": "<项目绝对路径>",
  "sandbox": "workspace-write",
  "workspace": "inherit",
  "wait": true,
  "prompt": "明确目标、范围文件、验收命令与期望输出格式"
}
```
* 纯代码调研/审查：传 `"sandbox": "read-only"`。
* 需要隔离改动分支避免影响主工作区：传 `"workspace": "worktree"`，完成后可用 `diff` 审查、`merge` 合并回主工作区。
* 需要后续追问：保持默认 `"ephemeral": false`（保留 Codex `session_id`）。

### 2. 多任务独立并行（异步拉起 + 一次 wait）
1. 连续调用多次 `codex_subagent(action="run", wait=false, ...)`，拿到 `subagent_id` 列表；
2. 调用一次 `codex_subagent(action="wait", subagent_ids=["sa-...", "sa-..."], timeout_sec=120)` 阻塞等待全部完成。

### 3. 对同一 Subagent 继续追问（自动 `codex exec resume`）
```json
{
  "action": "send",
  "subagent_id": "sa-...",
  "message": "补充要求或基于上轮结果继续修复",
  "wait": true
}
```

### 4. 常用动作速查
* `run`：拉起新的本机 Codex Subagent（默认 `wait: true`，支持 `workspace="worktree"`）
* `send`：沿用原 `session_id` 向已有 Subagent 追问续跑
* `wait` / `status` / `list`：等待完成 / 查看单个详情 / 列出当前对话所有 Subagent
* `diff` / `merge` / `kill`：查看 worktree 变更 / 合并分支 / 终止进程并清理
