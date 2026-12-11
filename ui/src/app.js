import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Codex Swarm', version: '1.2.0' }, {});

const state = {
  data: null,
  selectedSwarmId: '', // '' => Global Multi-Conversation Overview (unless selectedSubagentId set)
  selectedSubagentId: '', // non-empty => Standalone Subagent Monitor View
  overviewFilter: 'all', // all | swarm | subagent
  swarmTab: 'overview', // overview | board | members | graph | raw
  graphMode: 'mentions', // mentions | hive
  rawTab: 'members', // members | board | plan
  boardSearch: '',
  boardAgent: '',
  paused: false,
  inFlight: false,
  toastTimer: null,
  // Replay player state for Graph / Hive
  replayLive: true,
  replayIndex: 0, // 1..N when not live
  replayPlaying: false,
  replayTimer: null,
  wingFrame: 0,
};

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

function fmtTime(ms) {
  if (!ms) return '-';
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

function statusLabel(st) {
  const map = {
    working: '运行中',
    queued: '排队中',
    waiting: '待命中',
    done: '已完成',
    failed: '失败',
    killed: '已终止',
    stopped: '已停止',
  };
  return map[st] || st || '-';
}

function formatMentionsHtml(text) {
  return esc(text).replace(
    /(^|[\s([{"'`])(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31})\b/g,
    '$1<span class="mention">$2</span>'
  );
}

/* ---------- Pixel-art Swarm Bee Sprites (inspired by native Antigravity hive.js) ---------- */
const HUE_TABLE = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60];
function nameHash(s) {
  let h = 7;
  for (const ch of String(s || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}
function hueOf(name) {
  return name === 'coordinator' ? 46 : HUE_TABLE[nameHash(name) % HUE_TABLE.length];
}
function hsl2hex(h, s, l) {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return '#' + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
}
function colorOfMember(name) {
  return name === 'coordinator' ? '#8b5cf6' : hsl2hex(hueOf(name), 78, 58);
}

const beeCache = new Map();
function beeDataUrl(name, status, frame = 0) {
  const mode = status === 'working' ? `work-${frame % 2}` : status === 'failed' || status === 'killed' ? 'err' : 'rest';
  const key = `${name}:${mode}`;
  if (beeCache.has(key)) return beeCache.get(key);

  const W = 22;
  const H = 18;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const c = cv.getContext('2d');
  if (!c) return '';
  c.imageSmoothingEnabled = false;

  const h = hueOf(name);
  const hi = hsl2hex(h, 88, 72);
  const mid = hsl2hex(h, 78, 56);
  const sh = hsl2hex(h, 58, 40);
  const ol = '#1e1b29';
  const stripe = '#1d1b24';
  const queen = name === 'coordinator';
  const flying = mode.startsWith('work');
  const asleep = mode === 'rest';

  const px = (x, y, col) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    c.fillStyle = col;
    c.fillRect(x, y, 1, 1);
  };

  // Wings
  const wingColor = 'rgba(220,238,255,0.88)';
  const wingEdge = 'rgba(130,155,195,0.92)';
  const wingRows = !flying
    ? [[5, 14, 17], [6, 13, 18]]
    : frame % 2 === 0
    ? [[1, 12, 15], [2, 11, 16], [3, 11, 15], [4, 12, 14]]
    : [[3, 12, 17], [4, 12, 18], [5, 13, 17]];
  for (const [y, x0, x1] of wingRows) {
    for (let x = x0; x <= x1; x++) px(x, y, x === x0 || x === x1 ? wingEdge : wingColor);
  }

  // Body ellipse
  const cx = 11;
  const cy = 10.5;
  const rx = 7.2;
  const ry = 4.6;
  const inside = (x, y) => {
    const nx = (x + 0.5 - cx) / rx;
    const ny = (y + 0.5 - cy) / ry;
    return nx * nx + ny * ny <= 1;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!inside(x, y)) continue;
      const ny = (y + 0.5 - cy) / ry;
      const u = x + 0.5 + 1.0 * ny * ny;
      const isStripe = (u > 10.7 && u < 12.6) || (u > 14.3 && u < 16.1);
      if (isStripe) px(x, y, stripe);
      else if (y < 9) px(x, y, hi);
      else if (y < 13) px(x, y, mid);
      else px(x, y, sh);
    }
  }
  // Outline
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (inside(x, y)) continue;
      if (dirs.some(([dx, dy]) => inside(x + dx, y + dy))) px(x, y, ol);
    }
  }
  // Stinger
  px(19, 10, ol);
  px(20, 10, ol);
  // Eyes / face
  if (asleep) {
    px(6, 10, ol);
    px(7, 10, ol);
    // Zzz
    [[1, 1], [2, 1], [3, 1], [2, 2], [1, 3], [2, 3], [3, 3]].forEach(([x, y]) => px(x, y, '#94a3b8'));
  } else if (mode === 'err') {
    px(6, 9, '#ef4444');
    px(7, 10, '#ef4444');
    px(7, 9, '#ef4444');
    px(6, 10, '#ef4444');
  } else {
    px(6, 9, '#ffffff');
    px(7, 9, ol);
    px(6, 10, ol);
    px(7, 10, ol);
  }
  // Cheek blush
  px(5, 11, 'rgba(255,128,150,0.65)');
  // Crown for Queen Coordinator, antennae for Codex Workers
  if (queen) {
    [[5, 5], [6, 5], [7, 5], [8, 5], [9, 5]].forEach(([x, y]) => px(x, y, '#f59e0b'));
    px(5, 4, '#fde68a');
    px(7, 3, '#fde68a');
    px(9, 4, '#fde68a');
    px(7, 5, '#ec4899');
  } else {
    [[7, 5], [6, 4], [5, 3], [9, 5], [9, 4], [8, 3]].forEach(([x, y]) => px(x, y, ol));
  }

  const url = cv.toDataURL('image/png');
  beeCache.set(key, url);
  return url;
}

function beeImgTag(name, status, { small = false } = {}) {
  const src = beeDataUrl(name, status, state.wingFrame);
  const cls = `bee-sprite${small ? ' sm' : ''}${status === 'working' ? ' working' : ''}`;
  return `<img class="${cls}" src="${src}" alt="@${esc(name)}" />`;
}

function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3000);
}

function parseToolPayload(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object' && Object.keys(res.structuredContent).length > 0) {
    return res.structuredContent;
  }
  const blocks = Array.isArray(res?.content) ? res.content : [];
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim().startsWith('{')) {
      try {
        return JSON.parse(b.text);
      } catch {
        // ignore
      }
    }
  }
  return null;
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res?.content?.[0]?.text || '调用失败';
    throw new Error(errText);
  }
  return parseToolPayload(res) || {};
}

async function refresh({ refreshQuota = false, force = false } = {}) {
  if (state.inFlight && !force) return;
  state.inFlight = true;
  try {
    const data = await callTool('app_get_dashboard', {
      swarm_id: state.selectedSwarmId || undefined,
      subagent_id: state.selectedSubagentId || undefined,
      refresh_quota: refreshQuota,
    });
    if (data && Array.isArray(data.swarms) && data.totals) {
      state.data = data;
      render();
    }
  } catch (err) {
    const syncEl = $('syncText');
    if (syncEl) syncEl.textContent = `同步异常: ${err.message}`;
  } finally {
    state.inFlight = false;
  }
}

