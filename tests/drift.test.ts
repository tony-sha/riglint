import { describe, expect, it } from 'vitest';
import { analyzeSkillsAndDrift } from '../src/analyze/index.js';
import type { McpServerRecord, RigInventory, SkillBundleFile, SkillRecord } from '../src/types/index.js';
import { estimateTokens, sha256Hex, shortHash } from '../src/utils/index.js';

function makeBundle(relPath: string, kind: SkillBundleFile['kind'], content: string): SkillBundleFile {
  return { relPath, kind, bytes: content.length, hash: sha256Hex(content), truncated: false };
}

function makeSkill(opts: {
  name: string;
  dirName?: string;
  agent: SkillRecord['agent'];
  scope?: SkillRecord['scope'];
  path?: string;
  body?: string;
  extraFiles?: SkillBundleFile[];
  realpathHash?: string;
  viaSymlink?: boolean;
  hasFrontmatter?: boolean;
  frontmatterValid?: boolean;
  description?: string;
  bodyLineCount?: number;
  bodyTokens?: number;
}): SkillRecord {
  const scope = opts.scope ?? 'global';
  const dirName = opts.dirName ?? opts.name;
  const skillDirPath = `~/.${opts.agent}/skills/${dirName}`;
  const path = opts.path ?? `${skillDirPath}/SKILL.md`;
  const body = opts.body ?? '# Skill\nFollow instructions.';
  const bundleFiles = [makeBundle('SKILL.md', 'skill', body), ...(opts.extraFiles ?? [])].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );
  return {
    id: shortHash(`${scope}:${opts.agent}:${path}`),
    agent: opts.agent,
    scope,
    dirName,
    path,
    skillDirPath,
    canonicalRealpathHash: opts.realpathHash ?? sha256Hex(skillDirPath),
    viaSymlink: opts.viaSymlink ?? false,
    hasFrontmatter: opts.hasFrontmatter ?? true,
    frontmatterValid: opts.frontmatterValid ?? true,
    name: opts.name,
    description: opts.description ?? 'Concrete valid skill description for testing.',
    metaTokens: estimateTokens(`${opts.name}\n${opts.description ?? 'Concrete valid skill description for testing.'}`),
    bodyLineCount: opts.bodyLineCount ?? body.split('\n').length,
    bodyTokens: opts.bodyTokens ?? estimateTokens(body),
    bodyContent: body,
    contentHash: sha256Hex(bundleFiles.map((f) => `${f.relPath}:${f.hash}\n`).join('')),
    bundleFiles,
    hasReferences: bundleFiles.some((f) => f.kind === 'reference' || f.relPath.startsWith('references/')),
    truncated: false,
  };
}

function makeMcp(name: string, agent: McpServerRecord['agent'], sourceFile: string, configSeed: string): McpServerRecord {
  return {
    id: shortHash(`${sourceFile}:${name}`),
    name,
    sourceFile,
    agent,
    scope: 'global',
    transport: 'http',
    enabled: true,
    commandDisplay: null,
    argsCount: 0,
    urlOriginPath: 'https://mcp.example.invalid/' + configSeed,
    configHash: sha256Hex(configSeed),
    estimatedTokens: 1800,
  };
}

function makeInventory(overrides: Partial<RigInventory>): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: 'global-only',
    projectRoot: null,
    homeDir: null,
    activeGlobalSkillRoots: [],
    instructions: [],
    skills: [],
    mcpServers: [],
    existingRelPaths: [],
    ignoredDirPrefixes: [],
    scanTruncated: false,
    hasPackageJson: false,
    packageScripts: [],
    skippedSymlinkEscapes: 0,
    skippedTooLarge: [],
    ...overrides,
  };
}

