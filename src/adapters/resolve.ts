import type { AgentId, McpServerRecord, RigInventory, SkillRecord } from '../types/inventory.js';
import type { RedactOptions } from '../types/options.js';
import type { ResolvedEntity } from '../types/adapters.js';
import { shortHash } from '../utils/hash.js';
import { redactText } from '../utils/redact.js';
import { AdapterError } from './errors.js';

const ABSOLUTE_DISPLAY_PATH_PLACEHOLDER = '<redacted-absolute-path>';
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export type ExternalIdPrefix =
  | 'claude-session'
  | 'claude-turn'
  | 'codex-thread'
  | 'codex-stream'
  | 'claude-transcript-session'
  | 'claude-transcript-turn'
  | 'hook-state';

export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unknownEntity(kind: 'skill' | 'mcp', name: string): ResolvedEntity {
  return {
    id: shortHash(kind + ':' + name),
    known: false,
    displayPath: null,
    agent: null,
    scope: null,
  };
}

function compareRecord(
  a: { agent: AgentId; scope: 'project' | 'global'; id: string },
  b: { agent: AgentId; scope: 'project' | 'global'; id: string },
  preferredAgent?: AgentId
): number {
  const aPreferred = preferredAgent !== undefined && a.agent === preferredAgent ? 0 : 1;
  const bPreferred = preferredAgent !== undefined && b.agent === preferredAgent ? 0 : 1;
  if (aPreferred !== bPreferred) return aPreferred - bPreferred;
  const aProject = a.scope === 'project' ? 0 : 1;
  const bProject = b.scope === 'project' ? 0 : 1;
  if (aProject !== bProject) return aProject - bProject;
  return compareAscii(a.agent, b.agent) || compareAscii(a.id, b.id);
}

function toResolvedSkill(record: SkillRecord): ResolvedEntity {
  return {
    id: record.id,
    known: true,
    displayPath: record.path,
    agent: record.agent,
    scope: record.scope,
  };
}

function toResolvedMcp(record: McpServerRecord): ResolvedEntity {
  return {
    id: record.id,
    known: true,
    displayPath: record.sourceFile,
    agent: record.agent,
    scope: record.scope,
  };
}

export function resolveSkillByName(
  inventory: RigInventory,
  name: string,
  preferredAgent?: AgentId
): ResolvedEntity {
  const normalizeName = name.trim().toLowerCase();
  if (normalizeName === '') return unknownEntity('skill', normalizeName);
  const matches = inventory.skills.filter(
    (record) => record.name.trim().toLowerCase() === normalizeName
  );
  matches.sort((a, b) => compareRecord(a, b, preferredAgent));
  return matches.length > 0 ? toResolvedSkill(matches[0]) : unknownEntity('skill', normalizeName);
}

export function resolveMcpServerByName(
  inventory: RigInventory,
  name: string,
  preferredAgent?: AgentId
): ResolvedEntity {
  if (name === '') return unknownEntity('mcp', name);
  const exact = inventory.mcpServers.filter((record) => record.name === name);
  if (exact.length > 0) {
    exact.sort((a, b) => compareRecord(a, b, preferredAgent));
    return toResolvedMcp(exact[0]);
  }
  const suffix = inventory.mcpServers.filter(
    (record) => record.name !== '' && name.endsWith('_' + record.name)
  );
  if (suffix.length > 0) {
    let maxLen = 0;
    for (const record of suffix) {
      if (record.name.length > maxLen) maxLen = record.name.length;
    }
    const longest = suffix.filter((record) => record.name.length === maxLen);
    longest.sort((a, b) => compareRecord(a, b, preferredAgent));
    return toResolvedMcp(longest[0]);
  }
  return unknownEntity('mcp', name);
}

export function resolveMcpServerForLaunch(
  inventory: RigInventory,
  name: string,
  filter?: { agent?: AgentId; scope?: 'project' | 'global' }
): { server: McpServerRecord; entity: ResolvedEntity } {
  let matches = inventory.mcpServers.filter((record) => record.name === name);
  if (filter?.agent !== undefined) {
    matches = matches.filter((record) => record.agent === filter.agent);
  }
  if (filter?.scope !== undefined) {
    matches = matches.filter((record) => record.scope === filter.scope);
  }
  if (matches.length === 0) throw new AdapterError('MCP_SERVER_NOT_FOUND');
  if (matches.length > 1) throw new AdapterError('MCP_SERVER_AMBIGUOUS');
  const server = matches[0];
  return { server, entity: toResolvedMcp(server) };
}

export function extractClaudeMcpServerName(
  inventory: RigInventory,
  mcpServerField: unknown,
  toolName: unknown
): string | null {
  if (typeof mcpServerField === 'string') {
    if (mcpServerField.trim() !== '') return mcpServerField;
  } else if (
    typeof mcpServerField === 'object' &&
    mcpServerField !== null &&
    !Array.isArray(mcpServerField)
  ) {
    const candidate = (mcpServerField as { name?: unknown }).name;
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  if (typeof toolName !== 'string' || !toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  if (rest === '') return null;
  let bestName: string | null = null;
  for (const record of inventory.mcpServers) {
    if (record.name === '') continue;
    const prefix = record.name + '__';
    if (rest.startsWith(prefix)) {
      if (bestName === null || record.name.length > bestName.length) {
        bestName = record.name;
      }
    }
  }
  if (bestName !== null) return bestName;
  const lastSep = rest.lastIndexOf('__');
  const fallback = lastSep >= 0 ? rest.slice(0, lastSep) : rest;
  return fallback === '' ? null : fallback;
}

export function hashExternalId(prefix: ExternalIdPrefix, raw: string): string {
  return shortHash(prefix + ':' + raw);
}

export function clampDurationMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  if (value > 600_000) return 600_000;
  return Math.trunc(value);
}

export function redactedDisplayPath(displayPath: string, options?: RedactOptions): string {
  const redacted = redactText(displayPath, options);
  if (
    redacted.startsWith('/') ||
    WINDOWS_DRIVE_RE.test(redacted) ||
    redacted.startsWith('\\\\')
  ) {
    return ABSOLUTE_DISPLAY_PATH_PLACEHOLDER;
  }
  return redacted;
}
