import type {
  BaselineStatus,
  Coverage,
  ParsedTrace,
  RigLintTraceReport,
  RigRuntimeReport,
  RuntimeDiagnostic,
  RuntimeTraceInput,
  SessionBaselineStatus,
  SessionStartEvent,
  SessionSummary,
  TraceMeta,
} from '../types/runtime.js';
import { TOKEN_ESTIMATOR_VERSION } from '../utils/tokens.js';
import { shortHash } from '../utils/hash.js';
import { computeBaselineFingerprint } from './fingerprint.js';
import { parseTraceText } from './parse.js';
import {
  compareAscii,
  evaluateRuntimeRules,
  normalizeTraceOptions,
  type SessionRuntimeInfo,
} from './rules.js';

export function analyzeParsedTrace(
  parsed: ParsedTrace,
  input: Omit<RuntimeTraceInput, 'traceText'>
): RigLintTraceReport {
  const options = normalizeTraceOptions(input.options);
  const locale = input.locale ?? 'en';
  const fullInventory = input.fullInventory ?? input.baselineInventory;
  const currentFingerprint = computeBaselineFingerprint(fullInventory);

  const startByRef = new Map<string, { sessionId: string; event: SessionStartEvent }>();
  for (const event of parsed.events) {
    if (event.kind !== 'session_start') continue;
    const ref = shortHash(`session:${event.sessionId}`);
    if (!startByRef.has(ref)) {
      startByRef.set(ref, { sessionId: event.sessionId, event });
    }
  }

  const sessionInfos: SessionRuntimeInfo[] = [];
  const sessionSummaries: SessionSummary[] = [];
  for (const summary of parsed.sessions) {
    const found = startByRef.get(summary.sessionRef);
    const sessionId = found ? found.sessionId : summary.sessionRef;
    const start = found?.event;
    const baselineStatus: SessionBaselineStatus =
      start !== undefined && start.baselineFingerprint === currentFingerprint
        ? 'matched'
        : 'mismatch';
    const runtimeStartupTokens =
      start !== undefined
        ? (start.runtimeStartupTokens ?? summary.runtimeStartupTokens)
        : summary.runtimeStartupTokens;
    const tokenEstimatorVersion =
      start !== undefined ? start.tokenEstimatorVersion : summary.tokenEstimatorVersion;

    sessionInfos.push({
      sessionId,
      sessionRef: summary.sessionRef,
      agent: summary.agent,
      baselineStatus,
      complete: summary.complete,
      endStatus: summary.endStatus,
      runtimeStartupTokens,
      tokenEstimatorVersion,
    });

    sessionSummaries.push({
      sessionRef: summary.sessionRef,
      agent: summary.agent,
      baselineStatus,
      complete: summary.complete,
      endStatus: summary.endStatus,
      eventCount: summary.eventCount,
      instructionLoads: summary.instructionLoads,
      skillActivations: summary.skillActivations,
      mcpStarts: summary.mcpStarts,
      mcpCalls: summary.mcpCalls,
      runtimeStartupTokens: summary.runtimeStartupTokens,
      loadedInstructionTokens: summary.loadedInstructionTokens,
      tokenEstimatorVersion: summary.tokenEstimatorVersion,
    });
  }
  sessionInfos.sort((a, b) => compareAscii(a.sessionRef, b.sessionRef));
  sessionSummaries.sort((a, b) => compareAscii(a.sessionRef, b.sessionRef));

  const matchedCount = sessionInfos.filter((s) => s.baselineStatus === 'matched').length;
  const mismatchCount = sessionInfos.length - matchedCount;
  let baselineStatus: BaselineStatus;
  if (sessionInfos.length === 0) {
    baselineStatus = 'none';
  } else if (mismatchCount === 0) {
    baselineStatus = 'matched';
  } else if (matchedCount === 0) {
    baselineStatus = 'mismatch';
  } else {
    baselineStatus = 'mixed';
  }

  const traceMeta: TraceMeta = {
    ...parsed.meta,
    schemaVersion: '1.0',
    baselineFingerprint: currentFingerprint,
    tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    baselineStatus,
    baselineMismatchSessions: mismatchCount,
    deterministic: true,
  };

  const ruleResult = evaluateRuntimeRules({
    parsed,
    baseline: input.baseline,
    baselineInventory: input.baselineInventory,
    options,
    locale,
    sessions: sessionInfos,
  });

  const mismatchRefs = new Set(
    sessionInfos.filter((s) => s.baselineStatus === 'mismatch').map((s) => s.sessionRef)
  );
  const diagMap = new Map<string, RuntimeDiagnostic>();
  const addDiagnostic = (diagnostic: RuntimeDiagnostic): void => {
    const key = `${diagnostic.code}\u0000${diagnostic.sessionRef ?? ''}`;
    if (!diagMap.has(key)) diagMap.set(key, diagnostic);
  };
  for (const diagnostic of parsed.diagnostics) {
    if (diagnostic.code === 'trace_truncated') {
      addDiagnostic({ code: 'trace_truncated' });
      continue;
    }
    if (diagnostic.sessionRef !== undefined && mismatchRefs.has(diagnostic.sessionRef)) {
      continue;
    }
    addDiagnostic(
      diagnostic.sessionRef !== undefined
        ? { code: 'token_estimator_mismatch', sessionRef: diagnostic.sessionRef }
        : { code: 'token_estimator_mismatch' }
    );
  }
  for (const session of sessionInfos) {
    if (session.baselineStatus === 'mismatch') {
      addDiagnostic({ code: 'baseline_mismatch', sessionRef: session.sessionRef });
    } else if (session.tokenEstimatorVersion !== TOKEN_ESTIMATOR_VERSION) {
      addDiagnostic({ code: 'token_estimator_mismatch', sessionRef: session.sessionRef });
    }
  }
  if (parsed.meta.truncated) {
    addDiagnostic({ code: 'trace_truncated' });
  }
  const diagnostics = [...diagMap.values()].sort(
    (a, b) =>
      compareAscii(a.code, b.code) ||
      compareAscii(a.sessionRef ?? '', b.sessionRef ?? '')
  );

  const sessionsWithStartupTokens = sessionInfos.filter(
    (s) => s.runtimeStartupTokens !== null
  ).length;
  const incomplete =
    parsed.meta.totalSessions === 0 ||
    sessionInfos.length === 0 ||
    parsed.meta.incompleteSessions > 0 ||
    sessionSummaries.some((s) => !s.complete) ||
    mismatchCount > 0 ||
    parsed.meta.truncated ||
    ruleResult.incompleteTurnGroups > 0 ||
    parsed.meta.completeSessions === 0;

  const coverage: Coverage = {
    incomplete,
    completeSessions: parsed.meta.completeSessions,
    incompleteSessions: parsed.meta.incompleteSessions,
    matchedSessions: matchedCount,
    mismatchSessions: mismatchCount,
    sessionsWithStartupTokens,
    incompleteTurnGroups: ruleResult.incompleteTurnGroups,
    unmappedSkillActivations: ruleResult.unmappedSkillActivations,
    rulesEvaluated: ruleResult.rulesEvaluated,
  };

  const runtime: RigRuntimeReport = {
    schemaVersion: '1.0',
    traceMeta,
    sessions: sessionSummaries,
    eventCounts: { ...parsed.eventCounts },
    coverage,
    tokenComparison: ruleResult.tokenComparison,
    skillActivations: ruleResult.skillActivations,
    mcpStats: ruleResult.mcpStats,
    unknownReferences: ruleResult.unknownReferences,
    droppedEvents: parsed.droppedEvents,
    findings: ruleResult.findings,
    diagnostics,
  };

  return {
    schemaVersion: '1.0',
    toolVersion: input.baseline.toolVersion,
    redacted: false,
    baseline: input.baseline,
    runtime,
    scanMeta: { ...input.baseline.scanMeta, traceTruncated: parsed.meta.truncated },
  };
}

export function analyzeRuntimeTrace(input: RuntimeTraceInput): RigLintTraceReport {
  const parsed = parseTraceText(input.traceText);
  return analyzeParsedTrace(parsed, input);
}
