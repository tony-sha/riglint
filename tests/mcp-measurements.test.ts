import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MeasurementInputError,
  applyMcpMeasurements,
  auditInventory,
  computeBaselineFingerprint,
  formatMarkdownReport,
  formatSarifReport,
  formatTerminalReport,
  redactReport,
  toMeasurementFailureCode,
  validateMcpMeasurementFile,
  validateMcpMeasurementRecords,
} from '../src/index.js';
import { compactToolPayload, createRiglintMcpRuntime } from '../src/mcp/index.js';
import { renderContextTaxSvg, renderHtmlReport } from '../src/render/index.js';
import type {
  AuditOptions,
  InstructionFile,
  McpMeasurementRecord,
  McpServerRecord,
  RigInventory,
} from '../src/types/index.js';
import { estimateTokens, sha256Hex, shortHash, TOKEN_ESTIMATOR_VERSION } from '../src/utils/index.js';

function baseInventory(overrides: Partial<RigInventory> = {}): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: 'full',
    projectRoot: '/workspace/demo',
    homeDir: null,
    activeGlobalSkillRoots: [],
    instructions: [],
    skills: [],
    mcpServers: [],
    existingRelPaths: ['package.json'],
    ignoredDirPrefixes: ['dist/', 'build/', 'node_modules/', '.git/'],
    scanTruncated: false,
    hasPackageJson: true,
    packageScripts: ['build', 'test'],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
    ...overrides,
  };
}

function makeInst(content: string, tokens: number): InstructionFile {
  return {
    id: shortHash(`inst:${content}`),
    agent: 'claude',
    scope: 'project',
    tier: 'always-loaded',
    path: 'CLAUDE.md',
    relDir: '',
    bytes: content.length,
    lines: content.split('\n').length,
    tokens,
    truncated: false,
    content,
    contentHash: sha256Hex(content),
  };
}

function makeMcp(
  name: string,
  opts: Partial<McpServerRecord> & { scope?: 'global' | 'project'; agent?: McpServerRecord['agent'] } = {},
): McpServerRecord {
  const scope = opts.scope ?? 'project';
  const agent = opts.agent ?? 'claude';
  const sourceFile = opts.sourceFile ?? '.mcp.json';
  const id = shortHash(`${scope}:${agent}:${sourceFile}:${name}`);
  const enabled = opts.enabled ?? true;
  return {
    id,
    name,
    sourceFile,
    agent,
    scope,
    transport: opts.transport ?? 'stdio',
    enabled,
    commandDisplay: 'mcp-bin',
    argsCount: opts.argsCount ?? 0,
    urlOriginPath: opts.urlOriginPath ?? null,
    configHash: opts.configHash ?? sha256Hex(`cmd:${name}`),
    estimatedTokens: enabled ? 1800 : 0,
  };
}

function refFor(server: McpServerRecord): string {
  return shortHash(`mcp:${server.id}`);
}

function makeRecord(server: McpServerRecord, overrides: Partial<McpMeasurementRecord> = {}): McpMeasurementRecord {
  const record: McpMeasurementRecord = {
    serverRef: refFor(server),
    configHash: server.configHash,
    transport: server.transport,
    ok: true,
    toolCount: 3,
    schemaTokenEstimate: 8047,
    tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    probedAt: '2026-01-02T03:04:05.000Z',
    ...overrides,
  };
  if (overrides.ok === false && overrides.failureCode === undefined) {
    record.failureCode = 'timeout';
    record.toolCount = 0;
    record.schemaTokenEstimate = 0;
  }
  if (record.ok === true) delete record.failureCode;
  return record;
}

function fourServers(): McpServerRecord[] {
  return ['a', 'b', 'c', 'd'].map((name) => makeMcp(name));
}

function audit(inv: RigInventory, measurements?: McpMeasurementRecord[], options: AuditOptions = {}) {
  const opts: AuditOptions = { ...options };
  if (measurements !== undefined) opts.mcpMeasurements = measurements;
  return auditInventory(inv, opts);
}

