import type { AgentId, RigInventory, SkillRecord } from '../types/inventory.js';
import type { FindingLocation, Severity } from '../types/findings.js';
import type { RigLintReport } from '../types/report.js';
import type {
  McpServerStat,
  ParsedTrace,
  RuntimeFinding,
  RuntimeRuleId,
  SessionBaselineStatus,
  SessionEndStatus,
  SkillActivationStat,
  TokenComparison,
  TraceOptions,
  UnknownReference,
} from '../types/runtime.js';
import { RULE_METADATA_RUNTIME, TraceOptionsError } from '../types/runtime.js';
import { getRuntimeRuleI18n } from '../i18n/runtime-rules.js';
import { shortHash } from '../utils/hash.js';
import { redactText } from '../utils/redact.js';
import { TOKEN_ESTIMATOR_VERSION } from '../utils/tokens.js';

export interface NormalizedTraceOptions {
  mcpStartWarnMs: number;
  mcpStartErrorMs: number;
  mcpCallWarnMs: number;
  mcpCallErrorMs: number;
  tokenAbsWarn: number;
  tokenRelWarn: number;
  tokenAbsError: number;
  tokenRelError: number;
}

const DEFAULT_TRACE_OPTIONS: NormalizedTraceOptions = Object.freeze({
  mcpStartWarnMs: 2000,
  mcpStartErrorMs: 10000,
  mcpCallWarnMs: 1000,
  mcpCallErrorMs: 5000,
  tokenAbsWarn: 1000,
  tokenRelWarn: 0.2,
  tokenAbsError: 5000,
  tokenRelError: 0.5,
});

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isUnitInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function normalizeTraceOptions(options?: TraceOptions): NormalizedTraceOptions {
  const pick = (key: keyof TraceOptions): unknown => {
    if (options === undefined || options === null) return undefined;
    return options[key];
  };
  const read = (key: keyof TraceOptions, fallback: number): number => {
    const value = pick(key);
    return value === undefined ? fallback : (value as number);
  };
  const normalized: NormalizedTraceOptions = {
    mcpStartWarnMs: read('mcpStartWarnMs', DEFAULT_TRACE_OPTIONS.mcpStartWarnMs),
    mcpStartErrorMs: read('mcpStartErrorMs', DEFAULT_TRACE_OPTIONS.mcpStartErrorMs),
    mcpCallWarnMs: read('mcpCallWarnMs', DEFAULT_TRACE_OPTIONS.mcpCallWarnMs),
    mcpCallErrorMs: read('mcpCallErrorMs', DEFAULT_TRACE_OPTIONS.mcpCallErrorMs),
    tokenAbsWarn: read('tokenAbsWarn', DEFAULT_TRACE_OPTIONS.tokenAbsWarn),
    tokenRelWarn: read('tokenRelWarn', DEFAULT_TRACE_OPTIONS.tokenRelWarn),
    tokenAbsError: read('tokenAbsError', DEFAULT_TRACE_OPTIONS.tokenAbsError),
    tokenRelError: read('tokenRelError', DEFAULT_TRACE_OPTIONS.tokenRelError),
  };

  if (
    !isNonNegativeSafeInteger(normalized.mcpStartWarnMs) ||
    !isNonNegativeSafeInteger(normalized.mcpStartErrorMs) ||
    !isNonNegativeSafeInteger(normalized.mcpCallWarnMs) ||
    !isNonNegativeSafeInteger(normalized.mcpCallErrorMs) ||
    !isNonNegativeSafeInteger(normalized.tokenAbsWarn) ||
    !isNonNegativeSafeInteger(normalized.tokenAbsError) ||
    !isUnitInterval(normalized.tokenRelWarn) ||
    !isUnitInterval(normalized.tokenRelError)
  ) {
    throw new TraceOptionsError();
  }

  if (
    normalized.mcpStartWarnMs > normalized.mcpStartErrorMs ||
    normalized.mcpCallWarnMs > normalized.mcpCallErrorMs ||
    normalized.tokenAbsWarn > normalized.tokenAbsError ||
    normalized.tokenRelWarn > normalized.tokenRelError
  ) {
    throw new TraceOptionsError();
  }

  return normalized;
}

