// Strictly allowlisted MCP configuration extractor (zero secret retention; Node >= 20)

import * as fs from 'node:fs';
import type { AgentId, AssetScope, McpServerRecord } from '../types/index.js';
import { parseTomlMcpServers, scrubUrlOriginPath, sha256Hex, shortHash } from '../utils/index.js';
import {
  formatDisplayPath,
  isContainedInRoot,
  isSensitivePath,
  normalizeForCompare,
  type McpConfigFormat,
} from './paths.js';

export const MAX_MCP_JSON_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_MCP_TOML_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MCP_TOKENS_PER_SERVER = 1800;

export interface McpParseResult {
  servers: McpServerRecord[];
  enabledMcpjsonServers: string[];
  disabledMcpjsonServers: string[];
  skippedTooLarge: string[];
  skippedSymlinkEscapes: number;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function commandBasename(cmd: string): string | null {
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const base = parts[parts.length - 1];
  return base || null;
}

function resolveTransport(
  explicit: string | null,
  command: string | null,
  url: string | null,
): 'stdio' | 'http' | 'sse' | 'unknown' {
  const norm = explicit?.trim().toLowerCase();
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

function toStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] === 'string') {
      out.push(raw[i]);
    }
  }
  return out;
}

function extractAllowlistedServer(
  name: string,
  rawEntry: unknown,
  agent: AgentId,
  scope: AssetScope,
  sourceFile: string,
  format: McpConfigFormat,
): McpServerRecord | null {
  if (!isPlainObject(rawEntry)) return null;

  // Strictly read ONLY allowlisted fields. Never touch env, headers, oauth, auth, etc.
  let cmd: string | null = null;
  let args: string[] = [];

  if (format === 'opencode-json' && Array.isArray(rawEntry.command)) {
    const parts = toStringList(rawEntry.command);
    if (parts.length > 0) {
      cmd = parts[0];
      args = parts.slice(1);
    }
  } else {
    if (typeof rawEntry.command === 'string') {
      cmd = rawEntry.command;
    }
    if (Array.isArray(rawEntry.args)) {
      args = toStringList(rawEntry.args);
    }
  }

  let rawUrl: string | null = null;
  if (typeof rawEntry.url === 'string') {
    rawUrl = rawEntry.url;
  } else if (typeof rawEntry.serverUrl === 'string') {
    rawUrl = rawEntry.serverUrl;
  }

  let explicitTransport: string | null = null;
  if (typeof rawEntry.type === 'string') {
    explicitTransport = rawEntry.type;
  } else if (typeof rawEntry.transport === 'string') {
    explicitTransport = rawEntry.transport;
  }

  const disabledFlag = rawEntry.disabled === true;
  const enabledFlag = rawEntry.enabled === false ? false : true;
  const enabled = !disabledFlag && enabledFlag;

  const commandDisplay = cmd ? commandBasename(cmd) : null;
  const argsCount = args.length;
  const urlOriginPath = rawUrl ? scrubUrlOriginPath(rawUrl) : null;
  const transport = resolveTransport(explicitTransport, cmd, rawUrl);

  // Hash normalized command + args + urlOriginPath, then immediately discard raw cmd/args/url
  const configHash = sha256Hex(
    JSON.stringify({
      cmd,
      args,
      urlOriginPath,
    }),
  );

  // Drop raw sensitive references before constructing output record
  cmd = null;
  args = [];
  rawUrl = null;

  return {
    id: shortHash(`${scope}:${agent}:${sourceFile}:${name}`),
    name,
    sourceFile,
    agent,
    scope,
    transport,
    enabled,
    commandDisplay,
    argsCount,
    urlOriginPath,
    configHash,
    estimatedTokens: enabled ? DEFAULT_MCP_TOKENS_PER_SERVER : 0,
  };
}