describe('measurement validators', () => {
  const validRecord: McpMeasurementRecord = {
    serverRef: '0123456789ab',
    configHash: 'a'.repeat(64),
    transport: 'stdio',
    ok: true,
    toolCount: 4,
    schemaTokenEstimate: 1234,
    tokenEstimatorVersion: 'heuristic-v1',
    probedAt: '2026-01-02T03:04:05.000Z',
  };

  it('accepts a valid file and records, ignores unknown fields and __proto__', () => {
    const input = JSON.parse(
      `{"schemaVersion":"1.0","extra":"ignored","__proto__":{"polluted":true},"records":[{"serverRef":"0123456789ab","configHash":"${'a'.repeat(64)}","transport":"stdio","ok":true,"toolCount":4,"schemaTokenEstimate":1234,"tokenEstimatorVersion":"heuristic-v1","probedAt":"2026-01-02T03:04:05.000Z","serverName":"SECRET","command":"SECRET_CMD","__proto__":{"x":1}}]}`,
    ) as unknown;
    const file = validateMcpMeasurementFile(input);
    expect(file).toEqual({ schemaVersion: '1.0', records: [validRecord] });
    expect(Object.keys(file.records[0]).sort()).toEqual(
      ['configHash', 'ok', 'probedAt', 'schemaTokenEstimate', 'serverRef', 'tokenEstimatorVersion', 'toolCount', 'transport'],
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(validateMcpMeasurementRecords([{ ...validRecord, unknown: 'x' }])).toEqual([validRecord]);
    expect(validateMcpMeasurementRecords([])).toEqual([]);
  });

  it('accepts failed records only with a valid failureCode', () => {
    const failed: McpMeasurementRecord = {
      serverRef: '0123456789ab',
      configHash: 'b'.repeat(64),
      transport: 'http',
      ok: false,
      toolCount: 0,
      schemaTokenEstimate: 0,
      tokenEstimatorVersion: 'heuristic-v1',
      failureCode: 'unsupported_transport',
    };
    expect(validateMcpMeasurementRecords([failed])).toEqual([failed]);
  });

  it('rejects invalid payloads with fixed codes and never echoes input', () => {
    const badCases: unknown[] = [
      null,
      'secret-path',
      {},
      { schemaVersion: '2.0', records: [] },
      { schemaVersion: '1.0', records: 'nope' },
      { schemaVersion: '1.0', records: [{}] },
      { schemaVersion: '1.0', records: [{ ...validRecord, serverRef: 'ABCDEF012345' }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, configHash: 'a'.repeat(63) }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, transport: 'bogus' }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, toolCount: -1 }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, toolCount: 1.5 }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, toolCount: 10_001 }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, schemaTokenEstimate: 5_000_001 }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, schemaTokenEstimate: -1 }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, tokenEstimatorVersion: '' }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, tokenEstimatorVersion: 'bad key' }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, probedAt: 'not-a-date' }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, probedAt: 'x'.repeat(65) }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, ok: false }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, failureCode: 'timeout' }] },
      { schemaVersion: '1.0', records: [{ ...validRecord, ok: false, failureCode: 'raw error text' }] },
    ];
    for (const bad of badCases) {
      let caught: unknown;
      try {
        validateMcpMeasurementFile(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MeasurementInputError);
      expect((caught as MeasurementInputError).code).toBe('MEASUREMENTS_INVALID');
      expect((caught as Error).message).not.toContain('secret-path');
    }
    expect(() => validateMcpMeasurementRecords('nope')).toThrow(MeasurementInputError);
  });

  it('strictly validates probedAt ISO 8601 and rejects an entire file atomically', () => {
    const validProbedAt = [
      '2026-01-02T03:04:05.000Z',
      '2026-01-02T03:04:05Z',
      '2026-01-02T03:04:05.1Z',
      '2026-01-02T03:04:05.12Z',
      '2026-01-02T03:04:05+08:00',
      '2026-01-02T03:04:05-05:30',
      '2026-01-02T03:04:05.123+08:00',
      '2024-02-29T23:59:59Z',
    ];
    for (const probedAt of validProbedAt) {
      expect(validateMcpMeasurementRecords([{ ...validRecord, probedAt }])[0]!.probedAt).toBe(probedAt);
    }

    const invalidProbedAt = [
      '',
      '1',
      '0',
      '2020',
      '2026-01',
      'Jan 1 2020',
      '2026-01-02',
      '2026-01-02 03:04:05',
      '2026-01-02T03:04:05',
      '2026-02-30T00:00:00Z',
      '2026-02-29T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-00-01T00:00:00Z',
      '2026-01-00T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T00:60:00Z',
      '2026-01-01T00:00:60Z',
      '2026-01-01T00:00:00+24:00',
      '2026-01-01T00:00:00+08:60',
      '2026-01-01T00:00:00+0800',
      '2026-01-01T00:00:00z',
      '2026-01-01T00:00:00.1234Z',
      '2026-01-01T00:00:00.000Z ',
      `2026-01-01T00:00:00.000Z${' '.repeat(50)}`,
      'x'.repeat(65),
    ];
    for (const probedAt of invalidProbedAt) {
      let caught: unknown;
      try {
        validateMcpMeasurementRecords([{ ...validRecord, probedAt }]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MeasurementInputError);
      expect((caught as MeasurementInputError).code).toBe('MEASUREMENTS_INVALID');
      expect((caught as Error).message).toBe('Invalid MCP measurement input.');
    }

    expect(() =>
      validateMcpMeasurementFile({
        schemaVersion: '1.0',
        records: [validRecord, { ...validRecord, probedAt: '2026-02-30T00:00:00Z' }],
      }),
    ).toThrow(expect.objectContaining({ code: 'MEASUREMENTS_INVALID' }));
  });

  it('enforces the 1,000 record limit without partial application', () => {
    const records = Array.from({ length: 1001 }, () => validRecord);
    expect(() => validateMcpMeasurementFile({ schemaVersion: '1.0', records })).toThrow(
      expect.objectContaining({ code: 'MEASUREMENTS_TOO_LARGE' }),
    );
    expect(() => validateMcpMeasurementRecords(records)).toThrow(
      expect.objectContaining({ code: 'MEASUREMENTS_TOO_LARGE' }),
    );
  });

  it('maps unknown probe failure codes to unknown', () => {
    expect(toMeasurementFailureCode('timeout')).toBe('timeout');
    expect(toMeasurementFailureCode('raw stack trace')).toBe('unknown');
    expect(toMeasurementFailureCode(undefined)).toBe('unknown');
  });
});

