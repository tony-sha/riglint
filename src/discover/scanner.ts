// Hardened read-only filesystem scanner for AI coding agent rigs (Node >= 20, zero external deps)

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AgentId,
  AssetScope,
  InstructionFile,
  McpServerRecord,
  RigInventory,
  SkillBundleFile,
  SkillRecord,
} from '../types/index.js';
import { estimateTokens, parseFrontmatter, sha256Hex, shortHash } from '../utils/index.js';
import { applyClaudeMcpjsonFlags, parseMcpConfigFile } from './mcp-parser.js';
import {
  IGNORED_DIR_PREFIXES,
  PROJECT_MCP_CONFIGS,
  PROJECT_SKILL_ROOTS,
  compareCodeUnit,
  formatDisplayPath,
  getGlobalInstructionSpecs,
  getGlobalMcpConfigSpecs,
  getGlobalSkillRoots,
  isContainedInRoot,
  isIgnoredArtifactPath,
  isIgnoredProjectDir,
  isOsJunk,
  isSensitivePath,
  matchProjectInstruction,
  normalizeForCompare,
  resolveConfigDirs,
  resolveHomeDir,
  toPosixPath,
  type MatchedProjectInstruction,
} from './paths.js';

export const MAX_PROJECT_DEPTH = 6;
export const MAX_PROJECT_FILES = 2000;
export const MAX_SKILL_DEPTH = 4;
export const MAX_TEXT_FILE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_PACKAGE_JSON_BYTES = 1024 * 1024; // 1 MiB

export interface ScanRigOptions {
  projectRoot?: string | null;
  includeProject?: boolean;
  includeGlobal?: boolean;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}

export interface ScanSkillDirOptions {
  homeDir?: string;
}

interface BoundedReadResult {
  status: 'ok';
  buffer: Buffer;
  bytes: number;
  truncated: boolean;
}

