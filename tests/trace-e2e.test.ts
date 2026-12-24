import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditInventory } from '../src/analyze/index.js';
import { runCli } from '../src/cli/commands.js';
import { formatSarifReport } from '../src/format/index.js';
import * as browserApi from '../src/index.js';
import { createRiglintMcpRuntime, MAX_TOOL_RESPONSE_BYTES } from '../src/mcp/index.js';
import * as nodeApi from '../src/node.js';
import { registerRiglintExtension } from '../src/pi/index.js';
import type { PiCommandContext, PiExtensionAPI, PiToolDefinition } from '../src/pi/index.js';
import { REPORT_INLINE_SCRIPT, REPORT_SCRIPT_CSP_HASH, renderHtmlReport } from '../src/render/index.js';
import type { RigInventory, RigLintReport } from '../src/types/index.js';
import {
  RULE_METADATA,
  RULE_METADATA_RUNTIME,
  type RigLintTraceReport,
} from '../src/types/index.js';
import { shortHash } from '../src/utils/hash.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

const REPO_ROOT = path.resolve(import.meta.url.startsWith('file:') ? new URL('..', import.meta.url).pathname : process.cwd());

const STATIC_RULE_IDS = [
  'RL-TAX-01',
  'RL-TAX-02',
  'RL-TAX-03',
  'RL-TAX-04',
  'RL-TAX-05',
  'RL-COL-01',
  'RL-COL-02',
  'RL-COL-03',
  'RL-CON-01',
  'RL-REF-01',
  'RL-REF-02',
  'RL-SKL-01',
  'RL-SKL-02',
  'RL-SKL-03',
  'RL-SKL-04',
  'RL-DRF-01',
  'RL-DRF-02',
  'RL-DRF-03',
] as const;

type JsonObject = Record<string, unknown>;

function writeFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function skillMarkdown(name: string, description: string): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    `# ${name}`,
    '',
    'Follow the documented procedure carefully.',
    '',
  ].join('\n');
}

function event(
  kind: string,
  sessionId: string,
  eventId: string,
  sequence: number,
  turnId: string | undefined,
  extra: JsonObject = {},
): JsonObject {
  const base: JsonObject = {
    schemaVersion: 1,
    kind,
    eventId,
    sessionId,
    sequence,
    ...extra,
  };
  if (turnId !== undefined) base.turnId = turnId;
  return base;
}

function sessionStart(
  sessionId: string,
  eventId: string,
  opts: {
    turnId?: string;
    agent?: string;
    fingerprint: string;
    estimator?: string;
    runtimeStartupTokens?: number;
  },
): JsonObject {
  const extra: JsonObject = {
    agent: opts.agent ?? 'claude',
    baselineFingerprint: opts.fingerprint,
    tokenEstimatorVersion: opts.estimator ?? TOKEN_ESTIMATOR_VERSION,
  };
  if (opts.runtimeStartupTokens !== undefined) {
    extra.runtimeStartupTokens = opts.runtimeStartupTokens;
  }
  return event('session_start', sessionId, eventId, 0, opts.turnId, extra);
}

function instructionLoaded(
  sessionId: string,
  eventId: string,
  sequence: number,
  turnId: string | undefined,
  instructionId: string,
  tier: 'always-loaded' | 'conditional' | 'on-demand',
  tokens: number,
): JsonObject {
  return event('instruction_loaded', sessionId, eventId, sequence, turnId, {
    instructionId,
    tier,
    tokens,
  });
}

function skillActivated(
  sessionId: string,
  eventId: string,
  sequence: number,
  turnId: string | undefined,
  skillId: string,
  activationMode: 'startup' | 'trigger' | 'explicit',
): JsonObject {
  return event('skill_activated', sessionId, eventId, sequence, turnId, {
    skillId,
    activationMode,
  });
}

function mcpStarted(
  sessionId: string,
  eventId: string,
  sequence: number,
  turnId: string | undefined,
  mcpServerId: string,
  ok: boolean,
  durationMs: number,
  failureCode?: 'timeout' | 'spawn_error' | 'protocol_error' | 'tool_error' | 'unknown',
): JsonObject {
  const extra: JsonObject = { mcpServerId, ok, durationMs };
  if (failureCode !== undefined) extra.failureCode = failureCode;
  return event('mcp_started', sessionId, eventId, sequence, turnId, extra);
}

function mcpCalled(
  sessionId: string,
  eventId: string,
  sequence: number,
  turnId: string | undefined,
  mcpServerId: string,
  ok: boolean,
  durationMs: number,
  failureCode?: 'timeout' | 'spawn_error' | 'protocol_error' | 'tool_error' | 'unknown',
): JsonObject {
  const extra: JsonObject = { mcpServerId, ok, durationMs };
  if (failureCode !== undefined) extra.failureCode = failureCode;
  return event('mcp_called', sessionId, eventId, sequence, turnId, extra);
}

function sessionEnd(
  sessionId: string,
  eventId: string,
  sequence: number,
  turnId: string | undefined,
  status: 'ok' | 'error' | 'aborted',
): JsonObject {
  return event('session_end', sessionId, eventId, sequence, turnId, { status });
}

function jsonl(events: JsonObject[], trailingLines: string[] = []): string {
  const lines = [...events.map((e) => JSON.stringify(e)), ...trailingLines];
  return `${lines.join('\n')}\n`;
}

function createMockPiApi() {
  const tools = new Map<string, PiToolDefinition>();
  const commands = new Map<string, { handler: (args: string, ctx?: PiCommandContext) => Promise<void> | void }>();
  const messages: Array<{ customType: string; content: string }> = [];
  const notifications: Array<{ message: string; level?: string }> = [];

  const api: PiExtensionAPI = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, cmd) {
      commands.set(name, cmd as never);
    },
    sendMessage(msg) {
      messages.push({ customType: msg.customType, content: msg.content });
    },
  };

  return { api, tools, commands, messages, notifications };
}

let tmpRoot: string;
let projectDir: string;
let homeDir: string;
let fullInventory: RigInventory;
let baselineInventory: RigInventory;
let baseline: RigLintReport;
let fullFingerprint: string;
let staticTokens: number;
let deviatedTokens: number;

let projectInstructionId: string;
let skillAId: string;
let skillBId: string;
let activeServerId: string;
let slowServerId: string;
let unusedServerId: string;

