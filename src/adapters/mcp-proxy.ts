import { AdapterError } from './errors.js';
import type { McpProxyOptions, McpProxyResult } from './types.js';

export async function runMcpProxy(_options: McpProxyOptions): Promise<McpProxyResult> {
  throw new AdapterError('ADAPTER_INVALID_ARGUMENT', 'Not implemented.');
}