export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const SEVERITY_RANK: Record<Severity, number> = {
  error: 0,
  warn: 1,
  info: 2,
};

export function compareFindings(a: RuntimeFinding, b: RuntimeFinding): number {
  return (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    compareAscii(a.ruleId, b.ruleId) ||
    compareAscii(a.id, b.id)
  );
}

function normalizeGroupName(name: string | undefined): string {
  return (name ?? '').trim().toLowerCase();
}

export interface ResolvedSkillGroup {
  groupKey: string;
  groupName: string;
  skillRef: string;
  displayPath: string | null;
  unknown: boolean;
  unmapped: boolean;
}

export interface SkillGroupIndex {
  has(rawId: string): boolean;
  resolve(rawId: string): ResolvedSkillGroup;
}

export function buildSkillGroupIndex(skills: readonly SkillRecord[]): SkillGroupIndex {
  const hashGroups = new Map<string, SkillRecord[]>();
  const singleRecords: SkillRecord[] = [];
  for (const skill of skills) {
    const hash = (skill.canonicalRealpathHash ?? '').trim();
    if (hash.length > 0) {
      const group = hashGroups.get(hash);
      if (group) group.push(skill);
      else hashGroups.set(hash, [skill]);
    } else {
      singleRecords.push(skill);
    }
  }

  const groupNameBySkillId = new Map<string, string>();
  const groups: SkillRecord[][] = [
    ...hashGroups.values(),
    ...singleRecords.map((record) => [record]),
  ];
  for (const group of groups) {
    let representative = group[0];
    for (const record of group) {
      if (compareAscii(record.id, representative.id) < 0) representative = record;
    }
    const groupName = normalizeGroupName(representative.name);
    for (const record of group) {
      groupNameBySkillId.set(record.id, groupName);
    }
  }

  const minPathByGroupName = new Map<string, string>();
  for (const skill of skills) {
    const groupName = groupNameBySkillId.get(skill.id);
    if (groupName === undefined || groupName === '') continue;
    const path = redactText(skill.path);
    const current = minPathByGroupName.get(groupName);
    if (current === undefined || compareAscii(path, current) < 0) {
      minPathByGroupName.set(groupName, path);
    }
  }

  const byId = new Map<string, ResolvedSkillGroup>();
  for (const skill of skills) {
    if (byId.has(skill.id)) continue;
    const groupName = groupNameBySkillId.get(skill.id) ?? '';
    if (groupName === '') {
      const groupKey = `id:${skill.id}`;
      byId.set(skill.id, {
        groupKey,
        groupName: '',
        skillRef: shortHash(`skillgroup:${groupKey}`),
        displayPath: redactText(skill.path),
        unknown: false,
        unmapped: true,
      });
    } else {
      byId.set(skill.id, {
        groupKey: groupName,
        groupName,
        skillRef: shortHash(`skillgroup:${groupName}`),
        displayPath: minPathByGroupName.get(groupName) ?? redactText(skill.path),
        unknown: false,
        unmapped: false,
      });
    }
  }

  return {
    has(rawId: string): boolean {
      return byId.has(rawId);
    },
    resolve(rawId: string): ResolvedSkillGroup {
      const known = byId.get(rawId);
      if (known) return known;
      return {
        groupKey: `unknown:${rawId}`,
        groupName: '',
        skillRef: shortHash(`skill:${rawId}`),
        displayPath: null,
        unknown: true,
        unmapped: false,
      };
    },
  };
}

function fillTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    const value = vars[key];
    return value === undefined ? match : String(value);
  });
}

export interface RuntimeFindingInput {
  ruleId: RuntimeRuleId;
  severity: Severity;
  id: string;
  messageVars: Record<string, string | number>;
  locations: FindingLocation[];
  evidence?: string;
  locale: 'en' | 'zh-CN';
}