function readBoundedFile(absPath: string, maxBytes: number): BoundedReadResult | null {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number | null = null;
  try {
    const preStat = fs.statSync(absPath);
    if (!preStat.isFile()) return null;

    fd = fs.openSync(absPath, openFlags);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) return null;

    const totalSize = fdStat.size;
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    let totalRead = 0;
    let truncated = false;

    while (true) {
      const remaining = maxBytes - totalRead;
      if (remaining <= 0) {
        // Peek one extra byte to detect whether file truly exceeds cap
        const peek = Buffer.allocUnsafe(1);
        const peeked = fs.readSync(fd, peek, 0, 1, null);
        if (peeked > 0) truncated = true;
        break;
      }
      const toRead = Math.min(buf.length, remaining);
      const read = fs.readSync(fd, buf, 0, toRead, null);
      if (read === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, read)));
      totalRead += read;
    }

    return {
      status: 'ok',
      buffer: Buffer.concat(chunks, totalRead),
      bytes: totalSize,
      truncated,
    };
  } catch {
    return null;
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

function getInodeKey(absPath: string): string | null {
  try {
    const stat = fs.statSync(absPath, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

function tryRealpath(absPath: string): string | null {
  try {
    return fs.realpathSync(absPath);
  } catch {
    return null;
  }
}

function canonicalKey(scope: AssetScope, realPath: string): string {
  return `${scope}:${normalizeForCompare(realPath)}`;
}

function normalizeLf(raw: string): string {
  return raw.replace(/\r\n?/g, '\n');
}

function isBinaryBuffer(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function resolveInstructionTier(
  spec: MatchedProjectInstruction,
  normalizedContent: string,
): 'always-loaded' | 'conditional' {
  if (spec.checkFrontmatter === 'none') {
    return spec.defaultTier;
  }

  const fm = parseFrontmatter(normalizedContent);
  if (!fm.hasFrontmatter || !fm.valid) {
    return spec.defaultTier;
  }

  if (spec.checkFrontmatter === 'cursor-mdc') {
    if (fm.data.alwaysApply === true) return 'always-loaded';
    if (fm.data.alwaysApply === false) return 'conditional';
    const globs = fm.data.globs;
    if (typeof globs === 'string' && globs.trim() !== '') return 'conditional';
    if (Array.isArray(globs) && globs.some((g) => typeof g === 'string' && g.trim() !== '')) return 'conditional';
    return 'conditional';
  }

  if (spec.checkFrontmatter === 'claude-rule') {
    const paths = fm.data.paths;
    if (typeof paths === 'string' && paths.trim() !== '') return 'conditional';
    if (Array.isArray(paths) && paths.some((p) => typeof p === 'string' && p.trim() !== '')) return 'conditional';
    return 'always-loaded';
  }

  if (spec.checkFrontmatter === 'windsurf-rule') {
    if (fm.data.trigger === 'always_on') return 'always-loaded';
    return 'conditional';
  }

  if (spec.checkFrontmatter === 'copilot-instruction') {
    const applyTo = fm.data.applyTo;
    if (typeof applyTo === 'string' && applyTo.trim() !== '') return 'conditional';
    if (Array.isArray(applyTo) && applyTo.some((a) => typeof a === 'string' && a.trim() !== '')) return 'conditional';
    return 'always-loaded';
  }

  return spec.defaultTier;
}

interface ScanContext {
  projectRoot: string | null;
  projectRootReal: string | null;
  homeDir: string;
  instructions: InstructionFile[];
  seenInstructionIds: Set<string>;
  skills: SkillRecord[];
  seenSkillIds: Set<string>;
  seenSkillRootRealpaths: Set<string>;
  mcpServers: McpServerRecord[];
  seenMcpConfigRealpaths: Set<string>;
  seenInstructionRealpaths: Set<string>;
  existingRelPaths: Set<string>;
  scanTruncated: boolean;
  hasPackageJson: boolean;
  packageScripts: string[];
  packageJsonScripts: Map<string, string[]>;
  skippedSymlinkEscapes: number;
  skippedTooLarge: Set<string>;
}

function readInstructionFile(
  ctx: ScanContext,
  absPath: string,
  agent: AgentId,
  scope: AssetScope,
  spec: MatchedProjectInstruction,
): void {
  if (isSensitivePath(absPath)) return;

  let resolvedReal: string;
  try {
    resolvedReal = fs.realpathSync(absPath);
  } catch {
    return;
  }

  if (scope === 'project' && ctx.projectRootReal) {
    if (!isContainedInRoot(ctx.projectRootReal, resolvedReal)) {
      ctx.skippedSymlinkEscapes += 1;
      return;
    }
  }

  if (isSensitivePath(resolvedReal)) return;

  const canonicalInstructionKey = canonicalKey(scope, resolvedReal);
  if (ctx.seenInstructionRealpaths.has(canonicalInstructionKey)) return;

  const displayPath = formatDisplayPath(absPath, scope, ctx.projectRoot, ctx.homeDir);
  const id = shortHash(`${scope}:${agent}:${displayPath}`);
  if (ctx.seenInstructionIds.has(id)) return;

  const readRes = readBoundedFile(resolvedReal, MAX_TEXT_FILE_BYTES);
  if (!readRes) return;

  ctx.seenInstructionRealpaths.add(canonicalInstructionKey);

  if (readRes.truncated) {
    ctx.skippedTooLarge.add(displayPath);
  }

  const rawText = readRes.buffer.toString('utf8');
  const content = normalizeLf(rawText);
  const tier = resolveInstructionTier(spec, content);
  const lines = content === '' ? 0 : content.split('\n').length;
  const tokens = estimateTokens(content);
  const contentHash = sha256Hex(content);

  let relDir = '';
  if (scope === 'project') {
    const dir = path.posix.dirname(displayPath);
    relDir = dir === '.' ? '' : dir;
  }

  ctx.seenInstructionIds.add(id);
  ctx.instructions.push({
    id,
    agent,
    scope,
    tier,
    path: displayPath,
    relDir,
    bytes: readRes.bytes,
    lines,
    tokens,
    truncated: readRes.truncated,
    content,
    contentHash,
  });
}

function readBundleFiles(
  ctx: ScanContext,
  skillDirAbs: string,
  skillDirReal: string,
  scope: AssetScope,
  collectRelPaths?: Set<string>,
): {
  bundleFiles: SkillBundleFile[];
  skillMdContent: string | null;
  skillMdTruncated: boolean;
  anyTruncated: boolean;
} {
  const bundleFiles: SkillBundleFile[] = [];
  let skillMdContent: string | null = null;
  let skillMdTruncated = false;
  let anyTruncated = false;
  const ancestors = new Set<string>();

  const rootInode = getInodeKey(skillDirAbs);
  if (rootInode) ancestors.add(rootInode);

  const walk = (dirAbs: string, relPrefix: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => compareCodeUnit(a.name, b.name));

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (isOsJunk(entry.name)) continue;

      const childAbs = path.join(dirAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (isIgnoredArtifactPath(childRel)) continue;
      if (isSensitivePath(childRel)) continue;

      let childReal: string;
      try {
        childReal = fs.realpathSync(childAbs);
      } catch {
        continue;
      }

      if (scope === 'project' && ctx.projectRootReal) {
        if (!isContainedInRoot(ctx.projectRootReal, childReal)) {
          ctx.skippedSymlinkEscapes += 1;
          continue;
        }
      } else if (scope === 'global') {
        // For global skill symlinks, keep nested non-root symlink traversal within depth cap
        // (and disallow sensitive targets).
        if (isSensitivePath(childReal)) continue;
      }

      if (isSensitivePath(childReal)) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(childReal);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (depth >= MAX_SKILL_DEPTH) continue;
        const inode = getInodeKey(childReal);
        if (!inode || ancestors.has(inode)) continue;
        if (collectRelPaths) collectRelPaths.add(childRel);
        ancestors.add(inode);
        walk(childAbs, childRel, depth + 1);
        ancestors.delete(inode);
        continue;
      }

      if (!stat.isFile()) continue;
      if (collectRelPaths) collectRelPaths.add(childRel);

      const readRes = readBoundedFile(childReal, MAX_TEXT_FILE_BYTES);
      if (!readRes) continue;

      if (readRes.truncated) {
        anyTruncated = true;
        const disp = formatDisplayPath(childAbs, scope, ctx.projectRoot, ctx.homeDir);
        ctx.skippedTooLarge.add(disp);
      }

      let kind: SkillBundleFile['kind'] = 'other';
      if (childRel === 'SKILL.md') {
        kind = 'skill';
      } else if (childRel.startsWith('references/') || childRel.startsWith('docs/')) {
        kind = 'reference';
      } else if (childRel.startsWith('scripts/')) {
        kind = 'script';
      }

      let hash: string;
      if (isBinaryBuffer(readRes.buffer)) {
        hash = sha256Hex(readRes.buffer);
      } else {
        const normalized = normalizeLf(readRes.buffer.toString('utf8'));
        hash = sha256Hex(normalized);
        if (childRel === 'SKILL.md') {
          skillMdContent = normalized;
          skillMdTruncated = readRes.truncated;
        }
      }

      bundleFiles.push({
        relPath: childRel,
        kind,
        bytes: readRes.bytes,
        hash,
        truncated: readRes.truncated,
      });
    }
  };

  // Suppress unused variable lint if skillDirReal is identical to resolved root
  void skillDirReal;
  walk(skillDirAbs, '', 0);
  bundleFiles.sort((a, b) => compareCodeUnit(a.relPath, b.relPath));

  return { bundleFiles, skillMdContent, skillMdTruncated, anyTruncated };
}

function scanSingleSkillDir(
  ctx: ScanContext,
  skillDirAbs: string,
  agent: AgentId,
  scope: AssetScope,
  viaSymlink: boolean,
  collectRelPaths?: Set<string>,
): void {
  if (isSensitivePath(skillDirAbs)) return;

  let skillDirReal: string;
  try {
    skillDirReal = fs.realpathSync(skillDirAbs);
  } catch {
    return;
  }

  if (scope === 'project' && ctx.projectRootReal) {
    if (!isContainedInRoot(ctx.projectRootReal, skillDirReal)) {
      ctx.skippedSymlinkEscapes += 1;
      return;
    }
  }

  if (isSensitivePath(skillDirReal)) return;

  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(skillDirReal);
  } catch {
    return;
  }
  if (!dirStat.isDirectory()) return;

  const skillMdAbs = path.join(skillDirAbs, 'SKILL.md');
  let skillMdLstat: fs.Stats;
  try {
    skillMdLstat = fs.lstatSync(skillMdAbs);
  } catch {
    return;
  }
  const effectiveViaSymlink = viaSymlink || skillMdLstat.isSymbolicLink();

  let skillMdReal: string;
  try {
    skillMdReal = fs.realpathSync(skillMdAbs);
  } catch {
    return;
  }
  if (scope === 'project' && ctx.projectRootReal) {
    if (!isContainedInRoot(ctx.projectRootReal, skillMdReal)) {
      ctx.skippedSymlinkEscapes += 1;
      return;
    }
  }
  if (isSensitivePath(skillMdReal)) return;

  let skillMdStat: fs.Stats;
  try {
    skillMdStat = fs.statSync(skillMdReal);
  } catch {
    return;
  }
  if (!skillMdStat.isFile()) return;

  const skillMdDisplayPath = formatDisplayPath(skillMdAbs, scope, ctx.projectRoot, ctx.homeDir);
  const skillDirDisplayPath = formatDisplayPath(skillDirAbs, scope, ctx.projectRoot, ctx.homeDir);
  const id = shortHash(`${scope}:${agent}:${skillMdDisplayPath}`);
  if (ctx.seenSkillIds.has(id)) return;

  const bundle = readBundleFiles(ctx, skillDirAbs, skillDirReal, scope, collectRelPaths);
  if (bundle.skillMdContent === null) return;

  const fm = parseFrontmatter(bundle.skillMdContent);
  const name = typeof fm.data.name === 'string' ? fm.data.name.trim() : '';
  const description = typeof fm.data.description === 'string' ? fm.data.description.trim() : '';
  const metaText = [name, description].filter((s) => s.length > 0).join(' ');
  const metaTokens = estimateTokens(metaText);
  const bodyContent = fm.body;
  const bodyLineCount = bodyContent === '' ? 0 : bodyContent.split('\n').length;
  const bodyTokens = estimateTokens(bodyContent);

  const manifestLines = bundle.bundleFiles.map((f) => `${f.relPath}:${f.hash}\n`).join('');
  const contentHash = sha256Hex(manifestLines);
  const hasReferences = bundle.bundleFiles.some((f) => f.kind === 'reference');
  const canonicalRealpathHash = sha256Hex(toPosixPath(skillDirReal));

  ctx.seenSkillIds.add(id);
  ctx.skills.push({
    id,
    agent,
    scope,
    dirName: path.basename(skillDirAbs),
    path: skillMdDisplayPath,
    skillDirPath: skillDirDisplayPath,
    canonicalRealpathHash,
    viaSymlink: effectiveViaSymlink,
    hasFrontmatter: fm.hasFrontmatter,
    frontmatterValid: fm.valid,
    name,
    description,
    metaTokens,
    bodyLineCount,
    bodyTokens,
    bodyContent,
    contentHash,
    bundleFiles: bundle.bundleFiles,
    hasReferences,
    truncated: bundle.skillMdTruncated || bundle.anyTruncated,
  });
}

function scanSkillsRoot(
  ctx: ScanContext,
  rootAbs: string,
  agent: AgentId,
  scope: AssetScope,
): void {
  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(rootAbs);
  } catch {
    return;
  }

  let rootReal: string;
  try {
    rootReal = fs.realpathSync(rootAbs);
  } catch {
    return;
  }

  if (scope === 'project' && ctx.projectRootReal) {
    if (!isContainedInRoot(ctx.projectRootReal, rootReal)) {
      ctx.skippedSymlinkEscapes += 1;
      return;
    }
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(rootReal);
  } catch {
    return;
  }
  if (!rootStat.isDirectory()) return;

  const rootCanonicalKey = canonicalKey(scope, rootReal);
  if (ctx.seenSkillRootRealpaths.has(rootCanonicalKey)) return;
  ctx.seenSkillRootRealpaths.add(rootCanonicalKey);

  const rootViaSymlink = rootLstat.isSymbolicLink();
  const ancestors = new Set<string>();
  const rootInode = getInodeKey(rootReal);
  if (rootInode) ancestors.add(rootInode);

  const visit = (dirAbs: string, viaSymlink: boolean, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareCodeUnit(a.name, b.name));

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (isOsJunk(entry.name)) continue;

      const childAbs = path.join(dirAbs, entry.name);
      if (isSensitivePath(childAbs)) continue;

      const childViaSymlink = viaSymlink || entry.isSymbolicLink();
      let childReal: string;
      try {
        childReal = fs.realpathSync(childAbs);
      } catch {
        continue;
      }

      if (scope === 'project' && ctx.projectRootReal) {
        if (!isContainedInRoot(ctx.projectRootReal, childReal)) {
          ctx.skippedSymlinkEscapes += 1;
          continue;
        }
      }

      let childStat: fs.Stats;
      try {
        childStat = fs.statSync(childReal);
      } catch {
        continue;
      }
      if (!childStat.isDirectory()) continue;

      const inode = getInodeKey(childReal);
      if (!inode || ancestors.has(inode)) continue;

      const skillMdCandidate = path.join(childAbs, 'SKILL.md');
      let hasSkillMd = false;
      try {
        fs.lstatSync(skillMdCandidate);
        hasSkillMd = true;
      } catch {
        hasSkillMd = false;
      }

      if (hasSkillMd) {
        ancestors.add(inode);
        scanSingleSkillDir(ctx, childAbs, agent, scope, childViaSymlink);
        ancestors.delete(inode);
      } else if (depth < 2) {
        ancestors.add(inode);
        visit(childAbs, childViaSymlink, depth + 1);
        ancestors.delete(inode);
      }
    }
  };

  visit(rootAbs, rootViaSymlink, 0);
}

