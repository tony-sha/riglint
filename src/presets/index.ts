import type {
  AgentId,
  AssetScope,
  InstructionFile,
  McpServerRecord,
  RigInventory,
  SkillBundleFile,
  SkillRecord,
} from '../types/index.js';
import { estimateTokens, sha256Hex, shortHash } from '../utils/index.js';

export const PRESET_NAMES = ['bloated-monorepo', 'colliding-skills', 'clean-reference'] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

export interface PresetMeta {
  name: PresetName;
  label: string;
  description: string;
}

const DEFAULT_IGNORED_PREFIXES = [
  '.git/',
  '.next/',
  'build/',
  'coverage/',
  'dist/',
  'node_modules/',
];

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function makeInst(
  agent: AgentId,
  scope: AssetScope,
  tier: 'always-loaded' | 'conditional',
  path: string,
  relDir: string,
  rawContent: string,
): InstructionFile {
  const content = rawContent.replace(/\r\n?/g, '\n');
  const lines = content === '' ? 0 : content.split('\n').length;
  return {
    id: shortHash(`${scope}:${agent}:${path}`),
    agent,
    scope,
    tier,
    path,
    relDir,
    bytes: content.length,
    lines,
    tokens: estimateTokens(content),
    truncated: false,
    content,
    contentHash: sha256Hex(content),
  };
}

function makeBundle(relPath: string, kind: SkillBundleFile['kind'], content: string): SkillBundleFile {
  const normalized = content.replace(/\r\n?/g, '\n');
  return {
    relPath,
    kind,
    bytes: normalized.length,
    hash: sha256Hex(normalized),
    truncated: false,
  };
}

function makeSkill(opts: {
  agent: AgentId;
  scope: AssetScope;
  dirName: string;
  skillDirPath: string;
  name: string;
  description: string;
  bodyContent: string;
  extraFiles?: Array<{ relPath: string; kind: SkillBundleFile['kind']; content: string }>;
  viaSymlink?: boolean;
  realpathSeed?: string;
  hasFrontmatter?: boolean;
  frontmatterValid?: boolean;
}): SkillRecord {
  const body = opts.bodyContent.replace(/\r\n?/g, '\n');
  const path = `${opts.skillDirPath}/SKILL.md`;
  const bundleFiles: SkillBundleFile[] = [
    makeBundle('SKILL.md', 'skill', `---\nname: ${opts.name}\ndescription: ${opts.description}\n---\n${body}`),
    ...(opts.extraFiles ?? []).map((f) => makeBundle(f.relPath, f.kind, f.content)),
  ].sort((a, b) => cmpStr(a.relPath, b.relPath));

  const contentHash = sha256Hex(bundleFiles.map((f) => `${f.relPath}:${f.hash}\n`).join(''));
  const hasReferences = bundleFiles.some((f) => f.kind === 'reference' || f.relPath.startsWith('references/'));

  return {
    id: shortHash(`${opts.scope}:${opts.agent}:${path}`),
    agent: opts.agent,
    scope: opts.scope,
    dirName: opts.dirName,
    path,
    skillDirPath: opts.skillDirPath,
    canonicalRealpathHash: sha256Hex(opts.realpathSeed ?? `canonical:${opts.skillDirPath}`),
    viaSymlink: opts.viaSymlink ?? false,
    hasFrontmatter: opts.hasFrontmatter ?? true,
    frontmatterValid: opts.frontmatterValid ?? true,
    name: opts.name,
    description: opts.description,
    metaTokens: estimateTokens(`${opts.name}\n${opts.description}`),
    bodyLineCount: body === '' ? 0 : body.split('\n').length,
    bodyTokens: estimateTokens(body),
    bodyContent: body,
    contentHash,
    bundleFiles,
    hasReferences,
    truncated: false,
  };
}