export function buildRuntimeFinding(input: RuntimeFindingInput): RuntimeFinding {
  const i18n = getRuntimeRuleI18n(input.ruleId, input.locale);
  const meta = RULE_METADATA_RUNTIME[input.ruleId];
  const finding: RuntimeFinding = {
    id: input.id,
    ruleId: input.ruleId,
    pillar: meta.pillar,
    severity: input.severity,
    title: i18n.title,
    message: fillTemplate(i18n.message, input.messageVars).slice(0, 320),
    locations: input.locations,
    suggestion: i18n.suggestion,
    estimatedStartupTokensSaved: 0,
    estimatedOnDemandTokensSaved: 0,
  };
  if (input.evidence !== undefined) {
    finding.evidence = input.evidence.slice(0, 240);
  }
  return finding;
}

export interface SessionRuntimeInfo {
  sessionId: string;
  sessionRef: string;
  agent: AgentId;
  baselineStatus: SessionBaselineStatus;
  complete: boolean;
  endStatus: SessionEndStatus | null;
  runtimeStartupTokens: number | null;
  tokenEstimatorVersion: string;
}

export interface RuntimeRuleContext {
  parsed: ParsedTrace;
  baseline: RigLintReport;
  baselineInventory: RigInventory;
  options: NormalizedTraceOptions;
  locale: 'en' | 'zh-CN';
  sessions: SessionRuntimeInfo[];
}

export interface RuntimeRuleResult {
  findings: RuntimeFinding[];
  tokenComparison: TokenComparison[];
  skillActivations: SkillActivationStat[];
  mcpStats: McpServerStat[];
  unknownReferences: UnknownReference[];
  incompleteTurnGroups: number;
  unmappedSkillActivations: number;
  rulesEvaluated: RuntimeRuleId[];
}

interface UnknownAcc {
  kind: 'instruction' | 'skill' | 'mcp';
  rawId: string;
  refHash: string;
  count: number;
  sessionIds: Set<string>;
}

interface SkillStatAcc {
  skillRef: string;
  displayPath: string | null;
  unknown: boolean;
  activations: number;
  modes: { startup: number; trigger: number; explicit: number };
  sessionIds: Set<string>;
  turnIds: Set<string>;
}

interface McpStatAcc {
  serverRef: string;
  displayPath: string | null;
  enabled: boolean | null;
  unknown: boolean;
  starts: number;
  startFailures: number;
  calls: number;
  callFailures: number;
  maxStartDurationMs: number | null;
  maxCallDurationMs: number | null;
  sessionIds: Set<string>;
}

interface TurnGroups {
  sessionId: string;
  turnId: string;
  groups: Set<string>;
}

