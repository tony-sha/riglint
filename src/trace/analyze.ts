import type {
  ParsedTrace,
  RigLintTraceReport,
  RuntimeTraceInput,
} from '../types/runtime.js';

export function analyzeParsedTrace(
  parsed: ParsedTrace,
  input: Omit<RuntimeTraceInput, 'traceText'>
): RigLintTraceReport {
  void parsed;
  void input;
  throw new Error('not implemented');
}

export function analyzeRuntimeTrace(input: RuntimeTraceInput): RigLintTraceReport {
  void input;
  throw new Error('not implemented');
}