function makeMcp(opts: {
  name: string;
  sourceFile: string;
  agent: AgentId;
  scope: AssetScope;
  transport: McpServerRecord['transport'];
  enabled?: boolean;
  commandDisplay?: string | null;
  argsCount?: number;
  urlOriginPath?: string | null;
  configSeed?: string;
}): McpServerRecord {
  const enabled = opts.enabled ?? true;
  const cmd = opts.commandDisplay ?? null;
  const argsCount = opts.argsCount ?? 0;
  const urlOriginPath = opts.urlOriginPath ?? null;
  return {
    id: shortHash(`${opts.scope}:${opts.agent}:${opts.sourceFile}:${opts.name}`),
    name: opts.name,
    sourceFile: opts.sourceFile,
    agent: opts.agent,
    scope: opts.scope,
    transport: opts.transport,
    enabled,
    commandDisplay: cmd,
    argsCount,
    urlOriginPath,
    configHash: sha256Hex(opts.configSeed ?? JSON.stringify({ name: opts.name, cmd, argsCount, urlOriginPath })),
    estimatedTokens: enabled ? 1800 : 0,
  };
}

function buildLongSection(topic: string, count: number): string {
  const lines: string[] = [`## ${topic}`];
  for (let i = 1; i <= count; i++) {
    lines.push(
      `- Rule ${i}: Always verify ${topic.toLowerCase()} invariants, structured telemetry labels, retry budgets, idempotency keys, and rollback checkpoints before shipping production changes to staging or canary environments.`,
    );
  }
  return lines.join('\n');
}

