import type { AgentId, RigInventory } from './inventory.js';
import type { Finding, PillarId, Severity } from './findings.js';
import type { RigLintReport } from './report.js';
import type { FormatOptions, RedactOptions, RenderHtmlOptions } from './options.js';

// ---------------------------------------------------------------------------
// Trace drop reasons
// ---------------------------------------------------------------------------

export type TraceDropReason =
  | 'invalid_json'
  | 'unsupported_schema'
  | 'unknown_kind'
  | 'unknown_field'
  | 'invalid_field'
  | 'too_many_fields'
  | 'too_deep'
  | 'line_too_long'
  | 'string_too_long'
  | 'duplicate_event_id'
  | 'orphan_event'
  | 'duplicate_session_start'
  | 'duplicate_session_end'
  | 'post_end_event'
  | 'sequence_gap'
  | 'sequence_regression'
  | 'session_event_limit';

// ---------------------------------------------------------------------------
// Runtime rule metadata
// ---------------------------------------------------------------------------

export type RuntimeRuleId =
  | 'RL-RUN-01'
  | 'RL-RUN-02'
  | 'RL-RUN-03'
  | 'RL-RUN-04'
  | 'RL-RUN-05'
  | 'RL-RUN-06';

export interface RuntimeRuleMeta {
  id: RuntimeRuleId;
  pillar: PillarId;
  defaultSeverity: Severity;
  title: string;
  shortDescription: string;
  remediationSummary: string;
  i18nKey: string;
}

export const RULE_METADATA_RUNTIME: Record<RuntimeRuleId, RuntimeRuleMeta> = Object.freeze({
  'RL-RUN-01': Object.freeze({
    id: 'RL-RUN-01',
    pillar: 'sync-structure',
    defaultSeverity: 'warn',
    title: 'Runtime event references an unknown baseline entity',
    shortDescription:
      'A runtime event references an instruction, skill, or MCP server ID not present in the static baseline.',
    remediationSummary:
      'Regenerate the baseline manifest for this project and ensure the adapter emits IDs from the current scan.',
    i18nKey: 'rules.runtime.RL-RUN-01',
  }),
  'RL-RUN-02': Object.freeze({
    id: 'RL-RUN-02',
    pillar: 'trigger-clarity',
    defaultSeverity: 'warn',
    title: 'Activated skills collide in the same turn',
    shortDescription:
      'Two distinct canonical skill groups activated in the same session and turn have a static collision pair.',
    remediationSummary:
      'Add distinguishing domain or deliverable terms to the skill descriptions and add explicit negative boundary clauses.',
    i18nKey: 'rules.runtime.RL-RUN-02',
  }),
  'RL-RUN-03': Object.freeze({
    id: 'RL-RUN-03',
    pillar: 'sync-structure',
    defaultSeverity: 'warn',
    title: 'MCP server failed at runtime',
    shortDescription:
      'An MCP server failed to start or failed during a tool call in a traced session.',
    remediationSummary:
      'Inspect the MCP server configuration and logs locally, then fix the failing startup or call.',
    i18nKey: 'rules.runtime.RL-RUN-03',
  }),
  'RL-RUN-04': Object.freeze({
    id: 'RL-RUN-04',
    pillar: 'context-budget',
    defaultSeverity: 'warn',
    title: 'MCP startup or call latency exceeded threshold',
    shortDescription:
      'An MCP server start or tool call duration reached the configured warning or error threshold.',
    remediationSummary:
      'Profile or reduce MCP server startup and tool call latency, or disable unused servers.',
    i18nKey: 'rules.runtime.RL-RUN-04',
  }),
  'RL-RUN-05': Object.freeze({
    id: 'RL-RUN-05',
    pillar: 'rule-hygiene',
    defaultSeverity: 'info',
    title: 'Enabled MCP server was never used in complete sessions',
    shortDescription:
      'An enabled stdio MCP server for the traced agent had no start or call event across all complete matched sessions. Non-stdio transports are excluded because they are not observable by the probe.',
    remediationSummary:
      'Disable MCP servers that are not used by this agent to reduce startup context cost.',
    i18nKey: 'rules.runtime.RL-RUN-05',
  }),
  'RL-RUN-06': Object.freeze({
    id: 'RL-RUN-06',
    pillar: 'context-budget',
    defaultSeverity: 'warn',
    title: 'Runtime startup tokens deviate from static estimate',
    shortDescription:
      'The runtime startup token count reported by a session deviates from the static context tax estimate beyond configured thresholds.',
    remediationSummary:
      'Review loaded instructions, skills, and MCP servers, or recalibrate the token estimator.',
    i18nKey: 'rules.runtime.RL-RUN-06',
  }),
});

// ---------------------------------------------------------------------------
// Trace options
// ---------------------------------------------------------------------------

