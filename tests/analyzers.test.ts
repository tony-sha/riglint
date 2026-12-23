import { describe, expect, it } from 'vitest';
import {
  analyzeReferences,
  analyzeTax,
  auditInventory,
  buildDietPlan,
  computeScore,
} from '../src/analyze/index.js';
import { getPresetInventory, listPresets, PRESET_NAMES } from '../src/presets/index.js';
import type { Finding, InstructionFile, McpServerRecord, RigInventory, SkillRecord } from '../src/types/index.js';
import { estimateTokens, sha256Hex, shortHash } from '../src/utils/index.js';

function baseInventory(overrides: Partial<RigInventory> = {}): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: 'full',
    projectRoot: '/workspace/demo',
    homeDir: null,
    activeGlobalSkillRoots: [],
    instructions: [],
    skills: [],
    mcpServers: [],
    existingRelPaths: ['package.json', 'src/index.ts', 'docs/guide.md', 'docs/assets'],
    ignoredDirPrefixes: ['dist/', 'build/', 'node_modules/', '.git/'],
    scanTruncated: false,
    hasPackageJson: true,
    packageScripts: ['build', 'test', 'lint'],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
    ...overrides,
  };
}

function makeInst(
  path: string,
  content: string,
  opts: Partial<InstructionFile> = {},
): InstructionFile {
  const lines = content === '' ? 0 : content.split('\n').length;
  return {
    id: shortHash(`inst:${path}`),
    agent: opts.agent ?? 'claude',
    scope: opts.scope ?? 'project',
    tier: opts.tier ?? 'always-loaded',
    path,
    relDir: opts.relDir ?? '',
    bytes: content.length,
    lines: opts.lines ?? lines,
    tokens: opts.tokens ?? estimateTokens(content),
    truncated: false,
    content,
    contentHash: sha256Hex(content),
  };
}

function makeSkill(opts: Partial<SkillRecord> & { name: string; path: string; description: string }): SkillRecord {
  const body = opts.bodyContent ?? '# Skill Body\nInstructions here.';
  return {
    id: shortHash(`skill:${opts.path}`),
    agent: opts.agent ?? 'claude',
    scope: opts.scope ?? 'global',
    dirName: opts.dirName ?? opts.name,
    path: opts.path,
    skillDirPath: opts.skillDirPath ?? opts.path.replace(/\/SKILL\.md$/, ''),
    canonicalRealpathHash: opts.canonicalRealpathHash ?? sha256Hex(opts.path),
    viaSymlink: opts.viaSymlink ?? false,
    hasFrontmatter: opts.hasFrontmatter ?? true,
    frontmatterValid: opts.frontmatterValid ?? true,
    name: opts.name,
    description: opts.description,
    metaTokens: opts.metaTokens ?? estimateTokens(`${opts.name}\n${opts.description}`),
    bodyLineCount: opts.bodyLineCount ?? body.split('\n').length,
    bodyTokens: opts.bodyTokens ?? estimateTokens(body),
    bodyContent: body,
    contentHash: opts.contentHash ?? sha256Hex(body),
    bundleFiles: opts.bundleFiles ?? [{ relPath: 'SKILL.md', kind: 'skill', bytes: body.length, hash: sha256Hex(body), truncated: false }],
    hasReferences: opts.hasReferences ?? false,
    truncated: false,
  };
}

function makeMcp(name: string, enabled: boolean, sourceFile = '.mcp.json'): McpServerRecord {
  return {
    id: shortHash(`mcp:${sourceFile}:${name}`),
    name,
    sourceFile,
    agent: 'claude',
    scope: 'project',
    transport: 'stdio',
    enabled,
    commandDisplay: 'mcp-bin',
    argsCount: 0,
    urlOriginPath: null,
    configHash: sha256Hex(`${name}:${enabled}`),
    estimatedTokens: enabled ? 1800 : 0,
  };
}