/**
 * Parse package.json text into sorted script keys.
 * Returns null when the text is malformed or not a JSON object.
 * Returns an empty array when the object has no usable "scripts" map.
 */
function parsePackageJsonScriptsText(rawText: string): string[] | null {
  try {
    const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

    const obj = parsed as Record<string, unknown>;
    if (
      Object.prototype.hasOwnProperty.call(obj, 'scripts') &&
      typeof obj.scripts === 'object' &&
      obj.scripts !== null &&
      !Array.isArray(obj.scripts)
    ) {
      const scriptsObj = obj.scripts as Record<string, unknown>;
      return Object.keys(scriptsObj)
        .filter((k) => Object.prototype.hasOwnProperty.call(scriptsObj, k))
        .sort(compareCodeUnit);
    }
    return [];
  } catch {
    // Malformed package.json ignored safely
    return null;
  }
}

function recordPackageJsonEntry(ctx: ScanContext, dir: string, scripts: string[]): void {
  // First successful parse wins per directory; the walk and the root scan may
  // both encounter the root package.json.
  if (!ctx.packageJsonScripts.has(dir)) {
    ctx.packageJsonScripts.set(dir, scripts);
  }
}

function scanProjectPackageJson(ctx: ScanContext): void {
  if (!ctx.projectRoot || !ctx.projectRootReal) return;
  const pkgPath = path.join(ctx.projectRoot, 'package.json');

  let resolvedReal: string;
  try {
    resolvedReal = fs.realpathSync(pkgPath);
  } catch {
    return;
  }

  if (!isContainedInRoot(ctx.projectRootReal, resolvedReal)) {
    ctx.skippedSymlinkEscapes += 1;
    return;
  }

  const readRes = readBoundedFile(resolvedReal, MAX_PACKAGE_JSON_BYTES);
  if (!readRes) return;
  if (readRes.truncated) {
    ctx.skippedTooLarge.add('package.json');
    return;
  }

  const scripts = parsePackageJsonScriptsText(readRes.buffer.toString('utf8'));
  if (scripts === null) return;

  ctx.hasPackageJson = true;
  ctx.packageScripts = scripts;
  recordPackageJsonEntry(ctx, '', scripts);
}