export interface TraceOptions {
  mcpStartWarnMs?: number;   // default 2000
  mcpStartErrorMs?: number;  // default 10000
  mcpCallWarnMs?: number;    // default 1000
  mcpCallErrorMs?: number;   // default 5000
  tokenAbsWarn?: number;     // default 1000
  tokenRelWarn?: number;     // default 0.2
  tokenAbsError?: number;    // default 5000
  tokenRelError?: number;    // default 0.5
}

// ---------------------------------------------------------------------------
// Trace errors
// ---------------------------------------------------------------------------

export type TraceInputErrorCode =
  | 'TRACE_INVALID_ARGUMENT'
  | 'TRACE_NOT_REGULAR_FILE'
  | 'TRACE_UNREADABLE'
  | 'TRACE_TOO_LARGE'
  | 'TRACE_LINE_LIMIT';

const TRACE_INPUT_ERROR_MESSAGES: Record<TraceInputErrorCode, string> = {
  TRACE_INVALID_ARGUMENT: 'Invalid trace argument.',
  TRACE_NOT_REGULAR_FILE: 'Trace path is not a regular file.',
  TRACE_UNREADABLE: 'Trace file is not readable.',
  TRACE_TOO_LARGE: 'Trace file exceeds the maximum size.',
  TRACE_LINE_LIMIT: 'Trace file exceeds the maximum line count.',
};

export class TraceInputError extends Error {
  readonly code: TraceInputErrorCode;

  constructor(code: TraceInputErrorCode, message?: string) {
    super(message ?? TRACE_INPUT_ERROR_MESSAGES[code]);
    this.name = 'TraceInputError';
    this.code = code;
  }
}

export class TraceOptionsError extends Error {
  readonly code: 'TRACE_INVALID_OPTIONS';

  constructor(message?: string) {
    super(message ?? 'Invalid trace options.');
    this.name = 'TraceOptionsError';
    this.code = 'TRACE_INVALID_OPTIONS';
  }
}

// ---------------------------------------------------------------------------
// Baseline manifest
// ---------------------------------------------------------------------------

export interface BaselineManifestEntity {
  kind: 'instruction' | 'skill' | 'mcp';
  id: string;          // 12-char lowercase hex
  displayPath: string; // redacted local display path
  hash: string;        // instruction/skill: contentHash; mcp: configHash
}

