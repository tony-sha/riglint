import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCliArgs, CliArgError } from '../src/cli/args.js';
import { runCli } from '../src/cli/commands.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-cli-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function execCli(argv: string[], cwd?: string) {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    isTty: false,
    env: { NO_COLOR: '1' },
    cwd: cwd ?? process.cwd(),
  });
  return { code, stdout: out, stderr: err };
}

describe('CLI argument parser & security invariants', () => {
  it('parses subcommands, aliases, and flags', () => {
    expect(parseCliArgs([]).command).toBe('scan');
    expect(parseCliArgs(['audit', '.']).command).toBe('scan');
    expect(parseCliArgs(['plan', '.']).plan).toBe(true);
    expect(parseCliArgs(['preset', 'clean-reference']).presetName).toBe('clean-reference');
    expect(parseCliArgs(['skill-check', './skills/foo']).targetDir).toBe('./skills/foo');
    expect(parseCliArgs(['mcp', '--output-dir', '/tmp/out']).outputDir).toBe('/tmp/out');
    expect(parseCliArgs(['--no-global']).projectOnly).toBe(true);
    expect(parseCliArgs(['--min-score=85', '--strict']).minScore).toBe(85);
    expect(parseCliArgs(['--max-startup-tokens', '12000']).maxStartupTokens).toBe(12000);
  });

  it('hard-rejects --no-redact on every export flag and mcp', () => {
    const forbidden: string[][] = [
      ['--no-redact', '--html', 'out.html'],
      ['--no-redact', '--markdown'],
      ['--no-redact', '--sarif'],
      ['--no-redact', '--json'],
      ['--no-redact', '--json-out', 'out.json'],
      ['--no-redact', '--sarif-out', 'out.sarif'],
      ['mcp', '--no-redact'],
    ];
    for (const argv of forbidden) {
      expect(() => parseCliArgs(argv)).toThrow(CliArgError);
    }
  });

  it('allows --no-redact for local terminal display only', () => {
    const parsed = parseCliArgs(['--no-redact', '--no-color']);
    expect(parsed.redact).toBe(false);
  });

  it('rejects conflicting flags and invalid thresholds', () => {
    expect(() => parseCliArgs(['--project-only', '--global-only'])).toThrow(CliArgError);
    expect(() => parseCliArgs(['--min-score', '101'])).toThrow(CliArgError);
    expect(() => parseCliArgs(['--max-startup-tokens', '-5'])).toThrow(CliArgError);
    expect(() => parseCliArgs(['--json', '--markdown'])).toThrow(CliArgError);
    expect(() => parseCliArgs(['--unknown-flag'])).toThrow(CliArgError);
    expect(() => parseCliArgs(['preset', 'nonexistent'])).toThrow(CliArgError);
    expect(() => parseCliArgs(['skill-check'])).toThrow(CliArgError);
    expect(() => parseCliArgs(['scan', '--output-dir', '/tmp'])).toThrow(CliArgError);
  });
});

