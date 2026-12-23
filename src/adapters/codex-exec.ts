import { AdapterError } from './errors.js';
import type { CodexExecOptions, CodexExecResult } from './types.js';

export function runCodexExecAdapter(_options: CodexExecOptions): CodexExecResult {
  throw new AdapterError('ADAPTER_INVALID_ARGUMENT', 'Not implemented.');
}