function buildBloatedMonorepo(): RigInventory {
  const sharedSecurityPara =
    'Every engineering pull request across the monorepo must preserve deterministic builds, strict TypeScript compilation, zero runtime secret leakage, and clean audit trails for all automated configuration changes before deployment approval.';
  const sharedReleasePara =
    'Release engineers coordinate staged rollouts across web, worker, and gateway packages using reproducible artifact hashes, canary verification checks, changelog verification, and rollback readiness prior to tagging a release candidate.';

  const claudeContent = [
    '# Monorepo Engineering Handbook',
    '',
    'Always use pnpm to install dependencies and run workspace scripts.',
    'Always use vitest for unit and integration testing across frontend packages.',
    'Always reply to the user in English.',
    'Always squash pull requests when merging into main.',
    '',
    sharedSecurityPara,
    '',
    sharedReleasePara,
    '',
    'See [legacy runbook](docs/legacy-deploy-guide.md) and `configs/deprecated-flags.json` for historical notes.',
    '',
    '```bash',
    'npm run verify:legacy',
    'pnpm run lint',
    '```',
    '',
    buildLongSection('Architecture Standards', 32),
    '',
    buildLongSection('Service Reliability Checklist', 32),
    '',
    buildLongSection('Observability Requirements', 32),
    '',
    buildLongSection('Database Migration Process', 32),
    '',
    buildLongSection('Frontend Performance Budgets', 32),
  ].join('\n');

  const agentsContent = [
    '# AGENTS.md — Workspace Guidelines',
    '',
    'Always use npm to install dependencies in this repository.',
    'Always use jest for JavaScript unit tests and component assertions.',
    'Never commit secrets or .env files to the repository.',
    '',
    sharedSecurityPara,
    '',
    sharedReleasePara,
    '',
    'Refer to [missing onboarding](docs/old-onboarding.md) for local setup.',
    '',
    '```bash',
    'pnpm run build:ghost',
    '```',
    '',
    buildLongSection('Monorepo Tooling Conventions', 24),
    '',
    buildLongSection('Pull Request Review Guidelines', 24),
  ].join('\n');

  const globalClaudeContent = [
    '# Global Defaults',
    '',
    'Always use pnpm for JavaScript repositories.',
    'Ask before committing changes unless explicitly requested.',
  ].join('\n');

  const instructions: InstructionFile[] = [
    makeInst('claude', 'global', 'always-loaded', '~/.claude/CLAUDE.md', '', globalClaudeContent),
    makeInst('claude', 'project', 'always-loaded', 'CLAUDE.md', '', claudeContent),
    makeInst('agents', 'project', 'always-loaded', 'AGENTS.md', '', agentsContent),
  ].sort((a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path));

  const skills: SkillRecord[] = [
    // Colliding trio (code-review / pr-reviewer / diff-checker)
    makeSkill({
      agent: 'claude',
      scope: 'global',
      dirName: 'code-review',
      skillDirPath: '~/.claude/skills/code-review',
      name: 'code-review',
      description:
        'Review pull request code diffs, inspect bugs, check security issues, and give feedback on code quality changes.',
      bodyContent: '# Code Review\nInspect git diff and highlight correctness, security, and maintainability findings.',
    }),
    makeSkill({
      agent: 'claude',
      scope: 'global',
      dirName: 'pr-reviewer',
      skillDirPath: '~/.claude/skills/pr-reviewer',
      name: 'pr-reviewer',
      description:
        'Review pull request code diffs, check bugs, inspect security issues, and provide feedback on code quality changes.',
      bodyContent: '# PR Reviewer\nReview pull request changes and report correctness and security concerns.',
    }),
    makeSkill({
      agent: 'claude',
      scope: 'global',
      dirName: 'diff-checker',
      skillDirPath: '~/.claude/skills/diff-checker',
      name: 'diff-checker',
      description:
        'Check pull request code diffs for bugs, security issues, and code quality feedback across changed files.',
      bodyContent: '# Diff Checker\nCompare changed files and summarize bugs and style defects.',
    }),
    // Drifted skill #1: release-notes differs between claude and codex
    makeSkill({
      agent: 'claude',
      scope: 'global',
      dirName: 'release-notes',
      skillDirPath: '~/.claude/skills/release-notes',
      name: 'release-notes',
      description: 'Generate structured changelog summaries and release notes from git tag commit history.',
      bodyContent: '# Release Notes (v2)\nGroup commits by feat, fix, and breaking changes.',
      extraFiles: [{ relPath: 'references/format.md', kind: 'reference', content: '# Format v2\nUse Keep a Changelog.' }],
    }),
    makeSkill({
      agent: 'codex',
      scope: 'global',
      dirName: 'release-notes',
      skillDirPath: '~/.codex/skills/release-notes',
      name: 'release-notes',
      description: 'Generate changelog release notes from commit history.',
      bodyContent: '# Release Notes (v1)\nList raw commit subjects since previous tag.',
    }),
    // Drifted skill #2: db-migrate differs between claude and codex
    makeSkill({
      agent: 'claude',
      scope: 'global',
      dirName: 'db-migrate',
      skillDirPath: '~/.claude/skills/db-migrate',
      name: 'db-migrate',
      description: 'Draft and validate PostgreSQL schema migration scripts with rollback verification.',
      bodyContent: '# DB Migrate\nAlways include reversible down migrations and index safety notes.',
    }),
    makeSkill({
      agent: 'codex',
      scope: 'global',
      dirName: 'db-migrate',
      skillDirPath: '~/.codex/skills/db-migrate',
      name: 'db-migrate',
      description: 'Draft SQL schema migrations.',
      bodyContent: '# DB Migrate (Legacy)\nGenerate forward-only SQL migration files.',
    }),
    // Oversized description skill (RL-TAX-05)
    makeSkill({
      agent: 'claude',
      scope: 'global',
      dirName: 'ci-triage',
      skillDirPath: '~/.claude/skills/ci-triage',
      name: 'ci-triage',
      description:
        'Comprehensive continuous integration failure triage and pipeline diagnostics helper that inspects build logs, flaky test reports, container exit codes, dependency resolution errors, cache misses, artifact upload timeouts, matrix job failures, lint errors, typecheck diagnostics, and deployment gate blockers across every repository workflow step to produce root-cause summaries and remediation checklists for engineering teams.',
      bodyContent: '# CI Triage\nInspect failing workflow logs and isolate the first failing step.',
    }),
  ].sort((a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path));

  const mcpServers: McpServerRecord[] = [
    makeMcp({ name: 'filesystem', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'stdio', commandDisplay: 'mcp-server-filesystem', argsCount: 2 }),
    makeMcp({ name: 'github', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'http', urlOriginPath: 'https://mcp.example.invalid/github' }),
    makeMcp({ name: 'postgres', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'stdio', commandDisplay: 'mcp-postgres', argsCount: 1 }),
    makeMcp({ name: 'redis', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'stdio', commandDisplay: 'mcp-redis', argsCount: 1 }),
    makeMcp({ name: 'linear', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'http', urlOriginPath: 'https://mcp.example.invalid/linear' }),
    makeMcp({ name: 'sentry', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'http', urlOriginPath: 'https://mcp.example.invalid/sentry' }),
    makeMcp({ name: 'slack', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'http', urlOriginPath: 'https://mcp.example.invalid/slack' }),
    makeMcp({ name: 'search', sourceFile: '~/.claude.json', agent: 'claude', scope: 'global', transport: 'stdio', commandDisplay: 'mcp-search', argsCount: 1 }),
    makeMcp({ name: 'docs', sourceFile: '~/.claude.json', agent: 'claude', scope: 'global', transport: 'http', urlOriginPath: 'https://mcp.example.invalid/docs' }),
    // Duplicate/divergent MCP across configs (RL-DRF-03)
    makeMcp({ name: 'github', sourceFile: '~/.codex/config.toml', agent: 'codex', scope: 'global', transport: 'http', urlOriginPath: 'https://mcp.example.invalid/github-v2', configSeed: 'github-codex-v2' }),
    // Disabled server (must NOT be counted toward estimatedMcpTokens or RL-TAX-04)
    makeMcp({ name: 'legacy-jira', sourceFile: '.mcp.json', agent: 'claude', scope: 'project', transport: 'http', enabled: false, urlOriginPath: 'https://mcp.example.invalid/jira' }),
  ].sort(
    (a, b) =>
      cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.name, b.name) || cmpStr(a.sourceFile, b.sourceFile),
  );

  return {
    schemaVersion: '1.0',
    mode: 'full',
    projectRoot: '/workspace/synthetic-monorepo',
    homeDir: null,
    activeGlobalSkillRoots: ['claude', 'codex'],
    instructions,
    skills,
    mcpServers,
    existingRelPaths: [
      'AGENTS.md',
      'CLAUDE.md',
      'docs/README.md',
      'package.json',
      'src/index.ts',
      'tsconfig.json',
    ],
    ignoredDirPrefixes: [...DEFAULT_IGNORED_PREFIXES],
    scanTruncated: false,
    hasPackageJson: true,
    packageScripts: ['build', 'dev', 'lint', 'test', 'typecheck'],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
  };
}

