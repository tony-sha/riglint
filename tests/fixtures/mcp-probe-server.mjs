#!/usr/bin/env node
// Independent MCP stdio fixture for riglint Track C probe tests.
// Speaks both NDJSON and Content-Length framing (mirrors the request mode).
// Scenario selected by MCP_PROBE_FIXTURE_SCENARIO. Test-only; never used by
// production code.

import { spawn } from 'node:child_process';
import fs from 'node:fs';

const scenario = process.env.MCP_PROBE_FIXTURE_SCENARIO || 'ok';
const STATUS_FILE = process.env.MCP_PROBE_STATUS_FILE || '';
const ORPHAN_PID_FILE = process.env.ORPHAN_PID_FILE || '';
const INIT_DELAY_MS = Number(process.env.MCP_PROBE_INIT_DELAY_MS || 0);
const TOOLS_DELAY_MS = Number(process.env.MCP_PROBE_TOOLS_DELAY_MS || 0);
const PAGE_COUNT = Number(process.env.MCP_PROBE_PAGE_COUNT || 3);

let responseMode = 'ndjson';
let pageCounter = 0;
const checks = { ping: false, unknown: false, env: false };

// Rendezvous for the ping-request scenario: the fixture must record the probe's
// ping/unknown replies (atomically persisted to the status file) BEFORE it sends
// the tools/list result, otherwise the probe can finish and SIGTERM the group
// before the replies are processed — a harness race, not a probe defect.
let resolvePingBarrier;
const pingBarrier = new Promise((resolve) => {
  resolvePingBarrier = resolve;
});

