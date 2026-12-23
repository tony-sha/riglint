import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createAdapterContext } from '../src/adapters/context.js';
import { AdapterError, TraceWriterError } from '../src/adapters/errors.js';
import { runMcpProxy } from '../src/adapters/mcp-proxy.js';
import type { McpProxyOptions, McpProxyResult } from '../src/adapters/types.js';
import { encodeFrame, StdioFrameDecoder } from '../src/mcp/stdio.js';
import type { FramingMode } from '../src/mcp/stdio.js';
import { analyzeParsedTrace } from '../src/trace/analyze.js';
import { parseTraceText } from '../src/trace/parse.js';
import type { RigInventory } from '../src/types/inventory.js';
import type { RigLintReport } from '../src/types/report.js';
import type {
  McpCalledEvent,
  McpStartedEvent,
  ParsedTrace,
  RigRuntimeEvent,
  SessionEndEvent,
  SessionStartEvent,
} from '../src/types/runtime.js';
import { shortHash } from '../src/utils/hash.js';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/mcp-proxy-server.mjs', import.meta.url));

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${message}`);
    }
    await delay(10);
  }
}

interface FixtureOptions {
  framing?: FramingMode;
  init?: string;
  extraArgs?: string[];
  command?: string;
  args?: string[];
}

interface Fixture {
  projectDir: string;
  fakeHome: string;
  tracePath: string;
  env: Record<string, string>;
  serverId: string;
  serverRef: string;
  baseline: RigLintReport;
  inventory: RigInventory;
  framing: FramingMode;
  command: string;
  args: string[];
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'riglint-mcp-proxy-'));
  tempRoots.push(root);
  const projectDir = join(root, 'project');
  const fakeHome = join(root, 'home');
  mkdirSync(projectDir);
  mkdirSync(fakeHome);

  const framing: FramingMode = options.framing ?? 'ndjson';
  const init = options.init ?? 'ok';
  const args =
    options.args ??
    [
      FIXTURE_PATH,
      '--framing',
      framing,
      '--init',
      init,
      ...(options.extraArgs ?? []),
      'SECRET_ARG_MARKER',
    ];
  const command = options.command ?? process.execPath;
  const mcpConfig = {
    mcpServers: {
      fixture: {
        command,
        args,
        env: { FIXTURE_SECRET_ENV: 'SECRET_ENV_MARKER' },
      },
    },
  };
  writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify(mcpConfig, null, 2));

  const env: Record<string, string> = {
    HOME: fakeHome,
    CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
    CODEX_HOME: join(fakeHome, '.codex'),
    FIXTURE_SECRET_ENV: 'SECRET_ENV_MARKER',
  };
  const ctx = createAdapterContext({ projectDir, env });
  const server = ctx.fullInventory.mcpServers.find((record) => record.name === 'fixture');
  if (server === undefined) throw new Error('fixture MCP server was not discovered');
  return {
    projectDir,
    fakeHome,
    tracePath: join(root, 'trace.jsonl'),
    env,
    serverId: server.id,
    serverRef: shortHash('mcp:' + server.id),
    baseline: ctx.baseline,
    inventory: ctx.fullInventory,
    framing,
    command,
    args,
  };
}

type StartOverrides = Partial<
  Omit<McpProxyOptions, 'projectDir' | 'tracePath' | 'serverName' | 'input' | 'output' | 'error'>
>;

interface RunningProxy {
  input: PassThrough;
  output: PassThrough;
  error: PassThrough;
  outputBuffer(): Buffer;
  errorBuffer(): Buffer;
  outputText(): string;
  errorText(): string;
  sendFrame(payload: unknown): void;
  sendRaw(data: Buffer | string): void;
  endInput(): void;
  result: Promise<McpProxyResult>;
}

function startProxy(fx: Fixture, overrides: StartOverrides = {}): RunningProxy {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  const outputChunks: Buffer[] = [];
  const errorChunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => {
    outputChunks.push(Buffer.from(chunk));
  });
  error.on('data', (chunk: Buffer) => {
    errorChunks.push(Buffer.from(chunk));
  });
  const options: McpProxyOptions = {
    projectDir: fx.projectDir,
    tracePath: fx.tracePath,
    serverName: 'fixture',
    command: fx.command,
    args: fx.args,
    env: fx.env,
    input,
    output,
    error,
    ...overrides,
  };
  const result = runMcpProxy(options);
  return {
    input,
    output,
    error,
    outputBuffer: () => Buffer.concat(outputChunks),
    errorBuffer: () => Buffer.concat(errorChunks),
    outputText: () => Buffer.concat(outputChunks).toString('utf8'),
    errorText: () => Buffer.concat(errorChunks).toString('utf8'),
    sendFrame: (payload: unknown) => {
      input.write(encodeFrame(payload, fx.framing));
    },
    sendRaw: (data: Buffer | string) => {
      input.write(data);
    },
    endInput: () => {
      input.end();
    },
    result,
  };
}

function readTraceText(fx: Fixture): string {
  if (!existsSync(fx.tracePath)) return '';
  return readFileSync(fx.tracePath, 'utf8');
}

function readTrace(fx: Fixture): ParsedTrace {
  return parseTraceText(readTraceText(fx));
}

async function waitForTrace(
  fx: Fixture,
  predicate: (parsed: ParsedTrace) => boolean,
  message: string,
  timeoutMs = 5000
): Promise<ParsedTrace> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let parsed: ParsedTrace | null = null;
    try {
      parsed = readTrace(fx);
    } catch {
      parsed = null;
    }
    if (parsed !== null && predicate(parsed)) return parsed;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for trace condition: ${message}`);
    }
    await delay(15);
  }
}

