import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALL_AGENT_IDS,
  IGNORED_DIR_PREFIXES,
  MAX_PROJECT_FILES,
  getGlobalSkillRoots,
  isOsJunk,
  isSensitivePath,
  resolveConfigDirs,
  scanRig,
  scanSkillDir,
} from '../src/discover/index.js';
import { sha256Hex } from '../src/utils/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('WS-Discover path registry & filters', () => {
  it('covers all 9 AgentIds for global skill roots and supports env overrides', () => {
    const fakeHome = makeTempDir('riglint-home-');
    const customClaude = makeTempDir('riglint-claude-');
    const customCodex = makeTempDir('riglint-codex-');

    const dirs = resolveConfigDirs(fakeHome, {
      CLAUDE_CONFIG_DIR: customClaude,
      CODEX_HOME: customCodex,
    });
    expect(dirs.homeDir).toBe(path.resolve(fakeHome));
    expect(dirs.claudeConfigDir).toBe(path.resolve(customClaude));
    expect(dirs.codexHome).toBe(path.resolve(customCodex));

    const roots = getGlobalSkillRoots(dirs);
    const rootAgents = roots.map((r) => r.agent).sort();
    expect(rootAgents).toEqual([...ALL_AGENT_IDS].sort());
    expect(roots).toHaveLength(9);

    expect(roots.find((r) => r.agent === 'claude')?.absPath).toBe(path.join(customClaude, 'skills'));
    expect(roots.find((r) => r.agent === 'codex')?.absPath).toBe(path.join(customCodex, 'skills'));
  });

  it('classifies sensitive paths and OS junk accurately', () => {
    const sensitive = [
      '.env',
      '.env.local',
      'apps/web/.env.production',
      'certs/server.pem',
      'keys/private.key',
      'bundle.p12',
      'cert.pfx',
      'id_rsa',
      'id_rsa.pub',
      'id_ed25519',
      'id_ed25519.pub',
      '.git-credentials',
      'credentials.json',
      'auth.json',
      'secrets.yaml',
      'secrets.json',
      '.npmrc',
      '.netrc',
      '.pypirc',
      '.docker/config.json',
      'kubeconfig',
      '~/.ssh/config',
      '~/.aws/credentials',
    ];
    for (const p of sensitive) {
      expect(isSensitivePath(p), `expected sensitive: ${p}`).toBe(true);
    }

    expect(isSensitivePath('CLAUDE.md')).toBe(false);
    expect(isSensitivePath('src/auth.ts')).toBe(false);
    expect(isSensitivePath('docs/secrets-guide.md')).toBe(false);

    for (const junk of ['.DS_Store', 'Thumbs.db', 'notes.swp', '__pycache__', 'mod.pyc', 'node_modules', '.gitkeep']) {
      expect(isOsJunk(junk), `expected junk: ${junk}`).toBe(true);
    }
    expect(isOsJunk('SKILL.md')).toBe(false);
    expect(isOsJunk('rules.md')).toBe(false);
  });
});

