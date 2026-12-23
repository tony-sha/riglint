import { AdapterError } from './errors.js';
import type { ClaudeHookOptions, ClaudeHookResult } from './types.js';

export function runClaudeHook(_options: ClaudeHookOptions): ClaudeHookResult {
  throw new AdapterError('ADAPTER_INVALID_ARGUMENT', 'Not implemented.');
}
