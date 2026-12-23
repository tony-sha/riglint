import { AdapterError } from './errors.js';
import type { SkillProbeOptions, SkillProbeResult } from './types.js';

export function runSkillProbe(_options: SkillProbeOptions): SkillProbeResult {
  throw new AdapterError('ADAPTER_INVALID_ARGUMENT', 'Not implemented.');
}
