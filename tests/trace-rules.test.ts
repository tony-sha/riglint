import { describe, expect, it } from 'vitest';
import { analyzeParsedTrace } from '../src/trace/analyze.js';
import { computeBaselineFingerprint } from '../src/trace/fingerprint.js';
import {
  buildSkillGroupIndex,
  compareFindings,
  normalizeTraceOptions,
} from '../src/trace/rules.js';
import { getRuntimeRuleI18n } from '../src/i18n/runtime-rules.js';
import type {
  AgentId,
  AssetScope,
  InstructionFile,
  McpServerRecord,
  RigInventory,
  SkillRecord,
} from '../src/types/inventory.js';
import type { CollisionPair } from '../src/types/findings.js';
import type { ContextTaxBreakdown, RigLintReport } from '../src/types/report.js';
import type {
  DroppedEventCounts,
  EventCounts,
  InstructionLoadedEvent,
  McpCalledEvent,
  McpStartedEvent,
  ParsedDiagnostic,
  ParsedTrace,
  ParsedTraceMeta,
  RigLintTraceReport,
  RigRuntimeEvent,
  RuntimeRuleId,
  SessionEndEvent,
  SessionEndStatus,
  SessionStartEvent,
  SkillActivatedEvent,
  TraceOptions,
} from '../src/types/runtime.js';
import { RULE_METADATA_RUNTIME, TraceOptionsError } from '../src/types/runtime.js';
import { sha256Hex, shortHash } from '../src/utils/hash.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function makeInstruction(
  overrides: Partial<InstructionFile> & { id: string }
): InstructionFile {
  const id = overrides.id;
  return {
    id,
    agent: 'claude',
    scope: 'global',
    tier: 'always-loaded',
    path: `~/.claude/${id}.md`,
    relDir: '',
    bytes: 10,
    lines: 1,
    tokens: 4,
    truncated: false,
    content: `instruction-${id}`,
    contentHash: sha256Hex(`instruction-${id}`),
    ...overrides,
  };
}

function makeSkill(
  overrides: Partial<SkillRecord> & { id: string; name: string }
): SkillRecord {
  const id = overrides.id;
  const path = overrides.path ?? `~/.claude/skills/${id}/SKILL.md`;
  return {
    id,
    agent: 'claude',
    scope: 'global',
    dirName: id,
    path,
    skillDirPath: path.replace(/\/SKILL\.md$/, ''),
    canonicalRealpathHash:
      overrides.canonicalRealpathHash !== undefined
        ? overrides.canonicalRealpathHash
        : sha256Hex(`real-${id}`),
    viaSymlink: false,
    hasFrontmatter: true,
    frontmatterValid: true,
    name: overrides.name,
    description: `${overrides.name} description`,
    metaTokens: 5,
    bodyLineCount: 1,
    bodyTokens: 5,
    bodyContent: `body-${id}`,
    contentHash: sha256Hex(`body-${id}`),
    bundleFiles: [],
    hasReferences: false,
    truncated: false,
    ...overrides,
  };
}

function makeMcp(
  overrides: Partial<McpServerRecord> & { id: string }
): McpServerRecord {
  const id = overrides.id;
  return {
    id,
    name: id,
    sourceFile: '~/.claude.json',
    agent: 'claude',
    scope: 'global',
    transport: 'stdio',
    enabled: true,
    commandDisplay: `${id}-server`,
    argsCount: 0,
    urlOriginPath: null,
    configHash: sha256Hex(`config-${id}`),
    estimatedTokens: 1800,
    ...overrides,
  };
}

function makeInventory(opts: {
  instructions?: InstructionFile[];
  skills?: SkillRecord[];
  mcpServers?: McpServerRecord[];
  mode?: RigInventory['mode'];
} = {}): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: opts.mode ?? 'full',
    projectRoot: '/Users/alice/project',
    homeDir: '/Users/alice',
    activeGlobalSkillRoots: ['claude'],
    instructions: opts.instructions ?? [],
    skills: opts.skills ?? [],
    mcpServers: opts.mcpServers ?? [],
    existingRelPaths: [],
    ignoredDirPrefixes: [],
    scanTruncated: false,
    hasPackageJson: false,
    packageScripts: [],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
  };
}

function makeBaseline(opts: {
  inventory: RigInventory;
  startupTokens?: number;
  collisions?: CollisionPair[];
}): RigLintReport {
  const startupTokens = opts.startupTokens ?? 1000;
  const contextTax: ContextTaxBreakdown = {
    globalInstructionsTokens: 0,
    projectInstructionsTokens: 0,
    skillMetadataTokens: 0,
    measuredStartupTokens: startupTokens,
    estimatedMcpTokens: 0,
    enabledMcpCount: 0,
    disabledMcpCount: 0,
    totalEstimatedStartupTokens: startupTokens,
    conditionalTokens: 0,
    onDemandSkillBodyTokens: 0,
    pctOf128k: 0,
    pctOf200k: 0,
    estCostPer1000TurnsUncachedUsd: 0,
    estCostPer1000TurnsCachedUsd: 0,
    mcpTokensPerServerAssumption: 1800,
  };
  return {
    schemaVersion: '1.0',
    toolVersion: '0.2.0',
    generatedAt: null,
    redacted: false,
    mode: opts.inventory.mode,
    summary: {
      instructionFiles: opts.inventory.instructions.length,
      skills: opts.inventory.skills.length,
      uniqueSkills: opts.inventory.skills.length,
      mcpServers: opts.inventory.mcpServers.length,
      enabledMcpServers: opts.inventory.mcpServers.filter((x) => x.enabled).length,
      errors: 0,
      warnings: 0,
      infos: 0,
    },
    score: {
      total: 100,
      grade: 'A',
      pillars: {
        'context-budget': { score: 25, max: 25, deductions: 0 },
        'trigger-clarity': { score: 25, max: 25, deductions: 0 },
        'rule-hygiene': { score: 25, max: 25, deductions: 0 },
        'sync-structure': { score: 25, max: 25, deductions: 0 },
      },
    },
    contextTax,
    findings: [],
    collisions: opts.collisions ?? [],
    driftMatrix: [],
    dietPlan: [],
    scanMeta: {
      scanTruncated: opts.inventory.scanTruncated,
      skippedSymlinkEscapes: opts.inventory.skippedSymlinkEscapes,
      skippedTooLarge: [...opts.inventory.skippedTooLarge],
    },
  };
}

interface Fixture {
  inventory: RigInventory;
  fingerprint: string;
  baseline: RigLintReport;
}

function makeFixture(opts: {
  inventory?: RigInventory;
  startupTokens?: number;
  collisions?: CollisionPair[];
} = {}): Fixture {
  const inventory = opts.inventory ?? makeInventory();
  return {
    inventory,
    fingerprint: computeBaselineFingerprint(inventory),
    baseline: makeBaseline({
      inventory,
      startupTokens: opts.startupTokens,
      collisions: opts.collisions,
    }),
  };
}

function analyze(
  parsed: ParsedTrace,
  fx: Fixture,
  extra: {
    fullInventory?: RigInventory;
    baselineInventory?: RigInventory;
    options?: TraceOptions;
    locale?: 'en' | 'zh-CN';
  } = {}
): RigLintTraceReport {
  return analyzeParsedTrace(parsed, {
    baseline: fx.baseline,
    baselineInventory: extra.baselineInventory ?? fx.inventory,
    ...(extra.fullInventory !== undefined ? { fullInventory: extra.fullInventory } : {}),
    ...(extra.options !== undefined ? { options: extra.options } : {}),
    ...(extra.locale !== undefined ? { locale: extra.locale } : {}),
  });
}

class TraceBuilder {
  readonly events: RigRuntimeEvent[] = [];
  private seq = 1;

  private push<T extends RigRuntimeEvent>(event: T): T {
    this.events.push(event);
    return event;
  }

  start(
    sessionId: string,
    opts: {
      agent?: AgentId;
      baselineFingerprint: string;
      tokenEstimatorVersion?: string;
      runtimeStartupTokens?: number;
    }
  ): SessionStartEvent {
    const sequence = this.seq++;
    const event: SessionStartEvent = {
      schemaVersion: 1,
      eventId: `ev-${sequence}`,
      sessionId,
      sequence,
      kind: 'session_start',
      agent: opts.agent ?? 'claude',
      baselineFingerprint: opts.baselineFingerprint,
      tokenEstimatorVersion: opts.tokenEstimatorVersion ?? TOKEN_ESTIMATOR_VERSION,
      ...(opts.runtimeStartupTokens !== undefined
        ? { runtimeStartupTokens: opts.runtimeStartupTokens }
        : {}),
    };
    return this.push(event);
  }

  instruction(
    sessionId: string,
    instructionId: string,
    opts: { tier?: InstructionLoadedEvent['tier']; tokens?: number } = {}
  ): InstructionLoadedEvent {
    const sequence = this.seq++;
    return this.push({
      schemaVersion: 1,
      eventId: `ev-${sequence}`,
      sessionId,
      sequence,
      kind: 'instruction_loaded',
      instructionId,
      tier: opts.tier ?? 'always-loaded',
      tokens: opts.tokens ?? 10,
    });
  }

