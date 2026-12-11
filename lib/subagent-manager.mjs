import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { resolveCodexBinary } from './codex-runner.mjs';
import { sanitizeName } from './swarm-store.mjs';

const execFileAsync = promisify(execFile);

function readCodexDefaults() {
  const cfgPath = join(homedir(), '.codex', 'config.toml');
  const out = { model: '', reasoningEffort: '' };
  try {
    if (!existsSync(cfgPath)) return out;
    const top = readFileSync(cfgPath, 'utf8').split(/^\s*\[/m)[0] || '';
    const m = top.match(/^\s*model\s*=\s*"([^"]+)"/m);
    const r = top.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
    if (m) out.model = m[1];
    if (r) out.reasoningEffort = r[1];
  } catch {
    // ignore
  }
  return out;
}

function isPidAlive(pid) {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function getGitRoot(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      timeout: 3000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function summarizeActivity(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const t = String(ev.type || '');
  const item = ev.item || ev.payload || {};
  const itemType = String(item.type || '');
  if (t === 'turn.started') return '模型推理中…';
  if (t === 'item.started' || t === 'item.updated' || t === 'item.completed') {
    if (itemType === 'command_execution' || itemType === 'shell_call') {
      const cmd = String(item.command || item.cmd || '').replace(/\s+/g, ' ').trim();
      return cmd ? `执行: ${cmd.slice(0, 72)}` : '执行终端命令…';
    }
    if (itemType === 'file_change' || itemType === 'patch') {
      const paths = Array.isArray(item.changes) ? item.changes.map((c) => c.path).join(', ') : item.path || '';
      return paths ? `修改文件: ${String(paths).slice(0, 72)}` : '修改文件中…';
    }
    if (itemType === 'mcp_tool_call' || itemType === 'tool_call') {
      return `调用工具: ${item.name || item.tool || 'tool'}`;
    }
    if (itemType === 'reasoning') {
      const txt = String(item.text || '').replace(/\s+/g, ' ').trim();
      return txt ? `思考: ${txt.slice(0, 68)}` : '深度思考中…';
    }
    if (itemType === 'agent_message') return '整理答复中…';
  }
  return '';
}

function extractUsage(ev) {
  const u = ev?.usage || ev?.payload?.info?.last_token_usage || ev?.payload?.usage;
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.input_tokens || 0);
  const cached = Number(u.cached_input_tokens || 0);
  const output = Number(u.output_tokens || 0);
  const reasoning = Number(u.reasoning_output_tokens || 0);
  const total = Number(u.total_tokens || input + output);
  if (!input && !output && !total) return null;
  return { input, cached, output, reasoning, total };
}

function makeSubagentId(role = '') {
  const slug = sanitizeName(role).slice(0, 14) || 'subagent';
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `sa-${slug}-${ts}-${rand}`;
}

export function createSubagentManager({ dataDir, maxConcurrent = 4 }) {
  const rootDir = join(dataDir, 'subagents');
  const worktreesRoot = join(dataDir, 'subagent-worktrees');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);

  const runningProcs = new Map(); // subagentId -> { child, killedByUser, timeoutTimer }
  const queue = [];

  function itemDir(id) {
    return join(rootDir, id);
  }
  function metaPath(id) {
    return join(itemDir(id), 'meta.json');
  }
  function logPath(id) {
    return join(itemDir(id), 'run.log');
  }
  function outPath(id) {
    return join(itemDir(id), 'last_output.md');
  }

  function readItem(id) {
    try {
      const p = metaPath(id);
      if (!existsSync(p)) return null;
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  function writeItem(id, obj) {
    mkdirSync(itemDir(id), { recursive: true });
    writeFileSync(metaPath(id), JSON.stringify(obj, null, 2), 'utf8');
    return obj;
  }

  function patchItem(id, patch) {
    const prev = readItem(id);
    if (!prev) return null;
    const next = {
      ...prev,
      ...patch,
      tokens: patch?.tokens ? { ...prev.tokens, ...patch.tokens } : prev.tokens,
      updatedAt: Date.now(),
    };
    return writeItem(id, next);
  }

  function appendLog(id, line) {
    mkdirSync(itemDir(id), { recursive: true });
    appendFileSync(logPath(id), `${line}\n`, 'utf8');
  }

  function listAllIds() {
    if (!existsSync(rootDir)) return [];
    try {
      return readdirSync(rootDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(metaPath(d.name)))
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  function reconcileStale() {
    for (const id of listAllIds()) {
      const item = readItem(id);
      if (!item) continue;
      if ((item.status === 'working' || item.status === 'queued') && !runningProcs.has(id)) {
        if (!isPidAlive(item.pid)) {
          patchItem(id, {
            pid: null,
            status: item.sessionId ? 'done' : 'stopped',
            activity: '服务重启后已停止',
          });
        }
      }
    }
  }
  reconcileStale();

  async function ensureWorktree(id, role, baseCwd) {
    const gitRoot = await getGitRoot(baseCwd);
    if (!gitRoot) {
      return { effectiveCwd: baseCwd || homedir(), worktreePath: '', branchName: '', note: '非 Git 仓库，已回退为 inherit' };
    }
    const shortId = id.slice(-8);
    const safeRole = sanitizeName(role) || 'subagent';
    const branchName = `codex-subagent/${shortId}/${safeRole}`;
    const wtPath = join(worktreesRoot, id);
    if (existsSync(wtPath)) {
      return { effectiveCwd: wtPath, worktreePath: wtPath, branchName, note: '' };
    }
    try {
      await execFileAsync('git', ['worktree', 'add', '-b', branchName, wtPath, 'HEAD'], {
        cwd: gitRoot,
        timeout: 15_000,
      });
      return { effectiveCwd: wtPath, worktreePath: wtPath, branchName, note: '' };
    } catch (err) {
      return {
        effectiveCwd: baseCwd,
        worktreePath: '',
        branchName: '',
        note: `创建 Worktree 失败（${err?.message?.slice(0, 80) || 'unknown'}），已回退为 inherit`,
      };
    }
  }

  function pumpQueue() {
    while (runningProcs.size < maxConcurrent && queue.length > 0) {
      const job = queue.shift();
      if (job) void startJob(job);
    }
  }

  async function startJob(job) {
    const {
      subagentId,
      mode, // 'exec' | 'resume'
      prompt,
      cwd,
      model,
      reasoningEffort,
      sandbox,
      ephemeral,
      bypassSandbox,
      sessionId,
      timeoutSec,
    } = job;

    const codexBin = resolveCodexBinary();
    const outputFile = outPath(subagentId);
    const startedAt = Date.now();

    const args = [];
    if (mode === 'resume' && sessionId) {
      args.push('exec', 'resume', '--json', '--skip-git-repo-check', '-o', outputFile);
      if (model) args.push('-m', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (bypassSandbox) args.push('--dangerously-bypass-approvals-and-sandbox');
      if (ephemeral) args.push('--ephemeral');
      args.push(sessionId, '-');
    } else {
      args.push('exec', '--json', '--skip-git-repo-check', '-o', outputFile);
      if (cwd) args.push('-C', cwd);
      if (model) args.push('-m', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (bypassSandbox) args.push('--dangerously-bypass-approvals-and-sandbox');
      else if (sandbox) args.push('-s', sandbox);
      if (ephemeral) args.push('--ephemeral');
      args.push('-');
    }

    const child = spawn(codexBin, args, {
      cwd: cwd && existsSync(cwd) ? cwd : homedir(),
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const cur = readItem(subagentId);
    const turnNum = (cur?.turns?.length || 0) + 1;
    const turns = [...(cur?.turns || []), { seq: turnNum, ts: startedAt, prompt, response: '', durationSec: 0, tokens: 0, status: 'working' }];

    patchItem(subagentId, {
      pid: child.pid || null,
      status: 'working',
      activity: mode === 'resume' ? '恢复会话执行中…' : '启动 Codex Subagent 中…',
      lastRunStartedAt: startedAt,
      endedAt: null,
      error: '',
      turns,
    });

    appendLog(
      subagentId,
      `=== [${new Date(startedAt).toISOString()}] TURN #${turnNum} (${mode}) PID=${child.pid} CWD=${cwd} ===`
    );

    const rec = { child, killedByUser: false, timeoutTimer: null };
    runningProcs.set(subagentId, rec);
    emitter.emit('change', { subagentId, type: 'started' });

    try {
      child.stdin.write(prompt);
      child.stdin.end();
    } catch {
      // ignore
    }

    const maxSec = Math.max(30, Math.min(3600, Number(timeoutSec || 900)));
    rec.timeoutTimer = setTimeout(() => {
      if (runningProcs.get(subagentId)?.child === child) {
        appendLog(subagentId, `[TIMEOUT] Exceeded ${maxSec}s, sending SIGTERM`);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }, maxSec * 1000);
    rec.timeoutTimer.unref?.();

    let stdoutBuf = '';
    let stderrTail = '';
    let capturedSessionId = sessionId || cur?.sessionId || '';
    let lastAgentText = '';
    let turnTokens = 0;
    const aggTokens = {
      input: Number(cur?.tokens?.input || 0),
      cached: Number(cur?.tokens?.cached || 0),
      output: Number(cur?.tokens?.output || 0),
      reasoning: Number(cur?.tokens?.reasoning || 0),
      total: Number(cur?.tokens?.total || 0),
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed[0] !== '{') {
        appendLog(subagentId, trimmed.slice(0, 400));
        return;
      }
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        appendLog(subagentId, trimmed.slice(0, 400));
        return;
      }
      if (ev.thread_id && !capturedSessionId) {
        capturedSessionId = String(ev.thread_id);
        patchItem(subagentId, { sessionId: capturedSessionId });
      } else if (ev.session_id && !capturedSessionId) {
        capturedSessionId = String(ev.session_id);
        patchItem(subagentId, { sessionId: capturedSessionId });
      }
      const act = summarizeActivity(ev);
      if (act) {
        patchItem(subagentId, { activity: act });
        appendLog(subagentId, `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${act}`);
      }
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item?.text) {
        lastAgentText = String(ev.item.text);
      }
      const u = extractUsage(ev);
      if (u) {
        turnTokens += u.total;
        aggTokens.input += u.input;
        aggTokens.cached += u.cached;
        aggTokens.output += u.output;
        aggTokens.reasoning += u.reasoning;
        aggTokens.total += u.total;
        patchItem(subagentId, { tokens: { ...aggTokens } });
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const parts = stdoutBuf.split('\n');
      stdoutBuf = parts.pop() || '';
      for (const l of parts) handleLine(l);
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderrTail = (stderrTail + s).slice(-3000);
      for (const l of s.split('\n')) {
        if (l.trim()) appendLog(subagentId, `[stderr] ${l.trim().slice(0, 300)}`);
      }
    });

    child.on('error', (err) => {
      clearTimeout(rec.timeoutTimer);
      runningProcs.delete(subagentId);
      const errMsg = `无法启动 Codex CLI (${codexBin}): ${err.message}`;
      const latest = readItem(subagentId);
      const updatedTurns = (latest?.turns || []).map((t) =>
        t.seq === turnNum ? { ...t, status: 'failed', response: errMsg } : t
      );
      patchItem(subagentId, {
        pid: null,
        status: 'failed',
        activity: errMsg,
        error: errMsg,
        endedAt: Date.now(),
        turns: updatedTurns,
      });
      emitter.emit('change', { subagentId, type: 'failed' });
      pumpQueue();
    });

    child.on('close', (code, signal) => {
      clearTimeout(rec.timeoutTimer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      runningProcs.delete(subagentId);

      const endedAt = Date.now();
      const durSec = Math.max(1, Math.round((endedAt - startedAt) / 1000));
      let finalText = '';
      try {
        if (existsSync(outputFile)) finalText = readFileSync(outputFile, 'utf8').trim();
      } catch {
        // ignore
      }
      if (!finalText) finalText = lastAgentText.trim();

      const wasKilled = rec.killedByUser;
      const ok = !wasKilled && code === 0;
      const nextStatus = wasKilled ? 'killed' : ok ? 'done' : 'failed';
      const errMsg = !ok && !wasKilled ? stderrTail.trim().slice(-400) || `exit code ${code ?? signal}` : '';
      const responseText = finalText || (wasKilled ? '已由用户终止。' : errMsg || '(无文本输出)');

      const latest = readItem(subagentId);
      const updatedTurns = (latest?.turns || []).map((t) =>
        t.seq === turnNum
          ? { ...t, status: nextStatus, response: responseText.slice(0, 8000), durationSec: durSec, tokens: turnTokens }
          : t
      );

      patchItem(subagentId, {
        pid: null,
        sessionId: capturedSessionId,
        status: nextStatus,
        activity: wasKilled ? '已终止' : ok ? '已完成（可继续追问）' : `失败 (code=${code ?? signal})`,
        endedAt,
        durationSec: Number(latest?.durationSec || 0) + durSec,
        lastResponsePreview: responseText.slice(0, 1600),
        tokens: { ...aggTokens },
        error: errMsg,
        turns: updatedTurns,
      });

      emitter.emit('change', { subagentId, type: nextStatus });
      pumpQueue();
    });
  }

  function waitForSubagents(ids = [], { timeoutSec = 120 } = {}) {
    const idList = ids.filter(Boolean);
    const maxMs = Math.max(2, Math.min(300, Number(timeoutSec || 120))) * 1000;

    const checkNow = () => {
      const items = idList.length ? idList.map(readItem).filter(Boolean) : listSubagents();
      const anyWorking = items.some((i) => i.status === 'working' || i.status === 'queued');
      const allDone = items.length > 0 && !anyWorking;
      return { allDone, anyWorking, items };
    };

    const initial = checkNow();
    if (initial.allDone) return Promise.resolve({ timedOut: false, ...initial });

    return new Promise((resolve) => {
      let finished = false;
      const done = (timedOut) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        emitter.off('change', onChange);
        resolve({ timedOut, ...checkNow() });
      };
      const onChange = (ev) => {
        if (idList.length && !idList.includes(ev.subagentId)) return;
        if (ev.type === 'done' || ev.type === 'failed' || ev.type === 'killed') {
          if (checkNow().allDone) done(false);
        }
      };
      const timer = setTimeout(() => done(true), maxMs);
      timer.unref?.();
      emitter.on('change', onChange);
    });
  }

  async function launchSubagent({
    role = 'Codex Subagent',
    prompt,
    conversationId,
    conversationTitle,
    cwd,
    model,
    reasoningEffort,
    sandbox = 'workspace-write',
    workspace = 'inherit',
    ephemeral = false,
    bypassSandbox = false,
    wait = true,
    waitTimeoutSec = 120,
    timeoutSec = 900,
  }) {
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空');
    const defaults = readCodexDefaults();
    const id = makeSubagentId(role);
    const baseCwd = cwd || homedir();
    const convId = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || 'standalone').trim();
    const convTitle =
      String(conversationTitle || '').trim() ||
      (baseCwd && baseCwd !== homedir() ? basename(baseCwd) : convId === 'standalone' ? '默认对话' : `对话 ${convId.slice(0, 8)}`);

    let effectiveCwd = baseCwd;
    let worktreePath = '';
    let branchName = '';
    let note = '';

    if (workspace === 'worktree' || workspace === 'share' || workspace === 'branch') {
      const wt = await ensureWorktree(id, role, baseCwd);
      effectiveCwd = wt.effectiveCwd;
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      note = wt.note;
    }

    const willQueue = runningProcs.size >= maxConcurrent;
    const now = Date.now();
    writeItem(id, {
      subagentId: id,
      mode: 'subagent',
      role: String(role || 'Codex Subagent').trim(),
      conversationId: convId,
      conversationTitle: convTitle,
      workspaceCwd: baseCwd,
      cwd: effectiveCwd,
      worktreePath,
      branchName,
      workspaceMode: worktreePath ? 'worktree' : 'inherit',
      model: model || defaults.model || 'default',
      reasoningEffort: reasoningEffort || defaults.reasoningEffort || '',
      sandbox: bypassSandbox ? 'bypass' : sandbox,
      ephemeral: Boolean(ephemeral),
      bypassSandbox: Boolean(bypassSandbox),
      pid: null,
      sessionId: '',
      status: willQueue ? 'queued' : 'working',
      activity: willQueue ? `排队中（并发上限 ${maxConcurrent}）` : '准备启动…',
      promptPreview: String(prompt).replace(/\s+/g, ' ').trim().slice(0, 160),
      lastResponsePreview: '',
      turns: [],
      tokens: { input: 0, cached: 0, output: 0, reasoning: 0, total: 0 },
      durationSec: 0,
      startedAt: now,
      updatedAt: now,
      endedAt: null,
      error: '',
      note,
    });

    const job = {
      subagentId: id,
      mode: 'exec',
      prompt: String(prompt),
      cwd: effectiveCwd,
      model: model || defaults.model || '',
      reasoningEffort: reasoningEffort || defaults.reasoningEffort || '',
      sandbox,
      ephemeral,
      bypassSandbox,
      timeoutSec,
    };

    if (willQueue) queue.push(job);
    else void startJob(job);

    if (wait) {
      const w = await waitForSubagents([id], { timeoutSec: waitTimeoutSec });
      return { waited: true, timedOut: w.timedOut, subagent: readItem(id) };
    }
    return { waited: false, timedOut: false, subagent: readItem(id) };
  }

  async function sendFollowUp(subagentId, message, { wait = true, waitTimeoutSec = 120, timeoutSec = 900 } = {}) {
    const item = readItem(subagentId);
    if (!item) throw new Error(`Subagent "${subagentId}" 不存在`);
    if (item.status === 'killed') throw new Error(`Subagent "${subagentId}" 已终止，无法续跑`);
    if (runningProcs.has(subagentId)) throw new Error(`Subagent "${subagentId}" 正在执行中`);

    const hasSession = Boolean(item.sessionId && !item.ephemeral);
    const willQueue = runningProcs.size >= maxConcurrent;
    patchItem(subagentId, {
      status: willQueue ? 'queued' : 'working',
      activity: willQueue ? '排队等待续跑…' : hasSession ? '恢复会话处理追问…' : '重新启动处理追问…',
    });

    const job = {
      subagentId,
      mode: hasSession ? 'resume' : 'exec',
      sessionId: hasSession ? item.sessionId : '',
      prompt: String(message),
      cwd: item.cwd || item.workspaceCwd || homedir(),
      model: item.model === 'default' ? '' : item.model,
      reasoningEffort: item.reasoningEffort || '',
      sandbox: item.sandbox === 'bypass' ? 'workspace-write' : item.sandbox || 'workspace-write',
      ephemeral: Boolean(item.ephemeral),
      bypassSandbox: Boolean(item.bypassSandbox),
      timeoutSec,
    };

    if (willQueue) queue.push(job);
    else void startJob(job);

    if (wait) {
      const w = await waitForSubagents([subagentId], { timeoutSec: waitTimeoutSec });
      return { waited: true, timedOut: w.timedOut, resumedSession: hasSession, subagent: readItem(subagentId) };
    }
    return { waited: false, timedOut: false, resumedSession: hasSession, subagent: readItem(subagentId) };
  }

  async function killSubagent(subagentId, { signal = 'SIGTERM', removeWorktree = false } = {}) {
    const qIdx = queue.findIndex((j) => j.subagentId === subagentId);
    if (qIdx >= 0) queue.splice(qIdx, 1);

    const rec = runningProcs.get(subagentId);
    if (rec) {
      rec.killedByUser = true;
      try {
        rec.child.kill(signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
      } catch {
        // ignore
      }
    }

    const item = readItem(subagentId);
    if (item?.pid && !rec && isPidAlive(item.pid)) {
      try {
        process.kill(item.pid, signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
      } catch {
        // ignore
      }
    }

    let cleanedWorktree = false;
    if (removeWorktree && item?.worktreePath && existsSync(item.worktreePath)) {
      const gitRoot = await getGitRoot(item.workspaceCwd);
      if (gitRoot) {
        await execFileAsync('git', ['worktree', 'remove', '--force', item.worktreePath], {
          cwd: gitRoot,
          timeout: 10_000,
        }).catch(() => {});
        cleanedWorktree = true;
      }
    }

    patchItem(subagentId, {
      pid: null,
      status: 'killed',
      activity: '已终止',
      endedAt: Date.now(),
      ...(cleanedWorktree ? { worktreePath: '' } : {}),
    });

    emitter.emit('change', { subagentId, type: 'killed' });
    return { ok: true, subagentId, cleanedWorktree };
  }

  async function getDiff(subagentId) {
    const item = readItem(subagentId);
    if (!item) throw new Error(`Subagent "${subagentId}" 不存在`);
    const targetCwd = item.worktreePath || item.cwd;
    const gitRoot = await getGitRoot(targetCwd);
    if (!gitRoot) return { isGit: false, status: '', stat: '', diff: '', message: '非 Git 仓库' };
    try {
      const [{ stdout: status }, { stdout: stat }, { stdout: diff }] = await Promise.all([
        execFileAsync('git', ['status', '--short'], { cwd: targetCwd, timeout: 5000 }),
        execFileAsync('git', ['diff', '--stat'], { cwd: targetCwd, timeout: 5000 }),
        execFileAsync('git', ['diff'], { cwd: targetCwd, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }),
      ]);
      const maxLen = 24_000;
      return {
        isGit: true,
        cwd: targetCwd,
        branchName: item.branchName || '',
        status: status.trim(),
        stat: stat.trim(),
        truncated: diff.length > maxLen,
        diff: diff.length > maxLen ? diff.slice(0, maxLen) : diff,
      };
    } catch (err) {
      return { isGit: true, status: '', stat: '', diff: '', message: err.message };
    }
  }

  async function mergeWorktree(subagentId, { cleanup = false } = {}) {
    const item = readItem(subagentId);
    if (!item?.worktreePath || !existsSync(item.worktreePath)) {
      throw new Error(`Subagent "${subagentId}" 没有活动的隔离 worktree`);
    }
    const gitRoot = await getGitRoot(item.workspaceCwd);
    if (!gitRoot) throw new Error('主工作区不是 Git 仓库');
    const { stdout: st } = await execFileAsync('git', ['status', '--porcelain'], { cwd: item.worktreePath, timeout: 5000 });
    if (st.trim()) {
      await execFileAsync('git', ['add', '-A'], { cwd: item.worktreePath, timeout: 10_000 });
      await execFileAsync('git', ['commit', '-m', `codex-subagent(${item.role}): worktree changes`], {
        cwd: item.worktreePath,
        timeout: 10_000,
      });
    }
    const { stdout: mergeOut } = await execFileAsync(
      'git',
      ['merge', '--no-ff', item.branchName, '-m', `Merge codex-subagent ${item.role}`],
      { cwd: gitRoot, timeout: 15_000 }
    );
    if (cleanup) {
      await execFileAsync('git', ['worktree', 'remove', '--force', item.worktreePath], {
        cwd: gitRoot,
        timeout: 10_000,
      }).catch(() => {});
      patchItem(subagentId, { worktreePath: '' });
    }
    return { ok: true, branchName: item.branchName, output: mergeOut.trim() };
  }

  function readLog(subagentId, maxChars = 32_000) {
    const p = logPath(subagentId);
    if (!existsSync(p)) return { exists: false, content: '', truncated: false };
    const raw = readFileSync(p, 'utf8');
    return { exists: true, truncated: raw.length > maxChars, content: raw.length > maxChars ? raw.slice(-maxChars) : raw };
  }

  function readOutput(subagentId, maxChars = 48_000) {
    const p = outPath(subagentId);
    if (!existsSync(p)) return { exists: false, content: '', truncated: false };
    const raw = readFileSync(p, 'utf8');
    return { exists: true, truncated: raw.length > maxChars, content: raw.length > maxChars ? raw.slice(-maxChars) : raw };
  }

  function deleteSubagent(subagentId) {
    if (runningProcs.has(subagentId)) {
      throw new Error('请先终止运行中的 Subagent 再删除');
    }
    const dir = itemDir(subagentId);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    return { ok: true, subagentId };
  }

  function listSubagents({ conversationId = '' } = {}) {
    return listAllIds()
      .map(readItem)
      .filter(Boolean)
      .filter((i) => !conversationId || i.conversationId === conversationId)
      .sort((a, b) => {
        const aw = a.status === 'working' || a.status === 'queued' ? 1 : 0;
        const bw = b.status === 'working' || b.status === 'queued' ? 1 : 0;
        if (aw !== bw) return bw - aw;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .slice(0, 60);
  }

  function getActivePids() {
    const pids = new Set();
    for (const rec of runningProcs.values()) {
      if (rec.child?.pid) pids.add(rec.child.pid);
    }
    return pids;
  }

  return {
    launchSubagent,
    sendFollowUp,
    waitForSubagents,
    killSubagent,
    getDiff,
    mergeWorktree,
    readItem,
    readLog,
    readOutput,
    deleteSubagent,
    listSubagents,
    getActivePids,
    getConcurrency: () => ({ running: runningProcs.size, queued: queue.length, maxConcurrent }),
  };
}
