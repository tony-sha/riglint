// Generate hero SVGs and 1280x640 social-preview.png via headless Chrome (zero image deps)

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const assetsDir = path.join(root, 'docs', 'assets');
const distEntry = path.join(root, 'dist', 'index.js');

if (!fs.existsSync(distEntry)) {
  throw new Error('dist/index.js not found — run `npm run build` first.');
}

const {
  auditInventory,
  getPresetInventory,
  redactReport,
  renderCollisionsSvg,
  renderContextTaxSvg,
  renderScoreGaugeSvg,
} = await import(pathToFileURL(distEntry).href);

fs.mkdirSync(assetsDir, { recursive: true });

const bloatedReport = redactReport(
  auditInventory(getPresetInventory('bloated-monorepo'), {
    generatedAt: null,
    toolVersion: '0.1.1',
  }),
);

const cleanReport = redactReport(
  auditInventory(getPresetInventory('clean-reference'), {
    generatedAt: null,
    toolVersion: '0.1.1',
  }),
);

const collidingReport = redactReport(
  auditInventory(getPresetInventory('colliding-skills'), {
    generatedAt: null,
    toolVersion: '0.1.1',
  }),
);

const scoreSvg = renderScoreGaugeSvg(bloatedReport.score);
const taxSvg = renderContextTaxSvg(bloatedReport.contextTax);
const collisionsSvg = renderCollisionsSvg(
  bloatedReport.collisions.length >= collidingReport.collisions.length
    ? bloatedReport.collisions
    : collidingReport.collisions,
);

fs.writeFileSync(path.join(assetsDir, 'hero-score.svg'), `${scoreSvg}\n`, 'utf8');
fs.writeFileSync(path.join(assetsDir, 'hero-tax.svg'), `${taxSvg}\n`, 'utf8');
fs.writeFileSync(path.join(assetsDir, 'hero-collisions.svg'), `${collisionsSvg}\n`, 'utf8');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

const chrome = findChrome();
if (!chrome) {
  console.warn('build:assets warning: Chrome not found; SVGs generated, skipping social-preview.png');
  process.exit(0);
}

const cardHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 1280px;
    height: 640px;
    overflow: hidden;
    background: linear-gradient(135deg, #0b1120 0%, #111b2e 55%, #0f172a 100%);
    color: #f1f5f9;
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .wrap {
    width: 1280px;
    height: 640px;
    padding: 52px 60px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 18px;
  }
  .logo {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 32px;
    font-weight: 800;
    letter-spacing: -0.03em;
    color: #ffffff;
  }
  .pill {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 14px;
    font-weight: 600;
    color: #93c5fd;
    background: rgba(59, 130, 246, 0.16);
    border: 1px solid rgba(147, 197, 253, 0.35);
    padding: 5px 14px;
    border-radius: 999px;
  }
  h1 {
    margin: 0;
    font-size: 48px;
    line-height: 1.1;
    letter-spacing: -0.03em;
    max-width: 720px;
  }
  .sub {
    margin-top: 16px;
    font-size: 20px;
    color: #94a3b8;
    max-width: 680px;
    line-height: 1.45;
  }
  .stats {
    display: flex;
    gap: 18px;
  }
  .stat {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 16px;
    padding: 20px 26px;
    min-width: 170px;
    text-align: center;
  }
  .stat-val {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 34px;
    font-weight: 800;
  }
  .stat-bad { color: #f87171; }
  .stat-good { color: #4ade80; }
  .stat-lbl {
    font-size: 13px;
    color: #94a3b8;
    margin-top: 4px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }
  .chart-row {
    display: grid;
    grid-template-columns: 520px 1fr;
    gap: 24px;
    align-items: stretch;
  }
  .panel {
    background: #ffffff;
    border-radius: 16px;
    padding: 16px 18px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .panel svg {
    width: 100%;
    height: auto;
    display: block;
  }
  .foot {
    display: flex;
    justify-content: space-between;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 16px;
    color: #cbd5e1;
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div>
        <div class="brand">
          <span class="logo">riglint</span>
          <span class="pill">zero-dep · 100% local · read-only</span>
        </div>
        <h1>Audit your AI coding agent rig before tokens vanish.</h1>
        <div class="sub">Hidden Context Tax, EN+CJK Skill trigger collisions, rule contradictions, dead references, and cross-agent drift across 9 coding agents.</div>
      </div>
      <div class="stats">
        <div class="stat">
          <div class="stat-val stat-bad">${bloatedReport.score.total}</div>
          <div class="stat-lbl">Bloated Score</div>
        </div>
        <div class="stat">
          <div class="stat-val stat-good">${cleanReport.score.total}</div>
          <div class="stat-lbl">Clean Score</div>
        </div>
      </div>
    </div>
    <div class="chart-row">
      <div class="panel">${scoreSvg}</div>
      <div class="panel">${taxSvg}</div>
    </div>
    <div class="foot">
      <span>npx @tony-sha/riglint  ·  npx skills add tony-sha/riglint  ·  pi install npm:@tony-sha/riglint</span>
      <span>github.com/tony-sha/riglint</span>
    </div>
  </div>
</body>
</html>`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'riglint-assets-'));
const htmlPath = path.join(tmpDir, 'social-preview.html');
const pngPath = path.join(assetsDir, 'social-preview.png');
fs.writeFileSync(htmlPath, cardHtml, 'utf8');

try {
  execFileSync(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--window-size=1280,640',
      `--screenshot=${pngPath}`,
      pathToFileURL(htmlPath).href,
    ],
    { stdio: 'pipe', timeout: 30000 },
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(
  `build:assets ok — hero-score.svg, hero-tax.svg, hero-collisions.svg, social-preview.png (${fs.statSync(pngPath).size} B)`,
);
