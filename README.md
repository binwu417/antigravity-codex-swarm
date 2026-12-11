# Antigravity Codex Swarm

[English](./README_EN.md) | 简体中文

<p align="center">
  <img src="./assets/teaser.jpg" alt="两头身 Q 版 Gemini 蓝紫异瞳猫娘骑乘 ChatGPT 白龙娘在代码工厂率领迷你白龙娘蜂群并行施工" width="100%" />
</p>
<p align="center">
  <em>🐱 哈基米（Gemini 猫娘）当轻量总指挥，🐉 骑乘白龙娘（GPT / Codex CLI）在代码工厂率领迷你白龙娘蜂群并行施工，把 Antigravity 额度留给最关键的决策。</em>
</p>

> 用本机 **OpenAI Codex CLI** 替代 Google Antigravity 原生蜂群（`/swarm`）与重度 Subagent 执行，大幅节省 Antigravity 额度，同时保留完整的蜂群协作协议、可视化看板与左侧栏原生嵌入体验。

---

## 核心特性

### 1. 双模式 Skill 唤醒（按任务复杂度按需切换）

| 模式 | 触发 Skill | 底层 MCP 工具 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **🐝 蜂群协作模式** | `codex-swarm` (`/codex-swarm`) | `codex_swarm` | 多模块并行改造、需要共享消息板、Overview 分组规划、多角色 `@mention` 协同、Git Worktree 分支隔离合并与拓扑回放 |
| **🤖 普通 Subagent 模式** | `codex-subagent` (`/codex-subagent`) | `codex_subagent` | 单兵任务或 1–3 个独立并行任务（查报错、写测试、代码审查），默认单次同步返回（省 Gemini 轮次），也支持异步并发与 `resume` 续跑 |

### 2. 左侧栏全页嵌入 + 右侧边栏双入口（官方 MCP App）

基于 Antigravity 官方 MCP App（`@modelcontextprotocol/ext-apps`）声明 `global` + `aux_pane` 双入口，无需任何客户端补丁或调试端口注入：

* **跨对话总览看板**：按 Antigravity 对话分组查看每个对话唤起的 🐝 蜂群与 🤖 Subagent，同时兜底监控本机未归属的裸 `codex exec` 进程（支持一键终止）。
* **实时 Codex 剩余额度**：复用本机 `~/.codex/auth.json` 调用官方 `wham/usage` 接口展示剩余额度进度条（绿色余量、低余量自动黄/红预警）与重置倒计时；凭证仅在本地后端使用，不暴露给前端或模型。
* **完整 5 视图蜂群界面**（对标 Antigravity 原生 `swarm_board`）：
  * **Overview**：像素小蜜蜂精灵（蜂王皇冠 + 运行扇翅动画 + 待机 Zzz）、状态分布环形图（Donut Chart）、Worker Token 与缓存命中率对比柱状图、Threads 分组卡片。
  * **Board（共享消息板）**：搜索、成员过滤、`@mention` 高亮、底部发帖框输入 `@worker 指令` 直接唤醒并 `codex exec resume` 恢复该 Worker 会话。
  * **Members（成员名册）**：展示模型/推理强度、Worktree 分支、实时活动行、Token 与耗时，一键查看 **输出 / 实时日志 / Git Diff / 合并分支 / 终止**。
  * **Graph & Hive（可视化拓扑 + 时间轴回放）**：带箭头的二次贝塞尔曲线有向图、`@all` 虚线广播、当前步消息流动高亮、Hive 蜂巢切换、以及完整的 **Play/Pause/Scrubber 时间轴回放播放器**。
  * **Raw**：直接查看 `members.json`、`board.jsonl`、`plan.json`。
* **独立 Subagent 监控详情页**：展示轮次时间线（每轮 Prompt / 回复 / 耗时 / Token）、实时活动、输出/日志/Diff 检查器、Worktree 合并以及底部直接追问续跑。

### 3. 对标 Antigravity 原生 Swarm 的编排能力

