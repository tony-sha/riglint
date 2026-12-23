import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateTraceExitCode, runCli } from '../src/cli/commands.js';
import { TraceInputError, type RigLintTraceReport } from '../src/types/runtime.js';
import type { Severity } from '../src/types/findings.js';
import { makeBaseline, makeRuntimeFinding, makeTraceReport } from './trace-fixtures.js';

// These tests cover the CLI entry layer in isolation (argument parsing, gates,
// exit codes, and output wiring). Fakes replace the trace pipeline here; the
// real parser/analyzer/redactor chain is covered end to end in trace-e2e.test.ts.
const mocks = vi.hoisted(() => ({
  readTraceFile: vi.fn(),
  filterInventory: vi.fn((inventory: unknown) => inventory),
  analyzeRuntimeTrace: vi.fn(),
  redactTraceReport: vi.fn((report: unknown) => report),
}));

vi.mock('../src/trace/file.js', () => ({ readTraceFile: mocks.readTraceFile }));
vi.mock('../src/trace/fingerprint.js', () => ({
  filterInventory: mocks.filterInventory,
  computeBaselineFingerprint: vi.fn(() => '0123456789ab'),
}));
vi.mock('../src/trace/analyze.js', () => ({ analyzeRuntimeTrace: mocks.analyzeRuntimeTrace }));
vi.mock('../src/trace/redact.js', () => ({ redactTraceReport: mocks.redactTraceReport }));

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-trace-cli-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

let homeDir: string;
let projDir: string;

beforeEach(() => {
  homeDir = makeTempDir('riglint-trace-cli-home-');
  projDir = makeTempDir('riglint-trace-cli-proj-');
  mocks.readTraceFile.mockReturnValue({
    text: '{"event":"session_start"}\n',
    bytes: 25,
    physicalLines: 1,
  });
  mocks.filterInventory.mockImplementation((inventory: unknown) => inventory);
  mocks.analyzeRuntimeTrace.mockReturnValue(makeTraceReport());
  mocks.redactTraceReport.mockImplementation((report: unknown) => report);
});

async function execCli(argv: string[], cwd?: string) {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    isTty: false,
    env: { NO_COLOR: '1', HOME: homeDir },
    cwd: cwd ?? projDir,
  });
  return { code, stdout: out, stderr: err };
}

// ---------------------------------------------------------------------------
// Pure gate evaluation
// ---------------------------------------------------------------------------

function gateReport(opts: {
  staticErrors?: number;
  staticWarnings?: number;
  score?: number;
  dynamic?: Severity[];
  findings?: RigLintTraceReport['runtime']['findings'];
}): RigLintTraceReport {
  const baseline = makeBaseline();
  const findings =
    opts.findings ??
    (opts.dynamic ?? []).map((severity, i) =>
      makeRuntimeFinding({ id: `d${i.toString(16).padStart(11, '0')}`, severity }),
    );
  return makeTraceReport({
    baseline: {
      ...baseline,
      score: { ...baseline.score, total: opts.score ?? 100 },
      summary: {
        ...baseline.summary,
        errors: opts.staticErrors ?? 0,
        warnings: opts.staticWarnings ?? 0,
      },
    },
    runtime: { findings },
  });
}