let mainTracePath: string;
let mainTraceText: string;
let edgeTracePath: string;
let edgeTraceText: string;
let largeTraceText: string;

const env = (): Record<string, string | undefined> => ({ HOME: homeDir });

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'riglint-trace-e2e-'));
  projectDir = path.join(tmpRoot, 'project');
  homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  writeFile(projectDir, 'CLAUDE.md', '# Trace E2E Project\n\nAlways run tests before finishing.\n');
  writeFile(
    projectDir,
    '.claude/skills/pr-review-a/SKILL.md',
    skillMarkdown(
      'pr-review-a',
      'Review pull request code changes for bugs, security issues, and maintainability defects.',
    ),
  );
  writeFile(
    projectDir,
    '.claude/skills/pr-review-b/SKILL.md',
    skillMarkdown(
      'pr-review-b',
      'Review pull request code changes for security issues, bugs, and maintainability defects.',
    ),
  );
  writeFile(
    projectDir,
    '.mcp.json',
    JSON.stringify({
      mcpServers: {
        'active-srv': { command: 'npx', args: ['-y', 'active-srv'] },
        'slow-srv': { command: 'npx', args: ['-y', 'slow-srv'] },
        'unused-srv': { command: 'npx', args: ['-y', 'unused-srv'] },
      },
    }),
  );

  writeFile(homeDir, '.claude/CLAUDE.md', '# Global Rules\n\nPrefer small diffs.\n');
  writeFile(
    homeDir,
    '.claude/skills/global-helper/SKILL.md',
    skillMarkdown('global-helper', 'Format changelog entries and release notes for maintainers.'),
  );

  fullInventory = nodeApi.scanRig({
    projectRoot: projectDir,
    includeProject: true,
    includeGlobal: true,
    homeDir,
    env: env(),
  });
  baselineInventory = browserApi.filterInventory(fullInventory, {});
  fullFingerprint = browserApi.computeBaselineFingerprint(fullInventory);
  baseline = auditInventory(baselineInventory, {
    lang: 'en',
    generatedAt: null,
    toolVersion: '0.2.1',
  });

  expect(baseline.collisions.some((pair) =>
    (pair.skillA === 'pr-review-a' && pair.skillB === 'pr-review-b') ||
    (pair.skillA === 'pr-review-b' && pair.skillB === 'pr-review-a'),
  )).toBe(true);

  const manifest = browserApi.getBaselineManifest(fullInventory);
  expect(manifest.fingerprint).toBe(fullFingerprint);
  expect(manifest.entities.length).toBeGreaterThan(0);

  const projectInstruction = baselineInventory.instructions.find((i) => i.scope === 'project');
  expect(projectInstruction).toBeDefined();
  projectInstructionId = projectInstruction!.id;

  const skillA = baselineInventory.skills.find((s) => s.scope === 'project' && s.name === 'pr-review-a');
  const skillB = baselineInventory.skills.find((s) => s.scope === 'project' && s.name === 'pr-review-b');
  expect(skillA).toBeDefined();
  expect(skillB).toBeDefined();
  skillAId = skillA!.id;
  skillBId = skillB!.id;

  const active = baselineInventory.mcpServers.find((m) => m.scope === 'project' && m.name === 'active-srv');
  const slow = baselineInventory.mcpServers.find((m) => m.scope === 'project' && m.name === 'slow-srv');
  const unused = baselineInventory.mcpServers.find((m) => m.scope === 'project' && m.name === 'unused-srv');
  expect(active).toBeDefined();
  expect(slow).toBeDefined();
  expect(unused).toBeDefined();
  activeServerId = active!.id;
  slowServerId = slow!.id;
  unusedServerId = unused!.id;

  staticTokens = baseline.contextTax.totalEstimatedStartupTokens;
  deviatedTokens = staticTokens + Math.max(2000, Math.ceil(staticTokens * 0.25));
  expect(deviatedTokens).toBeGreaterThan(staticTokens);

  const mainEvents: JsonObject[] = [
    // S1: complete matched session with collisions, MCP failures/latency,
    // unknown references, and a token deviation.
    sessionStart('sess-alpha', 'alpha-0', {
      turnId: 'turn-1',
      fingerprint: fullFingerprint,
      runtimeStartupTokens: deviatedTokens,
    }),
    instructionLoaded('sess-alpha', 'alpha-1', 1, 'turn-1', projectInstructionId, 'always-loaded', 100),
    skillActivated('sess-alpha', 'alpha-2', 2, 'turn-1', skillAId, 'trigger'),
    skillActivated('sess-alpha', 'alpha-3', 3, 'turn-1', skillBId, 'trigger'),
    mcpStarted('sess-alpha', 'alpha-4', 4, 'turn-1', activeServerId, false, 12000, 'spawn_error'),
    mcpCalled('sess-alpha', 'alpha-5', 5, 'turn-1', activeServerId, true, 1500),
    mcpStarted('sess-alpha', 'alpha-6', 6, 'turn-1', slowServerId, true, 2500),
    instructionLoaded('sess-alpha', 'alpha-7', 7, 'turn-1', 'ffffffffffff', 'conditional', 20),
    skillActivated('sess-alpha', 'alpha-8', 8, 'turn-1', 'eeeeeeeeeeee', 'trigger'),
    mcpCalled('sess-alpha', 'alpha-9', 9, 'turn-1', 'dddddddddddd', false, 50, 'tool_error'),
    sessionEnd('sess-alpha', 'alpha-10', 10, 'turn-1', 'ok'),

    // S2: complete matched session with matching startup tokens.
    sessionStart('sess-beta', 'beta-0', {
      turnId: 'turn-2',
      fingerprint: fullFingerprint,
      runtimeStartupTokens: staticTokens,
    }),
    skillActivated('sess-beta', 'beta-1', 1, 'turn-2', skillAId, 'explicit'),
    mcpCalled('sess-beta', 'beta-2', 2, 'turn-2', activeServerId, true, 100),
    sessionEnd('sess-beta', 'beta-3', 3, 'turn-2', 'ok'),
  ];
  mainTraceText = jsonl(mainEvents, ['{"kind":"skill_activated", not-json']);
  mainTracePath = path.join(tmpRoot, 'main-trace.jsonl');
  fs.writeFileSync(mainTracePath, mainTraceText, 'utf8');

  const edgeEvents: JsonObject[] = [
    // E1: complete matched session with estimator version mismatch.
    sessionStart('sess-ver', 'e1-0', {
      turnId: 't-ver',
      fingerprint: fullFingerprint,
      estimator: 'heuristic-v0',
      runtimeStartupTokens: staticTokens,
    }),
    skillActivated('sess-ver', 'e1-1', 1, 't-ver', skillAId, 'startup'),
    sessionEnd('sess-ver', 'e1-2', 2, 't-ver', 'ok'),

    // E2: complete session with baseline fingerprint mismatch.
    sessionStart('sess-mismatch', 'e2-0', {
      turnId: 't-mis',
      fingerprint: 'b'.repeat(64),
      runtimeStartupTokens: staticTokens,
    }),
    skillActivated('sess-mismatch', 'e2-1', 1, 't-mis', skillAId, 'trigger'),
    sessionEnd('sess-mismatch', 'e2-2', 2, 't-mis', 'ok'),

    // E3: incomplete session (missing session_end, missing turnId, duplicate
    // eventId, sequence regression, then valid events).
    sessionStart('sess-edge', 'e3-0', {
      turnId: 't-edge',
      fingerprint: fullFingerprint,
      runtimeStartupTokens: staticTokens,
    }),
    skillActivated('sess-edge', 'e3-1', 1, undefined, skillAId, 'trigger'),
    skillActivated('sess-edge', 'e3-1', 2, 't-edge', skillBId, 'trigger'),
    skillActivated('sess-edge', 'e3-2', 1, 't-edge', skillBId, 'trigger'),
    skillActivated('sess-edge', 'e3-3', 2, 't-edge', skillBId, 'trigger'),
  ];
  edgeTraceText = jsonl(edgeEvents);
  edgeTracePath = path.join(tmpRoot, 'edge-trace.jsonl');
  fs.writeFileSync(edgeTracePath, edgeTraceText, 'utf8');

  // A large but well-formed trace to force MCP compaction (120 sessions).
  const bulkEvents: JsonObject[] = [];
  for (let i = 0; i < 120; i += 1) {
    const sessionId = `bulk-session-${i}`;
    const turnId = `bulk-turn-${i}`;
    const unknownInstructionId = `f${i.toString(16).padStart(11, '0')}`;
    bulkEvents.push(
      sessionStart(sessionId, `bulk-${i}-0`, {
        turnId,
        fingerprint: fullFingerprint,
        runtimeStartupTokens: staticTokens,
      }),
      instructionLoaded(sessionId, `bulk-${i}-1`, 1, turnId, unknownInstructionId, 'conditional', 10),
      skillActivated(sessionId, `bulk-${i}-2`, 2, turnId, skillAId, 'trigger'),
      sessionEnd(sessionId, `bulk-${i}-3`, 3, turnId, 'ok'),
    );
  }
  largeTraceText = jsonl(bulkEvents);
});