* `init` / `title` / `plan`：初始化蜂群、命名与 Overview Workstreams 分组。
* `add`：支持单个 Worker、`n` 个同构副本、`tasks` 列表分片、`fork` 继承已有 Worker 会话（`codex exec fork`）。
* `workspace="worktree"`：为并行改代码的作者型 Worker 自动创建隔离的 Git Worktree 与独立分支，互不覆盖，完成后支持 `diff` 审查与 `merge` 一键合并回主分支。
* `models` / `model`：读取 `~/.codex/models_cache.json` 枚举可用模型，并支持在保留 `session_id` 上下文的前提下无缝切换 Worker 模型。
* `send` / `post(wake=true)`：定向追问或消息板 `@mention` 自动通过 `codex exec resume` 唤醒原会话继续执行。
* `wait`：基于事件驱动阻塞等待 Worker 完成，避免协调者（Gemini）频繁轮询浪费额度。
* 内置并发槽位护栏（默认最大并发 `4`，超额自动排队）与单任务超时保护。

---

## 架构概览

```mermaid
flowchart LR
  User["用户 (Antigravity 左侧栏 / 对话)"] --> Gemini["Gemini 主对话 (轻量 Coordinator)"]
  Gemini -->|"蜂群协作 (/codex-swarm)"| MCP["codex-swarm MCP Server"]
  Gemini -->|"单兵委派 (/codex-subagent)"| MCP
  User -->|"MCP App UI (global / aux_pane)"| MCP
  MCP --> Runner["Codex Runner & Subagent Manager\n(并发护栏 + Git Worktree + JSONL 解析)"]
  MCP --> Store["本地持久化存储\n(swarms / subagents / board.jsonl)"]
  MCP --> Telemetry["本机遥测\n(wham/usage 实时额度 + ps 进程扫描)"]
  Runner --> C1["codex exec / resume (Worker 1)"]
  Runner --> C2["codex exec / resume (Worker 2)"]
  Runner --> SA["codex exec / resume (Subagent)"]
```

---

## 环境要求

* **Google Antigravity**（支持插件与 MCP App）
* **OpenAI Codex CLI**（已安装并完成登录，例如 `codex login` 或 ChatGPT macOS 客户端内置 CLI）
* **Node.js ≥ 20** & **npm**
* **Git**（使用 `workspace="worktree"` 隔离分支时需要）

---

## 安装

### 方式一：一键安装（推荐）

```bash
git clone https://github.com/binwu417/antigravity-codex-swarm.git
cd antigravity-codex-swarm
./install.sh
```

脚本会自动将插件安装到 `~/.gemini/config/plugins/codex-swarm`，安装依赖并打包单文件 MCP App 前端 `ui/app.html`。

### 方式二：手动克隆到插件目录

```bash
git clone https://github.com/binwu417/antigravity-codex-swarm.git ~/.gemini/config/plugins/codex-swarm
cd ~/.gemini/config/plugins/codex-swarm
npm install
```

> `npm install` 会自动触发 `postinstall` 打包 `ui/app.html`。安装后在 Antigravity 的 **MCP Servers** 设置里点一次刷新，或重启 Antigravity 即可在左侧栏看到 **`Codex Swarm`**。

### 卸载

```bash
./uninstall.sh
```

---

## 使用方式

1. **打开监控看板**：点击 Antigravity 左侧栏的 **`Codex Swarm`**（全页模式），或右侧边栏 `+` 菜单中的 **`Codex Swarm`**（侧边栏模式）。
2. **启动蜂群协作**：在任意对话中输入：
   > 用 `codex-swarm` 蜂群模式帮我并行完成这个需求，前端和后端拆成两个隔离 Worktree Worker。
3. **启动普通 Subagent**：在任意对话中输入：
   > 用 `codex-subagent` 派一个本机 Codex 帮我排查这个单测失败原因并修复。

---

## 环境变量配置

可在 `~/.gemini/config/plugins/codex-swarm/mcp_config.json` 中按需调整：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_SWARM_MAX_CONCURRENT` | `4` | 同时运行的本机 Codex CLI 最大并发数，超出自动排队 |
| `CODEX_BIN` | 自动探测 | 自定义 `codex` 可执行文件路径（默认依次探测 ChatGPT.app 内置路径、Homebrew 与 `PATH`） |
| `PLUGIN_DATA` | `${PLUGIN_DATA}` | 蜂群、Subagent 与 Worktree 的持久化数据目录 |

---

## 安全与隐私

* 所有运行数据、消息板、Worktree 与日志均仅保存在本机 `PLUGIN_DATA` 目录中。
* 额度查询仅在本地 Node.js 后端读取 `~/.codex/auth.json` 调用官方 `chatgpt.com/backend-api/wham/usage`，不会将任何 Token 写入日志或发送到前端页面。
* 终止进程操作仅允许终止受监控的本机 Codex CLI 进程。

## License

[MIT](./LICENSE)