describe('Tax analyzer (RL-TAX-01..05)', () => {
  it('deduplicates symlinked skill dirs via canonicalRealpathHash and excludes disabled MCPs', () => {
    const sharedHash = sha256Hex('/canonical/shared-skill');
    const inv = baseInventory({
      instructions: [
        makeInst('~/.claude/CLAUDE.md', 'Global rules.', { scope: 'global', tokens: 100 }),
        makeInst('CLAUDE.md', 'Project rules.', { scope: 'project', tokens: 200 }),
        makeInst('apps/web/CLAUDE.md', 'Conditional rules.', { tier: 'conditional', relDir: 'apps/web', tokens: 500 }),
      ],
      skills: [
        makeSkill({ name: 'alpha', path: '~/.claude/skills/alpha/SKILL.md', description: 'Alpha skill.', canonicalRealpathHash: sharedHash, metaTokens: 50, bodyTokens: 300 }),
        makeSkill({ name: 'alpha', path: '~/.codex/skills/alpha/SKILL.md', description: 'Alpha skill.', canonicalRealpathHash: sharedHash, viaSymlink: true, metaTokens: 50, bodyTokens: 300 }),
      ],
      mcpServers: [
        makeMcp('github', true),
        makeMcp('slack', false),
      ],
    });

    const { contextTax } = analyzeTax(inv);
    expect(contextTax.globalInstructionsTokens).toBe(100);
    expect(contextTax.projectInstructionsTokens).toBe(200);
    expect(contextTax.conditionalTokens).toBe(500);
    expect(contextTax.skillMetadataTokens).toBe(50);
    expect(contextTax.onDemandSkillBodyTokens).toBe(300);
    expect(contextTax.measuredStartupTokens).toBe(350);
    expect(contextTax.enabledMcpCount).toBe(1);
    expect(contextTax.disabledMcpCount).toBe(1);
    expect(contextTax.estimatedMcpTokens).toBe(1800);
    expect(contextTax.totalEstimatedStartupTokens).toBe(2150);
    expect(contextTax.pctOf128k).toBe(1.7);
    expect(contextTax.pctOf200k).toBe(1.1);
    expect(contextTax.estCostPer1000TurnsUncachedUsd).toBe(6.45);
    expect(contextTax.estCostPer1000TurnsCachedUsd).toBe(0.65);
  });

  it('triggers RL-TAX-01..05 with clamped savings and redacted previews', () => {
    const fakeToken = 'sk-' + '1234567890abcdef1234';
    const dupPara =
      `Every service deployment must preserve deterministic build artifacts, zero leaked tokens such as ${fakeToken}, and complete rollback verification before traffic shifting occurs across environments.`;
    const inv = baseInventory({
      instructions: [
        makeInst('CLAUDE.md', `${dupPara}\n\nConcise footer.`, { tokens: 2600, lines: 220 }),
        makeInst('AGENTS.md', `${dupPara}\n\nExtra line.`, { agent: 'agents', tokens: 1200, lines: 40 }),
        makeInst('TINY.md', 'Small note.', { tokens: 100, lines: 2 }),
      ],
      skills: [
        makeSkill({
          name: 'verbose-cjk',
          path: '~/.claude/skills/verbose-cjk/SKILL.md',
          description: '中文描述'.repeat(30), // 120 chars but > 120 metaTokens (CJK-fair!)
          metaTokens: 190,
        }),
      ],
      mcpServers: Array.from({ length: 7 }, (_, i) => makeMcp(`srv-${i}`, true)),
    });

    const { findings } = analyzeTax(inv, { lang: 'en' });
    const byRule = (id: string) => findings.filter((f) => f.ruleId === id);

    // RL-TAX-01 (12600 MCP + 3900 inst + 190 skill = 16690 -> warn)
    expect(byRule('RL-TAX-01')[0].severity).toBe('warn');
    expect(byRule('RL-TAX-01')[0].estimatedStartupTokensSaved).toBeGreaterThan(0);

    // RL-TAX-02 (2600 - 1500 = 1100; clamped >= 0)
    const tax02 = byRule('RL-TAX-02');
    expect(tax02).toHaveLength(1);
    expect(tax02[0].estimatedStartupTokensSaved).toBe(1100);

    // RL-TAX-03 (redacted preview <= 160 chars after [hash] prefix)
    const tax03 = byRule('RL-TAX-03');
    expect(tax03).toHaveLength(1);
    expect(tax03[0].evidence).toContain('[REDACTED_TOKEN]');
    expect(tax03[0].evidence!.length).toBeLessThanOrEqual(240);

    // RL-TAX-04 (7 enabled > 6)
    const tax04 = byRule('RL-TAX-04');
    expect(tax04).toHaveLength(1);
    expect(tax04[0].severity).toBe('warn');
    expect(tax04[0].message.toLowerCase()).toContain('lazy');

    // RL-TAX-05 (CJK-fair metaTokens > 120 even though length < 350)
    expect(byRule('RL-TAX-05')).toHaveLength(1);
  });

  it('clamps RL-TAX-02 savings to 0 when line count exceeds 200 but tokens < 1500', () => {
    const inv = baseInventory({
      instructions: [makeInst('CLAUDE.md', 'x', { tokens: 900, lines: 250 })],
    });
    const { findings } = analyzeTax(inv, { lang: 'en' });
    const tax02 = findings.find((f) => f.ruleId === 'RL-TAX-02');
    expect(tax02).toBeDefined();
    expect(tax02!.estimatedStartupTokensSaved).toBe(0);
  });

  it('escalates RL-TAX-01 and RL-TAX-04 to error above upper thresholds', () => {
    const inv = baseInventory({
      mcpServers: Array.from({ length: 13 }, (_, i) => makeMcp(`s-${i}`, true)),
    });
    const { findings } = analyzeTax(inv, { lang: 'en' });
    expect(findings.find((f) => f.ruleId === 'RL-TAX-01')?.severity).toBe('error');
    expect(findings.find((f) => f.ruleId === 'RL-TAX-04')?.severity).toBe('error');
  });
});

