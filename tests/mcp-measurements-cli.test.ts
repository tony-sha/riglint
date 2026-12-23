import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCli } from '../src/cli/commands.js';
import {
  MCP_MEASUREMENT_SCHEMA_VERSION,
  type McpMeasurementFile,
  type McpMeasurementRecord,
} from '../src/types/index.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIXTURE = path.resolve(REPO_ROOT, 'tests/fixtures/e2e-mcp-server.mjs');
const NODE = process.execPath;

interface CliCapture {
  code: number;
  stdout: string;
  stderr: string;
}

let tmpRoot: string;
let projectDir: string;
let probeDir: string;
let homeDir: string;
let claudeConfigDir: string;
let codexHomeDir: string;
let markerPath: string;
let baseEnv: Record<string, string | undefined>;

function assertNoLeak(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    expect(text, `unexpected leak of ${secret}`).not.toContain(secret);
  }
}

function formatInt(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function makeRecord(overrides: Partial<McpMeasurementRecord> = {}): McpMeasurementRecord {
  return {
    serverRef: '000000000000',
    configHash: 'a'.repeat(64),
    transport: 'stdio',
    ok: true,
    toolCount: 1,
    schemaTokenEstimate: 100,
    tokenEstimatorVersion: 'heuristic-v1',
    probedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function writeMeasurementFile(filePath: string, records: McpMeasurementRecord[]): void {
  const file: McpMeasurementFile = {
    schemaVersion: MCP_MEASUREMENT_SCHEMA_VERSION,
    records,
  };
  fs.writeFileSync(filePath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
}

async function execCli(argv: readonly string[]): Promise<CliCapture> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
    isTty: false,
    env: baseEnv,
    cwd: projectDir,
  });
  return { code, stdout, stderr };
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'riglint-mcp-measurements-cli-')));
  projectDir = path.join(tmpRoot, 'project');
  probeDir = path.join(tmpRoot, 'probe-project');
  homeDir = path.join(tmpRoot, 'home');
  claudeConfigDir = path.join(tmpRoot, 'claude-config');
  codexHomeDir = path.join(tmpRoot, 'codex-home');
  markerPath = path.join(tmpRoot, 'spawn-marker');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(probeDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(claudeConfigDir, { recursive: true });
  fs.mkdirSync(codexHomeDir, { recursive: true });
  baseEnv = {
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    CODEX_HOME: codexHomeDir,
    NO_COLOR: '1',
    RIGLINT_E2E_ENV_SECRET: 'E2E_ENV_SECRET',
  };
  fs.writeFileSync(path.join(projectDir, 'CLAUDE.md'), '# Measurement fixture\n\nFollow instructions.\n', 'utf8');
  fs.writeFileSync(path.join(probeDir, 'CLAUDE.md'), '# Measurement probe fixture\n\nFollow instructions.\n', 'utf8');
  fs.writeFileSync(
    path.join(projectDir, '.mcp.json'),
    JSON.stringify(
      {
        mcpServers: {
          'e2e-server': {
            command: NODE,
            args: [FIXTURE],
            env: { FIXTURE_SECRET: 'E2E_ENV_SECRET' },
          },
        },
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(probeDir, '.mcp.json'),
    JSON.stringify(
      {
        mcpServers: {
          'e2e-server': {
            command: NODE,
            args: [FIXTURE],
            env: { FIXTURE_SECRET: 'E2E_ENV_SECRET' },
          },
          'e2e-missing': {
            command: path.join(tmpRoot, 'missing-e2e-bin'),
            args: ['E2E_COMMAND_ARG_SECRET'],
          },
          'e2e-marker': {
            command: NODE,
            args: ['-e', `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'spawned')`],
            env: { FIXTURE_SECRET: 'E2E_ENV_SECRET' },
          },
        },
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
});

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
});

describe('probe mcp --measurements-out CLI', () => {
  it('writes a 0600 measurement record without leaking raw config details', async () => {
    const outPath = path.join(tmpRoot, 'probe-success.json');
    const result = await execCli(['probe', 'mcp', 'e2e-server', probeDir, '--measurements-out', outPath, '--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');

    const probe = JSON.parse(result.stdout) as {
      ok: boolean;
      configHash: string;
      tokenEstimatorVersion: string;
      probedAt: string;
      serverRef: string;
    };
    expect(probe.ok).toBe(true);
    expect(probe.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(probe.tokenEstimatorVersion).toBe('heuristic-v1');
    expect(new Date(probe.probedAt).toISOString()).toBe(probe.probedAt);

    const stat = fs.statSync(outPath);
    expect(stat.mode & 0o777).toBe(0o600);
    const file = JSON.parse(fs.readFileSync(outPath, 'utf8')) as McpMeasurementFile;
    expect(file.schemaVersion).toBe('1.0');
    expect(file.records).toHaveLength(1);
    const record = file.records[0]!;
    expect(record).toMatchObject({
      serverRef: probe.serverRef,
      configHash: probe.configHash,
      transport: 'stdio',
      ok: true,
      toolCount: 3,
      tokenEstimatorVersion: probe.tokenEstimatorVersion,
      probedAt: probe.probedAt,
    });
    expect(record.schemaTokenEstimate).toBeGreaterThan(0);
    expect(record.failureCode).toBeUndefined();

    const combined = result.stdout + fs.readFileSync(outPath, 'utf8');
    assertNoLeak(combined, [
      'E2E_ENV_SECRET',
      'E2E_COMMAND_ARG_SECRET',
      'e2e-server',
      'e2e-missing',
      'e2e-marker',
      FIXTURE,
      NODE,
      probeDir,
      tmpRoot,
      'E2E_TOOL_DESCRIPTION_SECRET',
      'echo_tool',
      'fail_tool',
      'slow_tool',
    ]);
  });

  it('records probe failures with fixed codes and no raw error details', async () => {
    const outPath = path.join(tmpRoot, 'probe-failure.json');
    const result = await execCli(['probe', 'mcp', 'e2e-missing', probeDir, '--measurements-out', outPath, '--json']);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe('');
    const probe = JSON.parse(result.stdout) as { ok: boolean; failureCode: string };
    expect(probe).toMatchObject({ ok: false, failureCode: 'spawn_error' });

    const file = JSON.parse(fs.readFileSync(outPath, 'utf8')) as McpMeasurementFile;
    expect(file.records).toHaveLength(1);
    expect(file.records[0]).toMatchObject({
      transport: 'stdio',
      ok: false,
      toolCount: 0,
      schemaTokenEstimate: 0,
      failureCode: 'spawn_error',
    });
    const combined = result.stdout + fs.readFileSync(outPath, 'utf8');
    assertNoLeak(combined, [
      'E2E_COMMAND_ARG_SECRET',
      'e2e-missing',
      path.join(tmpRoot, 'missing-e2e-bin'),
      FIXTURE,
      NODE,
      probeDir,
      tmpRoot,
    ]);
  });

  it('merges by replacing the same serverRef and sorts records deterministically', async () => {
    const outPath = path.join(tmpRoot, 'probe-merge.json');
    writeMeasurementFile(outPath, [
      makeRecord({ serverRef: 'ffffffffffff', schemaTokenEstimate: 222 }),
      makeRecord({ serverRef: '000000000000', schemaTokenEstimate: 111 }),
    ]);
    const result = await execCli(['probe', 'mcp', 'e2e-server', probeDir, '--measurements-out', outPath, '--json']);
    expect(result.code).toBe(0);
    const probe = JSON.parse(result.stdout) as { serverRef: string };
    const file = JSON.parse(fs.readFileSync(outPath, 'utf8')) as McpMeasurementFile;
    expect(file.records).toHaveLength(3);
    expect(file.records.map((r) => r.serverRef)).toEqual([
      '000000000000',
      probe.serverRef,
      'ffffffffffff',
    ]);
    expect(file.records[0]!.schemaTokenEstimate).toBe(111);
    expect(file.records[2]!.schemaTokenEstimate).toBe(222);

    // Replacing the same serverRef keeps the count stable and updates the value.
    const second = JSON.parse(fs.readFileSync(outPath, 'utf8')) as McpMeasurementFile;
    const stale = second.records.map((r) =>
      r.serverRef === probe.serverRef ? { ...r, schemaTokenEstimate: 999, probedAt: '2020-01-01T00:00:00.000Z' } : r,
    );
    writeMeasurementFile(outPath, stale);
    const again = await execCli(['probe', 'mcp', 'e2e-server', probeDir, '--measurements-out', outPath, '--json']);
    expect(again.code).toBe(0);
    const replaced = JSON.parse(fs.readFileSync(outPath, 'utf8')) as McpMeasurementFile;
    expect(replaced.records).toHaveLength(3);
    const updated = replaced.records.find((r) => r.serverRef === probe.serverRef)!;
    expect(updated.schemaTokenEstimate).not.toBe(999);
    expect(updated.probedAt >= '2026-01-01T00:00:00.000Z').toBe(true);
    expect(fs.statSync(outPath).mode & 0o777).toBe(0o600);
  });

  it('fails before spawning when an existing measurement target is invalid', async () => {
    const validPath = path.join(tmpRoot, 'preflight-valid.json');
    writeMeasurementFile(validPath, [makeRecord()]);

    const malformed = path.join(tmpRoot, 'preflight-malformed.json');
    fs.writeFileSync(malformed, '{not json', 'utf8');
    const malformedBefore = fs.readFileSync(malformed, 'utf8');

    const symlink = path.join(tmpRoot, 'preflight-symlink.json');
    fs.symlinkSync(validPath, symlink);

    const dirTarget = path.join(tmpRoot, 'preflight-dir');
    fs.mkdirSync(dirTarget, { recursive: true });

    const oversized = path.join(tmpRoot, 'preflight-large.json');
    fs.writeFileSync(oversized, 'x'.repeat(1_048_577), 'utf8');

    const invalidUtf8 = path.join(tmpRoot, 'preflight-utf8.json');
    fs.writeFileSync(invalidUtf8, Buffer.from([0x7b, 0xff, 0x7d]));

    const cases: Array<[string, string]> = [
      [malformed, 'MEASUREMENTS_INVALID'],
      [symlink, 'MEASUREMENTS_NOT_REGULAR_FILE'],
      [dirTarget, 'MEASUREMENTS_NOT_REGULAR_FILE'],
      [oversized, 'MEASUREMENTS_TOO_LARGE'],
      [invalidUtf8, 'MEASUREMENTS_INVALID'],
    ];
    for (const [target, expectedCode] of cases) {
      const result = await execCli([
        'probe',
        'mcp',
        'e2e-marker',
        probeDir,
        '--measurements-out',
        target,
        '--json',
      ]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(`riglint: ${expectedCode}\n`);
      expect(fs.existsSync(markerPath)).toBe(false);
      assertNoLeak(result.stderr, [target, tmpRoot, probeDir, 'e2e-marker']);
    }
    expect(fs.readFileSync(malformed, 'utf8')).toBe(malformedBefore);
    expect(fs.lstatSync(symlink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(validPath, 'utf8')).toContain('"schemaVersion"');
  });

  it('does not write any file without --measurements-out', async () => {
    const result = await execCli(['probe', 'mcp', 'e2e-server', probeDir, '--json']);
    expect(result.code).toBe(0);
    expect(fs.readdirSync(tmpRoot).some((name) => /\.json$/.test(name) && name.startsWith('probe-default'))).toBe(false);
  });
});

describe('scan --measurements CLI', () => {
  let measurementPath: string;
  let effectiveRecord: McpMeasurementRecord;
  let expectedTotal: number;
  let measuredStartup: number;

  beforeAll(async () => {
    const baseline = await execCli(['scan', projectDir, '--json', '--deterministic', '--lang', 'en']);
    expect(baseline.code).toBe(0);
    const parsed = JSON.parse(baseline.stdout) as {
      contextTax: { measuredStartupTokens: number; totalEstimatedStartupTokens: number };
    };
    measuredStartup = parsed.contextTax.measuredStartupTokens;
    expect(parsed.contextTax.totalEstimatedStartupTokens).toBe(measuredStartup + 1800);

    const probePath = path.join(tmpRoot, 'scan-probe.json');
    const probe = await execCli(['probe', 'mcp', 'e2e-server', projectDir, '--measurements-out', probePath, '--json']);
    expect(probe.code).toBe(0);
    const probeData = JSON.parse(probe.stdout) as { serverRef: string };
    const original = (JSON.parse(fs.readFileSync(probePath, 'utf8')) as McpMeasurementFile).records[0]!;
    expect(original.serverRef).toBe(probeData.serverRef);
    effectiveRecord = { ...original, schemaTokenEstimate: 8047 };
    expectedTotal = measuredStartup + 8047;
    measurementPath = path.join(tmpRoot, 'scan-measurements.json');
    writeMeasurementFile(measurementPath, [effectiveRecord]);
  });

  it('shows effective and static values in terminal output for en and zh-CN', async () => {
    const baselineTerminal = await execCli(['scan', projectDir, '--no-color', '--deterministic', '--lang', 'en']);
    expect(baselineTerminal.code).toBe(0);
    expect(baselineTerminal.stdout).not.toContain('1/1 measured');
    expect(baselineTerminal.stdout).not.toContain('static 100/A');

    const terminal = await execCli([
      'scan',
      projectDir,
      '--measurements',
      measurementPath,
      '--no-color',
      '--deterministic',
      '--lang',
      'en',
    ]);
    expect(terminal.code).toBe(0);
    expect(terminal.stdout).toContain(`${formatInt(expectedTotal)} tok (`);
    expect(terminal.stdout).toContain(`M=${formatInt(8047)}`);
    expect(terminal.stdout).toContain('1/1 measured');
    expect(terminal.stdout).toContain('static MCP 1,800');
    expect(terminal.stdout).toContain('delta +6,247');
    expect(terminal.stdout).toContain('static 100/A');

    const zh = await execCli([
      'scan',
      projectDir,
      '--measurements',
      measurementPath,
      '--no-color',
      '--deterministic',
      '--lang',
      'zh-CN',
    ]);
    expect(zh.code).toBe(0);
    expect(zh.stdout).toContain(`${formatInt(expectedTotal)} tok (`);
    expect(zh.stdout).toContain('1/1 已实测');
    expect(zh.stdout).toContain('静态 MCP 1,800');
    expect(zh.stdout).toContain('差值 +6,247');
    expect(zh.stdout).toContain('静态 100/A');
    assertNoLeak(terminal.stdout + zh.stdout, ['e2e-server', FIXTURE, NODE, 'E2E_ENV_SECRET']);
  });

  it('shows effective MCP, coverage and static baseline in Markdown', async () => {
    const markdown = await execCli([
      'scan',
      projectDir,
      '--measurements',
      measurementPath,
      '--markdown',
      '--deterministic',
      '--lang',
      'en',
    ]);
    expect(markdown.code).toBe(0);
    expect(markdown.stdout).toContain(`| Effective MCP | measured 1/1, 0 est. | ${formatInt(8047)} |`);
    expect(markdown.stdout).toContain('| Coverage | complete (1/1 measured) | 0 failed · 0 unsupported |');
    expect(markdown.stdout).toContain('| Static Baseline | MCP 1,800 · total 1,814 | Δ MCP +6,247 · Δ total +6,247 |');

    const baselineMarkdown = await execCli([
      'scan',
      projectDir,
      '--markdown',
      '--deterministic',
      '--lang',
      'en',
    ]);
    expect(baselineMarkdown.code).toBe(0);
    expect(baselineMarkdown.stdout).not.toContain('Effective MCP');
    expect(baselineMarkdown.stdout).not.toContain('Static Baseline');
  });

  it('emits effective and static values in JSON, SARIF and HTML outputs', async () => {
    const jsonOut = path.join(tmpRoot, 'scan-out.json');
    const sarifOut = path.join(tmpRoot, 'scan-out.sarif');
    const htmlOut = path.join(tmpRoot, 'scan-out.html');
    const run = await execCli([
      'scan',
      projectDir,
      '--measurements',
      measurementPath,
      '--deterministic',
      '--lang',
      'en',
      '--json-out',
      jsonOut,
      '--sarif-out',
      sarifOut,
      '--html',
      htmlOut,
    ]);
    expect(run.code).toBe(0);

    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8')) as {
      score: { total: number; staticTotal: number; staticGrade: string; grade: string };
      contextTax: {
        estimatedMcpTokens: number;
        effectiveMcpTokens: number;
        effectiveTotalStartupTokens: number;
        mcpMeasurement: {
          coverage: string;
          measuredServers: number;
          enabledServers: number;
          staticMcpTokens: number;
          effectiveMcpTokens: number;
          deltaMcpTokens: number;
          deltaTotalStartupTokens: number;
        };
      };
    };
    expect(report.score.staticTotal).toBe(100);
    expect(report.score.staticGrade).toBe('A');
    expect(report.score.total).toBeLessThan(100);
    expect(report.contextTax.estimatedMcpTokens).toBe(1800);
    expect(report.contextTax.effectiveMcpTokens).toBe(8047);
    expect(report.contextTax.effectiveTotalStartupTokens).toBe(expectedTotal);
    expect(report.contextTax.mcpMeasurement).toMatchObject({
      coverage: 'complete',
      measuredServers: 1,
      enabledServers: 1,
      staticMcpTokens: 1800,
      effectiveMcpTokens: 8047,
      deltaMcpTokens: 6247,
      deltaTotalStartupTokens: 6247,
    });

    const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8')) as {
      version: string;
      runs: Array<{
        properties: {
          score: number;
          grade: string;
          staticScore: number;
          staticGrade: string;
          contextTax: Record<string, unknown>;
        };
      }>;
    };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0]!.properties).toMatchObject({
      score: report.score.total,
      grade: report.score.grade,
      staticScore: 100,
      staticGrade: 'A',
    });
    expect(sarif.runs[0]!.properties.contextTax).toMatchObject({
      effectiveTotalStartupTokens: expectedTotal,
      staticTotalStartupTokens: 1814,
      effectiveMcpTokens: 8047,
      staticMcpTokens: 1800,
      coverage: 'complete',
      measuredServers: 1,
      enabledServers: 1,
    });

    const html = fs.readFileSync(htmlOut, 'utf8');
    expect(html).toContain(`${formatInt(expectedTotal)}`);
    expect(html).toContain('complete (1/1 measured)');
    expect(html).toContain('static 1,814 tok');
    expect(html).toContain('rl-t-hatch-');
    expect(html).toContain('MCP Schemas (measured)');
    expect(html).toContain('static 100/A');
    expect(html).toContain('Content-Security-Policy');
    assertNoLeak(html + fs.readFileSync(jsonOut, 'utf8') + fs.readFileSync(sarifOut, 'utf8'), [
      'e2e-server',
      FIXTURE,
      NODE,
      'E2E_ENV_SECRET',
      tmpRoot,
    ]);
  });

  it('accepts legal probedAt variants and rejects invalid timestamps atomically with fixed errors', async () => {
    const probedAtPath = path.join(tmpRoot, 'scan-probedat.json');
    const validProbedAt = [
      '2026-01-02T03:04:05.000Z',
      '2026-01-02T03:04:05+08:00',
      '2026-01-02T03:04:05Z',
      '2026-01-02T03:04:05.123-05:30',
    ];
    for (const probedAt of validProbedAt) {
      writeMeasurementFile(probedAtPath, [{ ...effectiveRecord, probedAt }]);
      const result = await execCli([
        'scan',
        projectDir,
        '--measurements',
        probedAtPath,
        '--json',
        '--deterministic',
        '--lang',
        'en',
      ]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      const report = JSON.parse(result.stdout) as {
        contextTax: {
          effectiveMcpTokens: number;
          mcpMeasurement: { servers: Array<{ probedAt?: string; source: string }> };
        };
      };
      expect(report.contextTax.effectiveMcpTokens).toBe(8047);
      expect(report.contextTax.mcpMeasurement.servers[0]).toMatchObject({
        source: 'measured',
        probedAt,
      });
    }

    const invalidProbedAt = [
      '1',
      'Jan 1 2020',
      '2026-01-02 03:04:05',
      '2026-01-02T03:04:05',
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T00:00:00+24:00',
      '2026-01-02',
      `2026-01-02T03:04:05.000Z${' '.repeat(50)}`,
    ];
    for (const probedAt of invalidProbedAt) {
      writeMeasurementFile(probedAtPath, [effectiveRecord, { ...effectiveRecord, probedAt }]);
      const result = await execCli([
        'scan',
        projectDir,
        '--measurements',
        probedAtPath,
        '--json',
        '--deterministic',
      ]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('riglint: MEASUREMENTS_INVALID\n');
      assertNoLeak(result.stderr, [probedAt, probedAtPath, tmpRoot, projectDir]);
    }
  });

  it('rejects --measurements on trace and invalid measurement files with fixed codes', async () => {
    const tracePath = path.join(tmpRoot, 'empty-trace.jsonl');
    fs.writeFileSync(tracePath, '', 'utf8');
    const trace = await execCli(['trace', tracePath, projectDir, '--measurements', measurementPath]);
    expect(trace.code).toBe(1);
    expect(trace.stdout).toBe('');
    expect(trace.stderr).toContain('--measurements');
    expect(trace.stderr).not.toContain(measurementPath);

    const malformed = path.join(tmpRoot, 'scan-invalid.json');
    fs.writeFileSync(malformed, '{bad', 'utf8');
    const symlink = path.join(tmpRoot, 'scan-symlink.json');
    fs.symlinkSync(measurementPath, symlink);
    const oversized = path.join(tmpRoot, 'scan-large.json');
    fs.writeFileSync(oversized, 'x'.repeat(1_048_577), 'utf8');
    const badRecord = path.join(tmpRoot, 'scan-bad-record.json');
    fs.writeFileSync(
      badRecord,
      JSON.stringify({ schemaVersion: '1.0', records: [{ serverRef: 'bad', secret: 'SECRET_VALUE' }] }),
      'utf8',
    );

    const cases: Array<[string, string]> = [
      [malformed, 'MEASUREMENTS_INVALID'],
      [badRecord, 'MEASUREMENTS_INVALID'],
      [symlink, 'MEASUREMENTS_NOT_REGULAR_FILE'],
      [oversized, 'MEASUREMENTS_TOO_LARGE'],
    ];
    for (const [target, expectedCode] of cases) {
      const result = await execCli(['scan', projectDir, '--measurements', target, '--json', '--deterministic']);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(`riglint: ${expectedCode}\n`);
      assertNoLeak(result.stderr, [target, tmpRoot, projectDir, 'SECRET_VALUE']);
    }

    const missing = await execCli([
      'scan',
      projectDir,
      '--measurements',
      path.join(tmpRoot, 'does-not-exist.json'),
      '--json',
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toBe('riglint: MEASUREMENTS_UNREADABLE\n');
    assertNoLeak(missing.stderr, [tmpRoot, 'does-not-exist']);
  });
});
