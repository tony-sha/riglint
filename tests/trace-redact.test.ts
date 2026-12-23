import { describe, expect, it } from 'vitest';
import type { RigLintReport } from '../src/types/report.js';
import type {
  RigLintTraceReport,
  RigRuntimeReport,
  RuntimeFinding,
  TraceDropReason,
} from '../src/types/runtime.js';
import type { RedactOptions } from '../src/types/options.js';
import { redactTraceReport } from '../src/trace/redact.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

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

function zeroDrops(): Record<TraceDropReason, number> {
  const byReason = {} as Record<TraceDropReason, number>;
  for (const reason of DROP_REASONS) byReason[reason] = 0;
  return byReason;
}

function makeBaseline(): RigLintReport {
  return {
    schemaVersion: '1.0',
    toolVersion: '0.2.0',
    generatedAt: null,
    redacted: false,
    locale: 'zh-CN',
    mode: 'full',
    summary: {
      instructionFiles: 1,
      skills: 1,
      uniqueSkills: 1,
      mcpServers: 1,
      enabledMcpServers: 1,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
      errors: 0,
      warnings: 1,
      infos: 0,
    },
    score: {
      total: 100,
      grade: 'A',
      lowerBound: true,
      incomplete: true,
      pillars: {
        'context-budget': { score: 25, max: 25, deductions: 0 },
        'trigger-clarity': { score: 25, max: 25, deductions: 0 },
        'rule-hygiene': { score: 25, max: 25, deductions: 0 },
        'sync-structure': { score: 25, max: 25, deductions: 0 },
      },
    },
    contextTax: {
      globalInstructionsTokens: 0,
      projectInstructionsTokens: 0,
      skillMetadataTokens: 0,
      measuredStartupTokens: 0,
      estimatedMcpTokens: 0,
      enabledMcpCount: 0,
      disabledMcpCount: 0,
      totalEstimatedStartupTokens: 0,
      conditionalTokens: 0,
      onDemandSkillBodyTokens: 0,
      pctOf128k: 0,
      pctOf200k: 0,
      estCostPer1000TurnsUncachedUsd: 0,
      estCostPer1000TurnsCachedUsd: 0,
      mcpTokensPerServerAssumption: 1800,
    },
    findings: [
      {
        id: 'a1b2c3d4e5f6',
        ruleId: 'RL-TAX-02',
        pillar: 'context-budget',
        severity: 'warn',
        title: 'Title /Users/alice/title and /opt/customhome/title',
        message: 'See /Users/alice/project/CLAUDE.md and /opt/customhome/message',
        locations: [
          { path: '/Users/alice/project/CLAUDE.md', line: 1, endLine: 2 },
          { path: '/opt/customhome/baseline/AGENTS.md', line: 3 },
          { path: '/srv/alice/baseline/AGENTS.md' },
        ],
        evidence: 'Evidence /Users/alice/evidence',
        suggestion: 'Suggestion /Users/alice/suggestion',
        estimatedStartupTokensSaved: 10,
        estimatedOnDemandTokensSaved: 20,
        aggregation: {
          total: 6,
          samples: ['/Users/alice/agg/a.md', '/opt/customhome/agg/b.md'],
          omitted: 4,
        },
      },
    ],
    collisions: [
      {
        skillA: '/Users/alice/skills/a',
        skillB: '/opt/customhome/skills/b',
        score: 0.5,
        sharedTerms: ['/Users/alice/term', '/opt/customhome/term'],
        sharedPhrases: ['/srv/alice/phrase'],
        severity: 'warn',
        suggestion: 'Collision /Users/alice/sugg',
      },
    ],
    driftMatrix: [
      {
        skillName: '/Users/alice/skill',
        scope: 'project',
        status: 'synced',
        agents: {
          claude: {
            status: 'synced',
            hashShort: 'abcdef012345',
            bytes: 10,
            path: '/opt/customhome/agent/path',
          },
        },
        differingFiles: ['/Users/alice/diff', '/opt/customhome/diff'],
      },
    ],
    dietPlan: [
      {
        rank: 1,
        ruleId: 'RL-TAX-02',
        title: 'Plan /Users/alice/plan',
        action: 'Action /opt/customhome/action',
        startupTokensSaved: 5,
        onDemandTokensSaved: 0,
        severity: 'warn',
        targetPaths: ['/Users/alice/plan', '/opt/customhome/plan'],
      },
    ],
    scanMeta: {
      scanTruncated: true,
      skippedSymlinkEscapes: 2,
      skippedTooLarge: ['/Users/alice/big.md', '/opt/customhome/big2.md', '/srv/alice/big3.md'],
    },
  };
}