function buildCollidingSkills(): RigInventory {
  const monolithicLines = ['# Monolithic API Playbook', ''];
  for (let i = 1; i <= 320; i++) {
    monolithicLines.push(`${i}. Validate endpoint contract field_${i}, timeout budget, retry policy, and error envelope.`);
  }

  const instructions: InstructionFile[] = [
    makeInst(
      'claude',
      'project',
      'always-loaded',
      'CLAUDE.md',
      '',
      '# Project Guidelines\n\nUse pnpm for packages and vitest for tests.\n',
    ),
  ];

  const skills: SkillRecord[] = [
    // EN colliding pair 1 (high overlap, no negative boundaries)
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'sql-query-helper',
      skillDirPath: '.claude/skills/sql-query-helper',
      name: 'sql-query-helper',
      description: 'Write, optimize, and analyze SQL database queries and analytics table schemas for metrics reporting.',
      bodyContent: '# SQL Query Helper\nOptimize analytical SQL queries and validate join keys.',
    }),
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'analytics-sql-expert',
      skillDirPath: '.claude/skills/analytics-sql-expert',
      name: 'analytics-sql-expert',
      description: 'Analyze, optimize, and write SQL database queries for analytics table schemas and metrics reporting.',
      bodyContent: '# Analytics SQL Expert\nWrite analytical SQL queries and inspect execution plans.',
    }),
    // CJK colliding pair 2 (high overlap, no negative boundaries)
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'api-doc-writer',
      skillDirPath: '.claude/skills/api-doc-writer',
      name: 'api-doc-writer',
      description: '当用户需要撰写、整理和审查后端接口文档与协议说明时触发，输出清晰的API文档结构。',
      bodyContent: '# 接口文档助手\n整理接口参数、错误码与示例。',
    }),
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'interface-spec-review',
      skillDirPath: '.claude/skills/interface-spec-review',
      name: 'interface-spec-review',
      description: '当用户需要整理、撰写和审查后端接口文档与协议说明时触发，生成清晰的API文档说明。',
      bodyContent: '# 接口规范审查\n核对接口文档字段一致性。',
    }),
    // EN colliding pair 3 (moderate-high overlap, missing negative boundaries)
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'frontend-debug',
      skillDirPath: '.claude/skills/frontend-debug',
      name: 'frontend-debug',
      description: 'Debug React UI layout bugs, CSS styling issues, and browser component rendering errors.',
      bodyContent: '# Frontend Debug\nTrace component rendering and CSS specificity issues.',
    }),
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'ui-style-fixer',
      skillDirPath: '.claude/skills/ui-style-fixer',
      name: 'ui-style-fixer',
      description: 'Fix React UI layout bugs, CSS styling issues, and browser component rendering defects.',
      bodyContent: '# UI Style Fixer\nInspect layout reflow and CSS cascade.',
    }),
    // Vague catch-all trigger (RL-COL-02)
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'general-helper',
      skillDirPath: '.claude/skills/general-helper',
      name: 'general-helper',
      description: 'Helps with coding tasks.',
      bodyContent: '# General Helper\nAssists with miscellaneous tasks.',
    }),
    // Monolithic skill without references/ (RL-SKL-02)
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'api-playbook',
      skillDirPath: '.claude/skills/api-playbook',
      name: 'api-playbook',
      description:
        'Generate OpenAPI schemas and gRPC protobuf compatibility matrices. Do not use for markdown documentation or UI styling.',
      bodyContent: monolithicLines.join('\n'),
    }),
  ].sort((a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path));

  return {
    schemaVersion: '1.0',
    mode: 'project-only',
    projectRoot: '/workspace/synthetic-skills-lab',
    homeDir: null,
    activeGlobalSkillRoots: [],
    instructions,
    skills,
    mcpServers: [],
    existingRelPaths: ['CLAUDE.md', 'package.json', 'src/index.ts'],
    ignoredDirPrefixes: [...DEFAULT_IGNORED_PREFIXES],
    scanTruncated: false,
    hasPackageJson: true,
    packageScripts: ['build', 'test'],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
  };
}

