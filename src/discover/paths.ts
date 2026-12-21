// Cross-agent path registry, env overrides, sensitive-path denylist, and junk/ignored filters

import { homedir } from 'node:os';
import * as path from 'node:path';
import type { AgentId, AssetScope } from '../types/index.js';

export const ALL_AGENT_IDS: readonly AgentId[] = [
  'agents',
  'claude',
  'codex',
  'copilot',
  'cursor',
  'gemini',
  'opencode',
  'pi',
  'windsurf',
];

export const IGNORED_PROJECT_DIRS: readonly string[] = [
  'node_modules',
  '.git',
  'dist',
  'dist-server',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  'target',
  'vendor',
  '.venv',
  '__pycache__',
  '.orca/workspaces',
];

export const IGNORED_DIR_PREFIXES: readonly string[] = IGNORED_PROJECT_DIRS.map((d) => `${d}/`).sort(
  compareCodeUnit,
);

export type McpConfigFormat =
  | 'mcp-json'
  | 'json'
  | 'claude-settings-json'
  | 'claude-global-json'
  | 'vscode-mcp-json'
  | 'opencode-json'
  | 'toml';

export interface GlobalInstructionSpec {
  agent: AgentId;
  absPath: string;
  kind: 'file' | 'rules-dir';
  defaultTier: 'always-loaded' | 'conditional';
  extensions?: readonly string[];
}

export interface GlobalSkillRootSpec {
  agent: AgentId;
  absPath: string;
}

export interface GlobalMcpConfigSpec {
  agent: AgentId;
  absPath: string;
  format: McpConfigFormat;
}

export interface ProjectSkillRootSpec {
  agent: AgentId;
  relPath: string;
}

export interface ProjectMcpConfigSpec {
  agent: AgentId;
  relPath: string;
  format: McpConfigFormat;
}

export interface ResolvedConfigDirs {
  homeDir: string;
  claudeConfigDir: string;
  codexHome: string;
}

export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function normalizeForCompare(p: string): string {
  let out = toPosixPath(p);
  if (/^[A-Za-z]:\//.test(out)) {
    out = out[0].toLowerCase() + out.slice(1);
  }
  // Keep root '/' or 'c:/', otherwise strip trailing slashes
  if (out.length > 1 && !/^[a-z]:\/$/.test(out)) {
    out = out.replace(/\/+$/, '');
  }
  return out;
}

export function resolveHomeDir(
  homeDir?: string,
  env?: Record<string, string | undefined>,
): string {
  if (homeDir && homeDir.trim() !== '') return path.resolve(homeDir);
  if (env) {
    if (env.HOME && env.HOME.trim() !== '') return path.resolve(env.HOME);
    if (env.USERPROFILE && env.USERPROFILE.trim() !== '') return path.resolve(env.USERPROFILE);
    return path.resolve(homedir());
  }
  return path.resolve(homedir());
}

export function resolveConfigDirs(
  homeDir?: string,
  env?: Record<string, string | undefined>,
): ResolvedConfigDirs {
  const effectiveEnv = env ?? process.env;
  const resolvedHome = resolveHomeDir(homeDir, env);
  const rawClaude = effectiveEnv.CLAUDE_CONFIG_DIR?.trim();
  const rawCodex = effectiveEnv.CODEX_HOME?.trim();
  const claudeConfigDir = rawClaude ? path.resolve(rawClaude) : path.join(resolvedHome, '.claude');
  const codexHome = rawCodex ? path.resolve(rawCodex) : path.join(resolvedHome, '.codex');
  return {
    homeDir: resolvedHome,
    claudeConfigDir,
    codexHome,
  };
}