describe('evaluateTraceExitCode', () => {
  it('returns 0 when no gates are enabled', () => {
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['error', 'warn'] }), {})).toBe(0);
  });

  it('gates only on baseline.score.total for --min-score (inclusive boundary)', () => {
    expect(evaluateTraceExitCode(gateReport({ score: 100 }), { minScore: 100 })).toBe(0);
    expect(evaluateTraceExitCode(gateReport({ score: 99 }), { minScore: 100 })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ score: 42 }), { minScore: 42 })).toBe(0);
    expect(evaluateTraceExitCode(gateReport({ score: 41 }), { minScore: 42 })).toBe(2);
  });

  it('--strict gates static and dynamic errors only', () => {
    expect(evaluateTraceExitCode(gateReport({ staticErrors: 1 }), { strict: true })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['error'] }), { strict: true })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ staticWarnings: 1 }), { strict: true })).toBe(0);
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['warn'] }), { strict: true })).toBe(0);
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['info'] }), { strict: true })).toBe(0);
  });

  it('--fail-on error gates errors but not warnings', () => {
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['error'] }), { failOn: 'error' })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ staticErrors: 2 }), { failOn: 'error' })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['warn'] }), { failOn: 'error' })).toBe(0);
    expect(evaluateTraceExitCode(gateReport({ staticWarnings: 3 }), { failOn: 'error' })).toBe(0);
  });

  it('--fail-on warn implies strict and gates warnings too', () => {
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['warn'] }), { failOn: 'warn' })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ staticWarnings: 1 }), { failOn: 'warn' })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['error'] }), { failOn: 'warn' })).toBe(2);
    expect(evaluateTraceExitCode(gateReport({ dynamic: ['info'] }), { failOn: 'warn' })).toBe(0);
  });

  it('evaluates every enabled gate independently', () => {
    // Score gate fails while error gates would pass.
    const lowScoreOnly = gateReport({ score: 30, dynamic: ['info'] });
    expect(evaluateTraceExitCode(lowScoreOnly, { minScore: 80, strict: true })).toBe(2);
    // Error gate fails while score passes.
    const errorOnly = gateReport({ score: 100, dynamic: ['error'] });
    expect(evaluateTraceExitCode(errorOnly, { minScore: 80, strict: true })).toBe(2);
    // Everything passes.
    const clean = gateReport({ score: 90 });
    expect(evaluateTraceExitCode(clean, { minScore: 80, strict: true, failOn: 'warn' })).toBe(0);
  });

  it('never gates on baseline mismatch diagnostics', () => {
    const mismatchOnly = gateReport({
      findings: [],
    });
    mismatchOnly.runtime.diagnostics = [
      { code: 'baseline_mismatch', sessionRef: 'sessbbbbbbbb' },
    ];
    expect(evaluateTraceExitCode(mismatchOnly, { strict: true })).toBe(0);
    expect(evaluateTraceExitCode(mismatchOnly, { failOn: 'warn' })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Argument / usage errors
// ---------------------------------------------------------------------------

describe('riglint trace argument errors', () => {
  it('exits 1 with a fixed message when the trace path is missing', async () => {
    const res = await execCli(['trace']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Missing <trace.jsonl> argument for trace command.');
    expect(res.stdout).toBe('');
    expect(mocks.readTraceFile).not.toHaveBeenCalled();
  });

  it('rejects stdin "-" at parse time with a fixed message', async () => {
    const res = await execCli(['trace', '-']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("reading the trace from stdin ('-') is not supported");
    expect(mocks.readTraceFile).not.toHaveBeenCalled();
  });

  it('rejects more than one positional project argument', async () => {
    const res = await execCli(['trace', 'trace.jsonl', 'proj', 'extra']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Unexpected extra argument');
  });

  it('rejects conflicting stdout formats and bad thresholds/languages', async () => {
    const mutex = await execCli(['trace', 't.jsonl', '--json', '--markdown']);
    expect(mutex.code).toBe(1);
    expect(mutex.stderr).toContain('at most one stdout format');

    const score = await execCli(['trace', 't.jsonl', '--min-score', '101']);
    expect(score.code).toBe(1);

    const lang = await execCli(['trace', 't.jsonl', '--lang', 'fr']);
    expect(lang.code).toBe(1);
    expect(lang.stderr).toContain('Invalid locale');

    const unknown = await execCli(['trace', 't.jsonl', '--bogus-flag']);
    expect(unknown.code).toBe(1);
  });

  it('hard-rejects --no-redact for trace even for terminal output', async () => {
    const res = await execCli(['trace', 't.jsonl', '--no-redact']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('always redacted');
    expect(mocks.readTraceFile).not.toHaveBeenCalled();
  });

  it('exits 1 with a fixed message when the project directory does not exist', async () => {
    const res = await execCli(['trace', 't.jsonl', 'no-such-project-dir', '--project-only']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Target directory not found or is not a directory.');
    expect(mocks.readTraceFile).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Trace file errors
// ---------------------------------------------------------------------------

describe('riglint trace file errors', () => {
  it('maps TraceInputError codes to fixed messages without echoing the path', async () => {
    mocks.readTraceFile.mockImplementationOnce(() => {
      throw new TraceInputError('TRACE_TOO_LARGE');
    });
    const res = await execCli(['trace', 'secret-distinctive-trace-name.jsonl', '--project-only']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('riglint error: Trace file exceeds the maximum size.');
    expect(res.stderr).not.toContain('secret-distinctive-trace-name');
  });

  it('maps an unknown read failure to a generic fixed message', async () => {
    mocks.readTraceFile.mockImplementationOnce(() => {
      throw new Error('EACCES permission denied');
    });
    const res = await execCli(['trace', 't.jsonl', '--project-only']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('riglint error: Failed to read or analyze the trace file.');
    expect(res.stderr).not.toContain('EACCES');
  });

  it('maps analyzer TraceInputError to its fixed message', async () => {
    mocks.analyzeRuntimeTrace.mockImplementationOnce(() => {
      throw new TraceInputError('TRACE_LINE_LIMIT');
    });
    const res = await execCli(['trace', 't.jsonl', '--project-only']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('riglint error: Trace file exceeds the maximum line count.');
  });
});

// ---------------------------------------------------------------------------
// Success paths and output formats
// ---------------------------------------------------------------------------

describe('riglint trace success output', () => {
  it('runs the pipeline with a relative path resolved against cwd and prints terminal report', async () => {
    const res = await execCli(['trace', 'run/trace.jsonl', '--project-only']);
    expect(res.code).toBe(0);
    expect(mocks.readTraceFile).toHaveBeenCalledWith(path.resolve(projDir, 'run/trace.jsonl'));
    expect(mocks.analyzeRuntimeTrace).toHaveBeenCalledTimes(1);
    expect(mocks.redactTraceReport).toHaveBeenCalledTimes(1);
    expect(res.stdout).toContain('Runtime trace analysis');
    expect(res.stdout).toContain('RL-RUN-03');
    // NO_COLOR + non-TTY: no ANSI escape sequences.
    expect(res.stdout).not.toContain('\u001b[');
  });

  it('emits parseable JSON via --json', async () => {
    const res = await execCli(['trace', 't.jsonl', '--project-only', '--json']);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as RigLintTraceReport;
    expect(parsed.schemaVersion).toBe('1.0');
    expect(parsed.redacted).toBe(true);
    expect(parsed.runtime.findings).toHaveLength(3);
  });

  it('emits Markdown via --markdown', async () => {
    const res = await execCli(['trace', 't.jsonl', '--project-only', '--markdown']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('# Runtime trace report');
    expect(res.stdout).toContain('## Dynamic findings');
    expect(res.stdout).toContain('RL-RUN-03');
  });

  it('emits SARIF 2.1.0 with 24 rules via --sarif', async () => {
    const res = await execCli(['trace', 't.jsonl', '--project-only', '--sarif']);
    expect(res.code).toBe(0);
    const sarif = JSON.parse(res.stdout) as {
      version: string;
      runs: Array<{ tool: { driver: { rules: unknown[] } }; results: unknown[] }>;
    };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(24);
    expect(sarif.runs[0].results.length).toBeGreaterThan(0);
  });

  it('writes independent --html/--json-out/--sarif-out files', async () => {
    const res = await execCli([
      'trace',
      't.jsonl',
      '--project-only',
      '--html',
      'report.html',
      '--json-out',
      'report.json',
      '--sarif-out',
      'report.sarif',
    ]);
    expect(res.code).toBe(0);
    const html = fs.readFileSync(path.join(projDir, 'report.html'), 'utf8');
    expect(html).toContain('id="riglint-data"');
    expect(html).toContain('rl-trace-heading');
    const json = JSON.parse(fs.readFileSync(path.join(projDir, 'report.json'), 'utf8')) as RigLintTraceReport;
    expect(json.runtime.findings).toHaveLength(3);
    const sarif = JSON.parse(fs.readFileSync(path.join(projDir, 'report.sarif'), 'utf8'));
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(24);
    // Default stdout remains the terminal report.
    expect(res.stdout).toContain('Runtime trace analysis');
  });

  it('supports --lang zh-CN and --deterministic', async () => {
    const zh = await execCli(['trace', 't.jsonl', '--project-only', '--lang', 'zh-CN']);
    expect(zh.code).toBe(0);
    expect(zh.stdout).toContain('运行时');

    const deterministic = await execCli([
      'trace',
      't.jsonl',
      '--project-only',
      '--deterministic',
      '--json',
    ]);
    expect(deterministic.code).toBe(0);
    const first = deterministic.stdout;
    const second = await execCli(['trace', 't.jsonl', '--project-only', '--deterministic', '--json']);
    expect(second.stdout).toBe(first);
  });

  it('supports --global-only with a temp HOME and no project root', async () => {
    const res = await execCli(['trace', 't.jsonl', '--global-only']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('Runtime trace analysis');
  });

  it('passes an explicit positional project directory to the scan', async () => {
    const otherProj = makeTempDir('riglint-trace-other-proj-');
    const res = await execCli(['trace', 't.jsonl', otherProj, '--project-only']);
    expect(res.code).toBe(0);
    expect(mocks.readTraceFile).toHaveBeenCalledWith(path.resolve(projDir, 't.jsonl'));
  });
});

// ---------------------------------------------------------------------------
// CLI exit-code wiring through the full runTraceCli path
// ---------------------------------------------------------------------------

describe('riglint trace exit codes', () => {
  it('returns 0 by default even with dynamic findings', async () => {
    const res = await execCli(['trace', 't.jsonl', '--project-only']);
    expect(res.code).toBe(0);
  });

  it('returns 2 for --strict when the report contains a dynamic error', async () => {
    const res = await execCli(['trace', 't.jsonl', '--project-only', '--strict']);
    expect(res.code).toBe(2);
  });

  it('returns 2 for --fail-on error', async () => {
    const res = await execCli(['trace', 't.jsonl', '--project-only', '--fail-on', 'error']);
    expect(res.code).toBe(2);
  });

  it('returns 2 for --fail-on warn because the fixture has a warning', async () => {
    const res = await execCli(['trace', 't.jsonl', '--project-only', '--fail-on', 'warn']);
    expect(res.code).toBe(2);
  });

  it('honors --min-score against the report baseline score', async () => {
    const lowBaseline = { ...makeBaseline(), score: { ...makeBaseline().score, total: 55 } };
    mocks.analyzeRuntimeTrace.mockReturnValueOnce(makeTraceReport({ baseline: lowBaseline }));

    const fail = await execCli(['trace', 't.jsonl', '--project-only', '--min-score', '60']);
    expect(fail.code).toBe(2);

    mocks.analyzeRuntimeTrace.mockReturnValueOnce(makeTraceReport({ baseline: lowBaseline }));
    const pass = await execCli(['trace', 't.jsonl', '--project-only', '--min-score', '55']);
    expect(pass.code).toBe(0);
  });

  it('returns 0 under --strict when the report only carries mismatch diagnostics', async () => {
    mocks.analyzeRuntimeTrace.mockReturnValueOnce(
      makeTraceReport({ runtime: { findings: [], diagnostics: [{ code: 'baseline_mismatch' }] } }),
    );
    const res = await execCli(['trace', 't.jsonl', '--project-only', '--strict', '--fail-on', 'warn']);
    expect(res.code).toBe(0);
  });
});
