# Antigravity Codex Swarm

English | [简体中文](./README.md)

<p align="center">
  <img src="./assets/teaser.jpg" alt="3:1 Chibi Gemini star-cat girl riding chibi ChatGPT white dragon girl with mini white dragon Swarm workers in a bright code factory" width="100%" />
</p>
<p align="center">
  <em>🐱 Chibi Gemini ("Hajimi" star-cat girl) as the lightweight coordinator riding 🐉 Chibi GPT / Codex white dragon girl & her mini dragon Swarm workers in a local code factory.</em>
</p>

> Replace Google Antigravity's native Swarm (`/swarm`) workers and heavy subagents with your local **OpenAI Codex CLI** — drastically saving Antigravity quota while keeping full multi-agent orchestration, Git worktree isolation, and a native Left-Sidebar visual dashboard.

---

## Highlights

* **Dual-Mode Skills**:
  * **🐝 `codex-swarm` (`/codex-swarm`)**: Full multi-agent Swarm collaboration with shared message board (`board.jsonl`), Overview workstreams (`plan.json`), `@mention` waking via `codex exec resume`, Git worktree isolation (`diff` & `merge`), and model switching (`models` / `model`) without losing session context.
  * **🤖 `codex-subagent` (`/codex-subagent`)**: Lightweight standalone Codex subagents (sync single-call `wait=true` by default or async parallel `wait=false`) for direct point-to-point delegation without full swarm ceremony.
* **Native Left Sidebar & Side-Pane Dashboard (Official MCP App)**:
  * Registered via Antigravity's official MCP App `global` (full-page Left Sidebar) and `aux_pane` (Right Side Pane) entrypoints — zero client patching.
  * **Cross-Conversation Global Overview**: Groups all Swarms and standalone Subagents by Antigravity conversation, plus monitors unmanaged local `codex` CLI processes.
  * **Real-time Remaining Codex Quota**: Reads local `~/.codex/auth.json` backend-side to show live remaining subscription quota (`wham/usage`) and reset countdown.
  * **Rich Swarm Visualizations**: Pixel-art animated bees, Overview Donut status chart & Worker token/cache bar chart, interactive curved-arrow Mentions topology SVG with **timeline replay scrubber**, Hive honeycomb view, live logs, output viewer, and Git diff/merge controls.

## Requirements

* Google Antigravity
* OpenAI Codex CLI (authenticated locally)
* Node.js ≥ 20 & npm
* Git (for `workspace="worktree"` isolation)

## Quick Install

```bash
git clone https://github.com/binwu417/antigravity-codex-swarm.git
cd antigravity-codex-swarm
./install.sh
```

Or clone directly into Antigravity's plugin folder:

```bash
git clone https://github.com/binwu417/antigravity-codex-swarm.git ~/.gemini/config/plugins/codex-swarm
cd ~/.gemini/config/plugins/codex-swarm
npm install
```

Refresh **MCP Servers** or restart Antigravity, then open **Codex Swarm** from the Left Sidebar.

## Uninstall

```bash
./uninstall.sh
```

## License

[MIT](./LICENSE)
