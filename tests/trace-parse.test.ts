import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTraceText } from '../src/trace/parse.js';
import { readTraceFile } from '../src/trace/file.js';
import type { TraceDropReason } from '../src/types/runtime.js';
import { TraceInputError } from '../src/types/runtime.js';
import { shortHash } from '../src/utils/hash.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

const FP = 'a'.repeat(64);
const HEX_A = '0123456789ab';
const HEX_B = 'abcdef012345';

const DROP_REASONS: readonly TraceDropReason[] = [
  'invalid_json',
  'unsupported_schema',
  'unknown_kind',
  'unknown_field',
  'invalid_field',
  'too_many_fields',
  'too_deep',
  'line_too_long',
  'string_too_long',
  'duplicate_event_id',
  'orphan_event',
  'duplicate_session_start',
  'duplicate_session_end',
  'post_end_event',
  'sequence_gap',
  'sequence_regression',
  'session_event_limit',
];

function j(value: unknown): string {
  return JSON.stringify(value);
}

// Replace one property with a raw JSON literal so non-canonical number spellings
// (1.0, 1e0, -0, leading zeros) survive into the trace line.
function withRawField(
  value: Record<string, unknown>,
  key: string,
  rawLiteral: string,
): string {
  const copy: Record<string, unknown> = { ...value };
  delete copy[key];
  const body = JSON.stringify(copy);
  return `${body.slice(0, -1)},${JSON.stringify(key)}:${rawLiteral}}`;
}

function startEvent(
  sessionId = 's1',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'session_start',
    eventId: `${sessionId}-e0`,
    sessionId,
    sequence: 0,
    agent: 'claude',
    baselineFingerprint: FP,
    tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    ...overrides,
  };
}

function instructionEvent(
  sessionId = 's1',
  eventId = 'e1',
  sequence = 1,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'instruction_loaded',
    eventId,
    sessionId,
    sequence,
    instructionId: HEX_A,
    tier: 'always-loaded',
    tokens: 10,
    ...overrides,
  };
}

function skillEvent(
  sessionId = 's1',
  eventId = 'e1',
  sequence = 1,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'skill_activated',
    eventId,
    sessionId,
    sequence,
    skillId: HEX_B,
    activationMode: 'trigger',
    ...overrides,
  };
}

function mcpEvent(
  kind: 'mcp_started' | 'mcp_called' = 'mcp_started',
  sessionId = 's1',
  eventId = 'e1',
  sequence = 1,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind,
    eventId,
    sessionId,
    sequence,
    mcpServerId: HEX_A,
    ok: true,
    durationMs: 100,
    ...overrides,
  };
}

function endEvent(
  sessionId = 's1',
  eventId = 'e1',
  sequence = 1,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'session_end',
    eventId,
    sessionId,
    sequence,
    status: 'ok',
    ...overrides,
  };
}

function traceOf(...lines: Array<string | Record<string, unknown>>): string {
  return lines.map((line) => (typeof line === 'string' ? line : j(line))).join('\n');
}

function parseAfterStart(event: Record<string, unknown>) {
  return parseTraceText(
    traceOf(startEvent('s1', { eventId: 'start-e0' }), event),
  );
}

function reasonOfLine(line: string): TraceDropReason {
  const parsed = parseTraceText(`${line}\n`);
  const nonZero = Object.entries(parsed.droppedEvents.byReason).filter(([, count]) => count > 0);
  expect(parsed.events).toHaveLength(0);
  expect(parsed.droppedEvents.total).toBe(1);
  expect(nonZero).toHaveLength(1);
  return nonZero[0][0] as TraceDropReason;
}

function expectReason(line: string, reason: TraceDropReason): void {
  expect(reasonOfLine(line)).toBe(reason);
}

function captureInputError(fn: () => unknown): TraceInputError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TraceInputError);
    return err as TraceInputError;
  }
  throw new Error('expected TraceInputError');
}