export interface BaselineManifest {
  schemaVersion: '1.0';
  fingerprint: string;           // 64-char lowercase hex
  tokenEstimatorVersion: string; // TOKEN_ESTIMATOR_VERSION
  entities: BaselineManifestEntity[];
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface EventEnvelope {
  schemaVersion: 1;
  eventId: string;
  sessionId: string;
  turnId?: string;
  sequence: number;
  timestampMs?: number;
}

export interface SessionStartEvent extends EventEnvelope {
  kind: 'session_start';
  agent: AgentId;
  baselineFingerprint: string;
  tokenEstimatorVersion: string;
  runtimeStartupTokens?: number;
}

export interface InstructionLoadedEvent extends EventEnvelope {
  kind: 'instruction_loaded';
  instructionId: string;
  tier: 'always-loaded' | 'conditional' | 'on-demand';
  tokens: number;
}

export interface SkillActivatedEvent extends EventEnvelope {
  kind: 'skill_activated';
  skillId: string;
  activationMode: 'startup' | 'trigger' | 'explicit';
}

export interface McpStartedEvent extends EventEnvelope {
  kind: 'mcp_started';
  mcpServerId: string;
  ok: boolean;
  durationMs: number;
  failureCode?: 'timeout' | 'spawn_error' | 'protocol_error' | 'tool_error' | 'unknown';
}

export interface McpCalledEvent extends EventEnvelope {
  kind: 'mcp_called';
  mcpServerId: string;
  ok: boolean;
  durationMs: number;
  failureCode?: 'timeout' | 'spawn_error' | 'protocol_error' | 'tool_error' | 'unknown';
}

export interface SessionEndEvent extends EventEnvelope {
  kind: 'session_end';
  status: SessionEndStatus;
}

export type RigRuntimeEvent =
  | SessionStartEvent
  | InstructionLoadedEvent
  | SkillActivatedEvent
  | McpStartedEvent
  | McpCalledEvent
  | SessionEndEvent;

// ---------------------------------------------------------------------------
// Runtime report
// ---------------------------------------------------------------------------

export type BaselineStatus = 'matched' | 'mismatch' | 'mixed' | 'none';
export type SessionBaselineStatus = 'matched' | 'mismatch';
export type SessionEndStatus = 'ok' | 'error' | 'aborted';

export interface TraceMeta {
  schemaVersion: '1.0';
  baselineFingerprint: string;
  tokenEstimatorVersion: string;
  baselineStatus: BaselineStatus;
  truncated: boolean;
  stopReason: 'eof' | 'event_limit';
  deterministic: true;
  inputBytes: number;
  physicalLines: number;
  linesProcessed: number;
  acceptedEvents: number;
  totalSessions: number;
  completeSessions: number;
  incompleteSessions: number;
  baselineMismatchSessions: number;
}

export interface SessionSummary {
  sessionRef: string;
  agent: AgentId;
  baselineStatus: SessionBaselineStatus;
  complete: boolean;
  endStatus: SessionEndStatus | null;
  eventCount: number;
  instructionLoads: number;
  skillActivations: number;
  mcpStarts: number;
  mcpCalls: number;
  runtimeStartupTokens: number | null;
  loadedInstructionTokens: number;
  tokenEstimatorVersion: string;
}

export interface EventCounts {
  session_start: number;
  instruction_loaded: number;
  skill_activated: number;
  mcp_started: number;
  mcp_called: number;
  session_end: number;
  total: number;
}

export interface DroppedEventCounts {
  total: number;
  byReason: Record<TraceDropReason, number>;
}

export interface Coverage {
  incomplete: boolean;
  completeSessions: number;
  incompleteSessions: number;
  matchedSessions: number;
  mismatchSessions: number;
  sessionsWithStartupTokens: number;
  incompleteTurnGroups: number;
  unmappedSkillActivations: number;
  rulesEvaluated: RuntimeRuleId[];
}

export interface TokenComparison {
  sessionRef: string;
  status:
    | 'compared'
    | 'skipped_baseline_mismatch'
    | 'skipped_incomplete_session'
    | 'skipped_version_mismatch'
    | 'skipped_missing_runtime_tokens';
  severity: 'ok' | 'warn' | 'error' | 'skipped';
  staticStartupTokens: number;
  runtimeStartupTokens: number | null;
  deltaAbs: number | null;
  deltaRel: number | null;
  baselineEstimatorVersion: string;
  traceEstimatorVersion: string;
}

export interface SkillActivationStat {
  skillRef: string;
  displayPath: string | null;
  activations: number;
  sessions: number;
  turns: number;
  modes: { startup: number; trigger: number; explicit: number };
  unknown: boolean;
}

export interface McpServerStat {
  serverRef: string;
  displayPath: string | null;
  enabled: boolean | null;
  starts: number;
  startFailures: number;
  calls: number;
  callFailures: number;
  maxStartDurationMs: number | null;
  maxCallDurationMs: number | null;
  sessions: number;
  unknown: boolean;
}

export interface UnknownReference {
  kind: 'instruction' | 'skill' | 'mcp';
  refHash: string;
  count: number;
  sessions: number;
}

export interface RuntimeDiagnostic {
  code: 'baseline_mismatch' | 'token_estimator_mismatch' | 'trace_truncated';
  sessionRef?: string;
}

export interface RuntimeTotals {
  totalSessions: number;
  totalEvents: number;
  totalSkillActivations: number;
  totalMcpServers: number;
  totalUnknownRefs: number;
  totalDroppedEvents: number;
}

export type RuntimeFinding = Omit<Finding, 'ruleId'> & { ruleId: RuntimeRuleId };

export interface RigRuntimeReport {
  schemaVersion: '1.0';
  traceMeta: TraceMeta;
  sessions: SessionSummary[];
  eventCounts: EventCounts;
  coverage: Coverage;
  tokenComparison: TokenComparison[];
  skillActivations: SkillActivationStat[];
  mcpStats: McpServerStat[];
  unknownReferences: UnknownReference[];
  droppedEvents: DroppedEventCounts;
  findings: RuntimeFinding[];
  diagnostics: RuntimeDiagnostic[];
  totals?: RuntimeTotals;
  compacted?: boolean;
}

export interface RigLintTraceReport {
  schemaVersion: '1.0';
  toolVersion: string;
  redacted: boolean;
  baseline: RigLintReport;
  runtime: RigRuntimeReport;
  scanMeta: RigLintReport['scanMeta'] & { traceTruncated: boolean };
}

// ---------------------------------------------------------------------------
// Parsed trace (inventory-independent intermediate structure)
// ---------------------------------------------------------------------------

export type ParsedTraceMeta = Omit<
  TraceMeta,
  'baselineFingerprint' | 'baselineStatus' | 'baselineMismatchSessions'
>;

export type ParsedSessionSummary = Omit<SessionSummary, 'baselineStatus'>;

export type ParsedDiagnostic = Omit<RuntimeDiagnostic, 'code'> & {
  code: 'token_estimator_mismatch' | 'trace_truncated';
};

export interface ParsedTrace {
  meta: ParsedTraceMeta;
  sessions: ParsedSessionSummary[];
  events: RigRuntimeEvent[];
  eventCounts: EventCounts;
  droppedEvents: DroppedEventCounts;
  diagnostics: ParsedDiagnostic[];
}

// ---------------------------------------------------------------------------
// Trace API input and formatter options
// ---------------------------------------------------------------------------

export interface RuntimeTraceInput {
  traceText: string;
  baseline: RigLintReport;
  baselineInventory: RigInventory;
  fullInventory?: RigInventory;
  options?: TraceOptions;
  locale?: 'en' | 'zh-CN';
}

export type TraceFormatOptions = Omit<FormatOptions, 'redact'>;
export type TraceHtmlOptions = Omit<RenderHtmlOptions, 'redact'>;
