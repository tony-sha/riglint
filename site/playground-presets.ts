// Pure Playground preset helpers (no DOM), shared with browser and tests.

import {
  getPresetInventory,
  type PresetName,
  type RigInventory,
} from './riglint.bundle.js';
import {
  isReportScanIncomplete,
  markInventoryScanTruncated,
} from './playground-state.js';

export { isReportScanIncomplete } from './playground-state.js';

export type PlaygroundPreset = PresetName | 'truncated-scan';

export function getPlaygroundPresetInventory(preset: PlaygroundPreset): RigInventory {
  if (preset === 'truncated-scan') {
    // Reuse the clean reference rig and mark the scan as truncated so the
    // lower-bound UI branch is reachable from the Playground preset chips.
    return markInventoryScanTruncated(getPresetInventory('clean-reference'));
  }
  return getPresetInventory(preset);
}