afterAll(() => {
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe('trace analysis real chain (parse -> analyze -> redact -> format)', () => {
  it('runs parseTraceText, analyzeParsedTrace, analyzeRuntimeTrace and redactTraceReport end to end', () => {
    const parsed = browserApi.parseTraceText(mainTraceText);
    expect(parsed.meta.acceptedEvents).toBe(15);
    expect(parsed.meta.physicalLines).toBe(16);
    expect(parsed.meta.linesProcessed).toBe(16);
    expect(parsed.droppedEvents.total).toBe(1);
    expect(parsed.droppedEvents.byReason.invalid_json).toBe(1);

    const fromParsed = browserApi.analyzeParsedTrace(parsed, {
      baseline,
      baselineInventory,
      fullInventory,
      locale: 'en',
    });
    const fromTrace = browserApi.analyzeRuntimeTrace({
      traceText: mainTraceText,
      baseline,
      baselineInventory,
      fullInventory,
      locale: 'en',
    });
    expect(fromParsed).toEqual(fromTrace);

    const raw = fromTrace;
    expect(raw.schemaVersion).toBe('1.0');
    expect(raw.redacted).toBe(false);
    expect(raw.baseline.redacted).toBe(false);

    // trace meta
    expect(raw.runtime.traceMeta).toMatchObject({
      schemaVersion: '1.0',
      baselineFingerprint: fullFingerprint,
      tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      baselineStatus: 'matched',
      truncated: false,
      stopReason: 'eof',
      deterministic: true,
      acceptedEvents: 15,
      physicalLines: 16,
      linesProcessed: 16,
      totalSessions: 2,
      completeSessions: 2,
      incompleteSessions: 0,
      baselineMismatchSessions: 0,
    });
    expect(raw.runtime.traceMeta.inputBytes).toBe(Buffer.byteLength(mainTraceText, 'utf8'));

    // event counts
    expect(raw.runtime.eventCounts).toEqual({
      session_start: 2,
      instruction_loaded: 2,
      skill_activated: 4,
      mcp_started: 2,
      mcp_called: 3,
      session_end: 2,
      total: 15,
    });

    // complete observation window coverage
    expect(raw.runtime.coverage).toEqual({
      incomplete: false,
      completeSessions: 2,
      incompleteSessions: 0,
      matchedSessions: 2,
      mismatchSessions: 0,
      sessionsWithStartupTokens: 2,
      incompleteTurnGroups: 0,
      unmappedSkillActivations: 0,
      rulesEvaluated: ['RL-RUN-01', 'RL-RUN-02', 'RL-RUN-03', 'RL-RUN-04', 'RL-RUN-05', 'RL-RUN-06'],
    });
    expect(raw.runtime.diagnostics).toEqual([]);
    expect(raw.runtime.droppedEvents.total).toBe(1);
    expect(raw.runtime.droppedEvents.byReason.invalid_json).toBe(1);

    // findings: sorted by severity, then ruleId ASCII, then id ASCII.
    const findings = raw.runtime.findings;
    const byRule = (ruleId: string) => findings.filter((f) => f.ruleId === ruleId);
    expect(byRule('RL-RUN-01')).toHaveLength(3);
    expect(byRule('RL-RUN-02')).toHaveLength(1);
    expect(byRule('RL-RUN-03')).toHaveLength(2);
    expect(byRule('RL-RUN-04')).toHaveLength(3);
    expect(byRule('RL-RUN-05')).toHaveLength(1);
    expect(byRule('RL-RUN-06')).toHaveLength(1);
    expect(findings).toHaveLength(11);

    expect(byRule('RL-RUN-02')[0].severity).toBe('error');
    expect(byRule('RL-RUN-02')[0].locations[0]?.path).toBe('runtime://trace');
    expect(byRule('RL-RUN-03').map((f) => f.severity).sort()).toEqual(['error', 'warn']);
    expect(byRule('RL-RUN-04').map((f) => f.severity).sort()).toEqual(['error', 'warn', 'warn']);
    expect(byRule('RL-RUN-05')[0].severity).toBe('info');
    expect(byRule('RL-RUN-06')[0].severity).toBe('warn');
    for (const f of findings) {
      expect(f.id).toMatch(/^[0-9a-f]{12}$/);
      expect(f.evidence).toBeTruthy();
    }

    const severityRank: Record<string, number> = { error: 0, warn: 1, info: 2 };
    const sortedCopy = [...findings].sort((a, b) => {
      const sev = severityRank[a.severity] - severityRank[b.severity];
      if (sev !== 0) return sev;
      if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      return 0;
    });
    expect(findings.map((f) => f.id)).toEqual(sortedCopy.map((f) => f.id));

    // unknown references
    expect(raw.runtime.unknownReferences).toHaveLength(3);
    expect(raw.runtime.unknownReferences.every((u) => u.count === 1 && u.sessions === 1)).toBe(true);
    expect(raw.runtime.unknownReferences.map((u) => `${u.kind}:${u.refHash}`)).toEqual(
      [...raw.runtime.unknownReferences]
        .sort((a, b) => (a.refHash < b.refHash ? -1 : a.refHash > b.refHash ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
        .map((u) => `${u.kind}:${u.refHash}`),
    );
    expect(raw.runtime.unknownReferences.find((u) => u.kind === 'instruction')?.refHash).toBe(
      shortHash('instruction:ffffffffffff'),
    );
    expect(raw.runtime.unknownReferences.find((u) => u.kind === 'skill')?.refHash).toBe(
      shortHash('skill:eeeeeeeeeeee'),
    );
    expect(raw.runtime.unknownReferences.find((u) => u.kind === 'mcp')?.refHash).toBe(
      shortHash('mcp:dddddddddddd'),
    );

    // MCP stats: sorted by serverRef.
    const mcpStats = raw.runtime.mcpStats;
    expect(mcpStats).toHaveLength(3);
    expect(mcpStats.map((s) => s.serverRef)).toEqual(
      [...mcpStats].map((s) => s.serverRef).sort(),
    );
    const activeStat = mcpStats.find((s) => s.serverRef === shortHash(`mcp:${activeServerId}`))!;
    expect(activeStat).toMatchObject({
      starts: 1,
      startFailures: 1,
      calls: 2,
      callFailures: 0,
      maxStartDurationMs: 12000,
      maxCallDurationMs: 1500,
      sessions: 2,
      unknown: false,
    });
    const slowStat = mcpStats.find((s) => s.serverRef === shortHash(`mcp:${slowServerId}`))!;
    expect(slowStat).toMatchObject({ starts: 1, calls: 0, maxStartDurationMs: 2500, unknown: false });
    const unknownStat = mcpStats.find((s) => s.unknown)!;
    expect(unknownStat).toMatchObject({
      serverRef: shortHash('mcp:dddddddddddd'),
      starts: 0,
      calls: 1,
      callFailures: 1,
      maxCallDurationMs: 50,
      unknown: true,
    });

    // skill activation stats: sorted by skillRef.
    const skills = raw.runtime.skillActivations;
    expect(skills.map((s) => s.skillRef)).toEqual([...skills].map((s) => s.skillRef).sort());
    const skillAStat = skills.find((s) => s.skillRef === shortHash('skillgroup:pr-review-a'))!;
    expect(skillAStat).toMatchObject({
      activations: 2,
      sessions: 2,
      turns: 2,
      modes: { startup: 0, trigger: 1, explicit: 1 },
      unknown: false,
    });
    const skillBStat = skills.find((s) => s.skillRef === shortHash('skillgroup:pr-review-b'))!;
    expect(skillBStat).toMatchObject({
      activations: 1,
      sessions: 1,
      turns: 1,
      modes: { startup: 0, trigger: 1, explicit: 0 },
      unknown: false,
    });
    const unknownSkillStat = skills.find((s) => s.unknown)!;
    expect(unknownSkillStat).toMatchObject({
      skillRef: shortHash('skill:eeeeeeeeeeee'),
      activations: 1,
      sessions: 1,
      turns: 1,
      unknown: true,
    });

    // token comparison: sorted by sessionRef, token deviation detected.
    const comparisons = raw.runtime.tokenComparison;
    expect(comparisons).toHaveLength(2);
    expect(comparisons.map((c) => c.sessionRef)).toEqual([...comparisons].map((c) => c.sessionRef).sort());
    const alphaRef = shortHash('session:sess-alpha');
    const betaRef = shortHash('session:sess-beta');
    const alphaComparison = comparisons.find((c) => c.sessionRef === alphaRef)!;
    expect(alphaComparison).toMatchObject({
      status: 'compared',
      severity: 'warn',
      staticStartupTokens: staticTokens,
      runtimeStartupTokens: deviatedTokens,
      deltaAbs: deviatedTokens - staticTokens,
      baselineEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      traceEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    });
    expect(alphaComparison.deltaRel).toBeCloseTo((deviatedTokens - staticTokens) / staticTokens, 3);
    const betaComparison = comparisons.find((c) => c.sessionRef === betaRef)!;
    expect(betaComparison).toMatchObject({
      status: 'compared',
      severity: 'ok',
      staticStartupTokens: staticTokens,
      runtimeStartupTokens: staticTokens,
      deltaAbs: 0,
      deltaRel: 0,
    });

    // sessions: sorted by sessionRef.
    const sessions = raw.runtime.sessions;
    expect(sessions).toHaveLength(2);
    expect(sessions.map((s) => s.sessionRef)).toEqual([...sessions].map((s) => s.sessionRef).sort());
    const alphaSession = sessions.find((s) => s.sessionRef === alphaRef)!;
    expect(alphaSession).toMatchObject({
      agent: 'claude',
      baselineStatus: 'matched',
      complete: true,
      endStatus: 'ok',
      eventCount: 11,
      instructionLoads: 2,
      skillActivations: 3,
      mcpStarts: 2,
      mcpCalls: 2,
      runtimeStartupTokens: deviatedTokens,
      tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    });
    const betaSession = sessions.find((s) => s.sessionRef === betaRef)!;
    expect(betaSession).toMatchObject({
      agent: 'claude',
      baselineStatus: 'matched',
      complete: true,
      endStatus: 'ok',
      eventCount: 4,
      skillActivations: 1,
      mcpCalls: 1,
      runtimeStartupTokens: staticTokens,
    });

    // Redaction
    const redacted = browserApi.redactTraceReport(raw, { homeDirs: [homeDir] });
    expect(redacted.redacted).toBe(true);
    expect(redacted.baseline.redacted).toBe(true);
    expect(redacted.runtime.findings).toHaveLength(11);
    expect(redacted.runtime.traceMeta.baselineFingerprint).toBe(fullFingerprint);
    const redactedJson = JSON.stringify(redacted);
    for (const secret of [
      projectDir,
      homeDir,
      projectInstructionId,
      skillAId,
      skillBId,
      activeServerId,
      slowServerId,
      unusedServerId,
      'sess-alpha',
      'sess-beta',
      'turn-1',
      'turn-2',
      'ffffffffffff',
      'eeeeeeeeeeee',
      'dddddddddddd',
    ]) {
      expect(redactedJson, `redacted report leaked ${secret}`).not.toContain(secret);
    }
  });

  it('formats the redacted report as terminal, markdown, SARIF and HTML without leaks', () => {
    const raw = browserApi.analyzeRuntimeTrace({
      traceText: mainTraceText,
      baseline,
      baselineInventory,
      fullInventory,
      locale: 'en',
    });
    const report = browserApi.redactTraceReport(raw, { homeDirs: [homeDir] });

    const terminal = browserApi.formatTraceTerminalReport(report, { lang: 'en', color: false });
    expect(terminal).toContain('RL-RUN-02');
    expect(terminal).toContain('RL-RUN-03');
    expect(terminal).toContain('RL-RUN-06');

    const markdown = browserApi.formatTraceMarkdownReport(report, { lang: 'en' });
    expect(markdown).toContain('# Runtime trace report');
    expect(markdown).toContain('## Static baseline summary');
    expect(markdown).toContain('RL-RUN-02');
    expect(markdown).toContain('RL-RUN-03');

    const sarifText = browserApi.formatTraceSarifReport(report);
    const sarif = JSON.parse(sarifText) as {
      runs: Array<{
        tool: { driver: { rules: Array<{ id: string }> } };
        results: Array<{ ruleId: string }>;
      }>;
    };
    const ruleIds = sarif.runs[0].tool.driver.rules.map((r) => r.id);
    expect(ruleIds).toHaveLength(24);
    for (const id of ['RL-RUN-01', 'RL-RUN-02', 'RL-RUN-03', 'RL-RUN-04', 'RL-RUN-05', 'RL-RUN-06']) {
      expect(ruleIds).toContain(id);
    }
    expect(sarif.runs[0].results.some((r) => r.ruleId === 'RL-RUN-02')).toBe(true);
    expect(sarifText).not.toContain(projectDir);
    expect(sarifText).not.toContain('sess-alpha');

    const html = browserApi.renderTraceHtmlReport(report, { lang: 'en', generatedAt: null });
    expect(html).toContain(`script-src 'sha256-${REPORT_SCRIPT_CSP_HASH}'`);
    expect(html).toContain(`<script>${REPORT_INLINE_SCRIPT}</script>`);
    expect(html).toContain('id="riglint-data"');
    expect(html.match(/<script\b/g)?.length).toBe(3);
    expect(html).toContain('RL-RUN-02');
    expect(html).not.toContain(projectDir);
    expect(html).not.toContain(homeDir);
  });

  it('handles version mismatch, baseline mismatch, missing turnId/session_end, duplicate events and sequence regression', () => {
    const raw = browserApi.analyzeRuntimeTrace({
      traceText: edgeTraceText,
      baseline,
      baselineInventory,
      fullInventory,
      locale: 'en',
    });

    expect(raw.runtime.droppedEvents.total).toBe(2);
    expect(raw.runtime.droppedEvents.byReason.duplicate_event_id).toBe(1);
    expect(raw.runtime.droppedEvents.byReason.sequence_regression).toBe(1);

    expect(raw.runtime.traceMeta).toMatchObject({
      baselineStatus: 'mixed',
      baselineMismatchSessions: 1,
      totalSessions: 3,
      completeSessions: 2,
      incompleteSessions: 1,
      acceptedEvents: 9,
      physicalLines: 11,
    });

    expect(raw.runtime.coverage).toMatchObject({
      incomplete: true,
      completeSessions: 2,
      incompleteSessions: 1,
      matchedSessions: 2,
      mismatchSessions: 1,
      incompleteTurnGroups: 1,
      sessionsWithStartupTokens: 3,
      rulesEvaluated: ['RL-RUN-01', 'RL-RUN-02', 'RL-RUN-03', 'RL-RUN-04', 'RL-RUN-05', 'RL-RUN-06'],
    });

    const verRef = shortHash('session:sess-ver');
    const mismatchRef = shortHash('session:sess-mismatch');
    const edgeRef = shortHash('session:sess-edge');
    expect(raw.runtime.diagnostics).toEqual([
      { code: 'baseline_mismatch', sessionRef: mismatchRef },
      { code: 'token_estimator_mismatch', sessionRef: verRef },
    ]);

    const comparisonByRef = new Map(raw.runtime.tokenComparison.map((c) => [c.sessionRef, c]));
    expect(comparisonByRef.get(verRef)?.status).toBe('skipped_version_mismatch');
    expect(comparisonByRef.get(mismatchRef)?.status).toBe('skipped_baseline_mismatch');
    expect(comparisonByRef.get(edgeRef)?.status).toBe('skipped_incomplete_session');
    expect(raw.runtime.findings.some((f) => f.ruleId === 'RL-RUN-06')).toBe(false);
    expect(raw.runtime.findings.some((f) => f.ruleId === 'RL-RUN-02')).toBe(false);

    // Only the single complete matched session is eligible for RL-RUN-05.
    const unusedFindings = raw.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-05');
    expect(unusedFindings).toHaveLength(3);
    expect(unusedFindings.every((f) => f.severity === 'info')).toBe(true);

    const sessionsByRef = new Map(raw.runtime.sessions.map((s) => [s.sessionRef, s]));
    expect(sessionsByRef.get(verRef)).toMatchObject({
      baselineStatus: 'matched',
      complete: true,
      tokenEstimatorVersion: 'heuristic-v0',
    });
    expect(sessionsByRef.get(mismatchRef)).toMatchObject({
      baselineStatus: 'mismatch',
      complete: true,
    });
    expect(sessionsByRef.get(edgeRef)).toMatchObject({
      baselineStatus: 'matched',
      complete: false,
      endStatus: null,
      eventCount: 3,
      skillActivations: 2,
    });

    // Mismatch sessions are excluded from event stats: skillA has E1 (matched)
    // and E3 (matched, missing turnId); E2 is excluded.
    const skills = raw.runtime.skillActivations;
    const skillAStat = skills.find((s) => s.skillRef === shortHash('skillgroup:pr-review-a'))!;
    expect(skillAStat).toMatchObject({
      activations: 2,
      sessions: 2,
      turns: 1,
      modes: { startup: 1, trigger: 1, explicit: 0 },
    });
    const skillBStat = skills.find((s) => s.skillRef === shortHash('skillgroup:pr-review-b'))!;
    expect(skillBStat).toMatchObject({ activations: 1, sessions: 1, turns: 1 });
  });
});

describe('riglint trace CLI real chain', () => {
  async function execCli(argv: string[]) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(argv, {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
      isTty: false,
      env: { NO_COLOR: '1', HOME: homeDir },
      cwd: projectDir,
    });
    return { code, stdout, stderr };
  }

  it('--json emits a redacted RigLintTraceReport and exits 0', async () => {
    const result = await execCli(['trace', mainTracePath, projectDir, '--json', '--deterministic']);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as RigLintTraceReport;
    expect(report.schemaVersion).toBe('1.0');
    expect(report.redacted).toBe(true);
    expect(report.baseline.redacted).toBe(true);
    expect(report.runtime.coverage.incomplete).toBe(false);
    expect(report.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(report.runtime.traceMeta.baselineFingerprint).toBe(fullFingerprint);
    expect(report.runtime.findings.some((f) => f.ruleId === 'RL-RUN-02')).toBe(true);
    expect(report.runtime.droppedEvents.byReason.invalid_json).toBe(1);
    expect(result.stdout).not.toContain(projectDir);
    expect(result.stdout).not.toContain(homeDir);
    expect(result.stdout).not.toContain('sess-alpha');
    expect(result.stdout).not.toContain(projectInstructionId);
  });

  it('gates with exit 2 for --strict and --fail-on warn', async () => {
    const strict = await execCli(['trace', mainTracePath, projectDir, '--json', '--strict']);
    expect(strict.code).toBe(2);
    expect(JSON.parse(strict.stdout).redacted).toBe(true);

    const failOnWarn = await execCli(['trace', mainTracePath, projectDir, '--json', '--fail-on', 'warn']);
    expect(failOnWarn.code).toBe(2);
    expect(JSON.parse(failOnWarn.stdout).redacted).toBe(true);
  });

  it('rejects --no-redact and missing trace files with exit 1', async () => {
    const noRedact = await execCli(['trace', mainTracePath, projectDir, '--no-redact']);
    expect(noRedact.code).toBe(1);
    expect(noRedact.stdout).toBe('');
    expect(noRedact.stderr).toContain('--no-redact');

    const missingPath = path.join(tmpRoot, 'does-not-exist.jsonl');
    const missing = await execCli(['trace', missingPath, projectDir, '--json']);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('Trace file is not readable.');
    expect(missing.stderr).not.toContain(missingPath);
  });

  it('treats line-level invalid JSON as a dropped event and still exits 0', async () => {
    const result = await execCli(['trace', mainTracePath, projectDir, '--json', '--deterministic']);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as RigLintTraceReport;
    expect(report.runtime.droppedEvents.total).toBe(1);
    expect(report.runtime.droppedEvents.byReason.invalid_json).toBe(1);
    expect(report.runtime.traceMeta.acceptedEvents).toBe(15);
  });

  it('--project-only and --global-only use one full scan plus filterInventory with the full fingerprint', async () => {
    const projectOnly = await execCli([
      'trace',
      mainTracePath,
      projectDir,
      '--json',
      '--deterministic',
      '--project-only',
    ]);
    expect(projectOnly.code).toBe(0);
    const projectReport = JSON.parse(projectOnly.stdout) as RigLintTraceReport;
    expect(projectReport.baseline.mode).toBe('project-only');
    expect(projectReport.baseline.summary.instructionFiles).toBe(1);
    expect(projectReport.baseline.summary.skills).toBe(2);
    expect(projectReport.baseline.summary.mcpServers).toBe(3);
    expect(projectReport.runtime.traceMeta.baselineFingerprint).toBe(fullFingerprint);
    expect(projectReport.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(projectReport.runtime.coverage.incomplete).toBe(false);

    const globalOnly = await execCli([
      'trace',
      mainTracePath,
      projectDir,
      '--json',
      '--deterministic',
      '--global-only',
    ]);
    expect(globalOnly.code).toBe(0);
    const globalReport = JSON.parse(globalOnly.stdout) as RigLintTraceReport;
    expect(globalReport.baseline.mode).toBe('global-only');
    expect(globalReport.baseline.summary.instructionFiles).toBe(1);
    expect(globalReport.baseline.summary.skills).toBe(1);
    expect(globalReport.baseline.summary.mcpServers).toBe(0);
    expect(globalReport.runtime.traceMeta.baselineFingerprint).toBe(fullFingerprint);
    expect(globalReport.runtime.traceMeta.baselineStatus).toBe('matched');
  });
});

describe('MCP riglint_runtime_trace real chain', () => {
  it('runs the real analyzer and returns a redacted compacted payload within 18 KiB', () => {
    const runtime = createRiglintMcpRuntime({
      outputDir: null,
      cwd: projectDir,
      homeDir,
      env: env(),
      toolVersion: '0.2.1',
    });
    const result = runtime.callTool('riglint_runtime_trace', {
      traceText: mainTraceText,
      targetDir: projectDir,
      deterministic: true,
      lang: 'en',
    });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);

    const payload = JSON.parse(text) as RigLintTraceReport;
    expect(payload.redacted).toBe(true);
    expect(payload.baseline.redacted).toBe(true);
    expect(payload.runtime.compacted).toBe(true);
    expect(payload.runtime.totals).toEqual({
      totalSessions: 2,
      totalEvents: 15,
      totalSkillActivations: 4,
      totalMcpServers: 3,
      totalUnknownRefs: 3,
      totalDroppedEvents: 1,
    });
    expect(payload.runtime.traceMeta).toMatchObject({
      baselineFingerprint: fullFingerprint,
      baselineStatus: 'matched',
      totalSessions: 2,
      acceptedEvents: 15,
    });
    expect(payload.runtime.coverage).toBeDefined();
    expect(payload.runtime.droppedEvents.byReason.invalid_json).toBe(1);
    expect(payload.runtime.findings.some((f) => f.ruleId === 'RL-RUN-02')).toBe(true);
    for (const secret of [projectDir, homeDir, 'sess-alpha', projectInstructionId, skillAId]) {
      expect(text).not.toContain(secret);
    }
  });

  it('compacts a large trace while preserving totals, traceMeta, coverage and droppedEvents', () => {
    const runtime = createRiglintMcpRuntime({
      outputDir: null,
      cwd: projectDir,
      homeDir,
      env: env(),
      toolVersion: '0.2.1',
    });
    const result = runtime.callTool('riglint_runtime_trace', {
      traceText: largeTraceText,
      targetDir: projectDir,
      deterministic: true,
      lang: 'en',
    });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);

    const payload = JSON.parse(text) as RigLintTraceReport;
    expect(payload.redacted).toBe(true);
    expect(payload.runtime.compacted).toBe(true);
    expect(payload.runtime.totals).toEqual({
      totalSessions: 120,
      totalEvents: 480,
      totalSkillActivations: 120,
      totalMcpServers: 0,
      totalUnknownRefs: 120,
      totalDroppedEvents: 0,
    });
    expect(payload.runtime.traceMeta).toMatchObject({
      baselineFingerprint: fullFingerprint,
      baselineStatus: 'matched',
      totalSessions: 120,
      acceptedEvents: 480,
    });
    expect(payload.runtime.coverage).toBeDefined();
    expect(payload.runtime.eventCounts.total).toBe(480);
    expect(payload.runtime.droppedEvents.total).toBe(0);
  });
});

describe('Pi dedicated trace tool and command real chain', () => {
  async function withPiEnv<T>(fn: () => Promise<T>): Promise<T> {
    const savedHome = process.env.HOME;
    const savedClaude = process.env.CLAUDE_CONFIG_DIR;
    const savedCodex = process.env.CODEX_HOME;
    const savedOutput = process.env.RIGLINT_OUTPUT_DIR;
    process.env.HOME = homeDir;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    delete process.env.RIGLINT_OUTPUT_DIR;
    try {
      return await fn();
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedClaude !== undefined) process.env.CLAUDE_CONFIG_DIR = savedClaude;
      if (savedCodex !== undefined) process.env.CODEX_HOME = savedCodex;
      if (savedOutput !== undefined) process.env.RIGLINT_OUTPUT_DIR = savedOutput;
    }
  }

  it('registers a dedicated tracePath tool and returns a redacted compacted payload', async () => {
    await withPiEnv(async () => {
      const { api, tools, commands } = createMockPiApi();
      registerRiglintExtension(api);

      const tool = tools.get('riglint_runtime_trace')!;
      expect(tool).toBeDefined();
      const schema = tool.parameters as {
        additionalProperties: boolean;
        required: string[];
        properties: Record<string, unknown>;
      };
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required).toEqual(['tracePath']);
      expect(Object.keys(schema.properties).sort()).toEqual(['targetDir', 'tracePath']);
      expect(schema.properties.traceText).toBeUndefined();
      expect([...tools.values()].filter((t) => t.name === 'riglint_runtime_trace')).toHaveLength(1);
      expect(commands.has('riglint-trace')).toBe(true);

      const result = await tool.execute(
        'call-1',
        { tracePath: mainTracePath, targetDir: projectDir },
        undefined,
        undefined,
        { cwd: projectDir },
      );
      expect(result.isError).toBeFalsy();
      expect(result.details).toEqual({ tool: 'riglint_runtime_trace', redacted: true });
      const text = result.content[0].text;
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);

      const payload = JSON.parse(text) as RigLintTraceReport;
      expect(payload.redacted).toBe(true);
      expect(payload.runtime.compacted).toBe(true);
      expect(payload.runtime.totals).toEqual({
        totalSessions: 2,
        totalEvents: 15,
        totalSkillActivations: 4,
        totalMcpServers: 3,
        totalUnknownRefs: 3,
        totalDroppedEvents: 1,
      });
      expect(payload.runtime.traceMeta).toMatchObject({
        baselineFingerprint: fullFingerprint,
        baselineStatus: 'matched',
      });
      for (const secret of [projectDir, homeDir, 'sess-alpha', projectInstructionId, skillAId]) {
        expect(text).not.toContain(secret);
      }
    });
  });

  it('riglint-trace command emits redacted markdown via the real chain', async () => {
    await withPiEnv(async () => {
      const { api, commands, messages } = createMockPiApi();
      registerRiglintExtension(api);
      const cmd = commands.get('riglint-trace')!;
      await cmd.handler(`${mainTracePath} ${projectDir}`, { cwd: projectDir });

      expect(messages).toHaveLength(1);
      expect(messages[0].customType).toBe('riglint-report');
      const markdown = messages[0].content;
      expect(markdown).toContain('# Runtime trace report');
      expect(markdown).toContain('## Static baseline summary');
      expect(markdown).toContain('RL-RUN-02');
      expect(markdown).toContain('RL-RUN-03');
      expect(markdown).toContain('RL-RUN-06');
      for (const secret of [projectDir, homeDir, 'sess-alpha', projectInstructionId, skillAId]) {
        expect(markdown).not.toContain(secret);
      }
    });
  });
});

