import { describe, expect, it } from 'vitest';
import {
  computeBaselineFingerprint,
  filterInventory,
  getBaselineManifest,
} from '../src/trace/fingerprint.js';
import type {
  InstructionFile,
  McpServerRecord,
  RigInventory,
  SkillRecord,
} from '../src/types/inventory.js';
import { TraceInputError } from '../src/types/runtime.js';
import { sha256Hex } from '../src/utils/hash.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

function makeInstruction(overrides: Partial<InstructionFile> = {}): InstructionFile {
  const id = overrides.id ?? 'inst00000001';
  return {
    id,
    agent: 'claude',
    scope: 'global',
    tier: 'always-loaded',
    path: '~/.claude/CLAUDE.md',
    relDir: '',
    bytes: 10,
    lines: 1,
    tokens: 3,
    truncated: false,
    content: `content-${id}`,
    contentHash: overrides.contentHash ?? sha256Hex(`content-${id}`),
    ...overrides,
  };
}

function makeSkill(overrides: Partial<SkillRecord> = {}): SkillRecord {
  const id = overrides.id ?? 'skl000000001';
  return {
    id,
    agent: 'claude',
    scope: 'global',
    dirName: 'demo',
    path: '~/.claude/skills/demo/SKILL.md',
    skillDirPath: '~/.claude/skills/demo',
    canonicalRealpathHash: sha256Hex(`real-${id}`),
    viaSymlink: false,
    hasFrontmatter: true,
    frontmatterValid: true,
    name: 'demo',
    description: 'demo skill',
    metaTokens: 5,
    bodyLineCount: 1,
    bodyTokens: 5,
    bodyContent: 'body',
    contentHash: overrides.contentHash ?? sha256Hex(`body-${id}`),
    bundleFiles: [],
    hasReferences: false,
    truncated: false,
    ...overrides,
  };
}

function makeMcp(overrides: Partial<McpServerRecord> = {}): McpServerRecord {
  const id = overrides.id ?? 'mcp000000001';
  return {
    id,
    name: 'demo',
    sourceFile: '~/.claude.json',
    agent: 'claude',
    scope: 'global',
    transport: 'stdio',
    enabled: true,
    commandDisplay: 'demo-server',
    argsCount: 0,
    urlOriginPath: null,
    configHash: overrides.configHash ?? sha256Hex(`config-${id}`),
    estimatedTokens: 1800,
    ...overrides,
  };
}

function makeInventory(overrides: Partial<RigInventory> = {}): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: 'full',
    projectRoot: '/Users/alice/project',
    homeDir: '/Users/alice',
    activeGlobalSkillRoots: ['claude'],
    instructions: [],
    skills: [],
    mcpServers: [],
    existingRelPaths: ['README.md', '.claude/settings.json'],
    ignoredDirPrefixes: ['node_modules/', 'dist/'],
    scanTruncated: false,
    hasPackageJson: true,
    packageScripts: ['build', 'test'],
    skippedSymlinkEscapes: 2,
    skippedTooLarge: ['large-a.txt', 'large-b.txt'],
    ...overrides,
  };
}

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

