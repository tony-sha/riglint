import type { McpLaunchSpec } from '../types/adapters.js';
import type { McpServerRecord, RigInventory } from '../types/inventory.js';
import { AdapterError } from './errors.js';
import type { ReadMcpServerLaunchSpecOptions } from './types.js';

export function readMcpServerLaunchSpec(
  _inventory: RigInventory,
  _server: McpServerRecord,
  _options?: ReadMcpServerLaunchSpecOptions
): McpLaunchSpec {
  throw new AdapterError('ADAPTER_INVALID_ARGUMENT', 'Not implemented.');
}
