import { AdapterError } from './errors.js';
import type { McpProbeOptions, McpProbeResult } from './types.js';

export async function runMcpProbe(_options: McpProbeOptions): Promise<McpProbeResult> {
  throw new AdapterError('ADAPTER_INVALID_ARGUMENT', 'Not implemented.');
}