function walkProject(ctx: ScanContext): void {
  if (!ctx.projectRoot || !ctx.projectRootReal) return;
  const rootAbs = ctx.projectRoot;
  const rootReal = ctx.projectRootReal;

  const ancestors = new Set<string>();
  const rootInode = getInodeKey(rootReal);
  if (rootInode) ancestors.add(rootInode);

  let fileCount = 0;

  const walk = (dirAbs: string, relPrefix: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareCodeUnit(a.name, b.name));

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const childAbs = path.join(dirAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (isIgnoredProjectDir(childRel)) {
        continue;
      }

      let childReal: string;
      try {
        childReal = fs.realpathSync(childAbs);
      } catch {
        continue;
      }

      if (!isContainedInRoot(rootReal, childReal)) {
        ctx.skippedSymlinkEscapes += 1;
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(childReal);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (isSensitivePath(childRel)) continue;
        ctx.existingRelPaths.add(childRel);
        if (depth >= MAX_PROJECT_DEPTH) {
          ctx.scanTruncated = true;
          continue;
        }
        const inode = getInodeKey(childReal);
        if (!inode || ancestors.has(inode)) continue;
        ancestors.add(inode);
        walk(childAbs, childRel, depth + 1);
        ancestors.delete(inode);
        continue;
      }

      if (!stat.isFile()) continue;
      if (isSensitivePath(childRel) || isSensitivePath(childReal)) continue;

      if (fileCount >= MAX_PROJECT_FILES) {
        ctx.scanTruncated = true;
        return;
      }

      fileCount += 1;
      ctx.existingRelPaths.add(childRel);

      if (entry.name === 'package.json') {
        const pkgRead = readBoundedFile(childReal, MAX_PACKAGE_JSON_BYTES);
        if (pkgRead && !pkgRead.truncated) {
          const scripts = parsePackageJsonScriptsText(pkgRead.buffer.toString('utf8'));
          if (scripts !== null) {
            const pkgDir = path.posix.dirname(childRel);
            const dirKey = pkgDir === '.' ? '' : pkgDir;
            recordPackageJsonEntry(ctx, dirKey, scripts);
            if (dirKey === '') {
              ctx.hasPackageJson = true;
              ctx.packageScripts = scripts;
            }
          }
        } else if (pkgRead && pkgRead.truncated) {
          ctx.skippedTooLarge.add(childRel);
        }
      }

      const instrMatch = matchProjectInstruction(childRel);
      if (instrMatch) {
        readInstructionFile(ctx, childAbs, instrMatch.agent, 'project', instrMatch);
      }
    }
  };

  walk(rootAbs, '', 0);
}