export function formatDisplayPath(
  absPath: string,
  scope: AssetScope,
  projectRoot: string | null,
  homeDir: string,
): string {
  const normAbs = normalizeForCompare(path.resolve(absPath));
  if (scope === 'project' && projectRoot) {
    const normRoot = normalizeForCompare(path.resolve(projectRoot));
    if (normAbs === normRoot) return '';
    const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
    if (normAbs.startsWith(prefix)) {
      return toPosixPath(path.resolve(absPath)).slice(prefix.length);
    }
    const rel = path.relative(path.resolve(projectRoot), path.resolve(absPath));
    return toPosixPath(rel);
  }

  const normHome = normalizeForCompare(path.resolve(homeDir));
  if (normAbs === normHome) return '~';
  const homePrefix = normHome.endsWith('/') ? normHome : `${normHome}/`;
  if (normAbs.startsWith(homePrefix)) {
    return `~/${toPosixPath(path.resolve(absPath)).slice(homePrefix.length)}`;
  }
  return toPosixPath(path.resolve(absPath));
}

export function isContainedInRoot(rootReal: string, candidateReal: string): boolean {
  const normRoot = normalizeForCompare(rootReal);
  const normCandidate = normalizeForCompare(candidateReal);
  const rel = path.posix.relative(normRoot, normCandidate);
  if (rel === '' ) return true;
  if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
    return false;
  }
  return true;
}

export function isIgnoredProjectDir(relPosixPath: string): boolean {
  const clean = toPosixPath(relPosixPath).replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  for (let i = 0; i < IGNORED_PROJECT_DIRS.length; i++) {
    const dir = IGNORED_PROJECT_DIRS[i];
    if (clean === dir || clean.startsWith(`${dir}/`)) {
      return true;
    }
  }
  return false;
}

const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  '.git-credentials',
  'credentials.json',
  'auth.json',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'kubeconfig',
]);

const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx)$/i;

export function isSensitivePath(filePath: string): boolean {
  const posix = toPosixPath(filePath).replace(/\/+$/, '');
  if (!posix) return false;
  const lower = posix.toLowerCase();
  const segments = lower.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return false;

  // Anything under .ssh or .aws directory
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] === '.ssh' || segments[i] === '.aws') {
      return true;
    }
  }

  // .docker/config.json
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i] === '.docker' && segments[i + 1] === 'config.json') {
      return true;
    }
  }

  const base = segments[segments.length - 1];
  if (SENSITIVE_EXACT_NAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519')) return true;
  if (base.startsWith('secrets.')) return true;

  return false;
}

const OS_JUNK_EXACT = new Set([
  '.ds_store',
  'thumbs.db',
  '__pycache__',
  'node_modules',
  '.gitkeep',
]);

export function isOsJunk(entryName: string): boolean {
  const lower = entryName.toLowerCase();
  if (OS_JUNK_EXACT.has(lower)) return true;
  if (lower.endsWith('.swp') || lower.endsWith('.pyc')) return true;
  return false;
}

