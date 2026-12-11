#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createSwarmStore, sanitizeName } from '../lib/swarm-store.mjs';
import { createCodexRunner, listAvailableCodexModels } from '../lib/codex-runner.mjs';
import { createSubagentManager } from '../lib/subagent-manager.mjs';
import { createHostTelemetry } from '../lib/host-telemetry.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const DATA_DIR = process.env.PLUGIN_DATA || join(PLUGIN_ROOT, 'data');
const APP_HTML_PATH = process.env.CODEX_SWARM_APP_HTML || join(PLUGIN_ROOT, 'ui', 'app.html');
const APP_URI = 'ui://codex-swarm/app.html';
const MAX_CONCURRENT = Math.max(1, Number.parseInt(process.env.CODEX_SWARM_MAX_CONCURRENT || '4', 10) || 4);

const store = createSwarmStore({ dataDir: DATA_DIR });
const runner = createCodexRunner({ store, dataDir: DATA_DIR, maxConcurrent: MAX_CONCURRENT });
const subagents = createSubagentManager({ dataDir: DATA_DIR, maxConcurrent: MAX_CONCURRENT });
const telemetry = createHostTelemetry();

const server = new McpServer({
  name: 'codex-swarm',
  version: '1.0.0',
});

function readAppHtml() {
  if (!existsSync(APP_HTML_PATH)) {
    return '<!doctype html><html><body><p>Codex Swarm UI bundle missing. Run npm run build:ui.</p></body></html>';
  }
  return readFileSync(APP_HTML_PATH, 'utf8');
}

// 1. Register MCP App UI HTML resource
server.registerResource(
  'codex-swarm-ui',
  APP_URI,
  {
    title: 'Codex Swarm Dashboard',
    description: 'Codex-backed Swarm orchestrator overview and per-conversation board UI',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { prefersBorder: false } },
  },
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: 'text/html;profile=mcp-app',
        text: readAppHtml(),
      },
    ],
  })
);