describe('parseTraceText: happy path and meta', () => {
  it('parses BOM/CRLF/blank lines, all event kinds, and keeps timestampMs out of exports', () => {
    const lines: Array<string | Record<string, unknown>> = [
      '',
      startEvent('s1', {
        turnId: 'turn-1',
        timestampMs: 1700000000000,
        runtimeStartupTokens: 500,
      }),
      '   \t',
      instructionEvent('s1', 'e1', 1, { turnId: 'turn-1', timestampMs: 1700000000001 }),
      skillEvent('s1', 'e2', 2, { turnId: 'turn-1' }),
      mcpEvent('mcp_started', 's1', 'e3', 3, { durationMs: 100 }),
      mcpEvent('mcp_called', 's1', 'e4', 4, {
        ok: false,
        durationMs: 200,
        failureCode: 'timeout',
      }),
      endEvent('s1', 'e5', 5, { status: 'ok' }),
      startEvent('s2', {
        agent: 'codex',
        tokenEstimatorVersion: 'old-v0',
      }),
      '',
    ];
    const text = `\uFEFF${lines.map((line) => (typeof line === 'string' ? line : j(line))).join('\r\n')}\r\n`;

    const parsed = parseTraceText(text);

    expect(parsed.meta).toEqual({
      schemaVersion: '1.0',
      tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      truncated: false,
      stopReason: 'eof',
      deterministic: true,
      inputBytes: Buffer.byteLength(text, 'utf8'),
      physicalLines: 10,
      linesProcessed: 10,
      acceptedEvents: 7,
      totalSessions: 2,
      completeSessions: 1,
      incompleteSessions: 1,
    });
    expect(parsed.eventCounts).toEqual({
      session_start: 2,
      instruction_loaded: 1,
      skill_activated: 1,
      mcp_started: 1,
      mcp_called: 1,
      session_end: 1,
      total: 7,
    });
    expect(parsed.events).toHaveLength(7);
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'instruction_loaded',
      'skill_activated',
      'mcp_started',
      'mcp_called',
      'session_end',
      'session_start',
    ]);
    for (const event of parsed.events) {
      expect('timestampMs' in event).toBe(false);
    }
    expect(parsed.events[1]).toMatchObject({ turnId: 'turn-1', sequence: 1 });
    expect(parsed.events[4]).toMatchObject({ ok: false, failureCode: 'timeout' });

    expect(parsed.droppedEvents.total).toBe(0);
    expect(Object.keys(parsed.droppedEvents.byReason).sort()).toEqual([...DROP_REASONS].sort());
    for (const reason of DROP_REASONS) {
      expect(parsed.droppedEvents.byReason[reason]).toBe(0);
    }

    const ref1 = shortHash('session:s1');
    const ref2 = shortHash('session:s2');
    expect(parsed.sessions.map((session) => session.sessionRef)).toEqual(
      [ref1, ref2].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    const s1 = parsed.sessions.find((session) => session.sessionRef === ref1);
    const s2 = parsed.sessions.find((session) => session.sessionRef === ref2);
    expect(s1).toEqual({
      sessionRef: ref1,
      agent: 'claude',
      complete: true,
      endStatus: 'ok',
      eventCount: 6,
      instructionLoads: 1,
      skillActivations: 1,
      mcpStarts: 1,
      mcpCalls: 1,
      runtimeStartupTokens: 500,
      loadedInstructionTokens: 10,
      tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    });
    expect(s2).toEqual({
      sessionRef: ref2,
      agent: 'codex',
      complete: false,
      endStatus: null,
      eventCount: 1,
      instructionLoads: 0,
      skillActivations: 0,
      mcpStarts: 0,
      mcpCalls: 0,
      runtimeStartupTokens: null,
      loadedInstructionTokens: 0,
      tokenEstimatorVersion: 'old-v0',
    });
    expect(parsed.diagnostics).toEqual([
      { code: 'token_estimator_mismatch', sessionRef: ref2 },
    ]);
  });

  it('handles empty text, BOM-only text, blank lines, and trailing LF physical line accounting', () => {
    const empty = parseTraceText('');
    expect(empty.meta).toMatchObject({
      inputBytes: 0,
      physicalLines: 0,
      linesProcessed: 0,
      acceptedEvents: 0,
      totalSessions: 0,
      completeSessions: 0,
      incompleteSessions: 0,
      truncated: false,
      stopReason: 'eof',
    });
    expect(empty.events).toEqual([]);
    expect(empty.sessions).toEqual([]);
    expect(empty.diagnostics).toEqual([]);
    expect(empty.droppedEvents.total).toBe(0);

    const bomOnly = parseTraceText('\uFEFF');
    expect(bomOnly.meta.inputBytes).toBe(3);
    expect(bomOnly.meta.physicalLines).toBe(0);
    expect(bomOnly.meta.linesProcessed).toBe(0);

    const oneBlank = parseTraceText('\n');
    expect(oneBlank.meta.physicalLines).toBe(1);
    expect(oneBlank.meta.linesProcessed).toBe(1);
    expect(oneBlank.droppedEvents.total).toBe(0);

    const twoBlank = parseTraceText('\n\n');
    expect(twoBlank.meta.physicalLines).toBe(2);
    expect(twoBlank.meta.linesProcessed).toBe(2);

    const blankWithCr = parseTraceText('  \t\r\n');
    expect(blankWithCr.meta.physicalLines).toBe(1);
    expect(blankWithCr.meta.linesProcessed).toBe(1);
    expect(blankWithCr.droppedEvents.total).toBe(0);

    const invalidWithTrailingLf = parseTraceText('bad\n');
    expect(invalidWithTrailingLf.meta.physicalLines).toBe(1);
    expect(invalidWithTrailingLf.meta.linesProcessed).toBe(1);
    expect(invalidWithTrailingLf.droppedEvents.byReason.invalid_json).toBe(1);
  });

  it('strips BOM only at file start and accepts all AgentId values', () => {
    const agents = [
      'agents',
      'claude',
      'codex',
      'copilot',
      'cursor',
      'gemini',
      'opencode',
      'pi',
      'windsurf',
    ];
    const lines = agents.map((agent, index) =>
      j(startEvent(`agent-${index}`, { agent, eventId: `agent-e-${index}` })),
    );
    const parsed = parseTraceText(lines.join('\n'));
    expect(parsed.sessions).toHaveLength(agents.length);
    expect(parsed.droppedEvents.total).toBe(0);

    const bomInMiddle = `${j(startEvent('s1'))}\n\uFEFF${j(instructionEvent('s1'))}\n`;
    const parsedMiddle = parseTraceText(bomInMiddle);
    expect(parsedMiddle.events).toHaveLength(1);
    expect(parsedMiddle.droppedEvents.byReason.invalid_json).toBe(1);
  });

  it('sorts sessions by sessionRef and diagnostics by code then sessionRef', () => {
    const ids = ['zeta', 'alpha', 'middle', 'omega'];
    const lines = ids.map((id, index) =>
      j(
        startEvent(id, {
          eventId: `e-${index}`,
          tokenEstimatorVersion: id === 'middle' ? TOKEN_ESTIMATOR_VERSION : 'other-v1',
        }),
      ),
    );
    const parsed = parseTraceText(lines.join('\n'));
    const expectedSessions = ids
      .map((id) => shortHash(`session:${id}`))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(parsed.sessions.map((session) => session.sessionRef)).toEqual(expectedSessions);
    const expectedDiagnostics = ids
      .filter((id) => id !== 'middle')
      .map((id) => ({ code: 'token_estimator_mismatch' as const, sessionRef: shortHash(`session:${id}`) }))
      .sort((a, b) => {
        if (a.code !== b.code) return a.code < b.code ? -1 : 1;
        return a.sessionRef < b.sessionRef ? -1 : a.sessionRef > b.sessionRef ? 1 : 0;
      });
    expect(parsed.diagnostics).toEqual(expectedDiagnostics);
  });
});

