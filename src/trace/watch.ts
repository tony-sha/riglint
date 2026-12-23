import { AdapterError } from '../adapters/errors.js';
import type { TraceWatchOptions, TraceWatchResult } from '../adapters/types.js';

export async function watchTrace(_options: TraceWatchOptions): Promise<TraceWatchResult> {
  throw new AdapterError('ADAPTER_INVALID_ARGUMENT', 'Not implemented.');
}