function finalizeInventory(
  ctx: ScanContext,
  mode: RigInventory['mode'],
): RigInventory {
  const activeGlobalRootsSet = new Set<AgentId>();
  for (let i = 0; i < ctx.skills.length; i++) {
    if (ctx.skills[i].scope === 'global') {
      activeGlobalRootsSet.add(ctx.skills[i].agent);
    }
  }

  const activeGlobalSkillRoots = Array.from(activeGlobalRootsSet).sort(compareCodeUnit);

  const instructions = [...ctx.instructions].sort((a, b) => {
    const s = compareCodeUnit(a.scope, b.scope);
    if (s !== 0) return s;
    const g = compareCodeUnit(a.agent, b.agent);
    if (g !== 0) return g;
    return compareCodeUnit(a.path, b.path);
  });

  const skills = [...ctx.skills].sort((a, b) => {
    const s = compareCodeUnit(a.scope, b.scope);
    if (s !== 0) return s;
    const g = compareCodeUnit(a.agent, b.agent);
    if (g !== 0) return g;
    return compareCodeUnit(a.path, b.path);
  });

  const mcpServers = [...ctx.mcpServers].sort((a, b) => {
    const s = compareCodeUnit(a.scope, b.scope);
    if (s !== 0) return s;
    const g = compareCodeUnit(a.agent, b.agent);
    if (g !== 0) return g;
    const n = compareCodeUnit(a.name, b.name);
    if (n !== 0) return n;
    return compareCodeUnit(a.sourceFile, b.sourceFile);
  });

  const existingRelPaths = Array.from(ctx.existingRelPaths).sort(compareCodeUnit);
  const skippedTooLarge = Array.from(ctx.skippedTooLarge).sort(compareCodeUnit);
  const packageScripts = [...ctx.packageScripts].sort(compareCodeUnit);
  const packageJsonScripts = Array.from(ctx.packageJsonScripts.entries())
    .map(([dir, scripts]) => ({ dir, scripts: [...scripts].sort(compareCodeUnit) }))
    .sort((a, b) => compareCodeUnit(a.dir, b.dir));

  return {
    schemaVersion: '1.0',
    mode,
    projectRoot: ctx.projectRoot ? toPosixPath(ctx.projectRoot) : null,
    homeDir: toPosixPath(ctx.homeDir),
    activeGlobalSkillRoots,
    instructions,
    skills,
    mcpServers,
    existingRelPaths,
    ignoredDirPrefixes: [...IGNORED_DIR_PREFIXES],
    scanTruncated: ctx.scanTruncated,
    hasPackageJson: ctx.hasPackageJson,
    packageScripts,
    packageJsonScripts,
    skippedSymlinkEscapes: ctx.skippedSymlinkEscapes,
    skippedTooLarge,
  };
}