async function buildDashboardPayload({ swarmId = '', subagentId = '', refreshQuota = false } = {}) {
  const { swarms, byConversation: swarmByConv } = store.listSwarms();
  const subagentList = subagents.listSubagents();
  const managedPids = new Set([...runner.getActiveManagedPids(), ...subagents.getActivePids()]);
  const [{ quota, error: quotaError }, hostProcs] = await Promise.all([
    telemetry.getQuota({ force: refreshQuota }),
    telemetry.scanUnmanagedCodexProcesses(managedPids),
  ]);

  const activeSwarmId = swarmId && store.readMeta(swarmId) ? swarmId : '';
  const selectedDetail = activeSwarmId ? store.getSwarmDetail(activeSwarmId) : null;

  // Preload details for recent swarms so clicking cards & switching tabs is 0ms instant
  const detailsById = {};
  for (const s of swarms.slice(0, 10)) {
    const det = s.swarmId === activeSwarmId && selectedDetail ? selectedDetail : store.getSwarmDetail(s.swarmId);
    if (det) detailsById[s.swarmId] = det;
  }

  const subagentsById = {};
  for (const sa of subagentList.slice(0, 30)) {
    subagentsById[sa.subagentId] = sa;
  }

  // Merge Swarms + Subagents into a unified per-conversation map
  const convMap = new Map();
  for (const c of swarmByConv) {
    convMap.set(c.conversationId, {
      ...c,
      workingSubagents: 0,
      totalSubagents: 0,
      subagents: [],
    });
  }
  for (const sa of subagentList) {
    const key = sa.conversationId || 'standalone';
    if (!convMap.has(key)) {
      convMap.set(key, {
        conversationId: key,
        conversationTitle: sa.conversationTitle || (key === 'standalone' ? '默认对话' : `对话 ${key.slice(0, 8)}`),
        workspaceCwd: sa.workspaceCwd || '',
        workingWorkers: 0,
        totalWorkers: 0,
        workingSubagents: 0,
        totalSubagents: 0,
        totalTokens: 0,
        updatedAt: sa.updatedAt || 0,
        swarms: [],
        subagents: [],
      });
    }
    const g = convMap.get(key);
    g.subagents.push(sa);
    g.totalSubagents += 1;
    if (sa.status === 'working' || sa.status === 'queued') g.workingSubagents += 1;
    g.totalTokens += Number(sa.tokens?.total || 0);
    g.updatedAt = Math.max(g.updatedAt || 0, sa.updatedAt || 0);
  }

  const byConversation = [...convMap.values()].sort((a, b) => {
    const aLive = a.workingWorkers + a.workingSubagents;
    const bLive = b.workingWorkers + b.workingSubagents;
    if (aLive > 0 && bLive === 0) return -1;
    if (bLive > 0 && aLive === 0) return 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  const workingWorkers = swarms.reduce((acc, s) => acc + s.counts.working, 0);
  const workingSubagents = subagentList.filter((sa) => sa.status === 'working' || sa.status === 'queued').length;
  const swarmTokens = swarms.reduce((acc, s) => acc + s.tokens.total, 0);
  const swarmCached = swarms.reduce((acc, s) => acc + s.tokens.cached, 0);
  const subagentTokens = subagentList.reduce((acc, sa) => acc + Number(sa.tokens?.total || 0), 0);
  const subagentCached = subagentList.reduce((acc, sa) => acc + Number(sa.tokens?.cached || 0), 0);

  const totals = {
    swarmsTotal: swarms.length,
    activeSwarms: swarms.filter((s) => s.counts.working > 0 || s.status !== 'archived').length,
    subagentsTotal: subagentList.length,
    workingSubagents,
    conversationsCount: byConversation.length,
    workingWorkers,
    totalWorkers: swarms.reduce((acc, s) => acc + s.counts.total, 0),
    totalTokens: swarmTokens + subagentTokens,
    cachedTokens: swarmCached + subagentCached,
    unmanagedProcesses: hostProcs.unmanaged.length,
    daemonsCount: hostProcs.daemonsCount,
  };

  const swarmConc = runner.getConcurrency();
  const subConc = subagents.getConcurrency();

  return {
    uiVersion: '1.3.0',
    serverTime: Date.now(),
    concurrency: {
      running: swarmConc.running + subConc.running,
      queued: swarmConc.queued + subConc.queued,
      maxConcurrent: MAX_CONCURRENT,
    },
    totals,
    quota,
    quotaError,
    byConversation,
    swarms,
    subagents: subagentList,
    subagentsById,
    selectedSwarmId: activeSwarmId,
    selectedSubagentId: subagentId && subagentsById[subagentId] ? subagentId : '',
    selectedDetail,
    detailsById,
    unmanagedProcesses: hostProcs.unmanaged,
  };
}

// 2. Entrypoint Tool: Left Sidebar ("global") + Right Side Pane ("aux_pane")
server.registerTool(
  'codex_swarm_open',
  {
    title: 'Codex Swarm',
    description:
      'Open the Codex Swarm overview and live board UI in the Antigravity left sidebar (global) or side pane (aux_pane). Pass an optional swarm_id to focus a specific swarm.',
    inputSchema: {
      swarm_id: z.string().optional().describe('Optional swarm ID to focus on open'),
      conversation_id: z.string().optional().describe('Optional conversation ID to resolve its active swarm'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'Codex Swarm' },
          { type: 'aux_pane', title: 'Codex Swarm' },
        ],
      },
    },
  },
  async (args = {}) => {
    const resolvedId =
      args.swarm_id ||
      (args.conversation_id ? store.resolveSwarmId({ conversationId: args.conversation_id }) : '') ||
      '';
    const payload = await buildDashboardPayload({ swarmId: resolvedId, refreshQuota: false });
    const textSummary = `Codex Swarm 看板已打开：共 ${payload.totals.conversationsCount} 个对话、${payload.totals.swarmsTotal} 个蜂群（${payload.totals.workingWorkers} 运行）、${payload.totals.subagentsTotal} 个普通 Subagent（${payload.totals.workingSubagents} 运行）、本机其他 Codex 进程 ${payload.totals.unmanagedProcesses} 个。`;
    return {
      content: [{ type: 'text', text: textSummary }],
      structuredContent: payload,
    };
  }
);

