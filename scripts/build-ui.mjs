import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

const css = readFileSync(join(root, 'ui', 'src', 'styles.css'), 'utf8');
const built = await esbuild.build({
  entryPoints: [join(root, 'ui', 'src', 'app.js')],
  bundle: true,
  format: 'esm',
  charset: 'utf8',
  minify: true,
  write: false,
  target: ['es2022'],
});

const js = built.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Codex Swarm</title>
  <style>${css}</style>
</head>
<body>
  <div class="shell">
    <aside class="rail">
      <div class="rail-head">
        <div class="brand">
          <span id="railPulse" class="pulse"></span>
          <span>Codex Swarm</span>
        </div>
        <button id="btnRailRefresh" class="sm" title="刷新">↻</button>
      </div>
      <div class="small muted" style="padding:4px 14px 0;" id="syncText">连接中…</div>
      <div id="railList" class="rail-scroll"></div>
      <div id="railQuota" class="rail-quota"></div>
    </aside>

    <div class="main">
      <header id="mainHead" class="main-head"></header>
      <main id="mainBody" class="main-body"></main>
      <form id="composerForm" class="composer" hidden>
        <input id="composerInput" type="text" placeholder="发帖到共享消息板，输入 @worker 可直接唤醒并恢复该 Codex 会话…" autocomplete="off" />
        <button type="submit" class="primary">发送</button>
      </form>
    </div>
  </div>

  <div id="modalBackdrop" class="modal-backdrop" hidden>
    <div class="modal">
      <div class="row">
        <strong id="modalTitle">详情</strong>
        <button id="btnCloseModal" class="sm">关闭</button>
      </div>
      <pre id="modalBody" class="code"></pre>
    </div>
  </div>

  <div id="toast" class="toast" hidden></div>
  <script type="module">${js}</script>
</body>
</html>`;

const outPath = join(root, 'ui', 'app.html');
writeFileSync(outPath, html, 'utf8');
console.log(`Built ${outPath} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
