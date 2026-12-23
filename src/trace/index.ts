// Runtime trace analysis barrel.
// NOTE: `readTraceFile` is Node-only (uses node:fs); browser-safe consumers
// must import from `../index.js` / individual browser-safe modules instead.

export { parseTraceText } from './parse.js';
export { readTraceFile } from './file.js';
export { redactTraceReport } from './redact.js';
export {
  computeBaselineFingerprint,
  getBaselineManifest,
  filterInventory,
} from './fingerprint.js';
export { analyzeParsedTrace, analyzeRuntimeTrace } from './analyze.js';
export type {
  BaselineManifest,
  BaselineManifestEntity,
  BaselineStatus,
  Coverage,
  DroppedEventCounts,
  EventCounts,
  EventEnvelope,
  InstructionLoadedEvent,
  McpCalledEvent,
  McpServerStat,
  McpStartedEvent,
  ParsedDiagnostic,
  ParsedSessionSummary,
  ParsedTrace,
  ParsedTraceMeta,
  RigLintTraceReport,
  RigRuntimeEvent,
  RigRuntimeReport,
  RuntimeDiagnostic,
  RuntimeFinding,
  RuntimeRuleId,
  RuntimeRuleMeta,
  RuntimeTotals,
  RuntimeTraceInput,
  SessionBaselineStatus,
  SessionEndEvent,
  SessionEndStatus,
  SessionStartEvent,
  SessionSummary,
  SkillActivatedEvent,
  SkillActivationStat,
  TokenComparison,
  TraceDropReason,
  TraceFormatOptions,
  TraceHtmlOptions,
  TraceInputErrorCode,
  TraceMeta,
  TraceOptions,
  UnknownReference,
} from '../types/runtime.js';
export { RULE_METADATA_RUNTIME, TraceInputError, TraceOptionsError } from '../types/runtime.js';
export { getRuntimeRuleI18n } from '../i18n/runtime-rules.js';
export type { RuntimeRuleI18n } from '../i18n/runtime-rules.js';