describe('parseTraceText: strict JSON and line budgets', () => {
  it('rejects invalid JSON, duplicate keys, trailing content, bad escapes, and non-object roots', () => {
    const invalidLines = [
      'not-json',
      '{"schemaVersion":1,"schemaVersion":1}',
      `${j(startEvent('s1'))} trailing`,
      '[]',
      '"string"',
      '123',
      'null',
      'true',
      '{"schemaVersion":01}',
      '{"schemaVersion":1,"kind":"\\q"}',
      '{"schemaVersion":1,"kind":"session_start","eventId":"a\u0001"}',
      `{"schemaVersion":1,"kind":"\uD800"}`,
      '{"schemaVersion":1,}',
      '{"schemaVersion":1',
    ];
    const parsed = parseTraceText(`${invalidLines.join('\n')}\n`);
    expect(parsed.events).toHaveLength(0);
    expect(parsed.droppedEvents.byReason.invalid_json).toBe(invalidLines.length);
    expect(parsed.droppedEvents.total).toBe(invalidLines.length);
  });

  it('supports valid JSON escapes in keys and values', () => {
    const line =
      '{"schema\\u0056ersion":1,"kind":"session\\u005fstart","eventId":"e1","sessionId":"s1","sequence":0,"agent":"claude","baselineFingerprint":"' +
      FP +
      '","tokenEstimatorVersion":"' +
      TOKEN_ESTIMATOR_VERSION +
      '"}';
    const parsed = parseTraceText(line);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].kind).toBe('session_start');
  });

  it('enforces 4,096 UTF-8 byte line boundary and strips one trailing CR first', () => {
    const base = j(startEvent('s1'));
    const baseBytes = Buffer.byteLength(base, 'utf8');
    const exact = `${' '.repeat(4096 - baseBytes)}${base}`;
    expect(Buffer.byteLength(exact, 'utf8')).toBe(4096);
    const parsedExact = parseTraceText(`${exact}\r\n`);
    expect(parsedExact.events).toHaveLength(1);
    expect(parsedExact.droppedEvents.total).toBe(0);

    const tooLong = `${exact} `;
    expect(Buffer.byteLength(tooLong, 'utf8')).toBe(4097);
    expectReason(tooLong, 'line_too_long');

    // Multi-byte UTF-8 is measured in bytes, not UTF-16 code units.
    const multibyteTooLong = `"${'你'.repeat(1366)}"`;
    expect(multibyteTooLong.length).toBeLessThan(4096);
    expect(Buffer.byteLength(multibyteTooLong, 'utf8')).toBeGreaterThan(4096);
    expectReason(multibyteTooLong, 'line_too_long');

    // Step 2 precedes JSON parsing.
    expectReason('x'.repeat(4097), 'line_too_long');
  });

  it('enforces nesting depth and field count boundaries in order', () => {
    expectReason(
      j({ ...startEvent('s1'), nested: {} }),
      'too_deep',
    );
    expectReason(
      j({ ...startEvent('s1'), nested: [] }),
      'too_deep',
    );
    // too_deep precedes too_many_fields and schemaVersion.
    const deepAndMany: Record<string, unknown> = { nested: {} };
    for (let i = 0; i < 20; i++) deepAndMany[`k${i}`] = i;
    expectReason(j(deepAndMany), 'too_deep');

    const sixteen: Record<string, unknown> = { ...startEvent('s1') };
    for (let i = 0; i < 8; i++) sixteen[`k${i}`] = i;
    expectReason(j(sixteen), 'unknown_field');
    sixteen.k8 = 8;
    expectReason(j(sixteen), 'too_many_fields');
  });

  it('enforces 256/257 Unicode code point string boundary', () => {
    expectReason(j(startEvent('s1', { eventId: 'a'.repeat(256) })), 'invalid_field');
    expectReason(j(startEvent('s1', { eventId: 'a'.repeat(257) })), 'string_too_long');

    // 256 emoji are 512 UTF-16 code units but 256 Unicode code points.
    expectReason(j(startEvent('s1', { eventId: '😀'.repeat(256) })), 'invalid_field');
    expectReason(j(startEvent('s1', { eventId: '😀'.repeat(257) })), 'string_too_long');
  });
});