export function scanRig(options: ScanRigOptions = {}): RigInventory {
  const dirs = resolveConfigDirs(options.homeDir, options.env);
  const rawProjectRoot =
    options.projectRoot && options.projectRoot.trim() !== '' ? path.resolve(options.projectRoot) : null;

  let projectRoot: string | null = null;
  let projectRootReal: string | null = null;
  if (rawProjectRoot) {
    try {
      const real = fs.realpathSync(rawProjectRoot);
      const st = fs.statSync(real);
      if (st.isDirectory()) {
        projectRoot = rawProjectRoot;
        projectRootReal = real;
      }
    } catch {
      projectRoot = null;
      projectRootReal = null;
    }
  }

  const doProject = (options.includeProject ?? projectRoot !== null) && projectRoot !== null;
  const doGlobal = options.includeGlobal ?? true;

  let mode: RigInventory['mode'];
  if (doProject && doGlobal) mode = 'full';
  else if (doProject) mode = 'project-only';
  else mode = 'global-only';

  const ctx: ScanContext = {
    projectRoot: doProject ? projectRoot : null,
    projectRootReal: doProject ? projectRootReal : null,
    homeDir: dirs.homeDir,
    instructions: [],
    seenInstructionIds: new Set<string>(),
    skills: [],
    seenSkillIds: new Set<string>(),
    seenSkillRootRealpaths: new Set<string>(),
    mcpServers: [],
    seenMcpConfigRealpaths: new Set<string>(),
    seenInstructionRealpaths: new Set<string>(),
    existingRelPaths: new Set<string>(),
    scanTruncated: false,
    hasPackageJson: false,
    packageScripts: [],
    packageJsonScripts: new Map<string, string[]>(),
    skippedSymlinkEscapes: 0,
    skippedTooLarge: new Set<string>(),
  };

  const disabledMcpjson = new Set<string>();
  const reEnabledMcpjson = new Set<string>();

  if (doGlobal) {
    // Global instruction files
    const globalInstructions = getGlobalInstructionSpecs(dirs);
    for (let i = 0; i < globalInstructions.length; i++) {
      const spec = globalInstructions[i];
      if (spec.kind === 'file') {
        readInstructionFile(ctx, spec.absPath, spec.agent, 'global', {
          agent: spec.agent,
          defaultTier: spec.defaultTier,
          checkFrontmatter: 'none',
        });
      } else {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(spec.absPath, { withFileTypes: true });
        } catch {
          continue;
        }
        entries.sort((a, b) => compareCodeUnit(a.name, b.name));
        for (let j = 0; j < entries.length; j++) {
          const entry = entries[j];
          if (isOsJunk(entry.name)) continue;
          const lower = entry.name.toLowerCase();
          if (spec.extensions && !spec.extensions.some((ext) => lower.endsWith(ext))) {
            continue;
          }
          const childAbs = path.join(spec.absPath, entry.name);
          readInstructionFile(ctx, childAbs, spec.agent, 'global', {
            agent: spec.agent,
            defaultTier: spec.defaultTier,
            checkFrontmatter: spec.agent === 'cursor' ? 'cursor-mdc' : spec.agent === 'claude' ? 'claude-rule' : 'none',
          });
        }
      }
    }

    // Global skill roots (all 9 AgentIds)
    const globalSkillRoots = getGlobalSkillRoots(dirs);
    for (let i = 0; i < globalSkillRoots.length; i++) {
      const spec = globalSkillRoots[i];
      scanSkillsRoot(ctx, spec.absPath, spec.agent, 'global');
    }

    // Global MCP configs
    const globalMcpSpecs = getGlobalMcpConfigSpecs(dirs);
    for (let i = 0; i < globalMcpSpecs.length; i++) {
      const spec = globalMcpSpecs[i];
      if (isSensitivePath(spec.absPath)) continue;
      const configReal = tryRealpath(spec.absPath);
      const configKey =
        configReal !== null && !isSensitivePath(configReal)
          ? canonicalKey('global', configReal)
          : null;
      if (configKey !== null && ctx.seenMcpConfigRealpaths.has(configKey)) continue;
      if (configKey !== null) ctx.seenMcpConfigRealpaths.add(configKey);
      const parsed = parseMcpConfigFile({
        absPath: spec.absPath,
        agent: spec.agent,
        scope: 'global',
        format: spec.format,
        projectRoot: doProject ? projectRoot : null,
        projectRootReal: doProject ? projectRootReal : null,
        homeDir: dirs.homeDir,
      });
      ctx.mcpServers.push(...parsed.servers);
      ctx.skippedSymlinkEscapes += parsed.skippedSymlinkEscapes;
      for (let j = 0; j < parsed.skippedTooLarge.length; j++) {
        ctx.skippedTooLarge.add(parsed.skippedTooLarge[j]);
      }
      if (spec.format === 'claude-settings-json') {
        for (let j = 0; j < parsed.disabledMcpjsonServers.length; j++) {
          disabledMcpjson.add(parsed.disabledMcpjsonServers[j]);
        }
      }
    }
  }

  if (doProject && projectRoot && projectRootReal) {
    // Bounded project walk (instructions + existingRelPaths files & directories)
    walkProject(ctx);

    // Project root package.json (scripts keys only)
    scanProjectPackageJson(ctx);

    // Project skill roots (all 9 AgentIds)
    for (let i = 0; i < PROJECT_SKILL_ROOTS.length; i++) {
      const spec = PROJECT_SKILL_ROOTS[i];
      scanSkillsRoot(ctx, path.join(projectRoot, spec.relPath), spec.agent, 'project');
    }

    // Project MCP configs
    for (let i = 0; i < PROJECT_MCP_CONFIGS.length; i++) {
      const spec = PROJECT_MCP_CONFIGS[i];
      const configAbsPath = path.join(projectRoot, spec.relPath);
      let configKey: string | null = null;
      if (!isSensitivePath(configAbsPath)) {
        const configReal = tryRealpath(configAbsPath);
        if (
          configReal !== null &&
          isContainedInRoot(projectRootReal, configReal) &&
          !isSensitivePath(configReal)
        ) {
          configKey = canonicalKey('project', configReal);
        }
      }
      if (configKey !== null && ctx.seenMcpConfigRealpaths.has(configKey)) continue;
      if (configKey !== null) ctx.seenMcpConfigRealpaths.add(configKey);
      const parsed = parseMcpConfigFile({
        absPath: configAbsPath,
        agent: spec.agent,
        scope: 'project',
        format: spec.format,
        projectRoot,
        projectRootReal,
        homeDir: dirs.homeDir,
      });
      ctx.mcpServers.push(...parsed.servers);
      ctx.skippedSymlinkEscapes += parsed.skippedSymlinkEscapes;
      for (let j = 0; j < parsed.skippedTooLarge.length; j++) {
        ctx.skippedTooLarge.add(parsed.skippedTooLarge[j]);
      }
      if (spec.format === 'claude-settings-json') {
        const localDisabled = new Set<string>(parsed.disabledMcpjsonServers);
        for (let j = 0; j < parsed.disabledMcpjsonServers.length; j++) {
          const name = parsed.disabledMcpjsonServers[j];
          disabledMcpjson.add(name);
          if (spec.relPath === '.claude/settings.local.json') {
            reEnabledMcpjson.delete(name);
          }
        }
        if (spec.relPath === '.claude/settings.local.json') {
          for (let j = 0; j < parsed.enabledMcpjsonServers.length; j++) {
            const name = parsed.enabledMcpjsonServers[j];
            if (!localDisabled.has(name)) {
              reEnabledMcpjson.add(name);
            }
          }
        }
      }
    }

    applyClaudeMcpjsonFlags(ctx.mcpServers, disabledMcpjson, reEnabledMcpjson);
  }

  return finalizeInventory(ctx, mode);
}