export function evaluateRuntimeRules(ctx: RuntimeRuleContext): RuntimeRuleResult {
  const { parsed, baseline, baselineInventory, options, locale, sessions } = ctx;
  const findings: RuntimeFinding[] = [];
  const matchedSessions = sessions.filter((s) => s.baselineStatus === 'matched');
  const completeMatchedSessions = matchedSessions.filter((s) => s.complete);
  const completeMatchedSessionIds = new Set(completeMatchedSessions.map((s) => s.sessionId));
  const sessionById = new Map(sessions.map((s) => [s.sessionId, s]));

  const instructionIds = new Set(baselineInventory.instructions.map((x) => x.id));
  const mcpById = new Map(baselineInventory.mcpServers.map((x) => [x.id, x]));
  const skillIndex = buildSkillGroupIndex(baselineInventory.skills);

  const unknownMap = new Map<string, UnknownAcc>();
  const addUnknown = (kind: UnknownAcc['kind'], rawId: string, sessionId: string): void => {
    const key = `${kind}\u0000${rawId}`;
    let acc = unknownMap.get(key);
    if (!acc) {
      acc = {
        kind,
        rawId,
        refHash: shortHash(`${kind}:${rawId}`),
        count: 0,
        sessionIds: new Set<string>(),
      };
      unknownMap.set(key, acc);
    }
    acc.count += 1;
    acc.sessionIds.add(sessionId);
  };

  const skillStatMap = new Map<string, SkillStatAcc>();
  const activationKeys = new Set<string>();
  let unmappedSkillActivations = 0;
  const incompleteTurnGroupKeys = new Set<string>();
  const turnGroupMap = new Map<string, TurnGroups>();
  const mcpStatsMap = new Map<string, McpStatAcc>();

  for (const event of parsed.events) {
    const session = sessionById.get(event.sessionId);
    if (!session || session.baselineStatus !== 'matched') continue;

    if (event.kind === 'instruction_loaded') {
      if (!instructionIds.has(event.instructionId)) {
        addUnknown('instruction', event.instructionId, event.sessionId);
      }
      continue;
    }

    if (event.kind === 'skill_activated') {
      const info = skillIndex.resolve(event.skillId);
      if (info.unknown) {
        addUnknown('skill', event.skillId, event.sessionId);
      }

      const turnKey = event.turnId ?? '';
      const activationKey = `${event.sessionId}\u0000${turnKey}\u0000${info.groupKey}`;
      if (!activationKeys.has(activationKey)) {
        activationKeys.add(activationKey);
        let stat = skillStatMap.get(info.skillRef);
        if (!stat) {
          stat = {
            skillRef: info.skillRef,
            displayPath: info.displayPath,
            unknown: info.unknown,
            activations: 0,
            modes: { startup: 0, trigger: 0, explicit: 0 },
            sessionIds: new Set<string>(),
            turnIds: new Set<string>(),
          };
          skillStatMap.set(info.skillRef, stat);
        }
        stat.activations += 1;
        stat.modes[event.activationMode] += 1;
        stat.sessionIds.add(event.sessionId);
        if (event.turnId !== undefined && event.turnId !== '') {
          stat.turnIds.add(event.turnId);
        }
        if (!info.unknown && info.groupName === '') {
          unmappedSkillActivations += 1;
        }
      }

      if (!info.unknown && info.groupName !== '') {
        if (event.turnId === undefined || event.turnId === '') {
          incompleteTurnGroupKeys.add(`${event.sessionId}\u0000${info.groupName}`);
        } else if (session.complete) {
          const key = `${event.sessionId}\u0000${event.turnId}`;
          let entry = turnGroupMap.get(key);
          if (!entry) {
            entry = { sessionId: event.sessionId, turnId: event.turnId, groups: new Set<string>() };
            turnGroupMap.set(key, entry);
          }
          entry.groups.add(info.groupName);
        }
      }
      continue;
    }

    if (event.kind === 'mcp_started' || event.kind === 'mcp_called') {
      const known = mcpById.get(event.mcpServerId);
      if (!known) {
        addUnknown('mcp', event.mcpServerId, event.sessionId);
      }
      let stat = mcpStatsMap.get(event.mcpServerId);
      if (!stat) {
        stat = {
          serverRef: shortHash(`mcp:${event.mcpServerId}`),
          displayPath: known ? redactText(known.sourceFile) : null,
          enabled: known ? known.enabled : null,
          unknown: !known,
          starts: 0,
          startFailures: 0,
          calls: 0,
          callFailures: 0,
          maxStartDurationMs: null,
          maxCallDurationMs: null,
          sessionIds: new Set<string>(),
        };
        mcpStatsMap.set(event.mcpServerId, stat);
      }
      stat.sessionIds.add(event.sessionId);
      const serverRef = stat.serverRef;
      const locationPath = known ? redactText(known.sourceFile) : 'runtime://trace';
      const isStart = event.kind === 'mcp_started';

      if (isStart) {
        stat.starts += 1;
        if (!event.ok) stat.startFailures += 1;
        stat.maxStartDurationMs =
          stat.maxStartDurationMs === null
            ? event.durationMs
            : Math.max(stat.maxStartDurationMs, event.durationMs);
      } else {
        stat.calls += 1;
        if (!event.ok) stat.callFailures += 1;
        stat.maxCallDurationMs =
          stat.maxCallDurationMs === null
            ? event.durationMs
            : Math.max(stat.maxCallDurationMs, event.durationMs);
      }

      if (!event.ok) {
        const failureCode = event.failureCode ?? 'unknown';
        findings.push(
          buildRuntimeFinding({
            ruleId: 'RL-RUN-03',
            severity: isStart ? 'error' : 'warn',
            id: shortHash(`RL-RUN-03:${event.sessionId}:${event.sequence}`),
            messageVars: {
              serverRef,
              kind: isStart ? 'started' : 'called',
              failureCode,
              durationMs: event.durationMs,
            },
            locations: [{ path: locationPath }],
            evidence: `server=${serverRef} code=${failureCode} durationMs=${event.durationMs}`,
            locale,
          })
        );
      }

      let severity: Severity | null = null;
      let threshold = 0;
      if (isStart) {
        if (event.durationMs >= options.mcpStartErrorMs) {
          severity = 'error';
          threshold = options.mcpStartErrorMs;
        } else if (event.durationMs >= options.mcpStartWarnMs) {
          severity = 'warn';
          threshold = options.mcpStartWarnMs;
        }
      } else if (event.durationMs >= options.mcpCallErrorMs) {
        severity = 'error';
        threshold = options.mcpCallErrorMs;
      } else if (event.durationMs >= options.mcpCallWarnMs) {
        severity = 'warn';
        threshold = options.mcpCallWarnMs;
      }
      if (severity !== null) {
        const kind = isStart ? 'started' : 'called';
        findings.push(
          buildRuntimeFinding({
            ruleId: 'RL-RUN-04',
            severity,
            id: shortHash(`RL-RUN-04:${event.sessionId}:${event.sequence}`),
            messageVars: { serverRef, kind, durationMs: event.durationMs, threshold },
            locations: [{ path: locationPath }],
            evidence: `server=${serverRef} kind=${kind} durationMs=${event.durationMs} threshold=${threshold}`,
            locale,
          })
        );
      }
    }
  }

  // RL-RUN-01 unknown references.
  const unknownReferences: UnknownReference[] = [];
  for (const acc of unknownMap.values()) {
    unknownReferences.push({
      kind: acc.kind,
      refHash: acc.refHash,
      count: acc.count,
      sessions: acc.sessionIds.size,
    });
    findings.push(
      buildRuntimeFinding({
        ruleId: 'RL-RUN-01',
        severity: 'warn',
        id: shortHash(`RL-RUN-01:${acc.kind}:${acc.rawId}`),
        messageVars: {
          kind: acc.kind,
          refHash: acc.refHash,
          count: acc.count,
          sessions: acc.sessionIds.size,
        },
        locations: [{ path: 'runtime://trace' }],
        evidence: `refHash=${acc.refHash} count=${acc.count} sessions=${acc.sessionIds.size}`,
        locale,
      })
    );
  }
  unknownReferences.sort(
    (a, b) => compareAscii(a.refHash, b.refHash) || compareAscii(a.kind, b.kind)
  );

  // skillActivations canonical group stats.
  const skillActivations: SkillActivationStat[] = [...skillStatMap.values()]
    .map((stat) => ({
      skillRef: stat.skillRef,
      displayPath: stat.displayPath,
      activations: stat.activations,
      sessions: stat.sessionIds.size,
      turns: stat.turnIds.size,
      modes: { ...stat.modes },
      unknown: stat.unknown,
    }))
    .sort((a, b) => compareAscii(a.skillRef, b.skillRef));

  // RL-RUN-02 static collision lookup (normalized unordered pairs).
  const collisionLookup = new Map<string, { severity: 'warn' | 'error'; score: number }>();
  for (const pair of baseline.collisions ?? []) {
    if (pair.severity !== 'warn' && pair.severity !== 'error') continue;
    const a = normalizeGroupName(pair.skillA);
    const b = normalizeGroupName(pair.skillB);
    if (a === '' || b === '' || a === b) continue;
    const [groupA, groupB] = compareAscii(a, b) <= 0 ? [a, b] : [b, a];
    const key = `${groupA}\u0000${groupB}`;
    if (!collisionLookup.has(key)) {
      collisionLookup.set(key, { severity: pair.severity, score: pair.score });
    }
  }

  for (const entry of turnGroupMap.values()) {
    const groups = [...entry.groups].sort(compareAscii);
    for (let i = 0; i < groups.length; i += 1) {
      for (let j = i + 1; j < groups.length; j += 1) {
        const groupA = groups[i];
        const groupB = groups[j];
        const collision = collisionLookup.get(`${groupA}\u0000${groupB}`);
        if (!collision) continue;
        const sessionRef = shortHash(`session:${entry.sessionId}`);
        const turnRef = shortHash(`turn:${entry.sessionId}:${entry.turnId}`);
        const pairRef = shortHash(`pair:${groupA}|${groupB}`);
        findings.push(
          buildRuntimeFinding({
            ruleId: 'RL-RUN-02',
            severity: collision.severity,
            id: shortHash(
              `RL-RUN-02:${entry.sessionId}:${entry.turnId}:${groupA}|${groupB}`
            ),
            messageVars: { sessionRef, turnRef, pairRef, score: collision.score },
            locations: [{ path: 'runtime://trace' }],
            evidence: `session=${sessionRef} turn=${turnRef} pair=${pairRef} score=${collision.score}`,
            locale,
          })
        );
      }
    }
  }

  // RL-RUN-05 enabled but unused MCP servers per agent across complete matched sessions.
  if (completeMatchedSessions.length > 0) {
    const sessionsByAgent = new Map<AgentId, SessionRuntimeInfo[]>();
    for (const session of completeMatchedSessions) {
      const list = sessionsByAgent.get(session.agent);
      if (list) list.push(session);
      else sessionsByAgent.set(session.agent, [session]);
    }
    const usedByAgent = new Map<AgentId, Set<string>>();
    for (const event of parsed.events) {
      if (event.kind !== 'mcp_started' && event.kind !== 'mcp_called') continue;
      if (!completeMatchedSessionIds.has(event.sessionId)) continue;
      const session = sessionById.get(event.sessionId);
      if (!session || session.baselineStatus !== 'matched' || !session.complete) continue;
      let used = usedByAgent.get(session.agent);
      if (!used) {
        used = new Set<string>();
        usedByAgent.set(session.agent, used);
      }
      used.add(event.mcpServerId);
    }
    for (const [agent, agentSessions] of sessionsByAgent) {
      const used = usedByAgent.get(agent) ?? new Set<string>();
      for (const server of baselineInventory.mcpServers) {
        if (server.agent !== agent || server.enabled !== true) continue;
        // Only stdio MCP servers produce observable runtime start/call events.
        // URL transports (http/sse) and unknown transports are not supported by
        // the probe, so absence of events is not evidence of an unused server.
        if (server.transport !== 'stdio') continue;
        // An empty/whitespace-only command is not a launchable stdio server.
        if (server.commandDisplay === null || server.commandDisplay.trim() === '') continue;
        if (used.has(server.id)) continue;
        const serverRef = shortHash(`mcp:${server.id}`);
        findings.push(
          buildRuntimeFinding({
            ruleId: 'RL-RUN-05',
            severity: 'info',
            id: shortHash(`RL-RUN-05:${server.id}`),
            messageVars: { serverRef, eligibleSessions: agentSessions.length },
            locations: [{ path: redactText(server.sourceFile) }],
            evidence: `server=${serverRef} eligibleSessions=${agentSessions.length}`,
            locale,
          })
        );
      }
    }
  }

  // MCP stats sorted by serverRef.
  const mcpStats: McpServerStat[] = [...mcpStatsMap.values()]
    .map((stat) => ({
      serverRef: stat.serverRef,
      displayPath: stat.displayPath,
      enabled: stat.enabled,
      starts: stat.starts,
      startFailures: stat.startFailures,
      calls: stat.calls,
      callFailures: stat.callFailures,
      maxStartDurationMs: stat.maxStartDurationMs,
      maxCallDurationMs: stat.maxCallDurationMs,
      sessions: stat.sessionIds.size,
      unknown: stat.unknown,
    }))
    .sort((a, b) => compareAscii(a.serverRef, b.serverRef));

  // RL-RUN-06 token comparison.
  const staticTokens = baseline.contextTax.totalEstimatedStartupTokens;
  const tokenComparison: TokenComparison[] = [];
  for (const session of sessions) {
    const runtimeTokens = session.runtimeStartupTokens;
    const traceVersion = session.tokenEstimatorVersion;
    let status: TokenComparison['status'];
    let severity: TokenComparison['severity'];
    let deltaAbs: number | null = null;
    let deltaRel: number | null = null;

    if (session.baselineStatus === 'mismatch') {
      status = 'skipped_baseline_mismatch';
      severity = 'skipped';
    } else if (!session.complete) {
      status = 'skipped_incomplete_session';
      severity = 'skipped';
    } else if (traceVersion !== TOKEN_ESTIMATOR_VERSION) {
      status = 'skipped_version_mismatch';
      severity = 'skipped';
    } else if (runtimeTokens === null) {
      status = 'skipped_missing_runtime_tokens';
      severity = 'skipped';
    } else {
      status = 'compared';
      deltaAbs = Math.abs(runtimeTokens - staticTokens);
      deltaRel =
        staticTokens > 0 ? Math.round((deltaAbs / staticTokens) * 10000) / 10000 : null;
      const ratio = staticTokens > 0 ? deltaAbs / staticTokens : null;
      const errorHit =
        deltaAbs >= options.tokenAbsError &&
        (staticTokens === 0 || (ratio !== null && ratio >= options.tokenRelError));
      const warnHit =
        deltaAbs >= options.tokenAbsWarn &&
        (staticTokens === 0 || (ratio !== null && ratio >= options.tokenRelWarn));
      if (errorHit) severity = 'error';
      else if (warnHit) severity = 'warn';
      else severity = 'ok';

      if (severity === 'error' || severity === 'warn') {
        const relText = deltaRel === null ? 'na' : String(deltaRel);
        findings.push(
          buildRuntimeFinding({
            ruleId: 'RL-RUN-06',
            severity,
            id: shortHash(`RL-RUN-06:${session.sessionId}`),
            messageVars: {
              sessionRef: session.sessionRef,
              runtime: runtimeTokens,
              static: staticTokens,
              abs: deltaAbs,
              rel: relText,
              estimator: traceVersion,
            },
            locations: [{ path: 'runtime://trace' }],
            evidence: `static=${staticTokens} runtime=${runtimeTokens} abs=${deltaAbs} rel=${relText} estimator=${traceVersion}`,
            locale,
          })
        );
      }
    }

    tokenComparison.push({
      sessionRef: session.sessionRef,
      status,
      severity,
      staticStartupTokens: staticTokens,
      runtimeStartupTokens: runtimeTokens,
      deltaAbs,
      deltaRel,
      baselineEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
      traceEstimatorVersion: traceVersion,
    });
  }
  tokenComparison.sort((a, b) => compareAscii(a.sessionRef, b.sessionRef));

  const rulesEvaluated: RuntimeRuleId[] = [];
  if (matchedSessions.length > 0) {
    rulesEvaluated.push('RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04');
  }
  if (completeMatchedSessions.length > 0) {
    rulesEvaluated.push('RL-RUN-02', 'RL-RUN-05', 'RL-RUN-06');
  }
  rulesEvaluated.sort(compareAscii);

  findings.sort(compareFindings);

  return {
    findings,
    tokenComparison,
    skillActivations,
    mcpStats,
    unknownReferences,
    incompleteTurnGroups: incompleteTurnGroupKeys.size,
    unmappedSkillActivations,
    rulesEvaluated,
  };
}
