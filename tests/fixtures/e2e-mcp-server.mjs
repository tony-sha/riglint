#!/usr/bin/env node
// Independent MCP stdio fixture for riglint adapter E2E tests.
// It speaks NDJSON and Content-Length framing, supports a small tool set used
// by proxy/probe tests, and never imports production riglint code.

function readArg(name, fallback) {
  const args = process.argv.slice(2);
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(prefix)) return args[i].slice(prefix.length);
  }
  return fallback;
}

function hasFlag(name) {
  const args = process.argv.slice(2);
  return args.includes(name) || args.some((arg) => arg.startsWith(`${name}=`));
}

const framingArg = readArg('--framing', 'auto');
const initMode = readArg('--init-mode', 'ok');
const callDelayMs = Math.max(0, Number(readArg('--call-delay-ms', '0')) || 0);
const stdoutR2 = readArg('--stdout-r2', '');
const stderrNotice = hasFlag('--stderr-notice');

let responseMode = framingArg === 'content-length' || framingArg === 'ndjson' ? framingArg : 'ndjson';
let buffer = Buffer.alloc(0);
let pending = 0;
let stdinEnded = false;
let exitScheduled = false;

function maybeExit() {
  if (!stdinEnded || pending > 0 || exitScheduled) return;
  exitScheduled = true;
  setTimeout(() => process.exit(0), 25);
}

function send(message, afterFlush) {
  pending += 1;
  const body = JSON.stringify(message);
  const frame =
    responseMode === 'content-length'
      ? `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`
      : `${body}\n`;
  process.stdout.write(frame, () => {
    pending = Math.max(0, pending - 1);
    if (typeof afterFlush === 'function') afterFlush();
    maybeExit();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fixtureTool(name, description) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
  };
}

function handleInitialize(id) {
  if (initMode === 'exit-before-response') {
    process.exit(0);
  }
  if (initMode === 'error') {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: 'E2E_INIT_ERROR_SECRET' },
    });
    return;
  }
  send({
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'e2e-fixture', version: '1.0.0' },
    },
  });
}

function handleToolsList(id) {
  send({
    jsonrpc: '2.0',
    id,
    result: {
      tools: [
        fixtureTool('echo_tool', 'E2E_TOOL_DESCRIPTION_SECRET echo tool'),
        fixtureTool('fail_tool', 'E2E_FAIL_DESCRIPTION_SECRET fail tool'),
        fixtureTool('slow_tool', 'E2E_SLOW_DESCRIPTION_SECRET slow tool'),
      ],
    },
  });
}

async function handleToolsCall(id, params) {
  const name = params && typeof params.name === 'string' ? params.name : '';
  const args = params && typeof params.arguments === 'object' && params.arguments !== null
    ? params.arguments
    : {};
  if (name === 'echo_tool') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `E2E_TOOL_RESULT_SECRET ${JSON.stringify(args)}` }],
        isError: false,
      },
    });
    return;
  }
  if (name === 'fail_tool') {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: 'E2E_TOOL_ERROR_SECRET' },
    });
    return;
  }
  if (name === 'slow_tool') {
    await delay(callDelayMs);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: 'E2E_SLOW_RESULT_SECRET' }],
        isError: false,
      },
    });
    return;
  }
  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32602, message: 'E2E_UNKNOWN_TOOL_SECRET' },
  });
}

function handleMessage(message, mode) {
  if (!message || typeof message !== 'object') return;
  if (framingArg === 'auto') responseMode = mode === 'content-length' ? 'content-length' : 'ndjson';
  if (message.method === 'initialize' && message.id !== undefined) {
    handleInitialize(message.id);
  } else if (message.method === 'notifications/initialized') {
    // No response for notifications.
  } else if (message.method === 'tools/list' && message.id !== undefined) {
    handleToolsList(message.id);
  } else if (message.method === 'tools/call' && message.id !== undefined) {
    void handleToolsCall(message.id, message.params || {});
  } else if (message.method === 'ping' && message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
  } else if (message.id !== undefined && message.method === undefined) {
    // Client response to a server-initiated request; nothing to do.
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'E2E_METHOD_NOT_FOUND_SECRET' } });
  }
}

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
        // Ignore malformed requests just like the production fixtures do.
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
      // Ignore malformed requests.
    }
  }
}

if (stdoutR2) {
  const custom = process.env.CUSTOM_VAR || '';
  let line = '';
  if (stdoutR2 === 'keys') {
    line =
      'openaiApiKey=openai_camel_secret myAccessToken=access_camel_secret ' +
      'dbPassword=db_camel_secret password.raw=hunter2 secret123=abc';
  } else if (stdoutR2 === 'env') {
    line =
      `DB_PASSWORD=${process.env.DB_PASSWORD || ''} MY_API_KEY=${process.env.MY_API_KEY || ''} ` +
      `OPENAI_API_KEY=${process.env.OPENAI_API_KEY || ''}`;
  } else if (stdoutR2 === 'suffix') {
    line = `CUSTOM_VAR=${custom}=more CUSTOM_VAR=${custom}:tail`;
  } else if (stdoutR2 === 'readable') {
    line =
      'package.json server.js index.html processRequestHandler ' +
      'mcp_server_diagnostics supercalifragilisticexpialidocious token=abc&foo=bar';
  } else if (stdoutR2 === 'edge') {
    line =
      'edge {\\"token\\":\\"escaped_secret\\"} [REDACTED]=bare_placeholder_secret ' +
      '"[REDACTED]": "quoted_placeholder_secret"';
  }
  if (line) process.stdout.write(`${line}\n`);
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  extractFrames();
});
process.stdin.on('end', () => {
  stdinEnded = true;
  maybeExit();
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

if (stderrNotice) {
  process.stderr.write('E2E_STDERR_NOTICE\n');
}
