export type AgentId =
  | 'claude'
  | 'codex'
  | 'agents'
  | 'cursor'
  | 'gemini'
  | 'windsurf'
  | 'pi'
  | 'opencode'
  | 'copilot';

export type LoadingTier = 'always-loaded' | 'conditional' | 'on-demand';
export type AssetScope = 'global' | 'project';

export interface InstructionFile {
  id: string;                 // deterministic: sha256Hex(`${scope}:${agent}:${path}`).slice(0, 12)
  agent: AgentId;
  scope: AssetScope;
  tier: 'always-loaded' | 'conditional';
  path: string;               // POSIX display path (relative for project, ~/... or raw for global before redaction)
  relDir: string;             // POSIX directory relative to projectRoot ('' for root or global)
  bytes: number;
  lines: number;
  tokens: number;
  truncated: boolean;
  content: string;            // LF-normalized markdown/text (empty if unreadable)
  contentHash: string;        // sha256Hex(normalizedContent)
}

export interface SkillBundleFile {
  relPath: string;            // POSIX path relative to skill directory (e.g. 'SKILL.md', 'references/rules.md')
  kind: 'skill' | 'reference' | 'script' | 'other';
  bytes: number;
  hash: string;               // sha256Hex(LF-normalized for text, raw bytes for binary)
  truncated: boolean;
}

export interface SkillRecord {
  id: string;                 // deterministic 12-char hex
  agent: AgentId;
  scope: AssetScope;
  dirName: string;            // folder basename containing SKILL.md
  path: string;               // POSIX display path to SKILL.md
  skillDirPath: string;       // POSIX display path to parent skill dir
  canonicalRealpathHash: string; // sha256Hex(resolvedRealpath) — opaque, never exposes symlink target
  viaSymlink: boolean;
  hasFrontmatter: boolean;
  frontmatterValid: boolean;
  name: string;               // frontmatter name (or '' if missing)
  description: string;        // frontmatter description (or '' if missing)
  metaTokens: number;         // tokens(name + description) — always-loaded startup cost
  bodyLineCount: number;
  bodyTokens: number;         // full SKILL.md body tokens — on-demand cost
  bodyContent: string;        // LF-normalized SKILL.md body (NEVER raw scripts/* contents)
  contentHash: string;        // sha256Hex of sorted bundleFiles (`${relPath}:${hash}\n`)
  bundleFiles: SkillBundleFile[]; // sorted by code-unit relPath; OS junk excluded
  hasReferences: boolean;
  truncated: boolean;
}

export interface McpServerRecord {
  id: string;                 // deterministic 12-char hex
  name: string;               // server key name
  sourceFile: string;         // POSIX display path
  agent: AgentId;
  scope: AssetScope;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  enabled: boolean;           // respects disabled: true, enabled: false, disabledMcpjsonServers
  commandDisplay: string | null; // executable basename only (never raw abs path or args)
  argsCount: number;
  urlOriginPath: string | null;  // scheme://host[:port]/scrubbed-path (userinfo, query, fragment, webhook/bot secrets stripped)
  configHash: string;         // sha256Hex of normalized command + args + urlOriginPath
  estimatedTokens: number;    // default 1800 when enabled, 0 when disabled (tagged estimated)
}

export interface PackageJsonScriptEntry {
  dir: string;                 // POSIX directory containing package.json ('' for project root)
  scripts: string[];           // sorted script keys (empty when package.json has no scripts object)
}

export interface RigInventory {
  schemaVersion: '1.0';
  mode: 'full' | 'project-only' | 'global-only' | 'skill-check';
  projectRoot: string | null;          // POSIX, stripped/redacted on export
  homeDir: string | null;              // POSIX, for redactor only, stripped to null on redactReport()
  activeGlobalSkillRoots: AgentId[];   // sorted list of global agent skill roots that exist with >=1 skill
  instructions: InstructionFile[];     // sorted by scope, agent, path
  skills: SkillRecord[];               // sorted by scope, agent, path
  mcpServers: McpServerRecord[];       // sorted by scope, agent, name, sourceFile
  existingRelPaths: string[];          // sorted POSIX project-relative files AND directories
  ignoredDirPrefixes: string[];        // e.g. ['dist/', 'build/', 'node_modules/', '.git/', ...]
  scanTruncated: boolean;              // true if 2,000 file cap or depth > 6 hit
  hasPackageJson: boolean;
  packageScripts: string[];            // sorted script keys from project root package.json
  packageJsonScripts?: PackageJsonScriptEntry[]; // nearest-ancestor resolution data (v0.2.1)
  skippedSymlinkEscapes: number;
  skippedTooLarge: string[];           // POSIX paths exceeding size cap (1 MiB text / 16 MiB JSON)
}