// 2b. Standalone Codex Subagent Tool (direct 1-to-1 or parallel delegation without full swarm board)
server.registerTool(
  'codex_subagent',
  {
    title: 'Invoke Local Codex Subagent',
    description:
      'Invoke local Codex CLI as a lightweight standalone subagent (without swarm board ceremony). Supports run (sync wait=true by default, or async wait=false), send (resume session), status, list, wait, diff, merge, and kill. All runs are tracked live in the Codex Swarm sidebar dashboard.',
    inputSchema: {
      action: z
        .enum(['run', 'send', 'status', 'list', 'wait', 'diff', 'merge', 'kill'])
        .describe('Subagent operation'),
      subagent_id: z.string().optional().describe('Target subagent ID (for send/status/diff/merge/kill)'),
      subagent_ids: z.array(z.string()).optional().describe('List of subagent IDs (for wait)'),
      role: z.string().optional().describe('Short 2-5 word role title (e.g. "Test Debugger", "Code Reviewer")'),
      prompt: z.string().optional().describe('Task prompt (for run)'),
      message: z.string().optional().describe('Follow-up prompt (for send)'),
      conversation_id: z.string().optional().describe('Antigravity conversation ID invoking this subagent'),
      conversation_title: z.string().optional().describe('Human-readable label for the invoking conversation'),
      cwd: z.string().optional().describe('Working directory for the Codex subagent'),
      model: z.string().optional().describe('Optional Codex model override'),
      reasoning_effort: z.string().optional().describe('Optional reasoning effort (low/medium/high/xhigh)'),
      sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional().describe('Sandbox mode (default workspace-write)'),
      bypass_sandbox: z.boolean().optional().describe('Use --dangerously-bypass-approvals-and-sandbox'),
      workspace: z.enum(['inherit', 'worktree', 'share', 'branch']).optional().describe('inherit (default) or isolated git worktree'),
      ephemeral: z.boolean().optional().describe('Run with --ephemeral (disables follow-up resume)'),
      wait: z.boolean().optional().describe('Wait for completion before returning (default true for run/send; set false for async parallel)'),
      timeout_sec: z.number().int().min(2).max(3600).optional().describe('Wait/execution timeout in seconds (wait max 300s)'),
      cleanup: z.boolean().optional().describe('Remove isolated git worktree after merge or kill'),
      signal: z.enum(['SIGTERM', 'SIGKILL']).optional().describe('Kill signal (default SIGTERM)'),
    },
  },
  async (args) => {
    const action = args.action;

    if (action === 'list') {
      const list = subagents.listSubagents({ conversationId: args.conversation_id || '' });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                concurrency: subagents.getConcurrency(),
                subagents: list.map((s) => ({
                  subagent_id: s.subagentId,
                  role: s.role,
                  conversation_id: s.conversationId,
                  conversation_title: s.conversationTitle,
                  status: s.status,
                  model: s.model,
                  workspace_mode: s.workspaceMode,
                  branch: s.branchName || undefined,
                  turns: s.turns?.length || 0,
                  duration_sec: s.durationSec,
                  tokens: s.tokens?.total || 0,
                  activity: s.activity,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'run') {
      if (!args.prompt) throw new Error('run 需要提供 prompt');
      const res = await subagents.launchSubagent({
        role: args.role || 'Codex Subagent',
        prompt: args.prompt,
        conversationId: args.conversation_id,
        conversationTitle: args.conversation_title,
        cwd: args.cwd,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        sandbox: args.sandbox,
        bypassSandbox: args.bypass_sandbox,
        workspace: args.workspace,
        ephemeral: args.ephemeral,
        wait: args.wait !== false,
        waitTimeoutSec: Math.min(300, Number(args.timeout_sec || 120)),
        timeoutSec: Number(args.timeout_sec || 900),
      });
      const sa = res.subagent;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: sa.status !== 'failed',
                subagent_id: sa.subagentId,
                role: sa.role,
                status: sa.status,
                waited: res.waited,
                timed_out: res.timedOut,
                model: sa.model,
                workspace_mode: sa.workspaceMode,
                branch: sa.branchName || undefined,
                session_id: sa.sessionId || undefined,
                duration_sec: sa.durationSec,
                tokens: sa.tokens?.total || 0,
                output: sa.lastResponsePreview || sa.activity,
                error: sa.error || undefined,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'send') {
      if (!args.subagent_id || !args.message) throw new Error('send 需要提供 subagent_id 和 message');
      const res = await subagents.sendFollowUp(args.subagent_id, args.message, {
        wait: args.wait !== false,
        waitTimeoutSec: Math.min(300, Number(args.timeout_sec || 120)),
        timeoutSec: Number(args.timeout_sec || 900),
      });
      const sa = res.subagent;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: sa.status !== 'failed',
                subagent_id: sa.subagentId,
                status: sa.status,
                resumed_session: res.resumedSession,
                timed_out: res.timedOut,
                turns: sa.turns?.length || 0,
                duration_sec: sa.durationSec,
                tokens: sa.tokens?.total || 0,
                output: sa.lastResponsePreview || sa.activity,
                error: sa.error || undefined,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'status') {
      if (!args.subagent_id) throw new Error('status 需要提供 subagent_id');
      const sa = subagents.readItem(args.subagent_id);
      if (!sa) throw new Error(`Subagent "${args.subagent_id}" 不存在`);
      return { content: [{ type: 'text', text: JSON.stringify(sa, null, 2) }] };
    }

    if (action === 'wait') {
      const ids = args.subagent_ids?.length ? args.subagent_ids : args.subagent_id ? [args.subagent_id] : [];
      const res = await subagents.waitForSubagents(ids, { timeoutSec: Math.min(300, Number(args.timeout_sec || 120)) });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                timed_out: res.timedOut,
                all_done: res.allDone,
                any_working: res.anyWorking,
                subagents: res.items.map((s) => ({
                  subagent_id: s.subagentId,
                  role: s.role,
                  status: s.status,
                  duration_sec: s.durationSec,
                  tokens: s.tokens?.total || 0,
                  output: s.lastResponsePreview || s.activity,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'diff') {
      if (!args.subagent_id) throw new Error('diff 需要提供 subagent_id');
      const diff = await subagents.getDiff(args.subagent_id);
      return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
    }

    if (action === 'merge') {
      if (!args.subagent_id) throw new Error('merge 需要提供 subagent_id');
      const res = await subagents.mergeWorktree(args.subagent_id, { cleanup: Boolean(args.cleanup) });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    if (action === 'kill') {
      if (!args.subagent_id) throw new Error('kill 需要提供 subagent_id');
      const res = await subagents.killSubagent(args.subagent_id, {
        signal: args.signal || 'SIGTERM',
        removeWorktree: Boolean(args.cleanup),
      });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    throw new Error(`未知 action: ${action}`);
  }
);

// 3. Main Coordinator Tool: Mirrors Antigravity native `swarm` semantics backed by local Codex CLI
server.registerTool(
  'codex_swarm',
  {
    title: 'Manage Codex Swarm',
    description:
      'Orchestrate local Codex CLI workers as a low-quota replacement for Antigravity native Swarm. Supports init, title, plan, add (single/n/sharded tasks/fork/worktree), models, model (switch model keeping session), send (resume session), post (with optional @mention wake), status, wait, diff, merge, kill, and list.',
    inputSchema: {
      action: z
        .enum(['init', 'title', 'plan', 'add', 'models', 'model', 'send', 'post', 'status', 'wait', 'diff', 'merge', 'kill', 'list'])
        .describe('Swarm operation to execute'),
      swarm_id: z.string().optional().describe('Swarm ID (optional; auto-resolved from conversation_id or latest active swarm)'),
      conversation_id: z.string().optional().describe('Antigravity conversation ID owning this swarm'),
      conversation_title: z.string().optional().describe('Human-readable label for the owning conversation'),
      workspace_cwd: z.string().optional().describe('Default working directory for workers'),
      title: z.string().optional().describe('Short swarm title (for init/title)'),
      goal: z
        .object({
          title: z.string(),
          line: z.string().optional(),
        })
        .optional()
        .describe('Overview goal (for init/plan)'),
      tasks_map: z
        .record(z.string(), z.string())
        .optional()
        .describe('Map of workerName -> short task description (for plan)'),
      threads: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            goal: z.string().optional(),
            tasks: z.array(z.string()),
          })
        )
        .optional()
        .describe('Outcome-based workstream groups (for init/plan)'),
      name: z.string().optional().describe('Worker roster name (lowercase a-z, 0-9, -, _)'),
      brief: z.string().optional().describe('Assignment brief for add (what worker owns and what done looks like)'),
      message: z.string().optional().describe('Message text for send or post'),
      n: z.number().int().min(1).max(12).optional().describe('Spawn n homogeneous workers (<name>-1..n)'),
      tasks: z.array(z.string()).optional().describe('Spawn sharded workers (<name>-1..k), one per slice'),
      fork: z.string().optional().describe('Existing worker name whose Codex session history to fork from'),
      model: z.string().optional().describe('Codex model override (e.g. gpt-6.2-sol); omit to use ~/.codex/config.toml default'),
      reasoning_effort: z.string().optional().describe('Reasoning effort override (low/medium/high/xhigh)'),
      sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional().describe('Codex sandbox mode (default workspace-write)'),
      bypass_sandbox: z.boolean().optional().describe('Use --dangerously-bypass-approvals-and-sandbox'),
      workspace: z.enum(['inherit', 'worktree', 'share', 'branch']).optional().describe('inherit (default) shares cwd; worktree/share/branch creates an isolated git worktree per worker'),
      ephemeral: z.boolean().optional().describe('Run Codex with --ephemeral (disables multi-turn resume)'),
      cwd: z.string().optional().describe('Per-worker working directory override'),
      names: z.array(z.string()).optional().describe('Filter worker names for wait'),
      since_seq: z.number().int().optional().describe('Board sequence cursor for wait/status'),
      timeout_sec: z.number().int().min(2).max(3600).optional().describe('Timeout in seconds (wait: max 120s; worker exec: default 1200s)'),
      cleanup: z.boolean().optional().describe('Remove isolated git worktree after merge or kill'),
      signal: z.enum(['SIGTERM', 'SIGKILL']).optional().describe('Kill signal (default SIGTERM)'),
      reason: z.string().optional().describe('Reason for switching worker model (for action="model")'),
      wake: z.boolean().optional().describe('For action="post": automatically wake any waiting @mentioned workers (default false)'),
    },
  },
  async (args) => {
    const action = args.action;

    if (action === 'models') {
      const catalog = listAvailableCodexModels();
      return { content: [{ type: 'text', text: JSON.stringify(catalog, null, 2) }] };
    }

    if (action === 'list') {
      const { swarms, byConversation } = store.listSwarms();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                concurrency: runner.getConcurrency(),
                conversations: byConversation.length,
                swarms: swarms.map((s) => ({
                  swarm_id: s.swarmId,
                  title: s.title,
                  conversation_id: s.conversationId,
                  conversation_title: s.conversationTitle,
                  status: s.status,
                  counts: s.counts,
                  tokens: s.tokens.total,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'init') {
      const meta = store.createOrGetSwarm({
        swarmId: args.swarm_id,
        title: args.title,
        conversationId: args.conversation_id,
        conversationTitle: args.conversation_title,
        workspaceCwd: args.workspace_cwd || args.cwd,
        goal: args.goal,
        threads: args.threads,
      });
      store.appendBoardPost(meta.swarmId, {
        agent: 'coordinator',
        kind: 'system',
        text: `已初始化 Codex Swarm「${meta.title}」${meta.workspaceCwd ? `（工作区：${meta.workspaceCwd}）` : ''}`,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, swarm_id: meta.swarmId, title: meta.title, conversation_id: meta.conversationId, workspace_cwd: meta.workspaceCwd }, null, 2),
          },
        ],
      };
    }

    // Resolve or auto-create swarm for other actions
    let swarmId = store.resolveSwarmId({ swarmId: args.swarm_id, conversationId: args.conversation_id });
    if (!swarmId && (action === 'add' || action === 'title' || action === 'plan' || action === 'post')) {
      const created = store.createOrGetSwarm({
        swarmId: args.swarm_id,
        title: args.title,
        conversationId: args.conversation_id,
        conversationTitle: args.conversation_title,
        workspaceCwd: args.workspace_cwd || args.cwd,
      });
      swarmId = created.swarmId;
    }
    if (!swarmId) {
      throw new Error('当前没有活跃的 Codex Swarm，请先调用 codex_swarm(action="init", ...)');
    }

    if (action === 'title') {
      const updated = store.updateMeta(swarmId, { title: args.title || 'Codex Swarm' });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, swarm_id: swarmId, title: updated.title }) }] };
    }

    if (action === 'plan') {
      const plan = store.updatePlan(swarmId, {
        goal: args.goal,
        tasks: args.tasks_map,
        threads: args.threads,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, swarm_id: swarmId, plan }, null, 2) }] };
    }

    if (action === 'model') {
      if (!args.name || !args.model) throw new Error('model 需要提供 name 和 model');
      const res = await runner.switchWorkerModel(swarmId, args.name, {
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        reason: args.reason || '',
        resumeMessage: args.message || '',
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ...res, swarm_id: swarmId }, null, 2) }] };
    }

    if (action === 'post') {
      if (!args.message) throw new Error('post 需要提供 message');
      const members = store.readMembers(swarmId);
      const mentions = [...args.message.matchAll(/@([a-zA-Z0-9_-]+)/g)].map((m) => m[1].toLowerCase());
      const targets = args.wake
        ? mentions.filter((m) => members[m] && members[m].role !== 'coordinator' && members[m].status !== 'killed')
        : [];
      if (targets.length > 0) {
        const woken = [];
        for (const w of targets) {
          try {
            await runner.sendToWorker(swarmId, w, args.message, { sender: 'coordinator', timeoutSec: args.timeout_sec });
            woken.push(w);
          } catch {
            // busy worker ignored
          }
        }
        if (woken.length > 0) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, swarm_id: swarmId, woken }, null, 2) }] };
        }
      }
      const post = store.appendBoardPost(swarmId, {
        agent: 'coordinator',
        kind: 'post',
        text: args.message,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, swarm_id: swarmId, post }, null, 2) }] };
    }

    if (action === 'add') {
      if (!args.name || !args.brief) throw new Error('add 需要提供 name 和 brief');
      const baseName = sanitizeName(args.name);
      const spawned = [];

      if (Array.isArray(args.tasks) && args.tasks.length > 0) {
        for (let i = 0; i < args.tasks.length; i++) {
          const wName = `${baseName}-${i + 1}`;
          const sliceBrief = `${args.brief}\n\nAssigned slice (${i + 1}/${args.tasks.length}):\n${args.tasks[i]}`;
          const res = await runner.spawnWorker(swarmId, {
            name: wName,
            brief: sliceBrief,
            taskSummary: args.tasks[i],
            model: args.model,
            reasoningEffort: args.reasoning_effort,
            sandbox: args.sandbox,
            bypassSandbox: args.bypass_sandbox,
            workspace: args.workspace,
            ephemeral: args.ephemeral,
            forkFrom: args.fork,
            cwd: args.cwd || args.workspace_cwd,
            timeoutSec: args.timeout_sec,
          });
          spawned.push(res);
        }
      } else if (args.n && args.n > 1) {
        for (let i = 0; i < args.n; i++) {
          const wName = `${baseName}-${i + 1}`;
          const res = await runner.spawnWorker(swarmId, {
            name: wName,
            brief: args.brief,
            model: args.model,
            reasoningEffort: args.reasoning_effort,
            sandbox: args.sandbox,
            bypassSandbox: args.bypass_sandbox,
            workspace: args.workspace,
            ephemeral: args.ephemeral,
            forkFrom: args.fork,
            cwd: args.cwd || args.workspace_cwd,
            timeoutSec: args.timeout_sec,
          });
          spawned.push(res);
        }
      } else {
        const res = await runner.spawnWorker(swarmId, {
          name: baseName,
          brief: args.brief,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          sandbox: args.sandbox,
          bypassSandbox: args.bypass_sandbox,
          workspace: args.workspace,
          ephemeral: args.ephemeral,
          forkFrom: args.fork,
          cwd: args.cwd || args.workspace_cwd,
          timeoutSec: args.timeout_sec,
        });
        spawned.push(res);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, swarm_id: swarmId, spawned, concurrency: runner.getConcurrency() }, null, 2),
          },
        ],
      };
    }

    if (action === 'send') {
      if (!args.name || !args.message) throw new Error('send 需要提供 name 和 message');
      const res = await runner.sendToWorker(swarmId, args.name, args.message, {
        sender: 'coordinator',
        timeoutSec: args.timeout_sec,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ...res, swarm_id: swarmId }, null, 2) }] };
    }

    if (action === 'status') {
      const detail = store.getSwarmDetail(swarmId);
      const since = Number(args.since_seq || 0);
      const recentBoard = detail.board.filter((p) => p.seq > since).slice(-20);
      const { quota } = await telemetry.getQuota({ force: false });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                swarm_id: swarmId,
                title: detail.summary.title,
                counts: detail.summary.counts,
                concurrency: runner.getConcurrency(),
                board_head_seq: detail.board.length ? detail.board[detail.board.length - 1].seq : 0,
                codex_quota: quota?.primary
                  ? {
                      remaining_percent: quota.primary.remainingPercent,
                      used_percent: quota.primary.usedPercent,
                      plan: quota.planType,
                    }
                  : null,
                members: Object.values(detail.members)
                  .filter((m) => m.role !== 'coordinator')
                  .map((m) => ({
                    name: m.name,
                    status: m.status,
                    model: m.model,
                    workspace_mode: m.workspaceMode,
                    branch: m.branchName || undefined,
                    activity: m.activity,
                    duration_sec: m.durationSec,
                    tokens: m.tokens?.total || 0,
                    session_id: m.sessionId || undefined,
                    error: m.error || undefined,
                  })),
                recent_posts: recentBoard.map((p) => ({ seq: p.seq, agent: p.agent, kind: p.kind, text: p.text.slice(0, 800) })),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'wait') {
      const res = await runner.waitForUpdate(swarmId, {
        names: args.names || [],
        sinceSeq: Number(args.since_seq || 0),
        timeoutSec: Math.min(120, Number(args.timeout_sec || 30)),
      });
      const members = store.readMembers(swarmId);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                swarm_id: swarmId,
                timed_out: res.timedOut,
                any_working: res.anyWorking,
                new_posts: res.newPosts.map((p) => ({ seq: p.seq, agent: p.agent, kind: p.kind, text: p.text })),
                workers: Object.values(members)
                  .filter((m) => m.role !== 'coordinator')
                  .map((m) => ({ name: m.name, status: m.status, activity: m.activity, duration_sec: m.durationSec })),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'diff') {
      if (!args.name) throw new Error('diff 需要提供 name');
      const diff = await runner.getWorkerDiff(swarmId, args.name);
      return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
    }

    if (action === 'merge') {
      if (!args.name) throw new Error('merge 需要提供 name');
      const res = await runner.mergeWorkerWorktree(swarmId, args.name, { cleanup: Boolean(args.cleanup) });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    if (action === 'kill') {
      if (!args.name) throw new Error('kill 需要提供 name');
      const res = await runner.killWorker(swarmId, args.name, {
        signal: args.signal || 'SIGTERM',
        removeWorktree: Boolean(args.cleanup),
      });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    throw new Error(`未知 action: ${action}`);
  }
);

