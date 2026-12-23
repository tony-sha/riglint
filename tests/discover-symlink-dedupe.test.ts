import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditInventory } from '../src/analyze/index.js';
import { runCli } from '../src/cli/commands.js';
import { scanRig } from '../src/discover/index.js';
import { sha256Hex } from '../src/utils/index.js';
import type { RigLintReport } from '../src/types/index.js';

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

function symlink(target: string, linkPath: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath);
}

function audit(inv: ReturnType<typeof scanRig>): RigLintReport {
  return auditInventory(inv, {
    lang: 'en',
    generatedAt: null,
    toolVersion: '0.2.0',
  });
}

async function execCli(
  argv: string[],
  env: Record<string, string | undefined>,
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    isTty: false,
    env,
    cwd,
  });
  return { code, stdout, stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('discovery canonical realpath root deduplication', () => {
  it('counts three symlinked global skill roots sharing one real directory once', () => {
    const home = makeTempDir('riglint-dedupe-home-');
    const dotfiles = makeTempDir('riglint-private-dotfiles-');
    const sharedSkills = path.join(dotfiles, 'skills');

    writeFile(
      sharedSkills,
      'alpha/SKILL.md',
      '---\nname: alpha\ndescription: Short.\n---\n# Alpha\n',
    );
    const longDescription = `Use beta for ${'very specific beta tasks. '.repeat(20)}`.trim();
    writeFile(
      sharedSkills,
      'beta/SKILL.md',
      `---\nname: beta\ndescription: ${longDescription}\n---\n# Beta\n`,
    );

    symlink(sharedSkills, path.join(home, '.agents', 'skills'));
    symlink(sharedSkills, path.join(home, '.claude', 'skills'));
    symlink(sharedSkills, path.join(home, '.codex', 'skills'));

    const inv = scanRig({
      includeProject: false,
      includeGlobal: true,
      homeDir: home,
      env: {},
    });

    expect(inv.skills).toHaveLength(2);
    expect(inv.skills.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(inv.activeGlobalSkillRoots).toEqual(['agents']);
    expect(inv.skills.every((s) => s.agent === 'agents')).toBe(true);

    for (const skill of inv.skills) {
      const expectedHash = sha256Hex(
        fs.realpathSync(path.join(sharedSkills, skill.name)).replace(/\\/g, '/'),
      );
      expect(skill.canonicalRealpathHash).toBe(expectedHash);
      expect(skill.path).toMatch(/^~\/\.agents\/skills\//);
    }

    const report = audit(inv);
    expect(report.summary.skills).toBe(2);
    expect(report.summary.uniqueSkills).toBe(2);
    expect(report.findings.filter((f) => f.ruleId === 'RL-TAX-05')).toHaveLength(1);
    expect(report.findings.filter((f) => f.ruleId === 'RL-DRF-02')).toHaveLength(0);

    const invSerialized = JSON.stringify(inv);
    const reportSerialized = JSON.stringify(report);
    for (const serialized of [invSerialized, reportSerialized]) {
      expect(serialized).not.toContain('riglint-private-dotfiles-');
      expect(serialized).not.toContain(dotfiles);
    }

    const again = scanRig({
      includeProject: false,
      includeGlobal: true,
      homeDir: home,
      env: {},
    });
    expect(JSON.stringify(again)).toBe(invSerialized);
  });

  it('dedupes project roots by canonical path but keeps same-name roots with different real paths', () => {
    const home = makeTempDir('riglint-proj-dedupe-home-');
    const project = makeTempDir('riglint-proj-dedupe-proj-');

    writeFile(
      project,
      '.agents/skills/common/SKILL.md',
      '---\nname: common\ndescription: Audit TypeScript tests for determinism and flaky timers.\n---\n# Agents common\n',
    );
    symlink(path.join(project, '.agents', 'skills'), path.join(project, '.claude', 'skills'));
    writeFile(
      project,
      '.codex/skills/common/SKILL.md',
      '---\nname: common\ndescription: Review SQL migrations for unsafe locks and rollback gaps.\n---\n# Codex common\n',
    );

    const inv = scanRig({
      projectRoot: project,
      includeProject: true,
      includeGlobal: false,
      homeDir: home,
      env: {},
    });

    expect(inv.skills).toHaveLength(2);
    expect(inv.skills.map((s) => s.name)).toEqual(['common', 'common']);
    expect(inv.skills.map((s) => s.agent)).toEqual(['agents', 'codex']);
    expect(inv.skills.map((s) => s.path)).toEqual([
      '.agents/skills/common/SKILL.md',
      '.codex/skills/common/SKILL.md',
    ]);
    expect(new Set(inv.skills.map((s) => s.canonicalRealpathHash)).size).toBe(2);
    expect(inv.activeGlobalSkillRoots).toEqual([]);
  });

  it('handles broken symlink roots and configs gracefully', () => {
    const home = makeTempDir('riglint-broken-home-');
    const project = makeTempDir('riglint-broken-proj-');

    writeFile(
      home,
      '.codex/skills/valid-global/SKILL.md',
      '---\nname: valid-global\ndescription: Keep global skills visible despite broken siblings.\n---\n# Valid global\n',
    );
    writeFile(
      project,
      '.codex/skills/valid-project/SKILL.md',
      '---\nname: valid-project\ndescription: Keep project skills visible despite broken siblings.\n---\n# Valid project\n',
    );

    symlink(path.join(home, 'missing-global-skills'), path.join(home, '.agents', 'skills'));
    symlink(path.join(home, 'missing-global-skills'), path.join(home, '.claude', 'skills'));
    symlink(path.join(home, 'missing-instruction.md'), path.join(home, '.claude', 'CLAUDE.md'));
    symlink(path.join(home, 'missing-mcp.json'), path.join(home, '.cursor', 'mcp.json'));
    symlink(path.join(project, 'missing-project-skills'), path.join(project, '.claude', 'skills'));

    const inv = scanRig({
      projectRoot: project,
      includeProject: true,
      includeGlobal: true,
      homeDir: home,
      env: {},
    });

    expect(inv.skills.map((s) => s.name).sort()).toEqual(['valid-global', 'valid-project']);
    expect(inv.activeGlobalSkillRoots).toEqual(['codex']);
    expect(inv.instructions).toHaveLength(0);
    expect(inv.mcpServers).toHaveLength(0);
    expect(inv.scanTruncated).toBe(false);

    const report = audit(inv);
    expect(report.summary.skills).toBe(2);
    expect(report.summary.uniqueSkills).toBe(2);
    expect(report.summary.errors).toBe(0);
  });

  it('deduplicates instruction and MCP records reached through symlink-equivalent paths', () => {
    const home = makeTempDir('riglint-assets-dedupe-home-');
    const dotfiles = makeTempDir('riglint-private-assets-');

    const sharedInstruction = writeFile(
      dotfiles,
      'shared/AGENTS.md',
      '# Shared instruction\nUse canonical paths.\n',
    );
    symlink(sharedInstruction, path.join(home, '.claude', 'CLAUDE.md'));
    symlink(sharedInstruction, path.join(home, '.codex', 'AGENTS.md'));

    const sharedMcp = writeFile(
      dotfiles,
      'shared/mcp.json',
      JSON.stringify({ mcpServers: { sharedSrv: { command: '/usr/bin/shared' } } }),
    );
    symlink(sharedMcp, path.join(home, '.cursor', 'mcp.json'));
    symlink(sharedMcp, path.join(home, '.gemini', 'settings.json'));

    const inv = scanRig({
      includeProject: false,
      includeGlobal: true,
      homeDir: home,
      env: {},
    });

    expect(inv.instructions).toHaveLength(1);
    expect(inv.instructions[0]?.path).toBe('~/.claude/CLAUDE.md');
    expect(inv.mcpServers).toHaveLength(1);
    expect(inv.mcpServers[0]?.name).toBe('sharedSrv');

    const report = audit(inv);
    expect(report.summary.instructionFiles).toBe(1);
    expect(report.summary.mcpServers).toBe(1);

    const serialized = JSON.stringify({ inv, report });
    expect(serialized).not.toContain('riglint-private-assets-');
    expect(serialized).not.toContain(dotfiles);
  });

  it('produces deterministic full-scan CLI summary stats without leaking real paths', async () => {
    const home = makeTempDir('riglint-cli-dedupe-home-');
    const project = makeTempDir('riglint-cli-dedupe-proj-');
    const dotfiles = makeTempDir('riglint-private-cli-dotfiles-');
    const sharedSkills = path.join(dotfiles, 'skills');

    writeFile(
      sharedSkills,
      'alpha/SKILL.md',
      '---\nname: alpha\ndescription: Audit TypeScript tests for determinism and flaky timers.\n---\n# Alpha\n',
    );
    const longDescription = `Use beta for ${'very specific beta tasks. '.repeat(20)}`.trim();
    writeFile(
      sharedSkills,
      'beta/SKILL.md',
      `---\nname: beta\ndescription: ${longDescription}\n---\n# Beta\n`,
    );
    symlink(sharedSkills, path.join(home, '.agents', 'skills'));
    symlink(sharedSkills, path.join(home, '.claude', 'skills'));
    symlink(sharedSkills, path.join(home, '.codex', 'skills'));

    writeFile(
      project,
      '.agents/skills/project-skill/SKILL.md',
      '---\nname: project-skill\ndescription: Validate project configuration through the CLI summary.\n---\n# Project skill\n',
    );
    symlink(path.join(project, '.agents', 'skills'), path.join(project, '.claude', 'skills'));
    symlink(path.join(project, '.agents', 'skills'), path.join(project, '.codex', 'skills'));

    const env = { NO_COLOR: '1', HOME: home };
    const first = await execCli([project, '--json', '--deterministic'], env, project);
    const second = await execCli([project, '--json', '--deterministic'], env, project);

    expect(first.code).toBe(0);
    expect(first.stderr).toBe('');
    expect(second.code).toBe(0);
    expect(second.stdout).toBe(first.stdout);

    const report = JSON.parse(first.stdout) as RigLintReport;
    expect(report.redacted).toBe(true);
    expect(report.summary.skills).toBe(3);
    expect(report.summary.uniqueSkills).toBe(3);
    expect(report.summary.errors).toBe(0);
    expect(report.findings.filter((f) => f.ruleId === 'RL-TAX-05')).toHaveLength(1);
    expect(report.findings.filter((f) => f.ruleId === 'RL-DRF-02')).toHaveLength(0);

    for (const serialized of [first.stdout, JSON.stringify(report)]) {
      expect(serialized).not.toContain('riglint-private-cli-dotfiles-');
      expect(serialized).not.toContain(dotfiles);
      expect(serialized).not.toContain(home);
      expect(serialized).not.toContain(project);
    }
  });
});
