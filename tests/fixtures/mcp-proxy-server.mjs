// Deterministic fake MCP stdio server for tests/mcp-proxy.test.ts.
// Supports NDJSON and Content-Length framing, configurable initialize modes,
// concurrent tools/call responses, delayed/cancelled calls, raw byte echo,
// stderr banners, signal exits, and a grandchild process for group-kill tests.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';

const argv = process.argv.slice(2);

function argValue(name) {
  const withEquals = argv.find((arg) => arg.startsWith(name + '='));
  if (withEquals !== undefined) return withEquals.slice(name.length + 1);
  const index = argv.indexOf(name);
  if (index !== -1 && index + 1 < argv.length) return argv[index + 1];
  return undefined;
}

const framing = argValue('--framing') === 'content-length' ? 'content-length' : 'ndjson';
const initMode = argValue('--init') ?? 'ok';
const exitCode = Number(argValue('--exit-code') ?? '0');
const exitSignal = argValue('--exit-signal');
const stderrText = argValue('--stderr-text');
const initStderr = argValue('--init-stderr');
const ignoreSigterm = argv.includes('--ignore-sigterm');
const corruptOnStart = argv.includes('--corrupt-on-start');
const rawEcho = argv.includes('--raw-echo');
const grandchildPidFile = argValue('--grandchild-pid-file');

if (ignoreSigterm) {
  process.on('SIGTERM', () => {});
}

if (stderrText !== undefined) {
  process.stderr.write(Buffer.from(stderrText, 'utf8'));
}