export function getGlobalInstructionSpecs(dirs: ResolvedConfigDirs): GlobalInstructionSpec[] {
  const { homeDir, claudeConfigDir, codexHome } = dirs;
  return [
    { agent: 'claude', absPath: path.join(claudeConfigDir, 'CLAUDE.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'claude', absPath: path.join(claudeConfigDir, 'rules'), kind: 'rules-dir', defaultTier: 'always-loaded', extensions: ['.md'] },
    { agent: 'codex', absPath: path.join(codexHome, 'AGENTS.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'codex', absPath: path.join(codexHome, 'AGENTS.override.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'agents', absPath: path.join(homeDir, '.agents', 'AGENTS.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'cursor', absPath: path.join(homeDir, '.cursorrules'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'cursor', absPath: path.join(homeDir, '.cursor', 'rules'), kind: 'rules-dir', defaultTier: 'conditional', extensions: ['.mdc', '.md'] },
    { agent: 'gemini', absPath: path.join(homeDir, '.gemini', 'GEMINI.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'windsurf', absPath: path.join(homeDir, '.codeium', 'windsurf', 'memories', 'global_rules.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'pi', absPath: path.join(homeDir, '.pi', 'agent', 'AGENTS.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'pi', absPath: path.join(homeDir, '.pi', 'agent', 'CLAUDE.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'opencode', absPath: path.join(homeDir, '.config', 'opencode', 'AGENTS.md'), kind: 'file', defaultTier: 'always-loaded' },
    { agent: 'copilot', absPath: path.join(homeDir, '.copilot', 'copilot-instructions.md'), kind: 'file', defaultTier: 'always-loaded' },
  ];
}

export function getGlobalSkillRoots(dirs: ResolvedConfigDirs): GlobalSkillRootSpec[] {
  const { homeDir, claudeConfigDir, codexHome } = dirs;
  return [
    { agent: 'agents', absPath: path.join(homeDir, '.agents', 'skills') },
    { agent: 'claude', absPath: path.join(claudeConfigDir, 'skills') },
    { agent: 'codex', absPath: path.join(codexHome, 'skills') },
    { agent: 'copilot', absPath: path.join(homeDir, '.copilot', 'skills') },
    { agent: 'cursor', absPath: path.join(homeDir, '.cursor', 'skills') },
    { agent: 'gemini', absPath: path.join(homeDir, '.gemini', 'skills') },
    { agent: 'opencode', absPath: path.join(homeDir, '.config', 'opencode', 'skills') },
    { agent: 'pi', absPath: path.join(homeDir, '.pi', 'agent', 'skills') },
    { agent: 'windsurf', absPath: path.join(homeDir, '.codeium', 'windsurf', 'skills') },
  ];
}

export function getGlobalMcpConfigSpecs(dirs: ResolvedConfigDirs): GlobalMcpConfigSpec[] {
  const { homeDir, claudeConfigDir, codexHome } = dirs;
  return [
    { agent: 'claude', absPath: path.join(homeDir, '.claude.json'), format: 'claude-global-json' },
    { agent: 'claude', absPath: path.join(claudeConfigDir, 'settings.json'), format: 'claude-settings-json' },
    { agent: 'claude', absPath: path.join(claudeConfigDir, 'settings.local.json'), format: 'claude-settings-json' },
    { agent: 'codex', absPath: path.join(codexHome, 'config.toml'), format: 'toml' },
    { agent: 'cursor', absPath: path.join(homeDir, '.cursor', 'mcp.json'), format: 'json' },
    { agent: 'gemini', absPath: path.join(homeDir, '.gemini', 'settings.json'), format: 'json' },
    { agent: 'opencode', absPath: path.join(homeDir, '.config', 'opencode', 'opencode.json'), format: 'opencode-json' },
    { agent: 'windsurf', absPath: path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'), format: 'json' },
  ];
}

export const PROJECT_SKILL_ROOTS: readonly ProjectSkillRootSpec[] = [
  { agent: 'agents', relPath: '.agents/skills' },
  { agent: 'claude', relPath: '.claude/skills' },
  { agent: 'codex', relPath: '.codex/skills' },
  { agent: 'copilot', relPath: '.github/skills' },
  { agent: 'cursor', relPath: '.cursor/skills' },
  { agent: 'gemini', relPath: '.gemini/skills' },
  { agent: 'opencode', relPath: '.opencode/skills' },
  { agent: 'pi', relPath: '.pi/skills' },
  { agent: 'windsurf', relPath: '.windsurf/skills' },
];

export const PROJECT_MCP_CONFIGS: readonly ProjectMcpConfigSpec[] = [
  { agent: 'claude', relPath: '.mcp.json', format: 'mcp-json' },
  { agent: 'claude', relPath: '.claude/settings.json', format: 'claude-settings-json' },
  { agent: 'claude', relPath: '.claude/settings.local.json', format: 'claude-settings-json' },
  { agent: 'codex', relPath: '.codex/config.toml', format: 'toml' },
  { agent: 'copilot', relPath: '.vscode/mcp.json', format: 'vscode-mcp-json' },
  { agent: 'cursor', relPath: '.cursor/mcp.json', format: 'json' },
  { agent: 'gemini', relPath: '.gemini/settings.json', format: 'json' },
  { agent: 'opencode', relPath: 'opencode.json', format: 'opencode-json' },
];

export interface MatchedProjectInstruction {
  agent: AgentId;
  defaultTier: 'always-loaded' | 'conditional';
  checkFrontmatter: 'none' | 'cursor-mdc' | 'claude-rule' | 'windsurf-rule' | 'copilot-instruction';
}

export function matchProjectInstruction(relPosixPath: string): MatchedProjectInstruction | null {
  const clean = toPosixPath(relPosixPath).replace(/^\/+/, '');
  const parts = clean.split('/');
  const base = parts[parts.length - 1];
  const isRoot = parts.length === 1;

  // Root or nested exact filenames
  if (base === 'CLAUDE.md' || base === 'CLAUDE.local.md') {
    if (clean === '.claude/CLAUDE.md') {
      return { agent: 'claude', defaultTier: 'always-loaded', checkFrontmatter: 'none' };
    }
    if (clean === '.pi/CLAUDE.md') {
      return { agent: 'pi', defaultTier: 'always-loaded', checkFrontmatter: 'none' };
    }
    return {
      agent: 'claude',
      defaultTier: isRoot ? 'always-loaded' : 'conditional',
      checkFrontmatter: 'none',
    };
  }

  if (base === 'AGENTS.md' || base === 'AGENTS.override.md') {
    if (clean === '.agents/AGENTS.md') {
      return { agent: 'agents', defaultTier: 'always-loaded', checkFrontmatter: 'none' };
    }
    if (clean === '.pi/AGENTS.md') {
      return { agent: 'pi', defaultTier: 'always-loaded', checkFrontmatter: 'none' };
    }
    if (clean === '.opencode/AGENTS.md') {
      return { agent: 'opencode', defaultTier: 'always-loaded', checkFrontmatter: 'none' };
    }
    if (clean === '.codex/AGENTS.md' || clean === '.codex/AGENTS.override.md') {
      return { agent: 'codex', defaultTier: 'always-loaded', checkFrontmatter: 'none' };
    }
    return {
      agent: 'agents',
      defaultTier: isRoot ? 'always-loaded' : 'conditional',
      checkFrontmatter: 'none',
    };
  }

  if (base === 'GEMINI.md') {
    return {
      agent: 'gemini',
      defaultTier: isRoot ? 'always-loaded' : 'conditional',
      checkFrontmatter: 'none',
    };
  }

  if (base === '.cursorrules') {
    return {
      agent: 'cursor',
      defaultTier: isRoot ? 'always-loaded' : 'conditional',
      checkFrontmatter: 'none',
    };
  }

  if (base === '.windsurfrules') {
    return {
      agent: 'windsurf',
      defaultTier: isRoot ? 'always-loaded' : 'conditional',
      checkFrontmatter: 'none',
    };
  }

  // Known rule directories
  if (clean === '.github/copilot-instructions.md') {
    return { agent: 'copilot', defaultTier: 'always-loaded', checkFrontmatter: 'none' };
  }
  if (clean.startsWith('.github/instructions/') && clean.endsWith('.instructions.md')) {
    return { agent: 'copilot', defaultTier: 'always-loaded', checkFrontmatter: 'copilot-instruction' };
  }
  if (clean.startsWith('.claude/rules/') && clean.endsWith('.md')) {
    return { agent: 'claude', defaultTier: 'always-loaded', checkFrontmatter: 'claude-rule' };
  }
  if (clean.startsWith('.cursor/rules/') && (clean.endsWith('.mdc') || clean.endsWith('.md'))) {
    return { agent: 'cursor', defaultTier: 'conditional', checkFrontmatter: 'cursor-mdc' };
  }
  if (clean.startsWith('.windsurf/rules/') && clean.endsWith('.md')) {
    return { agent: 'windsurf', defaultTier: 'conditional', checkFrontmatter: 'windsurf-rule' };
  }

  return null;
}
