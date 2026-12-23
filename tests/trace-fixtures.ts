// Synthetic, redacted trace fixtures for Track C tests. No real trace data or
// paths are used: refs are 12-char hex placeholders and paths are fixed tokens.

import { auditInventory } from '../src/analyze/index.js';
import { getPresetInventory } from '../src/presets/index.js';
import type { RigLintReport } from '../src/types/report.js';
import type {
  DroppedEventCounts,
  RigLintTraceReport,
  RigRuntimeReport,
  RuntimeFinding,
  TraceDropReason,
} from '../src/types/runtime.js';

export const ALL_DROP_REASONS: TraceDropReason[] = [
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

export function makeBaseline(): RigLintReport {
  return auditInventory(getPresetInventory('clean-reference'), {
    lang: 'en',
    generatedAt: null,
    toolVersion: '0.2.0',
  });
}

export function makeDroppedCounts(partial: Partial<Record<TraceDropReason, number>> = {}): DroppedEventCounts {
  const byReason = {} as Record<TraceDropReason, number>;
  let total = 0;
  for (const reason of ALL_DROP_REASONS) {
    const value = partial[reason] ?? 0;
    byReason[reason] = value;
    total += value;
  }
  return { total, byReason };
}

export function makeRuntimeFinding(overrides: Partial<RuntimeFinding> = {}): RuntimeFinding {
  return {
    id: 'a1b2c3d4e5f6',
    ruleId: 'RL-RUN-01',
    pillar: 'sync-structure',
    severity: 'warn',
    title: 'Runtime event references an unknown baseline entity',
    message: 'A runtime event references an instruction, skill, or MCP server ID not present in the static baseline.',
    locations: [],
    suggestion: 'Regenerate the baseline manifest for this project.',
    estimatedStartupTokensSaved: 0,
    estimatedOnDemandTokensSaved: 0,
    ...overrides,
  };
}

export function makeRuntime(overrides: Partial<RigRuntimeReport> = {}): RigRuntimeReport {
  const droppedEvents = makeDroppedCounts({ invalid_json: 2, line_too_long: 1, unknown_field: 3 });
  const runtime: RigRuntimeReport = {
    schemaVersion: '1.0',
    traceMeta: {
      schemaVersion: '1.0',
      baselineFingerprint: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      tokenEstimatorVersion: 'heuristic-v1',
      baselineStatus: 'matched',
      truncated: false,
      stopReason: 'eof',
      deterministic: true,
      inputBytes: 4096,
      physicalLines: 120,
      linesProcessed: 118,
      acceptedEvents: 110,
      totalSessions: 2,
      completeSessions: 1,
      incompleteSessions: 1,
      baselineMismatchSessions: 0,
    },
    sessions: [
      {
        sessionRef: 'sessaaaaaaaa',
        agent: 'claude',
        baselineStatus: 'matched',
        complete: true,
        endStatus: 'ok',
        eventCount: 60,
        instructionLoads: 4,
        skillActivations: 3,
        mcpStarts: 2,
        mcpCalls: 7,
        runtimeStartupTokens: 12000,
        loadedInstructionTokens: 8000,
        tokenEstimatorVersion: 'heuristic-v1',
      },
      {
        sessionRef: 'sessbbbbbbbb',
        agent: 'codex',
        baselineStatus: 'mismatch',
        complete: false,
        endStatus: 'aborted',
        eventCount: 50,
        instructionLoads: 3,
        skillActivations: 2,
        mcpStarts: 1,
        mcpCalls: 2,
        runtimeStartupTokens: null,
        loadedInstructionTokens: 6000,
        tokenEstimatorVersion: 'heuristic-v1',
      },
    ],
    eventCounts: {
      session_start: 2,
      instruction_loaded: 7,
      skill_activated: 5,
      mcp_started: 3,
      mcp_called: 9,
      session_end: 1,
      total: 110,
    },
    coverage: {
      incomplete: true,
      completeSessions: 1,
      incompleteSessions: 1,
      matchedSessions: 1,
      mismatchSessions: 1,
      sessionsWithStartupTokens: 1,
      incompleteTurnGroups: 1,
      unmappedSkillActivations: 1,
      rulesEvaluated: ['RL-RUN-01', 'RL-RUN-02', 'RL-RUN-03', 'RL-RUN-04', 'RL-RUN-05', 'RL-RUN-06'],
    },
    tokenComparison: [
      {
        sessionRef: 'sessaaaaaaaa',
        status: 'compared',
        severity: 'warn',
        staticStartupTokens: 10000,
        runtimeStartupTokens: 12000,
        deltaAbs: 2000,
        deltaRel: 0.2,
        baselineEstimatorVersion: 'heuristic-v1',
        traceEstimatorVersion: 'heuristic-v1',
      },
      {
        sessionRef: 'sessbbbbbbbb',
        status: 'skipped_baseline_mismatch',
        severity: 'skipped',
        staticStartupTokens: 9000,
        runtimeStartupTokens: null,
        deltaAbs: null,
        deltaRel: null,
        baselineEstimatorVersion: 'heuristic-v1',
        traceEstimatorVersion: 'heuristic-v1',
      },
    ],
    skillActivations: [
      {
        skillRef: 'sklaaaaaaaa',
        displayPath: null,
        activations: 4,
        sessions: 2,
        turns: 3,
        modes: { startup: 1, trigger: 2, explicit: 1 },
        unknown: false,
      },
      {
        skillRef: 'sklbbbbbbbb',
        displayPath: null,
        activations: 1,
        sessions: 1,
        turns: 1,
        modes: { startup: 0, trigger: 1, explicit: 0 },
        unknown: true,
      },
    ],
    mcpStats: [
      {
        serverRef: 'mcpaaaaaaaa',
        displayPath: null,
        enabled: true,
        starts: 2,
        startFailures: 0,
        calls: 7,
        callFailures: 1,
        maxStartDurationMs: 320,
        maxCallDurationMs: 850,
        sessions: 2,
        unknown: false,
      },
      {
        serverRef: 'mcpbbbbbbbb',
        displayPath: null,
        enabled: null,
        starts: 0,
        startFailures: 0,
        calls: 0,
        callFailures: 0,
        maxStartDurationMs: null,
        maxCallDurationMs: null,
        sessions: 0,
        unknown: true,
      },
    ],
    unknownReferences: [
      { kind: 'skill', refHash: 'unkaaaaaaaa', count: 2, sessions: 1 },
      { kind: 'mcp', refHash: 'unkbbbbbbbb', count: 1, sessions: 1 },
    ],
    droppedEvents,
    findings: [
      makeRuntimeFinding({
        id: 'aaaaaaaaaaaa',
        ruleId: 'RL-RUN-01',
        severity: 'warn',
      }),
      makeRuntimeFinding({
        id: 'bbbbbbbbbbbb',
        ruleId: 'RL-RUN-03',
        severity: 'error',
        pillar: 'sync-structure',
        title: 'MCP server failed at runtime',
        message: 'An MCP server failed to start or failed during a tool call in a traced session.',
        suggestion: 'Inspect the MCP server configuration and logs locally.',
      }),
      makeRuntimeFinding({
        id: 'cccccccccccc',
        ruleId: 'RL-RUN-05',
        severity: 'info',
        pillar: 'rule-hygiene',
        title: 'Enabled MCP server was never used in complete sessions',
        message: 'An enabled MCP server had no start or call event across complete matched sessions.',
        suggestion: 'Disable unused MCP servers.',
      }),
    ],
    diagnostics: [
      { code: 'baseline_mismatch', sessionRef: 'sessbbbbbbbb' },
      { code: 'token_estimator_mismatch' },
    ],
  };
  return { ...runtime, ...overrides };
}

export function makeTraceReport(overrides: {
  baseline?: RigLintReport;
  runtime?: Partial<RigRuntimeReport>;
  redacted?: boolean;
} = {}): RigLintTraceReport {
  const baseline = overrides.baseline ?? makeBaseline();
  const runtime = makeRuntime(overrides.runtime);
  return {
    schemaVersion: '1.0',
    toolVersion: '0.2.0',
    redacted: overrides.redacted ?? true,
    baseline,
    runtime,
    scanMeta: { ...baseline.scanMeta, traceTruncated: runtime.traceMeta.truncated },
  };
}

/** A report whose runtime arrays are all empty (compaction fallback input). */
export function makeEmptyRuntimeReport(): RigLintTraceReport {
  return makeTraceReport({
    runtime: {
      sessions: [],
      eventCounts: {
        session_start: 0,
        instruction_loaded: 0,
        skill_activated: 0,
        mcp_started: 0,
        mcp_called: 0,
        session_end: 0,
        total: 0,
      },
      coverage: {
        incomplete: false,
        completeSessions: 0,
        incompleteSessions: 0,
        matchedSessions: 0,
        mismatchSessions: 0,
        sessionsWithStartupTokens: 0,
        incompleteTurnGroups: 0,
        unmappedSkillActivations: 0,
        rulesEvaluated: [],
      },
      tokenComparison: [],
      skillActivations: [],
      mcpStats: [],
      unknownReferences: [],
      droppedEvents: makeDroppedCounts(),
      findings: [],
      diagnostics: [],
    },
  });
}

/** Build an oversized trace envelope for compaction tests. */
export function makeLargeTraceReport(): RigLintTraceReport {
  const findings = Array.from({ length: 200 }, (_, i) =>
    makeRuntimeFinding({
      id: `f${i.toString(16).padStart(11, '0')}`,
      message: `Synthetic runtime finding number ${i} with enough text to force compaction ${'x'.repeat(120)}`,
      evidence: `evidence-${i}-${'y'.repeat(80)}`,
    }),
  );
  const sessions = Array.from({ length: 80 }, (_, i) => ({
    sessionRef: `sess${String(i).padStart(8, 'a')}`.slice(0, 12),
    agent: 'claude' as const,
    baselineStatus: 'matched' as const,
    complete: true,
    endStatus: 'ok' as const,
    eventCount: 100,
    instructionLoads: 4,
    skillActivations: 3,
    mcpStarts: 2,
    mcpCalls: 9,
    runtimeStartupTokens: 12000,
    loadedInstructionTokens: 8000,
    tokenEstimatorVersion: 'heuristic-v1',
  }));
  return makeTraceReport({
    runtime: { findings, sessions },
  });
}