describe('computeBaselineFingerprint fixed vectors', () => {
  it('matches the 0-entity vector with trailing newline after the estimator version', () => {
    const canonical = `riglint-baseline-v1\n${TOKEN_ESTIMATOR_VERSION}\n`;
    expect(canonical).toBe('riglint-baseline-v1\nheuristic-v1\n');
    expect(sha256Hex(canonical)).toBe(
      'b23a4098f1197697233960097e465ad58ba05ee34fb7a5540adde19df085add1'
    );
    expect(computeBaselineFingerprint(makeInventory())).toBe(
      'b23a4098f1197697233960097e465ad58ba05ee34fb7a5540adde19df085add1'
    );
  });

  it('matches the 1-entity instruction vector', () => {
    const inventory = makeInventory({
      instructions: [makeInstruction({ id: '0123456789ab', contentHash: HASH_A })],
    });
    const canonical = `riglint-baseline-v1\nheuristic-v1\ninstruction:0123456789ab:${HASH_A}`;
    expect(sha256Hex(canonical)).toBe(
      '3b26d9617222afb9ca59bcfc9067eeb256ffebe34efa6f46c965b96e077fd588'
    );
    expect(computeBaselineFingerprint(inventory)).toBe(
      '3b26d9617222afb9ca59bcfc9067eeb256ffebe34efa6f46c965b96e077fd588'
    );
  });

  it('matches the 2-entity instruction + skill vector', () => {
    const inventory = makeInventory({
      instructions: [makeInstruction({ id: '0123456789ab', contentHash: HASH_A })],
      skills: [makeSkill({ id: 'abcdef012345', contentHash: HASH_B })],
    });
    const canonical =
      `riglint-baseline-v1\nheuristic-v1\n` +
      `instruction:0123456789ab:${HASH_A}\n` +
      `skill:abcdef012345:${HASH_B}`;
    expect(sha256Hex(canonical)).toBe(
      '62fa64a85e0b0376d7af1e16df41cb4629b20cfed098e25c7e3601499e7a621c'
    );
    expect(computeBaselineFingerprint(inventory)).toBe(
      '62fa64a85e0b0376d7af1e16df41cb4629b20cfed098e25c7e3601499e7a621c'
    );
  });

  it('is independent of inventory array order and entity kind order', () => {
    const instructionA = makeInstruction({ id: 'inst00000001' });
    const instructionB = makeInstruction({ id: 'inst00000002' });
    const skill = makeSkill({ id: 'skl000000001' });
    const mcp = makeMcp({ id: 'mcp000000001' });
    const first = computeBaselineFingerprint(
      makeInventory({
        instructions: [instructionA, instructionB],
        skills: [skill],
        mcpServers: [mcp],
      })
    );
    const second = computeBaselineFingerprint(
      makeInventory({
        instructions: [instructionB, instructionA],
        skills: [skill],
        mcpServers: [mcp],
      })
    );
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when contentHash, configHash, or entity membership changes', () => {
    const base = makeInventory({
      instructions: [makeInstruction({ id: 'inst00000001', contentHash: HASH_A })],
      skills: [makeSkill({ id: 'skl000000001', contentHash: HASH_B })],
      mcpServers: [makeMcp({ id: 'mcp000000001' })],
    });
    const baseFp = computeBaselineFingerprint(base);

    const changedInstruction = makeInventory({
      ...base,
      instructions: [makeInstruction({ id: 'inst00000001', contentHash: HASH_B })],
    });
    expect(computeBaselineFingerprint(changedInstruction)).not.toBe(baseFp);

    const changedSkill = makeInventory({
      ...base,
      skills: [makeSkill({ id: 'skl000000001', contentHash: HASH_A })],
    });
    expect(computeBaselineFingerprint(changedSkill)).not.toBe(baseFp);

    const changedMcp = makeInventory({
      ...base,
      mcpServers: [makeMcp({ id: 'mcp000000001', configHash: HASH_A })],
    });
    expect(computeBaselineFingerprint(changedMcp)).not.toBe(baseFp);

    const addedEntity = makeInventory({
      ...base,
      mcpServers: [makeMcp({ id: 'mcp000000001' }), makeMcp({ id: 'mcp000000002' })],
    });
    expect(computeBaselineFingerprint(addedEntity)).not.toBe(baseFp);
  });

  it('hashes each record independently without deduplicating identical skills', () => {
    const canonicalHash = sha256Hex('/shared/real/path');
    const skillA = makeSkill({
      id: 'skl000000001',
      canonicalRealpathHash: canonicalHash,
      contentHash: HASH_A,
    });
    const skillB = makeSkill({
      id: 'skl000000002',
      canonicalRealpathHash: canonicalHash,
      contentHash: HASH_A,
    });
    const inventory = makeInventory({ skills: [skillA, skillB] });
    const canonical =
      `riglint-baseline-v1\nheuristic-v1\n` +
      `skill:skl000000001:${HASH_A}\nskill:skl000000002:${HASH_A}`;
    expect(computeBaselineFingerprint(inventory)).toBe(sha256Hex(canonical));
  });
});