  skill(
    sessionId: string,
    skillId: string,
    opts: {
      turnId?: string;
      activationMode?: SkillActivatedEvent['activationMode'];
    } = {}
  ): SkillActivatedEvent {
    const sequence = this.seq++;
    return this.push({
      schemaVersion: 1,
      eventId: `ev-${sequence}`,
      sessionId,
      sequence,
      kind: 'skill_activated',
      skillId,
      activationMode: opts.activationMode ?? 'trigger',
      ...(opts.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  mcpStart(
    sessionId: string,
    mcpServerId: string,
    opts: {
      ok?: boolean;
      durationMs?: number;
      failureCode?: McpStartedEvent['failureCode'];
    } = {}
  ): McpStartedEvent {
    const sequence = this.seq++;
    return this.push({
      schemaVersion: 1,
      eventId: `ev-${sequence}`,
      sessionId,
      sequence,
      kind: 'mcp_started',
      mcpServerId,
      ok: opts.ok ?? true,
      durationMs: opts.durationMs ?? 1,
      ...(opts.failureCode !== undefined ? { failureCode: opts.failureCode } : {}),
    });
  }

  mcpCall(
    sessionId: string,
    mcpServerId: string,
    opts: {
      ok?: boolean;
      durationMs?: number;
      failureCode?: McpCalledEvent['failureCode'];
    } = {}
  ): McpCalledEvent {
    const sequence = this.seq++;
    return this.push({
      schemaVersion: 1,
      eventId: `ev-${sequence}`,
      sessionId,
      sequence,
      kind: 'mcp_called',
      mcpServerId,
      ok: opts.ok ?? true,
      durationMs: opts.durationMs ?? 1,
      ...(opts.failureCode !== undefined ? { failureCode: opts.failureCode } : {}),
    });
  }

  end(sessionId: string, status: SessionEndStatus = 'ok'): SessionEndEvent {
    const sequence = this.seq++;
    return this.push({
      schemaVersion: 1,
      eventId: `ev-${sequence}`,
      sessionId,
      sequence,
      kind: 'session_end',
      status,
    });
  }
}

interface SessionSpec {
  sessionId: string;
  agent?: AgentId;
  fingerprint?: string;
  version?: string;
  runtimeStartupTokens?: number;
  complete?: boolean;
  endStatus?: SessionEndStatus;
  noStart?: boolean;
}

const ZERO_DROPPED: DroppedEventCounts = {
  total: 0,
  byReason: {
    invalid_json: 0,
    unsupported_schema: 0,
    unknown_kind: 0,
    unknown_field: 0,
    invalid_field: 0,
    too_many_fields: 0,
    too_deep: 0,
    line_too_long: 0,
    string_too_long: 0,
    duplicate_event_id: 0,
    orphan_event: 0,
    duplicate_session_start: 0,
    duplicate_session_end: 0,
    post_end_event: 0,
    sequence_gap: 0,
    sequence_regression: 0,
    session_event_limit: 0,
  },
};

function makeTrace(opts: {
  fingerprint: string;
  sessions: SessionSpec[];
  body?: (builder: TraceBuilder) => void;
  diagnostics?: ParsedDiagnostic[];
  truncated?: boolean;
  meta?: Partial<ParsedTraceMeta>;
}): ParsedTrace {
  const builder = new TraceBuilder();
  for (const spec of opts.sessions) {
    if (spec.noStart) continue;
    builder.start(spec.sessionId, {
      agent: spec.agent ?? 'claude',
      baselineFingerprint: spec.fingerprint ?? opts.fingerprint,
      tokenEstimatorVersion: spec.version ?? TOKEN_ESTIMATOR_VERSION,
      ...(spec.runtimeStartupTokens !== undefined
        ? { runtimeStartupTokens: spec.runtimeStartupTokens }
        : {}),
    });
  }
  opts.body?.(builder);
  for (const spec of opts.sessions) {
    if (spec.complete === false) continue;
    builder.end(spec.sessionId, spec.endStatus ?? 'ok');
  }

  const events = builder.events;
  const eventCounts: EventCounts = {
    session_start: 0,
    instruction_loaded: 0,
    skill_activated: 0,
    mcp_started: 0,
    mcp_called: 0,
    session_end: 0,
    total: events.length,
  };
  for (const event of events) {
    eventCounts[event.kind] += 1;
  }

  const sessions = opts.sessions.map((spec) => {
    const sessionEvents = events.filter((event) => event.sessionId === spec.sessionId);
    const startEvent = sessionEvents.find(
      (event): event is SessionStartEvent => event.kind === 'session_start'
    );
    const complete = spec.complete !== false;
    return {
      sessionRef: shortHash(`session:${spec.sessionId}`),
      agent: spec.agent ?? 'claude',
      complete,
      endStatus: complete ? (spec.endStatus ?? 'ok') : null,
      eventCount: sessionEvents.length,
      instructionLoads: sessionEvents.filter((event) => event.kind === 'instruction_loaded')
        .length,
      skillActivations: sessionEvents.filter((event) => event.kind === 'skill_activated')
        .length,
      mcpStarts: sessionEvents.filter((event) => event.kind === 'mcp_started').length,
      mcpCalls: sessionEvents.filter((event) => event.kind === 'mcp_called').length,
      runtimeStartupTokens: startEvent?.runtimeStartupTokens ?? null,
      loadedInstructionTokens: sessionEvents.reduce(
        (sum, event) => sum + (event.kind === 'instruction_loaded' ? event.tokens : 0),
        0
      ),
      tokenEstimatorVersion: startEvent?.tokenEstimatorVersion ?? TOKEN_ESTIMATOR_VERSION,
    };
  });

  const completeSessions = sessions.filter((session) => session.complete).length;
  const truncated = opts.truncated ?? false;
  const meta: ParsedTraceMeta = {
    schemaVersion: '1.0',
    tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    truncated,
    stopReason: truncated ? 'event_limit' : 'eof',
    deterministic: true,
    inputBytes: 0,
    physicalLines: 0,
    linesProcessed: 0,
    acceptedEvents: events.length,
    totalSessions: sessions.length,
    completeSessions,
    incompleteSessions: sessions.length - completeSessions,
    ...opts.meta,
  };

  return {
    meta,
    sessions,
    events,
    eventCounts,
    droppedEvents: {
      total: ZERO_DROPPED.total,
      byReason: { ...ZERO_DROPPED.byReason },
    },
    diagnostics: opts.diagnostics ?? [],
  };
}

function sessionRef(sessionId: string): string {
  return shortHash(`session:${sessionId}`);
}

function turnRef(sessionId: string, turnId: string): string {
  return shortHash(`turn:${sessionId}:${turnId}`);
}

function sortUnknownRefs<
  T extends { refHash: string; kind: string },
>(refs: T[]): T[] {
  return [...refs].sort(
    (a, b) =>
      (a.refHash < b.refHash ? -1 : a.refHash > b.refHash ? 1 : 0) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)
  );
}

// ---------------------------------------------------------------------------
// RL-RUN-01 unknown references
// ---------------------------------------------------------------------------

describe('RL-RUN-01 unknown references', () => {
  it('aggregates unknown refs across matched sessions and emits one warn finding per entity', () => {
    const fx = makeFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 's1', runtimeStartupTokens: 1000 },
        { sessionId: 's2', runtimeStartupTokens: 1000 },
      ],
      body: (t) => {
        t.instruction('s1', 'missing-inst');
        t.instruction('s1', 'missing-inst');
        t.instruction('s2', 'missing-inst');
        t.skill('s1', 'missing-skill', { turnId: 't1' });
        t.mcpStart('s2', 'missing-mcp', { ok: true, durationMs: 1 });
      },
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;

    const expectedRefs = sortUnknownRefs([
      {
        kind: 'instruction' as const,
        refHash: shortHash('instruction:missing-inst'),
        count: 3,
        sessions: 2,
      },
      {
        kind: 'skill' as const,
        refHash: shortHash('skill:missing-skill'),
        count: 1,
        sessions: 1,
      },
      {
        kind: 'mcp' as const,
        refHash: shortHash('mcp:missing-mcp'),
        count: 1,
        sessions: 1,
      },
    ]);
    expect(runtime.unknownReferences).toEqual(expectedRefs);

    const findings = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-01');
    expect(findings).toHaveLength(3);
    for (const finding of findings) {
      expect(finding.severity).toBe('warn');
      expect(finding.pillar).toBe('sync-structure');
      expect(finding.locations).toEqual([{ path: 'runtime://trace' }]);
      expect(finding.estimatedStartupTokensSaved).toBe(0);
      expect(finding.estimatedOnDemandTokensSaved).toBe(0);
      expect(finding.title).toBe(RULE_METADATA_RUNTIME['RL-RUN-01'].title);
      expect(finding.suggestion).toBe(RULE_METADATA_RUNTIME['RL-RUN-01'].remediationSummary);
      expect(finding.message).not.toContain('{');
    }

    const instructionFinding = findings.find(
      (f) => f.id === shortHash('RL-RUN-01:instruction:missing-inst')
    );
    expect(instructionFinding).toBeDefined();
    expect(instructionFinding?.message).toBe(
      `Runtime trace referenced unknown instruction entity ${shortHash(
        'instruction:missing-inst'
      )} 3 time(s) across 2 session(s).`
    );
    expect(instructionFinding?.evidence).toBe(
      `refHash=${shortHash('instruction:missing-inst')} count=3 sessions=2`
    );
    expect(instructionFinding?.message).not.toContain('missing-inst');
    expect(instructionFinding?.evidence).not.toContain('missing-inst');

    // Unknown refs stay in stats with unknown=true.
    const unknownSkill = runtime.skillActivations.find(
      (stat) => stat.skillRef === shortHash('skill:missing-skill')
    );
    expect(unknownSkill).toMatchObject({
      activations: 1,
      sessions: 1,
      turns: 1,
      unknown: true,
      displayPath: null,
    });
    const unknownMcp = runtime.mcpStats.find(
      (stat) => stat.serverRef === shortHash('mcp:missing-mcp')
    );
    expect(unknownMcp).toMatchObject({
      starts: 1,
      startFailures: 0,
      calls: 0,
      unknown: true,
      enabled: null,
      displayPath: null,
    });
  });

  it('does not report known entities as unknown', () => {
    const inventory = makeInventory({
      instructions: [makeInstruction({ id: 'inst00000001' })],
      skills: [makeSkill({ id: 'skl000000001', name: 'alpha' })],
      mcpServers: [makeMcp({ id: 'mcp000000001' })],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: (t) => {
        t.instruction('s1', 'inst00000001');
        t.skill('s1', 'skl000000001', { turnId: 't1' });
        t.mcpStart('s1', 'mcp000000001', { ok: true, durationMs: 1 });
      },
    });
    const report = analyze(parsed, fx);
    expect(report.runtime.unknownReferences).toEqual([]);
    expect(report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-01')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// SkillGroup canonical grouping and stats
// ---------------------------------------------------------------------------

describe('SkillGroup canonical grouping', () => {
  it('groups same canonicalRealpathHash under min-id representative and dedups activations', () => {
    const sharedHash = sha256Hex('/real/shared/alpha');
    const inventory = makeInventory({
      skills: [
        makeSkill({
          id: 'skl000000001',
          name: ' Alpha ',
          canonicalRealpathHash: sharedHash,
          path: '~/.claude/skills/z/SKILL.md',
        }),
        makeSkill({
          id: 'skl000000002',
          name: 'alpha',
          canonicalRealpathHash: sharedHash,
          path: '~/.claude/skills/a/SKILL.md',
        }),
        makeSkill({
          id: 'skl000000003',
          name: '',
          canonicalRealpathHash: sha256Hex('/real/empty'),
          path: '~/.claude/skills/empty/SKILL.md',
        }),
      ],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: (t) => {
        // Same canonical group via two raw skill ids in the same turn dedups to one.
        t.skill('s1', 'skl000000001', { turnId: 't1', activationMode: 'startup' });
        t.skill('s1', 'skl000000002', { turnId: 't1', activationMode: 'trigger' });
        t.skill('s1', 'skl000000001', { turnId: 't1', activationMode: 'explicit' });
        // Same group in a second turn counts again.
        t.skill('s1', 'skl000000002', { turnId: 't2', activationMode: 'explicit' });
        // Empty-name skill dedups by id group and counts as unmapped once.
        t.skill('s1', 'skl000000003', { turnId: 't3' });
        t.skill('s1', 'skl000000003', { turnId: 't3' });
        // Unknown skill stays separate.
        t.skill('s1', 'nope00000000', { turnId: 't1' });
      },
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;

    const alphaRef = shortHash('skillgroup:alpha');
    const emptyRef = shortHash('skillgroup:id:skl000000003');
    const unknownRef = shortHash('skill:nope00000000');
    expect(runtime.skillActivations).toEqual(
      [
        {
          skillRef: alphaRef,
          displayPath: '~/.claude/skills/a/SKILL.md',
          activations: 2,
          sessions: 1,
          turns: 2,
          modes: { startup: 1, trigger: 0, explicit: 1 },
          unknown: false,
        },
        {
          skillRef: emptyRef,
          displayPath: '~/.claude/skills/empty/SKILL.md',
          activations: 1,
          sessions: 1,
          turns: 1,
          modes: { startup: 0, trigger: 1, explicit: 0 },
          unknown: false,
        },
        {
          skillRef: unknownRef,
          displayPath: null,
          activations: 1,
          sessions: 1,
          turns: 1,
          modes: { startup: 0, trigger: 1, explicit: 0 },
          unknown: true,
        },
      ].sort((a, b) => (a.skillRef < b.skillRef ? -1 : a.skillRef > b.skillRef ? 1 : 0))
    );
    expect(runtime.coverage.unmappedSkillActivations).toBe(1);
    expect(runtime.coverage.incompleteTurnGroups).toBe(0);

    const index = buildSkillGroupIndex(inventory.skills);
    expect(index.resolve('skl000000001')).toEqual(index.resolve('skl000000002'));
    expect(index.resolve('skl000000001').groupKey).toBe('alpha');
    expect(index.resolve('skl000000001').skillRef).toBe(alphaRef);
    expect(index.resolve('skl000000003')).toMatchObject({
      groupKey: 'id:skl000000003',
      skillRef: emptyRef,
      unknown: false,
      unmapped: true,
    });
    expect(index.resolve('nope00000000')).toMatchObject({
      groupKey: 'unknown:nope00000000',
      skillRef: unknownRef,
      unknown: true,
      displayPath: null,
    });
  });

  it('treats missing canonicalRealpathHash records individually but normalizes names', () => {
    const inventory = makeInventory({
      skills: [
        makeSkill({ id: 'skl000000001', name: 'Delta', canonicalRealpathHash: '' }),
        makeSkill({ id: 'skl000000002', name: 'DELTA ', canonicalRealpathHash: '' }),
      ],
    });
    const index = buildSkillGroupIndex(inventory.skills);
    expect(index.resolve('skl000000001').groupName).toBe('delta');
    expect(index.resolve('skl000000002').groupName).toBe('delta');
    expect(index.resolve('skl000000001').groupKey).toBe('delta');
    expect(index.resolve('skl000000002').groupKey).toBe('delta');
    expect(index.resolve('skl000000001').skillRef).toBe(shortHash('skillgroup:delta'));
  });
});

// ---------------------------------------------------------------------------
// RL-RUN-02 collision in same turn
// ---------------------------------------------------------------------------

describe('RL-RUN-02 activated skills collide in the same turn', () => {
  function collisionFixture(): Fixture {
    const inventory = makeInventory({
      skills: [
        makeSkill({
          id: 'skl000000001',
          name: 'Alpha',
          canonicalRealpathHash: sha256Hex('/real/alpha'),
          path: '~/.claude/skills/z/SKILL.md',
        }),
        makeSkill({
          id: 'skl000000002',
          name: ' alpha ',
          canonicalRealpathHash: sha256Hex('/real/alpha'),
          path: '~/.claude/skills/a/SKILL.md',
        }),
        makeSkill({
          id: 'skl000000003',
          name: 'beta',
          canonicalRealpathHash: sha256Hex('/real/beta'),
        }),
        makeSkill({
          id: 'skl000000004',
          name: 'gamma',
          canonicalRealpathHash: sha256Hex('/real/gamma'),
        }),
      ],
    });
    const collisions: CollisionPair[] = [
      {
        skillA: ' BETA ',
        skillB: 'alpha',
        score: 0.8,
        sharedTerms: [],
        sharedPhrases: [],
        severity: 'warn',
        suggestion: '',
      },
      {
        skillA: 'gamma',
        skillB: 'Alpha',
        score: 0.92,
        sharedTerms: [],
        sharedPhrases: [],
        severity: 'error',
        suggestion: '',
      },
      {
        skillA: 'delta',
        skillB: 'epsilon',
        score: 0.7,
        sharedTerms: [],
        sharedPhrases: [],
        severity: 'warn',
        suggestion: '',
      },
      // Defensive: an info-severity entry must be ignored even if present.
      {
        skillA: 'beta',
        skillB: 'gamma',
        score: 0.75,
        sharedTerms: [],
        sharedPhrases: [],
        severity: 'info' as unknown as 'warn',
        suggestion: '',
      },
    ];
    return makeFixture({ inventory, collisions });
  }

  it('emits warn/error findings per colliding pair and turn, ignoring duplicates and info', () => {
    const fx = collisionFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 's1', runtimeStartupTokens: 1000 },
        { sessionId: 's2', runtimeStartupTokens: 1000, complete: false },
        { sessionId: 's3', runtimeStartupTokens: 1000, fingerprint: 'deadbeefdeadbeef' },
      ],
      body: (t) => {
        // t1: alpha + beta collide once despite duplicate raw skill ids.
        t.skill('s1', 'skl000000001', { turnId: 't1', activationMode: 'startup' });
        t.skill('s1', 'skl000000002', { turnId: 't1' });
        t.skill('s1', 'skl000000003', { turnId: 't1' });
        t.skill('s1', 'skl000000003', { turnId: 't1' });
        // t2: alpha, beta, gamma -> alpha/beta warn and alpha/gamma error; beta/gamma info ignored.
        t.skill('s1', 'skl000000001', { turnId: 't2', activationMode: 'explicit' });
        t.skill('s1', 'skl000000003', { turnId: 't2' });
        t.skill('s1', 'skl000000004', { turnId: 't2' });
        // Incomplete matched session: never generates RL-RUN-02.
        t.skill('s2', 'skl000000001', { turnId: 't1' });
        t.skill('s2', 'skl000000003', { turnId: 't1' });
        // Mismatch session: skipped entirely.
        t.skill('s3', 'skl000000001', { turnId: 't1' });
        t.skill('s3', 'skl000000003', { turnId: 't1' });
      },
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    const findings = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-02');
    expect(findings).toHaveLength(3);

    const expectedIds = [
      shortHash('RL-RUN-02:s1:t1:alpha|beta'),
      shortHash('RL-RUN-02:s1:t2:alpha|beta'),
      shortHash('RL-RUN-02:s1:t2:alpha|gamma'),
    ];
    expect(findings.map((f) => f.id)).toEqual([
      shortHash('RL-RUN-02:s1:t2:alpha|gamma'),
      shortHash('RL-RUN-02:s1:t1:alpha|beta'),
      shortHash('RL-RUN-02:s1:t2:alpha|beta'),
    ]);
    expect(findings.map((f) => f.severity)).toEqual(['error', 'warn', 'warn']);
    expect(expectedIds).toHaveLength(3);
    expect(runtime.findings.filter((f) => f.ruleId === 'RL-RUN-02')[0].severity).toBe('error');

    const t1AlphaBeta = findings.find(
      (f) => f.id === shortHash('RL-RUN-02:s1:t1:alpha|beta')
    );
    expect(t1AlphaBeta).toMatchObject({
      ruleId: 'RL-RUN-02',
      pillar: 'trigger-clarity',
      severity: 'warn',
      locations: [{ path: 'runtime://trace' }],
    });
    const t1TurnRef = turnRef('s1', 't1');
    const t1PairRef = shortHash('pair:alpha|beta');
    expect(t1AlphaBeta?.evidence).toBe(
      `session=${sessionRef('s1')} turn=${t1TurnRef} pair=${t1PairRef} score=0.8`
    );
    expect(t1AlphaBeta?.message).toBe(
      `Skill pair ${t1PairRef} activated in the same turn ${t1TurnRef} of session ${sessionRef(
        's1'
      )} with collision score 0.8.`
    );
    expect(t1AlphaBeta?.message).not.toContain('Alpha');
    expect(t1AlphaBeta?.message).not.toContain('beta');

    const t2AlphaGamma = findings.find(
      (f) => f.id === shortHash('RL-RUN-02:s1:t2:alpha|gamma')
    );
    expect(t2AlphaGamma?.severity).toBe('error');
    expect(t2AlphaGamma?.evidence).toContain('score=0.92');

    // No beta/gamma finding (info ignored / absent pair).
    expect(
      findings.some(
        (f) => f.id === shortHash('RL-RUN-02:s1:t2:beta|gamma')
      )
    ).toBe(false);

    // Stats still cover matched complete and incomplete sessions, not mismatch.
    const alphaStat = runtime.skillActivations.find(
      (stat) => stat.skillRef === shortHash('skillgroup:alpha')
    );
    expect(alphaStat).toMatchObject({
      activations: 3,
      sessions: 2,
      turns: 2,
      modes: { startup: 1, trigger: 1, explicit: 1 },
      displayPath: '~/.claude/skills/a/SKILL.md',
    });
    expect(runtime.coverage.incompleteTurnGroups).toBe(0);
    expect(runtime.coverage.matchedSessions).toBe(2);
    expect(runtime.coverage.mismatchSessions).toBe(1);
    expect(runtime.coverage.incomplete).toBe(true);
  });

  it('counts missing turnId groups across all matched sessions and skips collision findings', () => {
    const fx = collisionFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 's1', runtimeStartupTokens: 1000 },
        { sessionId: 's2', runtimeStartupTokens: 1000, complete: false },
        { sessionId: 's3', runtimeStartupTokens: 1000, fingerprint: 'other' },
      ],
      body: (t) => {
        // s1 complete: alpha and beta missing turnId; gamma has a turn.
        t.skill('s1', 'skl000000001');
        t.skill('s1', 'skl000000002');
        t.skill('s1', 'skl000000003');
        t.skill('s1', 'skl000000004', { turnId: 't1' });
        // s2 incomplete: alpha missing turnId, duplicate event counts once.
        t.skill('s2', 'skl000000001');
        t.skill('s2', 'skl000000002');
        // s2 incomplete with a turnId collision must not emit RL-RUN-02.
        t.skill('s2', 'skl000000001', { turnId: 't2' });
        t.skill('s2', 'skl000000003', { turnId: 't2' });
        // s3 mismatch: ignored completely.
        t.skill('s3', 'skl000000001');
      },
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    expect(runtime.findings.filter((f) => f.ruleId === 'RL-RUN-02')).toEqual([]);
    // s1: alpha, beta; s2: alpha => 3 distinct (session, group) missing-turn groups.
    expect(runtime.coverage.incompleteTurnGroups).toBe(3);
    expect(runtime.coverage.incomplete).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// RL-RUN-03 / RL-RUN-04 MCP failures and latency
// ---------------------------------------------------------------------------

describe('RL-RUN-03 and RL-RUN-04 MCP runtime rules', () => {
  it('emits failure and latency findings with boundary checks and evidence', () => {
    const inventory = makeInventory({
      mcpServers: [
        makeMcp({
          id: 'mcp000000001',
          sourceFile: '~/.claude.json',
        }),
      ],
    });
    const fx = makeFixture({ inventory });
    const captured: {
      failedStart?: McpStartedEvent;
      failedCall?: McpCalledEvent;
      boundaryStart?: McpStartedEvent;
      errorStart?: McpStartedEvent;
      errorCall?: McpCalledEvent;
      belowCall?: McpCalledEvent;
      failAndSlow?: McpStartedEvent;
      unknownFail?: McpStartedEvent;
    } = {};
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: (t) => {
        captured.failedStart = t.mcpStart('s1', 'mcp000000001', {
          ok: false,
          durationMs: 100,
          failureCode: 'spawn_error',
        });
        captured.failedCall = t.mcpCall('s1', 'mcp000000001', {
          ok: false,
          durationMs: 1000,
          failureCode: 'timeout',
        });
        captured.boundaryStart = t.mcpStart('s1', 'mcp000000001', {
          ok: true,
          durationMs: 2000,
        });
        captured.errorStart = t.mcpStart('s1', 'mcp000000001', {
          ok: true,
          durationMs: 10000,
        });
        captured.errorCall = t.mcpCall('s1', 'mcp000000001', {
          ok: true,
          durationMs: 5000,
        });
        captured.belowCall = t.mcpCall('s1', 'mcp000000001', {
          ok: true,
          durationMs: 999,
        });
        captured.failAndSlow = t.mcpStart('s1', 'mcp000000001', {
          ok: false,
          durationMs: 10000,
          failureCode: 'timeout',
        });
        captured.unknownFail = t.mcpStart('s1', 'missing-mcp', {
          ok: false,
          durationMs: 50,
          failureCode: 'protocol_error',
        });
      },
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    const serverRef = shortHash('mcp:mcp000000001');
    const unknownRef = shortHash('mcp:missing-mcp');

    const r03 = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-03');
    expect(r03).toHaveLength(4);
    expect(
      r03.find((f) => f.id === shortHash(`RL-RUN-03:s1:${captured.failedStart!.sequence}`))
    ).toMatchObject({
      severity: 'error',
      pillar: 'sync-structure',
      locations: [{ path: '~/.claude.json' }],
      evidence: `server=${serverRef} code=spawn_error durationMs=100`,
    });
    expect(
      r03.find((f) => f.id === shortHash(`RL-RUN-03:s1:${captured.failedCall!.sequence}`))
    ).toMatchObject({
      severity: 'warn',
      evidence: `server=${serverRef} code=timeout durationMs=1000`,
    });
    expect(
      r03.find((f) => f.id === shortHash(`RL-RUN-03:s1:${captured.failAndSlow!.sequence}`))
    ).toMatchObject({
      severity: 'error',
      evidence: `server=${serverRef} code=timeout durationMs=10000`,
    });
    const unknownFinding = r03.find(
      (f) => f.id === shortHash(`RL-RUN-03:s1:${captured.unknownFail!.sequence}`)
    );
    expect(unknownFinding).toMatchObject({
      severity: 'error',
      locations: [{ path: 'runtime://trace' }],
      evidence: `server=${unknownRef} code=protocol_error durationMs=50`,
    });
    expect(unknownFinding?.message).not.toContain('missing-mcp');

    const r04 = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-04');
    expect(r04).toHaveLength(5);
    expect(
      r04.find((f) => f.id === shortHash(`RL-RUN-04:s1:${captured.failedCall!.sequence}`))
    ).toMatchObject({
      severity: 'warn',
      pillar: 'context-budget',
      evidence: `server=${serverRef} kind=called durationMs=1000 threshold=1000`,
    });
    expect(
      r04.find((f) => f.id === shortHash(`RL-RUN-04:s1:${captured.boundaryStart!.sequence}`))
    ).toMatchObject({
      severity: 'warn',
      evidence: `server=${serverRef} kind=started durationMs=2000 threshold=2000`,
    });
    expect(
      r04.find((f) => f.id === shortHash(`RL-RUN-04:s1:${captured.errorStart!.sequence}`))
    ).toMatchObject({
      severity: 'error',
      evidence: `server=${serverRef} kind=started durationMs=10000 threshold=10000`,
    });
    expect(
      r04.find((f) => f.id === shortHash(`RL-RUN-04:s1:${captured.errorCall!.sequence}`))
    ).toMatchObject({
      severity: 'error',
      evidence: `server=${serverRef} kind=called durationMs=5000 threshold=5000`,
    });
    expect(
      r04.find((f) => f.id === shortHash(`RL-RUN-04:s1:${captured.failAndSlow!.sequence}`))
    ).toMatchObject({
      severity: 'error',
      evidence: `server=${serverRef} kind=started durationMs=10000 threshold=10000`,
    });
    expect(
      r04.some((f) => f.id === shortHash(`RL-RUN-04:s1:${captured.belowCall!.sequence}`))
    ).toBe(false);

    expect(runtime.mcpStats).toEqual(
      [
        {
          serverRef,
          displayPath: '~/.claude.json',
          enabled: true,
          starts: 4,
          startFailures: 2,
          calls: 3,
          callFailures: 1,
          maxStartDurationMs: 10000,
          maxCallDurationMs: 5000,
          sessions: 1,
          unknown: false,
        },
        {
          serverRef: unknownRef,
          displayPath: null,
          enabled: null,
          starts: 1,
          startFailures: 1,
          calls: 0,
          callFailures: 0,
          maxStartDurationMs: 50,
          maxCallDurationMs: null,
          sessions: 1,
          unknown: true,
        },
      ].sort((a, b) => (a.serverRef < b.serverRef ? -1 : a.serverRef > b.serverRef ? 1 : 0))
    );
  });

  it('uses custom latency thresholds with >= comparison and error priority', () => {
    const inventory = makeInventory({
      mcpServers: [makeMcp({ id: 'mcp000000001' })],
    });
    const fx = makeFixture({ inventory });
    const captured: McpStartedEvent[] = [];
    const capturedCalls: McpCalledEvent[] = [];
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: (t) => {
        captured.push(t.mcpStart('s1', 'mcp000000001', { durationMs: 99 }));
        captured.push(t.mcpStart('s1', 'mcp000000001', { durationMs: 100 }));
        captured.push(t.mcpStart('s1', 'mcp000000001', { durationMs: 499 }));
        captured.push(t.mcpStart('s1', 'mcp000000001', { durationMs: 500 }));
        capturedCalls.push(t.mcpCall('s1', 'mcp000000001', { durationMs: 50 }));
        capturedCalls.push(t.mcpCall('s1', 'mcp000000001', { durationMs: 100 }));
      },
    });
    const report = analyze(parsed, fx, {
      options: {
        mcpStartWarnMs: 100,
        mcpStartErrorMs: 500,
        mcpCallWarnMs: 50,
        mcpCallErrorMs: 100,
      },
    });
    const r04 = report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-04');
    const byId = new Map(r04.map((f) => [f.id, f]));
    const severityOf = (event: McpStartedEvent | McpCalledEvent) =>
      byId.get(shortHash(`RL-RUN-04:s1:${event.sequence}`))?.severity;
    expect(severityOf(captured[0])).toBeUndefined(); // 99ms below warn
    expect(severityOf(captured[1])).toBe('warn'); // 100ms start boundary
    expect(severityOf(captured[2])).toBe('warn'); // 499ms start
    expect(severityOf(captured[3])).toBe('error'); // 500ms start error boundary
    expect(severityOf(capturedCalls[0])).toBe('warn'); // 50ms call boundary
    expect(severityOf(capturedCalls[1])).toBe('error'); // 100ms call error boundary
    expect(r04).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------
// RL-RUN-05 unused enabled MCP servers per agent
// ---------------------------------------------------------------------------

describe('RL-RUN-05 enabled MCP server never used in complete sessions', () => {
  it('isolates agents and only evaluates complete matched sessions', () => {
    const inventory = makeInventory({
      mcpServers: [
        makeMcp({ id: 'mcp000000001', agent: 'claude', enabled: true }),
        makeMcp({ id: 'mcp000000002', agent: 'claude', enabled: true }),
        makeMcp({ id: 'mcp000000003', agent: 'claude', enabled: false }),
        makeMcp({
          id: 'mcp000000004',
          agent: 'codex',
          enabled: true,
          sourceFile: '~/.codex/config.toml',
        }),
        makeMcp({ id: 'mcp000000005', agent: 'claude', enabled: true }),
        makeMcp({ id: 'mcp000000006', agent: 'claude', enabled: true }),
      ],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 'c1', agent: 'claude', runtimeStartupTokens: 1000 },
        { sessionId: 'c2', agent: 'claude', runtimeStartupTokens: 1000, complete: false },
        {
          sessionId: 'c3',
          agent: 'claude',
          runtimeStartupTokens: 1000,
          fingerprint: 'mismatchfingerprint',
        },
        { sessionId: 'x1', agent: 'codex', runtimeStartupTokens: 1000 },
      ],
      body: (t) => {
        // c1 complete matched claude: uses claude server 1 and codex server 4 (cross-agent use).
        t.mcpStart('c1', 'mcp000000001', { ok: true, durationMs: 1 });
        t.mcpStart('c1', 'mcp000000004', { ok: true, durationMs: 1 });
        // c2 incomplete matched claude: uses server 6, not eligible for RL-RUN-05.
        t.mcpStart('c2', 'mcp000000006', { ok: true, durationMs: 1 });
        // c3 mismatch claude: uses server 2, ignored.
        t.mcpStart('c3', 'mcp000000002', { ok: true, durationMs: 1 });
      },
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    const r05 = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-05');
    const ids = r05.map((f) => f.id).sort();
    expect(ids).toEqual(
      [
        shortHash('RL-RUN-05:mcp000000002'),
        shortHash('RL-RUN-05:mcp000000004'),
        shortHash('RL-RUN-05:mcp000000005'),
        shortHash('RL-RUN-05:mcp000000006'),
      ].sort()
    );
    for (const finding of r05) {
      expect(finding.severity).toBe('info');
      expect(finding.pillar).toBe('rule-hygiene');
      expect(finding.evidence).toContain('eligibleSessions=1');
    }
    const s2 = r05.find((f) => f.id === shortHash('RL-RUN-05:mcp000000002'));
    expect(s2?.evidence).toBe(`server=${shortHash('mcp:mcp000000002')} eligibleSessions=1`);
    expect(s2?.locations).toEqual([{ path: '~/.claude.json' }]);
    const s4 = r05.find((f) => f.id === shortHash('RL-RUN-05:mcp000000004'));
    expect(s4?.evidence).toBe(`server=${shortHash('mcp:mcp000000004')} eligibleSessions=1`);
    expect(s4?.locations).toEqual([{ path: '~/.codex/config.toml' }]);
    // Disabled server 3 is never reported.
    expect(ids).not.toContain(shortHash('RL-RUN-05:mcp000000003'));
    expect(ids).not.toContain(shortHash('RL-RUN-05:mcp000000001'));
  });

  it('only evaluates stdio servers and excludes unsupported URL/unknown transports', () => {
    const inventory = makeInventory({
      mcpServers: [
        makeMcp({ id: 'mcp000000011', agent: 'claude', enabled: true, transport: 'stdio' }),
        makeMcp({
          id: 'mcp000000012',
          agent: 'claude',
          enabled: true,
          transport: 'http',
          urlOriginPath: 'https://example.invalid/mcp',
          commandDisplay: null,
        }),
        makeMcp({
          id: 'mcp000000013',
          agent: 'claude',
          enabled: true,
          transport: 'sse',
          urlOriginPath: 'https://example.invalid/sse',
          commandDisplay: null,
        }),
        makeMcp({
          id: 'mcp000000014',
          agent: 'claude',
          enabled: true,
          transport: 'unknown',
          commandDisplay: null,
        }),
        makeMcp({ id: 'mcp000000015', agent: 'claude', enabled: false, transport: 'stdio' }),
        makeMcp({ id: 'mcp000000016', agent: 'claude', enabled: true, transport: 'stdio' }),
      ],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: (t) => {
        t.mcpStart('s1', 'mcp000000016', { ok: true, durationMs: 1 });
      },
    });
    const report = analyze(parsed, fx);
    const r05 = report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-05');
    expect(r05.map((f) => f.id)).toEqual([shortHash('RL-RUN-05:mcp000000011')]);
    expect(r05[0]?.evidence).toBe(`server=${shortHash('mcp:mcp000000011')} eligibleSessions=1`);
  });

  it('skips stdio records whose command is empty or whitespace-only', () => {
    const inventory = makeInventory({
      mcpServers: [
        makeMcp({
          id: 'mcp000000021',
          agent: 'claude',
          enabled: true,
          transport: 'stdio',
          commandDisplay: null,
        }),
        makeMcp({
          id: 'mcp000000022',
          agent: 'claude',
          enabled: true,
          transport: 'stdio',
          commandDisplay: '   ',
        }),
        makeMcp({
          id: 'mcp000000023',
          agent: 'claude',
          enabled: true,
          transport: 'stdio',
          commandDisplay: 'node',
        }),
      ],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: () => {},
    });
    const report = analyze(parsed, fx);
    const r05 = report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-05');
    expect(r05.map((f) => f.id)).toEqual([shortHash('RL-RUN-05:mcp000000023')]);
  });

  it('does not evaluate RL-RUN-05 when there are no complete matched sessions', () => {
    const inventory = makeInventory({
      mcpServers: [makeMcp({ id: 'mcp000000001', agent: 'claude', enabled: true })],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000, complete: false }],
      body: (t) => {
        t.mcpStart('s1', 'mcp000000001', { ok: true, durationMs: 1 });
      },
    });
    const report = analyze(parsed, fx);
    expect(report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-05')).toEqual([]);
    expect(report.runtime.coverage.incomplete).toBe(true);
    expect(report.runtime.coverage.rulesEvaluated).not.toContain('RL-RUN-05');
  });
});

// ---------------------------------------------------------------------------
// RL-RUN-06 token comparison
// ---------------------------------------------------------------------------

describe('RL-RUN-06 runtime startup tokens vs static estimate', () => {
  it('applies absolute and relative thresholds at boundaries and prioritizes error', () => {
    const fx = makeFixture({ startupTokens: 1000 });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 'sA', runtimeStartupTokens: 2000 },
        { sessionId: 'sB', runtimeStartupTokens: 1500 },
        { sessionId: 'sC', runtimeStartupTokens: 1999 },
        { sessionId: 'sD', runtimeStartupTokens: 6000 },
        { sessionId: 'sE', runtimeStartupTokens: 5999 },
        { sessionId: 'sG', runtimeStartupTokens: 1000 },
      ],
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    const r06 = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-06');
    expect(r06.map((f) => f.id).sort()).toEqual(
      [
        shortHash('RL-RUN-06:sA'),
        shortHash('RL-RUN-06:sD'),
        shortHash('RL-RUN-06:sE'),
      ].sort()
    );
    const byId = new Map(r06.map((f) => [f.id, f]));
    expect(byId.get(shortHash('RL-RUN-06:sA'))?.severity).toBe('warn');
    expect(byId.get(shortHash('RL-RUN-06:sD'))?.severity).toBe('error');
    expect(byId.get(shortHash('RL-RUN-06:sE'))?.severity).toBe('warn');
    expect(byId.get(shortHash('RL-RUN-06:sD'))?.evidence).toBe(
      `static=1000 runtime=6000 abs=5000 rel=5 estimator=${TOKEN_ESTIMATOR_VERSION}`
    );
    expect(byId.get(shortHash('RL-RUN-06:sD'))?.locations).toEqual([
      { path: 'runtime://trace' },
    ]);
    expect(byId.get(shortHash('RL-RUN-06:sD'))?.message).toBe(
      `Session ${sessionRef('sD')} reported runtime startup tokens 6000, deviating from static estimate 1000 (abs=5000, rel=5, estimator=${TOKEN_ESTIMATOR_VERSION}).`
    );

    const comparisons = runtime.tokenComparison;
    expect(comparisons.map((c) => c.sessionRef)).toEqual(
      [...comparisons.map((c) => c.sessionRef)].sort()
    );
    const bySession = new Map(comparisons.map((c) => [c.sessionRef, c]));
    expect(bySession.get(sessionRef('sA'))).toMatchObject({
      status: 'compared',
      severity: 'warn',
      staticStartupTokens: 1000,
      runtimeStartupTokens: 2000,
      deltaAbs: 1000,
      deltaRel: 1,
      baselineEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      traceEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    });
    expect(bySession.get(sessionRef('sB'))).toMatchObject({
      status: 'compared',
      severity: 'ok',
      deltaAbs: 500,
      deltaRel: 0.5,
    });
    expect(bySession.get(sessionRef('sC'))).toMatchObject({
      status: 'compared',
      severity: 'ok',
      deltaAbs: 999,
    });
    expect(bySession.get(sessionRef('sD'))).toMatchObject({
      status: 'compared',
      severity: 'error',
      deltaAbs: 5000,
      deltaRel: 5,
    });
    expect(bySession.get(sessionRef('sG'))).toMatchObject({
      status: 'compared',
      severity: 'ok',
      deltaAbs: 0,
      deltaRel: 0,
    });
  });

  it('requires both absolute and relative thresholds when static > 0', () => {
    const fx = makeFixture({ startupTokens: 1000 });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 's1', runtimeStartupTokens: 1100 },
        { sessionId: 's2', runtimeStartupTokens: 1500 },
        { sessionId: 's3', runtimeStartupTokens: 1400 },
        { sessionId: 's4', runtimeStartupTokens: 1200 },
      ],
    });
    const report = analyze(parsed, fx, {
      options: {
        tokenAbsWarn: 100,
        tokenRelWarn: 0.2,
        tokenAbsError: 500,
        tokenRelError: 0.5,
      },
    });
    const r06 = report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-06');
    const byId = new Map(r06.map((f) => [f.id, f]));
    expect(byId.has(shortHash('RL-RUN-06:s1'))).toBe(false); // abs ok, rel 0.1 below warn
    expect(byId.get(shortHash('RL-RUN-06:s2'))?.severity).toBe('error'); // abs 500 & rel 0.5
    expect(byId.get(shortHash('RL-RUN-06:s3'))?.severity).toBe('warn'); // abs 400, rel 0.4
    expect(byId.get(shortHash('RL-RUN-06:s4'))?.severity).toBe('warn'); // rel boundary 0.2
    expect(r06).toHaveLength(3);
  });

  it('uses absolute-only thresholds and rel=na when static is zero', () => {
    const fx = makeFixture({ startupTokens: 0 });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 's0', runtimeStartupTokens: 999 },
        { sessionId: 's1', runtimeStartupTokens: 1000 },
        { sessionId: 's2', runtimeStartupTokens: 5000 },
        { sessionId: 's3', runtimeStartupTokens: 0 },
      ],
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    const r06 = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-06');
    expect(r06.map((f) => f.id).sort()).toEqual(
      [shortHash('RL-RUN-06:s1'), shortHash('RL-RUN-06:s2')].sort()
    );
    const byId = new Map(r06.map((f) => [f.id, f]));
    expect(byId.get(shortHash('RL-RUN-06:s1'))?.severity).toBe('warn');
    expect(byId.get(shortHash('RL-RUN-06:s1'))?.evidence).toBe(
      `static=0 runtime=1000 abs=1000 rel=na estimator=${TOKEN_ESTIMATOR_VERSION}`
    );
    expect(byId.get(shortHash('RL-RUN-06:s2'))?.severity).toBe('error');
    expect(byId.get(shortHash('RL-RUN-06:s2'))?.evidence).toBe(
      `static=0 runtime=5000 abs=5000 rel=na estimator=${TOKEN_ESTIMATOR_VERSION}`
    );
    for (const comparison of runtime.tokenComparison) {
      expect(comparison.deltaRel).toBeNull();
    }
    const s1 = runtime.tokenComparison.find((c) => c.sessionRef === sessionRef('s1'));
    expect(s1).toMatchObject({
      status: 'compared',
      severity: 'warn',
      deltaAbs: 1000,
      deltaRel: null,
    });
  });

  it('rounds deltaRel to four decimal places', () => {
    const fx = makeFixture({ startupTokens: 700 });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 800 }],
    });
    const report = analyze(parsed, fx, {
      options: {
        tokenAbsWarn: 50,
        tokenRelWarn: 0.1,
        tokenAbsError: 500,
        tokenRelError: 0.5,
      },
    });
    const comparison = report.runtime.tokenComparison[0];
    expect(comparison.deltaAbs).toBe(100);
    expect(comparison.deltaRel).toBe(0.1429);
    const finding = report.runtime.findings.find((f) => f.ruleId === 'RL-RUN-06');
    expect(finding?.severity).toBe('warn');
    expect(finding?.evidence).toContain('rel=0.1429');
  });

  it('applies status priority and emits diagnostics without findings for skipped sessions', () => {
    const fx = makeFixture({ startupTokens: 1000 });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        {
          sessionId: 'm1',
          fingerprint: 'otherfingerprint',
          runtimeStartupTokens: 9999,
          version: 'legacy-v0',
        },
        {
          sessionId: 'i1',
          runtimeStartupTokens: 9999,
          version: 'legacy-v0',
          complete: false,
        },
        {
          sessionId: 'v1',
          runtimeStartupTokens: 9999,
          version: 'legacy-v0',
        },
        {
          sessionId: 't1',
        },
        {
          sessionId: 'c1',
          runtimeStartupTokens: 9999,
        },
      ],
      diagnostics: [
        { code: 'token_estimator_mismatch', sessionRef: sessionRef('m1') },
        { code: 'token_estimator_mismatch', sessionRef: sessionRef('v1') },
        { code: 'token_estimator_mismatch', sessionRef: sessionRef('v1') },
      ],
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    const bySession = new Map(runtime.tokenComparison.map((c) => [c.sessionRef, c]));

    expect(bySession.get(sessionRef('m1'))).toMatchObject({
      status: 'skipped_baseline_mismatch',
      severity: 'skipped',
      runtimeStartupTokens: 9999,
      deltaAbs: null,
      deltaRel: null,
    });
    expect(bySession.get(sessionRef('i1'))).toMatchObject({
      status: 'skipped_incomplete_session',
      severity: 'skipped',
      deltaAbs: null,
      deltaRel: null,
    });
    expect(bySession.get(sessionRef('v1'))).toMatchObject({
      status: 'skipped_version_mismatch',
      severity: 'skipped',
      deltaAbs: null,
      deltaRel: null,
      traceEstimatorVersion: 'legacy-v0',
    });
    expect(bySession.get(sessionRef('t1'))).toMatchObject({
      status: 'skipped_missing_runtime_tokens',
      severity: 'skipped',
      runtimeStartupTokens: null,
      deltaAbs: null,
      deltaRel: null,
    });
    expect(bySession.get(sessionRef('c1'))).toMatchObject({
      status: 'compared',
      severity: 'error',
      deltaAbs: 8999,
      deltaRel: 8.999,
    });

    const r06 = runtime.findings.filter((f) => f.ruleId === 'RL-RUN-06');
    expect(r06.map((f) => f.id)).toEqual([shortHash('RL-RUN-06:c1')]);
    expect(r06[0].severity).toBe('error');

    const diagnostics = runtime.diagnostics;
    expect(
      diagnostics.filter((d) => d.code === 'baseline_mismatch' && d.sessionRef === sessionRef('m1'))
    ).toHaveLength(1);
    expect(
      diagnostics.some(
        (d) => d.code === 'token_estimator_mismatch' && d.sessionRef === sessionRef('m1')
      )
    ).toBe(false);
    expect(
      diagnostics.filter(
        (d) => d.code === 'token_estimator_mismatch' && d.sessionRef === sessionRef('i1')
      )
    ).toHaveLength(1);
    expect(
      diagnostics.filter(
        (d) => d.code === 'token_estimator_mismatch' && d.sessionRef === sessionRef('v1')
      )
    ).toHaveLength(1);
    expect(diagnostics).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Baseline status, mismatch skipping, diagnostics, coverage
// ---------------------------------------------------------------------------

describe('baseline status and mismatch sessions', () => {
  it('skips all rules for mismatch sessions and reports baselineStatus=mismatch', () => {
    const inventory = makeInventory({
      skills: [makeSkill({ id: 'skl000000001', name: 'alpha' })],
      mcpServers: [makeMcp({ id: 'mcp000000001', enabled: true })],
    });
    const fx = makeFixture({ inventory });
    const other = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        {
          sessionId: 's1',
          fingerprint: other,
          runtimeStartupTokens: 99999,
          version: 'legacy-v0',
        },
      ],
      body: (t) => {
        t.instruction('s1', 'missing-inst');
        t.skill('s1', 'skl000000001', { turnId: 't1' });
        t.mcpStart('s1', 'mcp000000001', {
          ok: false,
          durationMs: 99999,
          failureCode: 'timeout',
        });
      },
      diagnostics: [{ code: 'token_estimator_mismatch', sessionRef: sessionRef('s1') }],
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    expect(runtime.traceMeta.baselineStatus).toBe('mismatch');
    expect(runtime.traceMeta.baselineFingerprint).toBe(fx.fingerprint);
    expect(runtime.traceMeta.baselineFingerprint).not.toBe(other);
    expect(runtime.traceMeta.baselineMismatchSessions).toBe(1);
    expect(runtime.sessions[0].baselineStatus).toBe('mismatch');
    expect(runtime.unknownReferences).toEqual([]);
    expect(runtime.skillActivations).toEqual([]);
    expect(runtime.mcpStats).toEqual([]);
    expect(runtime.findings).toEqual([]);
    expect(runtime.coverage.rulesEvaluated).toEqual([]);
    expect(runtime.coverage.matchedSessions).toBe(0);
    expect(runtime.coverage.mismatchSessions).toBe(1);
    expect(runtime.coverage.incomplete).toBe(true);
    expect(runtime.tokenComparison[0].status).toBe('skipped_baseline_mismatch');
    expect(runtime.diagnostics).toEqual([
      { code: 'baseline_mismatch', sessionRef: sessionRef('s1') },
    ]);
  });

  it('reports mixed status and evaluates only matched sessions', () => {
    const inventory = makeInventory({
      mcpServers: [makeMcp({ id: 'mcp000000001', enabled: true })],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 's1', runtimeStartupTokens: 1000 },
        {
          sessionId: 's2',
          fingerprint: 'otherfingerprint',
          runtimeStartupTokens: 50000,
        },
      ],
      body: (t) => {
        // matched complete s1 uses server 1 cleanly.
        t.mcpStart('s1', 'mcp000000001', { ok: true, durationMs: 1 });
        // mismatch s2 has violations that must be ignored.
        t.instruction('s2', 'missing-inst');
        t.mcpStart('s2', 'mcp000000001', {
          ok: false,
          durationMs: 99999,
          failureCode: 'timeout',
        });
      },
    });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    expect(runtime.traceMeta.baselineStatus).toBe('mixed');
    expect(runtime.traceMeta.baselineMismatchSessions).toBe(1);
    expect(runtime.coverage.matchedSessions).toBe(1);
    expect(runtime.coverage.mismatchSessions).toBe(1);
    expect(runtime.coverage.incomplete).toBe(true);
    expect(runtime.unknownReferences).toEqual([]);
    expect(runtime.findings).toEqual([]);
    expect(runtime.mcpStats).toHaveLength(1);
    expect(runtime.mcpStats[0]).toMatchObject({
      serverRef: shortHash('mcp:mcp000000001'),
      starts: 1,
      startFailures: 0,
    });
    expect(runtime.coverage.rulesEvaluated).toEqual([
      'RL-RUN-01',
      'RL-RUN-02',
      'RL-RUN-03',
      'RL-RUN-04',
      'RL-RUN-05',
      'RL-RUN-06',
    ]);
    expect(runtime.diagnostics).toEqual([
      { code: 'baseline_mismatch', sessionRef: sessionRef('s2') },
    ]);
  });

  it('reports baselineStatus=matched when all sessions match', () => {
    const fx = makeFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
    });
    const report = analyze(parsed, fx);
    expect(report.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(report.runtime.traceMeta.baselineMismatchSessions).toBe(0);
    expect(report.runtime.coverage.incomplete).toBe(false);
    expect(report.runtime.coverage.rulesEvaluated).toEqual([
      'RL-RUN-01',
      'RL-RUN-02',
      'RL-RUN-03',
      'RL-RUN-04',
      'RL-RUN-05',
      'RL-RUN-06',
    ]);
  });

  it('handles an empty trace with baselineStatus=none and incomplete coverage', () => {
    const fx = makeFixture();
    const parsed = makeTrace({ fingerprint: fx.fingerprint, sessions: [] });
    const report = analyze(parsed, fx);
    const runtime = report.runtime;
    expect(runtime.traceMeta.baselineStatus).toBe('none');
    expect(runtime.traceMeta.baselineFingerprint).toBe(fx.fingerprint);
    expect(runtime.traceMeta.baselineMismatchSessions).toBe(0);
    expect(runtime.sessions).toEqual([]);
    expect(runtime.tokenComparison).toEqual([]);
    expect(runtime.findings).toEqual([]);
    expect(runtime.diagnostics).toEqual([]);
    expect(runtime.coverage).toEqual({
      incomplete: true,
      completeSessions: 0,
      incompleteSessions: 0,
      matchedSessions: 0,
      mismatchSessions: 0,
      sessionsWithStartupTokens: 0,
      incompleteTurnGroups: 0,
      unmappedSkillActivations: 0,
      rulesEvaluated: [],
    });
    expect(report.scanMeta.traceTruncated).toBe(false);
  });

  it('marks coverage incomplete when only incomplete sessions exist', () => {
    const fx = makeFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000, complete: false }],
    });
    const report = analyze(parsed, fx);
    expect(report.runtime.coverage.completeSessions).toBe(0);
    expect(report.runtime.coverage.incompleteSessions).toBe(1);
    expect(report.runtime.coverage.incomplete).toBe(true);
    expect(report.runtime.coverage.rulesEvaluated).toEqual([
      'RL-RUN-01',
      'RL-RUN-03',
      'RL-RUN-04',
    ]);
    expect(report.runtime.tokenComparison[0].status).toBe('skipped_incomplete_session');
  });

  it('marks coverage incomplete when truncated and dedupes trace_truncated diagnostics', () => {
    const fx = makeFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      truncated: true,
      diagnostics: [{ code: 'trace_truncated' }, { code: 'trace_truncated' }],
    });
    const report = analyze(parsed, fx);
    expect(report.runtime.traceMeta.truncated).toBe(true);
    expect(report.runtime.traceMeta.stopReason).toBe('event_limit');
    expect(report.runtime.coverage.incomplete).toBe(true);
    expect(report.runtime.diagnostics).toEqual([{ code: 'trace_truncated' }]);
    expect(report.scanMeta.traceTruncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Full vs baseline inventory
// ---------------------------------------------------------------------------

describe('fullInventory fingerprint and baselineInventory entity resolution', () => {
  it('uses fullInventory for fingerprint but resolves entities against baselineInventory', () => {
    const globalInstruction = makeInstruction({
      id: 'inst00000001',
      scope: 'global',
      path: '~/.claude/CLAUDE.md',
    });
    const projectInstruction = makeInstruction({
      id: 'inst00000002',
      scope: 'project',
      path: 'CLAUDE.md',
    });
    const fullInventory = makeInventory({
      instructions: [globalInstruction, projectInstruction],
      mode: 'full',
    });
    const baselineInventory = makeInventory({
      instructions: [projectInstruction],
      mode: 'project-only',
    });
    const fullFingerprint = computeBaselineFingerprint(fullInventory);
    const baseline = makeBaseline({ inventory: baselineInventory, startupTokens: 1000 });
    const fx: Fixture = {
      inventory: baselineInventory,
      fingerprint: fullFingerprint,
      baseline,
    };
    const parsed = makeTrace({
      fingerprint: fullFingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: (t) => {
        t.instruction('s1', 'inst00000001');
        t.instruction('s1', 'inst00000002');
      },
    });
    const report = analyze(parsed, fx, {
      fullInventory,
      baselineInventory,
    });
    expect(report.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(report.runtime.traceMeta.baselineFingerprint).toBe(fullFingerprint);
    expect(report.runtime.traceMeta.baselineFingerprint).not.toBe(
      computeBaselineFingerprint(baselineInventory)
    );
    expect(report.runtime.unknownReferences).toEqual([
      {
        kind: 'instruction',
        refHash: shortHash('instruction:inst00000001'),
        count: 1,
        sessions: 1,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Options validation, i18n, sorting and determinism
// ---------------------------------------------------------------------------

describe('TraceOptions validation', () => {
  it('fills defaults and accepts partial valid overrides', () => {
    expect(normalizeTraceOptions()).toEqual({
      mcpStartWarnMs: 2000,
      mcpStartErrorMs: 10000,
      mcpCallWarnMs: 1000,
      mcpCallErrorMs: 5000,
      tokenAbsWarn: 1000,
      tokenRelWarn: 0.2,
      tokenAbsError: 5000,
      tokenRelError: 0.5,
    });
    expect(normalizeTraceOptions({ mcpStartWarnMs: 500 })).toMatchObject({
      mcpStartWarnMs: 500,
      mcpStartErrorMs: 10000,
    });
    expect(
      normalizeTraceOptions({
        mcpStartWarnMs: 0,
        mcpStartErrorMs: 0,
        mcpCallWarnMs: 0,
        mcpCallErrorMs: 0,
        tokenAbsWarn: 0,
        tokenRelWarn: 0,
        tokenAbsError: 0,
        tokenRelError: 0,
      })
    ).toEqual({
      mcpStartWarnMs: 0,
      mcpStartErrorMs: 0,
      mcpCallWarnMs: 0,
      mcpCallErrorMs: 0,
      tokenAbsWarn: 0,
      tokenRelWarn: 0,
      tokenAbsError: 0,
      tokenRelError: 0,
    });
  });

  it('rejects invalid option values with TraceOptionsError', () => {
    const invalid: TraceOptions[] = [
      { mcpStartWarnMs: -1 },
      { mcpCallWarnMs: 1.5 },
      { tokenAbsWarn: Number.NaN },
      { tokenAbsError: Number.POSITIVE_INFINITY },
      { tokenRelWarn: -0.1 },
      { tokenRelError: 1.1 },
      { tokenRelWarn: Number.NaN },
      { mcpStartWarnMs: 20000 },
      { mcpStartErrorMs: 1000 },
      { tokenAbsWarn: 6000 },
      { tokenRelWarn: 0.6 },
      { mcpStartWarnMs: 500, mcpStartErrorMs: 400 },
    ];
    for (const options of invalid) {
      let caught: unknown;
      try {
        normalizeTraceOptions(options);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TraceOptionsError);
      expect((caught as TraceOptionsError).code).toBe('TRACE_INVALID_OPTIONS');
    }
  });

  it('propagates TraceOptionsError from analyzeParsedTrace', () => {
    const fx = makeFixture();
    const parsed = makeTrace({ fingerprint: fx.fingerprint, sessions: [] });
    expect(() => analyze(parsed, fx, { options: { tokenRelError: 2 } })).toThrow(
      TraceOptionsError
    );
  });
});

describe('runtime rule i18n', () => {
  const ruleIds: RuntimeRuleId[] = [
    'RL-RUN-01',
    'RL-RUN-02',
    'RL-RUN-03',
    'RL-RUN-04',
    'RL-RUN-05',
    'RL-RUN-06',
  ];

  it('provides en canonical titles, remediation suggestions, and placeholder templates', () => {
    for (const ruleId of ruleIds) {
      const en = getRuntimeRuleI18n(ruleId, 'en');
      expect(en.title).toBe(RULE_METADATA_RUNTIME[ruleId].title);
      expect(en.shortDescription).toBe(RULE_METADATA_RUNTIME[ruleId].shortDescription);
      expect(en.suggestion).toBe(RULE_METADATA_RUNTIME[ruleId].remediationSummary);
      expect(en.message).toMatch(/\{[A-Za-z0-9_]+\}/);
      expect(en.title.length).toBeGreaterThan(0);
      expect(en.shortDescription.length).toBeGreaterThan(0);
      expect(en.suggestion.length).toBeGreaterThan(0);
    }
  });

  it('provides complete zh-CN copy distinct from en for every rule', () => {
    for (const ruleId of ruleIds) {
      const en = getRuntimeRuleI18n(ruleId, 'en');
      const zh = getRuntimeRuleI18n(ruleId, 'zh-CN');
      expect(zh.title.length).toBeGreaterThan(0);
      expect(zh.shortDescription.length).toBeGreaterThan(0);
      expect(zh.message.length).toBeGreaterThan(0);
      expect(zh.suggestion.length).toBeGreaterThan(0);
      expect(zh.title).not.toBe(en.title);
      expect(zh.shortDescription).not.toBe(en.shortDescription);
      expect(zh.message).not.toBe(en.message);
      expect(zh.suggestion).not.toBe(en.suggestion);
      expect(zh.message).toMatch(/\{[A-Za-z0-9_]+\}/);
      expect(zh.message).not.toBe(en.message);
    }
  });

  it('localizes finding title/message/suggestion while keeping evidence language-neutral', () => {
    const fx = makeFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [{ sessionId: 's1', runtimeStartupTokens: 1000 }],
      body: (t) => {
        t.instruction('s1', 'missing-inst');
      },
    });
    const enReport = analyze(parsed, fx, { locale: 'en' });
    const zhReport = analyze(parsed, fx, { locale: 'zh-CN' });
    const enFinding = enReport.runtime.findings.find((f) => f.ruleId === 'RL-RUN-01');
    const zhFinding = zhReport.runtime.findings.find((f) => f.ruleId === 'RL-RUN-01');
    const zh = getRuntimeRuleI18n('RL-RUN-01', 'zh-CN');
    expect(enFinding?.title).toBe(RULE_METADATA_RUNTIME['RL-RUN-01'].title);
    expect(zhFinding?.title).toBe(zh.title);
    expect(zhFinding?.suggestion).toBe(zh.suggestion);
    expect(zhFinding?.message).not.toBe(enFinding?.message);
    expect(zhFinding?.message).not.toContain('{');
    expect(zhFinding?.message).toContain(shortHash('instruction:missing-inst'));
    expect(zhFinding?.evidence).toBe(enFinding?.evidence);
    expect(zhFinding?.id).toBe(enFinding?.id);
  });
});

describe('deterministic sorting and report assembly', () => {
  it('sorts all report arrays deterministically and produces byte-stable output', () => {
    const inventory = makeInventory({
      instructions: [makeInstruction({ id: 'inst00000001' })],
      skills: [
        makeSkill({ id: 'skl000000001', name: 'alpha' }),
        makeSkill({ id: 'skl000000002', name: 'beta' }),
      ],
      mcpServers: [
        makeMcp({ id: 'mcp000000001', enabled: true }),
        makeMcp({ id: 'mcp000000002', enabled: true }),
        makeMcp({ id: 'mcp000000003', enabled: true }),
      ],
    });
    const fx = makeFixture({ inventory });
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 'z9', runtimeStartupTokens: 1000 },
        { sessionId: 'a1', runtimeStartupTokens: 1000 },
        { sessionId: 'm5', runtimeStartupTokens: 9000 },
      ],
      body: (t) => {
        t.instruction('z9', 'missing-z');
        t.instruction('a1', 'missing-a');
        t.instruction('m5', 'missing-m');
        t.skill('a1', 'skl000000001', { turnId: 't1' });
        t.skill('a1', 'skl000000002', { turnId: 't1' });
        t.mcpCall('a1', 'mcp000000001', {
          ok: false,
          durationMs: 5000,
          failureCode: 'timeout',
        });
        t.mcpStart('z9', 'mcp000000002', { ok: true, durationMs: 2000 });
      },
    });
    const first = analyze(parsed, fx);
    const second = analyze(parsed, fx);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));

    const runtime = first.runtime;
    expect(runtime.sessions.map((s) => s.sessionRef)).toEqual(
      [...runtime.sessions.map((s) => s.sessionRef)].sort()
    );
    expect(runtime.tokenComparison.map((s) => s.sessionRef)).toEqual(
      [...runtime.tokenComparison.map((s) => s.sessionRef)].sort()
    );
    expect(runtime.skillActivations.map((s) => s.skillRef)).toEqual(
      [...runtime.skillActivations.map((s) => s.skillRef)].sort()
    );
    expect(runtime.mcpStats.map((s) => s.serverRef)).toEqual(
      [...runtime.mcpStats.map((s) => s.serverRef)].sort()
    );
    expect(runtime.unknownReferences).toEqual(sortUnknownRefs(runtime.unknownReferences));
    expect(runtime.findings).toEqual([...runtime.findings].sort(compareFindings));
    const severities = runtime.findings.map((f) => f.severity);
    const rank = { error: 0, warn: 1, info: 2 } as const;
    expect(severities).toEqual([...severities].sort((a, b) => rank[a] - rank[b]));

    expect(first.schemaVersion).toBe('1.0');
    expect(first.toolVersion).toBe(fx.baseline.toolVersion);
    expect(first.redacted).toBe(false);
    expect(first.baseline).toBe(fx.baseline);
    expect(first.runtime.schemaVersion).toBe('1.0');
    expect(first.runtime.traceMeta.deterministic).toBe(true);
    expect(first.runtime.eventCounts.total).toBe(parsed.events.length);
    expect(first.runtime.droppedEvents.total).toBe(0);
    expect(first.scanMeta.skippedTooLarge).toEqual(fx.baseline.scanMeta.skippedTooLarge);
  });

  it('sorts diagnostics by code then sessionRef', () => {
    const fx = makeFixture();
    const parsed = makeTrace({
      fingerprint: fx.fingerprint,
      sessions: [
        { sessionId: 'b', fingerprint: 'other' },
        { sessionId: 'a', fingerprint: 'other' },
        { sessionId: 'v2', version: 'legacy-v0' },
        { sessionId: 'v1', version: 'legacy-v0' },
      ],
      truncated: true,
    });
    const report = analyze(parsed, fx);
    const diagnostics = report.runtime.diagnostics;
    expect(diagnostics).toEqual(
      [...diagnostics].sort((x, y) => {
        const a = `${x.code}\u0000${x.sessionRef ?? ''}`;
        const b = `${y.code}\u0000${y.sessionRef ?? ''}`;
        return a < b ? -1 : a > b ? 1 : 0;
      })
    );
    expect(diagnostics.filter((d) => d.code === 'baseline_mismatch')).toHaveLength(2);
    expect(diagnostics.filter((d) => d.code === 'token_estimator_mismatch')).toHaveLength(2);
    expect(diagnostics.filter((d) => d.code === 'trace_truncated')).toEqual([
      { code: 'trace_truncated' },
    ]);
    expect(diagnostics[diagnostics.length - 1]).toEqual({ code: 'trace_truncated' });
  });
});