function writeStatus(extra = {}) {
  if (!STATUS_FILE) return;
  const payload = JSON.stringify({ scenario, ...checks, ...extra });
  try {
    // Atomic publish: a SIGTERM from the probe's cleanup can land mid-write.
    // Writing a temp file and renaming guarantees readers never observe a
    // truncated/empty status file.
    const tmp = `${STATUS_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, STATUS_FILE);
  } catch {
    // status file is best-effort
  }
}

function send(message, afterFlush) {
  const body = JSON.stringify(message);
  if (responseMode === 'content-length') {
    process.stdout.write(
      `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`,
      afterFlush,
    );
  } else {
    process.stdout.write(`${body}\n`, afterFlush);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tool(name, extra = {}) {
  return { name, description: `fixture tool ${name}`, inputSchema: { type: 'object', properties: {} }, ...extra };
}

function bigToolPage() {
  // Each frame stays well under the 4 MiB decoder cap, but cumulative bytes
  // across pages exceed the probe's 16 MiB all-tools guard.
  const blob = 'x'.repeat(900_000);
  return [tool('big-a', { description: blob }), tool('big-b', { description: blob }), tool('big-c', { description: blob })];
}

async function handleToolsList(id, params) {
  if (TOOLS_DELAY_MS > 0) await delay(TOOLS_DELAY_MS);

  if (scenario === 'ping-request') {
    // Emit server requests only after tools/list has been received, then wait for
    // the probe's answers to be processed and persisted before answering tools.
    send({ jsonrpc: '2.0', id: 1001, method: 'ping' });
    send({ jsonrpc: '2.0', id: 1002, method: 'no/such-method' });
    await Promise.race([pingBarrier, delay(3000)]);
    writeStatus({ pingRendezvous: true });
  }

  if (scenario === 'garbage-midstream') {
    // Initialization already succeeded; corrupt the tools/list response.
    process.stdout.write('{this is also not valid json\n');
    return;
  }

  if (scenario === 'too-many-tools') {
    const tools = [];
    for (let i = 0; i < 10_001; i += 1) tools.push(tool(`t${i}`));
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }

  if (scenario === 'cursor-loop') {
    send({ jsonrpc: '2.0', id, result: { tools: [tool('loop-only')], nextCursor: 'loop' } });
    return;
  }

  if (scenario === 'too-many-pages') {
    pageCounter += 1;
    send({
      jsonrpc: '2.0',
      id,
      result: { tools: [tool(`p${pageCounter}`)], nextCursor: `distinct-${pageCounter}` },
    });
    return;
  }

  if (scenario === 'large-bytes') {
    pageCounter += 1;
    const cursor = pageCounter < 12 ? `big-${pageCounter + 1}` : undefined;
    send({ jsonrpc: '2.0', id, result: { tools: bigToolPage(), ...(cursor ? { nextCursor: cursor } : {}) } });
    return;
  }

  if (scenario === 'paginate') {
    const cursor = params && typeof params.cursor === 'string' ? params.cursor : null;
    const page = cursor ? Number(cursor.replace('page-', '')) || pageCounter + 1 : 1;
    pageCounter = page;
    const tools = [tool(`page${page}-a`), tool(`page${page}-b`)];
    if (page < PAGE_COUNT) {
      send({ jsonrpc: '2.0', id, result: { tools, nextCursor: `page-${page + 1}` } });
    } else {
      send({ jsonrpc: '2.0', id, result: { tools } });
    }
    return;
  }

  // default ok / slow-tools / ping-request / stderr-spam / orphan-grandchild
  send({
    jsonrpc: '2.0',
    id,
    result: {
      tools: [tool('alpha'), tool('beta'), tool('gamma')],
    },
  });
  writeStatus({ toolsServed: true });
}

function fixtureLeakPayload() {
  return [
    'STDOUT_POLLUTION_MARKER',
    // Keep URL/key near the front so the bounded preview (160 code points)
    // exercises structured URL and KV redaction despite truncation.
    'api_key=pollution_short_secret',
    'url=https://user:pass@pollution.invalid/path?token=URLSECRET_2c6f0a93b1',
    `cmd=${process.argv[0]}`,
    `cwd=${process.cwd()}`,
    `args=${process.argv.slice(2).join(' ')}`,
    `env=${process.env.RIGLINT_TEST_SECRET || ''}`,
    `unique=${process.env.RIGLINT_UNIQUE_ENV_SECRET || ''}`,
  ].join(' ');
}

function fixtureStderrPayload() {
  return [
    'Error: fixture startup crash',
    `    at main (${process.cwd()}/mcp-probe-server.mjs:1:1)`,
    `    cmd=${process.argv[0]}`,
    `    args=${process.argv.slice(2).join(' ')}`,
    `    env=${process.env.RIGLINT_TEST_SECRET || ''}`,
    `    unique=${process.env.RIGLINT_UNIQUE_ENV_SECRET || ''}`,
    '    url=https://user:pass@crash.invalid/path?token=CRASHSECRET',
    '    api_key=crash_short_secret',
    '',
  ].join('\n');
}

async function handleInitialize(id) {
  if (INIT_DELAY_MS > 0) await delay(INIT_DELAY_MS);

  if (scenario === 'stdout-r2-keys') {
    process.stdout.write(
      'openaiApiKey=openai_camel_secret myAccessToken=access_camel_secret ' +
        'dbPassword=db_camel_secret password.raw=hunter2 secret123=abc\n',
    );
    return;
  }
  if (scenario === 'stdout-r2-env') {
    const custom = process.env.CUSTOM_VAR || '';
    process.stdout.write(
      `DB_PASSWORD=${process.env.DB_PASSWORD || ''} MY_API_KEY=${process.env.MY_API_KEY || ''} ` +
        `OPENAI_API_KEY=${process.env.OPENAI_API_KEY || ''} ` +
        `CUSTOM_VAR=${custom}=more CUSTOM_VAR=${custom}:tail\n`,
    );
    return;
  }
  if (scenario === 'stdout-r2-readable') {
    process.stdout.write(
      'package.json server.js index.html processRequestHandler ' +
        'mcp_server_diagnostics supercalifragilisticexpialidocious token=abc&foo=bar\n',
    );
    return;
  }
  if (scenario === 'stdout-r2-edge') {
    process.stdout.write(
      'edge {\\"token\\":\\"escaped_secret\\"} [REDACTED]=bare_placeholder_secret ' +
        '"[REDACTED]": "quoted_placeholder_secret"\n',
    );
    return;
  }
  if (scenario === 'stdout-pollution') {
    process.stdout.write(`${fixtureLeakPayload()} padding=${'x'.repeat(400)}\n`);
    return;
  }
  if (scenario === 'stdout-pollution-crash') {
    // Malformed stdout followed by a real non-zero exit and crash stderr: the
    // probe must keep both the stdout diagnostics and the exit code.
    process.stdout.write(`${fixtureLeakPayload()} padding=${'x'.repeat(400)}\n`);
    fs.writeSync(2, fixtureStderrPayload());
    setTimeout(() => process.exit(7), 20);
    return;
  }
  if (scenario === 'startup-crash') {
    fs.writeSync(2, fixtureStderrPayload());
    process.exit(7);
  }
  if (scenario === 'early-exit-no-newline-html') {
    process.stdout.write(
      `<html><body>${fixtureLeakPayload()} padding=${'x'.repeat(400)}</body></html>`,
    );
    setTimeout(() => process.exit(5), 20);
    return;
  }
  if (scenario === 'early-exit-no-newline-json') {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: `fixture no-newline json ${fixtureLeakPayload()}` },
      }),
    );
    setTimeout(() => process.exit(5), 20);
    return;
  }
  if (scenario === 'timeout-no-newline-json') {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: '2025-03-26', capabilities: {} },
      }),
    );
    setInterval(() => {}, 1000);
    return;
  }
  if (scenario === 'timeout-no-newline-plain') {
    process.stdout.write(`${fixtureLeakPayload()} padding=${'x'.repeat(400)}`);
    setInterval(() => {}, 1000);
    return;
  }
  if (scenario === 'whitespace-cr') {
    process.stdout.write('   \r  \t  ');
    setTimeout(() => process.exit(4), 20);
    return;
  }
  if (scenario === 'blank-lines') {
    process.stdout.write('\n\r\n\n');
    setTimeout(() => process.exit(3), 20);
    return;
  }
  if (scenario === 'stdout-control-noise') {
    const title = process.env.RIGLINT_UNIQUE_ENV_SECRET || 'TITLE_SECRET';
    process.stdout.write(
      `\uFEFF\x1b]0;${title}\x07\x1b[31mError\x1b[0m \u202E${title}\u202C \x9b31m${title}\x9b0m ${fixtureLeakPayload()}\n`,
    );
    return;
  }
  if (scenario === 'stderr-ansi-error' || scenario === 'stderr-ansi-warning' || scenario === 'stderr-ansi-usage') {
    const label =
      scenario === 'stderr-ansi-error'
        ? '\x1b[31mError: colored failure\x1b[0m'
        : scenario === 'stderr-ansi-warning'
          ? '\x1b[33mwarning: colored warning\x1b[0m'
          : '\x1b[36mUsage:\x1b[0m fixture --help';
    process.stderr.write(`${label}\n`);
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture deliberate init failure' } });
    return;
  }
  if (scenario === 'stderr-error') {
    fs.writeSync(2, `${fixtureStderrPayload().split('\n')[0]} env=${process.env.RIGLINT_TEST_SECRET || ''} path=${process.cwd()}/x url=https://user:pass@err.invalid/path args=${process.argv.slice(2).join(' ')}\n`);
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture deliberate init failure' } });
    return;
  }

  if (scenario === 'init-error') {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture deliberate init failure' } });
    return;
  }
  if (scenario === 'init-bad-result') {
    send({ jsonrpc: '2.0', id, result: 'this-is-not-an-object' });
    return;
  }
  if (scenario === 'init-bad-version') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 12345, capabilities: {} } });
    return;
  }
  if (scenario === 'version-mismatch') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: {} } });
    return;
  }
  if (scenario === 'init-no-version') {
    send({ jsonrpc: '2.0', id, result: { capabilities: { tools: {} }, serverInfo: { name: 'fx', version: '1' } } });
    return;
  }
  if (scenario === 'garbage-frame') {
    // Corrupt the initialize response itself: the decoder must reject the frame
    // before initialization succeeds (deterministic init-phase framing error).
    process.stdout.write('{this is not valid json\n');
    return;
  }

  const initResult = {
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'riglint-fixture', version: '1.0.0' },
    },
  };

  if (scenario === 'early-exit') {
    // Exit only after the initialize frame is flushed so the probe observes a
    // successful init followed by an early exit during tools/list.
    send(initResult, () => process.exit(0));
    return;
  }

  send(initResult);
}