describe('Skills & Drift analyzer (RL-SKL-01..04, RL-DRF-01..03)', () => {
  it('detects RL-SKL-01 (missing/invalid/slug), RL-SKL-02 (monolithic), RL-SKL-03 (orphan w/ ignores), RL-SKL-04 (mismatch)', () => {
    const inv = makeInventory({
      skills: [
        makeSkill({ name: '', dirName: 'no-fm', agent: 'claude', hasFrontmatter: false }),
        makeSkill({ name: 'Bad_Slug', dirName: 'Bad_Slug', agent: 'claude' }),
        makeSkill({ name: 'huge-skill', agent: 'claude', bodyLineCount: 350, bodyTokens: 4000 }),
        makeSkill({
          name: 'orphan-test',
          dirName: 'renamed-dir',
          agent: 'claude',
          body: '# Orphan Test\nSee [used](references/used.md).',
          extraFiles: [
            makeBundle('references/used.md', 'reference', 'used'),
            makeBundle('references/unused.md', 'reference', 'unused'),
            makeBundle('scripts/README.md', 'script', 'meta'),
            makeBundle('scripts/__init__.py', 'script', ''),
            makeBundle('references/.gitkeep', 'reference', ''),
          ],
        }),
      ],
    });

    const { findings } = analyzeSkillsAndDrift(inv);
    expect(findings.filter((f) => f.ruleId === 'RL-SKL-01')).toHaveLength(2);
    const skl02 = findings.filter((f) => f.ruleId === 'RL-SKL-02');
    expect(skl02).toHaveLength(1);
    expect(skl02[0].estimatedOnDemandTokensSaved).toBe(2500);

    const skl03 = findings.filter((f) => f.ruleId === 'RL-SKL-03');
    expect(skl03).toHaveLength(1);
    expect(
      skl03[0].locations.some((loc) => loc.path.endsWith('/references/unused.md')),
    ).toBe(true);
    expect(skl03[0].message).not.toContain('references/unused.md');
    expect(skl03[0].evidence).toBe('unreferenced (1)');

    const skl04 = findings.filter((f) => f.ruleId === 'RL-SKL-04');
    expect(skl04).toHaveLength(1);
    expect(skl04[0].severity).toBe('info');
  });

  it('deduplicates symlinked copies and detects real cross-agent drift in DriftMatrixRow[]', () => {
    const symlinkHash = sha256Hex('/canonical/synced-skill');
    const inv = makeInventory({
      activeGlobalSkillRoots: ['claude', 'codex', 'pi'],
      skills: [
        // Symlinked synced skill across claude + codex -> NOT drifted!
        makeSkill({ name: 'synced-skill', agent: 'claude', realpathHash: symlinkHash, body: '# Same' }),
        makeSkill({ name: 'synced-skill', agent: 'codex', realpathHash: symlinkHash, viaSymlink: true, body: '# Same' }),
        // Drifted skill across claude + codex
        makeSkill({
          name: 'drifted-skill',
          agent: 'claude',
          body: '# V2',
          extraFiles: [makeBundle('references/rules.md', 'reference', 'v2')],
        }),
        makeSkill({
          name: 'drifted-skill',
          agent: 'codex',
          body: '# V1',
        }),
      ],
    });

    const { driftMatrix, findings } = analyzeSkillsAndDrift(inv);
    const syncedRow = driftMatrix.find((r) => r.skillName === 'synced-skill')!;
    expect(syncedRow.status).toBe('synced');
    expect(syncedRow.agents.claude?.status).toBe('synced');
    expect(syncedRow.agents.codex?.status).toBe('symlink');

    const driftedRow = driftMatrix.find((r) => r.skillName === 'drifted-skill')!;
    expect(driftedRow.status).toBe('drifted');
    expect(driftedRow.differingFiles).toEqual(['SKILL.md', 'references/rules.md']);

    const drf01 = findings.filter((f) => f.ruleId === 'RL-DRF-01');
    expect(drf01).toHaveLength(1);
    expect(drf01[0].evidence).toContain('references/rules.md');

    // Exactly 1 grouped RL-DRF-02 summary finding
    const drf02 = findings.filter((f) => f.ruleId === 'RL-DRF-02');
    expect(drf02).toHaveLength(1);
    expect(drf02[0].severity).toBe('info');
  });

  it('detects RL-DRF-03 duplicate/divergent MCP servers with honest 0 startup savings', () => {
    const inv = makeInventory({
      mcpServers: [
        makeMcp('github', 'claude', '~/.claude.json', 'v1'),
        makeMcp('github', 'codex', '~/.codex/config.toml', 'v2'),
        makeMcp('linear', 'claude', '~/.claude.json', 'same'),
        makeMcp('linear', 'codex', '~/.codex/config.toml', 'same'),
      ],
    });

    const { findings } = analyzeSkillsAndDrift(inv);
    const drf03 = findings.filter((f) => f.ruleId === 'RL-DRF-03');
    expect(drf03).toHaveLength(2);
    for (const f of drf03) {
      expect(f.severity).toBe('warn');
      expect(f.estimatedStartupTokensSaved).toBe(0);
    }
    expect(drf03.find((f) => f.message.includes('github'))?.message).toContain('divergent');
    expect(drf03.find((f) => f.message.includes('linear'))?.message).toContain('duplicate');
  });
});