function readBoundedRegularFile(
  absPath: string,
  maxBytes: number,
): { status: 'ok'; content: string } | { status: 'too-large' } | { status: 'skip' } {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number | null = null;
  try {
    const preStat = fs.statSync(absPath);
    if (!preStat.isFile()) return { status: 'skip' };
    if (preStat.size > maxBytes) return { status: 'too-large' };

    fd = fs.openSync(absPath, openFlags);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) return { status: 'skip' };
    if (fdStat.size > maxBytes) return { status: 'too-large' };

    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;

    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) {
        return { status: 'too-large' };
      }
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }

    const content = Buffer.concat(chunks, total).toString('utf8');
    return { status: 'ok', content };
  } catch {
    return { status: 'skip' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

export interface ParseMcpConfigFileParams {
  absPath: string;
  agent: AgentId;
  scope: AssetScope;
  format: McpConfigFormat;
  projectRoot: string | null;
  projectRootReal: string | null;
  homeDir: string;
}

function extractServersFromMap(
  mapObj: unknown,
  agent: AgentId,
  scope: AssetScope,
  sourceFile: string,
  format: McpConfigFormat,
  out: McpServerRecord[],
): void {
  if (!isPlainObject(mapObj)) return;
  const keys = Object.keys(mapObj);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!hasOwn(mapObj, key)) continue;
    const record = extractAllowlistedServer(key, mapObj[key], agent, scope, sourceFile, format);
    if (record) out.push(record);
  }
}

