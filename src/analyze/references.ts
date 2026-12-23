import { detectInventoryLocale, getRuleI18n } from '../i18n/index.js';
import { RULE_METADATA } from '../types/index.js';
import type { Finding, ReportLocale, RigInventory } from '../types/index.js';
import { scanMarkdown, shortHash } from '../utils/index.js';
import { isIgnoredArtifactPath, isIgnoredProjectDir } from '../utils/ignore.js';

const MAX_MESSAGE_LEN = 320;
const MAX_EVIDENCE_LEN = 240;

const EXTERNAL_SCHEME_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;
const PLACEHOLDER_TOKENS = [
  'foo', 'bar', 'baz', 'example', 'sample', 'my-', 'your-', 'my_', 'your_',
  'path/to/', 'yyyy', 'xxx', 'placeholder', '...',
];
const PATH_EXT_RE = /\.(?:[cm]?[jt]sx?|json|md|mdx|ya?ml|toml|py|go|rs|sh|zsh|bash|css|scss|html?|svg|png|jpe?g|webp|sql|txt|xml|ini|conf|cfg|graphql|proto|lock)$/i;
const MIME_TYPE_RE = /^(?:application|text|image|audio|video|font|multipart)\/[a-z0-9.+-]+$/i;
const CMD_PREFIX_RE = /^(?:npm|pnpm|yarn|bun|git|node|python3?|pip|uv|cargo|go|docker|kubectl|curl|wget|cd|ls|rm|cp|mv|mkdir|cat|echo|export)\s+/i;

const YARN_BUILTINS = new Set<string>([
  'install', 'add', 'remove', 'up', 'upgrade', 'init', 'login', 'logout', 'publish', 'pack',
  'link', 'unlink', 'list', 'info', 'why', 'outdated', 'audit', 'cache', 'config', 'version',
  'workspace', 'workspaces', 'dlx', 'exec', 'node', 'create', 'set', 'patch', 'explain',
  'constraints', 'dedupe', 'rebuild', 'run', 'global', 'bin', 'dir', 'help', 'unplug', 'stage',
]);

const RUN_SCRIPT_RE = /\b(npm|pnpm|yarn)\s+run\s+([A-Za-z0-9:._@/-]+)/g;
const MONOREPO_FLAG_RE = /(?:--filter\b|-F\b|--workspace\b|--workspaces\b|-w\b|--prefix\b|-C\b|--dir\b|\bcd\s+[^\s;&|]+\s*&&)/;

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizePosix(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return '..'; // escapes root
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function stripQueryAndAnchor(target: string): string {
  const hashIdx = target.indexOf('#');
  const withoutHash = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
  const queryIdx = withoutHash.indexOf('?');
  return queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
}

function isPlaceholderOrNonPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('#') || trimmed.startsWith('?') || trimmed.startsWith('~') || trimmed.startsWith('/')) {
    return true;
  }
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return true;
  if (/[*?<>{}$[\]]/.test(trimmed)) return true;
  if (trimmed.startsWith('@')) return true; // scoped npm pkg or decorator
  if (MIME_TYPE_RE.test(trimmed)) return true;

  const low = trimmed.toLowerCase();
  for (const token of PLACEHOLDER_TOKENS) {
    if (low.includes(token)) return true;
  }
  return false;
}

function isIgnoredByPrefix(relPath: string, ignoredPrefixes: readonly string[]): boolean {
  const clean = stripTrailingSlash(normalizePosix(relPath));
  if (!clean || clean === '..') return false;
  const withSlash = clean + '/';
  for (const rawPrefix of ignoredPrefixes) {
    const p = stripTrailingSlash(rawPrefix.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (!p) continue;
    if (clean === p || withSlash.startsWith(p + '/')) return true;
  }
  return false;
}

function buildExistingPathSet(paths: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of paths) {
    const norm = stripTrailingSlash(normalizePosix(raw));
    if (!norm || norm === '..') continue;
    set.add(norm);
    // Add all parent directories implicitly
    let idx = norm.lastIndexOf('/');
    while (idx > 0) {
      const parent = norm.slice(0, idx);
      if (set.has(parent)) break;
      set.add(parent);
      idx = parent.lastIndexOf('/');
    }
  }
  return set;
}

