import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_TOOL_RESPONSE_BYTES,
  compactToolPayload,
  createRiglintMcpRuntime,
} from '../src/mcp/index.js';
import {
  computeTraceTotals,
  countPhysicalTraceLines,
} from '../src/mcp/tools.js';
import { makeLargeTraceReport, makeRuntimeFinding, makeTraceReport } from './trace-fixtures.js';

// Track A/B trace modules are stubs in this worktree; inject deterministic
// fakes so the MCP entry layer can be tested without the real parser/analyzer.
const mocks = vi.hoisted(() => ({
  filterInventory: vi.fn((inventory: unknown) => inventory),
  analyzeRuntimeTrace: vi.fn(),
  redactTraceReport: vi.fn((report: unknown) => report),
}));

vi.mock('../src/trace/fingerprint.js', () => ({
  filterInventory: mocks.filterInventory,
  computeBaselineFingerprint: vi.fn(() => '0123456789ab'),
}));
vi.mock('../src/trace/analyze.js', () => ({
  analyzeRuntimeTrace: mocks.analyzeRuntimeTrace,
}));
vi.mock('../src/trace/redact.js', () => ({
  redactTraceReport: mocks.redactTraceReport,
}));

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-trace-mcp-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

beforeEach(() => {
  mocks.filterInventory.mockImplementation((inventory: unknown) => inventory);
  mocks.analyzeRuntimeTrace.mockReturnValue(makeTraceReport());
  mocks.redactTraceReport.mockImplementation((report: unknown) => report);
});

function makeRuntime() {
  const proj = makeTempDir('riglint-trace-proj-');
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Trace Test Project\n\nUse `npm test`.\n', 'utf8');
  const home = makeTempDir('riglint-trace-home-');
  return {
    proj,
    runtime: createRiglintMcpRuntime({ outputDir: null, cwd: proj, homeDir: home }),
  };
}

function callTrace(
  runtime: ReturnType<typeof createRiglintMcpRuntime>,
  args: Record<string, unknown>,
) {
  return runtime.callTool('riglint_runtime_trace', args);
}

function errorCode(result: { isError?: boolean; content: Array<{ text: string }> }): string {
  expect(result.isError).toBe(true);
  return result.content[0].text.split(':')[0];
}

describe('physical line counting (design §3.1)', () => {
  it('splits on LF and drops exactly one trailing empty segment', () => {
    expect(countPhysicalTraceLines('')).toBe(0);
    expect(countPhysicalTraceLines('a')).toBe(1);
    expect(countPhysicalTraceLines('a\n')).toBe(1);
    expect(countPhysicalTraceLines('a\nb')).toBe(2);
    expect(countPhysicalTraceLines('a\nb\n')).toBe(2);
    // A lone newline is one empty physical line.
    expect(countPhysicalTraceLines('\n')).toBe(1);
    expect(countPhysicalTraceLines('\n\n')).toBe(2);
  });
});

describe('riglint_runtime_trace tool schema', () => {
  it('exposes the fifth tool with the frozen schema and read-only annotations', () => {
    const { runtime } = makeRuntime();
    const tool = runtime.tools.find((t) => t.name === 'riglint_runtime_trace');
    expect(tool).toBeDefined();
    expect(runtime.tools).toHaveLength(5);
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      required: ['traceText', 'targetDir'],
      additionalProperties: false,
    });
    const props = (tool?.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props).sort()).toEqual(
      ['deterministic', 'globalOnly', 'lang', 'projectOnly', 'targetDir', 'traceText'].sort(),
    );
    expect((props.lang as { enum: string[] }).enum).toEqual(['en', 'zh-CN', 'auto']);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });
});