export function parseMcpConfigFile(params: ParseMcpConfigFileParams): McpParseResult {
  const result: McpParseResult = {
    servers: [],
    enabledMcpjsonServers: [],
    disabledMcpjsonServers: [],
    skippedTooLarge: [],
    skippedSymlinkEscapes: 0,
  };

  const { absPath, agent, scope, format, projectRoot, projectRootReal, homeDir } = params;

  if (isSensitivePath(absPath)) {
    return result;
  }

  let resolvedReal: string;
  try {
    resolvedReal = fs.realpathSync(absPath);
  } catch {
    return result;
  }

  if (scope === 'project' && projectRootReal) {
    if (!isContainedInRoot(projectRootReal, resolvedReal)) {
      result.skippedSymlinkEscapes += 1;
      return result;
    }
  }

  if (isSensitivePath(resolvedReal)) {
    return result;
  }

  const displayPath = formatDisplayPath(absPath, scope, projectRoot, homeDir);

  if (format === 'toml') {
    const readRes = readBoundedRegularFile(resolvedReal, MAX_MCP_TOML_BYTES);
    if (readRes.status === 'too-large') {
      result.skippedTooLarge.push(displayPath);
      return result;
    }
    if (readRes.status !== 'ok') return result;

    const parsed = parseTomlMcpServers(readRes.content);
    for (let i = 0; i < parsed.entries.length; i++) {
      const entry = parsed.entries[i];
      result.servers.push({
        id: shortHash(`${scope}:${agent}:${displayPath}:${entry.name}`),
        name: entry.name,
        sourceFile: displayPath,
        agent,
        scope,
        transport: entry.transport,
        enabled: entry.enabled,
        commandDisplay: entry.commandDisplay,
        argsCount: entry.argsCount,
        urlOriginPath: entry.urlOriginPath,
        configHash: entry.configHash,
        estimatedTokens: entry.enabled ? DEFAULT_MCP_TOKENS_PER_SERVER : 0,
      });
    }
    return result;
  }

  // JSON config formats — enforce 16 MiB cap; NEVER call JSON.parse on truncated buffer
  const readRes = readBoundedRegularFile(resolvedReal, MAX_MCP_JSON_BYTES);
  if (readRes.status === 'too-large') {
    result.skippedTooLarge.push(displayPath);
    return result;
  }
  if (readRes.status !== 'ok') return result;

  let parsedUnknown: unknown;
  try {
    const text = readRes.content.charCodeAt(0) === 0xfeff ? readRes.content.slice(1) : readRes.content;
    parsedUnknown = JSON.parse(text);
  } catch {
    return result;
  }

  if (!isPlainObject(parsedUnknown)) {
    return result;
  }

  if (format === 'claude-global-json') {
    // STRICT ALLOWLIST for ~/.claude.json:
    // Read ONLY top-level mcpServers + projects[<matchingNormalizedProjectRoot>].mcpServers.
    // NEVER inspect history, oauthAccount, userID, email, primaryApiKey, or other projects.
    if (hasOwn(parsedUnknown, 'mcpServers')) {
      extractServersFromMap(
        parsedUnknown.mcpServers,
        agent,
        'global',
        displayPath,
        format,
        result.servers,
      );
    }

    if (projectRoot && hasOwn(parsedUnknown, 'projects') && isPlainObject(parsedUnknown.projects)) {
      const targetNorm = normalizeForCompare(projectRoot);
      const targetRealNorm = projectRootReal ? normalizeForCompare(projectRootReal) : null;
      const projectsObj = parsedUnknown.projects;
      const projectKeys = Object.keys(projectsObj);

      for (let i = 0; i < projectKeys.length; i++) {
        const key = projectKeys[i];
        const keyNorm = normalizeForCompare(key);
        const matches = keyNorm === targetNorm || (targetRealNorm !== null && keyNorm === targetRealNorm);
        if (!matches) continue;

        const projEntry = projectsObj[key];
        if (isPlainObject(projEntry) && hasOwn(projEntry, 'mcpServers')) {
          extractServersFromMap(
            projEntry.mcpServers,
            agent,
            'project',
            displayPath,
            format,
            result.servers,
          );
        }
      }
    }
    return result;
  }

  if (format === 'claude-settings-json') {
    if (hasOwn(parsedUnknown, 'enabledMcpjsonServers')) {
      result.enabledMcpjsonServers.push(...toStringList(parsedUnknown.enabledMcpjsonServers));
    }
    if (hasOwn(parsedUnknown, 'disabledMcpjsonServers')) {
      result.disabledMcpjsonServers.push(...toStringList(parsedUnknown.disabledMcpjsonServers));
    }
    if (hasOwn(parsedUnknown, 'mcpServers')) {
      extractServersFromMap(
        parsedUnknown.mcpServers,
        agent,
        scope,
        displayPath,
        format,
        result.servers,
      );
    }
    return result;
  }

  if (format === 'vscode-mcp-json') {
    if (hasOwn(parsedUnknown, 'servers')) {
      extractServersFromMap(
        parsedUnknown.servers,
        agent,
        scope,
        displayPath,
        format,
        result.servers,
      );
    } else if (hasOwn(parsedUnknown, 'mcpServers')) {
      extractServersFromMap(
        parsedUnknown.mcpServers,
        agent,
        scope,
        displayPath,
        format,
        result.servers,
      );
    }
    return result;
  }

  if (format === 'opencode-json') {
    if (hasOwn(parsedUnknown, 'mcp')) {
      extractServersFromMap(
        parsedUnknown.mcp,
        agent,
        scope,
        displayPath,
        format,
        result.servers,
      );
    } else if (hasOwn(parsedUnknown, 'mcpServers')) {
      extractServersFromMap(
        parsedUnknown.mcpServers,
        agent,
        scope,
        displayPath,
        format,
        result.servers,
      );
    }
    return result;
  }

  // 'mcp-json' and 'json'
  if (hasOwn(parsedUnknown, 'mcpServers')) {
    extractServersFromMap(
      parsedUnknown.mcpServers,
      agent,
      scope,
      displayPath,
      format,
      result.servers,
    );
  }

  return result;
}

export function applyClaudeMcpjsonFlags(
  servers: McpServerRecord[],
  disabledNames: ReadonlySet<string>,
  reEnabledNames: ReadonlySet<string>,
): void {
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i];
    if (s.agent !== 'claude' || s.scope !== 'project' || s.sourceFile !== '.mcp.json') {
      continue;
    }
    if (disabledNames.has(s.name) && !reEnabledNames.has(s.name)) {
      s.enabled = false;
      s.estimatedTokens = 0;
    }
  }
}
