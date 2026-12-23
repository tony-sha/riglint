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
  TraceWriter,
  TraceWriterError,
  type TraceEventInput,
  type TraceWriterOpenOptions,
} from '../src/adapters/index.js';
import { parseTraceText } from '../src/trace/parse.js';
import type { TraceWriterErrorCode } from '../src/types/adapters.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

const FP = 'b'.repeat(64);
const EST = TOKEN_ESTIMATOR_VERSION;
const SKILL_A = '0123456789ab';
const SKILL_B = 'abcdef012345';
const SERVER_A = '111111111111';

let workRoot: string;
let dirCounter = 0;
let traceDir: string;
let tracePath: string;

function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(workRoot, `${label}-${dirCounter}`);
  // Not created until requested; callers create when needed.
  return dir;
}

function makeWriter(path: string, overrides: Partial<TraceWriterOpenOptions> = {}): TraceWriter {
  return TraceWriter.open({
    tracePath: path,
    sessionId: 'sess-batch',
    agent: 'claude',
    baselineFingerprint: FP,
    tokenEstimatorVersion: EST,
    ...overrides,
  });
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

function skillEvent(skillId: string, turnId?: string): TraceEventInput {
  return {
    kind: 'skill_activated',
    skillId,
    activationMode: 'trigger',
    ...(turnId === undefined ? {} : { turnId }),
  };
}

function bulkStartLine(sessionId: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    eventId: `${sessionId}-0`,
    sessionId,
    sequence: 0,
    kind: 'session_start',
    agent: 'claude',
    baselineFingerprint: FP,
    tokenEstimatorVersion: EST,
  });
}

function bulkSkillLine(sessionId: string, sequence: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    eventId: `${sessionId}-${sequence}`,
    sessionId,
    sequence,
    kind: 'skill_activated',
    skillId: SKILL_A,
    activationMode: 'trigger',
  });
}

function buildSessionLines(sessionId: string, count: number): string[] {
  const lines = [bulkStartLine(sessionId)];
  for (let i = 1; i < count; i += 1) lines.push(bulkSkillLine(sessionId, i));
  return lines;
}

beforeAll(() => {
  workRoot = realpathSync(mkdtempSync(join(tmpdir(), 'riglint-trace-writer-test-')));
});