/**
 * A token whose basename is nothing but a known extension (e.g. ".js",
 * ".ts", ".json") has an empty stem and is an extension mention, not a path.
 * Ruling B (2026-12-24): such tokens are ignored outright.
 */
function isExtensionOnlyToken(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return /^\.[A-Za-z0-9]+$/.test(base) && PATH_EXT_RE.test(base);
}

/**
 * Markdown link targets are only treated as project paths when they have
 * path shape: a slash, a known file extension, or a ./ / ../ prefix.
 * Bare tokens such as the placeholder literal "URL" are not paths.
 */
function looksLikeMarkdownPathTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (/\s/.test(trimmed)) return false;
  const decoded = safeDecodeUri(stripQueryAndAnchor(trimmed));
  if (isExtensionOnlyToken(decoded)) return false;
  if (decoded.startsWith('./') || decoded.startsWith('../')) return true;
  if (decoded.includes('/')) return true;
  if (PATH_EXT_RE.test(stripTrailingSlash(decoded))) return true;
  return false;
}

/**
 * Bare inline code is only treated as a relative path when it is explicitly
 * dot-prefixed (./ or ../) or carries a known file extension. Generic
 * directory names without a ./ prefix (`tests/`, `__tests__/`) are not
 * treated as repository-root paths. Extension-only tokens (`.js`) are ignored.
 */
function looksLikeInlinePathToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (/\s/.test(trimmed)) return false;
  if (CMD_PREFIX_RE.test(trimmed)) return false;
  if (/[=:|"'()`]/.test(trimmed)) return false;
  if (isPlaceholderOrNonPath(trimmed)) return false;
  if (isExtensionOnlyToken(trimmed)) return false;
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) return true;
  if (PATH_EXT_RE.test(stripTrailingSlash(trimmed))) return true;
  return false;
}

/**
 * A bare basename token has no directory component and no ./ / ../ prefix.
 * Ruling B allows a complete-index basename hit to clear such tokens.
 */
function isBareBasenameToken(rawTarget: string): boolean {
  const trimmed = stripTrailingSlash(rawTarget.trim());
  if (!trimmed) return false;
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) return false;
  return !trimmed.includes('/');
}

function posixDirname(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '' : p.slice(0, idx);
}

/** Directories from the file's own directory up to the project root (root = ''). */
function ancestorDirs(relDir: string): string[] {
  const dirs: string[] = [];
  let dir = relDir;
  for (;;) {
    dirs.push(dir);
    const idx = dir.lastIndexOf('/');
    if (idx < 0) break;
    dir = dir.slice(0, idx);
  }
  if (dirs[dirs.length - 1] !== '') dirs.push('');
  return dirs;
}

function resolveRefTarget(
  rawTarget: string,
  baseDir: string,
  existingSet: Set<string>,
  ignoredPrefixes: readonly string[],
  allowRootFallback: boolean,
): { dead: boolean; resolved: string } {
  const decoded = safeDecodeUri(stripQueryAndAnchor(rawTarget.trim()));
  if (isPlaceholderOrNonPath(decoded)) return { dead: false, resolved: decoded };

  const joined = baseDir ? `${baseDir}/${decoded}` : decoded;
  const relNorm = stripTrailingSlash(normalizePosix(joined));
  if (relNorm === '..' || !relNorm) return { dead: false, resolved: decoded };

  if (isIgnoredByPrefix(relNorm, ignoredPrefixes) || isIgnoredProjectDir(relNorm)) {
    return { dead: false, resolved: relNorm };
  }
  if (existingSet.has(relNorm)) return { dead: false, resolved: relNorm };

  if (allowRootFallback && baseDir) {
    const rootNorm = stripTrailingSlash(normalizePosix(decoded));
    if (rootNorm && rootNorm !== '..') {
      if (isIgnoredByPrefix(rootNorm, ignoredPrefixes) || isIgnoredProjectDir(rootNorm)) {
        return { dead: false, resolved: rootNorm };
      }
      if (existingSet.has(rootNorm)) return { dead: false, resolved: rootNorm };
    }
  }

  return { dead: true, resolved: relNorm };
}