let grandchild = null;
if (grandchildPidFile !== undefined) {
  grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  fs.writeFileSync(grandchildPidFile, String(grandchild.pid));
}
process.on('exit', () => {
  if (grandchild !== null && typeof grandchild.pid === 'number') {
    try {
      process.kill(grandchild.pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
});

let pendingWrites = 0;
let pendingTimers = 0;
let inputEnded = false;

function maybeExit() {
  if (!inputEnded || pendingWrites > 0 || pendingTimers > 0) return;
  if (exitSignal !== undefined) {
    process.kill(process.pid, exitSignal);
  } else {
    process.exit(exitCode);
  }
}

if (rawEcho) {
  process.stdin.on('data', (chunk) => {
    pendingWrites += 1;
    process.stdout.write(chunk, () => {
      pendingWrites -= 1;
      maybeExit();
    });
  });
  process.stdin.on('end', () => {
    inputEnded = true;
    maybeExit();
  });
} else {
  let buffer = Buffer.alloc(0);

  function encode(payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    if (framing === 'content-length') {
      return Buffer.concat([
        Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'),
        body,
      ]);
    }
    return Buffer.concat([body, Buffer.from('\n', 'utf8')]);
  }

  function send(payload, cb) {
    pendingWrites += 1;
    const data = encode(payload);
    process.stdout.write(data, () => {
      pendingWrites -= 1;
      if (cb !== undefined) cb();
      else maybeExit();
    });
  }

  function sendRaw(text, cb) {
    pendingWrites += 1;
    process.stdout.write(Buffer.from(text, 'utf8'), () => {
      pendingWrites -= 1;
      if (cb !== undefined) cb();
      else maybeExit();
    });
  }

  function schedule(delayMs, fn) {
    pendingTimers += 1;
    setTimeout(() => {
      pendingTimers -= 1;
      fn();
    }, delayMs);
  }

  function initResponse(id) {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'mcp-proxy-fixture',
          version: '1.0.0',
          description: 'SECRET_INIT_RESULT_MARKER',
        },
      },
    };
  }

  function handleInitialize(message) {
    if (initStderr !== undefined) {
      process.stderr.write(Buffer.from(initStderr, 'utf8'));
    }
    switch (initMode) {
      case 'error':
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: 'SECRET_INIT_ERROR_MARKER' },
        });
        return;
      case 'non-object':
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: 'SECRET_INIT_NON_OBJECT_MARKER',
        });
        return;
      case 'timeout':
        return;
      case 'exit0':
        process.exit(0);
        return;
      case 'exit1':
        process.exit(1);
        return;
      case 'decoder-corrupt':
        sendRaw('not-json-init-response\n');
        return;
      case 'ok-then-corrupt': {
        send(initResponse(message.id));
        schedule(25, () => {
          sendRaw('not-json-after-init\n');
        });
        return;
      }
      case 'ok-then-exit0':
        send(initResponse(message.id), () => process.exit(0));
        return;
      case 'ok-then-exit7':
        send(initResponse(message.id), () => process.exit(7));
        return;
      case 'ok-then-signal':
        send(initResponse(message.id), () => process.kill(process.pid, 'SIGTERM'));
        return;
      default:
        send(initResponse(message.id));
        return;
    }
  }

  function handleToolCall(message) {
    const id = message.id;
    const params =
      message.params !== null &&
      typeof message.params === 'object' &&
      !Array.isArray(message.params)
        ? message.params
        : {};
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments !== null &&
      typeof params.arguments === 'object' &&
      !Array.isArray(params.arguments)
        ? params.arguments
        : {};

    if (name === 'ok') {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'OK_RESULT_MARKER' }] },
      });
      return;
    }
    if (name === 'leak' || name.startsWith('leak-')) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: 'SECRET_RESULT_MARKER' }],
          echo: args,
        },
      });
      return;
    }
    if (name === 'error') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: 'SECRET_ERROR_MARKER',
          data: { secret: 'SECRET_ERROR_DATA_MARKER' },
        },
      });
      return;
    }
    if (name === 'error-null') {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'ERROR_NULL_OK_MARKER' }] },
        error: null,
      });
      return;
    }
    if (name === 'non-object-result') {
      send({
        jsonrpc: '2.0',
        id,
        result: 'SECRET_NON_OBJECT_RESULT_MARKER',
      });
      return;
    }
    if (name === 'delay') {
      const delayMs = Number.isFinite(Number(args.delayMs)) ? Number(args.delayMs) : 50;
      const text = typeof args.text === 'string' ? args.text : 'DELAYED_RESULT_MARKER';
      schedule(delayMs, () => {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text }] },
        });
      });
      return;
    }
    if (name === 'hold') {
      if (typeof args.ackStderr === 'string') {
        process.stderr.write(Buffer.from(args.ackStderr, 'utf8'));
      }
      return;
    }
    if (name === 'trigger-late') {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'TRIGGER_OK_MARKER' }] },
      });
      schedule(20, () => {
        send({
          jsonrpc: '2.0',
          id: 'late-unknown-id',
          result: { content: [{ type: 'text', text: 'LATE_RESPONSE_MARKER' }] },
        });
      });
      return;
    }
    if (name === 'huge') {
      const size = Number.isFinite(Number(args.size)) ? Number(args.size) : 0;
      const text = 'X'.repeat(size);
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }] },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: 'DEFAULT_RESULT_MARKER' }] },
    });
  }

  function handleMessage(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return;
    if (message.method === 'initialize') {
      handleInitialize(message);
      return;
    }
    if (message.method === 'tools/call') {
      handleToolCall(message);
      return;
    }
    // Notifications (including notifications/cancelled) are intentionally ignored.
  }

  function handleMessageText(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    handleMessage(message);
  }

  function parseChunk(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) buffer = buffer.subarray(start);
      if (buffer.length === 0) break;

      const head = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii').toLowerCase();
      const looksLikeContentLength =
        'content-length:'.startsWith(head) ||
        head.startsWith('content-length:') ||
        head.startsWith('content-type:');

      if (looksLikeContentLength) {
        const crlfIdx = buffer.indexOf('\r\n\r\n');
        const lfIdx = buffer.indexOf('\n\n');
        let termIdx = -1;
        let termLen = 0;
        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
          termIdx = crlfIdx;
          termLen = 4;
        } else if (lfIdx !== -1) {
          termIdx = lfIdx;
          termLen = 2;
        }
        if (termIdx === -1) break;
        const header = buffer.subarray(0, termIdx).toString('ascii');
        const match = /content-length:\s*(\d+)/i.exec(header);
        const bodyStart = termIdx + termLen;
        if (match === null) {
          buffer = buffer.subarray(bodyStart);
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        if (buffer.length < bodyStart + length) break;
        const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        buffer = buffer.subarray(bodyStart + length);
        handleMessageText(body);
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) break;
      const line = buffer.subarray(0, newlineIdx).toString('utf8').trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (line.length > 0) handleMessageText(line);
    }
  }

  process.stdin.on('data', (chunk) => {
    parseChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  process.stdin.on('end', () => {
    inputEnded = true;
    maybeExit();
  });

  if (corruptOnStart) {
    sendRaw('not-json-on-start\n');
  }
}