function initRequest(id: number | string = 1): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'SECRET_PARAM_MARKER', version: '0.0.0' },
    },
  };
}

function callRequest(
  id: unknown,
  name: string,
  args: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  };
}

const FORBIDDEN_MARKERS = [
  'SECRET_ARG_MARKER',
  'SECRET_ENV_MARKER',
  'SECRET_INIT_RESULT_MARKER',
  'SECRET_INIT_ERROR_MARKER',
  'SECRET_INIT_NON_OBJECT_MARKER',
  'SECRET_RESULT_MARKER',
  'SECRET_ERROR_MARKER',
  'SECRET_ERROR_DATA_MARKER',
  'SECRET_NON_OBJECT_RESULT_MARKER',
  'SECRET_PARAM_MARKER',
  'https://secret.example',
  'SECRET_COMMAND_MARKER',
];

function expectNoLeak(traceText: string, extra: string[] = []): void {
  for (const marker of [...FORBIDDEN_MARKERS, ...extra]) {
    expect(traceText).not.toContain(marker);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? (err as { code?: unknown }).code
        : undefined;
    return code !== 'ESRCH';
  }
}

function asStarted(event: RigRuntimeEvent): McpStartedEvent {
  expect(event.kind).toBe('mcp_started');
  return event as McpStartedEvent;
}

function asCalled(event: RigRuntimeEvent): McpCalledEvent {
  expect(event.kind).toBe('mcp_called');
  return event as McpCalledEvent;
}

function asEnd(event: RigRuntimeEvent): SessionEndEvent {
  expect(event.kind).toBe('session_end');
  return event as SessionEndEvent;
}

function asStart(event: RigRuntimeEvent): SessionStartEvent {
  expect(event.kind).toBe('session_start');
  return event as SessionStartEvent;
}

const EXPECTED_INIT_RESULT = {
  protocolVersion: '2025-06-18',
  capabilities: { tools: {} },
  serverInfo: {
    name: 'mcp-proxy-fixture',
    version: '1.0.0',
    description: 'SECRET_INIT_RESULT_MARKER',
  },
};

describe.each<FramingMode>(['ndjson', 'content-length'])('framing %s', (framing) => {
  it('transparently forwards initialize and tools/call bytes, stderr, and writes a clean trace', async () => {
    const fx = createFixture({
      framing,
      init: 'ok',
      extraArgs: [
        '--init-stderr',
        'STDERR_INIT_MARKER\n',
        '--stderr-text',
        'STDERR_BOOT_MARKER\n',
      ],
    });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitFor(() => p.outputText().includes('"serverInfo"'), 'initialize response');
    p.sendFrame(
      callRequest(2, 'leak', {
        secret: 'SECRET_PARAM_MARKER',
        url: 'https://secret.example/secret',
      })
    );
    await waitFor(() => p.outputText().includes('SECRET_RESULT_MARKER'), 'tool result');
    await waitForTrace(
      fx,
      (trace) => trace.events.filter((event) => event.kind === 'mcp_called').length === 1,
      'mcp_called'
    );
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    expect(result.serverRef).toBe(fx.serverRef);
    expect(result.eventsWritten).toBe(4);

    const expectedInit = { jsonrpc: '2.0', id: 1, result: EXPECTED_INIT_RESULT };
    const expectedCall = {
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{ type: 'text', text: 'SECRET_RESULT_MARKER' }],
        echo: { secret: 'SECRET_PARAM_MARKER', url: 'https://secret.example/secret' },
      },
    };
    const expectedOutput = Buffer.concat([
      encodeFrame(expectedInit, framing),
      encodeFrame(expectedCall, framing),
    ]);
    expect(p.outputBuffer().equals(expectedOutput)).toBe(true);
    expect(p.errorText()).toBe('STDERR_BOOT_MARKER\nSTDERR_INIT_MARKER\n');

    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.meta.acceptedEvents).toBe(4);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'mcp_called',
      'session_end',
    ]);
    const start = asStart(parsed.events[0]);
    expect(start.agent).toBe('claude');
    expect(start.sessionId).not.toBe('');
    expect(asStarted(parsed.events[1])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: true,
    });
    expect(asCalled(parsed.events[2])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: true,
    });
    expect(asEnd(parsed.events[3])).toMatchObject({ status: 'ok' });
    expect(asStarted(parsed.events[1]).failureCode).toBeUndefined();
    expect(asCalled(parsed.events[2]).failureCode).toBeUndefined();

    expectNoLeak(raw, [
      fx.projectDir,
      fx.fakeHome,
      FIXTURE_PATH,
      'STDERR_INIT_MARKER',
      'STDERR_BOOT_MARKER',
      'mcp-proxy-fixture',
    ]);
  });
});