// 4. App-only Tools (hidden from Gemini model; called exclusively by the MCP App UI)
const APP_ONLY = { ui: { visibility: ['app'] } };

function appJsonResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

server.registerTool(
  'app_get_dashboard',
  {
    title: 'Get Dashboard Snapshot',
    inputSchema: {
      swarm_id: z.string().optional(),
      subagent_id: z.string().optional(),
      refresh_quota: z.boolean().optional(),
    },
    _meta: APP_ONLY,
  },
  async (args = {}) => {
    const payload = await buildDashboardPayload({
      swarmId: args.swarm_id || '',
      subagentId: args.subagent_id || '',
      refreshQuota: Boolean(args.refresh_quota),
    });
    return appJsonResult(payload);
  }
);

server.registerTool(
  'app_subagent_action',
  {
    title: 'Control or Inspect Standalone Subagent',
    inputSchema: {
      subagent_id: z.string(),
      op: z.enum(['send', 'kill', 'merge', 'delete', 'output', 'log', 'diff']),
      message: z.string().optional(),
      signal: z.enum(['SIGTERM', 'SIGKILL']).optional(),
      cleanup: z.boolean().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ subagent_id, op, message, signal, cleanup }) => {
    if (op === 'send') {
      if (!message?.trim()) throw new Error('消息不能为空');
      const res = await subagents.sendFollowUp(subagent_id, message.trim(), { wait: false });
      return appJsonResult({ ok: true, resumedSession: res.resumedSession, subagent: res.subagent });
    }
    if (op === 'kill') {
      return appJsonResult(await subagents.killSubagent(subagent_id, { signal: signal || 'SIGTERM', removeWorktree: Boolean(cleanup) }));
    }
    if (op === 'merge') {
      return appJsonResult(await subagents.mergeWorktree(subagent_id, { cleanup: Boolean(cleanup) }));
    }
    if (op === 'delete') {
      return appJsonResult(subagents.deleteSubagent(subagent_id));
    }
    if (op === 'output') {
      return appJsonResult({ mode: 'output', ...subagents.readOutput(subagent_id) });
    }
    if (op === 'log') {
      return appJsonResult({ mode: 'log', ...subagents.readLog(subagent_id) });
    }
    return appJsonResult({ mode: 'diff', ...(await subagents.getDiff(subagent_id)) });
  }
);