function renderRail(d) {
  const liveCount =
    (d.totals.workingWorkers || 0) +
    (d.totals.workingSubagents || 0) +
    (d.totals.unmanagedProcesses || 0);
  $('railPulse').className = `pulse${liveCount > 0 ? ' live' : ''}`;
  $('syncText').textContent = `${d.uiVersion ? `v${d.uiVersion} · ` : ''}${fmtTime(d.serverTime)}${state.paused ? ' · 已暂停' : ''}`;

  const parts = [];
  parts.push(`
    <button type="button" class="nav-item${!state.selectedSwarmId && !state.selectedSubagentId ? ' active' : ''}" data-select-home="1">
      <div class="row">
        <strong style="font-size:12.5px;">⚡ 全局总览看板</strong>
        <span class="badge ${liveCount > 0 ? 'working' : ''}">${liveCount} 活跃</span>
      </div>
      <div class="small muted">${d.totals.swarmsTotal} 蜂群 · ${d.totals.subagentsTotal || 0} Subagent</div>
    </button>
  `);

  for (const conv of d.byConversation) {
    const liveInConv = (conv.workingWorkers || 0) + (conv.workingSubagents || 0);
    const totalInConv = (conv.totalWorkers || 0) + (conv.totalSubagents || 0);
    parts.push(`
      <div class="conv-group-title">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(conv.conversationId)}">💬 ${esc(conv.conversationTitle)}</span>
        <span class="mono">${liveInConv}/${totalInConv}</span>
      </div>
    `);
    for (const s of conv.swarms || []) {
      const active = state.selectedSwarmId === s.swarmId;
      parts.push(`
        <button type="button" class="nav-item${active ? ' active' : ''}" data-select-swarm="${esc(s.swarmId)}">
          <div class="row">
            <span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">🐝 ${esc(s.title)}</span>
            ${s.counts.working > 0
              ? `<span class="badge working">${s.counts.working} 跑</span>`
              : s.counts.failed > 0
              ? `<span class="badge failed">${s.counts.failed} 错</span>`
              : `<span class="badge">${s.counts.total} 人</span>`}
          </div>
          <div class="small muted mono">${fmtNum(s.tokens.total)} tok · ${s.boardCount} 消息</div>
        </button>
      `);
    }
    for (const sa of conv.subagents || []) {
      const active = state.selectedSubagentId === sa.subagentId;
      parts.push(`
        <button type="button" class="nav-item${active ? ' active' : ''}" data-select-subagent="${esc(sa.subagentId)}">
          <div class="row">
            <span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">🤖 ${esc(sa.role)}</span>
            <span class="badge ${esc(sa.status)}">${statusLabel(sa.status)}</span>
          </div>
          <div class="small muted mono">${fmtNum(sa.tokens?.total || 0)} tok · ${sa.turns?.length || 0} 轮</div>
        </button>
      `);
    }
  }

  $('railList').innerHTML = parts.join('');

  // Bottom remaining quota widget (green = remaining)
  const q = d.quota;
  if (q?.primary) {
    const rem = Number(q.primary.remainingPercent ?? Math.max(0, 100 - Number(q.primary.usedPercent || 0)));
    const cls = rem <= 15 ? ' danger' : rem <= 40 ? ' warn' : '';
    $('railQuota').innerHTML = `
      <div class="row small">
        <span class="muted">Codex 剩余额度 (${esc(q.planType)})</span>
        <strong class="mono">${rem}%</strong>
      </div>
      <div class="bar-track"><div class="bar-fill${cls}" style="width:${Math.min(100, Math.max(0, rem))}%"></div></div>
      <div class="row small muted">
        <span>重置 ${fmtDur(q.primary.resetAfterSeconds)}</span>
        <span>Reset: ${q.resetCredits}</span>
      </div>
    `;
  } else {
    $('railQuota').innerHTML = `<div class="small muted">${esc(d.quotaError || '暂无官方额度数据')}</div>`;
  }
}