describe('initialize lifecycle', () => {
  it.each([
    ['error', 'error', 'SECRET_INIT_ERROR_MARKER'],
    ['non-object', 'non-object', 'SECRET_INIT_NON_OBJECT_MARKER'],
  ])('records initialize %s as protocol_error', async (_label, initMode, marker) => {
    const fx = createFixture({ init: initMode });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitFor(() => p.outputText().includes(marker), 'initialize response');
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'session_end',
    ]);
    expect(asStarted(parsed.events[1])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: false,
      failureCode: 'protocol_error',
    });
    expect(asEnd(parsed.events[2])).toMatchObject({ status: 'error' });
    expectNoLeak(raw, [fx.projectDir, fx.fakeHome, FIXTURE_PATH]);
  });

  it('times out a pending initialize, kills the child, and closes pending calls as protocol_error', async () => {
    const fx = createFixture({ init: 'timeout' });
    const p = startProxy(fx, { startupTimeoutMs: 400 });
    p.sendFrame(initRequest(1));
    p.sendFrame(
      callRequest(2, 'hold', { ackStderr: 'HOLD_TIMEOUT_ACK\n' })
    );
    await waitFor(() => p.errorText().includes('HOLD_TIMEOUT_ACK'), 'hold ack');
    const result = await p.result;

    expect(result.exitCode).toBe(1);
    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'mcp_called',
      'session_end',
    ]);
    expect(asStarted(parsed.events[1])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: false,
      failureCode: 'timeout',
    });
    expect(asCalled(parsed.events[2])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: false,
      failureCode: 'protocol_error',
    });
    expect(asEnd(parsed.events[3])).toMatchObject({ status: 'error' });
    expect(p.outputBuffer().length).toBe(0);
    expectNoLeak(raw, [fx.projectDir, fx.fakeHome, FIXTURE_PATH, 'HOLD_TIMEOUT_ACK']);
  });

  it('does not write mcp_started or kill the child when initialize is never sent', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx, { startupTimeoutMs: 100 });
    let settled = false;
    void p.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    p.sendFrame(callRequest(1, 'ok', {}));
    await waitFor(() => p.outputText().includes('OK_RESULT_MARKER'), 'call result');
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_called'),
      'mcp_called'
    );
    await delay(220);
    expect(settled).toBe(false);
    const mid = readTrace(fx);
    expect(mid.events.filter((event) => event.kind === 'mcp_started')).toHaveLength(0);
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_called',
      'session_end',
    ]);
    expect(asEnd(parsed.events[2])).toMatchObject({ status: 'ok' });
  });

  it.each(['exit0', 'exit1'])(
    'records protocol_error and exitCode 1 when the child exits (%s) before the initialize response',
    async (initMode) => {
      const fx = createFixture({ init: initMode });
      const p = startProxy(fx, { startupTimeoutMs: 5000 });
      p.sendFrame(initRequest(1));
      const result = await p.result;

      expect(result.exitCode).toBe(1);
      const raw = readTraceText(fx);
      const parsed = parseTraceText(raw);
      expect(parsed.droppedEvents.total).toBe(0);
      expect(parsed.events.map((event) => event.kind)).toEqual([
        'session_start',
        'mcp_started',
        'session_end',
      ]);
      expect(asStarted(parsed.events[1])).toMatchObject({
        mcpServerId: fx.serverId,
        ok: false,
        failureCode: 'protocol_error',
      });
      expect(asEnd(parsed.events[2])).toMatchObject({ status: 'error' });
      expect(p.outputBuffer().length).toBe(0);
    }
  );

  it('does not treat child exit as early after a successful initialize response', async () => {
    const fx = createFixture({ init: 'ok-then-exit0' });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'session_end',
    ]);
    expect(asStarted(parsed.events[1])).toMatchObject({ ok: true });
    expect(asEnd(parsed.events[2])).toMatchObject({ status: 'ok' });
  });

  it('handles server decoder failure before initialize: one protocol_error on first initialize, no timeout, forwarding continues', async () => {
    const fx = createFixture({ extraArgs: ['--corrupt-on-start'] });
    const p = startProxy(fx, { startupTimeoutMs: 120 });
    let settled = false;
    void p.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await waitFor(() => p.outputText().includes('not-json-on-start'), 'corrupt output');
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'session_start'),
      'session_start'
    );
    await delay(220);
    expect(settled).toBe(false);
    let parsed = readTrace(fx);
    expect(parsed.events.filter((event) => event.kind === 'mcp_started')).toHaveLength(0);

    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'protocol_error mcp_started'
    );
    await delay(220);
    expect(settled).toBe(false);
    parsed = readTrace(fx);
    const starts = parsed.events.filter((event) => event.kind === 'mcp_started');
    expect(starts).toHaveLength(1);
    expect(asStarted(starts[0])).toMatchObject({ ok: false, failureCode: 'protocol_error' });
    expect(
      parsed.events.some(
        (event) => event.kind === 'mcp_started' && event.failureCode === 'timeout'
      )
    ).toBe(false);

    p.sendFrame(callRequest(2, 'ok', {}));
    await waitFor(() => p.outputText().includes('OK_RESULT_MARKER'), 'forwarded call result');
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    parsed = readTrace(fx);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'mcp_called',
      'session_end',
    ]);
    expect(parsed.events.filter((event) => event.kind === 'mcp_started')).toHaveLength(1);
    expect(asCalled(parsed.events[2])).toMatchObject({ ok: false, failureCode: 'protocol_error' });
    expect(asEnd(parsed.events[3])).toMatchObject({ status: 'error' });
  });

  it('keeps session error when server decoder fails before initialize and initialize is never sent', async () => {
    const fx = createFixture({ extraArgs: ['--corrupt-on-start'] });
    const p = startProxy(fx, { startupTimeoutMs: 100 });
    let settled = false;
    void p.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await waitFor(() => p.outputText().includes('not-json-on-start'), 'corrupt output');
    await delay(200);
    expect(settled).toBe(false);
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual(['session_start', 'session_end']);
    expect(asEnd(parsed.events[1])).toMatchObject({ status: 'error' });
  });

  it('records protocol_error once and cancels the startup timer when the server decoder fails while initialize is pending', async () => {
    const fx = createFixture({ init: 'decoder-corrupt' });
    const p = startProxy(fx, { startupTimeoutMs: 120 });
    let settled = false;
    void p.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'protocol_error mcp_started'
    );
    await waitFor(
      () => p.outputText().includes('not-json-init-response'),
      'corrupt output forwarded'
    );
    await delay(250);
    expect(settled).toBe(false);
    const mid = readTrace(fx);
    const starts = mid.events.filter((event) => event.kind === 'mcp_started');
    expect(starts).toHaveLength(1);
    expect(asStarted(starts[0])).toMatchObject({ ok: false, failureCode: 'protocol_error' });
    expect(
      mid.events.some(
        (event) => event.kind === 'mcp_started' && event.failureCode === 'timeout'
      )
    ).toBe(false);

    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(0);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'session_end',
    ]);
    expect(asEnd(parsed.events[2])).toMatchObject({ status: 'error' });
  });

  it('keeps session error when the decoder fails after a successful initialize with no pending calls', async () => {
    const fx = createFixture({ init: 'ok-then-corrupt' });
    const p = startProxy(fx, { startupTimeoutMs: 120 });
    let settled = false;
    void p.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    p.sendFrame(initRequest(1));
    await waitFor(() => p.outputText().includes('SECRET_INIT_RESULT_MARKER'), 'init response');
    await waitFor(() => p.outputText().includes('not-json-after-init'), 'corrupt output');
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    await delay(220);
    expect(settled).toBe(false);
    const mid = readTrace(fx);
    expect(mid.events.filter((event) => event.kind === 'mcp_started')).toHaveLength(1);
    expect(asStarted(mid.events[1])).toMatchObject({ ok: true });

    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(0);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'session_end',
    ]);
    expect(asEnd(parsed.events[2])).toMatchObject({ status: 'error' });
    expect(parsed.events.filter((event) => event.kind === 'mcp_started')).toHaveLength(1);
  });
});

