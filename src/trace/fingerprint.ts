import type { RigInventory } from '../types/inventory.js';
import type { RedactOptions } from '../types/options.js';
import type { BaselineManifest, BaselineManifestEntity } from '../types/runtime.js';
import { TraceInputError } from '../types/runtime.js';
import { sha256Hex } from '../utils/hash.js';
import { redactText } from '../utils/redact.js';
import { TOKEN_ESTIMATOR_VERSION } from '../utils/tokens.js';

const ABSOLUTE_DISPLAY_PATH_PLACEHOLDER = '<redacted-absolute-path>';
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function redactDisplayPath(path: string, redactOptions?: RedactOptions): string {
  const redacted = redactText(path, redactOptions);
  if (
    redacted.startsWith('/') ||
    WINDOWS_DRIVE_RE.test(redacted) ||
    redacted.startsWith('\\\\')
  ) {
    return ABSOLUTE_DISPLAY_PATH_PLACEHOLDER;
  }
  return redacted;
}

export function computeBaselineFingerprint(inventory: RigInventory): string {
  const lines = [
    ...inventory.instructions.map((x) => `instruction:${x.id}:${x.contentHash}`),
    ...inventory.skills.map((x) => `skill:${x.id}:${x.contentHash}`),
    ...inventory.mcpServers.map((x) => `mcp:${x.id}:${x.configHash}`),
  ].sort();
  const canonical = `riglint-baseline-v1\n${TOKEN_ESTIMATOR_VERSION}\n${lines.join('\n')}`;
  return sha256Hex(canonical);
}

export function getBaselineManifest(
  inventory: RigInventory,
  redactOptions?: RedactOptions
): BaselineManifest {
  const entities: BaselineManifestEntity[] = [
    ...inventory.instructions.map((x) => ({
      kind: 'instruction' as const,
      id: x.id,
      displayPath: redactDisplayPath(x.path, redactOptions),
      hash: x.contentHash,
    })),
    ...inventory.skills.map((x) => ({
      kind: 'skill' as const,
      id: x.id,
      displayPath: redactDisplayPath(x.path, redactOptions),
      hash: x.contentHash,
    })),
    ...inventory.mcpServers.map((x) => ({
      kind: 'mcp' as const,
      id: x.id,
      displayPath: redactDisplayPath(x.sourceFile, redactOptions),
      hash: x.configHash,
    })),
  ];
  entities.sort(
    (a, b) =>
      compareAscii(a.kind, b.kind) ||
      compareAscii(a.id, b.id) ||
      compareAscii(a.displayPath, b.displayPath)
  );
  return {
    schemaVersion: '1.0',
    fingerprint: computeBaselineFingerprint(inventory),
    tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    entities,
  };
}

export function filterInventory(
  inventory: RigInventory,
  filters: { projectOnly?: boolean; globalOnly?: boolean }
): RigInventory {
  const projectOnly = filters.projectOnly === true;
  const globalOnly = filters.globalOnly === true;
  if (projectOnly && globalOnly) {
    throw new TraceInputError('TRACE_INVALID_ARGUMENT');
  }
  if (inventory.mode === 'skill-check') {
    return inventory;
  }
  if (projectOnly) {
    return {
      ...inventory,
      mode: 'project-only',
      instructions: inventory.instructions.filter((x) => x.scope === 'project'),
      skills: inventory.skills.filter((x) => x.scope === 'project'),
      mcpServers: inventory.mcpServers.filter((x) => x.scope === 'project'),
    };
  }
  if (globalOnly) {
    return {
      ...inventory,
      mode: 'global-only',
      instructions: inventory.instructions.filter((x) => x.scope === 'global'),
      skills: inventory.skills.filter((x) => x.scope === 'global'),
      mcpServers: inventory.mcpServers.filter((x) => x.scope === 'global'),
    };
  }
  return {
    ...inventory,
    mode: 'full',
    instructions: [...inventory.instructions],
    skills: [...inventory.skills],
    mcpServers: [...inventory.mcpServers],
  };
}