describe('riglint_runtime_trace argument validation', () => {
  it('rejects unknown fields, wrong types, mutex and bad lang with INVALID_ARGUMENTS', () => {
    const { runtime, proj } = makeRuntime();
    const base = { traceText: '{}', targetDir: proj };

    expect(errorCode(callTrace(runtime, { ...base, unexpected: 1 }))).toBe('INVALID_ARGUMENTS');
    expect(errorCode(callTrace(runtime, { targetDir: proj }))).toBe('INVALID_ARGUMENTS');
    expect(errorCode(callTrace(runtime, { ...base, traceText: 42 }))).toBe('INVALID_ARGUMENTS');
    expect(errorCode(callTrace(runtime, { ...base, targetDir: '' }))).toBe('INVALID_ARGUMENTS');
    expect(errorCode(callTrace(runtime, { ...base, targetDir: '   ' }))).toBe('INVALID_ARGUMENTS');
    expect(
      errorCode(callTrace(runtime, { ...base, projectOnly: 'yes' })),
    ).toBe('INVALID_ARGUMENTS');
    expect(
      errorCode(callTrace(runtime, { ...base, projectOnly: true, globalOnly: true })),
    ).toBe('INVALID_ARGUMENTS');
    expect(errorCode(callTrace(runtime, { ...base, deterministic: 1 }))).toBe('INVALID_ARGUMENTS');
    expect(errorCode(callTrace(runtime, { ...base, lang: 'fr' }))).toBe('INVALID_ARGUMENTS');
  });

  it('rejects forbidden target directories with TARGET_INVALID', () => {
    const { runtime } = makeRuntime();
    const result = callTrace(runtime, { traceText: '{}', targetDir: '/' });
    expect(errorCode(result)).toBe('TARGET_INVALID');
  });

  it('rejects text over 10 MiB with TRACE_TOO_LARGE and accepts the inclusive boundary', () => {
    const { runtime, proj } = makeRuntime();
    const tooLarge = 'a'.repeat(10_485_760 + 1);
    const rejected = callTrace(runtime, { traceText: tooLarge, targetDir: proj });
    expect(errorCode(rejected)).toBe('TRACE_TOO_LARGE');

    const exactlyAtLimit = 'a'.repeat(10_485_760);
    const accepted = callTrace(runtime, { traceText: exactlyAtLimit, targetDir: proj, deterministic: true });
    expect(accepted.isError).toBeFalsy();
  });

  it('rejects over 100,000 physical lines with TRACE_LINE_LIMIT and accepts the boundary', () => {
    const { runtime, proj } = makeRuntime();
    const tooMany = Array.from({ length: 100_001 }, () => 'x').join('\n');
    const rejected = callTrace(runtime, { traceText: tooMany, targetDir: proj });
    expect(errorCode(rejected)).toBe('TRACE_LINE_LIMIT');

    const exactlyAtLimit = Array.from({ length: 100_000 }, () => 'x').join('\n');
    const accepted = callTrace(runtime, {
      traceText: exactlyAtLimit,
      targetDir: proj,
      deterministic: true,
    });
    expect(accepted.isError).toBeFalsy();
  });

  it('returns fixed CODE: message text for every validation failure', () => {
    const { runtime } = makeRuntime();
    const result = callTrace(runtime, { traceText: '{}', targetDir: '/' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^TARGET_INVALID: /);
  });
});

describe('riglint_runtime_trace success path', () => {
  it('runs one scan + filter + audit + analyze + redact and returns compact redacted JSON', () => {
    const { runtime, proj } = makeRuntime();
    const result = callTrace(runtime, {
      traceText: '{"event":"session_start"}\n',
      targetDir: proj,
      deterministic: true,
      lang: 'en',
    });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0].text) as {
      redacted: boolean;
      runtime: { totals: Record<string, number>; compacted: boolean };
    };
    expect(body.redacted).toBe(true);
    expect(body.runtime.compacted).toBe(true);
    expect(body.runtime.totals).toEqual({
      totalSessions: 2,
      totalEvents: 110,
      totalSkillActivations: 5,
      totalMcpServers: 2,
      totalUnknownRefs: 2,
      totalDroppedEvents: 6,
    });
    // filterInventory was used exactly once with the project/global view.
    expect(mocks.filterInventory).toHaveBeenCalledTimes(1);
    expect(mocks.analyzeRuntimeTrace).toHaveBeenCalledTimes(1);
    expect(mocks.redactTraceReport).toHaveBeenCalledTimes(1);
  });

  it('maps pipeline failures to SCAN_FAILED', () => {
    const { runtime, proj } = makeRuntime();
    mocks.analyzeRuntimeTrace.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    const result = callTrace(runtime, { traceText: '{}', targetDir: proj });
    expect(errorCode(result)).toBe('SCAN_FAILED');
  });
});