describe('tools/call observation', () => {
  it('records success, JSON-RPC error, error:null, and non-object results', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.sendFrame(callRequest(2, 'ok', {}));
    p.sendFrame(callRequest(3, 'error', {}));
    p.sendFrame(callRequest(4, 'error-null', {}));
    p.sendFrame(callRequest(5, 'non-object-result', {}));
    await waitForTrace(
      fx,
      (trace) => trace.events.filter((event) => event.kind === 'mcp_called').length === 4,
      'four mcp_called'
    );
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.droppedEvents.total).toBe(0);
    const calls = parsed.events.filter((event) => event.kind === 'mcp_called');
    expect(calls).toHaveLength(4);
    expect(asCalled(calls[0])).toMatchObject({ mcpServerId: fx.serverId, ok: true });
    expect(asCalled(calls[0]).failureCode).toBeUndefined();
    expect(asCalled(calls[1])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: false,
      failureCode: 'tool_error',
    });
    expect(asCalled(calls[2])).toMatchObject({ mcpServerId: fx.serverId, ok: true });
    expect(asCalled(calls[2]).failureCode).toBeUndefined();
    expect(asCalled(calls[3])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: false,
      failureCode: 'protocol_error',
    });
    expect(asEnd(parsed.events[parsed.events.length - 1])).toMatchObject({ status: 'error' });
    expect(p.outputText()).toContain('OK_RESULT_MARKER');
    expect(p.outputText()).toContain('ERROR_NULL_OK_MARKER');
    expect(p.outputText()).toContain('SECRET_ERROR_MARKER');
    expect(p.outputText()).toContain('SECRET_NON_OBJECT_RESULT_MARKER');
    expectNoLeak(raw, [fx.projectDir, fx.fakeHome, FIXTURE_PATH]);
  });

  it('records cancellations as unknown, ignores late responses, and ignores unknown response ids', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.sendFrame(
      callRequest(10, 'delay', {
        delayMs: 120,
        text: 'DELAYED_SECRET_MARKER',
        secret: 'SECRET_PARAM_MARKER',
      })
    );
    p.sendFrame({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 10, reason: 'SECRET_PARAM_MARKER' },
    });
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_called'),
      'cancelled mcp_called'
    );
    p.sendFrame(callRequest(11, 'trigger-late', {}));
    await waitForTrace(
      fx,
      (trace) => trace.events.filter((event) => event.kind === 'mcp_called').length === 2,
      'second mcp_called'
    );
    await waitFor(() => p.outputText().includes('LATE_RESPONSE_MARKER'), 'late response forwarded');
    await waitFor(
      () => p.outputText().includes('DELAYED_SECRET_MARKER'),
      'delayed response forwarded'
    );
    await delay(80);
    const mid = readTrace(fx);
    const calls = mid.events.filter((event) => event.kind === 'mcp_called');
    expect(calls).toHaveLength(2);
    expect(asCalled(calls[0])).toMatchObject({ ok: false, failureCode: 'unknown' });
    expect(asCalled(calls[1])).toMatchObject({ ok: true });
    expect(mid.events.filter((event) => event.kind === 'mcp_started')).toHaveLength(1);

    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(0);
    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.events.filter((event) => event.kind === 'mcp_called')).toHaveLength(2);
    expect(asEnd(parsed.events[parsed.events.length - 1])).toMatchObject({ status: 'ok' });
    expectNoLeak(raw, [fx.projectDir, fx.fakeHome, FIXTURE_PATH, 'DELAYED_SECRET_MARKER']);
  });

  it('ignores duplicate in-flight ids and allows id reuse after the response', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.sendFrame(callRequest(20, 'delay', { delayMs: 100, text: 'FIRST_RESPONSE_MARKER' }));
    p.sendFrame(callRequest(20, 'hold', { ackStderr: 'DUP_HOLD_ACK\n' }));
    await waitFor(() => p.outputText().includes('FIRST_RESPONSE_MARKER'), 'first response');
    await waitFor(() => p.errorText().includes('DUP_HOLD_ACK'), 'duplicate request forwarded');
    await waitForTrace(
      fx,
      (trace) => trace.events.filter((event) => event.kind === 'mcp_called').length === 1,
      'one mcp_called'
    );
    p.sendFrame(callRequest(20, 'ok', {}));
    await waitForTrace(
      fx,
      (trace) => trace.events.filter((event) => event.kind === 'mcp_called').length === 2,
      'reused id mcp_called'
    );
    await delay(50);
    const parsed = readTrace(fx);
    const calls = parsed.events.filter((event) => event.kind === 'mcp_called');
    expect(calls).toHaveLength(2);
    expect(asCalled(calls[0])).toMatchObject({ ok: true });
    expect(asCalled(calls[1])).toMatchObject({ ok: true });

    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(0);
    expect(readTrace(fx).events.filter((event) => event.kind === 'mcp_called')).toHaveLength(2);
  });

  it('separates numeric and string ids, ignores invalid ids, and closes pending calls in arrival order on exit', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.sendFrame(callRequest(0, 'hold', { ackStderr: 'HOLD_NUM_ACK\n' }));
    await waitFor(() => p.errorText().includes('HOLD_NUM_ACK'), 'numeric hold ack');
    await delay(60);
    p.sendFrame(callRequest('0', 'hold', { ackStderr: 'HOLD_STR_ACK\n' }));
    await waitFor(() => p.errorText().includes('HOLD_STR_ACK'), 'string hold ack');
    await delay(60);
    p.sendFrame(callRequest(2, 'hold', {}));
    p.sendFrame(callRequest(null, 'ok', {}));
    p.sendFrame(callRequest(true, 'ok', {}));
    await waitFor(() => p.outputText().includes('OK_RESULT_MARKER'), 'invalid id response forwarded');
    await delay(40);

    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(0);
    const parsed = readTrace(fx);
    expect(parsed.droppedEvents.total).toBe(0);
    const calls = parsed.events.filter((event) => event.kind === 'mcp_called');
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(asCalled(call)).toMatchObject({ ok: false, failureCode: 'protocol_error' });
    }
    const durations = calls.map((event) => asCalled(event).durationMs);
    expect(durations[0]).toBeGreaterThanOrEqual(durations[1]);
    expect(durations[1]).toBeGreaterThanOrEqual(durations[2]);
    expect(durations[0] - durations[2]).toBeGreaterThanOrEqual(40);
    expect(asEnd(parsed.events[parsed.events.length - 1])).toMatchObject({ status: 'error' });
  });
});

