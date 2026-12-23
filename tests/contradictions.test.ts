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

describe('RL-CON-01 negation scope precision (v0.2.1 false-positive fixes)', () => {
  function errorsFor(instructions: InstructionFile[]): ReturnType<typeof analyzeContradictions> {
    return analyzeContradictions(makeInventory(instructions)).filter((f) => f.severity === 'error');
  }

  it('does not forbid a package manager when NOT governs a specific "tool run script" command', () => {
    // FP class 1 (cline): positive "bun run compile", negated "NOT bun run build".
    const cline = makeFile(
      'CLAUDE.md',
      '**Build**: `bun run compile` — NOT `bun run build`.',
    );
    expect(errorsFor([cline])).toHaveLength(0);

    // The same clause paired with an explicit positive tool policy must stay clean.
    const clineCross = [
      cline,
      makeFile('AGENTS.md', 'Always use bun for this project.', { agent: 'agents' }),
    ];
    expect(errorsFor(clineCross)).toHaveLength(0);
  });

  it('does not generalize "Do NOT run <pm> run <script> or <script>" to forbid(<pm>)', () => {
    // FP class 2 (humanlayer): negated specific lint/format scripts.
    const ban =
      'Do NOT run `bun run lint` or `bun run format` directly unless you specifically need to read the warnings.';
    const positive = 'Run `bun run typecheck` and `bun run test:learning` to validate changes.';
    expect(errorsFor([makeFile('CLAUDE.md', `${ban}\n${positive}`)])).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('AGENTS.md', ban, { agent: 'agents' }),
        makeFile('CLAUDE.md', positive),
      ]),
    ).toHaveLength(0);

    // documenso: "Do not run npm run build" is a script-scoped ban.
    const documenso = [
      makeFile(
        'AGENTS.md',
        'npm run build - Build all packages.\n**Important:** Do not run `npm run build` to verify changes unless explicitly asked.',
        { agent: 'agents' },
      ),
    ];
    expect(errorsFor(documenso)).toHaveLength(0);
  });

  it('does not let a bare NOT over a script reference taint the package manager', () => {
    // humanlayer learning-tests: "NOT part of bun run test" (NOT governs "part of").
    const text =
      'These tests are NOT part of `bun run test` or CI on purpose: there is no `test` script in this package.\n' +
      'Run `bun run typecheck` before opening a PR.';
    expect(errorsFor([makeFile('CLAUDE.md', text)])).toHaveLength(0);
  });

  it('does not forbid a runner when "do not" governs a different/elliptical object', () => {
    // FP class 3 (modelcontextprotocol servers): pytest is the positive subject;
    // trailing "do not" is elliptical and its object is the coverage suite.
    const elliptical =
      'Python servers use pytest for tests. `test`, `validate` and `uv run pytest` stay fast and do not.';
    expect(errorsFor([makeFile('AGENTS.md', elliptical)])).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('AGENTS.md', elliptical, { agent: 'agents' }),
        makeFile('CLAUDE.md', 'Always use pytest for Python.'),
      ]),
    ).toHaveLength(0);

    // Design wording: "do not run the plain suite" dominates "the plain suite",
    // not the pytest mention earlier in the sentence.
    const otherObject =
      'Python servers use pytest. The `uv run pytest` commands stay fast and do not run the plain suite.';
    expect(errorsFor([makeFile('AGENTS.md', otherObject)])).toHaveLength(0);
  });

  it('does not bridge a negation across an em-dash into a positive tool clause', () => {
    // FP class 4 (sst opencode): "Never edit or sync ... — run bun run ... catalog".
    const opencode =
      'Never edit or sync them by hand—run `bun run --cwd packages/ai catalog` (or `bun run catalog` in `packages/ai`).';
    expect(errorsFor([makeFile('AGENTS.md', opencode)])).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('AGENTS.md', opencode, { agent: 'agents' }),
        makeFile('CLAUDE.md', 'Run `cargo test` and `bun test` in packages/ai.'),
      ]),
    ).toHaveLength(0);
  });

  it('does not treat "do not apply to <pm>/ directory" as a package-manager ban', () => {
    const text = 'These conventions do not apply to Rust code in `pnpm/` or `pnpr/`.';
    expect(
      errorsFor([
        makeFile('AGENTS.md', text, { agent: 'agents' }),
        makeFile('CLAUDE.md', 'Always use pnpm.'),
      ]),
    ).toHaveLength(0);
  });

  it('still emits forbid for direct bare tool bans and conflicts with a matching require', () => {
    const directBans: Array<[string, string, string]> = [
      ['Never use npm.', 'Always use npm.', 'npm'],
      ['do not use pnpm', 'Always use pnpm', 'pnpm'],
      ['禁止使用 yarn', 'Always use yarn', 'yarn'],
      ['never run pytest', 'Use pytest', 'pytest'],
      ['do not use jest', 'Always use jest', 'jest'],
      ['Must not use vitest', 'Always use vitest', 'vitest'],
    ];
    for (const [ban, requirement, tool] of directBans) {
      const findings = errorsFor([
        makeFile('CLAUDE.md', ban),
        makeFile('AGENTS.md', requirement, { agent: 'agents' }),
      ]);
      expect(findings, `${ban} vs ${requirement}`).toHaveLength(1);
      expect(findings[0].message).toContain(tool);
    }
  });

  it('still reports the two true contradiction classes', () => {
    // Same-value require/forbid.
    expect(
      errorsFor([
        makeFile('CLAUDE.md', 'Always use npm.'),
        makeFile('AGENTS.md', 'Never use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(1);

    // Cross-value require/require.
    expect(
      errorsFor([
        makeFile('CLAUDE.md', 'Always use pnpm.'),
        makeFile('AGENTS.md', 'Always use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(1);
  });
});