describe('parseTraceText: schema, kind, allowlist, and field validation', () => {
  it('validates schemaVersion before kind and distinguishes invalid_field vs unsupported_schema', () => {
    expectReason(j({ ...startEvent('s1'), schemaVersion: undefined }), 'invalid_field');
    expectReason(j({ ...startEvent('s1'), schemaVersion: '1' }), 'invalid_field');
    expectReason(j({ ...startEvent('s1'), schemaVersion: null }), 'invalid_field');
    expectReason(withRawField(startEvent('s1'), 'schemaVersion', '1.0'), 'invalid_field');
    expectReason(withRawField(startEvent('s1'), 'schemaVersion', '1e0'), 'invalid_field');
    expectReason(withRawField(startEvent('s1'), 'schemaVersion', '-0'), 'invalid_field');
    expectReason(withRawField(startEvent('s1'), 'schemaVersion', '-1'), 'invalid_field');
    expectReason(withRawField(startEvent('s1'), 'schemaVersion', '01'), 'invalid_json');
    expectReason(j({ ...startEvent('s1'), schemaVersion: 9007199254740992 }), 'invalid_field');
    expectReason(j({ ...startEvent('s1'), schemaVersion: 0 }), 'unsupported_schema');
    expectReason(j({ ...startEvent('s1'), schemaVersion: 2 }), 'unsupported_schema');
    // schemaVersion precedes kind.
    expectReason(j({ ...startEvent('s1'), schemaVersion: 2, kind: 'bogus' }), 'unsupported_schema');
    expectReason(j({ ...startEvent('s1'), schemaVersion: undefined, kind: 123 }), 'invalid_field');
  });

  it('validates kind and allowlist', () => {
    expectReason(j({ ...startEvent('s1'), kind: undefined }), 'invalid_field');
    expectReason(j({ ...startEvent('s1'), kind: 1 }), 'invalid_field');
    expectReason(j({ ...startEvent('s1'), kind: null }), 'invalid_field');
    expectReason(j({ ...startEvent('s1'), kind: 'bogus' }), 'unknown_kind');
    expectReason(j({ ...startEvent('s1'), kind: 'bogus', extra: 1 }), 'unknown_kind');
    expectReason(j({ ...startEvent('s1'), skillId: HEX_A }), 'unknown_field');
    expectReason(j({ ...mcpEvent('mcp_started'), instructionId: HEX_A }), 'unknown_field');
    expectReason(j({ ...startEvent('s1'), extra: 1 }), 'unknown_field');
    // allowlist precedes string length and field validation.
    expectReason(j({ ...startEvent('s1'), extra: 'x'.repeat(300) }), 'unknown_field');
  });

  it('validates session_start fields and ranges', () => {
    const valid = startEvent('s1', {
      turnId: 'turn_1',
      timestampMs: 0,
      runtimeStartupTokens: 1_000_000,
    });
    expect(parseTraceText(j(valid)).events).toHaveLength(1);

    expectReason(j(startEvent('s1', { agent: 'unknown' })), 'invalid_field');
    expectReason(j(startEvent('s1', { agent: 'Claude' })), 'invalid_field');
    expectReason(j(startEvent('s1', { baselineFingerprint: 'a'.repeat(63) })), 'invalid_field');
    expectReason(j(startEvent('s1', { baselineFingerprint: 'A'.repeat(64) })), 'invalid_field');
    expectReason(j(startEvent('s1', { tokenEstimatorVersion: 'bad version' })), 'invalid_field');
    expectReason(j(startEvent('s1', { tokenEstimatorVersion: 'a'.repeat(33) })), 'invalid_field');
    expectReason(j(startEvent('s1', { runtimeStartupTokens: 1_000_001 })), 'invalid_field');
    expectReason(j(startEvent('s1', { runtimeStartupTokens: -1 })), 'invalid_field');
    expectReason(withRawField(startEvent('s1', { runtimeStartupTokens: 1 }), 'runtimeStartupTokens', '1.0'), 'invalid_field');
    expectReason(j(startEvent('s1', { runtimeStartupTokens: null })), 'invalid_field');
    expectReason(j(startEvent('s1', { eventId: 'bad id' })), 'invalid_field');
    expectReason(j(startEvent('s1', { eventId: 'a'.repeat(65) })), 'invalid_field');
    expectReason(j(startEvent('s1', { sessionId: 'bad/id' })), 'invalid_field');
    expectReason(j(startEvent('s1', { turnId: null })), 'invalid_field');
    expectReason(j(startEvent('s1', { turnId: 'bad turn' })), 'invalid_field');
    expectReason(j(startEvent('s1', { timestampMs: -1 })), 'invalid_field');
    expectReason(withRawField(startEvent('s1', { timestampMs: 1 }), 'timestampMs', '1e3'), 'invalid_field');
    expectReason(j(startEvent('s1', { timestampMs: null })), 'invalid_field');
    expectReason(j(startEvent('s1', { sequence: -1 })), 'invalid_field');
    expectReason(j(startEvent('s1', { sequence: 1.5 })), 'invalid_field');
    expectReason(withRawField(startEvent('s1'), 'sequence', '1e0'), 'invalid_field');
    expectReason(j(startEvent('s1', { sequence: 9007199254740992 })), 'invalid_field');
    expectReason(j(startEvent('s1', { sequence: null })), 'invalid_field');
  });

  it('validates instruction, skill, MCP, and session_end fields', () => {
    expect(parseAfterStart(instructionEvent('s1', 'e1', 1, { tier: 'on-demand', tokens: 0 })).events).toHaveLength(2);
    expectReason(j(instructionEvent('s1', 'e1', 1, { instructionId: 'ABCDEF012345' })), 'invalid_field');
    expectReason(j(instructionEvent('s1', 'e1', 1, { instructionId: 'abc' })), 'invalid_field');
    expectReason(j(instructionEvent('s1', 'e1', 1, { tier: 'never' })), 'invalid_field');
    expectReason(j(instructionEvent('s1', 'e1', 1, { tokens: 1_000_001 })), 'invalid_field');
    expectReason(withRawField(instructionEvent('s1', 'e1', 1), 'tokens', '1e2'), 'invalid_field');

    expect(parseAfterStart(skillEvent('s1', 'e1', 1, { activationMode: 'explicit' })).events).toHaveLength(2);
    expectReason(j(skillEvent('s1', 'e1', 1, { skillId: 'zzzzzzzzzzzz' })), 'invalid_field');
    expectReason(j(skillEvent('s1', 'e1', 1, { activationMode: 'manual' })), 'invalid_field');

    const mcpFail = mcpEvent('mcp_called', 's1', 'e1', 1, {
      ok: false,
      failureCode: 'spawn_error',
      durationMs: 600_000,
    });
    expect(parseAfterStart(mcpFail).events).toHaveLength(2);
    expectReason(j(mcpEvent('mcp_started', 's1', 'e1', 1, { mcpServerId: 'bad' })), 'invalid_field');
    expectReason(j(mcpEvent('mcp_started', 's1', 'e1', 1, { ok: 'true' })), 'invalid_field');
    expectReason(j(mcpEvent('mcp_started', 's1', 'e1', 1, { ok: 1 })), 'invalid_field');
    expectReason(j(mcpEvent('mcp_started', 's1', 'e1', 1, { durationMs: 600_001 })), 'invalid_field');
    expectReason(j(mcpEvent('mcp_started', 's1', 'e1', 1, { durationMs: -1 })), 'invalid_field');
    expectReason(j(mcpEvent('mcp_started', 's1', 'e1', 1, { failureCode: 'timeout' })), 'invalid_field');
    expectReason(j(mcpEvent('mcp_started', 's1', 'e1', 1, { ok: false })), 'invalid_field');
    expectReason(
      j(mcpEvent('mcp_started', 's1', 'e1', 1, { ok: false, failureCode: 'nope' })),
      'invalid_field',
    );
    expectReason(
      j(mcpEvent('mcp_started', 's1', 'e1', 1, { ok: false, failureCode: null })),
      'invalid_field',
    );

    expect(parseAfterStart(endEvent('s1', 'e1', 1, { status: 'aborted' })).events).toHaveLength(2);
    expectReason(j(endEvent('s1', 'e1', 1, { status: 'done' })), 'invalid_field');
    expectReason(j(endEvent('s1', 'e1', 1, { status: null })), 'invalid_field');
  });

  it('checks field validation before duplicate eventId', () => {
    const text = traceOf(
      startEvent('s1', { eventId: 'same' }),
      instructionEvent('s1', 'same', 1, { tokens: -1 }),
    );
    const parsed = parseTraceText(text);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.droppedEvents.byReason.invalid_field).toBe(1);
    expect(parsed.droppedEvents.byReason.duplicate_event_id).toBe(0);
  });
});