describe('child exit and signals', () => {
  it('mirrors a nonzero child exit code and marks the session error', async () => {
    const fx = createFixture({ extraArgs: ['--exit-code', '7'] });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(7);
    const parsed = readTrace(fx);
    expect(asEnd(parsed.events[parsed.events.length - 1])).toMatchObject({ status: 'error' });
  });

  it('maps signal termination to 128 + signal number and marks the session error', async () => {
    const fx = createFixture({ extraArgs: ['--exit-signal', 'SIGTERM'] });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(143);
    const parsed = readTrace(fx);
    expect(asEnd(parsed.events[parsed.events.length - 1])).toMatchObject({ status: 'error' });
  });

  it('returns exit code 1 and terminates the child when output emits EPIPE', async () => {
    const fx = createFixture({ init: 'ok' });
    const input = new PassThrough();
    const error = new PassThrough();
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        callback(err);
      },
    });
    output.on('error', () => {
      // The proxy observes EPIPE; this keeps the test stream from becoming uncaught.
    });
    const resultPromise = runMcpProxy({
      projectDir: fx.projectDir,
      tracePath: fx.tracePath,
      serverName: 'fixture',
      command: fx.command,
      args: fx.args,
      env: fx.env,
      input,
      output,
      error,
      startupTimeoutMs: 5000,
    });
    input.write(encodeFrame(initRequest(1), fx.framing));
    const result = await resultPromise;
    expect(result.exitCode).toBe(1);
    const parsed = readTrace(fx);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(asEnd(parsed.events[parsed.events.length - 1])).toMatchObject({ status: 'error' });
  });
});