describe('trace envelope compaction', () => {
  it('computeTraceTotals sums activations and counts arrays', () => {
    const report = makeTraceReport();
    const totals = computeTraceTotals(report.runtime as unknown as Record<string, unknown>);
    expect(totals).toEqual({
      totalSessions: 2,
      totalEvents: 110,
      totalSkillActivations: 5,
      totalMcpServers: 2,
      totalUnknownRefs: 2,
      totalDroppedEvents: 6,
    });
  });

  it('does not mutate the input while injecting totals/compacted', () => {
    const report = makeTraceReport();
    const before = JSON.stringify(report);
    compactToolPayload(report as unknown as Record<string, unknown>, MAX_TOOL_RESPONSE_BYTES);
    expect(JSON.stringify(report)).toBe(before);
    expect((report.runtime as { totals?: unknown }).totals).toBeUndefined();
  });

  it('keeps payloads under 18 KiB and preserves a head prefix', () => {
    const report = makeLargeTraceReport();
    report.baseline.score = {
      ...report.baseline.score,
      lowerBound: true,
      incomplete: true,
    };
    report.baseline.summary = {
      ...report.baseline.summary,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
    };
    report.baseline.scanMeta = { ...report.baseline.scanMeta, scanTruncated: true };
    const text = compactToolPayload(report as unknown as Record<string, unknown>, MAX_TOOL_RESPONSE_BYTES);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);
    const parsed = JSON.parse(text) as {
      baseline: {
        score: { lowerBound?: boolean; incomplete?: boolean };
        summary: { uniqueSkillsLowerBound?: boolean; uniqueSkillsIncomplete?: boolean };
        scanMeta: { scanTruncated: boolean };
      };
      runtime: { findings: Array<{ id: string }>; compacted: boolean; totals: unknown };
    };
    expect(parsed.runtime.compacted).toBe(true);
    expect(parsed.runtime.totals).toBeDefined();
    expect(parsed.runtime.findings.length).toBeLessThan(200);
    expect(parsed.baseline.score.lowerBound).toBe(true);
    expect(parsed.baseline.score.incomplete).toBe(true);
    expect(parsed.baseline.summary.uniqueSkillsLowerBound).toBe(true);
    expect(parsed.baseline.summary.uniqueSkillsIncomplete).toBe(true);
    expect(parsed.baseline.scanMeta.scanTruncated).toBe(true);
  });

  it('keeps the head of an array after a single halving', () => {
    const findings = Array.from({ length: 40 }, (_, i) =>
      makeRuntimeFinding({
        id: `h${i.toString(16).padStart(11, '0')}`,
        message: `Finding ${i} ${"q".repeat(160)}`,
        evidence: `ev-${i}-${"e".repeat(100)}`,
      }),
    );
    const report = makeTraceReport({ runtime: { findings, sessions: [] } });
    const full = JSON.stringify(report);
    expect(Buffer.byteLength(full, 'utf8')).toBeGreaterThan(MAX_TOOL_RESPONSE_BYTES);
    const text = compactToolPayload(report as unknown as Record<string, unknown>, MAX_TOOL_RESPONSE_BYTES);
    const parsed = JSON.parse(text) as { runtime: { findings: Array<{ id: string }> } };
    expect(parsed.runtime.findings.length).toBeGreaterThan(0);
    expect(parsed.runtime.findings.length).toBeLessThan(40);
    expect(parsed.runtime.findings[0].id).toBe(findings[0].id);
  });

  it('drains earlier fixed-order arrays before touching later ones', () => {
    const report = makeLargeTraceReport();
    // Add a large baseline.findings array — the first entry in the order.
    report.baseline.findings = Array.from({ length: 120 }, (_, i) => ({
      id: `b${i.toString(16).padStart(11, '0')}`,
      ruleId: 'RL-TAX-01' as const,
      pillar: 'context-budget' as const,
      severity: 'warn' as const,
      title: `Static finding ${i}`,
      message: `Static finding body ${i} ${"z".repeat(120)}`,
      locations: [{ path: 'synthetic/instructions.md', line: i + 1 }],
      suggestion: 'Trim it.',
      estimatedStartupTokensSaved: 10,
      estimatedOnDemandTokensSaved: 0,
    }));
    const text = compactToolPayload(report as unknown as Record<string, unknown>, 4000);
    const parsed = JSON.parse(text) as {
      baseline: { findings: Array<{ id: string }> };
      runtime: { findings: Array<{ id: string }>; sessions: unknown[] };
    };
    // The earlier baseline.findings array must shrink before runtime.findings
    // is touched, and surviving elements keep their head order.
    expect(parsed.baseline.findings.length).toBeLessThan(120);
    if (parsed.runtime.findings.length < report.runtime.findings.length) {
      expect(parsed.baseline.findings.length).toBe(0);
    }
    if (parsed.baseline.findings.length > 0) {
      expect(parsed.baseline.findings[0].id).toBe(report.baseline.findings[0].id);
    }
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4000);
  });

  it('falls back to the fixed tiny envelope when all arrays drain', () => {
    const report = makeLargeTraceReport();
    report.baseline.score = {
      ...report.baseline.score,
      lowerBound: true,
      incomplete: true,
    };
    report.baseline.summary = {
      ...report.baseline.summary,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
    };
    report.baseline.scanMeta = { ...report.baseline.scanMeta, scanTruncated: true };
    const payload = {
      ...report,
      incompleteScan: true,
      scoreLowerBound: true,
      scoreIncomplete: true,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
    };
    const text = compactToolPayload(payload as unknown as Record<string, unknown>, 300);
    const parsed = JSON.parse(text) as {
      truncated: boolean;
      schemaVersion: string;
      toolVersion: string;
      redacted: boolean;
      incompleteScan?: boolean;
      scoreLowerBound?: boolean;
      scoreIncomplete?: boolean;
      uniqueSkillsLowerBound?: boolean;
      uniqueSkillsIncomplete?: boolean;
      baseline: {
        summary: { uniqueSkillsLowerBound?: boolean; uniqueSkillsIncomplete?: boolean };
        score: { lowerBound?: boolean; incomplete?: boolean };
        scanMeta: { scanTruncated: boolean };
        findings?: unknown;
      };
      runtime: {
        traceMeta: unknown;
        eventCounts: unknown;
        coverage: unknown;
        droppedEvents: unknown;
        totals: unknown;
        compacted: boolean;
        findings?: unknown;
      };
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.schemaVersion).toBe('1.0');
    expect(parsed.toolVersion).toBe('0.1.1');
    expect(parsed.redacted).toBe(true);
    expect(parsed.incompleteScan).toBe(true);
    expect(parsed.scoreLowerBound).toBe(true);
    expect(parsed.scoreIncomplete).toBe(true);
    expect(parsed.uniqueSkillsLowerBound).toBe(true);
    expect(parsed.uniqueSkillsIncomplete).toBe(true);
    expect(parsed.baseline.score.lowerBound).toBe(true);
    expect(parsed.baseline.score.incomplete).toBe(true);
    expect(parsed.baseline.summary.uniqueSkillsLowerBound).toBe(true);
    expect(parsed.baseline.summary.uniqueSkillsIncomplete).toBe(true);
    expect(parsed.baseline.scanMeta.scanTruncated).toBe(true);
    expect(Object.keys(parsed.baseline).sort()).toEqual(['scanMeta', 'score', 'summary']);
    expect(Object.keys(parsed.runtime).sort()).toEqual([
      'compacted',
      'coverage',
      'droppedEvents',
      'eventCounts',
      'totals',
      'traceMeta',
    ]);
    expect(parsed.runtime.compacted).toBe(true);
    // The fallback itself is comfortably inside the real 18 KiB transport cap.
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);
  });

  it('routes non-trace payloads through the legacy compaction path', () => {
    const legacy = { score: { total: 1 }, findings: [{ id: 'x', message: 'y' }] };
    const text = compactToolPayload(legacy, MAX_TOOL_RESPONSE_BYTES);
    const parsed = JSON.parse(text) as { score: { total: number }; findings: unknown[] };
    expect(parsed.score.total).toBe(1);
    expect(parsed.findings).toHaveLength(1);
  });
});