describe('References analyzer (RL-REF-01..02)', () => {
  it('handles trailing slashes, %20 decoding, anchors, ignoredDirPrefixes, and global skip', () => {
    const inv = baseInventory({
      existingRelPaths: ['docs/my guide.md', 'docs/assets/logo.png', 'src/index.ts', 'package.json'],
      instructions: [
        makeInst(
          'CLAUDE.md',
          [
            '[guide](docs/my%20guide.md#intro)',
            '[assets](docs/assets/)',
            '[dist](dist/bundle.js)',
            '[missing](docs/missing-file.md)',
            '[placeholder](path/to/foo.md)',
            '[ext](https://example.com/foo)',
            'Check `src/ghost/missing.ts` and `dist/app.js` and `application/json`.',
          ].join('\n'),
        ),
        makeInst(
          '~/.claude/CLAUDE.md',
          'Global ref `docs/nonexistent.md` and [link](other/missing.md) must be skipped.',
          { scope: 'global' },
        ),
      ],
    });

    const refs = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-01');
    expect(refs.map((r) => r.evidence)).toEqual([
      'docs/missing-file.md -> docs/missing-file.md',
      'src/ghost/missing.ts -> src/ghost/missing.ts',
    ]);
  });

  it('suppresses both link and inline project-index checks when scanTruncated is true (v0.2.1)', () => {
    // Contract change (L2 design): truncation suppresses ALL project-index
    // dependent RL-REF-01, markdown links included. This previously expected
    // the link finding to survive; the assertion was updated by the precision
    // fix and is called out in the PR description / worker_done report.
    const inv = baseInventory({
      scanTruncated: true,
      instructions: [
        makeInst('CLAUDE.md', 'See `src/not-scanned.ts` and [dead](docs/dead.md).'),
      ],
    });
    const refs = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-01');
    expect(refs).toHaveLength(0);
  });

  it('still reports missing path-shaped links and inline tokens when scan is complete', () => {
    const inv = baseInventory({
      scanTruncated: false,
      instructions: [
        makeInst('CLAUDE.md', 'See `src/not-scanned.ts` and [dead](docs/dead.md).'),
      ],
    });
    const refs = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-01');
    expect(refs).toHaveLength(2);
    expect(refs.map((r) => r.evidence)).toEqual([
      'docs/dead.md -> docs/dead.md',
      'src/not-scanned.ts -> src/not-scanned.ts',
    ]);
  });

  it('does not treat non-path markdown targets (e.g. literal URL) or bare dir names as refs', () => {
    const inv = baseInventory({
      existingRelPaths: ['package.json'],
      instructions: [
        makeInst(
          'AGENTS.md',
          [
            'See [identifier and title](URL) for details.',
            'The `tests/` and `__tests__/` directories hold specs.',
            'Plain `docs` is a directory name, not a root path token.',
            'A real missing link [dependabot](.github/dependabot.yml).',
          ].join('\n'),
        ),
      ],
    });
    const refs = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-01');
    expect(refs).toHaveLength(1);
    expect(refs[0].evidence).toBe('.github/dependabot.yml -> .github/dependabot.yml');
  });

  it('ruling B: bare basename hit anywhere in a complete index clears prose mentions', () => {
    // Adjudication B (2026-12-24): a bare extension-bearing token with no
    // slash / ./ / ../ prefix is cleared when the same basename exists at
    // any depth of the complete project index (monorepo prose mention).
    const inv = baseInventory({
      scanTruncated: false,
      existingRelPaths: ['package.json', 'src/pkg/pyproject.toml', 'src/index.ts'],
      instructions: [
        makeInst(
          'AGENTS.md',
          [
            'Every server ships a `pyproject.toml` at its package root.',
            'The `MISSING.md` guide was never added.',
            'ESM imports keep the `.js` extension in source.',
            'Follow `./missing.md` for onboarding.',
            'See also `docs/missing.md` for details.',
            'The workflow file [dependabot](.github/dependabot.yml) was removed.',
          ].join('\n'),
        ),
      ],
    });
    const refs = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-01');
    // Link loop runs first, then inline tokens in source order.
    expect(refs.map((r) => r.evidence)).toEqual([
      '.github/dependabot.yml -> .github/dependabot.yml',
      'MISSING.md -> MISSING.md',
      './missing.md -> missing.md',
      'docs/missing.md -> docs/missing.md',
    ]);
  });

  it('ruling B: bare basename fallback never runs under truncation', () => {
    // When scanTruncated is true the whole inline project-index check is
    // skipped, so neither the basename fallback nor bare missing tokens fire.
    const inv = baseInventory({
      scanTruncated: true,
      existingRelPaths: ['src/pkg/pyproject.toml'],
      instructions: [
        makeInst(
          'AGENTS.md',
          'Mentions `pyproject.toml`, `MISSING.md`, `.js`, and `./missing.md`.',
        ),
      ],
    });
    const refs = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-01');
    expect(refs).toHaveLength(0);
  });

  it('flags missing npm/pnpm/yarn run scripts while skipping comments, built-ins, monorepo flags, and placeholders', () => {
    const inv = baseInventory({
      hasPackageJson: true,
      packageScripts: ['build', 'test'],
      instructions: [
        makeInst(
          'CLAUDE.md',
          [
            '```bash',
            '# npm run commented-out',
            'npm run build',
            'pnpm run missing:check',
            'yarn run install',
            'pnpm --filter web run deploy:web',
            'npm run -w pkg lint',
            'cd apps/web && npm run dev',
            'npm run <your-script>',
            '```',
            'Also run `yarn run ghost-task` inline.',
          ].join('\n'),
        ),
      ],
    });
    const scripts = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-02');
    expect(scripts).toHaveLength(2);
    expect(scripts.map((s) => s.evidence)).toEqual(['pnpm run missing:check', 'yarn run ghost-task']);
  });

  it('resolves scripts against the nearest package.json ancestor (monorepo subdir)', () => {
    const inv = baseInventory({
      hasPackageJson: true,
      packageScripts: ['build', 'test'],
      packageJsonScripts: [
        { dir: '', scripts: ['build', 'test'] },
        { dir: 'src/pkg', scripts: ['start:stdio', 'start:sse'] },
      ],
      existingRelPaths: ['package.json', 'src/pkg/package.json', 'src/pkg/AGENTS.md'],
      instructions: [
        makeInst(
          'src/pkg/AGENTS.md',
          'Run `npm run start:stdio` or `npm run start:sse` from this package.',
          { relDir: 'src/pkg' },
        ),
        makeInst('AGENTS.md', 'Root only knows `npm run build` and `npm run test`.', { relDir: '' }),
      ],
    });
    const scripts = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-02');
    expect(scripts).toHaveLength(0);
  });

  it('reports a genuinely missing script in the nearest subpackage', () => {
    const inv = baseInventory({
      hasPackageJson: true,
      packageScripts: ['build'],
      packageJsonScripts: [
        { dir: '', scripts: ['build'] },
        { dir: 'src/pkg', scripts: ['start:stdio'] },
      ],
      existingRelPaths: ['package.json', 'src/pkg/package.json', 'src/pkg/AGENTS.md'],
      instructions: [
        makeInst(
          'src/pkg/AGENTS.md',
          'Use `npm run start:stdio` then `npm run start:missing`.',
          { relDir: 'src/pkg' },
        ),
      ],
    });
    const scripts = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-02');
    expect(scripts).toHaveLength(1);
    expect(scripts[0].locations[0].path).toBe('src/pkg/AGENTS.md');
    expect(scripts[0].evidence).toBe('npm run start:missing');
  });

  it('walks upward to a parent package.json when the file dir has none', () => {
    const inv = baseInventory({
      hasPackageJson: true,
      packageScripts: ['build', 'dev'],
      packageJsonScripts: [{ dir: '', scripts: ['build', 'dev'] }],
      existingRelPaths: ['package.json', 'docs/guide.md'],
      instructions: [
        makeInst('docs/guide.md', 'Run `npm run dev` and `npm run deploy`.', { relDir: 'docs' }),
      ],
    });
    const scripts = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-02');
    expect(scripts).toHaveLength(1);
    expect(scripts[0].evidence).toBe('npm run deploy');
  });

  it('does not report RL-REF-02 under truncation when the nearest package.json is unconfirmed', () => {
    const inv = baseInventory({
      scanTruncated: true,
      hasPackageJson: true,
      packageScripts: ['build'],
      packageJsonScripts: [{ dir: '', scripts: ['build'] }],
      // src/pkg/package.json is absent from the index because the walk truncated
      existingRelPaths: ['package.json', 'src/pkg/AGENTS.md'],
      instructions: [
        makeInst('src/pkg/AGENTS.md', 'Run `npm run start:stdio`.', { relDir: 'src/pkg' }),
      ],
    });
    const scripts = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-02');
    expect(scripts).toHaveLength(0);
  });

  it('still reports RL-REF-02 for a confirmed nearest package.json under truncation', () => {
    const inv = baseInventory({
      scanTruncated: true,
      hasPackageJson: true,
      packageScripts: ['build'],
      packageJsonScripts: [{ dir: '', scripts: ['build'] }, { dir: 'src/pkg', scripts: ['start'] }],
      existingRelPaths: ['package.json', 'src/pkg/package.json', 'src/pkg/AGENTS.md'],
      instructions: [
        makeInst('src/pkg/AGENTS.md', 'Run `npm run start` then `npm run nope`.', { relDir: 'src/pkg' }),
      ],
    });
    const scripts = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-02');
    expect(scripts).toHaveLength(1);
    expect(scripts[0].evidence).toBe('npm run nope');
  });

  it('keeps legacy root-only RL-REF-02 behavior when packageJsonScripts is absent', () => {
    const inv = baseInventory({
      hasPackageJson: true,
      packageScripts: ['build'],
      existingRelPaths: ['package.json', 'src/pkg/AGENTS.md'],
      instructions: [
        makeInst('src/pkg/AGENTS.md', 'Run `npm run build` and `npm run sub-only`.', { relDir: 'src/pkg' }),
      ],
    });
    expect(inv.packageJsonScripts).toBeUndefined();
    const scripts = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-02');
    expect(scripts).toHaveLength(1);
    expect(scripts[0].evidence).toBe('npm run sub-only');
  });

  it('keeps skill bundle-missing RL-REF-01 reports even when the project index is truncated', () => {
    const inv = baseInventory({
      scanTruncated: true,
      skills: [
        makeSkill({
          name: 'legacy-export-migrate',
          path: '.agents/skills/legacy-export-migrate/SKILL.md',
          scope: 'project',
          bodyContent: 'See [release notes](references/migration-notes.txt) and [url](URL).',
          bundleFiles: [{ relPath: 'SKILL.md', kind: 'skill', bytes: 10, hash: 'h', truncated: false }],
        }),
      ],
    });
    const refs = analyzeReferences(inv).filter((f) => f.ruleId === 'RL-REF-01');
    expect(refs).toHaveLength(1);
    expect(refs[0].evidence).toContain('migration-notes.txt');
  });
});