function extractMissingScriptsFromLine(
  lineText: string,
  scriptSet: Set<string>,
): Array<{ cmd: string; script: string }> {
  const trimmed = lineText.trim();
  if (!trimmed || trimmed.startsWith('#')) return [];
  if (MONOREPO_FLAG_RE.test(trimmed)) return [];

  const missing: Array<{ cmd: string; script: string }> = [];
  RUN_SCRIPT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RUN_SCRIPT_RE.exec(trimmed)) !== null) {
    const manager = match[1].toLowerCase();
    const scriptName = match[2];
    if (!scriptName) continue;
    // Skip flags or placeholders
    if (scriptName.startsWith('-')) continue;
    if (/[<>{}$*[\]]/.test(scriptName)) continue;
    const low = scriptName.toLowerCase();
    if (PLACEHOLDER_TOKENS.some((p) => low.includes(p))) continue;
    if (manager === 'yarn' && YARN_BUILTINS.has(low)) continue;
    if (!scriptSet.has(scriptName)) {
      missing.push({ cmd: `${manager} run ${scriptName}`, script: scriptName });
    }
  }
  return missing;
}

export function analyzeReferences(inventory: RigInventory, localeArg?: ReportLocale): Finding[] {
  const locale: ReportLocale = localeArg ?? detectInventoryLocale(inventory);
  const isZh = locale === 'zh-CN';
  const findings: Finding[] = [];
  const seenRefs = new Set<string>();
  const seenScripts = new Set<string>();

  const projectExisting = buildExistingPathSet(inventory.existingRelPaths);
  // Basename index for ruling-B bare-basename fallback. It is only consulted
  // for bare extension tokens in the non-truncated inline loop (the inline
  // loop itself is skipped entirely when scanTruncated is true).
  const projectBasenames = new Set<string>();
  for (const rawPath of inventory.existingRelPaths) {
    const norm = stripTrailingSlash(normalizePosix(rawPath));
    if (!norm) continue;
    const slashIdx = norm.lastIndexOf('/');
    projectBasenames.add(slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm);
  }
  const ignoredPrefixes = inventory.ignoredDirPrefixes;
  const rootScriptSet = new Set(inventory.packageScripts);
  const pkgScopeByDir = new Map<string, Set<string>>();
  if (Array.isArray(inventory.packageJsonScripts)) {
    for (const entry of inventory.packageJsonScripts) {
      pkgScopeByDir.set(entry.dir, new Set(entry.scripts));
    }
  }
  const hasPerDirPkgData = Array.isArray(inventory.packageJsonScripts);

  /**
   * Resolve the script set applicable to a referencing file at relDir.
   * New inventories carry per-directory package.json entries: walk from the
   * file's own directory upward to the root and use the nearest confirmed
   * package.json. Under a truncated scan, a missing nearer entry means the
   * applicable package.json cannot be confirmed -> null (caller skips).
   * Inventories without the per-dir field keep the legacy root-only behavior.
   */
  const resolveScriptSet = (relDir: string): Set<string> | null => {
    if (!hasPerDirPkgData) {
      return inventory.hasPackageJson ? rootScriptSet : null;
    }
    for (const dir of ancestorDirs(relDir)) {
      const confirmed = pkgScopeByDir.get(dir);
      if (confirmed) return confirmed;
      if (inventory.scanTruncated) return null;
      const pkgRel = dir ? `${dir}/package.json` : 'package.json';
      if (projectExisting.has(pkgRel)) return null; // indexed but unparseable
    }
    return null;
  };

  const metaRef = RULE_METADATA['RL-REF-01'];
  const i18nRef = getRuleI18n('RL-REF-01', locale);
  const metaScript = RULE_METADATA['RL-REF-02'];
  const i18nScript = getRuleI18n('RL-REF-02', locale);

  const recordDeadRef = (sourcePath: string, line: number, rawRef: string, resolved: string): void => {
    const key = `${sourcePath}:${resolved}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    findings.push({
      id: shortHash(`RL-REF-01:${key}`),
      ruleId: 'RL-REF-01',
      pillar: metaRef.pillar,
      severity: 'warn',
      title: i18nRef.title,
      message: clip(
        isZh
          ? `${sourcePath}:${line} 引用了 "${rawRef}"，但未找到目标路径（解析为：${resolved}）。`
          : `${sourcePath}:${line} references "${rawRef}", which was not found (resolved: ${resolved}).`,
        MAX_MESSAGE_LEN,
      ),
      locations: [{ path: sourcePath, line }],
      evidence: clip(`${rawRef} -> ${resolved}`, MAX_EVIDENCE_LEN),
      suggestion: i18nRef.remediationSummary,
      estimatedStartupTokensSaved: 0,
      estimatedOnDemandTokensSaved: 0,
    });
  };

  const recordMissingScript = (sourcePath: string, line: number, cmd: string, script: string): void => {
    const key = `${sourcePath}:${script}`;
    if (seenScripts.has(key)) return;
    seenScripts.add(key);
    findings.push({
      id: shortHash(`RL-REF-02:${key}`),
      ruleId: 'RL-REF-02',
      pillar: metaScript.pillar,
      severity: 'warn',
      title: i18nScript.title,
      message: clip(
        isZh
          ? `${sourcePath}:${line} 调用了 "${cmd}"，但 package.json 中未定义脚本 "${script}"。`
          : `${sourcePath}:${line} runs "${cmd}", but script "${script}" is not defined in package.json.`,
        MAX_MESSAGE_LEN,
      ),
      locations: [{ path: sourcePath, line }],
      evidence: clip(cmd, MAX_EVIDENCE_LEN),
      suggestion: i18nScript.remediationSummary,
      estimatedStartupTokensSaved: 0,
      estimatedOnDemandTokensSaved: 0,
    });
  };

  // 1. Project instruction files
  const sortedInstructions = [...inventory.instructions].sort(
    (a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path),
  );
  for (const file of sortedInstructions) {
    // Skip global instruction files (no active project root)
    if (file.scope === 'global' || !file.content) continue;
    const scanned = scanMarkdown(file.content);

    // RL-REF-01: markdown links. When the project index is truncated, link
    // existence cannot be reliably established, so all index-dependent link
    // checks are suppressed (see v0.2.1 precision design).
    if (!inventory.scanTruncated) {
      for (const link of scanned.links) {
        if (isPlaceholderOrNonPath(link.target)) continue;
        if (!looksLikeMarkdownPathTarget(link.target)) continue;
        const check = resolveRefTarget(link.target, file.relDir, projectExisting, ignoredPrefixes, true);
        if (check.dead) {
          recordDeadRef(file.path, link.line, link.target, check.resolved);
        }
      }
    }

    // RL-REF-01: bare inline code path tokens (suppressed if scanTruncated === true)
    if (!inventory.scanTruncated) {
      for (const inline of scanned.inlineCode) {
        if (!looksLikeInlinePathToken(inline.code)) continue;
        const check = resolveRefTarget(inline.code, file.relDir, projectExisting, ignoredPrefixes, true);
        if (check.dead) {
          // Ruling B: a bare extension-bearing basename that exists anywhere in
          // the complete project index is a context-relative/prose mention
          // (e.g. a root AGENTS.md naming `pyproject.toml` that lives in a
          // server subpackage), not a dead root path. Slash-bearing targets
          // keep exact file-dir + root resolution and never use this fallback.
          const decodedToken = safeDecodeUri(stripQueryAndAnchor(inline.code.trim()));
          if (isBareBasenameToken(decodedToken)) {
            const bareNorm = stripTrailingSlash(normalizePosix(decodedToken));
            if (projectBasenames.has(bareNorm)) continue;
          }
          recordDeadRef(file.path, inline.line, inline.code, check.resolved);
        }
      }
    }

    // RL-REF-02: missing package.json scripts, resolved against the nearest
    // package.json ancestor of the referencing file.
    const fileScriptSet = resolveScriptSet(file.relDir);
    if (fileScriptSet) {
      for (const block of scanned.codeBlocks) {
        if (!block.isShell) continue;
        const lines = block.content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const missing = extractMissingScriptsFromLine(lines[i], fileScriptSet);
          for (const m of missing) {
            recordMissingScript(file.path, block.startLine + 1 + i, m.cmd, m.script);
          }
        }
      }
      for (const inline of scanned.inlineCode) {
        const missing = extractMissingScriptsFromLine(inline.code, fileScriptSet);
        for (const m of missing) {
          recordMissingScript(file.path, inline.line, m.cmd, m.script);
        }
      }
    }
  }

  // 2. Skills: check internal markdown links against bundleFiles; check project skill scripts against package.json
  const seenSkillRealpath = new Set<string>();
  const sortedSkills = [...inventory.skills].sort(
    (a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path),
  );
  for (const skill of sortedSkills) {
    const dedupeKey = skill.canonicalRealpathHash || `${skill.scope}:${skill.agent}:${skill.skillDirPath}`;
    if (seenSkillRealpath.has(dedupeKey)) continue;
    seenSkillRealpath.add(dedupeKey);
    if (!skill.bodyContent) continue;

    const scanned = scanMarkdown(skill.bodyContent);
    const bundleSet = buildExistingPathSet(skill.bundleFiles.map((f) => f.relPath));

    for (const link of scanned.links) {
      if (isPlaceholderOrNonPath(link.target)) continue;
      // Non-path tokens such as the literal "[identifier](URL)" are not refs.
      if (!looksLikeMarkdownPathTarget(link.target)) continue;
      // Only check skill-internal links (ignore links escaping with ..)
      const decoded = safeDecodeUri(stripQueryAndAnchor(link.target.trim()));
      const norm = stripTrailingSlash(normalizePosix(decoded));
      if (!norm || norm === '..') continue;
      if (isIgnoredByPrefix(norm, ignoredPrefixes) || isIgnoredArtifactPath(norm)) continue;
      if (!bundleSet.has(norm)) {
        // For project skills, fall back to checking projectExisting before flagging dead.
        // A positive index hit is reliable even when the scan was truncated.
        if (skill.scope === 'project' && projectExisting.has(norm)) continue;
        // Bundle completeness is independent of the truncated project index, so
        // bundle-missing links are still reported when scanTruncated is true.
        recordDeadRef(skill.path, link.line, link.target, norm);
      }
    }

    if (skill.scope === 'project') {
      const skillScriptSet = resolveScriptSet(posixDirname(skill.path));
      if (skillScriptSet) {
        for (const block of scanned.codeBlocks) {
          if (!block.isShell) continue;
          const lines = block.content.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const missing = extractMissingScriptsFromLine(lines[i], skillScriptSet);
            for (const m of missing) {
              recordMissingScript(skill.path, block.startLine + 1 + i, m.cmd, m.script);
            }
          }
        }
        for (const inline of scanned.inlineCode) {
          const missing = extractMissingScriptsFromLine(inline.code, skillScriptSet);
          for (const m of missing) {
            recordMissingScript(skill.path, inline.line, m.cmd, m.script);
          }
        }
      }
    }
  }

  return findings;
}