describe('parseTraceText: session and sequence state machine', () => {
  it('deduplicates accepted eventIds globally and does not register dropped ids', () => {
    const text = traceOf(
      startEvent('s1', { eventId: 'e0' }),
      instructionEvent('s1', 'e1', 1, { tokens: -1 }), // invalid_field, e1 not registered
      instructionEvent('s1', 'e1', 1), // accepted
      instructionEvent('s1', 'e1', 2), // duplicate_event_id (before sequence)
      instructionEvent('s2', 'e1', 0), // duplicate_event_id (before orphan)
      instructionEvent('s1', 'e2', 3, { tokens: -1 }), // invalid_field, e2 not registered
      instructionEvent('s1', 'e2', 2), // accepted
    );
    const parsed = parseTraceText(text);
    expect(parsed.events.map((event) => event.eventId)).toEqual(['e0', 'e1', 'e2']);
    expect(parsed.droppedEvents.byReason.invalid_field).toBe(2);
    expect(parsed.droppedEvents.byReason.duplicate_event_id).toBe(2);
  });

  it('handles orphan, duplicate start/end, and post-end events', () => {
    const text = traceOf(
      instructionEvent('unknown', 'u1', 99), // orphan_event (before sequence)
      startEvent('s1', { eventId: 's1-e0' }),
      startEvent('s1', { eventId: 's1-e1', sequence: 0 }), // duplicate_session_start
      endEvent('s1', 's1-e2', 1),
      endEvent('s1', 's1-e3', 2), // duplicate_session_end
      instructionEvent('s1', 's1-e4', 2), // post_end_event
      startEvent('s1', { eventId: 's1-e5', sequence: 2 }), // post_end_event (not seq gap)
    );
    const parsed = parseTraceText(text);
    expect(parsed.events.map((event) => event.kind)).toEqual(['session_start', 'session_end']);
    expect(parsed.droppedEvents.byReason.orphan_event).toBe(1);
    expect(parsed.droppedEvents.byReason.duplicate_session_start).toBe(1);
    expect(parsed.droppedEvents.byReason.duplicate_session_end).toBe(1);
    expect(parsed.droppedEvents.byReason.post_end_event).toBe(2);
    expect(parsed.sessions[0].complete).toBe(true);
    expect(parsed.sessions[0].eventCount).toBe(2);
  });

  it('requires session_start sequence 0 and reuses dropped eventId afterwards', () => {
    const text = traceOf(
      startEvent('s2', { eventId: 's2-e0', sequence: 1 }), // sequence_gap, no session created
      instructionEvent('s2', 's2-e1', 0), // orphan_event
      startEvent('s2', { eventId: 's2-e0', sequence: 0 }), // accepted; dropped id was not registered
      instructionEvent('s2', 's2-e1', 1),
    );
    const parsed = parseTraceText(text);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.droppedEvents.byReason.sequence_gap).toBe(1);
    expect(parsed.droppedEvents.byReason.orphan_event).toBe(1);
  });

  it('handles sequence gap anchoring and regression without advancing on regression', () => {
    const text = traceOf(
      startEvent('s1', { eventId: 'e0' }),
      instructionEvent('s1', 'gap-e1', 3), // gap: drop, anchor lastSequence=3
      instructionEvent('s1', 'reg-e2', 2), // regression: expected 4
      instructionEvent('s1', 'e3', 3), // still regression: expected 4
      instructionEvent('s1', 'e4', 4), // accepted
      instructionEvent('s1', 'gap-e1', 5), // accepted: dropped eventId reused
      instructionEvent('s1', 'reg-e2', 6), // accepted: dropped eventId reused
    );
    const parsed = parseTraceText(text);
    expect(parsed.events.map((event) => event.eventId)).toEqual([
      'e0',
      'e4',
      'gap-e1',
      'reg-e2',
    ]);
    expect(parsed.droppedEvents.byReason.sequence_gap).toBe(1);
    expect(parsed.droppedEvents.byReason.sequence_regression).toBe(2);
    expect(parsed.sessions[0].eventCount).toBe(4);
  });

  it('enforces 10,000 session event limit before sequence state changes', () => {
    const lines: string[] = [j(startEvent('big', { eventId: 'big-e0' }))];
    for (let i = 1; i <= 9_999; i++) {
      lines.push(j(instructionEvent('big', `big-e${i}`, i)));
    }
    // 10,000 accepted. A gap-looking event must be dropped as session_event_limit,
    // proving step 13 precedes step 14 and lastSequence does not advance.
    lines.push(j(instructionEvent('big', 'big-gap', 50_000)));
    lines.push(j(endEvent('big', 'big-end', 50_000)));
    const parsed = parseTraceText(lines.join('\n'));

    expect(parsed.events).toHaveLength(10_000);
    expect(parsed.sessions[0].eventCount).toBe(10_000);
    expect(parsed.sessions[0].complete).toBe(false);
    expect(parsed.sessions[0].endStatus).toBeNull();
    expect(parsed.droppedEvents.byReason.session_event_limit).toBe(2);
    expect(parsed.droppedEvents.byReason.sequence_gap).toBe(0);
    expect(parsed.droppedEvents.total).toBe(2);
  });

  it('accepts session_end as the 10,000th event and completes the session', () => {
    const lines: string[] = [j(startEvent('done', { eventId: 'done-e0' }))];
    for (let i = 1; i <= 9_998; i++) {
      lines.push(j(instructionEvent('done', `done-e${i}`, i)));
    }
    lines.push(j(endEvent('done', 'done-end', 9_999)));
    const parsed = parseTraceText(lines.join('\n'));
    expect(parsed.events).toHaveLength(10_000);
    expect(parsed.sessions[0]).toMatchObject({
      complete: true,
      endStatus: 'ok',
      eventCount: 10_000,
    });
    expect(parsed.droppedEvents.total).toBe(0);
  });
});