function makeRuntimeFinding(): RuntimeFinding {
  return {
    id: 'abcdef012345',
    ruleId: 'RL-RUN-03',
    pillar: 'sync-structure',
    severity: 'warn',
    title: 'Runtime title /Users/alice/should-stay',
    message: 'Runtime message /opt/customhome/should-stay',
    locations: [
      { path: '/Users/alice/project/.mcp.json', line: 4, endLine: 5 },
      { path: '/opt/customhome/project/.mcp.json', line: 6 },
      { path: '/srv/alice/secret/.mcp.json' },
      { path: 'runtime://trace' },
    ],
    evidence: 'Runtime evidence /Users/alice/should-stay',
    suggestion: 'Runtime suggestion /opt/customhome/should-stay',
    estimatedStartupTokensSaved: 0,
    estimatedOnDemandTokensSaved: 0,
  };
}

function makeRuntime(): RigRuntimeReport {
  return {
    schemaVersion: '1.0',
    traceMeta: {
      schemaVersion: '1.0',
      baselineFingerprint: 'a'.repeat(64),
      tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      baselineStatus: 'matched',
      truncated: false,
      stopReason: 'eof',
      deterministic: true,
      inputBytes: 100,
      physicalLines: 3,
      linesProcessed: 3,
      acceptedEvents: 2,
      totalSessions: 1,
      completeSessions: 1,
      incompleteSessions: 0,
      baselineMismatchSessions: 0,
    },
    sessions: [
      {
        sessionRef: '0123456789ab',
        agent: 'claude',
        baselineStatus: 'matched',
        complete: true,
        endStatus: 'ok',
        eventCount: 2,
        instructionLoads: 0,
        skillActivations: 1,
        mcpStarts: 1,
        mcpCalls: 0,
        runtimeStartupTokens: 500,
        loadedInstructionTokens: 0,
        tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      },
    ],
    eventCounts: {
      session_start: 1,
      instruction_loaded: 0,
      skill_activated: 1,
      mcp_started: 1,
      mcp_called: 0,
      session_end: 1,
      total: 4,
    },
    coverage: {
      incomplete: false,
      completeSessions: 1,
      incompleteSessions: 0,
      matchedSessions: 1,
      mismatchSessions: 0,
      sessionsWithStartupTokens: 1,
      incompleteTurnGroups: 0,
      unmappedSkillActivations: 0,
      rulesEvaluated: ['RL-RUN-03', 'RL-RUN-04'],
    },
    tokenComparison: [
      {
        sessionRef: '0123456789ab',
        status: 'compared',
        severity: 'ok',
        staticStartupTokens: 500,
        runtimeStartupTokens: 500,
        deltaAbs: 0,
        deltaRel: 0,
        baselineEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
        traceEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      },
    ],
    skillActivations: [
      {
        skillRef: '111111111111',
        displayPath: '/Users/alice/.claude/skills/foo/SKILL.md',
        activations: 1,
        sessions: 1,
        turns: 1,
        modes: { startup: 0, trigger: 1, explicit: 0 },
        unknown: false,
      },
      {
        skillRef: '222222222222',
        displayPath: null,
        activations: 0,
        sessions: 0,
        turns: 0,
        modes: { startup: 0, trigger: 0, explicit: 0 },
        unknown: true,
      },
    ],
    mcpStats: [
      {
        serverRef: '333333333333',
        displayPath: '/opt/customhome/mcp.json',
        enabled: true,
        starts: 1,
        startFailures: 0,
        calls: 0,
        callFailures: 0,
        maxStartDurationMs: 10,
        maxCallDurationMs: null,
        sessions: 1,
        unknown: false,
      },
      {
        serverRef: '444444444444',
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
      { kind: 'instruction', refHash: '555555555555', count: 1, sessions: 1 },
    ],
    droppedEvents: {
      total: 0,
      byReason: zeroDrops(),
    },
    findings: [makeRuntimeFinding()],
    diagnostics: [{ code: 'trace_truncated' }],
    totals: {
      totalSessions: 1,
      totalEvents: 4,
      totalSkillActivations: 1,
      totalMcpServers: 2,
      totalUnknownRefs: 1,
      totalDroppedEvents: 0,
    },
    compacted: true,
  };
}

function makeTraceReport(): RigLintTraceReport {
  return {
    schemaVersion: '1.0',
    toolVersion: '0.2.0',
    redacted: false,
    baseline: makeBaseline(),
    runtime: makeRuntime(),
    scanMeta: {
      scanTruncated: true,
      skippedSymlinkEscapes: 2,
      skippedTooLarge: ['/Users/alice/trace-big.md', '/opt/customhome/trace-big2.md'],
      traceTruncated: true,
    },
  };
}

describe('redactTraceReport', () => {
  it('redacts baseline via redactReport and all trace-specific path fields with default options', () => {
    const report = makeTraceReport();
    const before = JSON.stringify(report);

    const redacted = redactTraceReport(report);

    expect(redacted.redacted).toBe(true);
    expect(redacted.schemaVersion).toBe('1.0');
    expect(redacted.toolVersion).toBe('0.2.0');

    // Baseline is delegated to existing redactReport.
    expect(redacted.baseline.redacted).toBe(true);
    expect(redacted.baseline.locale).toBe('zh-CN');
    const baselineFinding = redacted.baseline.findings[0];
    expect(baselineFinding.title).toBe('Title ~/title and /opt/customhome/title');
    expect(baselineFinding.message).toBe('See ~/project/CLAUDE.md and /opt/customhome/message');
    expect(baselineFinding.locations).toEqual([
      { path: '~/project/CLAUDE.md', line: 1, endLine: 2 },
      { path: '/opt/customhome/baseline/AGENTS.md', line: 3 },
      { path: '/srv/alice/baseline/AGENTS.md' },
    ]);
    expect(baselineFinding.evidence).toBe('Evidence ~/evidence');
    expect(baselineFinding.suggestion).toBe('Suggestion ~/suggestion');
    expect(baselineFinding.aggregation).toEqual({
      total: 6,
      samples: ['~/agg/a.md', '/opt/customhome/agg/b.md'],
      omitted: 4,
    });
    expect(redacted.baseline.score.lowerBound).toBe(true);
    expect(redacted.baseline.score.incomplete).toBe(true);
    expect(redacted.baseline.summary.uniqueSkillsLowerBound).toBe(true);
    expect(redacted.baseline.summary.uniqueSkillsIncomplete).toBe(true);
    expect(redacted.baseline.scanMeta.scanTruncated).toBe(true);
    expect(redacted.baseline.collisions[0]).toMatchObject({
      skillA: '~/skills/a',
      skillB: '/opt/customhome/skills/b',
      sharedTerms: ['~/term', '/opt/customhome/term'],
      sharedPhrases: ['/srv/alice/phrase'],
      suggestion: 'Collision ~/sugg',
    });
    expect(redacted.baseline.driftMatrix[0]).toMatchObject({
      skillName: '~/skill',
      differingFiles: ['~/diff', '/opt/customhome/diff'],
    });
    expect(redacted.baseline.driftMatrix[0].agents.claude?.path).toBe('/opt/customhome/agent/path');
    expect(redacted.baseline.dietPlan[0]).toMatchObject({
      title: 'Plan ~/plan',
      action: 'Action /opt/customhome/action',
      targetPaths: ['~/plan', '/opt/customhome/plan'],
    });
    expect(redacted.baseline.scanMeta.skippedTooLarge).toEqual([
      '~/big.md',
      '/opt/customhome/big2.md',
      '/srv/alice/big3.md',
    ]);

    // Trace-specific paths.
    expect(redacted.scanMeta).toEqual({
      scanTruncated: true,
      skippedSymlinkEscapes: 2,
      skippedTooLarge: ['~/trace-big.md', '/opt/customhome/trace-big2.md'],
      traceTruncated: true,
    });
    expect(redacted.runtime.skillActivations[0].displayPath).toBe(
      '~/.claude/skills/foo/SKILL.md',
    );
    expect(redacted.runtime.skillActivations[1].displayPath).toBeNull();
    expect(redacted.runtime.mcpStats[0].displayPath).toBe('/opt/customhome/mcp.json');
    expect(redacted.runtime.mcpStats[1].displayPath).toBeNull();

    const finding = redacted.runtime.findings[0];
    expect(finding.locations).toEqual([
      { path: '~/project/.mcp.json', line: 4, endLine: 5 },
      { path: '/opt/customhome/project/.mcp.json', line: 6 },
      { path: '/srv/alice/secret/.mcp.json' },
      { path: 'runtime://trace' },
    ]);
    // Other runtime text fields are fixed i18n content and must not be rewritten here.
    expect(finding.title).toBe('Runtime title /Users/alice/should-stay');
    expect(finding.message).toBe('Runtime message /opt/customhome/should-stay');
    expect(finding.evidence).toBe('Runtime evidence /Users/alice/should-stay');
    expect(finding.suggestion).toBe('Runtime suggestion /opt/customhome/should-stay');

    // Unrelated runtime data is preserved.
    expect(redacted.runtime.traceMeta).toEqual(report.runtime.traceMeta);
    expect(redacted.runtime.sessions).toEqual(report.runtime.sessions);
    expect(redacted.runtime.eventCounts).toEqual(report.runtime.eventCounts);
    expect(redacted.runtime.coverage).toEqual(report.runtime.coverage);
    expect(redacted.runtime.tokenComparison).toEqual(report.runtime.tokenComparison);
    expect(redacted.runtime.unknownReferences).toEqual(report.runtime.unknownReferences);
    expect(redacted.runtime.droppedEvents).toEqual(report.runtime.droppedEvents);
    expect(redacted.runtime.diagnostics).toEqual(report.runtime.diagnostics);
    expect(redacted.runtime.totals).toEqual(report.runtime.totals);
    expect(redacted.runtime.compacted).toBe(true);

    // No input mutation.
    expect(JSON.stringify(report)).toBe(before);
    expect(report.redacted).toBe(false);
    expect(report.baseline.redacted).toBe(false);
  });

  it('applies custom RedactOptions to baseline and trace-specific paths', () => {
    const report = makeTraceReport();
    const options: RedactOptions = { homeDirs: ['/opt/customhome'], username: 'alice' };

    const redacted = redactTraceReport(report, options);

    expect(redacted.baseline.findings[0].title).toBe('Title ~/title and ~/title');
    expect(redacted.baseline.findings[0].message).toBe(
      'See ~/project/CLAUDE.md and ~/message',
    );
    expect(redacted.baseline.findings[0].locations).toEqual([
      { path: '~/project/CLAUDE.md', line: 1, endLine: 2 },
      { path: '~/baseline/AGENTS.md', line: 3 },
      { path: '/srv/<user>/baseline/AGENTS.md' },
    ]);
    expect(redacted.baseline.collisions[0]).toMatchObject({
      skillA: '~/skills/a',
      skillB: '~/skills/b',
      sharedTerms: ['~/term', '~/term'],
      sharedPhrases: ['/srv/<user>/phrase'],
    });
    expect(redacted.baseline.driftMatrix[0].agents.claude?.path).toBe('~/agent/path');
    expect(redacted.baseline.dietPlan[0]).toMatchObject({
      action: 'Action ~/action',
      targetPaths: ['~/plan', '~/plan'],
    });
    expect(redacted.baseline.scanMeta.skippedTooLarge).toEqual([
      '~/big.md',
      '~/big2.md',
      '/srv/<user>/big3.md',
    ]);

    expect(redacted.scanMeta.skippedTooLarge).toEqual(['~/trace-big.md', '~/trace-big2.md']);
    expect(redacted.runtime.skillActivations[0].displayPath).toBe(
      '~/.claude/skills/foo/SKILL.md',
    );
    expect(redacted.runtime.mcpStats[0].displayPath).toBe('~/mcp.json');
    expect(redacted.runtime.mcpStats[1].displayPath).toBeNull();
    expect(redacted.runtime.findings[0].locations).toEqual([
      { path: '~/project/.mcp.json', line: 4, endLine: 5 },
      { path: '~/project/.mcp.json', line: 6 },
      { path: '/srv/<user>/secret/.mcp.json' },
      { path: 'runtime://trace' },
    ]);
  });

  it('returns a deep-cloned report without sharing mutable references with the input', () => {
    const report = makeTraceReport();
    const redacted = redactTraceReport(report);

    expect(redacted).not.toBe(report);
    expect(redacted.baseline).not.toBe(report.baseline);
    expect(redacted.runtime).not.toBe(report.runtime);
    expect(redacted.scanMeta).not.toBe(report.scanMeta);
    expect(redacted.scanMeta.skippedTooLarge).not.toBe(report.scanMeta.skippedTooLarge);
    expect(redacted.runtime.sessions).not.toBe(report.runtime.sessions);
    expect(redacted.runtime.sessions[0]).not.toBe(report.runtime.sessions[0]);
    expect(redacted.runtime.eventCounts).not.toBe(report.runtime.eventCounts);
    expect(redacted.runtime.coverage).not.toBe(report.runtime.coverage);
    expect(redacted.runtime.coverage.rulesEvaluated).not.toBe(
      report.runtime.coverage.rulesEvaluated,
    );
    expect(redacted.runtime.skillActivations).not.toBe(report.runtime.skillActivations);
    expect(redacted.runtime.skillActivations[0]).not.toBe(report.runtime.skillActivations[0]);
    expect(redacted.runtime.skillActivations[0].modes).not.toBe(
      report.runtime.skillActivations[0].modes,
    );
    expect(redacted.runtime.mcpStats).not.toBe(report.runtime.mcpStats);
    expect(redacted.runtime.mcpStats[0]).not.toBe(report.runtime.mcpStats[0]);
    expect(redacted.runtime.findings).not.toBe(report.runtime.findings);
    expect(redacted.runtime.findings[0]).not.toBe(report.runtime.findings[0]);
    expect(redacted.runtime.findings[0].locations).not.toBe(
      report.runtime.findings[0].locations,
    );
    expect(redacted.runtime.findings[0].locations[0]).not.toBe(
      report.runtime.findings[0].locations[0],
    );
    expect(redacted.runtime.droppedEvents).not.toBe(report.runtime.droppedEvents);
    expect(redacted.runtime.droppedEvents.byReason).not.toBe(
      report.runtime.droppedEvents.byReason,
    );
    expect(redacted.runtime.diagnostics).not.toBe(report.runtime.diagnostics);
    expect(redacted.runtime.diagnostics[0]).not.toBe(report.runtime.diagnostics[0]);
    expect(redacted.runtime.totals).not.toBe(report.runtime.totals);
    expect(redacted.runtime.traceMeta).not.toBe(report.runtime.traceMeta);
    expect(redacted.runtime.tokenComparison[0]).not.toBe(report.runtime.tokenComparison[0]);
    expect(redacted.runtime.unknownReferences[0]).not.toBe(report.runtime.unknownReferences[0]);
  });

  it('is idempotent for default and custom options', () => {
    const report = makeTraceReport();
    const options: RedactOptions = { homeDirs: ['/opt/customhome'], username: 'alice' };

    const once = redactTraceReport(report);
    const twice = redactTraceReport(once);
    expect(twice).toEqual(once);
    expect(twice.redacted).toBe(true);

    const customOnce = redactTraceReport(report, options);
    const customTwice = redactTraceReport(customOnce, options);
    expect(customTwice).toEqual(customOnce);
  });

  it('handles already-redacted input and optional runtime fields absent', () => {
    const report = makeTraceReport();
    const runtime: RigRuntimeReport = { ...report.runtime };
    delete runtime.totals;
    delete runtime.compacted;
    const minimal: RigLintTraceReport = { ...report, redacted: true, runtime };

    const redacted = redactTraceReport(minimal);
    expect(redacted.redacted).toBe(true);
    expect('totals' in redacted.runtime).toBe(false);
    expect('compacted' in redacted.runtime).toBe(false);
    expect(redacted.runtime.findings[0].locations[0].path).toBe('~/project/.mcp.json');
  });
});