describe('filterInventory', () => {
  it('throws TRACE_INVALID_ARGUMENT when projectOnly and globalOnly are both true', () => {
    const inventory = makeInventory();
    let caught: unknown;
    try {
      filterInventory(inventory, { projectOnly: true, globalOnly: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TraceInputError);
    expect((caught as TraceInputError).code).toBe('TRACE_INVALID_ARGUMENT');
  });

  it('returns skill-check inventories unchanged regardless of filters', () => {
    const inventory = makeInventory({ mode: 'skill-check' });
    expect(filterInventory(inventory, { projectOnly: true })).toBe(inventory);
    expect(filterInventory(inventory, { globalOnly: true })).toBe(inventory);
    expect(filterInventory(inventory, {})).toBe(inventory);
    expect(filterInventory(inventory, { projectOnly: true }).mode).toBe('skill-check');
  });

  it('filters entities by project scope while preserving scan-level fields', () => {
    const inventory = makeInventory({
      instructions: [
        makeInstruction({ id: 'inst00000001', scope: 'global', path: '~/.claude/CLAUDE.md' }),
        makeInstruction({ id: 'inst00000002', scope: 'project', path: 'CLAUDE.md' }),
      ],
      skills: [
        makeSkill({ id: 'skl000000001', scope: 'global' }),
        makeSkill({ id: 'skl000000002', scope: 'project' }),
      ],
      mcpServers: [
        makeMcp({ id: 'mcp000000001', scope: 'global' }),
        makeMcp({ id: 'mcp000000002', scope: 'project' }),
      ],
    });
    const fullFp = computeBaselineFingerprint(inventory);
    const project = filterInventory(inventory, { projectOnly: true });
    expect(project.mode).toBe('project-only');
    expect(project.instructions.map((x) => x.id)).toEqual(['inst00000002']);
    expect(project.skills.map((x) => x.id)).toEqual(['skl000000002']);
    expect(project.mcpServers.map((x) => x.id)).toEqual(['mcp000000002']);
    expect(project.existingRelPaths).toEqual(inventory.existingRelPaths);
    expect(project.packageScripts).toEqual(inventory.packageScripts);
    expect(project.ignoredDirPrefixes).toEqual(inventory.ignoredDirPrefixes);
    expect(project.skippedTooLarge).toEqual(inventory.skippedTooLarge);
    expect(project.skippedSymlinkEscapes).toBe(inventory.skippedSymlinkEscapes);
    expect(project.scanTruncated).toBe(inventory.scanTruncated);
    expect(project.hasPackageJson).toBe(inventory.hasPackageJson);
    expect(project.projectRoot).toBe(inventory.projectRoot);
    expect(project.homeDir).toBe(inventory.homeDir);
    expect(project.activeGlobalSkillRoots).toEqual(inventory.activeGlobalSkillRoots);
    expect(computeBaselineFingerprint(inventory)).toBe(fullFp);
  });

  it('filters entities by global scope and sets mode global-only', () => {
    const inventory = makeInventory({
      instructions: [
        makeInstruction({ id: 'inst00000001', scope: 'global' }),
        makeInstruction({ id: 'inst00000002', scope: 'project' }),
      ],
      skills: [
        makeSkill({ id: 'skl000000001', scope: 'global' }),
        makeSkill({ id: 'skl000000002', scope: 'project' }),
      ],
      mcpServers: [
        makeMcp({ id: 'mcp000000001', scope: 'global' }),
        makeMcp({ id: 'mcp000000002', scope: 'project' }),
      ],
    });
    const global = filterInventory(inventory, { globalOnly: true });
    expect(global.mode).toBe('global-only');
    expect(global.instructions.map((x) => x.id)).toEqual(['inst00000001']);
    expect(global.skills.map((x) => x.id)).toEqual(['skl000000001']);
    expect(global.mcpServers.map((x) => x.id)).toEqual(['mcp000000001']);
    expect(global.skippedTooLarge).toEqual(inventory.skippedTooLarge);
  });

  it('returns a full-mode copy when neither filter is set', () => {
    const inventory = makeInventory({
      mode: 'project-only',
      instructions: [makeInstruction({ id: 'inst00000001' })],
    });
    const full = filterInventory(inventory, {});
    expect(full.mode).toBe('full');
    expect(full.instructions).toEqual(inventory.instructions);
    expect(full.instructions).not.toBe(inventory.instructions);
    expect(full.skills).not.toBe(inventory.skills);
    expect(full.mcpServers).not.toBe(inventory.mcpServers);
    expect(full.skippedTooLarge).toEqual(inventory.skippedTooLarge);
    expect(full.existingRelPaths).toEqual(inventory.existingRelPaths);
  });
});

describe('getBaselineManifest', () => {
  it('returns sorted entities with fingerprint, version, and 12-char ids', () => {
    const inventory = makeInventory({
      instructions: [
        makeInstruction({
          id: 'ffffffffffff',
          path: 'CLAUDE.md',
          contentHash: HASH_A,
        }),
      ],
      mcpServers: [
        makeMcp({ id: '111111111111', sourceFile: '~/.claude.json', configHash: HASH_B }),
      ],
      skills: [
        makeSkill({ id: '222222222222', path: '~/.claude/skills/b/SKILL.md' }),
        makeSkill({ id: '222222222222', path: '~/.claude/skills/a/SKILL.md' }),
      ],
    });
    const manifest = getBaselineManifest(inventory);
    expect(manifest.schemaVersion).toBe('1.0');
    expect(manifest.fingerprint).toBe(computeBaselineFingerprint(inventory));
    expect(manifest.tokenEstimatorVersion).toBe(TOKEN_ESTIMATOR_VERSION);
    expect(manifest.entities).toEqual([
      {
        kind: 'instruction',
        id: 'ffffffffffff',
        displayPath: 'CLAUDE.md',
        hash: HASH_A,
      },
      {
        kind: 'mcp',
        id: '111111111111',
        displayPath: '~/.claude.json',
        hash: HASH_B,
      },
      {
        kind: 'skill',
        id: '222222222222',
        displayPath: '~/.claude/skills/a/SKILL.md',
        hash: inventory.skills[0].contentHash,
      },
      {
        kind: 'skill',
        id: '222222222222',
        displayPath: '~/.claude/skills/b/SKILL.md',
        hash: inventory.skills[1].contentHash,
      },
    ]);
    for (const entity of manifest.entities) {
      expect(entity.id).toMatch(/^[0-9a-f]{12}$/);
    }
  });

  it('redacts absolute POSIX, Windows drive, and UNC paths in displayPath', () => {
    const inventory = makeInventory({
      instructions: [
        makeInstruction({ id: 'inst00000001', path: '/opt/company/secrets/CLAUDE.md' }),
        makeInstruction({ id: 'inst00000002', path: 'C:\\ProgramData\\riglint\\CLAUDE.md' }),
        makeInstruction({ id: 'inst00000003', path: '\\\\fileserver\\share\\CLAUDE.md' }),
      ],
    });
    const manifest = getBaselineManifest(inventory);
    const paths = manifest.entities.map((x) => x.displayPath);
    expect(paths).toContain('<redacted-absolute-path>');
    expect(paths.filter((x) => x === '<redacted-absolute-path>')).toHaveLength(2);
    expect(paths).toContain('[REDACTED_UNC_PATH]');
    for (const path of paths) {
      expect(path.startsWith('/')).toBe(false);
      expect(/^[A-Za-z]:[\\/]/.test(path)).toBe(false);
      expect(path.startsWith('\\\\')).toBe(false);
    }
  });

  it('keeps home-relative, tilde, and relative display paths after redaction', () => {
    const inventory = makeInventory({
      instructions: [
        makeInstruction({ id: 'inst00000001', path: '/home/alice/.claude/CLAUDE.md' }),
        makeInstruction({ id: 'inst00000002', path: '~/.codex/AGENTS.md' }),
        makeInstruction({ id: 'inst00000003', path: 'project/AGENTS.md' }),
      ],
      skills: [
        makeSkill({
          id: 'skl000000001',
          path: '/home/alice/.claude/skills/demo/SKILL.md',
        }),
      ],
    });
    const manifest = getBaselineManifest(inventory, { homeDirs: ['/home/alice'] });
    const instructionPaths = manifest.entities
      .filter((x) => x.kind === 'instruction')
      .map((x) => x.displayPath)
      .sort();
    expect(instructionPaths).toEqual([
      'project/AGENTS.md',
      '~/.claude/CLAUDE.md',
      '~/.codex/AGENTS.md',
    ]);
    const skill = manifest.entities.find((x) => x.kind === 'skill');
    expect(skill?.displayPath).toBe('~/.claude/skills/demo/SKILL.md');
  });

  it('redacts secrets embedded in paths before checking absolute prefixes', () => {
    const inventory = makeInventory({
      instructions: [
        makeInstruction({
          id: 'inst00000001',
          path: '/opt/app?token=supersecretvalue12345/file.md',
        }),
      ],
    });
    const manifest = getBaselineManifest(inventory);
    expect(manifest.entities[0].displayPath).toBe('<redacted-absolute-path>');
  });
});