function renderGlobalOverview(d) {
  const q = d.quota;
  const rem = q?.primary ? Number(q.primary.remainingPercent ?? Math.max(0, 100 - Number(q.primary.usedPercent || 0))) : null;
  const used = q?.primary ? Number(q.primary.usedPercent || 0) : null;
  const cacheRate =
    d.totals.totalTokens > 0
      ? ((d.totals.cachedTokens / Math.max(1, d.totals.totalTokens)) * 100).toFixed(1)
      : '0';

  $('mainHead').innerHTML = `
    <div>
      <div style="font-weight:700;font-size:15px;">Codex Swarm & Subagent 全局总览</div>
      <div class="small muted">双模式统一监控：🐝 蜂群协作（/codex-swarm） + 🤖 普通 Subagent（/codex-subagent）</div>
    </div>
    <div class="chips">
      <div class="tabs">
        <button type="button" class="tab${state.overviewFilter === 'all' ? ' active' : ''}" data-ov-filter="all">全部</button>
        <button type="button" class="tab${state.overviewFilter === 'swarm' ? ' active' : ''}" data-ov-filter="swarm">🐝 蜂群 (${d.totals.swarmsTotal})</button>
        <button type="button" class="tab${state.overviewFilter === 'subagent' ? ' active' : ''}" data-ov-filter="subagent">🤖 Subagent (${d.totals.subagentsTotal || 0})</button>
      </div>
      <button type="button" class="sm" id="btnTogglePause">${state.paused ? '恢复刷新' : '暂停'}</button>
      <button type="button" class="sm primary" id="btnRefreshNow">刷新</button>
    </div>
  `;

  const filteredConvs = d.byConversation.filter((conv) => {
    if (state.overviewFilter === 'swarm') return (conv.swarms || []).length > 0;
    if (state.overviewFilter === 'subagent') return (conv.subagents || []).length > 0;
    return true;
  });

  const convCards = filteredConvs.length
    ? filteredConvs
        .map((conv) => {
          const showSwarms = state.overviewFilter !== 'subagent' && (conv.swarms || []).length > 0;
          const showSubs = state.overviewFilter !== 'swarm' && (conv.subagents || []).length > 0;
          const liveConv = (conv.workingWorkers || 0) + (conv.workingSubagents || 0);
          return `
          <div class="card">
            <div class="row">
              <div>
                <div style="font-weight:700;font-size:13.5px;">💬 ${esc(conv.conversationTitle)}</div>
                <div class="small muted mono">${esc(conv.conversationId)}${conv.workspaceCwd ? ` · ${esc(conv.workspaceCwd)}` : ''}</div>
              </div>
              <div class="chips">
                ${(conv.swarms || []).length ? `<span class="badge gemini">🐝 ${conv.swarms.length} 蜂群</span>` : ''}
                ${(conv.subagents || []).length ? `<span class="badge wt">🤖 ${conv.subagents.length} Subagent</span>` : ''}
                <span class="badge ${liveConv > 0 ? 'working' : ''}">${liveConv} 运行</span>
                <span class="badge mono">${fmtNum(conv.totalTokens)} tok</span>
              </div>
            </div>
            <div class="cards-grid">
              ${showSwarms
                ? conv.swarms
                    .map(
                      (s) => `
                  <div class="card clickable" style="background:var(--cs-bg);padding:10px 12px;border-left:3px solid var(--cs-gemini);" data-select-swarm="${esc(s.swarmId)}">
                    <div class="row">
                      <strong>🐝 ${esc(s.title)}</strong>
                      <span class="badge ${s.counts.working > 0 ? 'working' : s.counts.failed > 0 ? 'failed' : 'waiting'}">
                        ${s.counts.working > 0 ? `${s.counts.working} 运行中` : `${s.counts.total} Worker`}
                      </span>
                    </div>
                    ${s.goal?.title ? `<div class="small muted">🎯 ${esc(s.goal.title)}</div>` : ''}
                    <div class="chips">
                      ${beeImgTag('coordinator', s.counts.working > 0 ? 'working' : 'waiting', { small: true })}
                      ${s.workersPreview
                        .slice(0, 6)
                        .map(
                          (w) =>
                            `<span class="badge ${esc(w.status)}">${beeImgTag(w.name, w.status, { small: true })}@${esc(w.name)}</span>`
                        )
                        .join('') || '<span class="small muted">暂无 Worker</span>'}
                    </div>
                    ${s.lastPostPreview ? `<div class="small muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(s.lastPostPreview)}</div>` : ''}
                  </div>
                `
                    )
                    .join('')
                : ''}
              ${showSubs
                ? conv.subagents
                    .map(
                      (sa) => `
                  <div class="card clickable" style="background:var(--cs-bg);padding:10px 12px;border-left:3px solid var(--cs-cyan);" data-select-subagent="${esc(sa.subagentId)}">
                    <div class="row">
                      <div class="chips">
                        ${beeImgTag(sa.role, sa.status, { small: true })}
                        <strong>🤖 ${esc(sa.role)}</strong>
                      </div>
                      <span class="badge ${esc(sa.status)}">${statusLabel(sa.status)}</span>
                    </div>
                    <div class="chips">
                      <span class="badge mono">${esc(sa.model || 'default')}</span>
                      ${sa.workspaceMode === 'worktree' ? `<span class="badge wt">🌿 worktree</span>` : ''}
                      <span class="small mono muted">${fmtDur(sa.durationSec)} · ${fmtNum(sa.tokens?.total || 0)} tok · ${sa.turns?.length || 0} 轮</span>
                    </div>
                    <div class="small ${sa.status === 'working' ? 'shimmer-text' : 'muted'}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(sa.activity || sa.promptPreview || '-')}</div>
                  </div>
                `
                    )
                    .join('')
                : ''}
            </div>
          </div>
        `;
        })
        .join('')
    : `
      <div class="empty">
        <div style="font-weight:650;margin-bottom:6px;">当前筛选下暂无受管 Codex 任务</div>
        <div class="small">
          • 复杂多模块协作：对 Gemini 说 <strong style="color:var(--cs-fg);">“用 codex-swarm 蜂群模式完成这个任务”</strong><br/>
          • 轻量单任务委派：对 Gemini 说 <strong style="color:var(--cs-fg);">“用 codex-subagent 帮我查一下这个问题”</strong>
        </div>
      </div>
    `;

  const unmanagedHtml = d.unmanagedProcesses.length
    ? `
      <div class="card">
        <div class="row">
          <strong>本机其他 Codex CLI 进程（未归属蜂群）</strong>
          <span class="badge gemini">${d.unmanagedProcesses.length} 个运行中</span>
        </div>
        ${d.unmanagedProcesses
          .map(
            (p) => `
          <div class="row" style="padding:7px 9px;border-radius:8px;background:var(--cs-bg);border:1px solid var(--cs-border-2);">
            <div style="min-width:0;flex:1;">
              <div class="chips">
                <span class="badge ${p.origin === 'gemini' ? 'gemini' : ''}">${p.origin === 'gemini' ? '✦ Gemini' : esc(p.origin)}</span>
                <span class="badge mono">${esc(p.model)}</span>
                ${p.ephemeral ? '<span class="badge queued">ephemeral</span>' : ''}
                <span class="small mono muted">PID ${p.pid} · ${esc(p.etime)} · CPU ${p.pcpu}% · ${p.rssMb}MB</span>
              </div>
              <div class="small muted mono" style="margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(p.cwd || p.commandPreview)}</div>
            </div>
            <button type="button" class="sm danger" data-kill-pid="${p.pid}">终止</button>
          </div>
        `
          )
          .join('')}
      </div>
    `
    : '';

  $('mainBody').innerHTML = `
    <section class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label"><span>运行中 Codex 实例</span><span class="mono">槽位 ${d.concurrency.running}/${d.concurrency.maxConcurrent}</span></div>
        <div class="kpi-val">${(d.totals.workingWorkers || 0) + (d.totals.workingSubagents || 0) + (d.totals.unmanagedProcesses || 0)}</div>
        <div class="kpi-sub">蜂群 ${d.totals.workingWorkers} · Subagent ${d.totals.workingSubagents || 0} · 裸进程 ${d.totals.unmanagedProcesses}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label"><span>Codex 剩余额度</span><span class="mono">${esc(q?.planType || '-')}</span></div>
        <div class="kpi-val">${rem !== null ? `${rem}%` : '--'}</div>
        <div class="bar-track"><div class="bar-fill${rem !== null && rem <= 15 ? ' danger' : rem !== null && rem <= 40 ? ' warn' : ''}" style="width:${rem ?? 0}%"></div></div>
        <div class="kpi-sub">${q?.primary ? `已用 ${used}% · 重置 ${fmtDur(q.primary.resetAfterSeconds)}` : esc(d.quotaError || '暂无数据')}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label"><span>蜂群 / 普通 Subagent</span></div>
        <div class="kpi-val">${d.totals.swarmsTotal} / ${d.totals.subagentsTotal || 0}</div>
        <div class="kpi-sub">覆盖 ${d.totals.conversationsCount} 个对话 · Worker ${d.totals.totalWorkers}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label"><span>累计 Codex Token</span></div>
        <div class="kpi-val">${fmtNum(d.totals.totalTokens)}</div>
        <div class="kpi-sub">缓存占比 ${cacheRate}% · 省下 Antigravity 额度</div>
      </div>
    </section>

    <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:var(--cs-fg-2);">按对话查看唤起的 Codex 蜂群与 Subagent</div>
    ${convCards}
    ${unmanagedHtml}
  `;

  $('composerForm').hidden = true;
}

/* ---------- Visualizations: Donut Chart, Token Bars, Directed Curved Graph ---------- */
function renderDonutSvg(counts) {
  const total = Math.max(1, counts.total || 0);
  const segs = [
    { val: counts.working || 0, color: '#10b981', label: '运行中' },
    { val: counts.waiting || 0, color: '#06b6d4', label: '待命/完成' },
    { val: counts.failed || 0, color: '#ef4444', label: '失败' },
    { val: counts.killed || 0, color: '#64748b', label: '已终止' },
  ];
  const r = 36;
  const C = 2 * Math.PI * r;
  let offset = 0;
  const circles = segs
    .filter((s) => s.val > 0)
    .map((s) => {
      const len = (s.val / total) * C;
      const el = `<circle cx="48" cy="48" r="${r}" fill="none" stroke="${s.color}" stroke-width="10" stroke-dasharray="${len.toFixed(1)} ${(C - len).toFixed(1)}" stroke-dashoffset="${(-offset).toFixed(1)}" transform="rotate(-90 48 48)" />`;
      offset += len;
      return el;
    })
    .join('');

  const legend = segs
    .map(
      (s) =>
        `<div class="row small" style="gap:6px;"><span style="display:inline-flex;align-items:center;gap:5px;"><i style="width:8px;height:8px;border-radius:50%;background:${s.color};display:inline-block;"></i>${s.label}</span><strong class="mono">${s.val}</strong></div>`
    )
    .join('');

  return `
    <div class="donut-wrap">
      <svg class="donut-svg" viewBox="0 0 96 96">
        <circle cx="48" cy="48" r="${r}" fill="none" stroke="rgba(127,127,127,0.18)" stroke-width="10" />
        ${circles}
        <text x="48" y="45" text-anchor="middle" fill="var(--cs-fg)" font-size="17" font-weight="700">${counts.total}</text>
        <text x="48" y="59" text-anchor="middle" fill="var(--cs-fg-2)" font-size="9.5">Workers</text>
      </svg>
      <div style="display:flex;flex-direction:column;gap:4px;min-width:92px;">${legend}</div>
    </div>
  `;
}