describe('matching, effective tax and scores', () => {
  it('backfills 1 of 4 servers: 4x1800 static -> 8047 + 3x1800 effective, triggers RL-TAX-01 and drops score', () => {
    const servers = fourServers();
    const inv = baseInventory({ mcpServers: servers });
    const record = makeRecord(servers[1]);

    const before = audit(inv);
    expect(before.contextTax.totalEstimatedStartupTokens).toBe(7200);
    expect(before.findings.some((f) => f.ruleId === 'RL-TAX-01')).toBe(false);
    expect(before.score).toMatchObject({ total: 100, grade: 'A' });
    expect(before.score.staticTotal).toBeUndefined();
    expect(before.contextTax.effectiveMcpTokens).toBeUndefined();

    const after = audit(inv, [record]);
    expect(after.contextTax.estimatedMcpTokens).toBe(7200);
    expect(after.contextTax.totalEstimatedStartupTokens).toBe(7200);
    expect(after.contextTax.effectiveMcpTokens).toBe(13447);
    expect(after.contextTax.effectiveTotalStartupTokens).toBe(13447);
    const ms = after.contextTax.mcpMeasurement!;
    expect(ms.coverage).toBe('partial');
    expect(ms).toMatchObject({
      enabledServers: 4,
      measuredServers: 1,
      estimatedServers: 3,
      probeFailedServers: 0,
      unsupportedTransportServers: 0,
      staticMcpTokens: 7200,
      staticTotalStartupTokens: 7200,
      measuredMcpTokens: 8047,
      estimatedUnmeasuredMcpTokens: 5400,
      effectiveMcpTokens: 13447,
      effectiveTotalStartupTokens: 13447,
      deltaMcpTokens: 6247,
      deltaTotalStartupTokens: 6247,
      unmatchedRecords: 0,
      staleRecords: 0,
      ambiguousRecords: 0,
      ignoredDisabledRecords: 0,
    });
    expect(ms.effectivePctOf128k).toBe(10.5);
    expect(ms.effectivePctOf200k).toBe(6.7);
    expect(ms.effectiveCostPer1000TurnsUncachedUsd).toBe(40.34);
    expect(ms.effectiveCostPer1000TurnsCachedUsd).toBe(4.03);

    const f01 = after.findings.find((f) => f.ruleId === 'RL-TAX-01');
    expect(f01).toBeDefined();
    expect(f01!.severity).toBe('warn');
    expect(f01!.message).toContain('13447');
    expect(f01!.evidence).toContain('effectiveTotal=13447');
    expect(f01!.evidence).toContain('effectiveMcp=13447');
    expect(f01!.evidence).toContain('1/4 measured');
    expect(f01!.evidence).toContain('3 est @1800');
    expect(f01!.evidence).toContain('staticMcp=7200');
    expect(f01!.evidence).toContain('delta=6247');
    expect(f01!.estimatedStartupTokensSaved).toBe(5447);

    expect(after.score.total).toBeLessThan(before.score.total);
    expect(after.score.staticTotal).toBe(100);
    expect(after.score.staticGrade).toBe('A');
    expect(after.score.total).toBe(94);
    expect(after.score.grade).toBe('A');

    const measuredDetail = ms.servers.find((s) => s.serverRef === refFor(servers[1]))!;
    expect(measuredDetail).toMatchObject({
      source: 'measured',
      staticTokens: 1800,
      measuredTokens: 8047,
      effectiveTokens: 8047,
      toolCount: 3,
      probedAt: record.probedAt,
      displayPath: '.mcp.json',
    });
    expect(ms.servers.filter((s) => s.source === 'static_no_measurement')).toHaveLength(3);
    expect(ms.servers.map((s) => s.serverRef)).toEqual(
      [...ms.servers.map((s) => s.serverRef)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

  it('reports complete, partial and none coverage deterministically', () => {
    const servers = fourServers();
    const inv = baseInventory({ mcpServers: servers });

    const complete = audit(inv, servers.map((s, i) => makeRecord(s, { schemaTokenEstimate: 500 + i })));
    expect(complete.contextTax.mcpMeasurement?.coverage).toBe('complete');
    expect(complete.contextTax.mcpMeasurement?.measuredServers).toBe(4);
    expect(complete.contextTax.effectiveMcpTokens).toBe(500 + 501 + 502 + 503);
    expect(complete.contextTax.mcpMeasurement?.estimatedUnmeasuredMcpTokens).toBe(0);

    const partial = audit(inv, [makeRecord(servers[0])]);
    expect(partial.contextTax.mcpMeasurement?.coverage).toBe('partial');

    const none = audit(inv, []);
    expect(none.contextTax.mcpMeasurement?.coverage).toBe('none');
    expect(none.contextTax.effectiveMcpTokens).toBe(7200);
    expect(none.contextTax.effectiveTotalStartupTokens).toBe(7200);
    expect(none.score.staticTotal).toBe(100);
    expect(none.score.staticGrade).toBe('A');
    expect(none.score.total).toBe(100);
  });

  it('allows a measured value below 1800 to remove RL-TAX-01 and raise the score', () => {
    const servers = fourServers();
    const inv = baseInventory({
      instructions: [makeInst('Rules.', 1000)],
      mcpServers: servers,
    });
    const baseline = audit(inv);
    expect(baseline.contextTax.totalEstimatedStartupTokens).toBe(8200);
    expect(baseline.findings.some((f) => f.ruleId === 'RL-TAX-01')).toBe(true);
    expect(baseline.score.total).toBe(94);

    const lowered = audit(inv, servers.map((s) => makeRecord(s, { schemaTokenEstimate: 500 })));
    expect(lowered.contextTax.effectiveMcpTokens).toBe(2000);
    expect(lowered.contextTax.effectiveTotalStartupTokens).toBe(3000);
    expect(lowered.contextTax.mcpMeasurement?.deltaMcpTokens).toBe(-5200);
    expect(lowered.contextTax.mcpMeasurement?.deltaTotalStartupTokens).toBe(-5200);
    expect(lowered.findings.some((f) => f.ruleId === 'RL-TAX-01')).toBe(false);
    expect(lowered.score.total).toBe(100);
    expect(lowered.score.staticTotal).toBe(94);
    expect(lowered.score.staticGrade).toBe('A');
  });

  it('handles fallback reasons, duplicates, disabled servers and scope separation', () => {
    const sFailed = makeMcp('failed');
    const sHttp = makeMcp('http', { transport: 'http', urlOriginPath: 'https://example.test/mcp' });
    const sStaleCfg = makeMcp('stale-cfg');
    const sStaleEst = makeMcp('stale-est');
    const sNewest = makeMcp('dup-newest');
    const sAmbig = makeMcp('dup-ambig');
    const sExact = makeMcp('dup-exact');
    const sDisabled = makeMcp('disabled', { enabled: false });
    const sScopeA = makeMcp('same', { scope: 'project', agent: 'claude' });
    const sScopeB = makeMcp('same', { scope: 'global', agent: 'claude', sourceFile: '~/.claude.json' });
    const servers = [sFailed, sHttp, sStaleCfg, sStaleEst, sNewest, sAmbig, sExact, sDisabled, sScopeA, sScopeB];
    const inv = baseInventory({ mcpServers: servers });

    const records: McpMeasurementRecord[] = [
      makeRecord(sFailed, { ok: false, failureCode: 'protocol_error' }),
      makeRecord(sHttp, { transport: 'http', schemaTokenEstimate: 9000 }),
      makeRecord(sStaleCfg, { configHash: 'f'.repeat(64) }),
      makeRecord(sStaleEst, { tokenEstimatorVersion: 'heuristic-v0' }),
      makeRecord(sNewest, { schemaTokenEstimate: 1000, probedAt: '2026-01-01T00:00:00.000Z' }),
      makeRecord(sNewest, { schemaTokenEstimate: 2222, probedAt: '2026-01-02T00:00:00.000Z' }),
      makeRecord(sAmbig, { schemaTokenEstimate: 1000, probedAt: '2026-01-01T00:00:00.000Z' }),
      makeRecord(sAmbig, { schemaTokenEstimate: 2222, probedAt: '2026-01-01T00:00:00.000Z' }),
      makeRecord(sExact, { schemaTokenEstimate: 777 }),
      makeRecord(sExact, { schemaTokenEstimate: 777 }),
      makeRecord(sDisabled, { schemaTokenEstimate: 9999 }),
      makeRecord(sScopeA, { schemaTokenEstimate: 1111 }),
      makeRecord(sScopeB, { schemaTokenEstimate: 2222 }),
      makeRecord({ ...sScopeA, id: shortHash('unmatched') }, { serverRef: 'ffffffffffff' }),
    ];

    const result = audit(inv, records);
    const ms = result.contextTax.mcpMeasurement!;
    expect(ms.enabledServers).toBe(9);
    expect(ms.measuredServers).toBe(4);
    expect(ms.probeFailedServers).toBe(1);
    expect(ms.unsupportedTransportServers).toBe(1);
    expect(ms.unmatchedRecords).toBe(1);
    expect(ms.ignoredDisabledRecords).toBe(1);
    expect(ms.staleRecords).toBe(2);
    expect(ms.ambiguousRecords).toBe(1);

    const byRef = new Map(ms.servers.map((s) => [s.serverRef, s]));
    expect(byRef.get(refFor(sFailed))?.source).toBe('static_probe_failed');
    expect(byRef.get(refFor(sHttp))?.source).toBe('static_unsupported_transport');
    expect(byRef.get(refFor(sStaleCfg))?.source).toBe('static_stale_config');
    expect(byRef.get(refFor(sStaleEst))?.source).toBe('static_stale_estimator');
    expect(byRef.get(refFor(sNewest))).toMatchObject({
      source: 'measured',
      measuredTokens: 2222,
      probedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(byRef.get(refFor(sAmbig))?.source).toBe('static_ambiguous_duplicate');
    expect(byRef.get(refFor(sExact))).toMatchObject({ source: 'measured', measuredTokens: 777 });
    expect(byRef.has(refFor(sDisabled))).toBe(false);
    expect(byRef.get(refFor(sScopeA))).toMatchObject({ source: 'measured', measuredTokens: 1111 });
    expect(byRef.get(refFor(sScopeB))).toMatchObject({ source: 'measured', measuredTokens: 2222 });
    expect(ms.measuredMcpTokens).toBe(2222 + 777 + 1111 + 2222);
    expect(ms.effectiveMcpTokens).toBe(2222 + 777 + 1111 + 2222 + 5 * 1800);
  });

  it('treats missing-time or conflicting duplicate ok records as ambiguous, and failed does not override ok', () => {
    const s = makeMcp('dup');
    const inv = baseInventory({ mcpServers: [s] });
    const base = makeRecord(s);
    const noTimeA = { ...base, schemaTokenEstimate: 100 };
    delete noTimeA.probedAt;
    const noTimeB = { ...base, schemaTokenEstimate: 200 };
    delete noTimeB.probedAt;

    const ambiguous = audit(inv, [noTimeA, noTimeB]);
    expect(ambiguous.contextTax.mcpMeasurement).toMatchObject({
      coverage: 'none',
      measuredServers: 0,
      ambiguousRecords: 1,
    });
    expect(ambiguous.contextTax.mcpMeasurement?.servers[0].source).toBe('static_ambiguous_duplicate');

    const okAndFailed = audit(inv, [
      makeRecord(s, { schemaTokenEstimate: 4444 }),
      makeRecord(s, { ok: false, failureCode: 'timeout' }),
    ]);
    expect(okAndFailed.contextTax.mcpMeasurement).toMatchObject({
      coverage: 'complete',
      measuredServers: 1,
      measuredMcpTokens: 4444,
    });
    expect(okAndFailed.contextTax.mcpMeasurement?.servers[0].source).toBe('measured');

    const failedOnly = audit(inv, [makeRecord(s, { ok: false, failureCode: 'timeout' })]);
    expect(failedOnly.contextTax.mcpMeasurement).toMatchObject({
      coverage: 'none',
      probeFailedServers: 1,
      measuredMcpTokens: 0,
    });
    expect(failedOnly.contextTax.mcpMeasurement?.servers[0].source).toBe('static_probe_failed');
  });

  it('compares probedAt by actual instant across offsets and keeps equal instants ambiguous', () => {
    const sOrder = makeMcp('offset-order');
    const sAmbig = makeMcp('offset-ambiguous');
    const inv = baseInventory({ mcpServers: [sOrder, sAmbig] });
    const records: McpMeasurementRecord[] = [
      makeRecord(sOrder, { schemaTokenEstimate: 111, probedAt: '2026-01-02T10:00:00+08:00' }),
      makeRecord(sOrder, { schemaTokenEstimate: 222, probedAt: '2026-01-02T03:00:00Z' }),
      makeRecord(sAmbig, { schemaTokenEstimate: 333, probedAt: '2026-01-02T03:00:00Z' }),
      makeRecord(sAmbig, { schemaTokenEstimate: 444, probedAt: '2026-01-02T05:00:00+02:00' }),
    ];
    const result = audit(inv, records);
    const ms = result.contextTax.mcpMeasurement!;
    expect(ms.measuredServers).toBe(1);
    expect(ms.ambiguousRecords).toBe(1);
    const byRef = new Map(ms.servers.map((s) => [s.serverRef, s]));
    expect(byRef.get(refFor(sOrder))).toMatchObject({
      source: 'measured',
      measuredTokens: 222,
      probedAt: '2026-01-02T03:00:00Z',
    });
    expect(byRef.get(refFor(sAmbig))?.source).toBe('static_ambiguous_duplicate');
  });

  it('applies custom mcpTokensPerServer only to unmeasured servers', () => {
    const servers = [makeMcp('a'), makeMcp('b'), makeMcp('c')];
    const inv = baseInventory({ mcpServers: servers });
    const result = audit(inv, [makeRecord(servers[0], { schemaTokenEstimate: 500 })], {
      mcpTokensPerServer: 1000,
    });
    expect(result.contextTax.mcpTokensPerServerAssumption).toBe(1000);
    expect(result.contextTax.estimatedMcpTokens).toBe(3000);
    expect(result.contextTax.effectiveMcpTokens).toBe(2500);
    expect(result.contextTax.mcpMeasurement).toMatchObject({
      staticMcpTokens: 3000,
      measuredMcpTokens: 500,
      estimatedUnmeasuredMcpTokens: 2000,
      deltaMcpTokens: -500,
    });
    for (const detail of result.contextTax.mcpMeasurement!.servers) expect(detail.staticTokens).toBe(1000);
  });

  it('updates RL-TAX-04 message/evidence with effective values while keeping count-based trigger and saved', () => {
    const servers = Array.from({ length: 7 }, (_, i) => makeMcp(`s${i}`));
    const inv = baseInventory({ mcpServers: servers });
    const staticReport = audit(inv);
    const staticFinding = staticReport.findings.find((f) => f.ruleId === 'RL-TAX-04')!;
    expect(staticFinding.estimatedStartupTokensSaved).toBe(1800);

    const measured = audit(inv, [makeRecord(servers[0], { schemaTokenEstimate: 9000 })]);
    const finding = measured.findings.find((f) => f.ruleId === 'RL-TAX-04')!;
    expect(finding.severity).toBe('warn');
    expect(finding.estimatedStartupTokensSaved).toBe(1800);
    expect(finding.message).toContain('19800');
    expect(finding.message).toContain('1/7 measured');
    expect(finding.evidence).toContain('effectiveMcp=19800');
    expect(finding.evidence).toContain('staticMcp=12600');
  });
});

describe('outputs, redaction and MCP integration', () => {
  it('keeps no-measurement reports and serialization free of measurement fields', () => {
    const inv = baseInventory({ mcpServers: fourServers() });
    const report = audit(inv);
    const json = JSON.stringify(report);
    expect(json).not.toContain('effectiveMcpTokens');
    expect(json).not.toContain('mcpMeasurement');
    expect(json).not.toContain('staticTotal');
    const terminal = formatTerminalReport(report);
    const markdown = formatMarkdownReport(report);
    const sarif = formatSarifReport(report, { toolVersion: '0.2.1' });
    expect(terminal).not.toContain('static ');
    expect(markdown).not.toContain('Effective MCP');
    expect(sarif).not.toContain('staticScore');
    expect(JSON.parse(sarif).version).toBe('2.1.0');
  });

  it('renders effective values and static baseline in terminal, markdown and SARIF in en and zh-CN', () => {
    const servers = fourServers();
    const inv = baseInventory({ mcpServers: servers });
    const report = audit(inv, [makeRecord(servers[0])]);

    for (const lang of ['en', 'zh-CN'] as const) {
      const r = audit(inv, [makeRecord(servers[0])], { lang });
      const terminal = formatTerminalReport(r, { verbose: true });
      const markdown = formatMarkdownReport(r);
      const sarif = JSON.parse(formatSarifReport(r, { toolVersion: '0.2.1' })) as {
        runs: Array<{ properties: Record<string, unknown> }>;
      };
      expect(terminal).toContain('13447');
      expect(terminal).toContain('1/4');
      expect(terminal).toContain(String(refFor(servers[0])));
      expect(markdown).toContain('13,447');
      expect(sarif.runs[0].properties.staticScore).toBe(100);
      expect(sarif.runs[0].properties.staticGrade).toBe('A');
      expect(sarif.runs[0].properties.contextTax).toMatchObject({
        effectiveTotalStartupTokens: 13447,
        staticTotalStartupTokens: 7200,
        effectiveMcpTokens: 13447,
        staticMcpTokens: 7200,
        coverage: 'partial',
        measuredServers: 1,
        enabledServers: 4,
      });
      if (lang === 'en') {
        expect(terminal).toContain('static 100/A');
        expect(markdown).toContain('Effective MCP');
        expect(markdown).toContain('Coverage');
        expect(markdown).toContain('Static Baseline');
      } else {
        expect(terminal).toContain('静态');
        expect(markdown).toContain('生效 MCP');
      }
    }
    expect(report.contextTax.effectiveTotalStartupTokens).toBe(13447);
  });

  it('lists per-server measurement sources sorted by serverRef in verbose terminal output', () => {
    const servers = [makeMcp('d'), makeMcp('a'), makeMcp('c'), makeMcp('b')];
    const inv = baseInventory({ mcpServers: servers });
    const report = audit(inv, [makeRecord(servers[0], { schemaTokenEstimate: 8047 })]);
    for (const lang of ['en', 'zh-CN'] as const) {
      const r = audit(inv, [makeRecord(servers[0], { schemaTokenEstimate: 8047 })], { lang });
      const terminal = formatTerminalReport(r, { verbose: true });
      const heading = lang === 'zh-CN' ? 'MCP 实测来源' : 'MCP measurement sources';
      const headingIndex = terminal.indexOf(heading);
      expect(headingIndex).toBeGreaterThanOrEqual(0);
      const lines = terminal.slice(headingIndex).split('\n');
      const serverLines = lines.filter((line) => /^  [0-9a-f]{12}  /.test(line));
      expect(serverLines).toHaveLength(4);
      const refs = serverLines.map((line) => line.trim().split(/\s+/)[0]!);
      expect(refs).toEqual([...refs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
      const measuredLine = serverLines.find((line) => line.includes(refFor(servers[0])))!;
      expect(measuredLine).toContain(lang === 'zh-CN' ? '已实测' : 'measured');
      expect(measuredLine).toContain(lang === 'zh-CN' ? '实测=8,047' : 'measured=8,047');
      const otherLine = serverLines.find((line) => line.includes(refFor(servers[1])))!;
      expect(otherLine).toContain(lang === 'zh-CN' ? '无实测' : 'no measurement');
    }
  });

  it('renders effective HTML KPIs and stacked SVG effective MCP with measured/estimated legend in en and zh-CN', () => {
    const servers = fourServers();
    const inv = baseInventory({ mcpServers: servers });
    for (const lang of ['en', 'zh-CN'] as const) {
      const r = audit(inv, [makeRecord(servers[0])], { lang });
      const html = renderHtmlReport(r, { lang, redact: false });
      const svg = renderContextTaxSvg(r.contextTax, lang);
      expect(html).toContain('13,447');
      expect(svg).toContain('13,447');
      expect(svg).toContain('rl-t-hatch-');
      expect(html).toContain('rl-t-hatch-');
      expect(html).not.toContain('NaN');
      expect(html).not.toContain('undefined');
      if (lang === 'en') {
        expect(svg).toContain('MCP Schemas (measured)');
        expect(svg).toContain('MCP Schemas (est. unmeasured, 3)');
        expect(svg).toContain('13,447 effective startup tokens');
        expect(html).toContain('coverage partial (1/4 measured)');
        expect(html).toContain('static 7,200 tok');
        expect(html).toContain('static 100/A');
      } else {
        expect(html).toContain('覆盖率 部分（1/4 已实测）');
        expect(html).toContain('静态 7,200 tok');
        expect(html).toContain('静态 100/A');
        expect(svg).toContain('MCP Schema（实测）');
        expect(svg).toContain('MCP Schema（未测估算 3 个）');
        expect(svg).toContain('13,447 生效启动 tokens');
      }
      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
      expect(scriptMatch).not.toBeNull();
      const hash = createHash('sha256').update(scriptMatch![1]!, 'utf8').digest('base64');
      expect(html).toContain(`script-src 'sha256-${hash}'`);
      expect(html).not.toContain("script-src 'sha256-${REPORT_SCRIPT_CSP_HASH}'");
    }
  });

  it('redactReport preserves measurement fields and redacts server displayPath', () => {
    const servers = [makeMcp('a', { sourceFile: '/Users/alice/secret-project/.mcp.json' })];
    const inv = baseInventory({
      projectRoot: '/Users/alice/secret-project',
      mcpServers: servers,
    });
    const report = audit(inv, [makeRecord(servers[0], { schemaTokenEstimate: 9000 })]);
    const redacted = redactReport(report, {
      redactProjectRoot: true,
      redactHomeDir: false,
      homeDir: null,
      outputDir: null,
      projectRoot: '/Users/alice/secret-project',
      extraPaths: [],
      agentDirs: [],
      secretValues: [],
    });
    expect(redacted.score.staticTotal).toBe(report.score.staticTotal);
    expect(redacted.score.staticGrade).toBe(report.score.staticGrade);
    expect(redacted.contextTax.effectiveMcpTokens).toBe(report.contextTax.effectiveMcpTokens);
    expect(redacted.contextTax.mcpMeasurement).toBeDefined();
    expect(redacted.contextTax.mcpMeasurement!.servers).toHaveLength(1);
    expect(redacted.contextTax.mcpMeasurement!.servers[0].displayPath).not.toContain('alice');
    expect(redacted.contextTax.mcpMeasurement!.servers[0].serverRef).toBe(refFor(servers[0]));
    expect(redacted.contextTax.mcpMeasurement!.servers[0].measuredTokens).toBe(9000);
    expect(JSON.stringify(redacted)).not.toContain('alice');
  });

  it('preserves measurement fields through 18 KiB compaction and 300 B fallback', () => {
    const servers = fourServers();
    const inv = baseInventory({ mcpServers: servers });
    const report = audit(inv, [makeRecord(servers[0])]);
    const payload = {
      findings: Array.from({ length: 200 }, (_, i) => ({ id: `f${i}`, pad: 'x'.repeat(80) })),
      score: report.score,
      contextTax: report.contextTax,
    };
    const compact = JSON.parse(compactToolPayload(payload)) as typeof payload;
    expect(compact.truncated).toBe(true);
    expect(compact.score.staticTotal).toBe(report.score.staticTotal);
    expect(compact.score.staticGrade).toBe(report.score.staticGrade);
    expect(compact.contextTax.effectiveMcpTokens).toBe(13447);
    expect(compact.contextTax.effectiveTotalStartupTokens).toBe(13447);
    expect(compact.contextTax.mcpMeasurement).toMatchObject({
      coverage: 'partial',
      measuredServers: 1,
      enabledServers: 4,
      staticMcpTokens: 7200,
      effectiveMcpTokens: 13447,
    });

    const tiny = JSON.parse(compactToolPayload(payload, 300)) as {
      score: { staticTotal: number; staticGrade: string };
      contextTax: {
        effectiveMcpTokens: number;
        effectiveTotalStartupTokens: number;
        mcpMeasurement: { coverage: string; servers: unknown[]; staticMcpTokens: number };
      };
    };
    expect(JSON.stringify(tiny).length).toBeLessThanOrEqual(300);
    expect(tiny.score.staticTotal).toBe(100);
    expect(tiny.score.staticGrade).toBe('A');
    expect(tiny.contextTax.effectiveMcpTokens).toBe(13447);
    expect(tiny.contextTax.effectiveTotalStartupTokens).toBe(13447);
    expect(tiny.contextTax.mcpMeasurement.coverage).toBe('partial');
    expect(tiny.contextTax.mcpMeasurement.staticMcpTokens).toBe(7200);
    expect(tiny.contextTax.mcpMeasurement.servers).toBeUndefined();
  });

  it('keeps every mcpMeasurement.servers entry through normal 18 KiB compaction', () => {
    const servers = Array.from({ length: 50 }, (_, i) => makeMcp(`server-${i}`));
    const inv = baseInventory({ mcpServers: servers });
    const report = audit(inv, [makeRecord(servers[0])]);
    const fullServers = report.contextTax.mcpMeasurement!.servers;
    const payload = {
      findings: Array.from({ length: 200 }, (_, i) => ({ id: `f${i}`, pad: 'x'.repeat(80) })),
      score: report.score,
      contextTax: report.contextTax,
    };
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeGreaterThan(18 * 1024);

    const out = compactToolPayload(payload);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(18 * 1024);
    const compact = JSON.parse(out) as {
      truncated?: boolean;
      findings?: unknown[];
      contextTax: {
        mcpMeasurement: {
          enabledServers: number;
          servers: Array<{ serverRef: string }>;
        };
      };
    };
    expect(compact.truncated).toBe(true);
    expect(compact.findings!.length).toBeLessThan(200);
    expect(compact.contextTax.mcpMeasurement.enabledServers).toBe(50);
    expect(compact.contextTax.mcpMeasurement.servers).toEqual(fullServers);
    expect(compact.contextTax.mcpMeasurement.servers).toHaveLength(50);
  });

  it('uses fallback instead of slicing servers when servers alone exceed 18 KiB', () => {
    const servers = Array.from({ length: 150 }, (_, i) => makeMcp(`big-${i}`));
    const inv = baseInventory({ mcpServers: servers });
    const report = audit(inv, [makeRecord(servers[0])]);
    const fullServers = report.contextTax.mcpMeasurement!.servers;
    expect(Buffer.byteLength(JSON.stringify(fullServers), 'utf8')).toBeGreaterThan(18 * 1024);
    const payload = {
      findings: [],
      score: report.score,
      contextTax: report.contextTax,
    };

    const out = compactToolPayload(payload);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(18 * 1024);
    const compact = JSON.parse(out) as {
      truncated?: boolean;
      note?: string;
      score: { total: number; staticTotal: number; staticGrade: string };
      contextTax: {
        effectiveMcpTokens: number;
        effectiveTotalStartupTokens: number;
        mcpMeasurement: {
          coverage: string;
          enabledServers: number;
          measuredServers: number;
          staticMcpTokens: number;
          staticTotalStartupTokens: number;
          effectiveMcpTokens: number;
          effectiveTotalStartupTokens: number;
          servers: unknown[];
        };
      };
    };
    expect(compact.truncated).toBe(true);
    expect(compact.note).toContain('18 KiB');
    expect(compact.contextTax.mcpMeasurement.servers).toEqual([]);
    expect(compact.score.total).toBe(report.score.total);
    expect(compact.score.staticTotal).toBe(report.score.staticTotal);
    expect(compact.score.staticGrade).toBe(report.score.staticGrade);
    expect(compact.score.staticTotal).toBeDefined();
    expect(compact.score.staticGrade).toBeDefined();
    expect(compact.contextTax.effectiveMcpTokens).toBe(8047 + 149 * 1800);
    expect(compact.contextTax.effectiveTotalStartupTokens).toBe(8047 + 149 * 1800);
    expect(compact.contextTax.mcpMeasurement).toMatchObject({
      coverage: 'partial',
      enabledServers: 150,
      measuredServers: 1,
      staticMcpTokens: 150 * 1800,
      staticTotalStartupTokens: 150 * 1800,
      effectiveMcpTokens: 8047 + 149 * 1800,
      effectiveTotalStartupTokens: 8047 + 149 * 1800,
    });
  });

  it('preserves incomplete-scan lower bounds alongside measurements through 18 KiB and 300 B compaction', () => {
    const servers = fourServers();
    const inv = baseInventory({ mcpServers: servers, scanTruncated: true });
    const report = audit(inv, [makeRecord(servers[0])]);
    expect(report.scanMeta.scanTruncated).toBe(true);
    expect(report.score.lowerBound).toBe(true);
    expect(report.score.incomplete).toBe(true);
    expect(report.score.staticTotal).toBeDefined();
    expect(report.score.staticGrade).toBeDefined();
    const payload = {
      summary: report.summary,
      score: report.score,
      contextTax: report.contextTax,
      scanMeta: report.scanMeta,
      findings: Array.from({ length: 200 }, (_, i) => ({ id: `f${i}`, pad: 'x'.repeat(80) })),
      incompleteScan: true,
      scoreLowerBound: true,
      scoreIncomplete: true,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
    };
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeGreaterThan(18 * 1024);

    const compactOut = compactToolPayload(payload);
    expect(Buffer.byteLength(compactOut, 'utf8')).toBeLessThanOrEqual(18 * 1024);
    const compact = JSON.parse(compactOut) as {
      truncated?: boolean;
      findings?: unknown[];
      incompleteScan?: boolean;
      scoreLowerBound?: boolean;
      scoreIncomplete?: boolean;
      uniqueSkillsLowerBound?: boolean;
      uniqueSkillsIncomplete?: boolean;
      scanMeta: { scanTruncated: boolean };
      summary: { uniqueSkillsLowerBound?: boolean; uniqueSkillsIncomplete?: boolean };
      score: { lowerBound?: boolean; incomplete?: boolean; staticTotal?: number; staticGrade?: string };
      contextTax: {
        effectiveMcpTokens: number;
        effectiveTotalStartupTokens: number;
        mcpMeasurement: {
          coverage: string;
          servers: Array<{ serverRef: string }>;
          staticMcpTokens: number;
        };
      };
    };
    expect(compact.truncated).toBe(true);
    expect(compact.findings!.length).toBeLessThan(200);
    expect(compact.incompleteScan).toBe(true);
    expect(compact.scoreLowerBound).toBe(true);
    expect(compact.scoreIncomplete).toBe(true);
    expect(compact.uniqueSkillsLowerBound).toBe(true);
    expect(compact.uniqueSkillsIncomplete).toBe(true);
    expect(compact.scanMeta.scanTruncated).toBe(true);
    expect(compact.summary.uniqueSkillsLowerBound).toBe(true);
    expect(compact.summary.uniqueSkillsIncomplete).toBe(true);
    expect(compact.score.lowerBound).toBe(true);
    expect(compact.score.incomplete).toBe(true);
    expect(compact.score.staticTotal).toBe(report.score.staticTotal);
    expect(compact.score.staticGrade).toBe(report.score.staticGrade);
    expect(compact.contextTax.effectiveMcpTokens).toBe(13447);
    expect(compact.contextTax.effectiveTotalStartupTokens).toBe(13447);
    expect(compact.contextTax.mcpMeasurement.coverage).toBe('partial');
    expect(compact.contextTax.mcpMeasurement.staticMcpTokens).toBe(7200);
    expect(compact.contextTax.mcpMeasurement.servers).toEqual(
      report.contextTax.mcpMeasurement!.servers,
    );

    const tinyOut = compactToolPayload(payload, 300);
    expect(Buffer.byteLength(tinyOut, 'utf8')).toBeLessThanOrEqual(300);
    const tiny = JSON.parse(tinyOut) as {
      truncated?: boolean;
      incompleteScan?: boolean;
      scoreLowerBound?: boolean;
      scoreIncomplete?: boolean;
      score: { staticTotal?: number; staticGrade?: string };
      contextTax: {
        effectiveMcpTokens?: number;
        effectiveTotalStartupTokens?: number;
        mcpMeasurement: { coverage?: string; staticMcpTokens?: number; servers?: unknown };
      };
    };
    expect(tiny.truncated).toBe(true);
    // Incomplete-scan lower-bound markers must survive even when low-priority
    // measurement fields are trimmed to meet the byte budget.
    expect(tiny.incompleteScan).toBe(true);
    expect(tiny.scoreLowerBound).toBe(true);
    expect(tiny.score.staticTotal).toBe(report.score.staticTotal);
    expect(tiny.score.staticGrade).toBe(report.score.staticGrade);
    expect(tiny.contextTax.mcpMeasurement.coverage).toBe('partial');
    expect(tiny.contextTax.mcpMeasurement.servers).toBeUndefined();
  });

  it('keeps incomplete-scan markers in the 18 KiB full fallback alongside measurement baseline', () => {
    const servers = Array.from({ length: 150 }, (_, i) => makeMcp(`trunc-big-${i}`));
    const inv = baseInventory({ mcpServers: servers, scanTruncated: true });
    const report = audit(inv, [makeRecord(servers[0])]);
    const payload = {
      summary: report.summary,
      score: report.score,
      contextTax: report.contextTax,
      scanMeta: report.scanMeta,
      findings: [],
      incompleteScan: true,
      scoreLowerBound: true,
      scoreIncomplete: true,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
    };
    const out = compactToolPayload(payload);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(18 * 1024);
    const compact = JSON.parse(out) as {
      truncated?: boolean;
      note?: string;
      incompleteScan?: boolean;
      scoreLowerBound?: boolean;
      scoreIncomplete?: boolean;
      uniqueSkillsLowerBound?: boolean;
      uniqueSkillsIncomplete?: boolean;
      scanMeta?: { scanTruncated: boolean };
      score?: { lowerBound?: boolean; incomplete?: boolean; staticTotal?: number; staticGrade?: string };
      contextTax?: {
        effectiveMcpTokens: number;
        effectiveTotalStartupTokens: number;
        mcpMeasurement: {
          coverage: string;
          staticTotalStartupTokens: number;
          effectiveTotalStartupTokens: number;
          servers: unknown[];
        };
      };
    };
    expect(compact.truncated).toBe(true);
    expect(compact.incompleteScan).toBe(true);
    expect(compact.scoreLowerBound).toBe(true);
    expect(compact.scoreIncomplete).toBe(true);
    expect(compact.uniqueSkillsLowerBound).toBe(true);
    expect(compact.uniqueSkillsIncomplete).toBe(true);
    expect(compact.scanMeta?.scanTruncated).toBe(true);
    expect(compact.score?.lowerBound).toBe(true);
    expect(compact.score?.incomplete).toBe(true);
    expect(compact.score?.staticTotal).toBe(report.score.staticTotal);
    expect(compact.score?.staticGrade).toBe(report.score.staticGrade);
    expect(compact.contextTax?.mcpMeasurement.servers).toEqual([]);
    expect(compact.contextTax?.mcpMeasurement.coverage).toBe('partial');
    expect(compact.contextTax?.mcpMeasurement.staticTotalStartupTokens).toBe(150 * 1800);
    expect(compact.contextTax?.effectiveMcpTokens).toBe(8047 + 149 * 1800);
    expect(compact.contextTax?.effectiveTotalStartupTokens).toBe(8047 + 149 * 1800);
  });

  it('MCP tools accept measurements and return effective fields; invalid input does not audit', () => {
    const runtime = createRiglintMcpRuntime({
      cwd: '/workspace/demo',
      homeDir: '/home/test',
      env: { HOME: '/home/test' },
    });
    const defs = runtime.tools.filter((t) => t.name === 'riglint_audit' || t.name === 'riglint_context_tax');
    for (const def of defs) {
      const props = def.inputSchema.properties as Record<string, unknown>;
      const measurements = props.measurements as {
        type: string;
        items: {
          additionalProperties: boolean;
          properties: { probedAt: { format?: string; pattern?: string; maxLength?: number } };
        };
      };
      expect(measurements.type).toBe('array');
      expect(measurements.items.additionalProperties).toBe(false);
      expect(def.inputSchema.additionalProperties).toBe(false);
      expect(measurements.items.properties.probedAt.format).toBe('date-time');
      expect(measurements.items.properties.probedAt.maxLength).toBe(64);
      const pattern = new RegExp(measurements.items.properties.probedAt.pattern!);
      expect(pattern.test('2026-01-02T03:04:05.000Z')).toBe(true);
      expect(pattern.test('2026-01-02T03:04:05+08:00')).toBe(true);
      expect(pattern.test('2026-01-02T03:04:05Z')).toBe(true);
      expect(pattern.test('Jan 1 2020')).toBe(false);
      expect(pattern.test('2026-01-02 03:04:05')).toBe(false);
      expect(pattern.test('2026-01-02T03:04:05')).toBe(false);
    }
    const invalid = runtime.callTool('riglint_audit', {
      measurements: [{ serverRef: 'bad', extra: 'SECRET_VALUE' }],
    });
    expect(invalid.isError).toBe(true);
    const text = invalid.content.map((c) => c.text).join('\n');
    expect(text).toContain('MEASUREMENTS_INVALID');
    expect(text).not.toContain('SECRET_VALUE');
  });

  it('MCP tools accept legal probedAt forms and reject invalid timestamps before auditing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'riglint-mcp-probedat-'));
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Fixture\n\nKeep it simple.\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { demo: { command: '/usr/bin/node', args: ['server.js'] } } }),
      'utf8',
    );
    try {
      const id = shortHash('project:claude:.mcp.json:demo');
      const record = {
        serverRef: shortHash(`mcp:${id}`),
        configHash: sha256Hex(JSON.stringify({ cmd: '/usr/bin/node', args: ['server.js'], urlOriginPath: null })),
        transport: 'stdio',
        ok: true,
        toolCount: 2,
        schemaTokenEstimate: 4321,
        tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      };
      const runtime = createRiglintMcpRuntime({ cwd: dir, homeDir: home, env: { HOME: home } });
      for (const probedAt of ['2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05+08:00', '2026-01-02T03:04:05Z']) {
        const res = runtime.callTool('riglint_context_tax', {
          targetDir: dir,
          projectOnly: true,
          deterministic: true,
          measurements: [{ ...record, probedAt }],
        });
        expect(res.isError).not.toBe(true);
        const payload = JSON.parse(res.content[0].text) as {
          contextTax: {
            effectiveMcpTokens: number;
            mcpMeasurement: { servers: Array<{ probedAt?: string; source: string }> };
          };
        };
        expect(payload.contextTax.effectiveMcpTokens).toBe(4321);
        expect(payload.contextTax.mcpMeasurement.servers[0]).toMatchObject({
          source: 'measured',
          probedAt,
        });
      }
      const invalidProbedAt = [
        '1',
        'Jan 1 2020',
        '2026-01-02 03:04:05',
        '2026-01-02T03:04:05',
        '2026-02-30T00:00:00Z',
        '2026-13-01T00:00:00Z',
        '2026-01-01T24:00:00Z',
        '2026-01-01T00:00:00+24:00',
        '2026-01-02',
        `2026-01-02T03:04:05.000Z${' '.repeat(50)}`,
      ];
      for (const probedAt of invalidProbedAt) {
        const res = runtime.callTool('riglint_audit', {
          targetDir: dir,
          projectOnly: true,
          deterministic: true,
          measurements: [{ ...record, probedAt }],
        });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toBe('MEASUREMENTS_INVALID: Invalid MCP measurement input.');
        expect(res.content[0].text).not.toContain(probedAt);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps trace baseline fingerprint independent of measurements', () => {
    const inv = baseInventory({ mcpServers: fourServers() });
    const before = computeBaselineFingerprint(inv);
    const reportWithMeasurements = audit(inv, [makeRecord(inv.mcpServers[0])]);
    expect(reportWithMeasurements.contextTax.effectiveTotalStartupTokens).toBe(13447);
    expect(computeBaselineFingerprint(inv)).toBe(before);
  });
});