beforeEach(() => {
  traceDir = freshDir('dir');
  tracePath = join(traceDir, 'trace.jsonl');
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

function ensureTraceDir(): void {
  if (!existsSync(traceDir)) mkdirSync(traceDir, { recursive: true });
}

describe('TraceWriter.appendMany', () => {
  it('writes a batch with contiguous sequences in one locked operation', () => {
    ensureTraceDir();
    const writer = makeWriter(tracePath);
    const returned = writer.appendMany([
      skillEvent(SKILL_A, 'turn-1'),
      {
        kind: 'mcp_called',
        mcpServerId: SERVER_A,
        ok: true,
        durationMs: 12,
        turnId: 'turn-1',
      },
      skillEvent(SKILL_B),
    ]);
    expect(returned).toHaveLength(3);
    expect(returned.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(returned.map((e) => e.kind)).toEqual([
      'skill_activated',
      'mcp_called',
      'skill_activated',
    ]);
    expect(returned[0].sessionId).toBe('sess-batch');
    expect(returned[1].sessionId).toBe('sess-batch');
    expect(writer.getEventsWritten()).toBe(4);

    const single = writer.append(skillEvent(SKILL_A));
    expect(single.sequence).toBe(4);
    expect(writer.getEventsWritten()).toBe(5);

    const end = writer.close('ok');
    expect(end?.sequence).toBe(5);
    expect(writer.isClosed()).toBe(true);

    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.events.map((e) => [e.kind, e.sequence])).toEqual([
      ['session_start', 0],
      ['skill_activated', 1],
      ['mcp_called', 2],
      ['skill_activated', 3],
      ['skill_activated', 4],
      ['session_end', 5],
    ]);
    expect(parsed.meta.completeSessions).toBe(1);
    expect(parsed.meta.incompleteSessions).toBe(0);
    expect(parsed.droppedEvents.total).toBe(0);
  });

  it('returns the caller event objects without mutating input', () => {
    ensureTraceDir();
    const writer = makeWriter(tracePath);
    const input: TraceEventInput[] = [skillEvent(SKILL_A, 'turn-x')];
    const snapshot = JSON.parse(JSON.stringify(input));
    const returned = writer.appendMany(input);
    expect(returned[0].sequence).toBe(1);
    expect(returned[0].eventId).toBeTypeOf('string');
    expect(input).toEqual(snapshot);
    expect(writer.appendMany([input[0]]).eventId).not.toBe(returned[0].eventId);
  });

  it('treats an empty batch as a no-op without touching the filesystem', () => {
    const writer = makeWriter(tracePath);
    expect(writer.appendMany([])).toEqual([]);
    expect(writer.getEventsWritten()).toBe(0);
    expect(existsSync(traceDir)).toBe(false);
    expect(existsSync(tracePath)).toBe(false);
  });

  it('rejects a closed writer', () => {
    ensureTraceDir();
    const writer = makeWriter(tracePath);
    writer.close('ok');
    expectWriterError(() => writer.appendMany([skillEvent(SKILL_A)]), 'TRACE_WRITER_SESSION_CLOSED');
    expect(writer.appendMany([])).toEqual([]);
  });

  it('validates the entire batch before touching the filesystem', () => {
    const nestedTrace = join(traceDir, 'nested', 'trace.jsonl');
    const writer = makeWriter(nestedTrace);
    expectWriterError(() => writer.appendMany('not-an-array' as unknown as TraceEventInput[]), 'TRACE_WRITER_INVALID_EVENT');
    expect(existsSync(traceDir)).toBe(false);

    expectWriterError(
      () =>
        writer.appendMany([
          skillEvent(SKILL_A),
          { kind: 'session_end', status: 'ok' } as unknown as TraceEventInput,
        ]),
      'TRACE_WRITER_INVALID_EVENT'
    );
    expect(existsSync(traceDir)).toBe(false);

    expectWriterError(
      () =>
        writer.appendMany([
          skillEvent(SKILL_A),
          { kind: 'skill_activated', skillId: SKILL_A, activationMode: 'bogus' } as unknown as TraceEventInput,
        ]),
      'TRACE_WRITER_INVALID_EVENT'
    );
    expect(existsSync(traceDir)).toBe(false);

    expectWriterError(
      () =>
        writer.appendMany([
          skillEvent(SKILL_A),
          { ...skillEvent(SKILL_B), extra: true } as unknown as TraceEventInput,
        ]),
      'TRACE_WRITER_INVALID_EVENT'
    );
    expect(existsSync(traceDir)).toBe(false);

    expectWriterError(
      () =>
        writer.appendMany([
          skillEvent(SKILL_A),
          { kind: 'skill_activated', skillId: 'not-a-hex-id', activationMode: 'trigger' },
        ]),
      'TRACE_WRITER_INVALID_EVENT'
    );
    expect(existsSync(traceDir)).toBe(false);

    // Valid batch after failed prevalidation still works.
    const returned = writer.appendMany([skillEvent(SKILL_A)]);
    expect(returned).toHaveLength(1);
    expect(writer.getEventsWritten()).toBe(2);
  });

  it('rolls back the whole batch when it crosses the session event limit', () => {
    ensureTraceDir();
    const writer = makeWriter(tracePath);
    const initial = Array.from({ length: 9998 }, () => skillEvent(SKILL_A));
    writer.appendMany(initial);
    expect(writer.getEventsWritten()).toBe(9999);
    const before = readFileSync(tracePath);

    expectWriterError(
      () => writer.appendMany([skillEvent(SKILL_B), skillEvent(SKILL_B)]),
      'TRACE_WRITER_EVENT_LIMIT'
    );
    expect(writer.getEventsWritten()).toBe(9999);
    expect(readFileSync(tracePath).equals(before)).toBe(true);

    const last = writer.appendMany([skillEvent(SKILL_B)]);
    expect(last[0].sequence).toBe(9999);
    expect(writer.getEventsWritten()).toBe(10_000);

    expectWriterError(() => writer.appendMany([skillEvent(SKILL_A)]), 'TRACE_WRITER_EVENT_LIMIT');
    expectWriterError(
      () => writer.appendMany([skillEvent(SKILL_A), skillEvent(SKILL_A)]),
      'TRACE_WRITER_EVENT_LIMIT'
    );
    expect(writer.getEventsWritten()).toBe(10_000);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(10_000);
  });

  it('rolls back the whole batch when it crosses the global event limit', () => {
    ensureTraceDir();
    const baseLines: string[] = [];
    for (let i = 0; i < 4; i += 1) baseLines.push(...buildSessionLines(`bulk${i}`, 10_000));
    baseLines.push(...buildSessionLines('bulk4', 9999));
    writeFileSync(tracePath, `${baseLines.join('\n')}\n`);

    const writer = makeWriter(tracePath, { sessionId: 'bulk4' });
    const before = readFileSync(tracePath);
    expectWriterError(
      () => writer.appendMany([skillEvent(SKILL_A), skillEvent(SKILL_B)]),
      'TRACE_WRITER_EVENT_LIMIT'
    );
    expect(writer.getEventsWritten()).toBe(0);
    expect(readFileSync(tracePath).equals(before)).toBe(true);

    const last = writer.appendMany([skillEvent(SKILL_A)]);
    expect(last[0].sequence).toBe(9999);
    expect(writer.getEventsWritten()).toBe(1);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(50_000);
    expect(parsed.droppedEvents.total).toBe(0);

    const otherTrace = join(traceDir, 'other.jsonl');
    writeFileSync(otherTrace, `${baseLines.join('\n')}\n`);
    const beforeOther = readFileSync(otherTrace);
    const freshWriter = makeWriter(otherTrace, { sessionId: 'fresh' });
    expectWriterError(
      () => freshWriter.appendMany([skillEvent(SKILL_A)]),
      'TRACE_WRITER_EVENT_LIMIT'
    );
    expect(freshWriter.getEventsWritten()).toBe(0);
    expect(readFileSync(otherTrace).equals(beforeOther)).toBe(true);
  });

  it('keeps append() compatible with appendMany()', () => {
    ensureTraceDir();
    const writer = makeWriter(tracePath);
    const first = writer.append(skillEvent(SKILL_A, 'turn-1'));
    const batch = writer.appendMany([
      { kind: 'mcp_called', mcpServerId: SERVER_A, ok: false, durationMs: 0, failureCode: 'tool_error' },
    ]);
    const third = writer.append(skillEvent(SKILL_B));
    expect([first.sequence, batch[0].sequence, third.sequence]).toEqual([1, 2, 3]);
    expect(writer.getEventsWritten()).toBe(4);
    writer.close('ok');
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.events.map((e) => e.sequence)).toEqual([0, 1, 2, 3, 4]);
    expect(parsed.events[2]).toMatchObject({
      kind: 'mcp_called',
      ok: false,
      failureCode: 'tool_error',
    });
  });
});