describe('abort handling', () => {
  it('aborts pending initialize and pending calls, terminates the child, and records aborted', async () => {
    const fx = createFixture({ init: 'timeout' });
    const controller = new AbortController();
    const p = startProxy(fx, { startupTimeoutMs: 5000, signal: controller.signal });
    p.sendFrame(initRequest(1));
    p.sendFrame(callRequest(2, 'hold', { ackStderr: 'HOLD_ABORT_ACK\n' }));
    await waitFor(() => p.errorText().includes('HOLD_ABORT_ACK'), 'hold ack');
    controller.abort();
    const result = await p.result;

    expect(result.exitCode).toBe(1);
    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_called',
      'mcp_started',
      'session_end',
    ]);
    expect(asCalled(parsed.events[1])).toMatchObject({ ok: false, failureCode: 'protocol_error' });
    expect(asStarted(parsed.events[2])).toMatchObject({ ok: false, failureCode: 'protocol_error' });
    expect(asEnd(parsed.events[3])).toMatchObject({ status: 'aborted' });
    expectNoLeak(raw, [fx.projectDir, fx.fakeHome, FIXTURE_PATH, 'HOLD_ABORT_ACK']);
  });

  it('aborts after initialize success with a pending call', async () => {
    const fx = createFixture({ init: 'ok' });
    const controller = new AbortController();
    const p = startProxy(fx, { startupTimeoutMs: 5000, signal: controller.signal });
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.sendFrame(callRequest(2, 'hold', { ackStderr: 'HOLD_ABORT_AFTER_ACK\n' }));
    await waitFor(() => p.errorText().includes('HOLD_ABORT_AFTER_ACK'), 'hold ack');
    controller.abort();
    const result = await p.result;

    expect(result.exitCode).toBe(1);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'mcp_called',
      'session_end',
    ]);
    expect(asStarted(parsed.events[1])).toMatchObject({ ok: true });
    expect(asCalled(parsed.events[2])).toMatchObject({ ok: false, failureCode: 'protocol_error' });
    expect(asEnd(parsed.events[3])).toMatchObject({ status: 'aborted' });
  });

  it('escalates SIGTERM to SIGKILL after 500ms and kills the child process group', async () => {
    const root = mkdtempSync(join(tmpdir(), 'riglint-mcp-pid-'));
    tempRoots.push(root);
    const pidFile = join(root, 'grandchild.pid');
    const fx = createFixture({
      init: 'ok',
      extraArgs: ['--ignore-sigterm', '--grandchild-pid-file', pidFile],
    });
    const controller = new AbortController();
    const p = startProxy(fx, { startupTimeoutMs: 5000, signal: controller.signal });
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    await waitFor(
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0,
      'grandchild pid file'
    );
    const grandchildPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    expect(Number.isInteger(grandchildPid)).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    const startedAt = Date.now();
    controller.abort();
    const result = await p.result;
    const elapsed = Date.now() - startedAt;
    expect(result.exitCode).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(elapsed).toBeLessThan(4000);
    const parsed = readTrace(fx);
    expect(asEnd(parsed.events[parsed.events.length - 1])).toMatchObject({ status: 'aborted' });
    await waitFor(() => !isProcessAlive(grandchildPid), 'grandchild termination', 2000);
  });
});

describe('spawn failure and argument validation', () => {
  it('writes spawn_error trace events and throws MCP_PROXY_SPAWN_FAILED on spawn ENOENT', async () => {
    const fx = createFixture({
      command: '/nonexistent/SECRET_COMMAND_MARKER',
      args: ['SECRET_ARG_MARKER'],
    });
    const p = startProxy(fx);
    const err = await p.result.then(
      () => null,
      (reason: unknown) => reason
    );
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('MCP_PROXY_SPAWN_FAILED');
    expect((err as AdapterError).message).toBe(
      'Failed to spawn the MCP proxy child process.'
    );
    expect(p.outputBuffer().length).toBe(0);
    expect(p.errorBuffer().length).toBe(0);
    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'session_end',
    ]);
    expect(asStarted(parsed.events[1])).toMatchObject({
      mcpServerId: fx.serverId,
      ok: false,
      failureCode: 'spawn_error',
      durationMs: 0,
    });
    expect(asEnd(parsed.events[2])).toMatchObject({ status: 'error' });
    expectNoLeak(raw, [fx.projectDir, fx.fakeHome, '/nonexistent']);
  });

  it('rejects invalid options with MCP_PROXY_INVALID_ARGS before touching the trace', async () => {
    const fx = createFixture();
    const base: McpProxyOptions = {
      projectDir: fx.projectDir,
      tracePath: fx.tracePath,
      serverName: 'fixture',
      command: fx.command,
      args: fx.args,
      env: fx.env,
      input: new PassThrough(),
      output: new PassThrough(),
      error: new PassThrough(),
    };
    const invalidCases: Array<Partial<McpProxyOptions>> = [
      { projectDir: '' },
      { tracePath: '-' },
      { tracePath: '' },
      { serverName: '' },
      { command: '' },
      { args: ['ok', 1 as unknown as string] },
      { startupTimeoutMs: 50 },
      { startupTimeoutMs: 600_001 },
      { startupTimeoutMs: 1.5 },
      { agent: '' },
      { scope: 'workspace' as never },
      { cwd: '' },
      { env: [] as never },
      { input: {} as never },
      { output: {} as never },
      { error: {} as never },
      { signal: {} as never },
    ];
    for (const patch of invalidCases) {
      const err = await runMcpProxy({ ...base, ...patch }).then(
        () => null,
        (reason: unknown) => reason
      );
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).code).toBe('MCP_PROXY_INVALID_ARGS');
    }
    const rawErr = await runMcpProxy(null as never).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(rawErr).toBeInstanceOf(AdapterError);
    expect((rawErr as AdapterError).code).toBe('MCP_PROXY_INVALID_ARGS');
    expect(existsSync(fx.tracePath)).toBe(false);
  });

  it('rejects unknown server names with MCP_SERVER_NOT_FOUND and creates no trace', async () => {
    const fx = createFixture();
    const err = await runMcpProxy({
      projectDir: fx.projectDir,
      tracePath: fx.tracePath,
      serverName: 'missing-server',
      command: fx.command,
      args: fx.args,
      env: fx.env,
      input: new PassThrough(),
      output: new PassThrough(),
      error: new PassThrough(),
    }).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('MCP_SERVER_NOT_FOUND');
    expect(existsSync(fx.tracePath)).toBe(false);
  });

  it('rejects ambiguous server resolution with MCP_SERVER_AMBIGUOUS', async () => {
    const fx = createFixture();
    mkdirSync(join(fx.projectDir, '.cursor'), { recursive: true });
    writeFileSync(
      join(fx.projectDir, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          fixture: { command: process.execPath, args: [] },
        },
      })
    );
    const err = await runMcpProxy({
      projectDir: fx.projectDir,
      tracePath: fx.tracePath,
      serverName: 'fixture',
      command: fx.command,
      args: fx.args,
      env: fx.env,
      input: new PassThrough(),
      output: new PassThrough(),
      error: new PassThrough(),
    }).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('MCP_SERVER_AMBIGUOUS');
    expect(existsSync(fx.tracePath)).toBe(false);
  });

  it('closes the session as aborted without spawning when the signal is already aborted', async () => {
    const fx = createFixture({ init: 'ok' });
    const controller = new AbortController();
    controller.abort();
    const p = startProxy(fx, { signal: controller.signal });
    const result = await p.result;

    expect(result.exitCode).toBe(1);
    expect(result.eventsWritten).toBe(2);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual(['session_start', 'session_end']);
    expect(asEnd(parsed.events[1])).toMatchObject({ status: 'aborted' });
    expect(p.outputBuffer().length).toBe(0);
  });

  it('throws TraceWriterError for an invalid trace target before spawning', async () => {
    const fx = createFixture();
    const err = await runMcpProxy({
      projectDir: fx.projectDir,
      tracePath: fx.projectDir,
      serverName: 'fixture',
      command: fx.command,
      args: fx.args,
      env: fx.env,
      input: new PassThrough(),
      output: new PassThrough(),
      error: new PassThrough(),
    }).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(err).toBeInstanceOf(TraceWriterError);
    expect((err as TraceWriterError).code).toBe('TRACE_WRITER_INVALID_ARGUMENT');
  });
});

