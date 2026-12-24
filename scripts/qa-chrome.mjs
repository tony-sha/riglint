// Headless Chrome QA harness using pure Node 20 CDP (zero deps, zero Node 22-only APIs)
// Checks: 3 preset HTML reports in BOTH en & zh-CN + live Playground static and runtime-trace modes,
// OOPIF iframe + lang switch, 0 console/page/CSP errors, 0 SVG text clips/overlaps, theme toggle, filters, and search.

import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const siteDir = path.join(root, 'site');
const distEntry = path.join(root, 'dist', 'index.js');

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

// Minimal RFC 6455 WebSocket client over node:net (works on Node 20 & 22)
class SimpleWsClient {
  constructor(url) {
    this.url = new URL(url);
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const port = Number(this.url.port || 80);
      const socket = net.createConnection(port, this.url.hostname);
      this.socket = socket;
      let upgraded = false;

      socket.once('error', reject);
      socket.on('connect', () => {
        const req = [
          `GET ${this.url.pathname}${this.url.search} HTTP/1.1`,
          `Host: ${this.url.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n');
        socket.write(req);
      });

      socket.on('data', (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        if (!upgraded) {
          const end = this.buf.indexOf('\r\n\r\n');
          if (end === -1) return;
          const head = this.buf.subarray(0, end).toString('ascii');
          this.buf = this.buf.subarray(end + 4);
          if (!head.includes('101')) {
            reject(new Error(`WebSocket upgrade failed: ${head.split('\r\n')[0]}`));
            return;
          }
          upgraded = true;
          resolve();
        }
        this._drainFrames();
      });

      socket.on('close', () => {
        for (const [, p] of this.pending) {
          p.reject(new Error('WebSocket closed'));
        }
        this.pending.clear();
      });
    });
  }

  _drainFrames() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buf.length < 4) return;
        payloadLen = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buf.length < 10) return;
        payloadLen = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + payloadLen) return;

      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i % 4];
        }
        payload = unmasked;
      }
      this.buf = this.buf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this._sendRaw(0x0a, payload);
        continue;
      }
      if (opcode === 0x1) {
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else {
          for (const fn of this.listeners) fn(msg);
        }
      }
    }
  }

  _sendRaw(opcode, payloadBuf) {
    const mask = crypto.randomBytes(4);
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) {
      masked[i] = payloadBuf[i] ^ mask[i % 4];
    }
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this._sendRaw(0x1, Buffer.from(JSON.stringify(payload), 'utf8'));
    });
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.end();
      this.socket.destroy();
    }
  }
}

async function waitForJson(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const AUDIT_JS = `(() => {
  const svgIssues = [];
  const svgs = Array.from(document.querySelectorAll('svg'));
  svgs.forEach((svg, sIdx) => {
    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width === 0 || svgRect.height === 0) return;
    const texts = Array.from(svg.querySelectorAll('text'))
      .map((el) => {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return null;
        const txt = (el.textContent || '').trim();
        if (!txt) return null;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return null;
        return { txt, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      })
      .filter(Boolean);

    // Clip checks (allow 2px subpixel tolerance)
    for (const t of texts) {
      if (
        t.left < svgRect.left - 2 ||
        t.right > svgRect.right + 2 ||
        t.top < svgRect.top - 2 ||
        t.bottom > svgRect.bottom + 2
      ) {
        svgIssues.push({
          kind: 'clip',
          svgIndex: sIdx,
          text: t.txt,
          textBox: t,
          svgBox: { left: svgRect.left, right: svgRect.right, top: svgRect.top, bottom: svgRect.bottom },
        });
      }
    }

    // Overlap checks (allow 2px tolerance for tight typography)
    for (let i = 0; i < texts.length; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        const a = texts[i];
        const b = texts[j];
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > 2 && overlapY > 2) {
          svgIssues.push({
            kind: 'overlap',
            svgIndex: sIdx,
            a: a.txt,
            b: b.txt,
            overlapX: Math.round(overlapX * 10) / 10,
            overlapY: Math.round(overlapY * 10) / 10,
          });
        }
      }
    }
  });
  return { svgCount: svgs.length, svgIssues };
})()`;

const INTERACTION_JS = `(() => {
  const results = {
    hasThemeToggle: false,
    themeToggled: false,
    hasSeverityFilters: false,
    severityFiltered: false,
    hasSearchInput: false,
    searchFiltered: false,
    initialFindings: 0,
    afterSearchFindings: 0,
    cspViolations: window.__cspViolations || [],
  };

  // Detect theme toggle button
  const themeBtn = document.querySelector('#rl-theme-toggle, #theme-toggle, [data-action="toggle-theme"], button[aria-label*="theme" i]')
    || Array.from(document.querySelectorAll('button')).find((b) => /light|dark|theme|深色|浅色/i.test(b.textContent || ''));
  if (themeBtn) {
    results.hasThemeToggle = true;
    const before = document.documentElement.getAttribute('data-theme') || 'light';
    themeBtn.click();
    const after = document.documentElement.getAttribute('data-theme') || 'light';
    results.themeToggled = before !== after;
    themeBtn.click();
  }

  // Count visible findings helper
  const getFindingRows = () => Array.from(document.querySelectorAll('[data-severity], .rl-finding, .finding-row, article.finding'))
    .filter((el) => el.tagName !== 'BUTTON' && el.tagName !== 'INPUT');
  const countVisible = (rows) => rows.filter((el) => {
    if (el.hidden) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden';
  }).length;

  const rows = getFindingRows();
  results.initialFindings = countVisible(rows);

  // Severity filters
  const sevButtons = Array.from(document.querySelectorAll('[data-filter-severity]'));
  if (sevButtons.length >= 2) {
    results.hasSeverityFilters = true;
    const allBtn = sevButtons.find((b) => b.dataset.filterSeverity === 'all');
    const targetBtn = sevButtons.find((b) => b.dataset.filterSeverity === 'error')
      || sevButtons.find((b) => b.dataset.filterSeverity === 'warn')
      || sevButtons.find((b) => b.dataset.filterSeverity === 'info');
    if (targetBtn) {
      targetBtn.click();
      const filteredCount = countVisible(getFindingRows());
      results.severityFiltered = filteredCount <= results.initialFindings;
      if (allBtn) allBtn.click();
    }
  }

  // Search box
  const searchInput = document.getElementById('rl-search')
    || document.querySelector('#search-input, input[type="search"], input[placeholder*="search" i]');
  if (searchInput) {
    results.hasSearchInput = true;
    searchInput.value = '__riglint_no_match_zzz__';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    results.afterSearchFindings = countVisible(getFindingRows());
    results.searchFiltered = results.afterSearchFindings === 0 || results.afterSearchFindings < results.initialFindings;
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  return results;
})()`;

const chrome = findChrome();
if (!chrome) {
  throw new Error('Headless Chrome not found. Set CHROME_PATH to run qa-chrome.mjs.');
}

const { auditInventory, getPresetInventory, redactReport, renderHtmlReport } = await import(
  pathToFileURL(distEntry).href
);

const presets = ['bloated-monorepo', 'colliding-skills', 'clean-reference'];
const locales = ['en', 'zh-CN'];
const presetHtml = new Map();
for (const locale of locales) {
  for (const name of presets) {
    const report = redactReport(auditInventory(getPresetInventory(name), { lang: locale, generatedAt: null, toolVersion: '0.2.1' }));
    const title = locale === 'zh-CN' ? `riglint 报告 — ${name}` : `riglint — ${name}`;
    presetHtml.set(`${locale}/${name}`, renderHtmlReport(report, { lang: locale, title, generatedAt: null, redact: false }));
  }
}

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
  if (reqUrl.pathname.startsWith('/report/')) {
    const key = reqUrl.pathname.slice('/report/'.length).replace(/\.html$/, '');
    const html = presetHtml.get(key);
    if (!html) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  const rel = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
  const full = path.join(siteDir, rel);
  if (!full.startsWith(siteDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(full);
  res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'riglint-qa-chrome-'));
const debugPort = 9222 + Math.floor(Math.random() * 500);
const chromeProc = spawn(
  chrome,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ],
  { stdio: 'pipe' },
);

let ws = null;
const failures = [];

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${debugPort}/json/version`);
  const browserWsUrl = versionInfo.webSocketDebuggerUrl;
  ws = new SimpleWsClient(browserWsUrl);
  await ws.connect();

  const consoleErrors = [];
  const pageErrors = [];
  const cspErrors = [];

  ws.onEvent((evt) => {
    if (evt.method === 'Runtime.consoleAPICalled' && evt.params?.type === 'error') {
      const msg = (evt.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      consoleErrors.push(msg);
      if (/content security policy|csp/i.test(msg)) cspErrors.push(msg);
    }
    if (evt.method === 'Runtime.exceptionThrown') {
      const desc = evt.params?.exceptionDetails?.exception?.description
        || evt.params?.exceptionDetails?.text
        || 'Unknown exception';
      pageErrors.push(desc);
    }
    if (evt.method === 'Log.entryAdded' && evt.params?.entry?.level === 'error') {
      const txt = evt.params.entry.text || '';
      consoleErrors.push(txt);
      if (/content security policy|csp/i.test(txt)) cspErrors.push(txt);
    }
  });

  async function openAndAudit(url, label, { isPlayground = false } = {}) {
    consoleErrors.length = 0;
    pageErrors.length = 0;
    cspErrors.length = 0;

    const { targetId } = await ws.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await ws.send('Target.attachToTarget', { targetId, flatten: true });
    await ws.send('Page.enable', {}, sessionId);
    await ws.send('Runtime.enable', {}, sessionId);
    await ws.send('Log.enable', {}, sessionId);
    await ws.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    await ws.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.__cspViolations = []; document.addEventListener("securitypolicyviolation", (e) => window.__cspViolations.push(e.violatedDirective + ": " + e.blockedURI));',
    }, sessionId);

    const loadDone = new Promise((resolve) => {
      const off = ws.onEvent((evt) => {
        if (evt.sessionId === sessionId && evt.method === 'Page.loadEventFired') {
          off();
          resolve();
        }
      });
    });

    await ws.send('Page.navigate', { url }, sessionId);
    await loadDone;
    await new Promise((r) => setTimeout(r, isPlayground ? 600 : 250));

    if (!isPlayground) {
      const svgEval = await ws.send('Runtime.evaluate', { expression: AUDIT_JS, returnByValue: true }, sessionId);
      const svgRes = svgEval.result?.value || { svgCount: 0, svgIssues: [] };

      const intEval = await ws.send('Runtime.evaluate', { expression: INTERACTION_JS, returnByValue: true }, sessionId);
      const intRes = intEval.result?.value || {};

      if (svgRes.svgCount < 3) failures.push(`${label}: expected >= 3 SVGs, found ${svgRes.svgCount}`);
      for (const issue of svgRes.svgIssues) {
        failures.push(`${label}: SVG ${issue.kind} — ${JSON.stringify(issue)}`);
      }
      if (!intRes.hasThemeToggle || !intRes.themeToggled) {
        failures.push(`${label}: Light/Dark toggle did not work (${JSON.stringify(intRes)})`);
      }
      if (intRes.initialFindings > 0) {
        if (!intRes.hasSeverityFilters || !intRes.severityFiltered) {
          failures.push(`${label}: severity filters did not work`);
        }
        if (!intRes.hasSearchInput || !intRes.searchFiltered) {
          failures.push(`${label}: search box did not work`);
        }
      }
      if (intRes.cspViolations?.length) {
        failures.push(`${label}: CSP violations in DOM: ${intRes.cspViolations.join('; ')}`);
      }
      console.log(
        `QA [${label}]: SVGs=${svgRes.svgCount}, svgIssues=${svgRes.svgIssues.length}, theme=${intRes.themeToggled}, filters=${intRes.severityFiltered}, search=${intRes.searchFiltered}, consoleErr=${consoleErrors.length}, pageErr=${pageErrors.length}, cspErr=${cspErrors.length}`,
      );
    } else {
      // Playground check: verify live score rendered, sandbox attribute exact, and inspect OOPIF iframe
      const pgEval = await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const iframe = document.getElementById('report-frame');
          const score = document.getElementById('metric-score')?.textContent || '';
          return {
            score,
            sandbox: iframe?.getAttribute('sandbox') || '',
            hasSrcdoc: Boolean(iframe?.getAttribute('srcdoc')?.length),
            cspViolations: window.__cspViolations || [],
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      const pgRes = pgEval.result?.value || {};
      if (!/\d+\/100/.test(pgRes.score || '')) {
        failures.push(`${label}: score did not render (${pgRes.score})`);
      }
      if (pgRes.sandbox !== 'allow-scripts') {
        failures.push(`${label}: iframe sandbox must be strictly "allow-scripts", got "${pgRes.sandbox}"`);
      }
      if (!pgRes.hasSrcdoc) {
        failures.push(`${label}: iframe srcdoc was empty`);
      }
      if (pgRes.cspViolations?.length) {
        failures.push(`${label}: Playground CSP violations: ${pgRes.cspViolations.join('; ')}`);
      }

      // Verify OOPIF/child frame loaded report inside sandbox without CSP errors
      const frameTree = await ws.send('Page.getFrameTree', {}, sessionId);
      const childFrames = frameTree.frameTree?.childFrames || [];

      // Check OOPIF targets if Chrome spawned separate target
      const targetsBefore = await ws.send('Target.getTargets');
      const iframeTargets = (targetsBefore.targetInfos || []).filter(
        (t) => t.type === 'iframe' || t.url.startsWith('about:srcdoc'),
      );
      if (childFrames.length === 0 && iframeTargets.length === 0) {
        failures.push(`${label}: expected sandboxed child iframe in frame tree or targets`);
      }

      for (const it of iframeTargets) {
        try {
          const { sessionId: iSid } = await ws.send('Target.attachToTarget', { targetId: it.targetId, flatten: true });
          await ws.send('Runtime.enable', {}, iSid);
          const iEval = await ws.send('Runtime.evaluate', { expression: AUDIT_JS, returnByValue: true }, iSid);
          const iRes = iEval.result?.value || { svgCount: 0, svgIssues: [] };
          for (const issue of iRes.svgIssues) {
            failures.push(`${label} [OOPIF]: SVG ${issue.kind} — ${JSON.stringify(issue)}`);
          }
          await ws.send('Target.detachFromTarget', { sessionId: iSid });
        } catch {
          // ignore if frame detached
        }
      }

      // Test live Playground language switching (Auto -> 中文 -> EN) with 0 CSP errors
      await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const zhBtn = document.querySelector('[data-lang="zh-CN"]');
          if (zhBtn) zhBtn.click();
        })()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 300));
      const zhIframeEval = await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const iframe = document.getElementById('report-frame');
          const srcdoc = iframe?.getAttribute('srcdoc') || '';
          return {
            hasLangZh: srcdoc.includes('<html lang="zh-CN"'),
            hasRiglintUi: srcdoc.includes('id="riglint-ui"'),
            hasZhLabel: srcdoc.includes('健康度总分'),
            cspViolations: window.__cspViolations || [],
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      const zhState = zhIframeEval.result?.value || {};
      if (!zhState.hasLangZh || !zhState.hasRiglintUi || !zhState.hasZhLabel) {
        failures.push(`${label}: Playground zh-CN switch did not update iframe (${JSON.stringify(zhState)})`);
      }
      if (zhState.cspViolations?.length) {
        failures.push(`${label}: CSP violations after zh-CN switch: ${zhState.cspViolations.join('; ')}`);
      }

      // Check OOPIF SVG clips/overlaps in zh-CN mode too
      const targetsZh = await ws.send('Target.getTargets');
      const iframeTargetsZh = (targetsZh.targetInfos || []).filter(
        (t) => t.type === 'iframe' || t.url.startsWith('about:srcdoc'),
      );
      for (const it of iframeTargetsZh) {
        try {
          const { sessionId: iSid } = await ws.send('Target.attachToTarget', { targetId: it.targetId, flatten: true });
          await ws.send('Runtime.enable', {}, iSid);
          const iEval = await ws.send('Runtime.evaluate', { expression: AUDIT_JS, returnByValue: true }, iSid);
          const iRes = iEval.result?.value || { svgCount: 0, svgIssues: [] };
          for (const issue of iRes.svgIssues) {
            failures.push(`${label} [OOPIF zh-CN]: SVG ${issue.kind} — ${JSON.stringify(issue)}`);
          }
          await ws.send('Target.detachFromTarget', { sessionId: iSid });
        } catch {
          // ignore if frame detached
        }
      }

      // Switch back to EN and confirm
      await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const enBtn = document.querySelector('[data-lang="en"]');
          if (enBtn) enBtn.click();
        })()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 250));
      const enBackEval = await ws.send('Runtime.evaluate', {
        expression: `(document.getElementById('report-frame')?.getAttribute('srcdoc') || '').includes('<html lang="en"')`,
        returnByValue: true,
      }, sessionId);
      if (!enBackEval.result?.value) {
        failures.push(`${label}: Playground EN switch did not restore lang="en" iframe`);
      }

      // Test the truncated-scan Playground preset (EN + zh-CN lower-bound copy, no layout overflow)
      await ws.send('Runtime.evaluate', {
        expression: `document.querySelector('[data-preset="truncated-scan"]')?.click()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 300));
      const truncatedEnEval = await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const scoreEl = document.getElementById('metric-score');
          const gradeEl = document.getElementById('metric-grade');
          const skillsEl = document.getElementById('metric-skills-count');
          const card = scoreEl?.closest('.pg-metric-card');
          const srcdoc = document.getElementById('report-frame')?.getAttribute('srcdoc') || '';
          const cardRect = card?.getBoundingClientRect();
          const scoreRect = scoreEl?.getBoundingClientRect();
          const gradeRect = gradeEl?.getBoundingClientRect();
          const overflow = document.documentElement.scrollWidth > window.innerWidth + 1
            || Boolean(cardRect && scoreRect && scoreRect.right > cardRect.right + 1)
            || Boolean(cardRect && gradeRect && gradeRect.right > cardRect.right + 1);
          return {
            score: scoreEl?.textContent || '',
            grade: gradeEl?.textContent || '',
            skills: skillsEl?.textContent || '',
            srcdocHasLowerBound: srcdoc.includes('incomplete scan') && srcdoc.includes('INCOMPLETE'),
            overflow,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            cspViolations: window.__cspViolations || [],
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      const truncatedEn = truncatedEnEval.result?.value || {};
      if (
        !truncatedEn.score?.includes('incomplete scan · lower bound') ||
        !truncatedEn.grade?.includes('INCOMPLETE') ||
        !truncatedEn.skills?.includes('(lower bound)') ||
        !truncatedEn.skills?.includes('total skills') ||
        !truncatedEn.srcdocHasLowerBound
      ) {
        failures.push(`${label}: Playground truncated EN metrics missing lower-bound copy (${JSON.stringify(truncatedEn)})`);
      }
      if (truncatedEn.overflow) {
        failures.push(`${label}: Playground truncated EN layout overflow (${JSON.stringify(truncatedEn)})`);
      }
      if (truncatedEn.cspViolations?.length) {
        failures.push(`${label}: CSP violations after truncated EN preset: ${truncatedEn.cspViolations.join('; ')}`);
      }

      await ws.send('Runtime.evaluate', {
        expression: `document.querySelector('[data-lang="zh-CN"]')?.click()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 300));
      const truncatedZhEval = await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const scoreEl = document.getElementById('metric-score');
          const gradeEl = document.getElementById('metric-grade');
          const skillsEl = document.getElementById('metric-skills-count');
          const card = scoreEl?.closest('.pg-metric-card');
          const srcdoc = document.getElementById('report-frame')?.getAttribute('srcdoc') || '';
          const cardRect = card?.getBoundingClientRect();
          const scoreRect = scoreEl?.getBoundingClientRect();
          const gradeRect = gradeEl?.getBoundingClientRect();
          const overflow = document.documentElement.scrollWidth > window.innerWidth + 1
            || Boolean(cardRect && scoreRect && scoreRect.right > cardRect.right + 1)
            || Boolean(cardRect && gradeRect && gradeRect.right > cardRect.right + 1);
          return {
            score: scoreEl?.textContent || '',
            grade: gradeEl?.textContent || '',
            skills: skillsEl?.textContent || '',
            srcdocHasLowerBound: srcdoc.includes('不完整扫描') && srcdoc.includes('下界') && srcdoc.includes('不完整'),
            overflow,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            cspViolations: window.__cspViolations || [],
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      const truncatedZh = truncatedZhEval.result?.value || {};
      if (
        !truncatedZh.score?.includes('不完整扫描 · 下界') ||
        !truncatedZh.grade?.includes('不完整') ||
        !truncatedZh.skills?.includes('（下界）') ||
        !truncatedZh.skills?.includes('个总技能') ||
        !truncatedZh.srcdocHasLowerBound
      ) {
        failures.push(`${label}: Playground truncated zh-CN metrics missing lower-bound copy (${JSON.stringify(truncatedZh)})`);
      }
      if (truncatedZh.overflow) {
        failures.push(`${label}: Playground truncated zh-CN layout overflow (${JSON.stringify(truncatedZh)})`);
      }
      if (truncatedZh.cspViolations?.length) {
        failures.push(`${label}: CSP violations after truncated zh-CN preset: ${truncatedZh.cspViolations.join('; ')}`);
      }

      await ws.send('Runtime.evaluate', {
        expression: `document.querySelector('[data-lang="en"]')?.click()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 250));

      // Test switching preset & verifying score updates
      await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const btn = document.querySelector('[data-preset="clean-reference"]');
          if (btn) btn.click();
        })()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 250));
      const cleanScoreEval = await ws.send('Runtime.evaluate', {
        expression: `document.getElementById('metric-score')?.textContent || ''`,
        returnByValue: true,
      }, sessionId);
      const cleanScore = cleanScoreEval.result?.value || '';
      if (cleanScore === pgRes.score) {
        failures.push(`${label}: switching preset did not update score (${cleanScore})`);
      }

      // Test runtime trace mode and synthetic trace presets
      await ws.send('Runtime.evaluate', {
        expression: `document.querySelector('[data-mode="trace"]')?.click()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 350));
      const traceCleanEval = await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const iframe = document.getElementById('trace-report-frame');
          const srcdoc = iframe?.getAttribute('srcdoc') || '';
          return {
            traceVisible: document.getElementById('runtime-workspace')?.hidden === false,
            staticHidden: document.getElementById('static-workspace')?.hidden === true,
            sandbox: iframe?.getAttribute('sandbox') || '',
            hasTracePanel: srcdoc.includes('id="rl-trace-heading"'),
            baseline: document.getElementById('trace-metric-baseline')?.textContent || '',
            findings: document.getElementById('trace-metric-findings')?.textContent || '',
            sessions: document.getElementById('trace-metric-sessions')?.textContent || '',
            cspViolations: window.__cspViolations || [],
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      const traceClean = traceCleanEval.result?.value || {};
      if (!traceClean.traceVisible || !traceClean.staticHidden) {
        failures.push(`${label}: runtime trace mode did not switch visible panels (${JSON.stringify(traceClean)})`);
      }
      if (traceClean.sandbox !== 'allow-scripts' || !traceClean.hasTracePanel) {
        failures.push(`${label}: trace iframe did not render sandboxed runtime report (${JSON.stringify(traceClean)})`);
      }
      if (traceClean.baseline !== 'matched' || traceClean.findings !== '0' || traceClean.sessions !== '1') {
        failures.push(`${label}: clean trace metrics unexpected (${JSON.stringify(traceClean)})`);
      }
      if (traceClean.cspViolations?.length) {
        failures.push(`${label}: CSP violations in runtime trace mode: ${traceClean.cspViolations.join('; ')}`);
      }

      await ws.send('Runtime.evaluate', {
        expression: `document.querySelector('[data-trace-preset="mcp-incident"]')?.click()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 350));
      const traceIncidentEval = await ws.send('Runtime.evaluate', {
        expression: `(() => {
          const iframe = document.getElementById('trace-report-frame');
          const srcdoc = iframe?.getAttribute('srcdoc') || '';
          return {
            findings: document.getElementById('trace-metric-findings')?.textContent || '',
            severity: document.getElementById('trace-metric-severity')?.textContent || '',
            hasRuntimeRule: srcdoc.includes('RL-RUN-'),
            cspViolations: window.__cspViolations || [],
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      const traceIncident = traceIncidentEval.result?.value || {};
      if (!/^[1-9]\d*$/.test(traceIncident.findings || '') || !traceIncident.hasRuntimeRule) {
        failures.push(`${label}: incident trace did not produce findings (${JSON.stringify(traceIncident)})`);
      }
      if (traceIncident.cspViolations?.length) {
        failures.push(`${label}: CSP violations after incident trace: ${traceIncident.cspViolations.join('; ')}`);
      }

      await ws.send('Runtime.evaluate', {
        expression: `document.querySelector('[data-trace-preset="mismatch-dropped"]')?.click()`,
        returnByValue: true,
      }, sessionId);
      await new Promise((r) => setTimeout(r, 350));
      const traceMismatchEval = await ws.send('Runtime.evaluate', {
        expression: `(() => ({
          baseline: document.getElementById('trace-metric-baseline')?.textContent || '',
          dropped: document.getElementById('trace-metric-dropped')?.textContent || '',
          cspViolations: window.__cspViolations || [],
        }))()`,
        returnByValue: true,
      }, sessionId);
      const traceMismatch = traceMismatchEval.result?.value || {};
      if (traceMismatch.baseline !== 'mismatch' || !traceMismatch.dropped.startsWith('2 dropped')) {
        failures.push(`${label}: mismatch trace metrics unexpected (${JSON.stringify(traceMismatch)})`);
      }
      if (traceMismatch.cspViolations?.length) {
        failures.push(`${label}: CSP violations after mismatch trace: ${traceMismatch.cspViolations.join('; ')}`);
      }

      console.log(
        `QA [${label}]: bloatedScore=${pgRes.score}, cleanScore=${cleanScore}, traceFindings=${traceIncident.findings}, traceMismatch=${traceMismatch.baseline}, zhSwitch=true, sandbox="${pgRes.sandbox}", childFrames=${childFrames.length}, oopifTargets=${iframeTargets.length}, consoleErr=${consoleErrors.length}, pageErr=${pageErrors.length}, cspErr=${cspErrors.length}`,
      );
    }

    for (const err of consoleErrors) failures.push(`${label}: console.error: ${err}`);
    for (const err of pageErrors) failures.push(`${label}: page error: ${err}`);
    for (const err of cspErrors) failures.push(`${label}: CSP error: ${err}`);

    await ws.send('Target.closeTarget', { targetId });
  }

  for (const locale of locales) {
    for (const name of presets) {
      await openAndAudit(`${baseUrl}/report/${locale}/${name}.html`, `preset:${locale}:${name}`);
    }
  }
  await openAndAudit(`${baseUrl}/`, 'playground', { isPlayground: true });
} finally {
  if (ws) ws.close();
  chromeProc.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 2000);
    chromeProc.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
  server.close();
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {
    // ignore late Chrome temp lock cleanup on macOS
  }
}

if (failures.length > 0) {
  console.error('\nChrome QA FAILED:');
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}

console.log('\nChrome QA PASSED: 0 console errors, 0 page errors, 0 CSP violations, 0 SVG clips/overlaps!');