describe('Score caps & Diet plan', () => {
  it('applies exact per-rule caps and zero penalty for info findings', () => {
    const findings: Finding[] = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `ref-${i}`,
        ruleId: 'RL-REF-01' as const,
        pillar: 'rule-hygiene' as const,
        severity: 'warn' as const,
        title: 'dead',
        message: 'dead',
        locations: [{ path: `a-${i}.md` }],
        suggestion: 'fix',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      })),
      {
        id: 'con-info',
        ruleId: 'RL-CON-01',
        pillar: 'rule-hygiene',
        severity: 'info',
        title: 'override',
        message: 'override',
        locations: [{ path: 'CLAUDE.md' }],
        suggestion: 'ok',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      },
      {
        id: 'col-info',
        ruleId: 'RL-COL-03',
        pillar: 'trigger-clarity',
        severity: 'info',
        title: 'boundary',
        message: 'boundary',
        locations: [{ path: 's/SKILL.md' }],
        suggestion: 'add',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      },
    ];

    const score = computeScore(findings);
    // RL-REF-01 capped at -12 (not -20); info penalties = 0
    expect(score.pillars['rule-hygiene'].deductions).toBe(12);
    expect(score.pillars['rule-hygiene'].score).toBe(13);
    expect(score.pillars['trigger-clarity'].score).toBe(25);
    expect(score.total).toBe(88);
    expect(score.grade).toBe('B');
  });

  it('ranks diet plan by startup savings desc, on-demand desc, severity, ruleId', () => {
    const plan = buildDietPlan([
      {
        id: '1', ruleId: 'RL-SKL-02', pillar: 'sync-structure', severity: 'warn', title: 'mono',
        message: 'm', locations: [{ path: 's/SKILL.md' }], suggestion: 'split',
        estimatedStartupTokensSaved: 0, estimatedOnDemandTokensSaved: 2000,
      },
      {
        id: '2', ruleId: 'RL-TAX-02', pillar: 'context-budget', severity: 'error', title: 'big',
        message: 'm', locations: [{ path: 'CLAUDE.md' }], suggestion: 'trim',
        estimatedStartupTokensSaved: 3000, estimatedOnDemandTokensSaved: 0,
      },
      {
        id: '3', ruleId: 'RL-CON-01', pillar: 'rule-hygiene', severity: 'error', title: 'conflict',
        message: 'm', locations: [{ path: 'AGENTS.md' }], suggestion: 'align',
        estimatedStartupTokensSaved: 0, estimatedOnDemandTokensSaved: 0,
      },
      {
        id: '4', ruleId: 'RL-COL-03', pillar: 'trigger-clarity', severity: 'info', title: 'info',
        message: 'm', locations: [{ path: 'x/SKILL.md' }], suggestion: 'note',
        estimatedStartupTokensSaved: 0, estimatedOnDemandTokensSaved: 0,
      },
    ]);

    expect(plan.map((p) => p.ruleId)).toEqual(['RL-TAX-02', 'RL-SKL-02', 'RL-CON-01']);
    expect(plan.map((p) => p.rank)).toEqual([1, 2, 3]);
  });
});

