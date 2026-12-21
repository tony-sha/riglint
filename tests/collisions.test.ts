import { describe, expect, it } from 'vitest';
import { analyzeCollisions, stripNegativeBoundaryClauses } from '../src/analyze/index.js';
import type { RigInventory, SkillRecord } from '../src/types/index.js';
import { estimateTokens, sha256Hex, shortHash } from '../src/utils/index.js';

function makeSkill(opts: {
  name: string;
  agent?: SkillRecord['agent'];
  scope?: SkillRecord['scope'];
  description: string;
  path?: string;
}): SkillRecord {
  const agent = opts.agent ?? 'claude';
  const scope = opts.scope ?? 'global';
  const path = opts.path ?? `~/.${agent}/skills/${opts.name}/SKILL.md`;
  const body = `# ${opts.name}\nBody content.`;
  return {
    id: shortHash(`${scope}:${agent}:${path}`),
    agent,
    scope,
    dirName: opts.name,
    path,
    skillDirPath: path.replace(/\/SKILL\.md$/, ''),
    canonicalRealpathHash: sha256Hex(path),
    viaSymlink: false,
    hasFrontmatter: true,
    frontmatterValid: true,
    name: opts.name,
    description: opts.description,
    metaTokens: estimateTokens(`${opts.name}\n${opts.description}`),
    bodyLineCount: 2,
    bodyTokens: estimateTokens(body),
    bodyContent: body,
    contentHash: sha256Hex(body),
    bundleFiles: [{ relPath: 'SKILL.md', kind: 'skill', bytes: body.length, hash: sha256Hex(body), truncated: false }],
    hasReferences: false,
    truncated: false,
  };
}

function makeInventory(skills: SkillRecord[]): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: 'global-only',
    projectRoot: null,
    homeDir: null,
    activeGlobalSkillRoots: ['claude'],
    instructions: [],
    skills,
    mcpServers: [],
    existingRelPaths: [],
    ignoredDirPrefixes: [],
    scanTruncated: false,
    hasPackageJson: false,
    packageScripts: [],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
  };
}

describe('Collision analyzer (RL-COL-01..03)', () => {
  it('detects EN and CJK trigger collisions accurately with small-N smoothed IDF', () => {
    const inv = makeInventory([
      makeSkill({
        name: 'pr-review-a',
        description: 'Review pull request code changes for bugs, security issues, and maintainability defects.',
      }),
      makeSkill({
        name: 'pr-review-b',
        description: 'Review pull request code changes for security issues, bugs, and maintainability defects.',
      }),
    ]);

    const { collisions, findings } = analyzeCollisions(inv);
    expect(collisions).toHaveLength(1);
    expect(collisions[0].score).toBeGreaterThanOrEqual(0.65);
    expect(collisions[0].severity).toBe('error');
    expect(findings.some((f) => f.ruleId === 'RL-COL-01' && f.severity === 'error')).toBe(true);
    // Missing negative boundary cues -> RL-COL-03 info
    expect(findings.filter((f) => f.ruleId === 'RL-COL-03')).toHaveLength(2);
  });

  it('detects CJK overlapping skill descriptions', () => {
    const inv = makeInventory([
      makeSkill({
        name: 'sql-zh-a',
        description: '当用户需要编写、优化和排查数据库查询语句与指标报表时触发。',
      }),
      makeSkill({
        name: 'sql-zh-b',
        description: '当用户需要优化、编写和排查数据库查询语句与指标报表时触发。',
      }),
    ]);

    const { collisions } = analyzeCollisions(inv);
    expect(collisions).toHaveLength(1);
    expect(collisions[0].score).toBeGreaterThanOrEqual(0.65);
  });

  it('strips negative-boundary clauses before vectorizing to prevent false positives', () => {
    const stripped = stripNegativeBoundaryClauses(
      'Optimize PostgreSQL query plans. Do not use for React UI components or CSS styling.',
    );
    expect(stripped).toContain('Optimize PostgreSQL query plans');
    expect(stripped.toLowerCase()).not.toContain('react');

    const zhStripped = stripNegativeBoundaryClauses('仅用于前端样式调试。不要用于后端数据库查询与迁移。');
    expect(zhStripped).toContain('仅用于前端样式调试'); // positive scope word MUST be kept!
    expect(zhStripped).not.toContain('数据库查询');

    const inv = makeInventory([
      makeSkill({
        name: 'pg-tuning',
        description:
          'Optimize PostgreSQL EXPLAIN ANALYZE query plans and indexes. Do not use for React UI components, CSS layout bugs, or accessibility audits.',
      }),
      makeSkill({
        name: 'react-a11y',
        description:
          'Audit React UI components, CSS layout bugs, and accessibility contrast. Do not use for PostgreSQL query plans or SQL indexes.',
      }),
    ]);
    const { collisions, findings } = analyzeCollisions(inv);
    expect(collisions).toHaveLength(0);
    expect(findings.filter((f) => f.ruleId === 'RL-COL-03')).toHaveLength(0);
  });

  it('keeps 仅用于/仅限/仅处理 as negative-boundary cues for RL-COL-03', () => {
    const inv = makeInventory([
      makeSkill({
        name: 'doc-zh-a',
        description: '整理和审查后端接口文档与协议说明。仅用于OpenAPI接口规范。',
      }),
      makeSkill({
        name: 'doc-zh-b',
        description: '整理和审查后端接口文档与协议说明。',
      }),
    ]);
    const { findings } = analyzeCollisions(inv);
    const col03 = findings.filter((f) => f.ruleId === 'RL-COL-03');
    // doc-zh-a has 仅用于 so it should NOT fire RL-COL-03; doc-zh-b lacks cues so it SHOULD fire
    expect(col03).toHaveLength(1);
    expect(col03[0].locations[0].path).toContain('doc-zh-b');
  });

  it('deduplicates same-name synced copies across agents before pairwise comparison', () => {
    const inv = makeInventory([
      makeSkill({
        name: 'deploy-helper',
        agent: 'claude',
        description: 'Deploy containerized Node.js services to staging and production clusters.',
      }),
      makeSkill({
        name: 'deploy-helper',
        agent: 'codex',
        description: 'Deploy containerized Node.js services to staging and production clusters.',
      }),
      makeSkill({
        name: 'deploy-helper',
        agent: 'pi',
        description: 'Deploy containerized Node.js services to staging and production clusters.',
      }),
    ]);
    const { collisions } = analyzeCollisions(inv);
    expect(collisions).toHaveLength(0);
  });

  it('flags vague short and generic catch-all descriptions with RL-COL-02', () => {
    const inv = makeInventory([
      makeSkill({ name: 'short-desc', description: 'Fix bugs.' }),
      makeSkill({ name: 'generic-desc', description: 'General purpose coding assistant for various tasks.' }),
      makeSkill({ name: 'clear-desc', description: 'Generate Terraform modules for VPC networking and IAM roles.' }),
    ]);
    const { findings } = analyzeCollisions(inv);
    const col02 = findings.filter((f) => f.ruleId === 'RL-COL-02');
    expect(col02.map((f) => f.locations[0].path)).toEqual([
      '~/.claude/skills/generic-desc/SKILL.md',
      '~/.claude/skills/short-desc/SKILL.md',
    ]);
  });
});
