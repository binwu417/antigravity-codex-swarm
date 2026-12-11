import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

export function extractMentions(text) {
  const str = String(text || '');
  const found = new Set();
  const re = /(?:^|[\s([{"'`])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})\b/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    found.add(m[1].toLowerCase());
  }
  return [...found];
}

export function sanitizeName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

export function makeSwarmId(title = '') {
  const slug = sanitizeName(title).slice(0, 14) || 'swarm';
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${slug}-${ts}-${rand}`;
}

export function createSwarmStore({ dataDir }) {
  const swarmsRoot = join(dataDir, 'swarms');
  mkdirSync(swarmsRoot, { recursive: true });

  function swarmDir(swarmId) {
    return join(swarmsRoot, swarmId);
  }

  function ensureSwarmDir(swarmId) {
    const dir = swarmDir(swarmId);
    mkdirSync(join(dir, 'outputs'), { recursive: true });
    mkdirSync(join(dir, 'logs'), { recursive: true });
    return dir;
  }

  function readJson(filePath, fallback) {
    try {
      if (!existsSync(filePath)) return fallback;
      return JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      return fallback;
    }
  }

  function writeJson(filePath, data) {
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  }

  function readBoard(swarmId) {
    const p = join(swarmDir(swarmId), 'board.jsonl');
    if (!existsSync(p)) return [];
    const lines = readFileSync(p, 'utf8').split('\n');
    const posts = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        posts.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }
    return posts;
  }

  function readMeta(swarmId) {
    return readJson(join(swarmDir(swarmId), 'meta.json'), null);
  }

  function readMembers(swarmId) {
    return readJson(join(swarmDir(swarmId), 'members.json'), {});
  }

  function readPlan(swarmId) {
    return readJson(join(swarmDir(swarmId), 'plan.json'), null);
  }

  function listSwarmIds() {
    if (!existsSync(swarmsRoot)) return [];
    try {
      return readdirSync(swarmsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(swarmsRoot, d.name, 'meta.json')))
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  function createOrGetSwarm({
    swarmId,
    title,
    conversationId,
    conversationTitle,
    workspaceCwd,
    goal,
    threads,
  } = {}) {
    const now = Date.now();
    const convId = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    const cwd = String(workspaceCwd || '').trim();

    let id = swarmId ? String(swarmId).trim() : '';
    if (id && !readMeta(id)) {
      // Allow explicit custom swarmId if valid
      id = sanitizeName(id) || makeSwarmId(title);
    }

    // If no explicit swarmId, look for an existing active swarm bound to this conversationId
    if (!id && convId) {
      for (const existingId of listSwarmIds()) {
        const m = readMeta(existingId);
        if (m && m.conversationId === convId && m.status !== 'archived') {
          id = existingId;
          break;
        }
      }
    }

    if (!id) {
      id = makeSwarmId(title || (cwd ? basename(cwd) : 'codex-swarm'));
    }

    const dir = ensureSwarmDir(id);
    const existing = readMeta(id);
    const meta = {
      swarmId: id,
      title: title || existing?.title || (cwd ? `${basename(cwd)} Swarm` : 'Codex Swarm'),
      conversationId: convId || existing?.conversationId || 'standalone',
      conversationTitle:
        conversationTitle ||
        existing?.conversationTitle ||
        (cwd ? basename(cwd) : convId ? `对话 ${convId.slice(0, 8)}` : '默认对话'),
      workspaceCwd: cwd || existing?.workspaceCwd || '',
      status: existing?.status === 'archived' ? 'active' : existing?.status || 'active',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    writeJson(join(dir, 'meta.json'), meta);

    if (!existsSync(join(dir, 'members.json'))) {
      writeJson(join(dir, 'members.json'), {
        coordinator: {
          name: 'coordinator',
          role: 'coordinator',
          model: 'Gemini (Antigravity)',
          status: 'waiting',
          workspaceMode: 'inherit',
          cwd: meta.workspaceCwd,
          startedAt: now,
          updatedAt: now,
          runCount: 0,
          tokens: { input: 0, cached: 0, output: 0, reasoning: 0, total: 0 },
        },
      });
    }

    if (goal || threads) {
      updatePlan(id, { goal, threads });
    }

    return meta;
  }

  function resolveSwarmId({ swarmId, conversationId } = {}) {
    if (swarmId && readMeta(swarmId)) return swarmId;
    const convId = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    const candidates = listSwarmIds()
      .map((id) => readMeta(id))
      .filter(Boolean)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    if (convId) {
      const match = candidates.find((m) => m.conversationId === convId && m.status !== 'archived');
      if (match) return match.swarmId;
    }
    const active = candidates.find((m) => m.status !== 'archived');
    return active?.swarmId || candidates[0]?.swarmId || null;
  }

  function updateMeta(swarmId, patch) {
    const existing = readMeta(swarmId);
    if (!existing) throw new Error(`Swarm "${swarmId}" 不存在`);
    const next = { ...existing, ...patch, updatedAt: Date.now() };
    writeJson(join(swarmDir(swarmId), 'meta.json'), next);
    return next;
  }

  function upsertMember(swarmId, name, patch) {
    ensureSwarmDir(swarmId);
    const members = readMembers(swarmId);
    const prev = members[name] || {
      name,
      role: 'worker',
      model: '',
      reasoningEffort: '',
      sandbox: 'workspace-write',
      workspaceMode: 'inherit',
      cwd: '',
      worktreePath: '',
      branchName: '',
      pid: null,
      sessionId: '',
      status: 'waiting',
      activity: '',
      brief: '',
      taskSummary: '',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      endedAt: null,
      durationSec: 0,
      outputFile: '',
      logFile: '',
      lastOutputPreview: '',
      runCount: 0,
      tokens: { input: 0, cached: 0, output: 0, reasoning: 0, total: 0 },
      error: '',
    };
    const next = {
      ...prev,
      ...patch,
      tokens: patch?.tokens ? { ...prev.tokens, ...patch.tokens } : prev.tokens,
      updatedAt: Date.now(),
    };
    members[name] = next;
    writeJson(join(swarmDir(swarmId), 'members.json'), members);
    const meta = readMeta(swarmId);
    if (meta) {
      writeJson(join(swarmDir(swarmId), 'meta.json'), { ...meta, updatedAt: Date.now() });
    }
    return next;
  }

  function appendBoardPost(swarmId, { agent, text, kind = 'post', meta = null }) {
    ensureSwarmDir(swarmId);
    const boardPath = join(swarmDir(swarmId), 'board.jsonl');
    const existing = readBoard(swarmId);
    const seq = existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;
    const post = {
      seq,
      ts: Date.now(),
      agent: String(agent || 'coordinator'),
      kind,
      mentions: extractMentions(text),
      text: String(text || ''),
      ...(meta ? { meta } : {}),
    };
    appendFileSync(boardPath, `${JSON.stringify(post)}\n`, 'utf8');
    const swarmMeta = readMeta(swarmId);
    if (swarmMeta) {
      writeJson(join(swarmDir(swarmId), 'meta.json'), { ...swarmMeta, updatedAt: post.ts });
    }
    return post;
  }

  function updatePlan(swarmId, { goal, tasks, threads } = {}) {
    ensureSwarmDir(swarmId);
    const prev = readPlan(swarmId) || {
      goal: { title: '', line: '' },
      tasks: {},
      threads: [],
      updatedAt: 0,
    };
    const next = {
      goal: goal ? { title: String(goal.title || ''), line: String(goal.line || '') } : prev.goal,
      tasks: tasks ? { ...prev.tasks, ...tasks } : prev.tasks,
      threads: Array.isArray(threads) ? threads : prev.threads,
      updatedAt: Date.now(),
    };
    writeJson(join(swarmDir(swarmId), 'plan.json'), next);
    return next;
  }

  function appendWorkerLog(swarmId, workerName, line) {
    ensureSwarmDir(swarmId);
    const logPath = join(swarmDir(swarmId), 'logs', `${workerName}.log`);
    appendFileSync(logPath, `${line}\n`, 'utf8');
    return logPath;
  }

  function readWorkerLog(swarmId, workerName, maxChars = 32_000) {
    const logPath = join(swarmDir(swarmId), 'logs', `${workerName}.log`);
    if (!existsSync(logPath)) return { exists: false, content: '', truncated: false };
    const raw = readFileSync(logPath, 'utf8');
    return {
      exists: true,
      truncated: raw.length > maxChars,
      content: raw.length > maxChars ? raw.slice(-maxChars) : raw,
    };
  }

  function readWorkerOutput(swarmId, workerName, maxChars = 48_000) {
    const members = readMembers(swarmId);
    const m = members[workerName];
    const outPath = m?.outputFile || join(swarmDir(swarmId), 'outputs', `${workerName}.md`);
    if (!existsSync(outPath)) return { exists: false, content: '', truncated: false };
    const raw = readFileSync(outPath, 'utf8');
    return {
      exists: true,
      path: outPath,
      truncated: raw.length > maxChars,
      content: raw.length > maxChars ? raw.slice(-maxChars) : raw,
    };
  }

  function buildGraph(members, board) {
    const nodeNames = Object.keys(members);
    const edgeMap = new Map();
    const postCounts = {};
    for (const p of board) {
      postCounts[p.agent] = (postCounts[p.agent] || 0) + 1;
      for (const target of p.mentions || []) {
        if (target === 'all') {
          for (const n of nodeNames) {
            if (n !== p.agent) {
              const k = `${p.agent}->${n}:all`;
              edgeMap.set(k, { from: p.agent, to: n, viaAll: true, count: (edgeMap.get(k)?.count || 0) + 1 });
            }
          }
        } else if (members[target] && target !== p.agent) {
          const k = `${p.agent}->${target}:direct`;
          edgeMap.set(k, { from: p.agent, to: target, viaAll: false, count: (edgeMap.get(k)?.count || 0) + 1 });
        }
      }
    }
    return {
      nodes: nodeNames.map((n) => ({
        name: n,
        role: members[n].role,
        status: members[n].status,
        model: members[n].model,
        posts: postCounts[n] || 0,
      })),
      edges: [...edgeMap.values()],
    };
  }

  function summarizeSwarm(swarmId) {
    const meta = readMeta(swarmId);
    if (!meta) return null;
    const members = readMembers(swarmId);
    const board = readBoard(swarmId);
    const plan = readPlan(swarmId);
    const workers = Object.values(members).filter((m) => m.role !== 'coordinator');

    const counts = {
      total: workers.length,
      working: workers.filter((w) => w.status === 'working' || w.status === 'queued').length,
      waiting: workers.filter((w) => w.status === 'waiting' || w.status === 'done').length,
      failed: workers.filter((w) => w.status === 'failed').length,
      killed: workers.filter((w) => w.status === 'killed').length,
    };

    const tokens = workers.reduce(
      (acc, w) => {
        acc.input += Number(w.tokens?.input || 0);
        acc.cached += Number(w.tokens?.cached || 0);
        acc.output += Number(w.tokens?.output || 0);
        acc.reasoning += Number(w.tokens?.reasoning || 0);
        acc.total += Number(w.tokens?.total || 0);
        return acc;
      },
      { input: 0, cached: 0, output: 0, reasoning: 0, total: 0 }
    );

    const lastPost = board.length ? board[board.length - 1] : null;
    return {
      ...meta,
      goal: plan?.goal || null,
      counts,
      tokens,
      boardCount: board.length,
      lastPostPreview: lastPost ? `${lastPost.agent}: ${lastPost.text.replace(/\s+/g, ' ').slice(0, 120)}` : '',
      lastPostAt: lastPost?.ts || meta.updatedAt,
      workersPreview: workers.map((w) => ({
        name: w.name,
        status: w.status,
        model: w.model,
        activity: w.activity || w.taskSummary || '',
        workspaceMode: w.workspaceMode,
        durationSec: w.durationSec,
      })),
    };
  }

  function listSwarms() {
    const summaries = listSwarmIds()
      .map((id) => summarizeSwarm(id))
      .filter(Boolean)
      .sort((a, b) => {
        if (a.counts.working > 0 && b.counts.working === 0) return -1;
        if (b.counts.working > 0 && a.counts.working === 0) return 1;
        if (a.status !== 'archived' && b.status === 'archived') return -1;
        if (b.status !== 'archived' && a.status === 'archived') return 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

    // Group by Antigravity conversation
    const byConvMap = new Map();
    for (const s of summaries) {
      const key = s.conversationId || 'standalone';
      if (!byConvMap.has(key)) {
        byConvMap.set(key, {
          conversationId: key,
          conversationTitle: s.conversationTitle || (key === 'standalone' ? '默认对话' : `对话 ${key.slice(0, 8)}`),
          workspaceCwd: s.workspaceCwd,
          workingWorkers: 0,
          totalWorkers: 0,
          totalTokens: 0,
          updatedAt: s.updatedAt,
          swarms: [],
        });
      }
      const g = byConvMap.get(key);
      g.swarms.push(s);
      g.workingWorkers += s.counts.working;
      g.totalWorkers += s.counts.total;
      g.totalTokens += s.tokens.total;
      g.updatedAt = Math.max(g.updatedAt, s.updatedAt || 0);
    }

    return {
      swarms: summaries,
      byConversation: [...byConvMap.values()].sort((a, b) => {
        if (a.workingWorkers > 0 && b.workingWorkers === 0) return -1;
        if (b.workingWorkers > 0 && a.workingWorkers === 0) return 1;
        return b.updatedAt - a.updatedAt;
      }),
    };
  }

  function getSwarmDetail(swarmId) {
    const summary = summarizeSwarm(swarmId);
    if (!summary) return null;
    const members = readMembers(swarmId);
    const board = readBoard(swarmId);
    const plan = readPlan(swarmId);
    const graph = buildGraph(members, board);
    return {
      summary,
      members,
      board: board.slice(-200),
      boardTotal: board.length,
      plan,
      graph,
      raw: {
        membersJson: JSON.stringify(members, null, 2),
        planJson: JSON.stringify(plan || {}, null, 2),
        boardTail: board
          .slice(-60)
          .map((p) => JSON.stringify(p))
          .join('\n'),
      },
    };
  }

  function archiveSwarm(swarmId) {
    return updateMeta(swarmId, { status: 'archived' });
  }

  function deleteSwarm(swarmId) {
    const dir = swarmDir(swarmId);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    return { ok: true, swarmId };
  }

  return {
    swarmDir,
    ensureSwarmDir,
    readMeta,
    readMembers,
    readBoard,
    readPlan,
    createOrGetSwarm,
    resolveSwarmId,
    updateMeta,
    upsertMember,
    appendBoardPost,
    updatePlan,
    appendWorkerLog,
    readWorkerLog,
    readWorkerOutput,
    summarizeSwarm,
    listSwarms,
    getSwarmDetail,
    archiveSwarm,
    deleteSwarm,
  };
}
