// Trace report redaction (reuses the existing static redaction helpers)

import type { RedactOptions } from '../types/options.js';
import type { RigLintTraceReport, RigRuntimeReport } from '../types/runtime.js';
import { redactReport, redactText } from '../utils/redact.js';

export function redactTraceReport(
  report: RigLintTraceReport,
  options?: RedactOptions
): RigLintTraceReport {
  const redact = (value: string): string => redactText(value, options);
  const redactNullable = (value: string | null): string | null =>
    value === null ? null : redact(value);

  const baseline = redactReport(report.baseline, options);
  const runtime = report.runtime;

  const redactedRuntime: RigRuntimeReport = {
    schemaVersion: runtime.schemaVersion,
    traceMeta: { ...runtime.traceMeta },
    sessions: runtime.sessions.map((session) => ({ ...session })),
    eventCounts: { ...runtime.eventCounts },
    coverage: {
      ...runtime.coverage,
      rulesEvaluated: [...runtime.coverage.rulesEvaluated],
    },
    tokenComparison: runtime.tokenComparison.map((entry) => ({ ...entry })),
    skillActivations: runtime.skillActivations.map((entry) => ({
      ...entry,
      displayPath: redactNullable(entry.displayPath),
      modes: { ...entry.modes },
    })),
    mcpStats: runtime.mcpStats.map((entry) => ({
      ...entry,
      displayPath: redactNullable(entry.displayPath),
    })),
    unknownReferences: runtime.unknownReferences.map((entry) => ({ ...entry })),
    droppedEvents: {
      total: runtime.droppedEvents.total,
      byReason: { ...runtime.droppedEvents.byReason },
    },
    findings: runtime.findings.map((finding) => ({
      ...finding,
      locations: finding.locations.map((location) => ({
        ...location,
        path: redact(location.path),
      })),
    })),
    diagnostics: runtime.diagnostics.map((diagnostic) => ({ ...diagnostic })),
    ...(runtime.totals !== undefined ? { totals: { ...runtime.totals } } : {}),
    ...(runtime.compacted !== undefined ? { compacted: runtime.compacted } : {}),
  };

  return {
    schemaVersion: report.schemaVersion,
    toolVersion: report.toolVersion,
    redacted: true,
    baseline,
    runtime: redactedRuntime,
    scanMeta: {
      scanTruncated: report.scanMeta.scanTruncated,
      skippedSymlinkEscapes: report.scanMeta.skippedSymlinkEscapes,
      skippedTooLarge: report.scanMeta.skippedTooLarge.map(redact),
      traceTruncated: report.scanMeta.traceTruncated,
    },
  };
}
