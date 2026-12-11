import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sanitizeName } from './swarm-store.mjs';

const execFileAsync = promisify(execFile);

const CODEX_CANDIDATES = [
  process.env.CODEX_BIN,
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
].filter(Boolean);

export function resolveCodexBinary() {
  for (const p of CODEX_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return 'codex';
}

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
    if (itemType === 'agent_message') {
      return '整理答复中…';
    }
  }
  return '';
}

function extractUsageFromEvent(ev) {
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

export function listAvailableCodexModels() {
  const defaults = readCodexDefaults();
  const cachePath = join(homedir(), '.codex', 'models_cache.json');
  const models = [];
  try {
    if (existsSync(cachePath)) {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
        ? parsed.models
        : Array.isArray(parsed?.data)
        ? parsed.data
        : [];
      for (const item of rawList) {
        const slug = typeof item === 'string' ? item : item?.slug || item?.id || item?.model || '';
        if (!slug) continue;
        models.push({
          id: slug,
          displayName: item?.display_name || item?.name || slug,
          description: String(item?.description || '').slice(0, 120),
          defaultEffort: item?.default_reasoning_level || item?.default_reasoning_effort || '',
        });
      }
    }
  } catch {
    // ignore cache parse errors
  }
  if (defaults.model && !models.some((m) => m.id === defaults.model)) {
    models.unshift({ id: defaults.model, displayName: defaults.model, description: 'config.toml default', defaultEffort: defaults.reasoningEffort });
  }
  return { defaultModel: defaults.model, defaultReasoningEffort: defaults.reasoningEffort, models: models.slice(0, 25) };
}

export function createCodexRunner({ store, dataDir, maxConcurrent = 4 }) {
  const worktreesRoot = join(dataDir, 'worktrees');
  mkdirSync(worktreesRoot, { recursive: true });

  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);

  // Active child processes keyed by `${swarmId}:${workerName}`
  const runningProcs = new Map();
  const queue = [];

  function keyOf(swarmId, name) {
    return `${swarmId}:${name}`;
  }

  function reconcileStaleWorkers() {
    const { swarms } = store.listSwarms();
    for (const s of swarms) {
      const members = store.readMembers(s.swarmId);
      for (const m of Object.values(members)) {
        if (m.role === 'coordinator') continue;
        if ((m.status === 'working' || m.status === 'queued') && !runningProcs.has(keyOf(s.swarmId, m.name))) {
          if (!isPidAlive(m.pid)) {
            store.upsertMember(s.swarmId, m.name, {
              status: m.sessionId ? 'waiting' : 'stopped',
              pid: null,
              activity: '服务重启后已停止',
            });
          }
        }
      }
    }
  }

  reconcileStaleWorkers();

  async function ensureWorktree(swarmId, workerName, baseCwd) {
    const gitRoot = await getGitRoot(baseCwd);
    if (!gitRoot) {
      return {
        effectiveCwd: baseCwd || process.cwd(),
        worktreePath: '',
        branchName: '',
        note: '目标目录不是 Git 仓库，已自动回退为 inherit 工作区',
      };
    }

    const shortSwarm = sanitizeName(swarmId).slice(-10) || 'sw';
    const safeWorker = sanitizeName(workerName) || 'worker';
    const branchName = `codex-swarm/${shortSwarm}/${safeWorker}`;
    const wtPath = join(worktreesRoot, swarmId, safeWorker);
    mkdirSync(join(worktreesRoot, swarmId), { recursive: true });

    if (existsSync(wtPath)) {
      return { effectiveCwd: wtPath, worktreePath: wtPath, branchName, note: '' };
    }

    try {
      await execFileAsync('git', ['worktree', 'add', '-b', branchName, wtPath, 'HEAD'], {
        cwd: gitRoot,
        timeout: 15_000,
      });
      return { effectiveCwd: wtPath, worktreePath: wtPath, branchName, note: '' };
    } catch {
      // Branch might already exist; try attaching existing branch
      try {
        await execFileAsync('git', ['worktree', 'add', wtPath, branchName], {
          cwd: gitRoot,
          timeout: 15_000,
        });
        return { effectiveCwd: wtPath, worktreePath: wtPath, branchName, note: '' };
      } catch (err) {
        return {
          effectiveCwd: baseCwd,
          worktreePath: '',
          branchName: '',
          note: `创建 Git Worktree 失败（${err?.message?.slice(0, 80) || 'unknown'}），已回退为 inherit`,
        };
      }
    }
  }

  function pumpQueue() {
    while (runningProcs.size < maxConcurrent && queue.length > 0) {
      const job = queue.shift();
      if (job) void startCodexJob(job);
    }
  }

  function buildWorkerPrompt({ swarmId, name, brief, isFollowUp, followUpMessage }) {
    const meta = store.readMeta(swarmId);
    const board = store.readBoard(swarmId).slice(-8);
    const boardContext = board.length
      ? board
          .map((p) => `[#${p.seq} ${p.agent}] ${p.text.slice(0, 600)}`)
          .join('\n')
      : '(empty)';

    if (isFollowUp) {
      return [
        `You are Codex swarm worker "${name}" in swarm "${meta?.title || swarmId}".`,
        'Recent shared board context:',
        boardContext,
        '',
        'New instruction from coordinator / user:',
        followUpMessage,
        '',
        'Respond concisely with what you changed, verified, or found. Cite file paths and commands.',
      ].join('\n');
    }

    return [
      `You are Codex swarm worker "${name}" in Antigravity Codex Swarm "${meta?.title || swarmId}".`,
      'Your coordinator (Gemini in Antigravity) has assigned you the following task:',
      '',
      brief,
      '',
      'Operating guidelines:',
      '- Execute thoroughly within your assigned scope and workspace.',
      '- Keep your final response crisp and structured: summary of findings/changes, files touched, verification results, and any blockers or follow-up recommendations.',
    ].join('\n');
  }

  async function startCodexJob(job) {
    const {
      swarmId,
      name,
      mode, // 'exec' | 'resume' | 'fork' | 'review'
      promptText,
      cwd,
      model,
      reasoningEffort,
      sandbox,
      ephemeral,
      bypassSandbox,
      sessionId,
      timeoutSec,
    } = job;

    const k = keyOf(swarmId, name);
    const codexBin = resolveCodexBinary();
    const outFile = join(store.ensureSwarmDir(swarmId), 'outputs', `${name}.md`);
    const startedAt = Date.now();

    const args = [];
    if (mode === 'resume' && sessionId) {
      args.push('exec', 'resume', '--json', '--skip-git-repo-check', '-o', outFile);
      if (model) args.push('-m', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (bypassSandbox) args.push('--dangerously-bypass-approvals-and-sandbox');
      if (ephemeral) args.push('--ephemeral');
      args.push(sessionId, '-');
    } else if (mode === 'fork' && sessionId) {
      args.push('exec', 'fork', '--json', '--skip-git-repo-check', '-o', outFile);
      if (model) args.push('-m', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (bypassSandbox) args.push('--dangerously-bypass-approvals-and-sandbox');
      args.push(sessionId, '-');
    } else if (mode === 'review') {
      args.push('exec', 'review', '--json', '--skip-git-repo-check', '-o', outFile);
      if (cwd) args.push('-C', cwd);
      if (model) args.push('-m', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (promptText) args.push(promptText);
    } else {
      args.push('exec', '--json', '--skip-git-repo-check', '-o', outFile);
      if (cwd) args.push('-C', cwd);
      if (model) args.push('-m', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      if (bypassSandbox) {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      } else if (sandbox) {
        args.push('-s', sandbox);
      }
      if (ephemeral) args.push('--ephemeral');
      args.push('-');
    }

    const child = spawn(codexBin, args, {
      cwd: cwd && existsSync(cwd) ? cwd : homedir(),
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const memberPrev = store.readMembers(swarmId)[name] || {};
    const runCount = Number(memberPrev.runCount || 0) + 1;

    store.upsertMember(swarmId, name, {
      pid: child.pid || null,
      status: 'working',
      activity: mode === 'resume' ? '恢复会话执行中…' : '启动 Codex CLI 中…',
      outputFile: outFile,
      startedAt: memberPrev.startedAt || startedAt,
      lastRunStartedAt: startedAt,
      endedAt: null,
      error: '',
      runCount,
    });

    store.appendWorkerLog(
      swarmId,
      name,
      `=== [${new Date(startedAt).toISOString()}] RUN #${runCount} (${mode}) PID=${child.pid} CWD=${cwd} ===`
    );

    const record = {
      child,
      swarmId,
      name,
      startedAt,
      killedByUser: false,
      timeoutTimer: null,
    };
    runningProcs.set(k, record);
    emitter.emit('change', { swarmId, name, type: 'started' });

    if (mode !== 'review') {
      try {
        child.stdin.write(promptText);
        child.stdin.end();
      } catch {
        // ignore broken pipe
      }
    } else {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    }

    const maxSec = Math.max(30, Math.min(3600, Number(timeoutSec || 1200)));
    record.timeoutTimer = setTimeout(() => {
      if (runningProcs.get(k)?.child === child) {
        store.appendWorkerLog(swarmId, name, `[TIMEOUT] Worker exceeded ${maxSec}s, sending SIGTERM`);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }, maxSec * 1000);
    record.timeoutTimer.unref?.();

    let stdoutBuf = '';
    let stderrTail = '';
    let capturedSessionId = sessionId || memberPrev.sessionId || '';
    let lastAgentText = '';
    const aggTokens = {
      input: Number(memberPrev.tokens?.input || 0),
      cached: Number(memberPrev.tokens?.cached || 0),
      output: Number(memberPrev.tokens?.output || 0),
      reasoning: Number(memberPrev.tokens?.reasoning || 0),
      total: Number(memberPrev.tokens?.total || 0),
    };

    const handleJsonLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed[0] !== '{') {
        store.appendWorkerLog(swarmId, name, trimmed.slice(0, 400));
        return;
      }
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        store.appendWorkerLog(swarmId, name, trimmed.slice(0, 400));
        return;
      }

      if (ev.thread_id && !capturedSessionId) {
        capturedSessionId = String(ev.thread_id);
        store.upsertMember(swarmId, name, { sessionId: capturedSessionId });
      } else if (ev.session_id && !capturedSessionId) {
        capturedSessionId = String(ev.session_id);
        store.upsertMember(swarmId, name, { sessionId: capturedSessionId });
      }

      const act = summarizeActivity(ev);
      if (act) {
        store.upsertMember(swarmId, name, { activity: act });
        store.appendWorkerLog(swarmId, name, `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${act}`);
      }

      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item?.text) {
        lastAgentText = String(ev.item.text);
      }

      const usage = extractUsageFromEvent(ev);
      if (usage) {
        aggTokens.input += usage.input;
        aggTokens.cached += usage.cached;
        aggTokens.output += usage.output;
        aggTokens.reasoning += usage.reasoning;
        aggTokens.total += usage.total;
        store.upsertMember(swarmId, name, { tokens: { ...aggTokens } });
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const parts = stdoutBuf.split('\n');
      stdoutBuf = parts.pop() || '';
      for (const line of parts) handleJsonLine(line);
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderrTail = (stderrTail + s).slice(-3000);
      for (const line of s.split('\n')) {
        if (line.trim()) store.appendWorkerLog(swarmId, name, `[stderr] ${line.trim().slice(0, 300)}`);
      }
    });

    child.on('error', (err) => {
      clearTimeout(record.timeoutTimer);
      runningProcs.delete(k);
      const errMsg = `无法启动 Codex CLI (${codexBin}): ${err.message}`;
      store.upsertMember(swarmId, name, {
        pid: null,
        status: 'failed',
        activity: errMsg,
        error: errMsg,
        endedAt: Date.now(),
      });
      store.appendBoardPost(swarmId, {
        agent: name,
        kind: 'error',
        text: `@coordinator 启动失败：${errMsg}`,
      });
      emitter.emit('change', { swarmId, name, type: 'failed' });
      pumpQueue();
    });

    child.on('close', (code, signal) => {
      clearTimeout(record.timeoutTimer);
      if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
      runningProcs.delete(k);

      const endedAt = Date.now();
      const durationSec = Math.max(1, Math.round((endedAt - startedAt) / 1000));
      let finalText = '';
      try {
        if (existsSync(outFile)) {
          finalText = readFileSync(outFile, 'utf8').trim();
        }
      } catch {
        // ignore
      }
      if (!finalText) finalText = lastAgentText.trim();

      const wasKilled = record.killedByUser;
      const ok = !wasKilled && code === 0;
      const nextStatus = wasKilled ? 'killed' : ok ? 'waiting' : 'failed';
      const errMsg = !ok && !wasKilled ? (stderrTail.trim().slice(-400) || `exit code ${code ?? signal}`) : '';

      const preview = finalText
        ? finalText.slice(0, 2000)
        : wasKilled
        ? '已由用户/协调者终止。'
        : errMsg || '(无文本输出)';

      store.upsertMember(swarmId, name, {
        pid: null,
        sessionId: capturedSessionId,
        status: nextStatus,
        activity: wasKilled ? '已终止' : ok ? '等待指令' : `失败 (code=${code ?? signal})`,
        endedAt,
        durationSec: Number(memberPrev.durationSec || 0) + durationSec,
        lastOutputPreview: preview,
        tokens: { ...aggTokens },
        error: errMsg,
      });

      if (!wasKilled) {
        const header = ok
          ? `@coordinator 已完成 (${durationSec}s${aggTokens.total ? ` · ${aggTokens.total.toLocaleString()} tok` : ''}):\n\n`
          : `@coordinator 执行异常 (code=${code ?? signal}, ${durationSec}s):\n\n`;
        const body = preview.length > 1800 ? `${preview.slice(0, 1800)}\n…(完整输出见 Members -> 查看输出)` : preview;
        store.appendBoardPost(swarmId, {
          agent: name,
          kind: ok ? 'result' : 'error',
          text: `${header}${body}`,
          meta: { durationSec, tokens: aggTokens.total, sessionId: capturedSessionId },
        });
      }

      emitter.emit('change', { swarmId, name, type: nextStatus });
      pumpQueue();
    });
  }

  async function spawnWorker(
    swarmId,
    {
      name,
      brief,
      taskSummary,
      model,
      reasoningEffort,
      sandbox = 'workspace-write',
      workspace = 'inherit',
      ephemeral = false,
      bypassSandbox = false,
      forkFrom = '',
      cwd,
      timeoutSec = 1200,
    }
  ) {
    const cleanName = sanitizeName(name);
    if (!cleanName || cleanName === 'all' || cleanName === 'coordinator') {
      throw new Error(`非法 worker 名称 "${name}"（需为小写字母/数字/连字符，且不能为 all 或 coordinator）`);
    }

    const meta = store.readMeta(swarmId);
    if (!meta) throw new Error(`Swarm "${swarmId}" 不存在`);

    const defaults = readCodexDefaults();
    const resolvedModel = model || defaults.model || '';
    const resolvedEffort = reasoningEffort || defaults.reasoningEffort || '';
    const baseCwd = cwd || meta.workspaceCwd || homedir();

    let effectiveCwd = baseCwd;
    let worktreePath = '';
    let branchName = '';
    let wtNote = '';

    if (workspace === 'worktree' || workspace === 'share' || workspace === 'branch') {
      const wt = await ensureWorktree(swarmId, cleanName, baseCwd);
      effectiveCwd = wt.effectiveCwd;
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      wtNote = wt.note;
    }

    let forkSessionId = '';
    if (forkFrom) {
      const src = store.readMembers(swarmId)[sanitizeName(forkFrom)];
      if (src?.sessionId) forkSessionId = src.sessionId;
    }

    const willQueue = runningProcs.size >= maxConcurrent;
    store.upsertMember(swarmId, cleanName, {
      name: cleanName,
      role: 'worker',
      model: resolvedModel || 'default',
      reasoningEffort: resolvedEffort,
      sandbox: bypassSandbox ? 'bypass' : sandbox,
      workspaceMode: worktreePath ? 'worktree' : 'inherit',
      cwd: effectiveCwd,
      baseCwd,
      worktreePath,
      branchName,
      brief: String(brief || ''),
      taskSummary: String(taskSummary || brief || '').replace(/\s+/g, ' ').slice(0, 90),
      status: willQueue ? 'queued' : 'working',
      activity: willQueue ? `排队中（当前并发上限 ${maxConcurrent}）` : '准备启动…',
      ephemeral: Boolean(ephemeral),
      bypassSandbox: Boolean(bypassSandbox),
    });

    const briefPost = store.appendBoardPost(swarmId, {
      agent: 'coordinator',
      kind: 'brief',
      text: `@${cleanName} ${brief}${wtNote ? `\n\n[系统提示] ${wtNote}` : ''}`,
    });

    const promptText = buildWorkerPrompt({
      swarmId,
      name: cleanName,
      brief,
      isFollowUp: false,
    });

    const job = {
      swarmId,
      name: cleanName,
      mode: forkSessionId ? 'fork' : 'exec',
      sessionId: forkSessionId,
      promptText,
      cwd: effectiveCwd,
      model: resolvedModel,
      reasoningEffort: resolvedEffort,
      sandbox,
      ephemeral,
      bypassSandbox,
      timeoutSec,
    };

    if (willQueue) {
      queue.push(job);
    } else {
      void startCodexJob(job);
    }

    return {
      name: cleanName,
      status: willQueue ? 'queued' : 'working',
      workspaceMode: worktreePath ? 'worktree' : 'inherit',
      cwd: effectiveCwd,
      branchName,
      boardSeq: briefPost.seq,
      note: wtNote,
    };
  }

  async function sendToWorker(swarmId, name, message, { sender = 'coordinator', timeoutSec = 1200 } = {}) {
    const cleanName = sanitizeName(name);
    const members = store.readMembers(swarmId);
    const m = members[cleanName];
    if (!m || m.role === 'coordinator') {
      throw new Error(`Worker "${cleanName}" 不存在`);
    }
    if (m.status === 'killed') {
      throw new Error(`Worker "${cleanName}" 已被终止，无法唤醒；请用 add 新建 worker`);
    }
    if (runningProcs.has(keyOf(swarmId, cleanName))) {
      throw new Error(`Worker "${cleanName}" 当前正在执行中，请等待完成或先取消`);
    }

    const post = store.appendBoardPost(swarmId, {
      agent: sender,
      kind: sender === 'user' ? 'user' : 'post',
      text: message.includes(`@${cleanName}`) ? message : `@${cleanName} ${message}`,
    });

    const hasSession = Boolean(m.sessionId && !m.ephemeral);
    const promptText = buildWorkerPrompt({
      swarmId,
      name: cleanName,
      brief: m.brief,
      isFollowUp: true,
      followUpMessage: message,
    });

    const willQueue = runningProcs.size >= maxConcurrent;
    store.upsertMember(swarmId, cleanName, {
      status: willQueue ? 'queued' : 'working',
      activity: willQueue ? '排队等待唤醒…' : hasSession ? '恢复会话处理追问…' : '重新拉起处理追问…',
    });

    const job = {
      swarmId,
      name: cleanName,
      mode: hasSession ? 'resume' : 'exec',
      sessionId: hasSession ? m.sessionId : '',
      promptText,
      cwd: m.cwd || store.readMeta(swarmId)?.workspaceCwd || homedir(),
      model: m.model === 'default' ? '' : m.model,
      reasoningEffort: m.reasoningEffort || '',
      sandbox: m.sandbox === 'bypass' ? 'workspace-write' : m.sandbox || 'workspace-write',
      ephemeral: Boolean(m.ephemeral),
      bypassSandbox: Boolean(m.bypassSandbox),
      timeoutSec,
    };

    if (willQueue) queue.push(job);
    else void startCodexJob(job);

    return { ok: true, name: cleanName, resumedSession: hasSession, boardSeq: post.seq };
  }

  async function killWorker(swarmId, name, { signal = 'SIGTERM', removeWorktree = false } = {}) {
    const cleanName = sanitizeName(name);
    const k = keyOf(swarmId, cleanName);

    // Remove from pending queue if queued
    const qIdx = queue.findIndex((j) => j.swarmId === swarmId && j.name === cleanName);
    if (qIdx >= 0) queue.splice(qIdx, 1);

    const rec = runningProcs.get(k);
    if (rec) {
      rec.killedByUser = true;
      try {
        rec.child.kill(signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
      } catch {
        // ignore
      }
    }

    const m = store.readMembers(swarmId)[cleanName];
    if (m?.pid && !rec && isPidAlive(m.pid)) {
      try {
        process.kill(m.pid, signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
      } catch {
        // ignore
      }
    }

    let cleanedWorktree = false;
    if (removeWorktree && m?.worktreePath && existsSync(m.worktreePath)) {
      const gitRoot = await getGitRoot(m.baseCwd || store.readMeta(swarmId)?.workspaceCwd);
      if (gitRoot) {
        try {
          await execFileAsync('git', ['worktree', 'remove', '--force', m.worktreePath], {
            cwd: gitRoot,
            timeout: 10_000,
          });
          cleanedWorktree = true;
        } catch {
          try {
            rmSync(m.worktreePath, { recursive: true, force: true });
            cleanedWorktree = true;
          } catch {
            // ignore
          }
        }
      }
    }

    store.upsertMember(swarmId, cleanName, {
      pid: null,
      status: 'killed',
      activity: '已终止',
      endedAt: Date.now(),
      ...(cleanedWorktree ? { worktreePath: '' } : {}),
    });

    store.appendBoardPost(swarmId, {
      agent: 'coordinator',
      kind: 'system',
      text: `已终止 @${cleanName}${cleanedWorktree ? '（并清理了隔离 worktree）' : ''}`,
    });

    emitter.emit('change', { swarmId, name: cleanName, type: 'killed' });
    return { ok: true, name: cleanName, cleanedWorktree };
  }

  async function getWorkerDiff(swarmId, name) {
    const cleanName = sanitizeName(name);
    const m = store.readMembers(swarmId)[cleanName];
    if (!m) throw new Error(`Worker "${cleanName}" 不存在`);
    const targetCwd = m.worktreePath || m.cwd;
    if (!targetCwd || !existsSync(targetCwd)) {
      return { isGit: false, status: '', stat: '', diff: '', message: '工作目录不存在' };
    }
    const gitRoot = await getGitRoot(targetCwd);
    if (!gitRoot) {
      return { isGit: false, status: '', stat: '', diff: '', message: '非 Git 仓库' };
    }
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
        branchName: m.branchName || '',
        status: status.trim(),
        stat: stat.trim(),
        truncated: diff.length > maxLen,
        diff: diff.length > maxLen ? diff.slice(0, maxLen) : diff,
      };
    } catch (err) {
      return { isGit: true, status: '', stat: '', diff: '', message: err.message };
    }
  }

  async function mergeWorkerWorktree(swarmId, name, { cleanup = false } = {}) {
    const cleanName = sanitizeName(name);
    const m = store.readMembers(swarmId)[cleanName];
    if (!m?.worktreePath || !existsSync(m.worktreePath)) {
      throw new Error(`Worker "${cleanName}" 没有活动的隔离 worktree`);
    }
    const baseCwd = m.baseCwd || store.readMeta(swarmId)?.workspaceCwd;
    const gitRoot = await getGitRoot(baseCwd);
    if (!gitRoot) throw new Error('主工作区不是 Git 仓库');

    // Stage & commit uncommitted changes inside worktree first so git merge can bring them cleanly
    const { stdout: st } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: m.worktreePath,
      timeout: 5000,
    });
    if (st.trim()) {
      await execFileAsync('git', ['add', '-A'], { cwd: m.worktreePath, timeout: 10_000 });
      await execFileAsync(
        'git',
        ['commit', '-m', `codex-swarm(${cleanName}): ${m.taskSummary || 'worker changes'}`],
        { cwd: m.worktreePath, timeout: 10_000 }
      );
    }

    const { stdout: mergeOut } = await execFileAsync(
      'git',
      ['merge', '--no-ff', m.branchName, '-m', `Merge codex-swarm worker ${cleanName}`],
      { cwd: gitRoot, timeout: 15_000 }
    );

    if (cleanup) {
      await execFileAsync('git', ['worktree', 'remove', '--force', m.worktreePath], {
        cwd: gitRoot,
        timeout: 10_000,
      }).catch(() => {});
      store.upsertMember(swarmId, cleanName, { worktreePath: '' });
    }

    store.appendBoardPost(swarmId, {
      agent: 'coordinator',
      kind: 'system',
      text: `已将 @${cleanName} 分支 (${m.branchName}) 合并回主工作区${cleanup ? '并清理 worktree' : ''}。`,
    });

    return { ok: true, branchName: m.branchName, output: mergeOut.trim() };
  }

  function waitForUpdate(swarmId, { names = [], sinceSeq = 0, timeoutSec = 30 } = {}) {
    const targetSet = new Set(names.map(sanitizeName).filter(Boolean));
    const maxMs = Math.max(2, Math.min(120, Number(timeoutSec || 30))) * 1000;

    const checkNow = () => {
      const board = store.readBoard(swarmId);
      const newPosts = board.filter((p) => p.seq > sinceSeq && (targetSet.size === 0 || targetSet.has(p.agent)));
      const members = store.readMembers(swarmId);
      const tracked = Object.values(members).filter(
        (m) => m.role !== 'coordinator' && (targetSet.size === 0 || targetSet.has(m.name))
      );
      const anyWorking = tracked.some((m) => m.status === 'working' || m.status === 'queued');
      if (newPosts.length > 0 || !anyWorking) {
        return { ready: true, newPosts, anyWorking };
      }
      return { ready: false, newPosts: [], anyWorking };
    };

    const initial = checkNow();
    if (initial.ready) return Promise.resolve({ timedOut: false, ...initial });

    return new Promise((resolve) => {
      let done = false;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        emitter.off('change', onChange);
        const res = checkNow();
        resolve({ timedOut, newPosts: res.newPosts, anyWorking: res.anyWorking });
      };
      const onChange = (ev) => {
        if (ev.swarmId !== swarmId) return;
        if (targetSet.size > 0 && !targetSet.has(ev.name)) return;
        if (ev.type === 'waiting' || ev.type === 'failed' || ev.type === 'killed') {
          finish(false);
        }
      };
      const timer = setTimeout(() => finish(true), maxMs);
      timer.unref?.();
      emitter.on('change', onChange);
    });
  }

  function getActiveManagedPids() {
    const pids = new Set();
    for (const rec of runningProcs.values()) {
      if (rec.child?.pid) pids.add(rec.child.pid);
    }
    return pids;
  }

  async function switchWorkerModel(swarmId, name, { model, reasoningEffort, reason = '', resumeMessage = '' } = {}) {
    const cleanName = sanitizeName(name);
    const m = store.readMembers(swarmId)[cleanName];
    if (!m || m.role === 'coordinator') {
      throw new Error(`Worker "${cleanName}" 不存在`);
    }
    if (m.status === 'killed') {
      throw new Error(`Worker "${cleanName}" 已终止，无法切换模型`);
    }
    if (runningProcs.has(keyOf(swarmId, cleanName))) {
      throw new Error(`Worker "${cleanName}" 当前正在运行中，请等待其进入 waiting 状态后再切换模型`);
    }
    const prevModel = m.model || 'default';
    const nextModel = String(model || prevModel);
    const nextEffort = reasoningEffort !== undefined ? String(reasoningEffort) : m.reasoningEffort || '';

    store.upsertMember(swarmId, cleanName, {
      model: nextModel,
      reasoningEffort: nextEffort,
    });

    const notice = `已将 @${cleanName} 模型从 ${prevModel} 切换为 ${nextModel}${nextEffort ? ` (${nextEffort})` : ''}${reason ? `：${reason}` : ''}（保留原 Codex 会话上下文）。`;
    store.appendBoardPost(swarmId, {
      agent: 'coordinator',
      kind: 'system',
      text: notice,
    });

    if (resumeMessage) {
      const wakeRes = await sendToWorker(
        swarmId,
        cleanName,
        `[模型已切换为 ${nextModel}${reason ? `，原因：${reason}` : ''}] ${resumeMessage}`,
        { sender: 'coordinator' }
      );
      return { ok: true, name: cleanName, previousModel: prevModel, model: nextModel, resumed: true, ...wakeRes };
    }

    return { ok: true, name: cleanName, previousModel: prevModel, model: nextModel, sessionId: m.sessionId || '', resumed: false };
  }

  return {
    spawnWorker,
    sendToWorker,
    switchWorkerModel,
    killWorker,
    getWorkerDiff,
    mergeWorkerWorktree,
    waitForUpdate,
    getActiveManagedPids,
    getConcurrency: () => ({ running: runningProcs.size, queued: queue.length, maxConcurrent }),
    reconcileStaleWorkers,
  };
}
