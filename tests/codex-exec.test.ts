import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdapterError,
  TraceWriterError,
  createAdapterContext,
  hashExternalId,
  runCodexExecAdapter,
  type CodexExecOptions,
  type CodexExecResult,
} from '../src/adapters/index.js';
import { sha256Hex, shortHash } from '../src/utils/hash.js';
import type { AdapterErrorCode, TraceWriterErrorCode } from '../src/types/adapters.js';

const MAX_BYTES = 10_485_760;

let workRoot: string;
let projectDir: string;
let fakeHome: string;
let env: Record<string, string | undefined>;
let tracePath: string;
let ctx: ReturnType<typeof createAdapterContext>;
let alphaId: string;
let betaId: string;
let dirCounter = 0;

function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(workRoot, `${label}-${dirCounter}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function writeProjectFixture(root: string): void {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'CLAUDE.md'), '# Instructions\n');
  writeFileSync(
    join(root, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: 'npx', args: ['-y', 'alpha'] },
        beta: { command: 'npx', args: ['-y', 'beta'] },
      },
    })
  );
}

function newTrace(): string {
  return join(freshDir('trace'), 'trace.jsonl');
}

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function run(
  inputText: string,
  overrides: Partial<CodexExecOptions> = {}
): CodexExecResult {
  return runCodexExecAdapter({
    projectDir,
    tracePath,
    env,
    inputText,
    ...overrides,
  });
}

function traceJson(path = tracePath): Record<string, unknown>[] {
  const text = readFileSync(path, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function streamOf(lines: unknown[]): string {
  return lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');
}

function expectAdapterError(fn: () => unknown, code: AdapterErrorCode): AdapterError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AdapterError);
  const error = caught as AdapterError;
  expect(error.code).toBe(code);
  return error;
}

function expectWriterError(fn: () => unknown, code: TraceWriterErrorCode): TraceWriterError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TraceWriterError);
  const error = caught as TraceWriterError;
  expect(error.code).toBe(code);
  return error;
}

beforeAll(() => {
  workRoot = realpathSync(mkdtempSync(join(tmpdir(), 'riglint-codex-test-')));
  projectDir = freshDir('project');
  fakeHome = freshDir('home');
  env = { HOME: fakeHome };
  writeProjectFixture(projectDir);
  ctx = createAdapterContext({ projectDir, homeDir: fakeHome, env });
  alphaId = ctx.fullInventory.mcpServers.find((s) => s.name === 'alpha')!.id;
  betaId = ctx.fullInventory.mcpServers.find((s) => s.name === 'beta')!.id;
});

beforeEach(() => {
  tracePath = newTrace();
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

describe('runCodexExecAdapter input validation', () => {
  it('rejects non-object options, non-string and unpaired-surrogate input', () => {
    expectAdapterError(
      () => runCodexExecAdapter(null as unknown as CodexExecOptions),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expectAdapterError(
      () =>
        runCodexExecAdapter({
          projectDir,
          tracePath,
          env,
          inputText: 123 as unknown as string,
        }),
      'CODEX_INVALID_INPUT'
    );
    expectAdapterError(() => run('{"x":"\uD800"}'), 'CODEX_INVALID_INPUT');
  });

  it('enforces the exact 10,485,760 byte input limit', () => {
    const exact = 'x'.repeat(MAX_BYTES);
    expect(Buffer.byteLength(exact, 'utf8')).toBe(MAX_BYTES);
    const ok = run(exact);
    expect(ok).toEqual({ handled: false, eventsWritten: 0, invalidLines: 1 });
    expect(existsSync(tracePath)).toBe(false);
    expectAdapterError(() => run('x'.repeat(MAX_BYTES + 1)), 'CODEX_INPUT_TOO_LARGE');
  });

  it('does not create context or trace for empty, invalid-only, or error-only streams', () => {
    const badProject = join(workRoot, 'does-not-exist');
    for (const [text, invalidLines] of [
      ['', 0],
      ['   \n\t\n', 0],
      ['not-json\n[]\n42\n"str"\n', 4],
      ['{"type":"turn.failed","error":"SECRET"}\n{"type":"error"}\n', 0],
      ['{"type":"thread.started","thread_id":""}\n', 0],
      ['{"type":"thread.started","thread_id":123}\n', 0],
    ] as Array<[string, number]>) {
      const result = run(text, { projectDir: badProject });
      expect(result).toEqual({ handled: false, eventsWritten: 0, invalidLines });
    }
    expect(existsSync(tracePath)).toBe(false);
  });

  it('propagates writer errors and context project errors when writing is required', () => {
    const stream = fixture('codex-exec-thread-only.jsonl');
    expectAdapterError(
      () => run(stream, { projectDir: join(workRoot, 'missing-project') }),
      'ADAPTER_INVALID_ARGUMENT'
    );
    const traceDir = freshDir('trace-is-dir');
    expectWriterError(
      () => run(stream, { tracePath: traceDir }),
      'TRACE_WRITER_INVALID_ARGUMENT'
    );
  });
});

describe('runCodexExecAdapter fixtures', () => {
  it('replays the basic fixture with durations, duplicate suppression and privacy', () => {
    const input = fixture('codex-exec-basic.jsonl');
    const result = run(input);
    expect(result).toEqual({ handled: true, eventsWritten: 5, invalidLines: 0 });
    const events = traceJson();
    expect(events.map((e) => e.kind)).toEqual([
      'session_start',
      'mcp_called',
      'mcp_called',
      'mcp_called',
      'session_end',
    ]);
    expect(events[0]).toMatchObject({
      agent: 'codex',
      sessionId: hashExternalId('codex-thread', 'thread-raw-secret-001'),
      baselineFingerprint: ctx.baselineFingerprint,
      tokenEstimatorVersion: ctx.tokenEstimatorVersion,
      sequence: 0,
    });
    expect(events[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: alphaId,
      ok: true,
      durationMs: 42,
      sequence: 1,
    });
    expect(events[1]).not.toHaveProperty('failureCode');
    expect(events[1]).not.toHaveProperty('turnId');
    expect(events[2]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: betaId,
      ok: true,
      durationMs: 120,
      sequence: 2,
    });
    expect(events[3]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: betaId,
      ok: false,
      failureCode: 'unknown',
      durationMs: 300,
      sequence: 3,
    });
    expect(events[4]).toMatchObject({ kind: 'session_end', status: 'ok', sequence: 4 });
    const raw = readFileSync(tracePath, 'utf8');
    for (const secret of [
      'thread-raw-secret-001',
      'ARG_SECRET',
      'RESULT_SECRET',
      'AGENT_TEXT_SECRET',
      'REASONING_SECRET',
      'alpha',
      'beta',
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('replays pending calls in insertion order with protocol_error and error status', () => {
    const input = fixture('codex-exec-pending-and-error.jsonl');
    const calls: number[] = [];
    const times = [100, 200, 350];
    let idx = 0;
    const result = run(input, {
      nowMs: () => {
        const value = times[idx] ?? 350;
        calls.push(value);
        idx += 1;
        return value;
      },
    });
    expect(calls).toEqual([100, 200, 350]);
    expect(result).toEqual({ handled: true, eventsWritten: 6, invalidLines: 0 });
    const events = traceJson();
    expect(events.map((e) => e.kind)).toEqual([
      'session_start',
      'mcp_called',
      'mcp_called',
      'mcp_called',
      'mcp_called',
      'session_end',
    ]);
    expect(events[1]).toMatchObject({
      mcpServerId: alphaId,
      ok: false,
      failureCode: 'tool_error',
      durationMs: 5,
    });
    expect(events[2]).toMatchObject({
      mcpServerId: betaId,
      ok: false,
      failureCode: 'unknown',
      durationMs: 0,
    });
    expect(events[3]).toMatchObject({
      mcpServerId: alphaId,
      ok: false,
      failureCode: 'protocol_error',
      durationMs: 250,
    });
    expect(events[4]).toMatchObject({
      mcpServerId: betaId,
      ok: false,
      failureCode: 'protocol_error',
      durationMs: 150,
    });
    expect(events[5]).toMatchObject({ kind: 'session_end', status: 'error' });
    const raw = readFileSync(tracePath, 'utf8');
    for (const secret of [
      'thread-raw-secret-002',
      'ERROR_SECRET',
      'TURN_ERROR_SECRET',
      'alpha',
      'beta',
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('falls back to stream-hash session when no thread.started exists', () => {
    const input = fixture('codex-exec-no-thread.jsonl');
    const result = run(input);
    expect(result).toEqual({ handled: true, eventsWritten: 4, invalidLines: 0 });
    const events = traceJson();
    expect(events[0]).toMatchObject({
      kind: 'session_start',
      agent: 'codex',
      sessionId: hashExternalId('codex-stream', sha256Hex(input)),
    });
    expect(events[1]).toMatchObject({
      mcpServerId: alphaId,
      ok: true,
      durationMs: 10,
    });
    expect(events[2]).toMatchObject({
      mcpServerId: betaId,
      ok: false,
      failureCode: 'tool_error',
      durationMs: 20,
    });
    expect(events[3]).toMatchObject({ kind: 'session_end', status: 'ok' });
    const raw = readFileSync(tracePath, 'utf8');
    for (const secret of [
      'SECRET_ARG',
      'SECRET_RESULT',
      'ERROR_TEXT_SECRET',
      'pre-1',
      'pre-2',
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('attaches MCP calls appearing before thread.started to the later thread', () => {
    const input = fixture('codex-exec-thread-late.jsonl');
    const result = run(input);
    expect(result).toEqual({ handled: true, eventsWritten: 3, invalidLines: 0 });
    const events = traceJson();
    expect(events[0]).toMatchObject({
      sessionId: hashExternalId('codex-thread', 'thread-late-raw'),
    });
    expect(events[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: alphaId,
      ok: true,
      durationMs: 25,
    });
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'ok' });
    expect(readFileSync(tracePath, 'utf8')).not.toContain('thread-late-raw');
  });

  it('counts non-empty invalid lines and ignores blanks/unknown structures', () => {
    const input = fixture('codex-exec-invalid-lines.jsonl');
    const result = run(input);
    expect(result).toEqual({ handled: true, eventsWritten: 3, invalidLines: 4 });
    const events = traceJson();
    expect(events.map((e) => e.kind)).toEqual(['session_start', 'mcp_called', 'session_end']);
    expect(events[1]).toMatchObject({
      mcpServerId: alphaId,
      ok: true,
      durationMs: 15,
    });
    const raw = readFileSync(tracePath, 'utf8');
    for (const secret of [
      'SECRET_GARBAGE',
      'SECRET_ARRAY',
      'IGNORED_SECRET',
      'UNKNOWN_SECRET',
      'ok-1',
      'ignored-1',
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('handles thread-only streams with start and end events', () => {
    const input = fixture('codex-exec-thread-only.jsonl');
    const result = run(input);
    expect(result).toEqual({ handled: true, eventsWritten: 2, invalidLines: 0 });
    const events = traceJson();
    expect(events.map((e) => e.kind)).toEqual(['session_start', 'session_end']);
    expect(events[0]).toMatchObject({
      sessionId: hashExternalId('codex-thread', 'thread-only-raw'),
      agent: 'codex',
    });
    expect(events[1]).toMatchObject({ status: 'ok' });
    expect(readFileSync(tracePath, 'utf8')).not.toContain('thread-only-raw');
  });
});

describe('runCodexExecAdapter parsing rules', () => {
  it('handles BOM, CRLF, no trailing newline and hashes the original stream text', () => {
    const callStart = JSON.stringify({
      type: 'item.started',
      item: { type: 'mcp_tool_call', id: 'bom-1', server: 'alpha' },
    });
    const callDone = JSON.stringify({
      type: 'item.completed',
      item: { type: 'mcp_tool_call', id: 'bom-1', server: 'alpha', status: 'completed', duration_ms: 5 },
    });
    const input = `\uFEFF${callStart}\r\n${callDone}`;
    const result = run(input);
    expect(result).toEqual({ handled: true, eventsWritten: 3, invalidLines: 0 });
    const events = traceJson();
    expect(events[0]).toMatchObject({
      sessionId: hashExternalId('codex-stream', sha256Hex(input)),
    });
    expect(events[1]).toMatchObject({ mcpServerId: alphaId, ok: true, durationMs: 5 });
    expect(events[2]).toMatchObject({ status: 'ok' });
  });

  it('applies status, error, duration, server and type precedence rules', () => {
    const lines = [
      { type: 'thread.started', thread_id: 'thread-details' },
      { type: 'item.started', item: { type: 'mcp_tool_call', id: 'r1', server: 'alpha' } },
      { type: 'item.started', item: { type: 'mcp_tool_call', id: 'r1', server: 'beta' } },
      {
        type: 'item.completed',
        item: {
          type: 'mcp_tool_call',
          id: 'r1',
          server: '',
          status: 'COMPLETED',
          duration_ms: 1.9,
          durationMs: 7,
          duration: 9,
        },
      },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'r1', status: 'failed', duration_ms: 50 },
      },
      { type: 'item.started', item: { type: 'mcp_tool_call', id: 'r2', server: 'alpha' } },
      {
        type: 'item.completed',
        item: {
          type: 'mcp_tool_call',
          id: 'r2',
          status: 'completed',
          duration_ms: 'x',
          durationMs: -1,
          duration: 12.9,
        },
      },
      { type: 'item.started', item: { type: 'mcp_tool_call', id: 'r3', server: 'alpha' } },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'r3', status: '', error: null },
      },
      {
        type: 'item.completed',
        item: {
          type: 'mcp_tool_call',
          id: 'r4',
          server: 'beta',
          status: '',
          error: { message: 'ERROR_SECRET_TEXT' },
        },
      },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'r5', server: 'beta', status: 'failed', error: null },
      },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'r6', server: 'beta', status: 'interrupted' },
      },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'r7', server: 'beta', status: 'READY' },
      },
      { type: 'item.started', item: { type: 'mcp_tool_call', server: 'alpha' } },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'no-id-done', server: '', status: 'completed', duration_ms: 0.5 },
      },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', item_type: 'other', id: 'r8', server: 'beta', status: 'completed' },
      },
      {
        type: 'item.completed',
        item: { type: 'other', item_type: 'mcp_tool_call', id: 'r8b', server: 'beta', status: 'completed' },
      },
      {
        type: 'item.completed',
        item: { type: 'other', item_type: 'mcp_tool_call', id: 'ignored-type', server: 'beta' },
      },
      { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'beta', status: 'completed' } },
      { type: 'item.started', item: { type: 'mcp_tool_call', id: 'r10', server: 'alpha' } },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'r10', status: 'completed' },
      },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', id: 'r10', status: 'failed', duration_ms: 1 },
      },
      { type: 'turn.completed' },
    ];
    const times = [100, 200, 300, 400, 450, 500, 560];
    let i = 0;
    const result = run(streamOf(lines), {
      nowMs: () => {
        const value = times[i] ?? 560;
        i += 1;
        return value;
      },
    });
    expect(result.handled).toBe(true);
    expect(result.invalidLines).toBe(0);
    const events = traceJson();
    expect(events[0]).toMatchObject({
      sessionId: hashExternalId('codex-thread', 'thread-details'),
    });
    // r1, r2, r3, r4, r5, r6, r7, no-id, r8b, no-id-2, r10 = 11 calls
    const calls = events.slice(1, -1);
    expect(calls).toHaveLength(11);
    expect(calls[0]).toMatchObject({ mcpServerId: betaId, ok: true, durationMs: 1 });
    expect(calls[0]).not.toHaveProperty('failureCode');
    expect(calls[1]).toMatchObject({ mcpServerId: alphaId, ok: true, durationMs: 12 });
    expect(calls[2]).toMatchObject({ mcpServerId: alphaId, ok: true, durationMs: 50 });
    expect(calls[3]).toMatchObject({
      mcpServerId: betaId,
      ok: false,
      failureCode: 'tool_error',
      durationMs: 0,
    });
    expect(calls[4]).toMatchObject({
      mcpServerId: betaId,
      ok: false,
      failureCode: 'tool_error',
    });
    expect(calls[5]).toMatchObject({
      mcpServerId: betaId,
      ok: false,
      failureCode: 'unknown',
    });
    expect(calls[6]).toMatchObject({
      mcpServerId: betaId,
      ok: false,
      failureCode: 'unknown',
    });
    expect(calls[7]).toMatchObject({
      mcpServerId: shortHash('mcp:'),
      ok: true,
      durationMs: 0,
    });
    expect(calls[8]).toMatchObject({ mcpServerId: betaId, ok: true, durationMs: 0 });
    expect(calls[9]).toMatchObject({ mcpServerId: betaId, ok: true, durationMs: 0 });
    expect(calls[10]).toMatchObject({ mcpServerId: alphaId, ok: true, durationMs: 60 });
    expect(events[events.length - 1]).toMatchObject({ kind: 'session_end', status: 'ok' });
    const raw = readFileSync(tracePath, 'utf8');
    for (const secret of ['thread-details', 'ERROR_SECRET_TEXT', 'ignored-type', 'r8', 'r10']) {
      expect(raw).not.toContain(secret);
    }
  });

  it('clears the completed marker when an id is restarted', () => {
    const lines = [
      { type: 'thread.started', thread_id: 'thread-restart' },
      { type: 'item.started', item: { type: 'mcp_tool_call', id: 'dup', server: 'alpha' } },
      { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'dup', status: 'completed', duration_ms: 1 } },
      { type: 'item.started', item: { type: 'mcp_tool_call', id: 'dup', server: 'beta' } },
      { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'dup', status: 'completed', duration_ms: 2 } },
      { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'dup', status: 'completed', duration_ms: 3 } },
    ];
    const result = run(streamOf(lines));
    expect(result.eventsWritten).toBe(4);
    const calls = traceJson().slice(1, -1);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ mcpServerId: alphaId, durationMs: 1 });
    expect(calls[1]).toMatchObject({ mcpServerId: betaId, durationMs: 2 });
  });

  it('marks sticky errors from turn.failed/error even after turn.completed', () => {
    const failed = run(
      streamOf([
        { type: 'thread.started', thread_id: 'thread-fail' },
        { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'c1', server: 'alpha', status: 'completed', duration_ms: 1 } },
        { type: 'turn.failed', error: { message: 'STICKY_SECRET' } },
        { type: 'turn.completed' },
      ])
    );
    expect(failed.eventsWritten).toBe(3);
    let events = traceJson();
    expect(events[0].sessionId).toBe(hashExternalId('codex-thread', 'thread-fail'));
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'error' });
    expect(readFileSync(tracePath, 'utf8')).not.toContain('STICKY_SECRET');

    const topErrorTrace = newTrace();
    const errored = run(
      streamOf([
        { type: 'thread.started', thread_id: 'thread-top-error' },
        { type: 'error', message: 'TOP_SECRET' },
      ]),
      { tracePath: topErrorTrace }
    );
    expect(errored.eventsWritten).toBe(2);
    events = traceJson(topErrorTrace);
    expect(events[1]).toMatchObject({ kind: 'session_end', status: 'error' });
    expect(readFileSync(topErrorTrace, 'utf8')).not.toContain('TOP_SECRET');
  });

  it('ignores later valid thread.started after the first is established', () => {
    const result = run(
      streamOf([
        { type: 'thread.started', thread_id: '' },
        { type: 'thread.started', thread_id: 'first-thread' },
        { type: 'thread.started', thread_id: 'second-thread' },
      ])
    );
    expect(result.eventsWritten).toBe(2);
    const events = traceJson();
    expect(events[0].sessionId).toBe(hashExternalId('codex-thread', 'first-thread'));
    expect(events[0].sessionId).not.toBe(hashExternalId('codex-thread', 'second-thread'));
  });
});
