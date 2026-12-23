import type { RigInventory } from '../types/inventory.js';
import type { RedactOptions } from '../types/options.js';
import type { BaselineManifest } from '../types/runtime.js';

export function computeBaselineFingerprint(inventory: RigInventory): string {
  void inventory;
  throw new Error('not implemented');
}

export function getBaselineManifest(
  inventory: RigInventory,
  redactOptions?: RedactOptions
): BaselineManifest {
  void inventory;
  void redactOptions;
  throw new Error('not implemented');
}

export function filterInventory(
  inventory: RigInventory,
  filters: { projectOnly?: boolean; globalOnly?: boolean }
): RigInventory {
  void inventory;
  void filters;
  throw new Error('not implemented');
}