function buildCleanReference(): RigInventory {
  const claudeContent = [
    '# Reference Workspace Guide',
    '',
    'Always use pnpm to install dependencies and execute scripts.',
    'Always use vitest for unit tests.',
    'Always reply to the user in English.',
    'Ask before committing changes.',
    '',
    '## Key Commands',
    '',
    '```bash',
    'pnpm run typecheck',
    'pnpm run build',
    'pnpm run test',
    '```',
    '',
    'Architecture overview lives in [docs/architecture.md](docs/architecture.md).',
  ].join('\n');

  const instructions: InstructionFile[] = [
    makeInst('claude', 'project', 'always-loaded', 'CLAUDE.md', '', claudeContent),
  ];

  const skillRef = '# Database Query Patterns\nPrefer parameterized queries and indexed filters.\n';
  const uiRef = '# Accessible Component Checklist\nVerify keyboard focus traps and ARIA roles.\n';
  const releaseRef = '# Release Checklist\nRun `pnpm run test` and verify changelog entries.\n';

  const skills: SkillRecord[] = [
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'postgres-tuning',
      skillDirPath: '.claude/skills/postgres-tuning',
      name: 'postgres-tuning',
      description:
        'Optimize PostgreSQL EXPLAIN ANALYZE plans and B-tree indexes. Do not use for React UI or release workflows.',
      bodyContent:
        '# Postgres Tuning\n\nFollow [references/patterns.md](references/patterns.md) when rewriting slow SQL queries.',
      extraFiles: [{ relPath: 'references/patterns.md', kind: 'reference', content: skillRef }],
    }),
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'a11y-audit',
      skillDirPath: '.claude/skills/a11y-audit',
      name: 'a11y-audit',
      description:
        'Audit WCAG contrast, keyboard navigation, and ARIA semantics in React components. Do not use for SQL databases or CI releases.',
      bodyContent:
        '# Accessibility Audit\n\nCheck [references/checklist.md](references/checklist.md) for component verification steps.',
      extraFiles: [{ relPath: 'references/checklist.md', kind: 'reference', content: uiRef }],
    }),
    makeSkill({
      agent: 'claude',
      scope: 'project',
      dirName: 'semver-release',
      skillDirPath: '.claude/skills/semver-release',
      name: 'semver-release',
      description:
        'Prepare semantic version bumps, CHANGELOG drafts, and git release tags. Do not use for SQL tuning or accessibility reviews.',
      bodyContent:
        '# Semver Release\n\nExecute [references/checklist.md](references/checklist.md) before publishing.',
      extraFiles: [{ relPath: 'references/checklist.md', kind: 'reference', content: releaseRef }],
    }),
  ].sort((a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path));

  const mcpServers: McpServerRecord[] = [
    makeMcp({
      name: 'filesystem',
      sourceFile: '.mcp.json',
      agent: 'claude',
      scope: 'project',
      transport: 'stdio',
      commandDisplay: 'mcp-filesystem',
      argsCount: 1,
    }),
    makeMcp({
      name: 'docs-search',
      sourceFile: '.mcp.json',
      agent: 'claude',
      scope: 'project',
      transport: 'http',
      urlOriginPath: 'https://docs.example.invalid/mcp',
    }),
  ];

  return {
    schemaVersion: '1.0',
    mode: 'project-only',
    projectRoot: '/workspace/clean-reference-rig',
    homeDir: null,
    activeGlobalSkillRoots: [],
    instructions,
    skills,
    mcpServers,
    existingRelPaths: ['CLAUDE.md', 'docs/architecture.md', 'package.json', 'src/index.ts'],
    ignoredDirPrefixes: [...DEFAULT_IGNORED_PREFIXES],
    scanTruncated: false,
    hasPackageJson: true,
    packageScripts: ['build', 'lint', 'test', 'typecheck'],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
  };
}

export function listPresets(): ReadonlyArray<PresetMeta> {
  return [
    {
      name: 'bloated-monorepo',
      label: 'Bloated Monorepo',
      description: '~28k startup tokens, 9 enabled MCPs, duplicate rules, contradictions, dead refs, drift, and collisions.',
    },
    {
      name: 'colliding-skills',
      label: 'Colliding Skills (EN + CJK)',
      description: '8 realistic EN+CJK skills with sharp trigger overlaps, missing boundaries, vague trigger, and monolithic body.',
    },
    {
      name: 'clean-reference',
      label: 'Clean Reference Rig',
      description: 'Concise Grade-A reference setup with bounded skills, progressive disclosure, and 2 scoped MCP servers.',
    },
  ];
}

export function getPresetInventory(name: PresetName): RigInventory {
  switch (name) {
    case 'bloated-monorepo':
      return buildBloatedMonorepo();
    case 'colliding-skills':
      return buildCollidingSkills();
    case 'clean-reference':
      return buildCleanReference();
  }
}