function handleClientResponse(message) {
  if (message.id === 1001 && message.result && typeof message.result === 'object') {
    checks.ping = Object.keys(message.result).length === 0;
  }
  if (message.id === 1002 && message.error && message.error.code === -32601) {
    checks.unknown = true;
  }
  writeStatus({});
  if (checks.ping && checks.unknown && resolvePingBarrier) resolvePingBarrier();
}

function handleMessage(message, mode) {
  if (!message || typeof message !== 'object') return;
  responseMode = mode === 'content-length' ? 'content-length' : 'ndjson';

  if (message.method === 'initialize' && message.id !== undefined) {
    void handleInitialize(message.id);
    return;
  }
  if (message.method === 'tools/list' && message.id !== undefined) {
    void handleToolsList(message.id, message.params || {});
    return;
  }
  if (message.method === 'notifications/initialized') {
    return;
  }
  // Responses to our own server requests carry no method.
  if (message.method === undefined && (message.id === 1001 || message.id === 1002)) {
    handleClientResponse(message);
  }
}

// ---- Framing input parser (NDJSON + Content-Length) ----
let buffer = Buffer.alloc(0);

function looksLikeContentLength(head) {
  const sample = head.subarray(0, 32).toString('ascii').toLowerCase();
  return sample.startsWith('content-length:') || sample.startsWith('content-type:');
}

