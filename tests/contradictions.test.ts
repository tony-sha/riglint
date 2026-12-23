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
    // A positive specific script and a negated different script must not ban bun.
    // Self-authored wording: packaging step vs. gated publish command.
    const negatedBuild = makeFile(
      'CLAUDE.md',
      '**Packaging step**: run `bun run archive` for the tarball — NOT `bun run publish` without review.',
    );
    expect(errorsFor([negatedBuild])).toHaveLength(0);

    // The same clause paired with an explicit positive tool policy must stay clean.
    const crossFile = [
      negatedBuild,
      makeFile('AGENTS.md', 'Always use bun for this project.', { agent: 'agents' }),
    ];
    expect(errorsFor(crossFile)).toHaveLength(0);
  });

  it('does not generalize "Do NOT run <pm> run <script> or <script>" to forbid(<pm>)', () => {
    // Negated specific lint/format scripts must not generalize to a tool ban.
    // Self-authored wording: two named checks and an opt-in diagnostic caveat.
    const ban =
      'Do NOT execute `bun run lint:check` or `bun run format:check` unless a reviewer asks for the full diagnostics.';
    const positive = 'Run `bun run typecheck:all` and `bun run coverage` before pushing a branch.';
    expect(errorsFor([makeFile('CLAUDE.md', `${ban}\n${positive}`)])).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('AGENTS.md', ban, { agent: 'agents' }),
        makeFile('CLAUDE.md', positive),
      ]),
    ).toHaveLength(0);

    // "Do not run npm run bundle" is a script-scoped ban.
    const scriptScopedBuild = [
      makeFile(
        'AGENTS.md',
        'npm run bundle - Compile every workspace package.\n**Note:** Do not run `npm run bundle` to sanity-check edits unless a maintainer requests it.',
        { agent: 'agents' },
      ),
    ];
    expect(errorsFor(scriptScopedBuild)).toHaveLength(0);
  });

  it('does not let a bare NOT over a script reference taint the package manager', () => {
    // Bare "NOT" governs the coverage framing, not the script invocation; the
    // negated command is specific and must not generalize to forbid(bun).
    // Fully self-authored wording with synthetic job/target names.
    const text =
      'These nightly jobs are deliberately NOT covered by the `bun run test:unit` invocation or by the merge queue: the package ships no `test:unit` script yet.\n' +
      'Run `bun run typecheck` before opening a pull request.';
    expect(errorsFor([makeFile('CLAUDE.md', text)])).toHaveLength(0);
  });

  it('does not forbid a runner when "do not" governs a different/elliptical object', () => {
    // pytest is the positive subject; trailing "do not" is elliptical and its
    // object is the coverage suite. Self-authored service/target vocabulary.
    const elliptical =
      'Our data services use pytest for coverage. The `lint`, `typecheck` and `uv run pytest` targets stay quick and do not.';
    expect(errorsFor([makeFile('AGENTS.md', elliptical)])).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('AGENTS.md', elliptical, { agent: 'agents' }),
        makeFile('CLAUDE.md', 'Always use pytest for Python.'),
      ]),
    ).toHaveLength(0);

    // "do not run the whole suite" dominates "the whole suite", not the pytest
    // mention earlier in the sentence.
    const otherObject =
      'Our worker services use pytest. The `uv run pytest` invocations stay quick and do not run the whole suite.';
    expect(errorsFor([makeFile('AGENTS.md', otherObject)])).toHaveLength(0);
  });

  it('does not bridge a negation across an em-dash into a positive tool clause', () => {
    // A negation before an em-dash must not bridge to the positive run clause.
    // Self-authored wording and synthetic workspace path.
    const emDashClause =
      'Never rewrite or regenerate those files manually—invoke `bun run --cwd services/worker catalog` (or `bun run catalog` inside `services/worker`).';
    expect(errorsFor([makeFile('AGENTS.md', emDashClause)])).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('AGENTS.md', emDashClause, { agent: 'agents' }),
        makeFile('CLAUDE.md', 'Run `cargo test` and `bun test` in services/worker.'),
      ]),
    ).toHaveLength(0);
  });

  it('does not treat "do not apply to <pm>/ directory" as a package-manager ban', () => {
    // Self-authored wording; the bare pnpm/ token is present but unattributed.
    const text =
      'The formatting conventions below do not cover the generated JavaScript under `pnpm/` or the archived `vendor-bin/` directory.';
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

  it('restores bare strong-ban direct-object recognition for six verb forms (P1-1)', () => {
    // Each bare-verb ban paired with an npm requirement must yield exactly one
    // RL-CON-01 error attributing the ban to npm. Fully self-authored sentences.
    const bareBans = [
      'Avoid npm at all costs.',
      'Ban npm.',
      'Forbid npm.',
      'Prohibit npm.',
      'Banned npm.',
      'Ban using npm.',
    ];
    for (const ban of bareBans) {
      const findings = errorsFor([
        makeFile('CLAUDE.md', ban),
        makeFile('AGENTS.md', 'Always use npm', { agent: 'agents' }),
      ]);
      expect(findings, `${ban} -> ${findings.length} findings`).toHaveLength(1);
      expect(findings[0].ruleId).toBe('RL-CON-01');
      expect(findings[0].message, ban).toContain('npm');
    }
  });

  it('recognises npm <subcommand> tails as command-scoped, not a tool ban (P1-2)', () => {
    // Specific subcommand invocations must stay at zero even paired with a
    // blanket "Always use npm" policy.
    const commandScoped = [
      'Do not run `npm ci` in this repo.',
      'Never run npm i.',
      'Never use npm ci.',
      'Never run npm install.',
      'Do not run npm test.',
      'Do not run npm exec foo.',
      'Never run npm rebuild.',
      'Do not run npm dedupe.',
      'Never run npm prune.',
      'Do not run npm restart.',
    ];
    for (const ban of commandScoped) {
      const findings = errorsFor([
        makeFile('CLAUDE.md', ban),
        makeFile('AGENTS.md', 'Always use npm', { agent: 'agents' }),
      ]);
      expect(findings, `${ban} -> ${findings.length} findings`).toHaveLength(0);
    }

    // Negative controls: a genuinely bare tool ban still fires even though the
    // subcommand tail list was expanded.
    const bareBans = ['Never run npm.', 'Do not use npm.', 'Ban npm.'];
    for (const ban of bareBans) {
      const findings = errorsFor([
        makeFile('CLAUDE.md', ban),
        makeFile('AGENTS.md', 'Always use npm', { agent: 'agents' }),
      ]);
      expect(findings, ban).toHaveLength(1);
      expect(findings[0].message, ban).toContain('npm');
    }
  });

  it('locks pnpm-require plus npm-forbid as consistent policy in every arrangement (P1-3)', () => {
    // Design contract: requiring pnpm while forbidding npm is mutually
    // reinforcing, so no RL-CON-01 error in any file arrangement.
    expect(errorsFor([makeFile('CLAUDE.md', 'Always use pnpm. Never use npm.')])).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('CLAUDE.md', 'Always use pnpm.'),
        makeFile('AGENTS.md', 'Never use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(0);
    expect(errorsFor([makeFile('CLAUDE.md', 'Always use pnpm, never use npm.')])).toHaveLength(0);

    // The two true contradiction classes remain errors.
    expect(
      errorsFor([
        makeFile('CLAUDE.md', 'Always use npm.'),
        makeFile('AGENTS.md', 'Never use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(1);
    expect(
      errorsFor([
        makeFile('CLAUDE.md', 'Always use pnpm.'),
        makeFile('AGENTS.md', 'Always use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(1);
  });

  it('bounds a Chinese ban region at 而不是/而非 contrast markers (P2-1)', () => {
    // "禁止使用 yarn 而不是 npm" bans yarn only; npm is the preferred option.
    const contrastBan = '禁止使用 yarn 而不是 npm。';
    expect(
      errorsFor([
        makeFile('CLAUDE.md', contrastBan),
        makeFile('AGENTS.md', 'Always use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(0);

    // Positive control: yarn itself is still directly banned and conflicts.
    expect(
      errorsFor([
        makeFile('CLAUDE.md', contrastBan),
        makeFile('AGENTS.md', 'Always use yarn.', { agent: 'agents' }),
      ]),
    ).toHaveLength(1);

    // The 而非 variant and the no-verb frame behave the same.
    expect(
      errorsFor([
        makeFile('CLAUDE.md', '禁止使用 yarn 而非 npm。'),
        makeFile('AGENTS.md', 'Always use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(0);
    expect(
      errorsFor([
        makeFile('CLAUDE.md', '禁止 yarn 而不是 npm。'),
        makeFile('AGENTS.md', 'Always use npm.', { agent: 'agents' }),
      ]),
    ).toHaveLength(0);
  });
});