server.registerTool(
  'app_post_message',
  {
    title: 'Post to Swarm Board',
    inputSchema: {
      swarm_id: z.string(),
      message: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ swarm_id, message }) => {
    const text = String(message || '').trim();
    if (!text) throw new Error('消息不能为空');
    const members = store.readMembers(swarm_id);
    const mentions = [...text.matchAll(/@([a-zA-Z0-9_-]+)/g)].map((m) => m[1].toLowerCase());
    const targetWorkers = mentions.filter((m) => members[m] && members[m].role !== 'coordinator' && members[m].status !== 'killed');

    if (targetWorkers.length > 0) {
      const woken = [];
      for (const w of targetWorkers) {
        try {
          await runner.sendToWorker(swarm_id, w, text, { sender: 'user' });
          woken.push(w);
        } catch {
          // If already running, still record post below
        }
      }
      if (woken.length > 0) {
        return appJsonResult({ ok: true, woken });
      }
    }

    const post = store.appendBoardPost(swarm_id, { agent: 'user', kind: 'user', text });
    return appJsonResult({ ok: true, post });
  }
);

server.registerTool(
  'app_kill_worker',
  {
    title: 'Kill Worker or Unmanaged Process',
    inputSchema: {
      swarm_id: z.string().optional(),
      name: z.string().optional(),
      pid: z.number().int().optional(),
      signal: z.enum(['SIGTERM', 'SIGKILL']).optional(),
      cleanup: z.boolean().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ swarm_id, name, pid, signal, cleanup }) => {
    if (swarm_id && name) {
      const res = await runner.killWorker(swarm_id, name, {
        signal: signal || 'SIGTERM',
        removeWorktree: Boolean(cleanup),
      });
      return appJsonResult(res);
    }
    if (pid) {
      const res = telemetry.killUnmanagedPid(pid, runner.getActiveManagedPids());
      return appJsonResult(res);
    }
    throw new Error('需要提供 swarm_id+name 或 pid');
  }
);

