import { describe, expect, it } from 'vitest';
import { analyzeContradictions } from '../src/analyze/index.js';
import type { InstructionFile, RigInventory } from '../src/types/index.js';
import { estimateTokens, sha256Hex, shortHash } from '../src/utils/index.js';

function makeFile(path: string, content: string, opts: Partial<InstructionFile> = {}): InstructionFile {
  return {
    id: shortHash(path),
    agent: opts.agent ?? 'claude',
    scope: opts.scope ?? 'project',
    tier: opts.tier ?? 'always-loaded',
    path,
    relDir: opts.relDir ?? '',
    bytes: content.length,
    lines: content.split('\n').length,
    tokens: estimateTokens(content),
    truncated: false,
    content,
    contentHash: sha256Hex(content),
  };
}

function makeInventory(instructions: InstructionFile[]): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: 'full',
    projectRoot: '/workspace/demo',
    homeDir: null,
    activeGlobalSkillRoots: [],
    instructions,
    skills: [],
    mcpServers: [],
    existingRelPaths: [],
    ignoredDirPrefixes: [],
    scanTruncated: false,
    hasPackageJson: true,
    packageScripts: [],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
  };
}

describe('Contradictions analyzer (RL-CON-01)', () => {
  it('catches errors across all 6 policy domains within overlapping active scope', () => {
    const inv = makeInventory([
      makeFile(
        'CLAUDE.md',
        [
          'Always use pnpm to install packages.',
          'Always use vitest for JavaScript unit tests.',
          'Always use pytest for Python unit tests.',
          'Always auto-commit changes after finishing each task.',
          'Always reply to the user in Chinese.',
          'Always squash pull requests when merging.',
        ].join('\n'),
      ),
      makeFile(
        'AGENTS.md',
        [
          'Always use npm to install packages.',
          'Always use jest for JavaScript unit tests.',
          'Always use unittest for Python unit tests.',
          'Never auto-commit changes without asking first.',
          'Always reply to the user in English.',
          'Always rebase when merging pull requests.',
        ].join('\n'),
        { agent: 'agents' },
      ),
    ]);

    const findings = analyzeContradictions(inv);
    const errors = findings.filter((f) => f.severity === 'error');
    expect(errors).toHaveLength(6);
  });

  it('produces zero false positives on complementary or excluded patterns', () => {
    const inv = makeInventory([
      makeFile(
        'CLAUDE.md',
        [
          // JS + Python test runners coexist without conflict
          'Use vitest for TypeScript tests and use pytest for Python tests.',
          // pnpm + never npm is consistent, not contradictory
          'Always use pnpm, never use npm.',
          // npx / npm publish / filenames excluded
          'Use pnpm to install dependencies; run npx tsc or npm publish when releasing; keep pnpm-lock.yaml and .npmrc clean.',
          // Bilingual policy: user reply in ZH, code/comments/commit in EN
          '始终使用中文回复用户；代码注释和提交信息使用英文。',
          // Never commit secrets / .env / directly to main
          'Never commit secrets, API keys, or .env files.',
          'Never commit directly to main.',
          // Fenced code blocks, blockquotes, HTML comments, quoted examples ignored
          '```markdown',
          'Always use yarn and jest.',
          '```',
          '> Always use bun and mocha.',
          '<!-- Always reply to the user in English. -->',
          'Do not say "Always use npm" in docs.',
        ].join('\n'),
      ),
    ]);

    expect(analyzeContradictions(inv)).toHaveLength(0);
  });

  it('downgrades global-vs-project override to info with 0 penalty', () => {
    const inv = makeInventory([
      makeFile('~/.claude/CLAUDE.md', 'Always use npm to install packages.', { scope: 'global' }),
      makeFile('CLAUDE.md', 'Always use pnpm to install packages.', { scope: 'project' }),
    ]);

    const findings = analyzeContradictions(inv);
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('info');
    expect(findings[0].message).toContain('scoped override');
  });

  it('does NOT compare two disjoint conditional subdirectory instruction files', () => {
    const inv = makeInventory([
      makeFile('apps/web/CLAUDE.md', 'Always use vitest for unit tests.', { tier: 'conditional', relDir: 'apps/web' }),
      makeFile('apps/legacy/CLAUDE.md', 'Always use jest for unit tests.', { tier: 'conditional', relDir: 'apps/legacy' }),
    ]);

    expect(analyzeContradictions(inv)).toHaveLength(0);
  });

  it('catches forbid directives containing "not" and sentence-final tool tokens (P1-1 / P1-2 regressions)', () => {
    const cases: Array<[string, string, string]> = [
      ['Do not use npm', 'Always use npm', 'pkg-manager'],
      ['Must not use vitest', 'Always use vitest', 'js-test-runner'],
      ['Do not use pytest', 'Use pytest', 'py-test-runner'],
      ['Always use pnpm.', 'Always use npm.', 'pkg-manager'],
      ['Always use vitest.', 'Always use jest.', 'js-test-runner'],
      ['Never use npm.', 'Always use npm.', 'pkg-manager'],
    ];

    for (const [lineA, lineB] of cases) {
      const inv = makeInventory([
        makeFile('CLAUDE.md', lineA),
        makeFile('AGENTS.md', lineB, { agent: 'agents' }),
      ]);
      const findings = analyzeContradictions(inv).filter((f) => f.severity === 'error');
      expect(findings, `${lineA} vs ${lineB}`).toHaveLength(1);
      expect(findings[0].ruleId).toBe('RL-CON-01');
    }
  });

  it('keeps inline negation consistent and ignores config filenames (zero false positives)', () => {
    const consistent = makeInventory([
      makeFile('CLAUDE.md', 'Always use pnpm, not npm.'),
    ]);
    expect(analyzeContradictions(consistent)).toHaveLength(0);

    // "Always use pnpm, not npm." must emit both require(pnpm) and forbid(npm)
    const crossFileConflict = makeInventory([
      makeFile('CLAUDE.md', 'Always use pnpm, not npm.'),
      makeFile('AGENTS.md', 'Always use npm.', { agent: 'agents' }),
    ]);
    const crossErrors = analyzeContradictions(crossFileConflict).filter((f) => f.severity === 'error');
    expect(crossErrors.length).toBeGreaterThanOrEqual(1);
    expect(crossErrors.every((f) => f.ruleId === 'RL-CON-01')).toBe(true);

    const consistentNoComma = makeInventory([
      makeFile('CLAUDE.md', 'Always use pnpm not npm.'),
    ]);
    expect(analyzeContradictions(consistentNoComma)).toHaveLength(0);

    const filenames = makeInventory([
      makeFile('CLAUDE.md', 'Always check vitest.config.ts, pnpm-lock.yaml, and .npmrc before committing.'),
      makeFile('AGENTS.md', 'Always use jest.', { agent: 'agents' }),
    ]);
    expect(analyzeContradictions(filenames)).toHaveLength(0);
  });
});