function renderTokenBars(workerList) {
  if (!workerList.length) return '<div class="small muted">暂无 Worker 消耗数据</div>';
  const maxTok = Math.max(1, ...workerList.map((w) => Number(w.tokens?.total || 0)));
  return `<div class="hbar-list">
    ${workerList
      .map((w) => {
        const tot = Number(w.tokens?.total || 0);
        const cached = Math.min(tot, Number(w.tokens?.cached || 0));
        const pctTot = Math.max(tot > 0 ? 4 : 0, (tot / maxTok) * 100);
        const pctCached = tot > 0 ? (cached / tot) * pctTot : 0;
        const pctFresh = Math.max(0, pctTot - pctCached);
        return `
          <div class="hbar-item">
            <div class="row small">
              <span class="chips">${beeImgTag(w.name, w.status, { small: true })}<strong class="mono">@${esc(w.name)}</strong><span class="muted">${fmtDur(w.durationSec)}</span></span>
              <span class="mono muted">${fmtNum(tot)} tok${cached ? ` (缓存 ${Math.round((cached / Math.max(1, tot)) * 100)}%)` : ''}</span>
            </div>
            <div class="hbar-track">
              <div class="hbar-fill-cached" style="width:${pctCached.toFixed(1)}%"></div>
              <div class="hbar-fill-fresh" style="width:${pctFresh.toFixed(1)}%"></div>
            </div>
          </div>
        `;
      })
      .join('')}
  </div>`;
}

function computeGraphFromPosts(members, postsSlice) {
  const names = Object.keys(members);
  const edgeMap = new Map();
  const postCounts = {};
  const lastPost = postsSlice.length ? postsSlice[postsSlice.length - 1] : null;
  const activeEdges = new Set();

  for (const p of postsSlice) {
    postCounts[p.agent] = (postCounts[p.agent] || 0) + 1;
    for (const target of p.mentions || []) {
      if (target === 'all') {
        for (const n of names) {
          if (n !== p.agent) {
            const k = `${p.agent}->${n}:all`;
            const cur = edgeMap.get(k) || { from: p.agent, to: n, viaAll: true, count: 0 };
            cur.count += 1;
            edgeMap.set(k, cur);
            if (p === lastPost) activeEdges.add(k);
          }
        }
      } else if (members[target] && target !== p.agent) {
        const k = `${p.agent}->${target}:direct`;
        const cur = edgeMap.get(k) || { from: p.agent, to: target, viaAll: false, count: 0 };
        cur.count += 1;
        edgeMap.set(k, cur);
        if (p === lastPost) activeEdges.add(k);
      }
    }
  }

  return {
    nodes: names.map((n) => ({
      name: n,
      role: members[n].role,
      status: members[n].status,
      model: members[n].model,
      posts: postCounts[n] || 0,
      isSender: lastPost?.agent === n,
      isMentioned: Boolean(lastPost?.mentions?.includes(n) || (lastPost?.mentions?.includes('all') && lastPost?.agent !== n)),
    })),
    edges: [...edgeMap.entries()].map(([k, e]) => ({ ...e, active: activeEdges.has(k) })),
    lastPost,
  };
}

function renderDirectedGraphSvg(graph) {
  const nodes = graph.nodes || [];
  if (!nodes.length) return '<div class="empty">暂无成员节点</div>';

  const w = 720;
  const h = 360;
  const cx = w / 2;
  const coords = new Map();

  const coordNode = nodes.find((n) => n.role === 'coordinator') || nodes[0];
  const others = nodes.filter((n) => n.name !== coordNode.name);
  coords.set(coordNode.name, { x: cx, y: others.length ? 74 : h / 2 });

  others.forEach((n, idx) => {
    const t = others.length === 1 ? 0.5 : idx / (others.length - 1);
    const spread = Math.min(540, 240 + others.length * 110);
    const x = cx - spread / 2 + t * spread;
    const arcLift = others.length > 2 ? Math.sin(t * Math.PI) * 32 : 0;
    coords.set(n.name, { x, y: 258 + arcLift });
  });

  const statusColor = (n) => {
    if (n.role === 'coordinator') return '#8b5cf6';
    if (n.status === 'working') return '#10b981';
    if (n.status === 'queued') return '#f59e0b';
    if (n.status === 'failed' || n.status === 'killed') return '#ef4444';
    return '#06b6d4';
  };

  // Curved bezier edges so A->B and B->A separate gracefully!
  const edgesSvg = (graph.edges || [])
    .map((e) => {
      const a = coords.get(e.from);
      const b = coords.get(e.to);
      if (!a || !b) return '';
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      // Perpendicular curve offset so opposite directions bow apart
      const curve = 28;
      const nx = -dy / dist;
      const ny = dx / dist;
      const mx = (a.x + b.x) / 2 + nx * curve;
      const my = (a.y + b.y) / 2 + ny * curve;
      // Shorten start & end so arrowhead stops cleanly at node card border
      const padStart = 32;
      const padEnd = 42;
      const sx = a.x + (dx / dist) * padStart;
      const sy = a.y + (dy / dist) * padStart;
      const ex = b.x - (dx / dist) * padEnd;
      const ey = b.y - (dy / dist) * padEnd;
      const strokeW = Math.min(4.5, 1.6 + e.count * 0.65);
      const strokeCol = e.active ? '#10b981' : e.viaAll ? '#8b5cf6' : '#38bdf8';
      const cls = e.active ? ' class="edge-flow"' : '';
      const dash = !e.active && e.viaAll ? ' stroke-dasharray="5 4"' : '';
      const marker = e.active ? 'url(#arrow-active)' : e.viaAll ? 'url(#arrow-all)' : 'url(#arrow-dir)';
      const lx = (sx + 2 * mx + ex) / 4;
      const ly = (sy + 2 * my + ey) / 4;
      return `
        <path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}"
              fill="none" stroke="${strokeCol}" stroke-opacity="${e.active ? '0.95' : '0.62'}"
              stroke-width="${strokeW.toFixed(1)}"${dash}${cls} marker-end="${marker}" />
        <g transform="translate(${lx.toFixed(1)}, ${ly.toFixed(1)})">
          <rect x="-14" y="-9" width="28" height="18" rx="9" fill="var(--cs-bg)" stroke="${strokeCol}" stroke-width="1" />
          <text x="0" y="3.5" text-anchor="middle" fill="var(--cs-fg)" font-size="10" font-weight="700">×${e.count}</text>
        </g>
      `;
    })
    .join('');

  const nodesSvg = nodes
    .map((n) => {
      const pt = coords.get(n.name);
      const col = statusColor(n);
      const beeUrl = beeDataUrl(n.name, n.status, state.wingFrame);
      const glow = n.isSender || n.isMentioned ? `filter="url(#node-glow)"` : '';
      return `
        <g transform="translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})" style="cursor:pointer;" data-graph-node="${esc(n.name)}" ${glow}>
          <rect x="-78" y="-28" width="156" height="56" rx="13" fill="var(--cs-bg)" stroke="${col}" stroke-width="${n.isSender ? '3' : '2'}" />
          <image href="${beeUrl}" x="-68" y="-14" width="32" height="26" style="image-rendering:pixelated;" />
          <text x="12" y="-4" text-anchor="middle" fill="var(--cs-fg)" font-size="12.5" font-weight="700">@${esc(n.name)}</text>
          <text x="12" y="14" text-anchor="middle" fill="var(--cs-fg-2)" font-size="10.5">${esc(n.role === 'coordinator' ? 'Queen Gemini' : statusLabel(n.status))} · ${n.posts} 帖</text>
        </g>
      `;
    })
    .join('');

  return `
    <svg class="graph-svg" viewBox="0 0 ${w} ${h}">
      <defs>
        <marker id="arrow-dir" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#38bdf8" />
        </marker>
        <marker id="arrow-all" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#8b5cf6" />
        </marker>
        <marker id="arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 1 L 9.5 5 L 0 9 z" fill="#10b981" />
        </marker>
        <filter id="node-glow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="0" stdDeviation="4" flood-color="#10b981" flood-opacity="0.45" />
        </filter>
      </defs>
      ${edgesSvg}
      ${nodesSvg}
    </svg>
  `;
}