function extractFrames() {
  while (buffer.length > 0) {
    let start = 0;
    while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) start += 1;
    if (start > 0) buffer = buffer.subarray(start);
    if (buffer.length === 0) break;

    if (looksLikeContentLength(buffer)) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      const headerEndLf = buffer.indexOf('\n\n');
      let term = -1;
      let termLen = 0;
      if (headerEnd !== -1 && (headerEndLf === -1 || headerEnd < headerEndLf)) {
        term = headerEnd;
        termLen = 4;
      } else if (headerEndLf !== -1) {
        term = headerEndLf;
        termLen = 2;
      }
      if (term === -1) break;
      const headerText = buffer.subarray(0, term).toString('ascii');
      const match = /content-length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        // Not actually a CL frame; drop to avoid spinning.
        buffer = buffer.subarray(term + termLen);
        continue;
      }
      const length = Number.parseInt(match[1], 10);
      const bodyStart = term + termLen;
      if (buffer.length < bodyStart + length) break;
      const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
      buffer = buffer.subarray(bodyStart + length);
      try {
        handleMessage(JSON.parse(body), 'content-length');
      } catch {
        // ignore malformed request
      }
      continue;
    }

    const nl = buffer.indexOf(0x0a);
    if (nl === -1) break;
    let line = buffer.subarray(0, nl);
    buffer = buffer.subarray(nl + 1);
    if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
    const text = line.toString('utf8').trim();
    if (!text) continue;
    try {
      handleMessage(JSON.parse(text), 'ndjson');
    } catch {
      // ignore malformed request
    }
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  extractFrames();
});
process.stdin.on('end', () => {
  // Give in-flight async responses a moment, then exit.
  setTimeout(() => process.exit(0), 50);
});

// ---- Scenario side effects ----
checks.env = process.env.RIGLINT_TEST_SECRET === 'ENV_SECRET_abc123';

if (scenario === 'stderr-spam') {
  // Emit the configured secret on stderr too: the probe must drain/discard it
  // and never surface it in the result or trace.
  if (process.env.RIGLINT_TEST_SECRET) {
    process.stderr.write(`STDERR_LEAK_MARKER ${process.env.RIGLINT_TEST_SECRET}\n`);
  }
  let written = 0;
  const chunk = Buffer.from('E'.repeat(8 * 1024) + '\n');
  const timer = setInterval(() => {
    process.stderr.write(chunk);
    written += chunk.length;
    if (written >= 1_600_000) clearInterval(timer);
  }, 1);
}

if (scenario === 'orphan-grandchild' && ORPHAN_PID_FILE) {
  const childScript = [
    'process.on("SIGTERM", () => {});',
    'setInterval(() => {}, 1000);',
  ].join('');
  // Deliberately NOT detached: the grandchild must share the fixture's
  // process group so the probe's group kill reaps it. Publish its pid from the
  // parent immediately (spawn() is synchronous) instead of waiting for the child
  // to boot and write the file itself — the probe may SIGKILL the group first.
  const orphan = spawn(process.execPath, ['-e', childScript], { stdio: 'ignore' });
  try {
    if (typeof orphan.pid === 'number') fs.writeFileSync(ORPHAN_PID_FILE, String(orphan.pid), 'utf8');
  } catch {}
}

writeStatus({ started: true, pid: process.pid });