export function scanSkillDir(skillDir: string, options: ScanSkillDirOptions = {}): RigInventory {
  const homeDir = resolveHomeDir(options.homeDir);
  const absSkillDir = path.resolve(skillDir);

  let realSkillDir: string | null = null;
  try {
    const r = fs.realpathSync(absSkillDir);
    if (fs.statSync(r).isDirectory()) {
      realSkillDir = r;
    }
  } catch {
    realSkillDir = null;
  }

  const ctx: ScanContext = {
    projectRoot: realSkillDir ? absSkillDir : null,
    projectRootReal: realSkillDir,
    homeDir,
    instructions: [],
    seenInstructionIds: new Set<string>(),
    skills: [],
    seenSkillIds: new Set<string>(),
    seenSkillRootRealpaths: new Set<string>(),
    mcpServers: [],
    seenMcpConfigRealpaths: new Set<string>(),
    seenInstructionRealpaths: new Set<string>(),
    existingRelPaths: new Set<string>(),
    scanTruncated: false,
    hasPackageJson: false,
    packageScripts: [],
    packageJsonScripts: new Map<string, string[]>(),
    skippedSymlinkEscapes: 0,
    skippedTooLarge: new Set<string>(),
  };

  if (realSkillDir) {
    let viaSymlink = false;
    try {
      viaSymlink = fs.lstatSync(absSkillDir).isSymbolicLink();
    } catch {
      viaSymlink = false;
    }
    scanSingleSkillDir(ctx, absSkillDir, 'agents', 'project', viaSymlink, ctx.existingRelPaths);
  }

  return finalizeInventory(ctx, 'skill-check');
}