describe('parseTraceText: global 50,000 event cap', () => {
  function buildFiftyThousandLines(): string[] {
    const lines: string[] = [];
    for (let s = 0; s < 5; s++) {
      const sessionId = `global-${s}`;
      lines.push(j(startEvent(sessionId, { eventId: `${sessionId}-e0` })));
      for (let i = 1; i <= 9_999; i++) {
        lines.push(j(instructionEvent(sessionId, `${sessionId}-e${i}`, i)));
      }
    }
    return lines;
  }

  it('stops at the first non-blank line after 50,000 accepted events without parsing or counting it', () => {
    const lines = buildFiftyThousandLines();
    const text = `${lines.join('\n')}\n   \nnot-json\n${j(startEvent('later'))}\n`;
    const parsed = parseTraceText(text);

    expect(parsed.events).toHaveLength(50_000);
    expect(parsed.meta.acceptedEvents).toBe(50_000);
    expect(parsed.meta.truncated).toBe(true);
    expect(parsed.meta.stopReason).toBe('event_limit');
    expect(parsed.meta.physicalLines).toBe(50_003);
    expect(parsed.meta.linesProcessed).toBe(50_001);
    expect(parsed.meta.totalSessions).toBe(5);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.diagnostics).toEqual([{ code: 'trace_truncated' }]);
  }, 20_000);

  it('reports eof and not truncated when only blank lines remain after 50,000 events', () => {
    const lines = buildFiftyThousandLines();
    const text = `${lines.join('\n')}\n   \n\t\n`;
    const parsed = parseTraceText(text);

    expect(parsed.events).toHaveLength(50_000);
    expect(parsed.meta.truncated).toBe(false);
    expect(parsed.meta.stopReason).toBe('eof');
    expect(parsed.meta.physicalLines).toBe(50_002);
    expect(parsed.meta.linesProcessed).toBe(50_002);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.diagnostics).toEqual([]);
  }, 20_000);
});