describe('CLI execution & exit codes', () => {
  it('supports --help and --version with exit 0', async () => {
    const help = await execCli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('riglint');
    expect(help.stdout).toContain('--no-redact');

    const ver = await execCli(['--version']);
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('exits 1 when --no-redact is combined with exports or mcp', async () => {
    for (const argv of [
      ['--no-redact', '--json'],
      ['--no-redact', '--markdown'],
      ['--no-redact', '--sarif'],
      ['--no-redact', '--html', 'report.html'],
      ['--no-redact', '--json-out', 'report.json'],
      ['--no-redact', '--sarif-out', 'report.sarif'],
      ['mcp', '--no-redact'],
    ]) {
      const res = await execCli(argv);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain('--no-redact');
    }
  });

  it('exits 0 on clean-reference preset and 2 on bloated-monorepo with --strict / --min-score', async () => {
    const clean = await execCli(['preset', 'clean-reference', '--strict', '--min-score', '95', '--deterministic']);
    expect(clean.code).toBe(0);

    const bloatedStrict = await execCli(['preset', 'bloated-monorepo', '--strict', '--deterministic']);
    expect(bloatedStrict.code).toBe(2);

    const bloatedScore = await execCli(['preset', 'bloated-monorepo', '--min-score', '80', '--deterministic']);
    expect(bloatedScore.code).toBe(2);
  });

  it('writes --html, --json-out, and --sarif-out with redacted=true', async () => {
    const dir = makeTempDir();
    const htmlPath = path.join(dir, 'report.html');
    const jsonPath = path.join(dir, 'report.json');
    const sarifPath = path.join(dir, 'report.sarif');

    const res = await execCli([
      'preset',
      'clean-reference',
      '--deterministic',
      '--html', htmlPath,
      '--json-out', jsonPath,
      '--sarif-out', sarifPath,
    ]);
    expect(res.code).toBe(0);
    expect(fs.readFileSync(htmlPath, 'utf8')).toContain('Content-Security-Policy');
    const parsedJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { redacted: boolean; generatedAt: null };
    expect(parsedJson.redacted).toBe(true);
    expect(parsedJson.generatedAt).toBeNull();
    const parsedSarif = JSON.parse(fs.readFileSync(sarifPath, 'utf8')) as { version: string };
    expect(parsedSarif.version).toBe('2.1.0');
  });

  it('supports skill-check and plan commands', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      [
        '---',
        'name: demo-skill',
        'description: Audit TypeScript tests for determinism and flaky timers. Do not use for CSS styling.',
        '---',
        '',
        '# Demo Skill',
        '',
        'Check timer mocks before asserting outputs.',
      ].join('\n'),
      'utf8',
    );
    const skillRes = await execCli(['skill-check', dir, '--strict', '--json', '--deterministic']);
    expect(skillRes.code).toBe(0);
    const parsed = JSON.parse(skillRes.stdout) as { mode: string; summary: { skills: number } };
    expect(parsed.mode).toBe('skill-check');
    expect(parsed.summary.skills).toBe(1);

    const planRes = await execCli(['preset', 'bloated-monorepo', '--plan', '--no-color']);
    expect(planRes.code).toBe(0);
    expect(planRes.stdout.toLowerCase()).toContain('diet');
  });

  it('does not flag nested metadata mappings in real skill-check and scan runs', async () => {
    const project = makeTempDir();
    const skillDir = path.join(project, '.claude', 'skills', 'nested-meta-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: nested-meta-skill',
        'description: Audit nested metadata parsing without false frontmatter errors.',
        'metadata:',
        '  owner:',
        '    name: tony',
        '    team: platform',
        '  nested:',
        '    group:',
        '      value: 42',
        '  tags:',
        '    - alpha',
        '    - "beta: gamma"',
        '  enabled: true',
        'version: 2',
        '---',
        '',
        '# Nested Metadata Skill',
      ].join('\n'),
      'utf8',
    );

    const skillRes = await execCli(['skill-check', skillDir, '--strict', '--json', '--deterministic']);
    expect(skillRes.code).toBe(0);
    const skillReport = JSON.parse(skillRes.stdout) as {
      mode: string;
      summary: { errors: number; skills: number };
      findings: Array<{ ruleId: string }>;
    };
    expect(skillReport.mode).toBe('skill-check');
    expect(skillReport.summary.skills).toBe(1);
    expect(skillReport.summary.errors).toBe(0);
    expect(skillReport.findings.some((f) => f.ruleId === 'RL-SKL-01')).toBe(false);

    const scanRes = await execCli([
      'scan',
      project,
      '--project-only',
      '--no-global',
      '--strict',
      '--json',
      '--deterministic',
    ]);
    expect(scanRes.code).toBe(0);
    const scanReport = JSON.parse(scanRes.stdout) as {
      summary: { errors: number; skills: number };
      findings: Array<{ ruleId: string }>;
    };
    expect(scanReport.summary.skills).toBe(1);
    expect(scanReport.summary.errors).toBe(0);
    expect(scanReport.findings.some((f) => f.ruleId === 'RL-SKL-01')).toBe(false);
  });

  it('does not let __proto__ frontmatter spoof required name and description fields', async () => {
    const skillDir = makeTempDir('riglint-proto-skill-');
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        '__proto__:',
        '  name: proto-skill',
        '  description: Spoofed fields via prototype.',
        '---',
        '',
        '# Proto Skill',
      ].join('\n'),
      'utf8',
    );

    const res = await execCli(['skill-check', skillDir, '--strict', '--json', '--deterministic']);
    expect(res.code).toBe(2);
    const report = JSON.parse(res.stdout) as {
      summary: { errors: number; skills: number };
      findings: Array<{ ruleId: string; evidence: string; message: string }>;
    };
    expect(report.summary.skills).toBe(1);
    expect(report.summary.errors).toBe(1);
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-01');
    expect(finding).toBeDefined();
    expect(finding!.evidence).toContain('missing required "name" field');
    expect(finding!.evidence).toContain('missing required "description" field');
  });

  it('does not flag metadata object arrays and flow mappings in real skill-check and scan runs', async () => {
    const project = makeTempDir('riglint-seq-meta-');
    const skillDir = path.join(project, '.claude', 'skills', 'seq-meta-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: seq-meta-skill',
        'description: Audit metadata object arrays without false frontmatter errors.',
        'metadata:',
        '  owners:',
        '    - name: tony',
        '      team: platform',
        '    - name: ada',
        '      team: research',
        '      tags:',
        '        - skill',
        '        - yaml',
        '  release:',
        '    - name: v1',
        '      notes: |',
        '        first',
        '        second',
        '  flow: { owner: tony, team: platform }',
        '  emptyFlow: { }',
        '---',
        '',
        '# Sequence Metadata Skill',
      ].join('\n'),
      'utf8',
    );

    const skillRes = await execCli(['skill-check', skillDir, '--strict', '--json', '--deterministic']);
    expect(skillRes.code).toBe(0);
    const skillReport = JSON.parse(skillRes.stdout) as {
      mode: string;
      summary: { errors: number; skills: number };
      findings: Array<{ ruleId: string }>;
    };
    expect(skillReport.mode).toBe('skill-check');
    expect(skillReport.summary.skills).toBe(1);
    expect(skillReport.summary.errors).toBe(0);
    expect(skillReport.findings.some((f) => f.ruleId === 'RL-SKL-01')).toBe(false);

    const scanRes = await execCli([
      'scan',
      project,
      '--project-only',
      '--no-global',
      '--strict',
      '--json',
      '--deterministic',
    ]);
    expect(scanRes.code).toBe(0);
    const scanReport = JSON.parse(scanRes.stdout) as {
      summary: { errors: number; skills: number };
      findings: Array<{ ruleId: string }>;
    };
    expect(scanReport.summary.skills).toBe(1);
    expect(scanReport.summary.errors).toBe(0);
    expect(scanReport.findings.some((f) => f.ruleId === 'RL-SKL-01')).toBe(false);
  });

  it('rejects malformed mapping sequences in real skill-check runs', async () => {
    const project = makeTempDir('riglint-bad-seq-');
    const skillDir = path.join(project, '.claude', 'skills', 'broken-seq-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: broken-seq-skill',
        'description: Broken skill with malformed sequence metadata.',
        'metadata:',
        '  owners:',
        '    - name: tony',
        '        team: platform',
        '---',
        '',
        '# Broken Sequence Skill',
      ].join('\n'),
      'utf8',
    );

    const res = await execCli(['skill-check', skillDir, '--json', '--deterministic']);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as {
      summary: { errors: number };
      findings: Array<{ ruleId: string; evidence: string; message: string }>;
    };
    expect(report.summary.errors).toBe(1);
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-01');
    expect(finding).toBeDefined();
    expect(finding!.evidence).toContain('invalid YAML frontmatter');
  });

  it('rejects genuinely malformed nested YAML in real skill-check runs', async () => {
    const skillDir = makeTempDir();
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: broken-skill',
        'description: Broken skill with malformed nested metadata.',
        'metadata:',
        '  owner:',
        '    name: "unclosed',
        '---',
        '',
        '# Broken Skill',
      ].join('\n'),
      'utf8',
    );

    const res = await execCli(['skill-check', skillDir, '--json', '--deterministic']);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as {
      summary: { errors: number };
      findings: Array<{ ruleId: string; evidence: string; message: string }>;
    };
    expect(report.summary.errors).toBe(1);
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-01');
    expect(finding).toBeDefined();
    expect(finding!.evidence).toContain('invalid YAML frontmatter');
  });
});