server.registerTool(
  'app_get_worker_inspector',
  {
    title: 'Inspect Worker Output, Log, and Diff',
    inputSchema: {
      swarm_id: z.string(),
      name: z.string(),
      mode: z.enum(['output', 'log', 'diff']),
    },
    _meta: APP_ONLY,
  },
  async ({ swarm_id, name, mode }) => {
    const cleanName = sanitizeName(name);
    if (mode === 'output') {
      const data = store.readWorkerOutput(swarm_id, cleanName);
      return appJsonResult({ mode, name: cleanName, ...data });
    }
    if (mode === 'log') {
      const data = store.readWorkerLog(swarm_id, cleanName);
      return appJsonResult({ mode, name: cleanName, ...data });
    }
    const diff = await runner.getWorkerDiff(swarm_id, cleanName);
    return appJsonResult({ mode, name: cleanName, ...diff });
  }
);

server.registerTool(
  'app_merge_worker',
  {
    title: 'Merge Worker Worktree',
    inputSchema: {
      swarm_id: z.string(),
      name: z.string(),
      cleanup: z.boolean().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ swarm_id, name, cleanup }) => {
    const res = await runner.mergeWorkerWorktree(swarm_id, name, { cleanup: Boolean(cleanup) });
    return appJsonResult(res);
  }
);

server.registerTool(
  'app_manage_swarm',
  {
    title: 'Archive or Delete Swarm',
    inputSchema: {
      swarm_id: z.string(),
      op: z.enum(['archive', 'delete']),
    },
    _meta: APP_ONLY,
  },
  async ({ swarm_id, op }) => {
    if (op === 'archive') {
      const meta = store.archiveSwarm(swarm_id);
      return appJsonResult({ ok: true, meta });
    }
    const res = store.deleteSwarm(swarm_id);
    return appJsonResult(res);
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
