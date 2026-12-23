// Track C explicit MCP launch-spec reader.
//
// Reconstructs the on-disk config for one inventory MCP server, re-reads only
// the allowlisted launch fields, verifies the static configHash, and returns
// the concrete launch descriptor. Raw command/args/env/URL values never leave
// this module except inside the returned McpLaunchSpec (which the probe uses
// only to spawn a child). Nothing is logged.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { McpLaunchSpec } from '../types/adapters.js';
import type { McpServerRecord, RigInventory } from '../types/inventory.js';
import {
  isContainedInRoot,
  isSensitivePath,
  normalizeForCompare,
  resolveConfigDirs,
  type McpConfigFormat,
} from '../discover/paths.js';
import { sha256Hex } from '../utils/hash.js';
import { scrubUrlOriginPath } from '../utils/redact.js';
import { AdapterError } from './errors.js';
import type { ReadMcpServerLaunchSpecOptions } from './types.js';
import { parseTomlLaunchServer } from './toml-launch.js';

const MAX_JSON_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_TOML_BYTES = 1024 * 1024; // 1 MiB

function configUnreadable(): AdapterError {
  return new AdapterError('MCP_PROBE_CONFIG_UNREADABLE');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// Rebuild the absolute config path from the POSIX display sourceFile WITHOUT
// ever falling back to the process working directory.
function rebuildConfigPath(inventory: RigInventory, sourceFile: unknown): string {
  if (typeof sourceFile !== 'string' || sourceFile.length === 0 || sourceFile.includes('\0')) {
    throw configUnreadable();
  }

  if (sourceFile.startsWith('~/')) {
    const home = inventory.homeDir;
    if (typeof home !== 'string' || home.trim() === '') throw configUnreadable();
    return path.resolve(home, sourceFile.slice(2));
  }

  if (path.isAbsolute(sourceFile) || /^[A-Za-z]:[\\/]/.test(sourceFile)) {
    return path.resolve(sourceFile);
  }

  const root = inventory.projectRoot;
  if (typeof root !== 'string' || root.trim() === '') throw configUnreadable();
  return path.resolve(root, ...sourceFile.split('/'));
}

function inferFormat(server: McpServerRecord): McpConfigFormat {
  const base = path.posix.basename(server.sourceFile.replace(/\\/g, '/')).toLowerCase();
  const agent = server.agent;
  if (agent === 'codex' && base === 'config.toml') return 'toml';
  if (agent === 'opencode' && base === 'opencode.json') return 'opencode-json';
  if (agent === 'copilot' && base === 'mcp.json') return 'vscode-mcp-json';
  if (agent === 'claude' && base === '.claude.json') return 'claude-global-json';
  if (agent === 'claude' && /^settings.*\.json$/.test(base)) return 'claude-settings-json';
  if (agent === 'claude' && base === '.mcp.json') return 'mcp-json';
  return 'json';
}

function canonicalRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

// Bounded regular-file read. Rejects directories/FIFOs/devices and anything
// larger than maxBytes. Never throws raw system errors to callers.
function readBoundedRegularFile(realPath: string, maxBytes: number): string {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number | null = null;
  try {
    fd = fs.openSync(realPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw configUnreadable();
    if (st.size > maxBytes) throw configUnreadable();

    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = fs.readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) throw configUnreadable();
    }
    if (total > maxBytes) throw configUnreadable();
    return buffer.subarray(0, total).toString('utf8');
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw configUnreadable();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors; the read outcome is already decided
      }
    }
  }
}

interface Fingerprint {
  cmd: string | null;
  args: string[];
  urlOriginPath: string | null;
}

function toStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] === 'string') out.push(raw[i] as string);
  }
  return out;
}

// Mirror src/discover/mcp-parser.ts extractAllowlistedServer exactly so the
// recomputed hash matches the static record's configHash.
function fingerprintJsonEntry(raw: Record<string, unknown>, format: McpConfigFormat): Fingerprint {
  let cmd: string | null = null;
  let args: string[] = [];

  if (format === 'opencode-json' && Array.isArray(raw.command)) {
    const parts = toStringList(raw.command);
    if (parts.length > 0) {
      cmd = parts[0];
      args = parts.slice(1);
    }
  } else {
    if (typeof raw.command === 'string') cmd = raw.command;
    if (Array.isArray(raw.args)) args = toStringList(raw.args);
  }

  let rawUrl: string | null = null;
  if (typeof raw.url === 'string') rawUrl = raw.url;
  else if (typeof raw.serverUrl === 'string') rawUrl = raw.serverUrl;

  const urlOriginPath = rawUrl ? scrubUrlOriginPath(rawUrl) : null;
  return { cmd, args, urlOriginPath };
}