function stopReplayTimer() {
  state.replayPlaying = false;
  if (state.replayTimer) {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
  }
}

function renderSwarmDetail(d) {
  const detail =
    (d.selectedDetail && d.selectedDetail.summary?.swarmId === state.selectedSwarmId ? d.selectedDetail : null) ||
    d.detailsById?.[state.selectedSwarmId] ||
    d.selectedDetail;
  if (!detail) {
    state.selectedSwarmId = '';
    renderGlobalOverview(d);
    return;
  }

  const { summary, members, board, plan, raw } = detail;
  const workerList = Object.values(members).filter((m) => m.role !== 'coordinator');

  $('mainHead').innerHTML = `
    <div style="min-width:0;">
      <div class="chips">
        <button type="button" class="sm" data-select-swarm="">← 总览</button>
        <strong style="font-size:15px;">${esc(summary.title)}</strong>
        <span class="badge gemini">💬 ${esc(summary.conversationTitle)}</span>
        <span class="badge ${summary.counts.working > 0 ? 'working' : 'waiting'}">${summary.counts.working} 运行 / ${summary.counts.total} Worker</span>
      </div>
      ${summary.workspaceCwd ? `<div class="small muted mono" style="margin-top:4px;">📁 ${esc(summary.workspaceCwd)}</div>` : ''}
    </div>
    <div class="chips">
      <div class="tabs" role="tablist">
        <button type="button" class="tab${state.swarmTab === 'overview' ? ' active' : ''}" data-swarm-tab="overview">Overview</button>
        <button type="button" class="tab${state.swarmTab === 'board' ? ' active' : ''}" data-swarm-tab="board">Board (${board.length})</button>
        <button type="button" class="tab${state.swarmTab === 'members' ? ' active' : ''}" data-swarm-tab="members">Members (${workerList.length})</button>
        <button type="button" class="tab${state.swarmTab === 'graph' ? ' active' : ''}" data-swarm-tab="graph">Graph</button>
        <button type="button" class="tab${state.swarmTab === 'raw' ? ' active' : ''}" data-swarm-tab="raw">Raw</button>
      </div>
      <button type="button" class="sm" id="btnRefreshNow">刷新</button>
      <button type="button" class="sm danger" data-archive-swarm="${esc(summary.swarmId)}">归档</button>
    </div>
  `;

  $('composerForm').hidden = state.swarmTab !== 'board';
  const boardInp = $('composerInput');
  if (boardInp) {
    boardInp.placeholder = '发帖到共享消息板，输入 @worker 可直接唤醒并恢复该 Codex 会话…';
  }

  if (state.swarmTab === 'overview') {
    const failedWorkers = workerList.filter((w) => w.status === 'failed');
    const threads = plan?.threads?.length
      ? plan.threads
      : [{ id: 'default', title: '全部 Codex Workers', goal: plan?.goal?.line || '由 Gemini 协调的本机 Codex 执行小组', tasks: workerList.map((w) => w.name) }];

    $('mainBody').innerHTML = `
      ${plan?.goal?.title
        ? `<div class="card" style="border-left:3px solid var(--cs-gemini);">
            <div class="row">
              <div class="chips">${beeImgTag('coordinator', summary.counts.working > 0 ? 'working' : 'waiting')}<div><div style="font-size:15px;font-weight:700;">🎯 ${esc(plan.goal.title)}</div>${plan.goal.line ? `<div class="small muted">${esc(plan.goal.line)}</div>` : ''}</div></div>
              <button type="button" class="sm primary" data-swarm-tab="graph">打开可视化拓扑 →</button>
            </div>
          </div>`
        : ''}

      <div class="viz-row">
        <div class="card">
          <div class="small muted" style="font-weight:650;">状态分布环</div>
          ${renderDonutSvg(summary.counts)}
        </div>
        <div class="card">
          <div class="row">
            <span class="small muted" style="font-weight:650;">Worker Token & 缓存对比</span>
            <span class="small mono muted">总计 ${fmtNum(summary.tokens.total)} tok</span>
          </div>
          ${renderTokenBars(workerList)}
        </div>
      </div>

      ${failedWorkers.length
        ? `<div class="card" style="border-color:rgba(239,68,68,0.45);background:rgba(239,68,68,0.08);">
            <strong style="color:var(--cs-red);">⚠ ${failedWorkers.length} 个 Worker 执行异常</strong>
            ${failedWorkers.map((w) => `<div class="small mono">@${esc(w.name)}: ${esc(w.error || w.activity)}</div>`).join('')}
          </div>`
        : ''}

      <div class="cards-grid">
        ${threads
          .map(
            (th) => `
          <div class="card">
            <div class="row">
              <strong>${esc(th.title)}</strong>
              <span class="small mono muted">${th.tasks.length} workers</span>
            </div>
            ${th.goal ? `<div class="small muted">${esc(th.goal)}</div>` : ''}
            ${th.tasks
              .map((wName) => {
                const w = members[wName];
                if (!w) return `<div class="small muted">@${esc(wName)} (未创建)</div>`;
                const act = w.activity || plan?.tasks?.[w.name] || w.taskSummary || '-';
                return `
                  <div style="padding:8px 10px;border-radius:9px;background:var(--cs-bg);border:1px solid var(--cs-border-2);">
                    <div class="row">
                      <div class="chips">
                        ${beeImgTag(w.name, w.status, { small: true })}
                        <strong class="mono">@${esc(w.name)}</strong>
                        <span class="badge ${esc(w.status)}">${statusLabel(w.status)}</span>
                        ${w.workspaceMode === 'worktree' ? `<span class="badge wt">worktree</span>` : ''}
                      </div>
                      <span class="small mono muted">${fmtDur(w.durationSec)} · ${fmtNum(w.tokens?.total || 0)} tok</span>
                    </div>
                    <div class="small ${w.status === 'working' ? 'shimmer-text' : 'muted'}" style="margin-top:4px;">${esc(act)}</div>
                  </div>
                `;
              })
              .join('')}
          </div>
        `
          )
          .join('')}
      </div>
    `;
    return;
  }

  if (state.swarmTab === 'board') {
    const filtered = board.filter((p) => {
      if (state.boardAgent && p.agent !== state.boardAgent) return false;
      if (state.boardSearch && !p.text.toLowerCase().includes(state.boardSearch.toLowerCase())) return false;
      return true;
    });

    const agents = Object.keys(members);
    $('mainBody').innerHTML = `
      <div class="row">
        <input id="boardSearchInput" type="search" placeholder="搜索消息板…" value="${esc(state.boardSearch)}" style="flex:1;min-width:160px;" />
        <select id="boardAgentSelect">
          <option value="">全部成员</option>
          ${agents.map((a) => `<option value="${esc(a)}"${state.boardAgent === a ? ' selected' : ''}>@${esc(a)}</option>`).join('')}
        </select>
      </div>
      <div class="feed">
        ${filtered.length
          ? filtered
              .slice()
              .reverse()
              .map(
                (p) => `
              <div class="post kind-${esc(p.kind || 'post')}">
                <div class="row">
                  <div class="chips">
                    ${beeImgTag(p.agent, members[p.agent]?.status || 'waiting', { small: true })}
                    <strong class="mono">@${esc(p.agent)}</strong>
                    <span class="badge">${esc(p.kind || 'post')}</span>
                    <span class="small mono muted">#${p.seq}</span>
                  </div>
                  <span class="small mono muted">${fmtTime(p.ts)}</span>
                </div>
                <div class="post-body">${formatMentionsHtml(p.text)}</div>
              </div>
            `
              )
              .join('')
          : '<div class="empty">暂无消息</div>'}
      </div>
    `;

    $('boardSearchInput').addEventListener('input', (e) => {
      state.boardSearch = e.target.value;
      renderSwarmDetail(state.data);
    });
    $('boardAgentSelect').addEventListener('change', (e) => {
      state.boardAgent = e.target.value;
      renderSwarmDetail(state.data);
    });
    return;
  }

  if (state.swarmTab === 'members') {
    $('mainBody').innerHTML = `
      <div class="card" style="border-left:3px solid var(--cs-gemini);">
        <div class="row">
          <div class="chips">
            ${beeImgTag('coordinator', summary.counts.working > 0 ? 'working' : 'waiting')}
            <strong class="mono">@coordinator</strong>
            <span class="badge gemini">Gemini (Antigravity)</span>
          </div>
          <span class="small muted">负责拆解、派发与验收，不消耗重度执行额度</span>
        </div>
      </div>
      ${workerList.length
        ? workerList
            .map(
              (w) => `
          <div class="card">
            <div class="row">
              <div class="chips">
                ${beeImgTag(w.name, w.status)}
                <strong class="mono" style="font-size:13.5px;">@${esc(w.name)}</strong>
                <span class="badge ${esc(w.status)}">${statusLabel(w.status)}</span>
                <span class="badge mono">${esc(w.model || 'default')}${w.reasoningEffort ? ` · ${esc(w.reasoningEffort)}` : ''}</span>
                ${w.workspaceMode === 'worktree' ? `<span class="badge wt" title="${esc(w.worktreePath)}">🌿 ${esc(w.branchName)}</span>` : '<span class="badge">inherit</span>'}
                ${w.sessionId ? `<span class="small mono muted">sess:${esc(w.sessionId.slice(-8))}</span>` : ''}
              </div>
              <div class="chips">
                <button type="button" class="sm" data-inspect="output" data-worker="${esc(w.name)}">输出</button>
                <button type="button" class="sm" data-inspect="log" data-worker="${esc(w.name)}">日志</button>
                <button type="button" class="sm" data-inspect="diff" data-worker="${esc(w.name)}">Diff</button>
                ${w.worktreePath ? `<button type="button" class="sm primary" data-merge-worker="${esc(w.name)}">合并分支</button>` : ''}
                ${w.status !== 'killed' ? `<button type="button" class="sm danger" data-kill-worker="${esc(w.name)}">终止</button>` : ''}
              </div>
            </div>
            <div class="small muted mono">
              ${w.pid ? `PID ${w.pid} · ` : ''}执行 ${w.runCount || 0} 次 · 耗时 ${fmtDur(w.durationSec)} · Token ${fmtNum(w.tokens?.total || 0)} (缓存 ${fmtNum(w.tokens?.cached || 0)})
            </div>
            <div class="small ${w.status === 'working' ? 'shimmer-text' : ''}">${esc(w.activity || w.taskSummary || '-')}</div>
            ${w.cwd ? `<div class="small mono muted">📁 ${esc(w.cwd)}</div>` : ''}
          </div>
        `
            )
            .join('')
        : '<div class="empty">当前蜂群还没有 Codex Worker</div>'}
    `;
    return;
  }

  if (state.swarmTab === 'graph') {
    const totalPosts = board.length;
    const curStep = state.replayLive ? totalPosts : Math.max(1, Math.min(totalPosts, state.replayIndex || totalPosts));
    const slice = totalPosts > 0 ? board.slice(0, curStep) : [];
    const dynGraph = computeGraphFromPosts(members, slice);
    const activePost = dynGraph.lastPost;

    $('mainBody').innerHTML = `
      <div class="player-bar">
        <div class="chips">
          <button type="button" class="sm" data-replay="start" title="回到起点" ${totalPosts <= 1 ? 'disabled' : ''}>|◀</button>
          <button type="button" class="sm" data-replay="prev" title="上一条消息" ${curStep <= 1 ? 'disabled' : ''}>◀</button>
          <button type="button" class="sm primary" data-replay="play" title="自动回放" ${totalPosts <= 1 ? 'disabled' : ''}>${state.replayPlaying ? '⏸ 暂停' : '▶ 回放'}</button>
          <button type="button" class="sm" data-replay="next" title="下一条消息" ${curStep >= totalPosts ? 'disabled' : ''}>▶</button>
        </div>
        <input id="replaySlider" type="range" min="1" max="${Math.max(1, totalPosts)}" value="${Math.max(1, curStep)}" ${totalPosts <= 1 ? 'disabled' : ''} />
        <span class="small mono muted">${curStep}/${totalPosts}</span>
        <button type="button" class="sm ${state.replayLive ? 'primary' : ''}" data-replay="live">● Live</button>
        <div class="tabs">
          <button type="button" class="tab${state.graphMode === 'mentions' ? ' active' : ''}" data-graph-mode="mentions">Mentions 拓扑</button>
          <button type="button" class="tab${state.graphMode === 'hive' ? ' active' : ''}" data-graph-mode="hive">Hive 蜂巢</button>
        </div>
      </div>

      ${activePost
        ? `<div class="replay-caption">
            <div class="row">
              <div class="chips">
                ${beeImgTag(activePost.agent, members[activePost.agent]?.status || 'waiting', { small: true })}
                <strong class="mono">#${activePost.seq} @${esc(activePost.agent)}</strong>
                ${activePost.mentions?.length ? `<span class="small muted">→ ${activePost.mentions.map((m) => `@${esc(m)}`).join(', ')}</span>` : ''}
              </div>
              <span class="small mono muted">${fmtTime(activePost.ts)}</span>
            </div>
            <div class="small" style="margin-top:4px;">${esc(activePost.text.replace(/\s+/g, ' ').slice(0, 220))}</div>
          </div>`
        : ''}

      ${state.graphMode === 'mentions'
        ? `${renderDirectedGraphSvg(dynGraph)}
           <div class="row small muted">
             <span>🔵 实线箭头：定向 @mention（粗细 = 次数） · 🟣 虚线：@all 广播 · 🟢 流动高亮：当前步消息流向 · 点击节点可筛选该成员消息</span>
           </div>`
        : `<div class="hive-grid">
            ${Object.values(members)
              .map((m) => {
                const isHl = activePost && (activePost.agent === m.name || activePost.mentions?.includes(m.name));
                return `
                  <div class="hive-cell${isHl ? ' highlight' : ''}">
                    <div class="row">
                      <div class="chips">
                        ${beeImgTag(m.name, m.status)}
                        <strong class="mono">@${esc(m.name)}</strong>
                      </div>
                      <span class="badge ${m.role === 'coordinator' ? 'gemini' : esc(m.status)}">${m.role === 'coordinator' ? 'Coordinator' : statusLabel(m.status)}</span>
                    </div>
                    <div class="small mono muted">${esc(m.model || 'default')}${m.workspaceMode === 'worktree' ? ' · 🌿 worktree' : ''}</div>
                    <div class="small ${m.status === 'working' ? 'shimmer-text' : 'muted'}">${esc(m.activity || m.taskSummary || '就绪')}</div>
                    <div class="row small mono muted">
                      <span>${fmtDur(m.durationSec)}</span>
                      <span>${fmtNum(m.tokens?.total || 0)} tok</span>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>`}
    `;

    const slider = $('replaySlider');
    if (slider) {
      slider.addEventListener('input', (e) => {
        stopReplayTimer();
        state.replayLive = false;
        state.replayIndex = Number(e.target.value);
        renderSwarmDetail(state.data);
      });
    }
    return;
  }

  if (state.swarmTab === 'raw') {
    const content =
      state.rawTab === 'members'
        ? raw.membersJson
        : state.rawTab === 'plan'
        ? raw.planJson
        : raw.boardTail;
    $('mainBody').innerHTML = `
      <div class="row">
        <div class="tabs">
          <button type="button" class="tab${state.rawTab === 'members' ? ' active' : ''}" data-raw-tab="members">members.json</button>
          <button type="button" class="tab${state.rawTab === 'board' ? ' active' : ''}" data-raw-tab="board">board.jsonl</button>
          <button type="button" class="tab${state.rawTab === 'plan' ? ' active' : ''}" data-raw-tab="plan">plan.json</button>
        </div>
      </div>
      <pre class="code">${esc(content || '(empty)')}</pre>
    `;
  }
}

function renderSubagentDetail(d) {
  const sa = d.subagentsById?.[state.selectedSubagentId] || (d.subagents || []).find((x) => x.subagentId === state.selectedSubagentId);
  if (!sa) {
    state.selectedSubagentId = '';
    renderGlobalOverview(d);
    return;
  }

  $('mainHead').innerHTML = `
    <div style="min-width:0;">
      <div class="chips">
        <button type="button" class="sm" data-select-home="1">← 总览</button>
        ${beeImgTag(sa.role, sa.status, { small: true })}
        <strong style="font-size:15px;">🤖 ${esc(sa.role)}</strong>
        <span class="badge ${esc(sa.status)}">${statusLabel(sa.status)}</span>
        <span class="badge gemini">💬 ${esc(sa.conversationTitle)}</span>
        <span class="badge mono">${esc(sa.model || 'default')}${sa.reasoningEffort ? ` · ${esc(sa.reasoningEffort)}` : ''}</span>
        ${sa.workspaceMode === 'worktree' ? `<span class="badge wt">🌿 ${esc(sa.branchName)}</span>` : '<span class="badge">inherit</span>'}
      </div>
      <div class="small muted mono" style="margin-top:4px;">
        ID ${esc(sa.subagentId)} · ${sa.pid ? `PID ${sa.pid} · ` : ''}📁 ${esc(sa.cwd || sa.workspaceCwd || '-')}${sa.sessionId ? ` · sess:${esc(sa.sessionId.slice(-8))}` : ''}
      </div>
    </div>
    <div class="chips">
      <button type="button" class="sm" data-sa-op="output">输出</button>
      <button type="button" class="sm" data-sa-op="log">日志</button>
      <button type="button" class="sm" data-sa-op="diff">Diff</button>
      ${sa.worktreePath ? `<button type="button" class="sm primary" data-sa-op="merge">合并分支</button>` : ''}
      ${sa.status === 'working' || sa.status === 'queued'
        ? `<button type="button" class="sm danger" data-sa-op="kill">终止</button>`
        : `<button type="button" class="sm danger" data-sa-op="delete">删除记录</button>`}
      <button type="button" class="sm" id="btnRefreshNow">刷新</button>
    </div>
  `;

  const turns = sa.turns || [];
  const cachePct = sa.tokens?.input > 0 ? Math.round((sa.tokens.cached / sa.tokens.input) * 100) : 0;

  $('mainBody').innerHTML = `
    <section class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label"><span>当前状态</span></div>
        <div class="kpi-val" style="font-size:17px;">${statusLabel(sa.status)}</div>
        <div class="kpi-sub ${sa.status === 'working' ? 'shimmer-text' : ''}">${esc(sa.activity || '-')}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label"><span>总耗时 / 轮次</span></div>
        <div class="kpi-val" style="font-size:19px;">${fmtDur(sa.durationSec)} / ${turns.length} 轮</div>
        <div class="kpi-sub">权限模式: ${esc(sa.sandbox || 'workspace-write')}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label"><span>Token 消耗</span></div>
        <div class="kpi-val" style="font-size:19px;">${fmtNum(sa.tokens?.total || 0)}</div>
        <div class="kpi-sub">缓存命中 ${cachePct}% · 输出 ${fmtNum(sa.tokens?.output || 0)}</div>
      </div>
    </section>

    ${sa.error ? `<div class="card" style="border-color:rgba(239,68,68,0.45);background:rgba(239,68,68,0.08);"><strong style="color:var(--cs-red);">执行异常</strong><div class="small mono">${esc(sa.error)}</div></div>` : ''}

    <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:var(--cs-fg-2);">Subagent 执行轮次与交互记录</div>
    <div class="feed">
      ${turns.length
        ? turns
            .slice()
            .reverse()
            .map(
              (t) => `
          <div class="post kind-${t.status === 'failed' ? 'error' : t.status === 'done' ? 'result' : 'brief'}">
            <div class="row">
              <div class="chips">
                <strong class="mono">Turn #${t.seq}</strong>
                <span class="badge ${esc(t.status || 'done')}">${statusLabel(t.status)}</span>
                ${t.durationSec ? `<span class="small mono muted">${fmtDur(t.durationSec)}</span>` : ''}
                ${t.tokens ? `<span class="small mono muted">${fmtNum(t.tokens)} tok</span>` : ''}
              </div>
              <span class="small mono muted">${fmtTime(t.ts)}</span>
            </div>
            <div class="small muted" style="padding:6px 8px;border-radius:7px;background:var(--cs-bg);border:1px solid var(--cs-border-2);">
              <strong>Prompt:</strong> ${esc(t.prompt)}
            </div>
            ${t.response
              ? `<div class="post-body">${esc(t.response)}</div>`
              : `<div class="small shimmer-text">Codex Subagent 执行中…</div>`}
          </div>
        `
            )
            .join('')
        : '<div class="empty">暂无轮次记录</div>'}
    </div>
  `;

  const canSend = sa.status !== 'killed' && sa.status !== 'working' && sa.status !== 'queued';
  $('composerForm').hidden = !canSend;
  const inp = $('composerInput');
  if (inp) {
    inp.placeholder = sa.sessionId && !sa.ephemeral
      ? `直接向 ${sa.role} 继续追问（自动 codex exec resume 恢复原上下文）…`
      : `向 ${sa.role} 发送下一轮指令…`;
  }
}

function render() {
  if (!state.data || !state.data.totals) return;
  try {
    renderRail(state.data);
  } catch (err) {
    console.error('renderRail error:', err);
  }
  try {
    if (state.selectedSubagentId) renderSubagentDetail(state.data);
    else if (state.selectedSwarmId) renderSwarmDetail(state.data);
    else renderGlobalOverview(state.data);
  } catch (err) {
    console.error('renderMain error:', err);
  }
}

// Delegated interactions
document.addEventListener('click', async (e) => {
  const target = e.target instanceof Element ? e.target : e.target?.parentElement;
  if (!target) return;

  const goHome = target.closest('[data-select-home]');
  if (goHome) {
    stopReplayTimer();
    state.selectedSwarmId = '';
    state.selectedSubagentId = '';
    render();
    void refresh({ force: true });
    return;
  }

  const ovFilter = target.closest('[data-ov-filter]');
  if (ovFilter) {
    state.overviewFilter = ovFilter.dataset.ovFilter || 'all';
    render();
    return;
  }

  const selSub = target.closest('[data-select-subagent]');
  if (selSub) {
    stopReplayTimer();
    state.selectedSwarmId = '';
    state.selectedSubagentId = selSub.dataset.selectSubagent || '';
    render();
    void refresh({ force: true });
    return;
  }

  const saOpBtn = target.closest('[data-sa-op]');
  if (saOpBtn && state.selectedSubagentId) {
    const op = saOpBtn.dataset.saOp;
    try {
      const res = await callTool('app_subagent_action', {
        subagent_id: state.selectedSubagentId,
        op,
        cleanup: op === 'kill',
      });
      if (op === 'output' || op === 'log' || op === 'diff') {
        $('modalTitle').textContent = `Subagent · ${op.toUpperCase()}`;
        $('modalBody').textContent =
          op === 'diff'
            ? [res.status && `# Status\n${res.status}`, res.stat && `# Stat\n${res.stat}`, res.diff || res.message || '(无改动)']
                .filter(Boolean)
                .join('\n\n')
            : res.content || '(暂无内容)';
        $('modalBackdrop').hidden = false;
      } else {
        if (op === 'delete') state.selectedSubagentId = '';
        showToast(op === 'kill' ? '已终止 Subagent' : op === 'merge' ? '已合并 Worktree 分支' : '已删除记录');
        await refresh({ force: true });
      }
    } catch (err) {
      showToast(`操作失败: ${err.message}`);
    }
    return;
  }

  const selSwarm = target.closest('[data-select-swarm]');
  if (selSwarm) {
    stopReplayTimer();
    state.selectedSubagentId = '';
    state.selectedSwarmId = selSwarm.dataset.selectSwarm || '';
    state.swarmTab = 'overview';
    state.replayLive = true;
    render();
    void refresh({ force: true });
    return;
  }

  const tabBtn = target.closest('[data-swarm-tab]');
  if (tabBtn) {
    if (tabBtn.dataset.swarmTab !== 'graph') stopReplayTimer();
    state.swarmTab = tabBtn.dataset.swarmTab;
    render();
    return;
  }

  const gmBtn = target.closest('[data-graph-mode]');
  if (gmBtn) {
    state.graphMode = gmBtn.dataset.graphMode;
    render();
    return;
  }

  const graphNode = target.closest('[data-graph-node]');
  if (graphNode) {
    stopReplayTimer();
    state.boardAgent = graphNode.dataset.graphNode || '';
    state.swarmTab = 'board';
    render();
    return;
  }

  const replayBtn = target.closest('[data-replay]');
  if (replayBtn) {
    const det = state.data?.detailsById?.[state.selectedSwarmId] || state.data?.selectedDetail;
    const maxN = det?.board?.length || 1;
    const op = replayBtn.dataset.replay;
    if (op === 'live') {
      stopReplayTimer();
      state.replayLive = true;
      state.replayIndex = maxN;
      render();
      return;
    }
    if (op === 'start') {
      stopReplayTimer();
      state.replayLive = false;
      state.replayIndex = 1;
      render();
      return;
    }
    if (op === 'prev') {
      stopReplayTimer();
      const cur = state.replayLive ? maxN : state.replayIndex;
      state.replayLive = false;
      state.replayIndex = Math.max(1, cur - 1);
      render();
      return;
    }
    if (op === 'next') {
      stopReplayTimer();
      const cur = state.replayLive ? maxN : state.replayIndex;
      state.replayIndex = Math.min(maxN, cur + 1);
      state.replayLive = state.replayIndex >= maxN;
      render();
      return;
    }
    if (op === 'play') {
      if (state.replayPlaying) {
        stopReplayTimer();
        render();
      } else {
        state.replayPlaying = true;
        if (state.replayLive || state.replayIndex >= maxN) {
          state.replayLive = false;
          state.replayIndex = 1;
        }
        render();
        state.replayTimer = setInterval(() => {
          const curDet = state.data?.detailsById?.[state.selectedSwarmId] || state.data?.selectedDetail;
          const total = curDet?.board?.length || 1;
          if (state.replayIndex >= total) {
            stopReplayTimer();
            state.replayLive = true;
            render();
            return;
          }
          state.replayIndex += 1;
          render();
        }, 900);
      }
      return;
    }
  }

  const rawBtn = target.closest('[data-raw-tab]');
  if (rawBtn) {
    state.rawTab = rawBtn.dataset.rawTab;
    render();
    return;
  }

  if (target.id === 'btnRefreshNow' || target.id === 'btnRailRefresh') {
    await refresh({ refreshQuota: true, force: true });
    showToast('已刷新状态与官方额度');
    return;
  }

  if (target.id === 'btnTogglePause') {
    state.paused = !state.paused;
    render();
    return;
  }

  const killPid = target.closest('[data-kill-pid]');
  if (killPid) {
    const pid = Number(killPid.dataset.killPid);
    try {
      await callTool('app_kill_worker', { pid });
      showToast(`已终止 PID ${pid}`);
      setTimeout(() => refresh({ force: true }), 400);
    } catch (err) {
      showToast(`终止失败: ${err.message}`);
    }
    return;
  }

  const killWorker = target.closest('[data-kill-worker]');
  if (killWorker) {
    const name = killWorker.dataset.killWorker;
    try {
      await callTool('app_kill_worker', { swarm_id: state.selectedSwarmId, name, signal: 'SIGTERM' });
      showToast(`已终止 @${name}`);
      await refresh({ force: true });
    } catch (err) {
      showToast(`终止失败: ${err.message}`);
    }
    return;
  }

  const mergeBtn = target.closest('[data-merge-worker]');
  if (mergeBtn) {
    const name = mergeBtn.dataset.mergeWorker;
    try {
      await callTool('app_merge_worker', { swarm_id: state.selectedSwarmId, name, cleanup: false });
      showToast(`已合并 @${name} 分支到主工作区`);
      await refresh({ force: true });
    } catch (err) {
      showToast(`合并失败: ${err.message}`);
    }
    return;
  }

  const inspectBtn = target.closest('[data-inspect]');
  if (inspectBtn) {
    const mode = inspectBtn.dataset.inspect;
    const name = inspectBtn.dataset.worker;
    try {
      const res = await callTool('app_get_worker_inspector', {
        swarm_id: state.selectedSwarmId,
        name,
        mode,
      });
      $('modalTitle').textContent = `@${name} · ${mode.toUpperCase()}`;
      $('modalBody').textContent =
        mode === 'diff'
          ? [res.status && `# Status\n${res.status}`, res.stat && `# Stat\n${res.stat}`, res.diff || res.message || '(无改动)']
              .filter(Boolean)
              .join('\n\n')
          : res.content || '(暂无内容)';
      $('modalBackdrop').hidden = false;
    } catch (err) {
      showToast(`读取失败: ${err.message}`);
    }
    return;
  }

  const archiveBtn = target.closest('[data-archive-swarm]');
  if (archiveBtn) {
    const id = archiveBtn.dataset.archiveSwarm;
    try {
      await callTool('app_manage_swarm', { swarm_id: id, op: 'archive' });
      state.selectedSwarmId = '';
      showToast('已归档蜂群');
      await refresh({ force: true });
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (target.id === 'btnCloseModal' || target.id === 'modalBackdrop') {
    $('modalBackdrop').hidden = true;
  }
});

$('composerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('composerInput');
  const message = input.value.trim();
  if (!message) return;
  if (state.selectedSubagentId) {
    input.value = '';
    try {
      const res = await callTool('app_subagent_action', {
        subagent_id: state.selectedSubagentId,
        op: 'send',
        message,
      });
      showToast(res.resumedSession ? '已恢复原会话继续执行' : '已发送下一轮指令');
      await refresh({ force: true });
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    }
    return;
  }
  if (!state.selectedSwarmId) return;
  input.value = '';
  try {
    const res = await callTool('app_post_message', { swarm_id: state.selectedSwarmId, message });
    showToast(res.woken?.length ? `已唤醒 @${res.woken.join(', @')}` : '已发送到共享消息板');
    await refresh({ force: true });
  } catch (err) {
    showToast(`发送失败: ${err.message}`);
  }
});

// Register MCP Apps lifecycle handlers BEFORE connect()
app.ontoolresult = (result) => {
  const payload = parseToolPayload(result);
  if (payload && Array.isArray(payload.swarms) && payload.totals) {
    state.data = payload;
    if (payload.selectedSwarmId) {
      state.selectedSwarmId = payload.selectedSwarmId;
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refresh({ refreshQuota: true });
  setInterval(() => {
    if (!state.paused) void refresh();
  }, 3000);
}

void boot();