describe('oversized frames and decoder failure transparency', () => {
  describe.each<FramingMode>(['ndjson', 'content-length'])('oversized response (%s)', (framing) => {
    it('forwards >4MiB response bytes exactly and disables server observation', async () => {
      const fx = createFixture({ framing, init: 'ok' });
      const p = startProxy(fx);
      p.sendFrame(initRequest(1));
      await waitFor(
        () => p.outputText().includes('SECRET_INIT_RESULT_MARKER'),
        'initialize response'
      );
      await waitForTrace(
        fx,
        (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
        'mcp_started'
      );
      const size = 4 * 1024 * 1024 + 2048;
      p.sendFrame(callRequest(2, 'huge', { size }));
      await waitFor(() => p.outputBuffer().length > size, 'huge response', 15000);
      p.endInput();
      const result = await p.result;

      expect(result.exitCode).toBe(0);
      const expectedInit = { jsonrpc: '2.0', id: 1, result: EXPECTED_INIT_RESULT };
      const expectedHuge = {
        jsonrpc: '2.0',
        id: 2,
        result: { content: [{ type: 'text', text: 'X'.repeat(size) }] },
      };
      const expectedOutput = Buffer.concat([
        encodeFrame(expectedInit, framing),
        encodeFrame(expectedHuge, framing),
      ]);
      expect(p.outputBuffer().equals(expectedOutput)).toBe(true);
      const parsed = readTrace(fx);
      expect(parsed.droppedEvents.total).toBe(0);
      expect(parsed.events.map((event) => event.kind)).toEqual([
        'session_start',
        'mcp_started',
        'mcp_called',
        'session_end',
      ]);
      expect(asStarted(parsed.events[1])).toMatchObject({ ok: true });
      expect(asCalled(parsed.events[2])).toMatchObject({
        ok: false,
        failureCode: 'protocol_error',
      });
      expect(asEnd(parsed.events[3])).toMatchObject({ status: 'error' });
    });
  });

  it('continues exact byte forwarding after both bypass decoders fail', async () => {
    const fx = createFixture({ args: [FIXTURE_PATH, '--raw-echo', 'SECRET_ARG_MARKER'] });
    const p = startProxy(fx);
    const chunk1 = Buffer.from('NOT_JSON_RAW_LINE_SECRET\n', 'utf8');
    const chunk2 = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x0a]);
    const chunk3 = Buffer.from(
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n',
      'utf8'
    );
    p.sendRaw(chunk1);
    await waitFor(() => p.outputBuffer().length >= chunk1.length, 'first echo');
    p.sendRaw(chunk2);
    await waitFor(() => p.outputBuffer().length >= chunk1.length + chunk2.length, 'second echo');
    p.sendRaw(chunk3);
    await waitFor(
      () => p.outputBuffer().length >= chunk1.length + chunk2.length + chunk3.length,
      'third echo'
    );
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    expect(p.outputBuffer().equals(Buffer.concat([chunk1, chunk2, chunk3]))).toBe(true);
    const parsed = readTrace(fx);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events.map((event) => event.kind)).toEqual(['session_start', 'session_end']);
    expect(asEnd(parsed.events[1])).toMatchObject({ status: 'error' });
  });
});

