import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const AUTH_PATH = join(homedir(), '.codex', 'auth.json');

const EXCLUDE_PATTERNS = [
  /Codex \(Aperitif\)/i,
  /Codex Framework/i,
  /browser_crashpad_handler/i,
  /ChatGPT for Chrome/i,
  /codex-code-mode-host/i,
  /SkyComputerUseClient/i,
  /Codex Computer Use/i,
  /codex-monitor/i,
  /codex-swarm/i,
  /\bps -axo\b/,
  /\bgrep\b/,
];

function isCodexCli(cmd) {
  if (!cmd) return false;
  for (const re of EXCLUDE_PATTERNS) {
    if (re.test(cmd)) return false;
  }
  const t = cmd.trim();
  if (/^([^\s]*\/)?codex(\s|$)/.test(t)) return true;
  if (/\/codex-cli\/[^\s]*\/codex(\s|$)/.test(t)) return true;
  return false;
}

function unescapePs(s) {
  return String(s || '').replace(/\\012/g, '\n').replace(/\\011/g, '\t');
}

export function createHostTelemetry() {
  let cachedQuota = null;
  let lastQuotaAt = 0;
  let quotaError = '';

  async function getQuota({ force = false } = {}) {
    const now = Date.now();
    const ttl = force ? 5_000 : 60_000;
    if (cachedQuota && now - lastQuotaAt < ttl) {
      return { quota: cachedQuota, error: quotaError };
    }
    lastQuotaAt = now;

    try {
      if (!existsSync(AUTH_PATH)) {
        quotaError = '未找到 ~/.codex/auth.json';
        return { quota: cachedQuota, error: quotaError };
      }
      const auth = JSON.parse(readFileSync(AUTH_PATH, 'utf8'));
      const tok = auth?.tokens?.access_token;
      const acct = auth?.tokens?.account_id;
      if (!tok) {
        quotaError = auth?.OPENAI_API_KEY ? 'API Key 模式（无订阅窗口）' : '未登录 ChatGPT OAuth';
        return { quota: cachedQuota, error: quotaError };
      }

      const headers = {
        Authorization: `Bearer ${tok}`,
        'User-Agent': 'codex-cli',
        Accept: 'application/json',
      };
      if (acct) headers['ChatGPT-Account-Id'] = acct;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
        headers,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        quotaError = `wham/usage HTTP ${res.status}`;
        return { quota: cachedQuota, error: quotaError };
      }
      const data = await res.json();
      const mapWin = (w) => {
        if (!w) return null;
        const sec = Number(w.limit_window_seconds || 0);
        return {
          usedPercent: Number(w.used_percent ?? 0),
          remainingPercent: Math.max(0, Number((100 - Number(w.used_percent ?? 0)).toFixed(1))),
          windowLabel: sec >= 500_000 ? `${Math.round(sec / 86400)}天窗口` : `${Math.round(sec / 3600)}小时窗口`,
          resetAfterSeconds: Number(w.reset_after_seconds || 0),
          resetAt: Number(w.reset_at || 0) * 1000,
        };
      };
      cachedQuota = {
        fetchedAt: Date.now(),
        planType: data?.plan_type || 'unknown',
        allowed: data?.rate_limit?.allowed !== false,
        limitReached: Boolean(data?.rate_limit?.limit_reached),
        primary: mapWin(data?.rate_limit?.primary_window),
        secondary: mapWin(data?.rate_limit?.secondary_window),
        resetCredits: Number(data?.rate_limit_reset_credits?.available_count ?? 0),
      };
      quotaError = '';
      return { quota: cachedQuota, error: '' };
    } catch (err) {
      quotaError = err?.name === 'AbortError' ? '额度查询超时' : err?.message || 'quota fetch failed';
      return { quota: cachedQuota, error: quotaError };
    }
  }

  async function scanUnmanagedCodexProcesses(managedPids = new Set()) {
    try {
      const { stdout } = await execFileAsync(
        'ps',
        ['-axo', 'pid=,ppid=,pcpu=,rss=,etime=,command='],
        { timeout: 2500, maxBuffer: 6 * 1024 * 1024 }
      );
      const byPid = new Map();
      for (const line of stdout.split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
        if (!m) continue;
        byPid.set(Number(m[1]), {
          pid: Number(m[1]),
          ppid: Number(m[2]),
          pcpu: Number(m[3]) || 0,
          rssMb: Number(((Number(m[4]) || 0) / 1024).toFixed(1)),
          etime: m[5],
          command: m[6],
        });
      }

      const unmanaged = [];
      let daemonsCount = 0;

      for (const p of byPid.values()) {
        if (!isCodexCli(p.command)) continue;
        if (managedPids.has(p.pid)) continue;
        if (/\b(exec-server|app-server)\b/.test(p.command)) {
          daemonsCount += 1;
          continue;
        }
        // Check ancestor origin
        let origin = 'other';
        let cur = byPid.get(p.ppid);
        for (let i = 0; i < 12 && cur; i++) {
          if (/antigravity|language_server|gemini/i.test(cur.command)) {
            origin = 'gemini';
            break;
          }
          if (/Terminal\.app|iTerm|Warp|kitty|tmux|Ghostty/i.test(cur.command)) {
            origin = 'terminal';
            break;
          }
          cur = byPid.get(cur.ppid);
        }
        const cmd = unescapePs(p.command);
        const model = (cmd.match(/(?:-m|--model)(?:\s+|=)["']?([^\s"']+)["']?/) || [])[1] || 'default';
        const cwd = (cmd.match(/(?:-C|--cd)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/) || []).slice(1).find(Boolean) || '';
        unmanaged.push({
          pid: p.pid,
          ppid: p.ppid,
          origin,
          ephemeral: /--ephemeral/.test(cmd),
          model,
          cwd,
          cwdName: cwd ? basename(cwd) : '',
          pcpu: p.pcpu,
          rssMb: p.rssMb,
          etime: p.etime,
          commandPreview: cmd.slice(0, 220),
        });
      }

      return { unmanaged, daemonsCount };
    } catch {
      return { unmanaged: [], daemonsCount: 0 };
    }
  }

  function killUnmanagedPid(pid, managedPids = new Set()) {
    const n = Number.parseInt(String(pid), 10);
    if (!Number.isInteger(n) || n <= 1) throw new Error('无效 PID');
    if (managedPids.has(n)) throw new Error('请通过 Swarm Worker 终止按钮停止受管 Worker');
    process.kill(n, 'SIGTERM');
    return { ok: true, pid: n };
  }

  return {
    getQuota,
    scanUnmanagedCodexProcesses,
    killUnmanagedPid,
  };
}