describe('scanRig multi-agent discovery', () => {
  it('discovers project & global instructions, skills, MCP servers, package scripts, and existingRelPaths', () => {
    const fakeHome = makeTempDir('riglint-fakehome-');
    const project = makeTempDir('riglint-proj-');

    // Global instructions across multiple agents
    writeFile(fakeHome, '.claude/CLAUDE.md', '# Global Claude\r\nBe concise.\r\n');
    writeFile(fakeHome, '.codex/AGENTS.md', '# Global Codex\nUse TypeScript.\n');
    writeFile(fakeHome, '.gemini/GEMINI.md', '# Global Gemini\nVerify tests.\n');
    writeFile(fakeHome, '.pi/agent/AGENTS.md', '# Global Pi\nKeep diffs small.\n');
    writeFile(fakeHome, '.config/opencode/AGENTS.md', '# Global OpenCode\nPrefer pure functions.\n');
    writeFile(fakeHome, '.copilot/copilot-instructions.md', '# Global Copilot\nStrict mode.\n');

    // Global skills + OS junk (must be ignored)
    writeFile(
      fakeHome,
      '.claude/skills/doc-writer/SKILL.md',
      '---\nname: doc-writer\ndescription: Write clear docs.\n---\n\n# Body\nStep 1.\n',
    );
    writeFile(fakeHome, '.claude/skills/doc-writer/references/style.md', '# Style\r\nLine 2\r\n');
    writeFile(fakeHome, '.claude/skills/doc-writer/scripts/check.sh', '#!/bin/sh\necho SECRET_SCRIPT_TEXT\n');
    writeFile(fakeHome, '.claude/skills/doc-writer/.DS_Store', 'junk');
    writeFile(fakeHome, '.claude/skills/doc-writer/Thumbs.db', 'junk');
    writeFile(fakeHome, '.claude/skills/doc-writer/edit.swp', 'junk');
    writeFile(fakeHome, '.claude/skills/doc-writer/.gitkeep', '');
    writeFile(fakeHome, '.claude/skills/doc-writer/__pycache__/mod.pyc', 'junk');

    writeFile(
      fakeHome,
      '.codex/skills/sql-helper/SKILL.md',
      '---\nname: sql-helper\ndescription: Draft SQL queries.\n---\n\n# SQL\n',
    );

    // Global MCP configs
    writeFile(
      fakeHome,
      '.codex/config.toml',
      [
        '[mcp_servers.github]',
        'command = "/usr/local/bin/npx"',
        'args = ["-y", "@modelcontextprotocol/server-github"]',
        'enabled = true',
        '',
        '[mcp_servers.disabled_srv]',
        'command = "uvx"',
        'args = ["some-tool"]',
        'enabled = false',
        '',
        '[mcp_servers.github.env]',
        `GITHUB_TOKEN = "${['ghp', 'syntheticTestToken123456'].join('_')}"`,
      ].join('\n'),
    );
    writeFile(
      fakeHome,
      '.cursor/mcp.json',
      JSON.stringify({
        mcpServers: {
          linear: {
            url: 'https://user:pass@api.example.com/mcp/sse?api_key=supersecret123#frag',
            disabled: true,
          },
        },
      }),
    );
    writeFile(
      fakeHome,
      '.gemini/settings.json',
      JSON.stringify({
        mcpServers: {
          docs: {
            url: 'https://docs.example.com/mcp',
          },
        },
      }),
    );

    // ~/.claude.json with top-level + matching project + unrelated project + secrets
    writeFile(
      fakeHome,
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          globalFs: {
            command: '/opt/bin/node',
            args: ['/opt/fs-server/index.js'],
          },
        },
        projects: {
          [project]: {
            mcpServers: {
              projMatched: {
                command: 'npx',
                args: ['-y', 'matched-mcp'],
              },
            },
          },
          '/other/unrelated/project': {
            mcpServers: {
              shouldNeverAppear: {
                command: 'secret-cmd',
                args: ['--secret'],
              },
            },
          },
        },
        oauthAccount: { emailAddress: 'private@example.com' },
        userID: 'user-id-secret',
        primaryApiKey: ['sk', 'ant', 'syntheticTestValue'].join('-'),
        history: [{ display: 'secret chat prompt' }],
      }),
    );

    // Project instructions including conditional vs alwaysApply .mdc
    writeFile(project, 'CLAUDE.md', '# Project Claude\nRead docs/guide.md.\n');
    writeFile(project, 'AGENTS.md', '# Project Agents\nUse npm run test.\n');
    writeFile(project, 'apps/web/CLAUDE.md', '# Nested Web Rules\n');
    writeFile(
      project,
      '.cursor/rules/always.mdc',
      '---\nalwaysApply: true\ndescription: Always rule\n---\n\nAlways active.\n',
    );
    writeFile(
      project,
      '.cursor/rules/scoped.mdc',
      '---\nalwaysApply: false\nglobs: ["src/**/*.ts"]\ndescription: Scoped rule\n---\n\nOnly TS.\n',
    );
    writeFile(
      project,
      '.cursor/rules/globs-only.mdc',
      '---\nglobs: "**/*.py"\n---\n\nOnly Python.\n',
    );

    // Project files, ignored dirs, and package.json
    writeFile(project, 'docs/guide.md', '# Guide\n');
    writeFile(project, 'src/index.ts', 'export const ok = true;\n');
    writeFile(project, 'node_modules/pkg/index.js', 'module.exports = {};\n');
    writeFile(project, 'dist/bundle.js', 'console.log(1);\n');
    writeFile(project, '.orca/workspaces/tmp/file.txt', 'ignored\n');
    writeFile(
      project,
      'package.json',
      JSON.stringify({
        name: 'secret-pkg-name',
        scripts: {
          test: 'vitest run',
          build: 'tsc',
          lint: 'echo ok',
        },
        dependencies: { foo: '1.0.0' },
      }),
    );

    // Project MCP configs + Claude settings disabling/re-enabling .mcp.json servers
    writeFile(
      project,
      '.mcp.json',
      JSON.stringify({
        mcpServers: {
          kept: { command: 'npx', args: ['-y', 'kept-server'] },
          disabledShared: { command: 'npx', args: ['-y', 'disabled-server'] },
          reEnabledLocal: { command: 'npx', args: ['-y', 'reenabled-server'] },
          disabledLocal: { command: 'npx', args: ['-y', 'disabled-local'] },
        },
      }),
    );
    writeFile(
      project,
      '.claude/settings.json',
      JSON.stringify({
        disabledMcpjsonServers: ['disabledShared', 'reEnabledLocal'],
      }),
    );
    writeFile(
      project,
      '.claude/settings.local.json',
      JSON.stringify({
        enabledMcpjsonServers: ['reEnabledLocal'],
        disabledMcpjsonServers: ['disabledLocal'],
      }),
    );
    writeFile(
      project,
      '.vscode/mcp.json',
      JSON.stringify({
        servers: {
          vscodeSrv: { type: 'stdio', command: 'node', args: ['srv.js'] },
        },
      }),
    );
    writeFile(
      project,
      'opencode.json',
      JSON.stringify({
        mcp: {
          ocLocal: { type: 'local', command: ['bunx', 'my-mcp'], enabled: true },
          ocRemote: { type: 'remote', url: 'https://oc.example.com/api', enabled: false },
        },
      }),
    );

    const inv = scanRig({
      projectRoot: project,
      homeDir: fakeHome,
      env: {},
    });

    expect(inv.schemaVersion).toBe('1.0');
    expect(inv.mode).toBe('full');
    expect(inv.activeGlobalSkillRoots).toEqual(['claude', 'codex']);
    expect(inv.ignoredDirPrefixes).toEqual([...IGNORED_DIR_PREFIXES]);
    expect(inv.scanTruncated).toBe(false);
    expect(inv.hasPackageJson).toBe(true);
    expect(inv.packageScripts).toEqual(['build', 'lint', 'test']);

    // existingRelPaths contains both files AND directories, excludes ignored dirs
    expect(inv.existingRelPaths).toContain('docs');
    expect(inv.existingRelPaths).toContain('docs/guide.md');
    expect(inv.existingRelPaths).toContain('src');
    expect(inv.existingRelPaths).toContain('src/index.ts');
    expect(inv.existingRelPaths.some((p) => p.startsWith('node_modules'))).toBe(false);
    expect(inv.existingRelPaths.some((p) => p.startsWith('dist'))).toBe(false);
    expect(inv.existingRelPaths.some((p) => p.startsWith('.orca/workspaces'))).toBe(false);

    // LF-normalized global instruction
    const globalClaude = inv.instructions.find((i) => i.scope === 'global' && i.agent === 'claude');
    expect(globalClaude?.content).toBe('# Global Claude\nBe concise.\n');
    expect(globalClaude?.content).not.toContain('\r');
    expect(globalClaude?.contentHash).toBe(sha256Hex('# Global Claude\nBe concise.\n'));
    expect(globalClaude?.relDir).toBe('');

    // Conditional vs alwaysApply .mdc tiers + nested CLAUDE.md
    const alwaysMdc = inv.instructions.find((i) => i.path === '.cursor/rules/always.mdc');
    const scopedMdc = inv.instructions.find((i) => i.path === '.cursor/rules/scoped.mdc');
    const globsOnlyMdc = inv.instructions.find((i) => i.path === '.cursor/rules/globs-only.mdc');
    const nestedClaude = inv.instructions.find((i) => i.path === 'apps/web/CLAUDE.md');
    expect(alwaysMdc?.tier).toBe('always-loaded');
    expect(scopedMdc?.tier).toBe('conditional');
    expect(globsOnlyMdc?.tier).toBe('conditional');
    expect(nestedClaude?.tier).toBe('conditional');
    expect(nestedClaude?.relDir).toBe('apps/web');

    // Skill bundle excludes OS junk, never stores script content, hashes LF-normalized files
    const docSkill = inv.skills.find((s) => s.name === 'doc-writer');
    expect(docSkill).toBeDefined();
    expect(docSkill!.hasReferences).toBe(true);
    expect(docSkill!.bundleFiles.map((f) => f.relPath)).toEqual([
      'SKILL.md',
      'references/style.md',
      'scripts/check.sh',
    ]);
    const refBundle = docSkill!.bundleFiles.find((f) => f.relPath === 'references/style.md')!;
    expect(refBundle.hash).toBe(sha256Hex('# Style\nLine 2\n'));
    expect(docSkill!.contentHash).toBe(
      sha256Hex(
        docSkill!.bundleFiles.map((f) => `${f.relPath}:${f.hash}\n`).join(''),
      ),
    );
    expect(JSON.stringify(docSkill)).not.toContain('SECRET_SCRIPT_TEXT');

    // MCP server discovery & enablement flags
    const byName = (name: string) => inv.mcpServers.find((m) => m.name === name);
    expect(byName('github')?.enabled).toBe(true);
    expect(byName('github')?.commandDisplay).toBe('npx');
    expect(byName('github')?.argsCount).toBe(2);
    expect(byName('github')?.estimatedTokens).toBe(1800);

    expect(byName('disabled_srv')?.enabled).toBe(false);
    expect(byName('disabled_srv')?.estimatedTokens).toBe(0);

    expect(byName('linear')?.enabled).toBe(false);
    expect(byName('linear')?.urlOriginPath).toBe('https://api.example.com/mcp/sse');

    expect(byName('globalFs')?.scope).toBe('global');
    expect(byName('globalFs')?.commandDisplay).toBe('node');
    expect(byName('projMatched')?.scope).toBe('project');
    expect(byName('shouldNeverAppear')).toBeUndefined();

    expect(byName('kept')?.enabled).toBe(true);
    expect(byName('disabledShared')?.enabled).toBe(false);
    expect(byName('reEnabledLocal')?.enabled).toBe(true);
    expect(byName('disabledLocal')?.enabled).toBe(false);

    expect(byName('vscodeSrv')?.agent).toBe('copilot');
    expect(byName('ocLocal')?.commandDisplay).toBe('bunx');
    expect(byName('ocLocal')?.argsCount).toBe(1);
    expect(byName('ocRemote')?.enabled).toBe(false);
    expect(byName('ocRemote')?.transport).toBe('http');

    // Deterministic code-unit sorting check
    const sortedRel = [...inv.existingRelPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(inv.existingRelPaths).toEqual(sortedRel);
  });

  it('honors CLAUDE_CONFIG_DIR and CODEX_HOME overrides without touching fakeHome default dirs', () => {
    const fakeHome = makeTempDir('riglint-home-override-');
    const customClaude = makeTempDir('riglint-custom-claude-');
    const customCodex = makeTempDir('riglint-custom-codex-');

    writeFile(fakeHome, '.claude/CLAUDE.md', '# Should NOT be scanned\n');
    writeFile(customClaude, 'CLAUDE.md', '# Custom Claude Dir\n');
    writeFile(customCodex, 'AGENTS.md', '# Custom Codex Home\n');

    const inv = scanRig({
      includeProject: false,
      includeGlobal: true,
      homeDir: fakeHome,
      env: {
        CLAUDE_CONFIG_DIR: customClaude,
        CODEX_HOME: customCodex,
      },
    });

    expect(inv.mode).toBe('global-only');
    expect(inv.instructions.some((i) => i.content.includes('Custom Claude Dir'))).toBe(true);
    expect(inv.instructions.some((i) => i.content.includes('Custom Codex Home'))).toBe(true);
    expect(inv.instructions.some((i) => i.content.includes('Should NOT be scanned'))).toBe(false);
  });

  it('supports scanSkillDir in skill-check mode with existingRelPaths populated', () => {
    const skillDir = makeTempDir('riglint-skill-check-');
    writeFile(
      skillDir,
      'SKILL.md',
      '---\nname: audit-helper\ndescription: Helps audit configs.\n---\n\nSee [rules](references/rules.md).\n',
    );
    writeFile(skillDir, 'references/rules.md', '# Rules\n');
    writeFile(skillDir, 'scripts/run.sh', 'echo PRIVATE_BODY\n');
    writeFile(skillDir, '.DS_Store', 'junk');

    const inv = scanSkillDir(skillDir, { homeDir: makeTempDir('riglint-shome-') });
    expect(inv.mode).toBe('skill-check');
    expect(inv.skills).toHaveLength(1);
    expect(inv.skills[0].name).toBe('audit-helper');
    expect(inv.skills[0].hasReferences).toBe(true);
    expect(inv.skills[0].bundleFiles.map((f) => f.relPath)).toEqual([
      'SKILL.md',
      'references/rules.md',
      'scripts/run.sh',
    ]);
    expect(inv.existingRelPaths).toContain('references');
    expect(inv.existingRelPaths).toContain('references/rules.md');
    expect(JSON.stringify(inv)).not.toContain('PRIVATE_BODY');
  });

  it('sets scanTruncated when project exceeds max depth 6 or 2,000 files', () => {
    const fakeHome = makeTempDir('riglint-home-trunc-');
    const deepProj = makeTempDir('riglint-deep-');
    writeFile(deepProj, 'a/b/c/d/e/f/g/leaf.txt', 'too deep');
    const deepInv = scanRig({ projectRoot: deepProj, includeGlobal: false, homeDir: fakeHome });
    expect(deepInv.scanTruncated).toBe(true);

    const manyProj = makeTempDir('riglint-many-');
    const count = MAX_PROJECT_FILES + 5;
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(path.join(manyProj, `f-${String(i).padStart(4, '0')}.txt`), 'x', 'utf8');
    }
    const manyInv = scanRig({ projectRoot: manyProj, includeGlobal: false, homeDir: fakeHome });
    expect(manyInv.scanTruncated).toBe(true);
    expect(manyInv.existingRelPaths.length).toBeLessThanOrEqual(MAX_PROJECT_FILES);
  }, 20000);

  it('collects script keys from every walked package.json for nearest-ancestor resolution', () => {
    const fakeHome = makeTempDir('riglint-home-pkgs-');
    const proj = makeTempDir('riglint-pkgs-');
    writeFile(proj, 'package.json', JSON.stringify({ name: 'root', scripts: { build: 'tsc', test: 'vitest' } }));
    writeFile(
      proj,
      'src/pkg/package.json',
      JSON.stringify({ name: 'sub', scripts: { 'start:stdio': 'node s.js', 'start:sse': 'node sse.js' } }),
    );
    writeFile(proj, 'src/pkg/AGENTS.md', '# Sub package\n');
    writeFile(proj, 'src/no-scripts/package.json', JSON.stringify({ name: 'empty' }));
    writeFile(proj, 'src/broken/package.json', '{ not valid json');

    const inv = scanRig({ projectRoot: proj, includeGlobal: false, homeDir: fakeHome });
    expect(inv.scanTruncated).toBe(false);
    expect(inv.hasPackageJson).toBe(true);
    expect(inv.packageScripts).toEqual(['build', 'test']);
    expect(inv.packageJsonScripts).toEqual([
      { dir: '', scripts: ['build', 'test'] },
      { dir: 'src/no-scripts', scripts: [] },
      { dir: 'src/pkg', scripts: ['start:sse', 'start:stdio'] },
    ]);
  });

  it('does not collect package.json scripts beyond the truncation cap', () => {
    const fakeHome = makeTempDir('riglint-home-pkgcap-');
    const proj = makeTempDir('riglint-pkgcap-');
    writeFile(proj, 'package.json', JSON.stringify({ scripts: { build: 'tsc' } }));
    for (let i = 0; i < MAX_PROJECT_FILES + 5; i++) {
      writeFile(proj, `f-${String(i).padStart(4, '0')}.txt`, 'x');
    }
    // This sub-package.json sorts after every f-*.txt entry (code-unit order),
    // so the walk reaches it only after the file cap has already tripped.
    // The distinct script key makes an accidental collection easy to detect.
    writeFile(
      proj,
      'zzz-beyond-cap/package.json',
      JSON.stringify({ name: 'beyond-cap', scripts: { 'beyond-cap-task': 'node beyond.js' } }),
    );
    const inv = scanRig({ projectRoot: proj, includeGlobal: false, homeDir: fakeHome });
    expect(inv.scanTruncated).toBe(true);
    // Root package.json is read independently and still present.
    expect(inv.packageJsonScripts?.some((e) => e.dir === '')).toBe(true);
    expect(inv.packageJsonScripts?.find((e) => e.dir === '')?.scripts).toEqual(['build']);
    // The out-of-cap sub-package.json must not be collected...
    expect(inv.packageJsonScripts?.some((e) => e.dir === 'zzz-beyond-cap')).toBe(false);
    expect(
      inv.packageJsonScripts?.some((e) => e.scripts.includes('beyond-cap-task')),
    ).toBe(false);
    // ...and neither must its path enter the complete-ish relative path index.
    expect(inv.existingRelPaths).not.toContain('zzz-beyond-cap/package.json');
  }, 20000);

  it('does not let nested dependency or build artifacts consume project scan caps', () => {
    const fakeHome = makeTempDir('riglint-home-nested-ignore-');
    const proj = makeTempDir('riglint-nested-ignore-');
    writeFile(proj, 'CLAUDE.md', '# Project\n');
    writeFile(proj, 'apps/web/src/index.ts', 'export {};\n');
    const count = MAX_PROJECT_FILES + 5;
    for (let i = 0; i < count; i++) {
      writeFile(proj, `apps/web/node_modules/pkg/f-${String(i).padStart(4, '0')}.js`, 'x');
    }
    writeFile(proj, 'apps/api/dist/a/b/c/d/e/f/g/leaf.js', 'x');
    writeFile(proj, 'packages/lib/build/a/b/c/d/e/f/g/leaf.js', 'x');
    const inv = scanRig({ projectRoot: proj, includeGlobal: false, homeDir: fakeHome });
    expect(inv.scanTruncated).toBe(false);
    expect(inv.existingRelPaths).toContain('apps/web/src/index.ts');
    expect(inv.existingRelPaths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(inv.existingRelPaths.some((p) => p.includes('/dist'))).toBe(false);
    expect(inv.existingRelPaths.some((p) => p.includes('/build'))).toBe(false);
  }, 20000);

  it('does not let root dependency or build artifacts consume project scan caps', () => {
    const fakeHome = makeTempDir('riglint-home-root-ignore-');
    const proj = makeTempDir('riglint-root-ignore-');
    writeFile(proj, 'CLAUDE.md', '# Project\n');
    const count = MAX_PROJECT_FILES + 5;
    for (let i = 0; i < count; i++) {
      writeFile(proj, `node_modules/pkg/f-${String(i).padStart(4, '0')}.js`, 'x');
    }
    writeFile(proj, 'dist/a/b/c/d/e/f/g/leaf.js', 'x');
    const inv = scanRig({ projectRoot: proj, includeGlobal: false, homeDir: fakeHome });
    expect(inv.scanTruncated).toBe(false);
    expect(inv.existingRelPaths.some((p) => p.startsWith('node_modules'))).toBe(false);
    expect(inv.existingRelPaths.some((p) => p.startsWith('dist'))).toBe(false);
  }, 20000);

  it('retains project docs/references build directories while ignoring nested artifacts', () => {
    const fakeHome = makeTempDir('riglint-home-docs-context-');
    const proj = makeTempDir('riglint-docs-context-');
    writeFile(proj, 'CLAUDE.md', '# Project\n');
    writeFile(proj, 'docs/build/guide.md', '# Build\n');
    writeFile(proj, 'docs/dist/guide.md', '# Dist\n');
    writeFile(proj, 'references/build/ref.md', '# Ref\n');
    writeFile(proj, 'packages/lib/build/doc.md', '# Artifact\n');
    writeFile(proj, 'apps/api/dist/out.js', 'x');
    writeFile(proj, 'apps/web/node_modules/pkg/index.js', 'x');
    const inv = scanRig({ projectRoot: proj, includeGlobal: false, homeDir: fakeHome });
    expect(inv.scanTruncated).toBe(false);
    expect(inv.existingRelPaths).toContain('docs/build/guide.md');
    expect(inv.existingRelPaths).toContain('docs/dist/guide.md');
    expect(inv.existingRelPaths).toContain('references/build/ref.md');
    expect(inv.existingRelPaths).not.toContain('packages/lib/build/doc.md');
    expect(inv.existingRelPaths).not.toContain('apps/api/dist/out.js');
    expect(inv.existingRelPaths.some((p) => p.includes('node_modules'))).toBe(false);
  });
});