function resolveTransport(
  explicit: string | null,
  command: string | null,
  url: string | null
): 'stdio' | 'http' | 'sse' | 'unknown' {
  const norm = explicit?.trim().toLowerCase() ?? null;
  if (norm === 'stdio' || norm === 'local') return 'stdio';
  if (norm === 'http' || norm === 'streamable-http' || norm === 'streamable_http' || norm === 'remote') {
    return 'http';
  }
  if (norm === 'sse') return 'sse';
  if (command) return 'stdio';
  if (url) {
    if (/\/sse(?:\/|$|\?|#)/i.test(url)) return 'sse';
    return 'http';
  }
  return 'unknown';
}

function readStringEnv(rawEnv: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  if (!isPlainObject(rawEnv)) return env;
  for (const key of Object.keys(rawEnv)) {
    const value = rawEnv[key];
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

function verifyHash(fp: Fingerprint, expectedHash: string): void {
  const actual = sha256Hex(JSON.stringify({ cmd: fp.cmd, args: fp.args, urlOriginPath: fp.urlOriginPath }));
  if (actual !== expectedHash) throw configUnreadable();
}

// Pick the single JSON entry for server.name for non-project-key formats.
// (~/.claude.json project-key selection is handled separately by the caller.)
function selectJsonEntry(
  parsed: Record<string, unknown>,
  server: McpServerRecord,
  format: McpConfigFormat
): { raw: Record<string, unknown>; fp: Fingerprint } {
  const name = server.name;

  if (format === 'claude-global-json') {
    // Only the global (top-level mcpServers) case reaches this helper; the
    // project-key case is selected with hash uniqueness by the caller.
    const map = isPlainObject(parsed.mcpServers) ? parsed.mcpServers : null;
    const raw = map && hasOwn(map, name) ? map[name] : undefined;
    if (!isPlainObject(raw)) throw configUnreadable();
    return { raw, fp: fingerprintJsonEntry(raw, format) };
  }

  let map: Record<string, unknown> | null = null;
  if (format === 'vscode-mcp-json') {
    if (hasOwn(parsed, 'servers')) {
      map = isPlainObject(parsed.servers) ? parsed.servers : null;
    } else if (hasOwn(parsed, 'mcpServers')) {
      map = isPlainObject(parsed.mcpServers) ? parsed.mcpServers : null;
    }
  } else if (format === 'opencode-json') {
    if (hasOwn(parsed, 'mcp')) {
      map = isPlainObject(parsed.mcp) ? parsed.mcp : null;
    } else if (hasOwn(parsed, 'mcpServers')) {
      map = isPlainObject(parsed.mcpServers) ? parsed.mcpServers : null;
    }
  } else {
    // mcp-json / claude-settings-json / json
    if (hasOwn(parsed, 'mcpServers')) {
      map = isPlainObject(parsed.mcpServers) ? parsed.mcpServers : null;
    }
  }

  if (!map || !hasOwn(map, name)) throw configUnreadable();
  const raw = map[name];
  if (!isPlainObject(raw)) throw configUnreadable();
  return { raw, fp: fingerprintJsonEntry(raw, format) };
}

export function readMcpServerLaunchSpec(
  inventory: RigInventory,
  server: McpServerRecord,
  options?: ReadMcpServerLaunchSpecOptions
): McpLaunchSpec {
  if (!server || typeof server !== 'object' || typeof server.name !== 'string') {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }

  const absPath = rebuildConfigPath(inventory, server.sourceFile);

  if (isSensitivePath(absPath)) throw configUnreadable();

  let realPath: string;
  try {
    realPath = fs.realpathSync(absPath);
  } catch {
    throw configUnreadable();
  }
  if (isSensitivePath(realPath)) throw configUnreadable();

  const dirs = resolveConfigDirs(inventory.homeDir ?? undefined, options?.env);
  const homeReal = canonicalRoot(dirs.homeDir);
  const claudeConfigReal = canonicalRoot(dirs.claudeConfigDir);
  const codexHomeReal = canonicalRoot(dirs.codexHome);
  const projectRootReal = inventory.projectRoot ? canonicalRoot(inventory.projectRoot) : null;

  // Type check before reading: regular file only (rejects directories/FIFOs).
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    throw configUnreadable();
  }
  if (!stat.isFile()) throw configUnreadable();

  const format = inferFormat(server);

  // Scope/format-aware root containment. ~/.claude.json is always anchored to
  // the real home directory even for project-key records.
  if (format === 'claude-global-json') {
    if (!isContainedInRoot(homeReal, realPath)) throw configUnreadable();
  } else if (server.scope === 'project') {
    if (projectRootReal === null || !isContainedInRoot(projectRootReal, realPath)) {
      throw configUnreadable();
    }
  } else {
    const withinGlobalRoot =
      isContainedInRoot(homeReal, realPath) ||
      isContainedInRoot(claudeConfigReal, realPath) ||
      isContainedInRoot(codexHomeReal, realPath);
    if (!withinGlobalRoot) throw configUnreadable();
  }

  const maxBytes = format === 'toml' ? MAX_TOML_BYTES : MAX_JSON_BYTES;
  const content = readBoundedRegularFile(realPath, maxBytes);

  if (format === 'toml') {
    const entry = parseTomlLaunchServer(content, server.name);
    if (!entry) throw configUnreadable();

    const fp: Fingerprint = {
      cmd: entry.command,
      args: entry.args,
      urlOriginPath: entry.url ? scrubUrlOriginPath(entry.url) : null,
    };
    verifyHash(fp, server.configHash);

    const transport = resolveTransport(entry.explicitTransport, entry.command, entry.url);
    if (typeof entry.command !== 'string' || entry.command.trim() === '' || transport !== 'stdio') {
      throw new AdapterError('MCP_PROBE_NO_COMMAND');
    }

    let cwd: string | null = null;
    if (typeof entry.cwd === 'string' && entry.cwd.trim() !== '') {
      cwd = path.resolve(path.dirname(realPath), entry.cwd);
    }

    return { command: entry.command, args: entry.args, env: { ...entry.env }, cwd };
  }

  let parsed: unknown;
  try {
    const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
    parsed = JSON.parse(text);
  } catch {
    throw configUnreadable();
  }
  if (!isPlainObject(parsed)) throw configUnreadable();

  let rawEntry: Record<string, unknown>;
  let fp: Fingerprint;

  if (format === 'claude-global-json' && server.scope === 'project') {
    if (!isPlainObject(parsed.projects)) throw configUnreadable();
    const targetNorm = normalizeForCompare(inventory.projectRoot ?? '');
    const targetRealNorm = projectRootReal ? normalizeForCompare(projectRootReal) : null;
    const projects = parsed.projects;

    const candidates: Array<{ raw: Record<string, unknown>; fp: Fingerprint }> = [];
    for (const key of Object.keys(projects)) {
      const keyNorm = normalizeForCompare(key);
      const matches = keyNorm === targetNorm || (targetRealNorm !== null && keyNorm === targetRealNorm);
      if (!matches) continue;
      const proj = projects[key];
      if (!isPlainObject(proj) || !hasOwn(proj, 'mcpServers')) continue;
      const map = proj.mcpServers;
      if (!isPlainObject(map) || !hasOwn(map, server.name)) continue;
      const candidate = map[server.name];
      if (!isPlainObject(candidate)) continue;
      candidates.push({ raw: candidate, fp: fingerprintJsonEntry(candidate, format) });
    }

    if (candidates.length === 0) throw configUnreadable();

    const hashConsistent = candidates.filter((candidate) => {
      try {
        verifyHash(candidate.fp, server.configHash);
        return true;
      } catch {
        return false;
      }
    });

    // Exactly one hash-consistent candidate may be chosen; zero means the
    // config drifted; more than one is an unresolved conflict/duplicate.
    if (hashConsistent.length === 0) throw configUnreadable();
    if (hashConsistent.length > 1) throw configUnreadable();
    rawEntry = hashConsistent[0].raw;
    fp = hashConsistent[0].fp;
  } else {
    const selected = selectJsonEntry(parsed, server, format);
    rawEntry = selected.raw;
    fp = selected.fp;
    verifyHash(fp, server.configHash);
  }

  const explicitTransport =
    typeof rawEntry.type === 'string'
      ? (rawEntry.type as string)
      : typeof rawEntry.transport === 'string'
        ? (rawEntry.transport as string)
        : null;
  const rawUrlForTransport =
    typeof rawEntry.url === 'string'
      ? rawEntry.url
      : typeof rawEntry.serverUrl === 'string'
        ? (rawEntry.serverUrl as string)
        : null;
  const transport = resolveTransport(explicitTransport, fp.cmd, rawUrlForTransport);

  if (typeof fp.cmd !== 'string' || fp.cmd.trim() === '' || transport !== 'stdio') {
    throw new AdapterError('MCP_PROBE_NO_COMMAND');
  }

  const env = readStringEnv(rawEntry.env);

  let cwd: string | null = null;
  if (typeof rawEntry.cwd === 'string' && rawEntry.cwd.trim() !== '') {
    cwd = path.resolve(path.dirname(realPath), rawEntry.cwd);
  }

  return { command: fp.cmd, args: fp.args, env, cwd };
}