describe('static regression and public export contracts', () => {
  it('keeps 18 static rules, 6 runtime rules and browser-safe trace exports', () => {
    expect(Object.keys(RULE_METADATA)).toHaveLength(18);
    expect(Object.keys(RULE_METADATA).sort()).toEqual([...STATIC_RULE_IDS].sort());
    expect(Object.keys(RULE_METADATA_RUNTIME).sort()).toEqual([
      'RL-RUN-01',
      'RL-RUN-02',
      'RL-RUN-03',
      'RL-RUN-04',
      'RL-RUN-05',
      'RL-RUN-06',
    ]);
    for (const id of Object.keys(RULE_METADATA_RUNTIME) as Array<keyof typeof RULE_METADATA_RUNTIME>) {
      const i18n = browserApi.getRuntimeRuleI18n(id, 'en');
      expect(i18n.title.length).toBeGreaterThan(0);
      expect(i18n.message.length).toBeGreaterThan(0);
      expect(i18n.suggestion.length).toBeGreaterThan(0);
    }

    // Browser-safe core: trace modules reachable from src/index.ts must not import node:*.
    const browserSafeFiles = [
      'src/index.ts',
      'src/trace/parse.ts',
      'src/trace/analyze.ts',
      'src/trace/fingerprint.ts',
      'src/trace/redact.ts',
      'src/trace/rules.ts',
      'src/format/trace-terminal.ts',
      'src/format/trace-markdown.ts',
      'src/format/trace-sarif.ts',
      'src/render/trace-html.ts',
      'src/i18n/runtime-rules.ts',
    ];
    for (const rel of browserSafeFiles) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(text, rel).not.toMatch(/from\s+['"]node:/);
      expect(text, rel).not.toMatch(/import\s*\(\s*['"]node:/);
    }

    for (const name of [
      'parseTraceText',
      'computeBaselineFingerprint',
      'getBaselineManifest',
      'filterInventory',
      'analyzeParsedTrace',
      'analyzeRuntimeTrace',
      'redactTraceReport',
      'RULE_METADATA_RUNTIME',
      'getRuntimeRuleI18n',
      'formatTraceTerminalReport',
      'formatTraceMarkdownReport',
      'formatTraceSarifReport',
      'renderTraceHtmlReport',
    ]) {
      expect((browserApi as Record<string, unknown>)[name], name).toBeDefined();
    }
    expect(typeof nodeApi.readTraceFile).toBe('function');
    expect(nodeApi.parseTraceText).toBe(browserApi.parseTraceText);
  });

  it('keeps static SARIF (18 rules), static HTML CSP hash and static CLI output unchanged', async () => {
    const staticReport = baseline;
    const sarif = JSON.parse(formatSarifReport(staticReport)) as {
      runs: Array<{ tool: { driver: { rules: Array<{ id: string }> } } }>;
    };
    const ruleIds = sarif.runs[0].tool.driver.rules.map((r) => r.id);
    expect(ruleIds).toHaveLength(18);
    expect(ruleIds.sort()).toEqual([...STATIC_RULE_IDS].sort());

    const html = renderHtmlReport(staticReport, { lang: 'en', generatedAt: null, redact: false });
    expect(html).toContain(`script-src 'sha256-${REPORT_SCRIPT_CSP_HASH}'`);
    expect(html).toContain(`<script>${REPORT_INLINE_SCRIPT}</script>`);
    expect(html).toContain('id="riglint-data"');
    const inlineHash = createHash('sha256').update(REPORT_INLINE_SCRIPT, 'utf8').digest('base64');
    expect(REPORT_SCRIPT_CSP_HASH).toBe(inlineHash);

    let stdout = '';
    let stderr = '';
    const code = await runCli(['--json', '--deterministic', projectDir], {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
      isTty: false,
      env: { NO_COLOR: '1', HOME: homeDir },
      cwd: projectDir,
    });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const report = JSON.parse(stdout) as RigLintReport;
    expect(report.schemaVersion).toBe('1.0');
    expect(report.redacted).toBe(true);
    expect(report.mode).toBe('full');
    expect(Object.keys(report)).not.toContain('runtime');
    for (const f of report.findings) {
      expect(STATIC_RULE_IDS as readonly string[]).toContain(f.ruleId);
      expect(f.ruleId.startsWith('RL-RUN-')).toBe(false);
    }
  });

  it('keeps static MCP and Pi surfaces intact alongside the trace tool', () => {
    const runtime = createRiglintMcpRuntime({
      outputDir: null,
      cwd: projectDir,
      homeDir,
      env: env(),
      toolVersion: '0.2.1',
    });
    expect(runtime.tools).toHaveLength(5);
    expect(runtime.tools.slice(0, 4).map((t) => t.name)).toEqual([
      'riglint_audit',
      'riglint_context_tax',
      'riglint_skill_collisions',
      'riglint_export_report',
    ]);
    const traceDef = runtime.tools[4];
    expect(traceDef.name).toBe('riglint_runtime_trace');
    const traceSchema = traceDef.inputSchema as {
      additionalProperties: boolean;
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(traceSchema.additionalProperties).toBe(false);
    expect(traceSchema.required.sort()).toEqual(['targetDir', 'traceText']);
    expect(traceSchema.properties.tracePath).toBeUndefined();

    const audit = runtime.callTool('riglint_audit', {
      targetDir: projectDir,
      deterministic: true,
      lang: 'en',
    });
    expect(audit.isError).toBeFalsy();
    const auditPayload = JSON.parse(audit.content[0].text) as RigLintReport;
    expect(auditPayload.redacted).toBe(true);
    expect(auditPayload.schemaVersion).toBe('1.0');
    expect('runtime' in (auditPayload as unknown as JsonObject)).toBe(false);
    for (const f of auditPayload.findings) {
      expect(STATIC_RULE_IDS as readonly string[]).toContain(f.ruleId);
    }

    const { api, tools, commands } = createMockPiApi();
    registerRiglintExtension(api);
    expect([...tools.keys()].sort()).toEqual([
      'riglint_audit',
      'riglint_context_tax',
      'riglint_export_report',
      'riglint_runtime_trace',
      'riglint_skill_collisions',
    ]);
    expect([...commands.keys()].sort()).toEqual(['riglint', 'riglint-plan', 'riglint-trace']);
  });
});