describe('trace round-trip and analysis', () => {
  it('round-trips through parseTraceText and analyzeParsedTrace for RL-RUN-03 and RL-RUN-04', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_started'),
      'mcp_started'
    );
    p.sendFrame(callRequest(2, 'delay', { delayMs: 150, text: 'DELAYED_SECRET_MARKER' }));
    await waitForTrace(
      fx,
      (trace) => trace.events.some((event) => event.kind === 'mcp_called' && event.ok),
      'slow call'
    );
    p.sendFrame(callRequest(3, 'error', {}));
    await waitForTrace(
      fx,
      (trace) => trace.events.filter((event) => event.kind === 'mcp_called').length === 2,
      'error call'
    );
    p.endInput();
    const result = await p.result;

    expect(result.exitCode).toBe(0);
    const raw = readTraceText(fx);
    const parsed = parseTraceText(raw);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.meta.acceptedEvents).toBe(result.eventsWritten);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'mcp_called',
      'mcp_called',
      'session_end',
    ]);
    const started = asStarted(parsed.events[1]);
    const slowCall = asCalled(parsed.events[2]);
    const failedCall = asCalled(parsed.events[3]);
    const end = asEnd(parsed.events[4]);
    expect(started).toMatchObject({ mcpServerId: fx.serverId, ok: true });
    expect(slowCall).toMatchObject({ mcpServerId: fx.serverId, ok: true });
    expect(slowCall.durationMs).toBeGreaterThanOrEqual(100);
    expect(failedCall).toMatchObject({
      mcpServerId: fx.serverId,
      ok: false,
      failureCode: 'tool_error',
    });
    expect(end).toMatchObject({ status: 'ok' });

    const report = analyzeParsedTrace(parsed, {
      baseline: fx.baseline,
      baselineInventory: fx.inventory,
      options: {
        mcpStartWarnMs: 100000,
        mcpStartErrorMs: 100000,
        mcpCallWarnMs: 80,
        mcpCallErrorMs: 100000,
      },
    });
    expect(report.runtime.sessions).toHaveLength(1);
    expect(report.runtime.sessions[0]).toMatchObject({
      baselineStatus: 'matched',
      complete: true,
      endStatus: 'ok',
    });

    const r03 = report.runtime.findings.filter((finding) => finding.ruleId === 'RL-RUN-03');
    expect(r03).toHaveLength(1);
    const failedFindingId = shortHash(
      `RL-RUN-03:${failedCall.sessionId}:${failedCall.sequence}`
    );
    expect(r03[0]).toMatchObject({ id: failedFindingId, severity: 'warn' });
    expect(r03[0].evidence).toContain(`server=${result.serverRef}`);
    expect(r03[0].evidence).toContain('code=tool_error');

    const r04 = report.runtime.findings.filter((finding) => finding.ruleId === 'RL-RUN-04');
    const slowFindingId = shortHash(`RL-RUN-04:${slowCall.sessionId}:${slowCall.sequence}`);
    const slowFinding = r04.find((finding) => finding.id === slowFindingId);
    expect(slowFinding).toBeDefined();
    expect(slowFinding?.severity).toBe('warn');
    expect(slowFinding?.evidence).toContain(`server=${result.serverRef}`);
    expect(slowFinding?.evidence).toContain('kind=called');
    const startedFindingId = shortHash(
      `RL-RUN-04:${started.sessionId}:${started.sequence}`
    );
    expect(r04.some((finding) => finding.id === startedFindingId)).toBe(false);

    const stats = report.runtime.mcpStats.find(
      (entry) => entry.serverRef === result.serverRef
    );
    expect(stats).toMatchObject({
      serverRef: result.serverRef,
      starts: 1,
      startFailures: 0,
      calls: 2,
      callFailures: 1,
    });
    expect(stats?.maxCallDurationMs ?? 0).toBeGreaterThanOrEqual(100);
    expectNoLeak(raw, [fx.projectDir, fx.fakeHome, FIXTURE_PATH]);
  });
});

describe('transparent forwarding edge cases', () => {
  it('preserves NDJSON framing for multiple frames in a single input chunk', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx);
    const combined = Buffer.concat([
      encodeFrame(initRequest(1), 'ndjson'),
      encodeFrame(callRequest(2, 'ok', {}), 'ndjson'),
    ]);
    p.sendRaw(combined);
    await waitFor(() => p.outputText().includes('OK_RESULT_MARKER'), 'combined response');
    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(0);
    const parsed = readTrace(fx);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'mcp_started',
      'mcp_called',
      'session_end',
    ]);
    expect(asStarted(parsed.events[1])).toMatchObject({ ok: true });
    expect(asCalled(parsed.events[2])).toMatchObject({ ok: true });
  });

  it('decodes forwarded output with StdioFrameDecoder for both framing modes', async () => {
    const fx = createFixture({ init: 'ok' });
    const p = startProxy(fx);
    p.sendFrame(initRequest(1));
    await waitFor(() => p.outputText().includes('SECRET_INIT_RESULT_MARKER'), 'init response');
    p.endInput();
    const result = await p.result;
    expect(result.exitCode).toBe(0);
    const decoder = new StdioFrameDecoder();
    const frames = decoder.push(p.outputBuffer());
    expect(frames).toHaveLength(1);
    expect(frames[0].mode).toBe(fx.framing);
    expect(frames[0].json).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-06-18' },
    });
  });
});
