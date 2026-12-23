import { TraceInputError } from '../types/runtime.js';

export function readTraceFile(
  tracePath: string
): { text: string; bytes: number; physicalLines: number } {
  void tracePath;
  throw new TraceInputError('TRACE_NOT_REGULAR_FILE');
}
