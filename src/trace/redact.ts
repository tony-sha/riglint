import type { RigLintTraceReport } from '../types/runtime.js';
import type { RedactOptions } from '../types/options.js';

export function redactTraceReport(
  report: RigLintTraceReport,
  options?: RedactOptions
): RigLintTraceReport {
  void report;
  void options;
  throw new Error('not implemented');
}