describe('Synthetic presets', () => {
  it('lists all 3 presets cleanly', () => {
    expect(listPresets().map((p) => p.name)).toEqual([...PRESET_NAMES]);
  });

  it('audits bloated-monorepo as Grade D/F with large savings and rich findings', () => {
    const report = auditInventory(getPresetInventory('bloated-monorepo'), { generatedAt: null });
    expect(report.redacted).toBe(false);
    expect(['D', 'F']).toContain(report.score.grade);
    expect(report.contextTax.enabledMcpCount).toBe(10);
    expect(report.contextTax.disabledMcpCount).toBe(1);
    expect(report.contextTax.totalEstimatedStartupTokens).toBeGreaterThan(22000);
    expect(report.findings.some((f) => f.ruleId === 'RL-CON-01' && f.severity === 'error')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-REF-01')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-REF-02')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-DRF-01')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-DRF-02')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-DRF-03')).toBe(true);
    expect(report.collisions.length).toBeGreaterThanOrEqual(1);
    expect(report.dietPlan[0].startupTokensSaved).toBeGreaterThan(10000);
  });

  it('audits colliding-skills showcasing RL-COL-01/02/03 and RL-SKL-02', () => {
    const report = auditInventory(getPresetInventory('colliding-skills'));
    expect(report.summary.skills).toBe(8);
    expect(report.findings.some((f) => f.ruleId === 'RL-COL-01')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-COL-02')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-COL-03')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RL-SKL-02')).toBe(true);
  });

  it('audits clean-reference as Grade A (98-100/100) with zero errors/collisions/drift', () => {
    const report = auditInventory(getPresetInventory('clean-reference'));
    expect(report.score.grade).toBe('A');
    expect(report.score.total).toBeGreaterThanOrEqual(98);
    expect(report.summary.errors).toBe(0);
    expect(report.collisions).toHaveLength(0);
    expect(report.findings.filter((f) => f.ruleId === 'RL-DRF-01')).toHaveLength(0);
    expect(report.findings.filter((f) => f.ruleId === 'RL-CON-01')).toHaveLength(0);
  });

  it('produces identical output across repeated runs and respects length caps', () => {
    const inv = getPresetInventory('bloated-monorepo');
    const r1 = auditInventory(inv, { generatedAt: null });
    const r2 = auditInventory(inv, { generatedAt: null });
    expect(r1).toEqual(r2);
    for (const f of r1.findings) {
      expect(f.message.length).toBeLessThanOrEqual(320);
      if (f.evidence !== undefined) expect(f.evidence.length).toBeLessThanOrEqual(240);
      expect(f.estimatedStartupTokensSaved).toBeGreaterThanOrEqual(0);
      expect(f.estimatedOnDemandTokensSaved).toBeGreaterThanOrEqual(0);
    }
  });
});