describe('readTraceFile', () => {
  let dir: string;
  let seq = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'riglint-trace-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function tempPath(name: string): string {
    seq += 1;
    return join(dir, `${seq}-${name}`);
  }

  it('rejects empty and dash arguments with fixed messages and no path/content', () => {
    for (const arg of ['', '-']) {
      const err = captureInputError(() => readTraceFile(arg));
      expect(err.code).toBe('TRACE_INVALID_ARGUMENT');
      expect(err.message).toBe('Invalid trace argument.');
      if (arg !== '') expect(err.message).not.toContain(arg);
    }
  });

  it('rejects missing files and broken symlinks as unreadable', () => {
    const missing = tempPath('missing.jsonl');
    const err = captureInputError(() => readTraceFile(missing));
    expect(err.code).toBe('TRACE_UNREADABLE');
    expect(err.message).toBe('Trace file is not readable.');
    expect(err.message).not.toContain(missing);
    expect(err.message).not.toContain(dir);

    const broken = tempPath('broken-link');
    symlinkSync(join(dir, 'does-not-exist'), broken);
    const err2 = captureInputError(() => readTraceFile(broken));
    expect(err2.code).toBe('TRACE_UNREADABLE');
    expect(err2.message).toBe('Trace file is not readable.');
    expect(err2.message).not.toContain(broken);
  });

  it('rejects directories and non-regular device files', () => {
    const subdir = join(dir, 'a-directory');
    mkdirSync(subdir);
    const err = captureInputError(() => readTraceFile(subdir));
    expect(err.code).toBe('TRACE_NOT_REGULAR_FILE');
    expect(err.message).toBe('Trace path is not a regular file.');
    expect(err.message).not.toContain(subdir);

    if (existsSync('/dev/null')) {
      const devErr = captureInputError(() => readTraceFile('/dev/null'));
      expect(devErr.code).toBe('TRACE_NOT_REGULAR_FILE');
      expect(devErr.message).toBe('Trace path is not a regular file.');
    }
  });

  it('accepts symlinks to regular files', () => {
    const target = tempPath('target.jsonl');
    writeFileSync(target, 'abc\n');
    const link = tempPath('link.jsonl');
    symlinkSync(target, link);
    const result = readTraceFile(link);
    expect(result).toEqual({ text: 'abc\n', bytes: 4, physicalLines: 1 });
  });

  it('reads empty files and preserves absence of a trailing newline', () => {
    const empty = tempPath('empty.jsonl');
    writeFileSync(empty, '');
    expect(readTraceFile(empty)).toEqual({ text: '', bytes: 0, physicalLines: 0 });

    const noLf = tempPath('no-lf.jsonl');
    writeFileSync(noLf, 'abc');
    expect(readTraceFile(noLf)).toEqual({ text: 'abc', bytes: 3, physicalLines: 1 });
  });

  it('preserves BOM, CRLF, and trailing LF for the parser', () => {
    const start = j(startEvent('s1'));
    const next = j(instructionEvent('s1', 'e1', 1));
    const text = `\uFEFF${start}\r\n${next}\r\n`;
    const file = tempPath('bom-crlf.jsonl');
    writeFileSync(file, text, 'utf8');
    const result = readTraceFile(file);
    expect(result.text).toBe(text);
    expect(result.text.startsWith('\uFEFF')).toBe(true);
    expect(result.text.endsWith('\r\n')).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength(text, 'utf8'));
    expect(result.physicalLines).toBe(2);

    const parsed = parseTraceText(result.text);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.meta.inputBytes).toBe(result.bytes);
    expect(parsed.meta.physicalLines).toBe(result.physicalLines);
    expect(parsed.droppedEvents.total).toBe(0);
  });

  it('replaces only invalid UTF-8 lines with U+0000 and continues parsing', () => {
    const start = j(startEvent('s1'));
    const next = j(instructionEvent('s1', 'e1', 1));
    const data = Buffer.concat([
      Buffer.from(`${start}\n`, 'utf8'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(`\n${next}\n`, 'utf8'),
    ]);
    const file = tempPath('invalid-utf8.jsonl');
    writeFileSync(file, data);

    const result = readTraceFile(file);
    expect(result.bytes).toBe(data.length);
    expect(result.physicalLines).toBe(3);
    expect(result.text.split('\n')[1]).toBe('\u0000');
    expect(result.text.endsWith('\n')).toBe(true);

    const parsed = parseTraceText(result.text);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.droppedEvents.byReason.invalid_json).toBe(1);
    expect(parsed.droppedEvents.total).toBe(1);
  });

  it('accepts exactly 100,000 physical lines and rejects 100,001', () => {
    const exact = tempPath('exact-lines.jsonl');
    writeFileSync(exact, '\n'.repeat(100_000));
    const result = readTraceFile(exact);
    expect(result.bytes).toBe(100_000);
    expect(result.physicalLines).toBe(100_000);

    const over = tempPath('over-lines.jsonl');
    writeFileSync(over, '\n'.repeat(100_001));
    const err = captureInputError(() => readTraceFile(over));
    expect(err.code).toBe('TRACE_LINE_LIMIT');
    expect(err.message).toBe('Trace file exceeds the maximum line count.');
    expect(err.message).not.toContain(over);
  });

  it('accepts exactly 10 MiB and rejects 10 MiB + 1 byte', () => {
    const maxBytes = 10 * 1024 * 1024;
    const exact = tempPath('exact-size.jsonl');
    writeFileSync(exact, Buffer.alloc(maxBytes, 0x61));
    const result = readTraceFile(exact);
    expect(result.bytes).toBe(maxBytes);
    expect(result.text.length).toBe(maxBytes);
    expect(result.physicalLines).toBe(1);

    const over = tempPath('over-size.jsonl');
    writeFileSync(over, Buffer.alloc(maxBytes + 1, 0x61));
    const err = captureInputError(() => readTraceFile(over));
    expect(err.code).toBe('TRACE_TOO_LARGE');
    expect(err.message).toBe('Trace file exceeds the maximum size.');
    expect(err.message).not.toContain(over);
  });
});
