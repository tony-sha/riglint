import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMcpProbe } from '../src/adapters/mcp-probe.js';
import { readMcpServerLaunchSpec } from '../src/adapters/mcp-launch.js';
import { parseTomlLaunchSpec } from '../src/adapters/toml-launch.js';
import {
  AdapterError,
  TraceWriter,
  TraceWriterError,
  createAdapterContext,
  resolveMcpServerForLaunch,
} from '../src/adapters/index.js';
import { sha256Hex, shortHash } from '../src/utils/hash.js';
import { parseTomlMcpServers } from '../src/utils/toml-mcp.js';
import type { McpServerRecord, RigInventory } from '../src/types/inventory.js';
import type { McpProbeOptions } from '../src/adapters/types.js';

const HERE = fileURLToPath(import.meta.url);
const FIXTURE = resolve(HERE, '..', 'fixtures', 'mcp-probe-server.mjs');
const NODE = process.execPath;

const ARG_SECRET = 'ARGSECRET_7f3a9c21d8';
const ENV_SECRET = 'ENV_SECRET_abc123';
const URL_SECRET = 'URLSECRET_2c6f0a93b1';

interface FixtureProject {
  dir: string;
  serverName: string;
  tracePath: string;
  statusFile: string;
  pidFile: string;
  env: Record<string, string>;
  uniqueEnvSecret: string;
}

let workRoot: string;
let isoHome: string;
let isoClaude: string;
let isoCodex: string;
let counter = 0;

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function ensureDir(p: string): string {
  mkdirSync(p, { recursive: true });
  return realpathSync(p);
}

function freshDir(label: string): string {
  counter += 1;
  const dir = join(workRoot, `${label}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function isoEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    HOME: isoHome,
    USERPROFILE: isoHome,
    CLAUDE_CONFIG_DIR: isoClaude,
    CODEX_HOME: isoCodex,
  };
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function stdioHash(command: string | null, args: string[], urlOriginPath: string | null = null): string {
  return sha256Hex(JSON.stringify({ cmd: command, args, urlOriginPath }));
}

function fixtureEnv(
  dir: string,
  opts: {
    scenario?: string;
    pageCount?: number;
    initDelayMs?: number;
    toolsDelayMs?: number;
    extraEnv?: Record<string, string>;
  } = {}
): {
  env: Record<string, string>;
  statusFile: string;
  pidFile: string;
} {
  const statusFile = join(dir, 'status.json');
  const pidFile = join(dir, 'orphan.pid');
  const uniqueEnvSecret = `UNIQENV_${counter}_${Math.random().toString(36).slice(2, 10)}`;
  const env: Record<string, string> = {
    RIGLINT_TEST_SECRET: ENV_SECRET,
    RIGLINT_UNIQUE_ENV_SECRET: uniqueEnvSecret,
    MCP_PROBE_FIXTURE_SCENARIO: String(opts.scenario ?? 'ok'),
    MCP_PROBE_STATUS_FILE: statusFile,
    ORPHAN_PID_FILE: pidFile,
  };
  if (opts.pageCount !== undefined) env.MCP_PROBE_PAGE_COUNT = String(opts.pageCount);
  if (opts.initDelayMs !== undefined) env.MCP_PROBE_INIT_DELAY_MS = String(opts.initDelayMs);
  if (opts.toolsDelayMs !== undefined) env.MCP_PROBE_TOOLS_DELAY_MS = String(opts.toolsDelayMs);
  if (opts.extraEnv) Object.assign(env, opts.extraEnv);
  return { env, statusFile, pidFile };
}

function writeFixtureProject(
  opts: {
    scenario?: string;
    pageCount?: number;
    initDelayMs?: number;
    toolsDelayMs?: number;
    serverName?: string;
    fileName?: string;
    withArgSecret?: boolean;
    extraServer?: Record<string, unknown>;
    extraEnv?: Record<string, string>;
  } = {}
): FixtureProject {
  const dir = freshDir('fx');
  const { env, statusFile, pidFile } = fixtureEnv(dir, opts);
  const serverName = opts.serverName ?? 'fx';
  const args = [FIXTURE];
  if (opts.withArgSecret !== false) args.push(`--arg-secret=${ARG_SECRET}`);
  const server: Record<string, unknown> = { command: NODE, args, env };
  if (opts.extraServer) Object.assign(server, opts.extraServer);
  const fileName = opts.fileName ?? '.mcp.json';
  writeJson(join(dir, fileName), { mcpServers: { [serverName]: server } });
  const tracePath = join(dir, `trace-${counter}.jsonl`);
  return {
    dir,
    serverName,
    tracePath,
    statusFile,
    pidFile,
    env,
    uniqueEnvSecret: env.RIGLINT_UNIQUE_ENV_SECRET,
  };
}

function probeOptions(p: FixtureProject, overrides: Partial<McpProbeOptions> = {}): McpProbeOptions {
  return {
    projectDir: p.dir,
    serverName: p.serverName,
    env: isoEnv(),
    traceOutPath: p.tracePath,
    ...overrides,
  };
}

function readTraceLines(tracePath: string): Array<Record<string, unknown>> {
  if (!existsSync(tracePath)) return [];
  return readFileSync(tracePath, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const PROBE_DIAGNOSTIC_TRACE_FIELDS = [
  'failureStage',
  'failureReason',
  'stdoutNonJson',
  'stdoutBytes',
  'stdoutClassification',
  'stdoutPreview',
  'stdoutPreviewTruncated',
  'stderrPresent',
  'stderrBytes',
  'stderrLines',
  'stderrClassification',
  'stderrSummary',
  'exitCode',
  'exitSignal',
] as const;

function expectNoProbeDiagnosticTraceFields(tracePath: string): void {
  const raw = readFileSync(tracePath, 'utf8');
  for (const event of readTraceLines(tracePath)) {
    for (const field of PROBE_DIAGNOSTIC_TRACE_FIELDS) {
      expect(event, `trace event must not contain diagnostic field ${field}`).not.toHaveProperty(field);
    }
  }
  for (const field of PROBE_DIAGNOSTIC_TRACE_FIELDS) {
    expect(raw, `trace raw JSON must not contain diagnostic field ${field}`).not.toContain(`"${field}"`);
  }
}

async function waitForFile(file: string, timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(file)) return;
    await delay(20);
  }
  throw new Error(`timed out waiting for file: ${file}`);
}

async function readStatusWhen<T = Record<string, unknown>>(
  file: string,
  predicate: (s: Record<string, unknown>) => boolean,
  timeoutMs = 6000
): Promise<T> {
  const start = Date.now();
  let last: Record<string, unknown> | null = null;
  while (Date.now() - start < timeoutMs) {
    if (existsSync(file)) {
      try {
        last = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        if (predicate(last)) return last as T;
      } catch {
        // partial write; retry
      }
    }
    await delay(25);
  }
  throw new Error(`status condition not met within ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitForPidDeath(pid: number, timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isPidAlive(pid)) return;
    await delay(50);
  }
  throw new Error(`pid ${pid} still alive after ${timeoutMs}ms`);
}

function expectNoSecretLeak(haystack: string, secrets: string[]): void {
  for (const secret of secrets) {
    if (!secret) continue;
    expect(haystack).not.toContain(secret);
  }
}

function fixtureSecrets(p: FixtureProject): string[] {
  return [ARG_SECRET, ENV_SECRET, p.uniqueEnvSecret, NODE, FIXTURE];
}

function resolveRecord(dir: string, name: string, env: Record<string, string | undefined>): McpServerRecord {
  const ctx = createAdapterContext({ projectDir: dir, env });
  return resolveMcpServerForLaunch(ctx.fullInventory, name).server;
}

beforeAll(() => {
  workRoot = ensureDir(mkdtempSync(join(tmpdir(), 'riglint-mcp-probe-')));
  isoHome = ensureDir(join(workRoot, 'iso-home'));
  isoClaude = ensureDir(join(workRoot, 'iso-claude'));
  isoCodex = ensureDir(join(workRoot, 'iso-codex'));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(workRoot, { recursive: true, force: true });
});

describe('runMcpProbe — success and framing', () => {
  it('completes an NDJSON initialize + tools/list and returns coarse metrics', async () => {
    const p = writeFixtureProject({ scenario: 'ok' });
    const result = await runMcpProbe(probeOptions(p));

    expect(result.ok).toBe(true);
    expect(result.failureCode).toBeUndefined();
    expect(result.transport).toBe('stdio');
    expect(result.toolCount).toBe(3);
    expect(result.displayPath).toBe('.mcp.json');
    expect(result.serverRef).toMatch(/^[0-9a-f]{12}$/);
    expect(result.startupMs).toBeGreaterThanOrEqual(0);
    expect(result.toolsListMs).toBeGreaterThanOrEqual(0);
    expect(result.schemaTokenEstimate).toBeGreaterThan(0);

    const trace = readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(JSON.stringify(result) + trace, fixtureSecrets(p));
  }, 30000);

  it('supports Content-Length framing end to end', async () => {
    const p = writeFixtureProject({ scenario: 'ok' });
    const result = await runMcpProbe(probeOptions(p, { framing: 'content-length' }));
    expect(result.ok).toBe(true);
    expect(result.toolCount).toBe(3);
    expect(result.failureCode).toBeUndefined();
  }, 30000);

  it('paginates tools across 3 pages (6 tools)', async () => {
    const p = writeFixtureProject({ scenario: 'paginate', pageCount: 3 });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(true);
    expect(result.toolCount).toBe(6);
  }, 30000);
});

describe('runMcpProbe — protocol limits and failures', () => {
  it('rejects a repeating cursor as protocol_error and retains collected count', async () => {
    const p = writeFixtureProject({ scenario: 'cursor-loop' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('tools/list');
    expect(result.failureReason).toBe('pagination_error');
    // The repeated page is concatenated (2 tools) before the cursor guard fires.
    expect(result.toolCount).toBe(2);
  }, 30000);

  it('caps pagination at 20 pages (protocol_error, count retained)', async () => {
    const p = writeFixtureProject({ scenario: 'too-many-pages' });
    const result = await runMcpProbe(probeOptions(p, { timeoutMs: 30000 }));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('tools/list');
    expect(result.failureReason).toBe('tool_limit');
    expect(result.toolCount).toBe(20);
  }, 45000);

  it('rejects more than 10000 tools and keeps the collected count', async () => {
    const p = writeFixtureProject({ scenario: 'too-many-tools' });
    const result = await runMcpProbe(probeOptions(p, { timeoutMs: 30000 }));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('tools/list');
    expect(result.failureReason).toBe('tool_limit');
    expect(result.toolCount).toBe(10001);
    expect(result.schemaTokenEstimate).toBeGreaterThan(0);
  }, 45000);

  it('rejects cumulative tool JSON above 16 MiB and retains metrics', async () => {
    const p = writeFixtureProject({ scenario: 'large-bytes' });
    const result = await runMcpProbe(probeOptions(p, { timeoutMs: 60000 }));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('tools/list');
    expect(result.failureReason).toBe('tool_limit');
    expect(result.toolCount).toBeGreaterThan(0);
    expect(result.schemaTokenEstimate).toBeGreaterThan(0);
  }, 60000);

  it('times out during initialize and classifies timeout', async () => {
    const p = writeFixtureProject({ scenario: 'ok', initDelayMs: 3000 });
    const started = Date.now();
    const result = await runMcpProbe(probeOptions(p, { timeoutMs: 300 }));
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('timeout');
    expect(result.failureStage).toBe('initialize');
    expect(result.failureReason).toBe('timeout');
    expect(result.exitCode).toBeUndefined();
    expect(result.stdoutNonJson).toBe(false);
    expect(result.stdoutBytes).toBe(0);
    expect(result.stdoutClassification).toBe('empty');
    expect(result.stderrPresent).toBe(false);
    expect(result.stderrBytes).toBe(0);
    expect(result.stderrLines).toBe(0);
    expect(result.stderrClassification).toBe('empty');
    expect(result.stderrSummary).toBe('stderr empty');
    expect(result.startupMs).toBeGreaterThanOrEqual(150);
    // Cleanup must not wait for the fixture's full 3s delay.
    expect(elapsed).toBeLessThan(4000);
  }, 15000);

  it('times out during tools/list after a successful init (ok mcp_started retained)', async () => {
    const p = writeFixtureProject({ scenario: 'ok', toolsDelayMs: 4000 });
    const result = await runMcpProbe(probeOptions(p, { timeoutMs: 400 }));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('timeout');
    expect(result.failureStage).toBe('tools/list');
    expect(result.failureReason).toBe('timeout');
    expect(result.stdoutNonJson).toBe(false);
    expect(result.stderrSummary).toBe('stderr empty');
    const events = readTraceLines(p.tracePath);
    const started = events.filter((e) => e.kind === 'mcp_started');
    expect(started).toHaveLength(1);
    expect(started[0].ok).toBe(true);
    expect(events[events.length - 1].kind).toBe('session_end');
    expect(events[events.length - 1].status).toBe('error');
  }, 15000);

  it('classifies ENOENT spawn as spawn_error without leaking the command', async () => {
    const dir = freshDir('enoent');
    const missing = join(workRoot, `missing-bin-${counter}-${Date.now()}`);
    writeJson(join(dir, '.mcp.json'), { mcpServers: { fx: { command: missing, args: [] } } });
    const tracePath = join(dir, 'trace.jsonl');
    const result = await runMcpProbe({ projectDir: dir, serverName: 'fx', env: isoEnv(), traceOutPath: tracePath });
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('spawn_error');
    expect(result.failureStage).toBe('spawn');
    expect(result.failureReason).toBe('spawn_failed');
    expect(result.exitCode).toBeUndefined();
    expect(result.stderrSummary).toBe('stderr empty');
    expect(JSON.stringify(result)).not.toContain(missing);
    const trace = readFileSync(tracePath, 'utf8');
    expect(trace).not.toContain(missing);
    const events = readTraceLines(tracePath);
    const started = events.find((e) => e.kind === 'mcp_started') as Record<string, unknown>;
    expect(started.ok).toBe(false);
    expect(started.failureCode).toBe('spawn_error');
    expect(started.durationMs).toBe(0);
    expect(events[events.length - 1].status).toBe('error');
  }, 15000);

  it('reports a redacted first non-JSON stdout preview without leaking secrets, paths, URLs, or args', async () => {
    const p = writeFixtureProject({ scenario: 'stdout-pollution' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('initialize');
    expect(result.failureReason).toBe('stdout_not_json');
    expect(result.stdoutNonJson).toBe(true);
    expect(result.stdoutBytes).toBeGreaterThan(0);
    expect(result.stdoutClassification).toBe('plain_text');
    expect(result.stdoutPreview).toBeDefined();
    expect(result.stdoutPreviewTruncated).toBe(true);
    expect(result.stdoutPreview).toContain('[REDACTED_URL]');
    expect(result.stdoutPreview).toContain('[REDACTED_PATH]');
    expect(result.stdoutPreview).toContain('[REDACTED_ENV]');
    expect(result.stdoutPreview).toMatch(/api_key=\[REDACT/);
    expect(result.stdoutPreview).not.toContain('pollution_short_secret');
    expect(result.stderrSummary).toBe('stderr empty');

    const trace = readFileSync(p.tracePath, 'utf8');
    const leaked = [
      ...fixtureSecrets(p),
      URL_SECRET,
      p.dir,
      'pollution.invalid',
      'user:pass',
      'pollution_short_secret',
      'STDOUT_POLLUTION_MARKER',
    ];
    expectNoSecretLeak(JSON.stringify(result) + trace, leaked);
    expectNoSecretLeak(result.stdoutPreview ?? '', leaked);
    const lines = trace.trim().split('\n');
    for (const line of lines) {
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(4096);
    }
    expectNoProbeDiagnosticTraceFields(p.tracePath);
    const started = readTraceLines(p.tracePath).find((e) => e.kind === 'mcp_started');
    expect(started).toMatchObject({ kind: 'mcp_started', ok: false, failureCode: 'protocol_error' });
  }, 30000);

  it('redacts camelCase, dot/numeric suffix sensitive keys in live probe diagnostics', async () => {
    const p = writeFixtureProject({ scenario: 'stdout-r2-keys' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    const preview = result.stdoutPreview ?? '';
    for (const leaked of ['openai_camel_secret', 'access_camel_secret', 'db_camel_secret', 'hunter2']) {
      expect(preview).not.toContain(leaked);
    }
    expect(preview).toContain('openaiApiKey=[REDACTED]');
    expect(preview).toContain('myAccessToken=[REDACTED]');
    expect(preview).toContain('dbPassword=[REDACTED]');
    expect(preview).toContain('password.raw=[REDACTED]');
    expect(preview).toContain('secret123=[REDACTED]');
    expectNoSecretLeak(JSON.stringify(result) + readFileSync(p.tracePath, 'utf8'), fixtureSecrets(p));
    expectNoProbeDiagnosticTraceFields(p.tracePath);
  }, 30000);

  it('redacts full sensitive env values containing whitespace and punctuation', async () => {
    const variants = ['alpha beta', 'alpha,beta', 'alpha;beta', 'alpha}beta', 'alpha]beta', 'alpha"beta', 'alpha  beta\nline'];
    for (const [index, value] of variants.entries()) {
      const p = writeFixtureProject({
        scenario: 'stdout-r2-env',
        extraEnv: { DB_PASSWORD: value, MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta', CUSTOM_VAR: 'secretvalue' },
      });
      const result = await runMcpProbe(probeOptions(p));
      expect(result.ok, `variant ${index}`).toBe(false);
      const preview = result.stdoutPreview ?? '';
      expect(preview, `variant ${index}`).not.toContain('alpha');
      expect(preview, `variant ${index}`).not.toContain('beta');
      expect(preview, `variant ${index}`).not.toContain('line');
      expect(preview, `variant ${index}`).toContain('DB_PASSWORD=[REDACTED_ENV]');
      expect(preview, `variant ${index}`).toContain('[REDACTED_ENV]');
      expectNoSecretLeak(preview, ['alpha', 'beta', 'secretvalue', 'more', 'tail']);
      expectNoProbeDiagnosticTraceFields(p.tracePath);
    }
  }, 60000);

  it('redacts sensitive env values followed by = or : suffixes in live probe diagnostics', async () => {
    const envs = [
      { DB_PASSWORD: 'secretvalue', MY_API_KEY: 'secretvalue', OPENAI_API_KEY: 'secretvalue', CUSTOM_VAR: 'secretvalue' },
      { DB_PASSWORD: 'secretvalue=more', MY_API_KEY: 'secretvalue=more', OPENAI_API_KEY: 'secretvalue=more', CUSTOM_VAR: 'secretvalue=more' },
      { DB_PASSWORD: 'secretvalue:tail', MY_API_KEY: 'secretvalue:tail', OPENAI_API_KEY: 'secretvalue:tail', CUSTOM_VAR: 'secretvalue:tail' },
    ];
    for (const extraEnv of envs) {
      const p = writeFixtureProject({ scenario: 'stdout-r2-env', extraEnv });
      const result = await runMcpProbe(probeOptions(p));
      expect(result.ok, JSON.stringify(extraEnv)).toBe(false);
      const preview = result.stdoutPreview ?? '';
      expect(preview, JSON.stringify(extraEnv)).not.toContain('secretvalue');
      expect(preview, JSON.stringify(extraEnv)).not.toContain('more');
      expect(preview, JSON.stringify(extraEnv)).not.toContain('tail');
      expect(preview, JSON.stringify(extraEnv)).toContain('CUSTOM_VAR=');
      expect(preview, JSON.stringify(extraEnv)).toContain('[REDACTED_ENV]');
      expect(preview, JSON.stringify(extraEnv)).toContain('DB_PASSWORD=[REDACTED_ENV]');
      expectNoProbeDiagnosticTraceFields(p.tracePath);
    }
  }, 60000);

  it('keeps file names, long identifiers, and non-sensitive query parameters readable in live probe diagnostics', async () => {
    const p = writeFixtureProject({ scenario: 'stdout-r2-readable' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.stdoutPreview).toBe(
      'package.json server.js index.html processRequestHandler mcp_server_diagnostics supercalifragilisticexpialidocious token=[REDACTED]&foo=bar'
    );
    expectNoProbeDiagnosticTraceFields(p.tracePath);
  }, 30000);

  it('redacts escaped JSON secrets and bare placeholder keys in live probe diagnostics', async () => {
    const p = writeFixtureProject({ scenario: 'stdout-r2-edge' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    const preview = result.stdoutPreview ?? '';
    for (const leaked of ['escaped_secret', 'bare_placeholder_secret', 'quoted_placeholder_secret']) {
      expect(preview).not.toContain(leaked);
    }
    expect(preview).toContain('{\\"token\\":\\"[REDACTED]\\"}');
    expect(preview).toContain('[REDACTED]=[REDACTED]');
    expect(preview).toContain('"[REDACTED]": "[REDACTED]"');
    expectNoProbeDiagnosticTraceFields(p.tracePath);
  }, 30000);

  it('classifies protocol version mismatch during initialize', async () => {
    const p = writeFixtureProject({ scenario: 'version-mismatch' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('initialize');
    expect(result.failureReason).toBe('version_mismatch');
    expect(result.stdoutNonJson).toBe(false);
    expect(result.stderrSummary).toBe('stderr empty');
  }, 30000);

  it('reports a startup crash exit code and a fixed stderr summary without raw stderr', async () => {
    const p = writeFixtureProject({ scenario: 'startup-crash' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('initialize');
    expect(result.failureReason).toBe('early_exit');
    expect(result.exitCode).toBe(7);
    expect(result.stdoutNonJson).toBe(false);
    expect(result.stdoutClassification).toBe('empty');
    expect(result.stderrPresent).toBe(true);
    expect(result.stderrBytes).toBeGreaterThan(0);
    expect(result.stderrLines).toBe(8);
    expect(result.stderrClassification).toBe('stack_trace');
    expect(result.stderrSummary).toContain(
      'stderr non-empty: classification=stack_trace lines=8 bytes='
    );
    expect(result.stderrSummary).toContain('raw content omitted for privacy');

    const trace = readFileSync(p.tracePath, 'utf8');
    const leaked = [
      ...fixtureSecrets(p),
      p.dir,
      'crash.invalid',
      'user:pass',
      'CRASHSECRET',
      'crash_short_secret',
      'fixture startup crash',
    ];
    expectNoSecretLeak(JSON.stringify(result) + trace, leaked);
  }, 30000);

  it('classifies non-stack stderr failure summaries without exposing raw stderr', async () => {
    const p = writeFixtureProject({ scenario: 'stderr-error' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('initialize');
    expect(result.failureReason).toBe('handshake_error');
    expect(result.stderrPresent).toBe(true);
    expect(result.stderrLines).toBe(1);
    expect(result.stderrClassification).toBe('error');
    expect(result.stderrSummary).toContain('classification=error lines=1');
    expect(result.stderrSummary).toContain('raw content omitted for privacy');
    const trace = readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(JSON.stringify(result) + trace, [
      ...fixtureSecrets(p),
      'err.invalid',
      'user:pass',
      'crash_short_secret',
    ]);
  }, 30000);

  it.each([
    ['init-error', 'init-error', 'initialize', 'handshake_error'],
    ['init-bad-result', 'init-bad-result', 'initialize', 'invalid_response'],
    ['init-bad-version', 'init-bad-version', 'initialize', 'version_mismatch'],
    ['early-exit', 'early-exit', 'tools/list', 'early_exit'],
    ['garbage-frame', 'garbage-frame', 'initialize', 'stdout_not_json'],
  ])(
    'classifies %s as protocol_error (%s)',
    async (_label, scenario, expectedStage, expectedReason) => {
      const p = writeFixtureProject({ scenario });
      const result = await runMcpProbe(probeOptions(p));
      expect(result.ok).toBe(false);
      expect(result.failureCode).toBe('protocol_error');
      expect(result.failureStage).toBe(expectedStage);
      expect(result.failureReason).toBe(expectedReason);
      if (scenario === 'garbage-frame') {
        expect(result.stdoutNonJson).toBe(true);
        expect(result.stdoutBytes).toBeGreaterThan(0);
        expect(result.stdoutPreview).toContain('this is not valid json');
      }
      if (scenario === 'early-exit') {
        expect(result.exitCode).toBe(0);
      }
    },
    30000
  );

  it('accepts a missing protocolVersion on initialize result', async () => {
    const p = writeFixtureProject({ scenario: 'init-no-version' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(true);
    expect(result.toolCount).toBe(3);
  }, 30000);

  it('answers server ping and unknown-method requests', async () => {
    const p = writeFixtureProject({ scenario: 'ping-request' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(true);
    const status = await readStatusWhen(p.statusFile, (s) => s.ping === true && s.unknown === true);
    expect(status.ping).toBe(true);
    expect(status.unknown).toBe(true);
  }, 30000);

  it('drains and discards a noisy stderr stream including the secret marker', async () => {
    const p = writeFixtureProject({ scenario: 'stderr-spam' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(true);
    expect(result.toolCount).toBe(3);
    const trace = readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(JSON.stringify(result) + trace, [ENV_SECRET, p.uniqueEnvSecret, ARG_SECRET]);
    // The marker string must never reach the trace.
    expect(trace).not.toContain('STDERR_LEAK_MARKER');
  }, 30000);

  it('reaps the detached process group including a SIGTERM-resistant grandchild', async () => {
    const p = writeFixtureProject({ scenario: 'orphan-grandchild' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(true);

    await waitForFile(p.pidFile);
    const grandchildPid = Number.parseInt(readFileSync(p.pidFile, 'utf8').trim(), 10);
    expect(Number.isFinite(grandchildPid)).toBe(true);
    await waitForPidDeath(grandchildPid);

    // The direct fixture child is also reaped.
    const status = JSON.parse(readFileSync(p.statusFile, 'utf8')) as { pid?: number };
    if (typeof status.pid === 'number') {
      await waitForPidDeath(status.pid);
    }
  }, 30000);

  it('captures and redacts no-newline HTML stdout on early exit', async () => {
    const p = writeFixtureProject({ scenario: 'early-exit-no-newline-html' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('initialize');
    expect(result.failureReason).toBe('early_exit');
    expect(result.exitCode).toBe(5);
    expect(result.stdoutBytes).toBeGreaterThan(0);
    expect(result.stdoutNonJson).toBe(true);
    expect(result.stdoutClassification).toBe('html');
    expect(result.stdoutPreview).toBeDefined();
    expect(Array.from(result.stdoutPreview ?? '').length).toBeLessThanOrEqual(160);
    expect(result.stdoutPreviewTruncated).toBe(true);
    expect(result.stdoutPreview).toContain('[REDACTED_URL]');
    expect(result.stdoutPreview).toMatch(/api_key=\[REDACT/);
    expectNoProbeDiagnosticTraceFields(p.tracePath);
    const dumped = JSON.stringify(result) + readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(dumped, [
      ...fixtureSecrets(p),
      URL_SECRET,
      p.dir,
      'pollution.invalid',
      'user:pass',
      'pollution_short_secret',
    ]);
  }, 30000);

  it('captures and redacts no-newline JSON stdout on early exit', async () => {
    const p = writeFixtureProject({ scenario: 'early-exit-no-newline-json' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureReason).toBe('early_exit');
    expect(result.exitCode).toBe(5);
    expect(result.stdoutNonJson).toBe(true);
    expect(result.stdoutClassification).toBe('json_like');
    expect(result.stdoutPreview).toBeDefined();
    expect(Array.from(result.stdoutPreview ?? '').length).toBeLessThanOrEqual(160);
    expectNoProbeDiagnosticTraceFields(p.tracePath);
    const dumped = JSON.stringify(result) + readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(dumped, [
      ...fixtureSecrets(p),
      URL_SECRET,
      p.dir,
      'pollution.invalid',
      'user:pass',
      'pollution_short_secret',
    ]);
  }, 30000);

  it('captures and redacts no-newline JSON stdout on timeout', async () => {
    const p = writeFixtureProject({ scenario: 'timeout-no-newline-json' });
    const result = await runMcpProbe(probeOptions(p, { timeoutMs: 300 }));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('timeout');
    expect(result.failureReason).toBe('timeout');
    expect(result.stdoutBytes).toBeGreaterThan(0);
    expect(result.stdoutNonJson).toBe(true);
    expect(result.stdoutClassification).toBe('json_like');
    expect(result.stdoutPreview).toContain('{"jsonrpc":"2.0"');
    expect(Array.from(result.stdoutPreview ?? '').length).toBeLessThanOrEqual(160);
    expectNoProbeDiagnosticTraceFields(p.tracePath);
  }, 30000);

  it('captures and redacts no-newline plain stdout on timeout', async () => {
    const p = writeFixtureProject({ scenario: 'timeout-no-newline-plain' });
    const result = await runMcpProbe(probeOptions(p, { timeoutMs: 300 }));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('timeout');
    expect(result.failureReason).toBe('timeout');
    expect(result.stdoutNonJson).toBe(true);
    expect(result.stdoutClassification).toBe('plain_text');
    expect(result.stdoutPreview).toBeDefined();
    expect(result.stdoutPreviewTruncated).toBe(true);
    expect(Array.from(result.stdoutPreview ?? '').length).toBeLessThanOrEqual(160);
    expectNoProbeDiagnosticTraceFields(p.tracePath);
    const dumped = JSON.stringify(result) + readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(dumped, [
      ...fixtureSecrets(p),
      URL_SECRET,
      p.dir,
      'pollution.invalid',
      'user:pass',
      'pollution_short_secret',
    ]);
  }, 30000);

  it('treats whitespace/CR-only stdout as empty and does not leak it', async () => {
    const p = writeFixtureProject({ scenario: 'whitespace-cr' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe('early_exit');
    expect(result.exitCode).toBe(4);
    expect(result.stdoutBytes).toBeGreaterThan(0);
    expect(result.stdoutClassification).toBe('empty');
    expect(result.stdoutNonJson).toBe(false);
    expect(result.stdoutPreview).toBeUndefined();
  }, 30000);

  it('does not assert json_like for undecoded non-raw stdout bytes', async () => {
    const p = writeFixtureProject({ scenario: 'blank-lines' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe('early_exit');
    expect(result.exitCode).toBe(3);
    expect(result.stdoutBytes).toBeGreaterThan(0);
    expect(result.stdoutClassification).toBe('unknown');
    expect(result.stdoutNonJson).toBe(false);
    expect(result.stdoutPreview).toBeUndefined();
  }, 30000);

  it('retains stdout diagnostics, stderr summary, and exitCode for pollution followed by crash', async () => {
    const p = writeFixtureProject({ scenario: 'stdout-pollution-crash' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureReason).toBe('stdout_not_json');
    expect(result.exitCode).toBe(7);
    expect(result.stdoutNonJson).toBe(true);
    expect(result.stdoutClassification).toBe('plain_text');
    expect(result.stdoutPreview).toBeDefined();
    expect(result.stdoutPreviewTruncated).toBe(true);
    expect(result.stderrPresent).toBe(true);
    expect(result.stderrClassification).toBe('stack_trace');
    expect(result.stderrSummary).toContain('classification=stack_trace');
    expect(result.stderrSummary).toContain('raw content omitted for privacy');
    expectNoProbeDiagnosticTraceFields(p.tracePath);
    const dumped = JSON.stringify(result) + readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(dumped, [
      ...fixtureSecrets(p),
      URL_SECRET,
      p.dir,
      'pollution.invalid',
      'crash.invalid',
      'user:pass',
      'pollution_short_secret',
      'crash_short_secret',
      'CRASHSECRET',
      'fixture startup crash',
    ]);
  }, 30000);

  it.each([
    ['stderr-ansi-error', 'error'],
    ['stderr-ansi-warning', 'warning'],
    ['stderr-ansi-usage', 'usage'],
  ])('classifies ANSI-colored stderr (%s -> %s)', async (scenario, expected) => {
    const p = writeFixtureProject({ scenario });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe('handshake_error');
    expect(result.stderrPresent).toBe(true);
    expect(result.stderrLines).toBe(1);
    expect(result.stderrClassification).toBe(expected);
    expect(result.stderrSummary).toContain(`classification=${expected} lines=1`);
    expect(result.stderrSummary).toContain('raw content omitted for privacy');
    const trace = readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(JSON.stringify(result) + trace, [
      ...fixtureSecrets(p),
      'colored failure',
      'colored warning',
    ]);
  }, 30000);

  it('removes OSC/C1/bidi/BOM controls before classification and preview truncation', async () => {
    const p = writeFixtureProject({ scenario: 'stdout-control-noise' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe('stdout_not_json');
    expect(result.stdoutClassification).toBe('log');
    expect(result.stdoutPreview).toBeDefined();
    expect(Array.from(result.stdoutPreview ?? '').length).toBeLessThanOrEqual(160);
    const previewText = result.stdoutPreview ?? '';
    expect(previewText).not.toContain(p.uniqueEnvSecret);
    expect(previewText).not.toContain('\x1b');
    expect(previewText).not.toContain('\u202e');
    expect(previewText).not.toContain('\ufeff');
    expect(previewText).not.toContain('\x9b');
    expect(previewText).toContain('[REDACTED_URL]');
    expectNoProbeDiagnosticTraceFields(p.tracePath);
    const dumped = JSON.stringify(result) + readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(dumped, [
      ...fixtureSecrets(p),
      URL_SECRET,
      p.dir,
      'pollution.invalid',
      'user:pass',
      'pollution_short_secret',
    ]);
  }, 30000);
});

describe('runMcpProbe — trace lifecycle and leakage', () => {
  it('writes session_start → mcp_started(ok) → session_end(ok), never mcp_called', async () => {
    const p = writeFixtureProject({ scenario: 'ok' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(true);

    const events = readTraceLines(p.tracePath);
    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe('session_start');
    expect(kinds).toContain('mcp_started');
    expect(kinds[kinds.length - 1]).toBe('session_end');
    expect(kinds).not.toContain('mcp_called');

    const sessionId = events[0].sessionId;
    for (const e of events) {
      expect(e.schemaVersion).toBe(1);
      expect(typeof e.eventId).toBe('string');
      expect(e.sessionId).toBe(sessionId);
      expect(typeof e.sequence).toBe('number');
    }

    const started = events.find((e) => e.kind === 'mcp_started') as Record<string, unknown>;
    expect(started.ok).toBe(true);
    expect(typeof started.durationMs).toBe('number');
    expect(started.mcpServerId).toMatch(/^[0-9a-f]{12}$/);
    // serverRef binds to the same server id.
    expect(shortHash('mcp:' + String(started.mcpServerId))).toBe(result.serverRef);

    const end = events[events.length - 1];
    expect(end.status).toBe('ok');

    const trace = readFileSync(p.tracePath, 'utf8');
    expectNoSecretLeak(trace, fixtureSecrets(p));
  }, 30000);

  it('writes exactly one failed mcp_started for a garbage-frame init failure', async () => {
    const p = writeFixtureProject({ scenario: 'garbage-frame' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    const events = readTraceLines(p.tracePath);
    const started = events.filter((e) => e.kind === 'mcp_started');
    expect(started).toHaveLength(1);
    expect(started[0].ok).toBe(false);
    expect(started[0].failureCode).toBe('protocol_error');
    expect(events.filter((e) => e.kind === 'mcp_called')).toHaveLength(0);
  }, 30000);

  it('records a successful init mcp_started then session_end(error) for post-init framing corruption', async () => {
    const p = writeFixtureProject({ scenario: 'garbage-midstream' });
    const result = await runMcpProbe(probeOptions(p));
    expect(result.ok).toBe(false);
    expect(result.failureCode).toBe('protocol_error');
    expect(result.failureStage).toBe('tools/list');
    expect(result.failureReason).toBe('stdout_not_json');
    expect(result.stdoutNonJson).toBe(true);
    const events = readTraceLines(p.tracePath);
    const started = events.filter((e) => e.kind === 'mcp_started');
    expect(started).toHaveLength(1);
    expect(started[0].ok).toBe(true);
    expect(events[events.length - 1].kind).toBe('session_end');
    expect(events[events.length - 1].status).toBe('error');
  }, 30000);
});

describe('runMcpProbe — validation, selection, transport', () => {
  it('rejects blank/whitespace serverName with ADAPTER_INVALID_ARGUMENT', async () => {
    const p = writeFixtureProject();
    for (const name of ['', '   ', '\t']) {
      await expect(runMcpProbe(probeOptions(p, { serverName: name }))).rejects.toMatchObject({
        name: 'AdapterError',
        code: 'ADAPTER_INVALID_ARGUMENT',
      });
    }
  });

  it('rejects out-of-range / non-finite / wrong-type timeoutMs', async () => {
    const p = writeFixtureProject();
    for (const timeoutMs of [50, 60001, Number.NaN, Number.POSITIVE_INFINITY, '1000' as unknown as number]) {
      await expect(runMcpProbe(probeOptions(p, { timeoutMs }))).rejects.toMatchObject({
        code: 'ADAPTER_INVALID_ARGUMENT',
      });
    }
  });

  it('rejects an unsupported framing mode', async () => {
    const p = writeFixtureProject();
    await expect(
      runMcpProbe(probeOptions(p, { framing: 'http' as unknown as 'ndjson' }))
    ).rejects.toMatchObject({ code: 'ADAPTER_INVALID_ARGUMENT' });
  });

  it('throws MCP_SERVER_NOT_FOUND and writes no trace', async () => {
    const p = writeFixtureProject();
    await expect(
      runMcpProbe(probeOptions(p, { serverName: 'definitely-missing' }))
    ).rejects.toMatchObject({ code: 'MCP_SERVER_NOT_FOUND' });
    expect(existsSync(p.tracePath)).toBe(false);
  });

  it('rejects an HTTP/SSE transport with MCP_PROBE_UNSUPPORTED_TRANSPORT and no trace/spawn', async () => {
    const dir = freshDir('sse');
    const sseUrl = `https://mcp.example.invalid/sse?token=${URL_SECRET}`;
    writeJson(join(dir, '.mcp.json'), { mcpServers: { fx: { url: sseUrl } } });
    const tracePath = join(dir, 'sse-trace.jsonl');

    const err = await runMcpProbe({
      projectDir: dir,
      serverName: 'fx',
      env: isoEnv(),
      traceOutPath: tracePath,
    }).then(
      () => null,
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('MCP_PROBE_UNSUPPORTED_TRANSPORT');
    expect((err as AdapterError).diagnosticCode).toBe('unsupported_transport');
    expect((err as AdapterError).details).toEqual({ transport: 'sse' });
    const message = (err as Error).message + (err as Error).stack;
    expect(message).not.toContain(URL_SECRET);
    expect(message).not.toContain('mcp.example.invalid');
    expect(existsSync(tracePath)).toBe(false);
  });

  it('reports http transport as unsupported_transport without leaking its URL', async () => {
    const dir = freshDir('http');
    const httpUrl = `https://mcp-http.example.invalid/mcp?token=${URL_SECRET}`;
    writeJson(join(dir, '.mcp.json'), {
      mcpServers: { fx: { type: 'http', url: httpUrl } },
    });
    const tracePath = join(dir, 'http-trace.jsonl');
    const err = await runMcpProbe({
      projectDir: dir,
      serverName: 'fx',
      env: isoEnv(),
      traceOutPath: tracePath,
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('MCP_PROBE_UNSUPPORTED_TRANSPORT');
    expect((err as AdapterError).diagnosticCode).toBe('unsupported_transport');
    expect((err as AdapterError).details).toEqual({ transport: 'http' });
    const message = (err as Error).message + (err as Error).stack;
    expect(message).not.toContain(URL_SECRET);
    expect(message).not.toContain('mcp-http.example.invalid');
    expect(existsSync(tracePath)).toBe(false);
  });

  it('is ambiguous when project and global define the same server name', async () => {
    // Global ~/.claude.json top-level entry (isolated HOME).
    const globalCfg = join(isoHome, '.claude.json');
    writeJson(globalCfg, {
      mcpServers: {
        dup: {
          command: NODE,
          args: [FIXTURE],
          env: { MCP_PROBE_FIXTURE_SCENARIO: 'ok' },
        },
      },
    });

    const p = writeFixtureProject({ serverName: 'dup' });
    await expect(runMcpProbe(probeOptions(p))).rejects.toMatchObject({
      code: 'MCP_SERVER_AMBIGUOUS',
    });

    // Scope filter resolves uniquely to the project record and probes it.
    const projectResult = await runMcpProbe(probeOptions(p, { scope: 'project' }));
    expect(projectResult.ok).toBe(true);
    expect(projectResult.toolCount).toBe(3);

    // Global scope resolves the global entry.
    const globalResult = await runMcpProbe(
      probeOptions(p, { scope: 'global', traceOutPath: join(p.dir, 'global-trace.jsonl') })
    );
    expect(globalResult.ok).toBe(true);
    expect(globalResult.toolCount).toBe(3);
  }, 30000);
});

describe('runMcpProbe — TraceWriter failure priority', () => {
  it('propagates TraceWriterError from ensureSessionStart before spawn', async () => {
    const p = writeFixtureProject({ scenario: 'ok' });
    const spy = vi
      .spyOn(TraceWriter.prototype, 'ensureSessionStart')
      .mockImplementationOnce(() => {
        throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
      });

    const err = await runMcpProbe(probeOptions(p)).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TraceWriterError);
    expect((err as TraceWriterError).code).toBe('TRACE_WRITER_IO_ERROR');
    expect(spy).toHaveBeenCalledTimes(1);
    // No child was spawned.
    expect(existsSync(p.statusFile)).toBe(false);
    // The rejection is an error, not a result payload (no --json result).
    expect(err).not.toHaveProperty('toolCount');
  }, 15000);

  it('wraps an unwritable trace path as TraceWriterError and spawns nothing', async () => {
    const p = writeFixtureProject({ scenario: 'ok' });
    const blocker = join(p.dir, 'not-a-directory');
    writeFileSync(blocker, 'i am a file');
    const badTrace = join(blocker, 'nested', 'trace.jsonl');

    const err = await runMcpProbe(probeOptions(p, { traceOutPath: badTrace })).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TraceWriterError);
    expect(existsSync(p.statusFile)).toBe(false);
  }, 15000);

  it('propagates a spawn-failure event write error after retaining the session_start prefix', async () => {
    const dir = freshDir('spawnfail-tw');
    const missing = join(workRoot, `missing-tw-${counter}-${Date.now()}`);
    writeJson(join(dir, '.mcp.json'), { mcpServers: { fx: { command: missing, args: [] } } });
    const tracePath = join(dir, 'trace.jsonl');
    const appendSpy = vi
      .spyOn(TraceWriter.prototype, 'append')
      .mockImplementationOnce(() => {
        throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
      });

    const err = await runMcpProbe({ projectDir: dir, serverName: 'fx', env: isoEnv(), traceOutPath: tracePath }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TraceWriterError);
    expect((err as TraceWriterError).code).toBe('TRACE_WRITER_IO_ERROR');
    expect(appendSpy).toHaveBeenCalledTimes(1);
    const attempted = appendSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(attempted.kind).toBe('mcp_started');
    expect(attempted.failureCode).toBe('spawn_error');

    // Legal committed prefix remains.
    const events = readTraceLines(tracePath);
    expect(events[0]?.kind).toBe('session_start');
    expect(JSON.stringify(err)).not.toContain(missing);
  }, 15000);

  it('propagates an initialize-failure event write error', async () => {
    const p = writeFixtureProject({ scenario: 'init-error' });
    const appendSpy = vi
      .spyOn(TraceWriter.prototype, 'append')
      .mockImplementationOnce(() => {
        throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
      });

    const err = await runMcpProbe(probeOptions(p)).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TraceWriterError);
    expect((err as TraceWriterError).code).toBe('TRACE_WRITER_IO_ERROR');
    const attempted = appendSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(attempted.kind).toBe('mcp_started');
    expect(attempted.ok).toBe(false);
    expect(attempted.failureCode).toBe('protocol_error');
    expect(readTraceLines(p.tracePath)[0]?.kind).toBe('session_start');
  }, 15000);

  it('propagates a post-init mcp_started(ok) write error after reaping the child', async () => {
    const p = writeFixtureProject({ scenario: 'ok' });
    const appendSpy = vi
      .spyOn(TraceWriter.prototype, 'append')
      .mockImplementationOnce(() => {
        throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
      });

    const err = await runMcpProbe(probeOptions(p)).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TraceWriterError);
    expect((err as TraceWriterError).code).toBe('TRACE_WRITER_IO_ERROR');
    const attempted = appendSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(attempted.kind).toBe('mcp_started');
    expect(attempted.ok).toBe(true);

    // The child must have been reaped before the error surfaced.
    const status = await readStatusWhen(p.statusFile, (s) => typeof s.pid === 'number');
    await waitForPidDeath(Number(status.pid));
    expect(readTraceLines(p.tracePath)[0]?.kind).toBe('session_start');
  }, 15000);

  it('propagates a success-path session_end close error with prefix retained', async () => {
    const p = writeFixtureProject({ scenario: 'ok' });
    vi.spyOn(TraceWriter.prototype, 'close').mockImplementationOnce(() => {
      throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
    });

    const err = await runMcpProbe(probeOptions(p)).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TraceWriterError);
    expect((err as TraceWriterError).code).toBe('TRACE_WRITER_IO_ERROR');

    const kinds = readTraceLines(p.tracePath).map((e) => e.kind);
    expect(kinds).toEqual(['session_start', 'mcp_started']);
  }, 15000);
});

describe('readMcpServerLaunchSpec — config reconstruction', () => {
  function inventory(over: Partial<RigInventory> = {}): RigInventory {
    return {
      schemaVersion: '1.0',
      mode: 'full',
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
      ...over,
    } as unknown as RigInventory;
  }

  function server(over: Partial<McpServerRecord> & Pick<McpServerRecord, 'name' | 'sourceFile' | 'agent'>): McpServerRecord {
    return {
      id: '0123456789ab',
      scope: 'project',
      transport: 'stdio',
      enabled: true,
      commandDisplay: null,
      argsCount: 0,
      urlOriginPath: null,
      configHash: '',
      estimatedTokens: 0,
      ...over,
    } as unknown as McpServerRecord;
  }

  function expectUnreadable(fn: () => unknown): void {
    try {
      fn();
      throw new Error('expected MCP_PROBE_CONFIG_UNREADABLE');
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).code).toBe('MCP_PROBE_CONFIG_UNREADABLE');
    }
  }

  it('reads JSON mcpServers, filters env to own strings, and resolves cwd relative to config', () => {
    const dir = freshDir('launch-json');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeJson(join(dir, '.mcp.json'), {
      mcpServers: {
        srv: {
          command: NODE,
          args: ['a', 'b'],
          env: { KEEP: 'v', NUM: 1, NULLV: null, NESTED: { x: 1 } },
          cwd: 'sub',
        },
      },
    });
    const inv = inventory({ projectRoot: dir, homeDir: isoHome });
    const rec = server({
      name: 'srv',
      sourceFile: '.mcp.json',
      agent: 'claude',
      configHash: stdioHash(NODE, ['a', 'b']),
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(spec.command).toBe(NODE);
    expect(spec.args).toEqual(['a', 'b']);
    expect(spec.env).toEqual({ KEEP: 'v' });
    expect(spec.cwd).toBe(realpathSync(join(dir, 'sub')));
  });

  it('reads codex config.toml via CODEX_HOME and recovers env/cwd', () => {
    const home = freshDir('codex-home');
    const codexHome = join(home, 'codex');
    mkdirSync(codexHome, { recursive: true });
    const cfg = join(codexHome, 'config.toml');
    writeFileSync(
      cfg,
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        'args = ["--one", "two"]',
        'cwd = "work"',
        '',
        '[mcp_servers.srv.env]',
        'TOML_K = "toml-v"',
        '',
      ].join('\n'),
      'utf8'
    );
    mkdirSync(join(codexHome, 'work'), { recursive: true });
    const env = { ...isoEnv(), CODEX_HOME: codexHome };
    const inv = inventory({ projectRoot: null, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: realpathSync(cfg),
      agent: 'codex',
      scope: 'global',
      configHash: stdioHash(NODE, ['--one', 'two']),
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env });
    expect(spec.command).toBe(NODE);
    expect(spec.args).toEqual(['--one', 'two']);
    expect(spec.env).toEqual({ TOML_K: 'toml-v' });
    expect(spec.cwd).toBe(realpathSync(join(codexHome, 'work')));
  });

  it('trims the first newline in triple-quoted multiline command/args and matches scanner configHash', () => {
    const dir = freshDir('codex-triple');
    const codexHome = join(dir, 'codex');
    mkdirSync(codexHome, { recursive: true });
    const cfg = join(codexHome, 'config.toml');
    writeFileSync(
      cfg,
      [
        '[mcp_servers.srv]',
        'command = """',
        `${NODE}"""`,
        'args = [',
        '  """',
        `${FIXTURE}""",`,
        "  '''",
        `--triple-single''',`,
        ']',
        '',
        '[mcp_servers.srv.env]',
        'TOML_K = "toml-v"',
        '',
        '[mcp_servers.srv-single]',
        "command = '''",
        `${NODE}'''`,
        "args = ['--single-quoted']",
        '',
      ].join('\n'),
      'utf8'
    );
    const env = { ...isoEnv(), CODEX_HOME: codexHome };
    const ctx = createAdapterContext({ projectDir: dir, env });
    const { server: rec } = resolveMcpServerForLaunch(ctx.fullInventory, 'srv', {
      agent: 'codex',
      scope: 'global',
    });
    expect(rec.configHash).toBe(stdioHash(NODE, [FIXTURE, '--triple-single']));
    const spec = readMcpServerLaunchSpec(ctx.fullInventory, rec, { env });
    expect(spec.command).toBe(NODE);
    expect(spec.args).toEqual([FIXTURE, '--triple-single']);
    expect(spec.env).toEqual({ TOML_K: 'toml-v' });

    const { server: recSingle } = resolveMcpServerForLaunch(ctx.fullInventory, 'srv-single', {
      agent: 'codex',
      scope: 'global',
    });
    expect(recSingle.configHash).toBe(stdioHash(NODE, ['--single-quoted']));
    const specSingle = readMcpServerLaunchSpec(ctx.fullInventory, recSingle, { env });
    expect(specSingle.command).toBe(NODE);
    expect(specSingle.args).toEqual(['--single-quoted']);
  });

  it('probes a codex TOML server with triple-quoted multiline command and args', async () => {
    const dir = freshDir('probe-codex-triple');
    const codexHome = join(dir, 'codex');
    mkdirSync(codexHome, { recursive: true });
    const cfg = join(codexHome, 'config.toml');
    const { env: fixtureEnvVars } = fixtureEnv(dir);
    writeFileSync(
      cfg,
      [
        '[mcp_servers.srv]',
        'command = """',
        `${NODE}"""`,
        'args = [',
        '  """',
        `${FIXTURE}""",`,
        "  '''",
        `--triple-single''',`,
        ']',
        '',
        '[mcp_servers.srv.env]',
        ...Object.entries(fixtureEnvVars).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
        '',
      ].join('\n'),
      'utf8'
    );
    const tracePath = join(dir, 'trace.jsonl');
    const result = await runMcpProbe({
      projectDir: dir,
      serverName: 'srv',
      env: { ...isoEnv(), CODEX_HOME: codexHome },
      scope: 'global',
      traceOutPath: tracePath,
    });
    expect(result.ok).toBe(true);
    expect(result.toolCount).toBe(3);
    const trace = readTraceLines(tracePath);
    expect(trace[0]?.kind).toBe('session_start');
    expect(trace.some((e) => e.kind === 'mcp_started' && e.ok === true)).toBe(true);
  }, 30000);

  it('infers and reads claude settings.json under CLAUDE_CONFIG_DIR', () => {
    const cfgDir = freshDir('claude-cfg');
    const cfg = join(cfgDir, 'settings.json');
    writeJson(cfg, { mcpServers: { srv: { command: NODE, args: [] } } });
    const env = { ...isoEnv(), CLAUDE_CONFIG_DIR: cfgDir };
    const inv = inventory({ projectRoot: null, homeDir: isoHome });
    const rec = server({
      name: 'srv',
      sourceFile: realpathSync(cfg),
      agent: 'claude',
      scope: 'global',
      configHash: stdioHash(NODE, []),
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env });
    expect(spec.command).toBe(NODE);
  });

  it('reads claude ~/.claude.json top-level mcpServers via ~ rebuild', () => {
    const home = freshDir('claude-global-home');
    writeJson(join(home, '.claude.json'), { mcpServers: { srv: { command: NODE, args: ['x'] } } });
    const inv = inventory({ projectRoot: null, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/.claude.json',
      agent: 'claude',
      scope: 'global',
      configHash: stdioHash(NODE, ['x']),
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(spec.command).toBe(NODE);
    expect(spec.args).toEqual(['x']);
  });

  it('reads opencode opencode.json with array command split into cmd+args', () => {
    const home = freshDir('opencode-home');
    writeJson(join(home, 'opencode.json'), {
      mcp: { srv: { command: [NODE, '--serve', '--port', '1'] } },
    });
    const inv = inventory({ projectRoot: null, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/opencode.json',
      agent: 'opencode',
      scope: 'global',
      configHash: stdioHash(NODE, ['--serve', '--port', '1']),
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(spec.command).toBe(NODE);
    expect(spec.args).toEqual(['--serve', '--port', '1']);
  });

  it('reads copilot mcp.json via the vscode servers map', () => {
    const home = freshDir('copilot-home');
    writeJson(join(home, 'mcp.json'), { servers: { srv: { command: NODE, args: ['v'] } } });
    const inv = inventory({ projectRoot: null, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/mcp.json',
      agent: 'copilot',
      scope: 'global',
      configHash: stdioHash(NODE, ['v']),
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(spec.args).toEqual(['v']);
  });

  it('falls back to the generic json mcpServers format', () => {
    const home = freshDir('generic-home');
    writeJson(join(home, 'mcp.json'), { mcpServers: { srv: { command: NODE, args: [] } } });
    const inv = inventory({ projectRoot: null, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/mcp.json',
      agent: 'cursor',
      scope: 'global',
      configHash: stdioHash(NODE, []),
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(spec.command).toBe(NODE);
  });

  it('selects the unique hash-consistent claude project key across raw and realpath keys', () => {
    const realDir = freshDir('projkey-real');
    const linkPath = join(workRoot, `projkey-link-${counter}`);
    symlinkSync(realDir, linkPath);
    const home = freshDir('projkey-home');

    const good = { command: NODE, args: ['good'] };
    const bad = { command: NODE, args: ['different'] };
    writeJson(join(home, '.claude.json'), {
      projects: {
        [linkPath]: { mcpServers: { srv: good } },
        [realDir]: { mcpServers: { srv: bad } },
      },
    });

    const goodHash = stdioHash(NODE, ['good']);
    const inv = inventory({ projectRoot: linkPath, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/.claude.json',
      agent: 'claude',
      scope: 'project',
      configHash: goodHash,
    });
    const spec = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(spec.args).toEqual(['good']);
  });

  it('rejects two hash-consistent project-key duplicates as unreadable', () => {
    const realDir = freshDir('projkey-conflict');
    const linkPath = join(workRoot, `projkey-conflict-link-${counter}`);
    symlinkSync(realDir, linkPath);
    const home = freshDir('projkey-conflict-home');
    const entry = { command: NODE, args: ['same'] };
    writeJson(join(home, '.claude.json'), {
      projects: {
        [linkPath]: { mcpServers: { srv: entry } },
        [realDir]: { mcpServers: { srv: entry } },
      },
    });
    const inv = inventory({ projectRoot: linkPath, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/.claude.json',
      agent: 'claude',
      scope: 'project',
      configHash: stdioHash(NODE, ['same']),
    });
    expectUnreadable(() => readMcpServerLaunchSpec(inv, rec, { env: isoEnv() }));
  });

  it('rejects drifted project keys with no hash-consistent candidate', () => {
    const dir = freshDir('projkey-drift');
    const home = freshDir('projkey-drift-home');
    writeJson(join(home, '.claude.json'), {
      projects: { [dir]: { mcpServers: { srv: { command: NODE, args: ['drifted'] } } } },
    });
    const inv = inventory({ projectRoot: dir, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/.claude.json',
      agent: 'claude',
      scope: 'project',
      configHash: stdioHash(NODE, ['expected']),
    });
    expectUnreadable(() => readMcpServerLaunchSpec(inv, rec, { env: isoEnv() }));
  });

  it('rejects a symlink escaping the project root', () => {
    const project = freshDir('escape-proj');
    const outside = join(workRoot, `outside-secret-${counter}.json`);
    writeJson(outside, { mcpServers: { srv: { command: NODE, args: [] } } });
    symlinkSync(outside, join(project, 'evil.json'));
    const inv = inventory({ projectRoot: project, homeDir: isoHome });
    const rec = server({ name: 'srv', sourceFile: 'evil.json', agent: 'claude', configHash: '' });
    expectUnreadable(() => readMcpServerLaunchSpec(inv, rec, { env: isoEnv() }));
  });

  it('rejects sensitive paths such as ~/.ssh/id_rsa', () => {
    const home = freshDir('sensitive-home');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'id_rsa'), 'dummy');
    const inv = inventory({ projectRoot: null, homeDir: home });
    const rec = server({
      name: 'srv',
      sourceFile: '~/.ssh/id_rsa',
      agent: 'claude',
      scope: 'global',
    });
    expectUnreadable(() => readMcpServerLaunchSpec(inv, rec, { env: isoEnv() }));
  });

  it('rejects a configHash mismatch', () => {
    const dir = freshDir('hash-mismatch');
    writeJson(join(dir, '.mcp.json'), { mcpServers: { srv: { command: NODE, args: [] } } });
    const inv = inventory({ projectRoot: dir, homeDir: isoHome });
    const rec = server({
      name: 'srv',
      sourceFile: '.mcp.json',
      agent: 'claude',
      configHash: '0'.repeat(64),
    });
    expectUnreadable(() => readMcpServerLaunchSpec(inv, rec, { env: isoEnv() }));
  });

  it('rejects empty/NUL sourceFile and missing home/project roots without cwd fallback', () => {
    const dir = freshDir('roots');
    const invWithProject = inventory({ projectRoot: dir, homeDir: isoHome });

    // Empty / NUL sourceFile.
    for (const sourceFile of ['', 'bad\0path.json']) {
      expectUnreadable(() =>
        readMcpServerLaunchSpec(invWithProject, server({ name: 's', sourceFile, agent: 'claude' }), { env: isoEnv() })
      );
    }

    // ~/ with null/blank homeDir.
    for (const homeDir of [null, '   ']) {
      const inv = inventory({ projectRoot: dir, homeDir });
      expectUnreadable(() =>
        readMcpServerLaunchSpec(
          inv,
          server({ name: 's', sourceFile: '~/x.json', agent: 'claude', scope: 'global' }),
          { env: isoEnv() }
        )
      );
    }

    // Relative sourceFile with null/blank projectRoot.
    for (const projectRoot of [null, '   ']) {
      const inv = inventory({ projectRoot, homeDir: isoHome });
      expectUnreadable(() =>
        readMcpServerLaunchSpec(
          inv,
          server({ name: 's', sourceFile: '.mcp.json', agent: 'claude', scope: 'project' }),
          { env: isoEnv() }
        )
      );
    }
  });

  it('binds configHash only to cmd/args/url, so env/cwd rewrites remain valid', () => {
    const dir = freshDir('hash-boundary');
    const cfg = join(dir, '.mcp.json');
    const writeCfg = (envValue: string, cwd: string): void => {
      writeJson(cfg, {
        mcpServers: { srv: { command: NODE, args: ['固定'], env: { E: envValue }, cwd } },
      });
    };
    mkdirSync(join(dir, 'cwd-a'), { recursive: true });
    mkdirSync(join(dir, 'cwd-b'), { recursive: true });
    writeCfg('first', 'cwd-a');

    const inv = inventory({ projectRoot: dir, homeDir: isoHome });
    const rec = server({
      name: 'srv',
      sourceFile: '.mcp.json',
      agent: 'claude',
      configHash: stdioHash(NODE, ['固定']),
    });
    const first = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(first.env).toEqual({ E: 'first' });
    expect(first.cwd).toBe(realpathSync(join(dir, 'cwd-a')));

    // Rewrite only env/cwd; the hash over cmd/args is unchanged and must still validate.
    writeCfg('second', 'cwd-b');
    const second = readMcpServerLaunchSpec(inv, rec, { env: isoEnv() });
    expect(second.env).toEqual({ E: 'second' });
    expect(second.cwd).toBe(realpathSync(join(dir, 'cwd-b')));
    expect(second.command).toBe(NODE);
    expect(second.args).toEqual(['固定']);
  });

  it('matches the static scanner hash for every stdio server (multi-server parity)', () => {
    const dir = freshDir('parity');
    writeJson(join(dir, '.mcp.json'), {
      mcpServers: {
        one: { command: NODE, args: [FIXTURE, '--one'] },
        two: { command: NODE, args: ['-e', 'console.log(1)'], env: { A: 'b' } },
      },
    });
    const ctx = createAdapterContext({ projectDir: dir, env: isoEnv() });
    for (const name of ['one', 'two']) {
      const rec = resolveMcpServerForLaunch(ctx.fullInventory, name).server;
      expect(rec.configHash).toMatch(/^[0-9a-f]{64}$/);
      // The reader must accept the scanner-computed configHash (hash parity).
      const spec = readMcpServerLaunchSpec(ctx.fullInventory, rec, { env: isoEnv() });
      expect(spec.command).toBe(NODE);
      expect(spec.args.length).toBeGreaterThan(0);
    }
  });
});

describe('TOML triple-quoted argument parity', () => {
  function expectParity(toml: string, expectedArgs: string[]): void {
    const staticEntry = parseTomlMcpServers(toml).entries.find((entry) => entry.name === 'srv');
    const launchEntry = parseTomlLaunchSpec(toml).get('srv');
    expect(staticEntry).toBeDefined();
    expect(launchEntry).toBeDefined();
    expect(launchEntry?.command).toBe(NODE);
    expect(launchEntry?.args).toEqual(expectedArgs);
    expect(staticEntry?.argsCount).toBe(expectedArgs.length);
    expect(staticEntry?.configHash).toBe(stdioHash(NODE, expectedArgs));
    expect(staticEntry?.configHash).toBe(stdioHash(launchEntry?.command ?? null, launchEntry?.args ?? []));
  }

  it('keeps unescaped quotes inside triple-double args', () => {
    expectParity(
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        'args = ["""',
        'a"b"""]',
        '',
      ].join('\n'),
      ['a"b']
    );
  });

  it('keeps apostrophes inside triple-single args', () => {
    expectParity(
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        "args = ['''",
        "don't''']",
        '',
      ].join('\n'),
      ["don't"]
    );
  });

  it('ignores brackets inside triple-quoted args during outer array scanning', () => {
    expectParity(
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        'args = [',
        '  """',
        'a]b[c""",',
        "  '''",
        "don't]''',",
        ']',
        '',
      ].join('\n'),
      ['a]b[c', "don't]"]
    );
  });

  it('keeps triple-quoted inline env values with commas, braces, quotes, and apostrophes', () => {
    const toml = [
      '[mcp_servers.srv]',
      `command = ${JSON.stringify(NODE)}`,
      'env = { A = """x}y,z"q""", B = \'\'\'don\'t,}z\'\'\', C = "plain" }',
      '',
    ].join('\n');
    const launchEntry = parseTomlLaunchSpec(toml).get('srv');
    expect(launchEntry?.env).toEqual({ A: 'x}y,z"q', B: "don't,}z", C: 'plain' });
  });

  it('keeps one trailing quote in a four-quote triple-double args terminator', () => {
    expectParity(
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        'args = ["""',
        'abc""""]',
        '',
      ].join('\n'),
      ['abc"']
    );
  });

  it('keeps two trailing quotes in a five-quote triple-double args terminator', () => {
    expectParity(
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        'args = ["""',
        'abc"""""]',
        '',
      ].join('\n'),
      ['abc""']
    );
  });

  it('keeps trailing quotes in four- and five-quote triple-single args terminators', () => {
    expectParity(
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        "args = ['''",
        "abc'''']",
        '',
      ].join('\n'),
      ["abc'"]
    );
    expectParity(
      [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        "args = ['''",
        "abc''''']",
        '',
      ].join('\n'),
      ["abc''"]
    );
  });

  it('handles four- and five-quote command terminators without swallowing following args', () => {
    for (const [run, command] of [
      ['""""', 'abc"'],
      ['"""""', 'abc""'],
    ] as const) {
      const toml = [
        '[mcp_servers.srv]',
        'command = """',
        `abc${run}`,
        'args = ["x"]',
        '',
      ].join('\n');
      const staticEntry = parseTomlMcpServers(toml).entries.find((entry) => entry.name === 'srv');
      const launchEntry = parseTomlLaunchSpec(toml).get('srv');
      expect(launchEntry?.command).toBe(command);
      expect(launchEntry?.args).toEqual(['x']);
      expect(staticEntry).toBeDefined();
      expect(staticEntry?.argsCount).toBe(1);
      expect(staticEntry?.commandDisplay).toBe(command);
      expect(staticEntry?.configHash).toBe(stdioHash(command, ['x']));
      expect(staticEntry?.configHash).toBe(stdioHash(launchEntry?.command ?? null, launchEntry?.args ?? []));
    }
  });

  it('keeps trailing quotes before four- and five-quote closes in inline env values', () => {
    const tdOpen = '"""';
    const tsOpen = "'''";
    const toml = [
      '[mcp_servers.srv]',
      `command = ${JSON.stringify(NODE)}`,
      `env = { A = ${tdOpen}abc${'"'.repeat(4)}, B = ${tdOpen}abc${'"'.repeat(5)}, C = ${tsOpen}abc${"'".repeat(4)}, D = ${tsOpen}abc${"'".repeat(5)} }`,
      '',
    ].join('\n');
    const launchEntry = parseTomlLaunchSpec(toml).get('srv');
    expect(launchEntry?.env).toEqual({ A: 'abc"', B: 'abc""', C: "abc'", D: "abc''" });
  });

  it('fails closed on six-quote command terminators without swallowing following args', () => {
    const toml = [
      '[mcp_servers.srv]',
      'command = """abc""""""',
      'args = ["x"]',
      '',
    ].join('\n');
    const staticEntry = parseTomlMcpServers(toml).entries.find((entry) => entry.name === 'srv');
    const launchEntry = parseTomlLaunchSpec(toml).get('srv');
    expect(staticEntry).toBeDefined();
    expect(launchEntry).toBeDefined();
    expect(staticEntry?.commandDisplay).toBeNull();
    expect(staticEntry?.argsCount).toBe(1);
    expect(staticEntry?.configHash).toBe(stdioHash(null, ['x']));
    expect(launchEntry?.command).toBeNull();
    expect(launchEntry?.args).toEqual(['x']);
    expect(staticEntry?.configHash).toBe(stdioHash(launchEntry?.command ?? null, launchEntry?.args ?? []));
  });

  it('fails closed on six-quote command terminators without merging multiline triple args', () => {
    const toml = [
      '[mcp_servers.srv]',
      'command = """abc""""""',
      'args = ["""',
      'x"""]',
      '',
    ].join('\n');
    const staticEntry = parseTomlMcpServers(toml).entries.find((entry) => entry.name === 'srv');
    const launchEntry = parseTomlLaunchSpec(toml).get('srv');
    expect(staticEntry).toBeDefined();
    expect(launchEntry).toBeDefined();
    expect(staticEntry?.commandDisplay).toBeNull();
    expect(staticEntry?.argsCount).toBe(1);
    expect(staticEntry?.configHash).toBe(stdioHash(null, ['x']));
    expect(launchEntry?.command).toBeNull();
    expect(launchEntry?.args).toEqual(['x']);
    expect(staticEntry?.configHash).toBe(stdioHash(launchEntry?.command ?? null, launchEntry?.args ?? []));
  });

  it('fails closed on six-quote array elements in both parsers', () => {
    for (const argsLine of ['args = ["""a""""""b"""]', 'args = ["""abc""""""]']) {
      const toml = [
        '[mcp_servers.srv]',
        `command = ${JSON.stringify(NODE)}`,
        argsLine,
        '',
      ].join('\n');
      const staticEntry = parseTomlMcpServers(toml).entries.find((entry) => entry.name === 'srv');
      const launchEntry = parseTomlLaunchSpec(toml).get('srv');
      expect(staticEntry).toBeDefined();
      expect(launchEntry).toBeDefined();
      expect(staticEntry?.argsCount).toBe(0);
      expect(staticEntry?.configHash).toBe(stdioHash(NODE, []));
      expect(launchEntry?.command).toBe(NODE);
      expect(launchEntry?.args).toEqual([]);
    }
  });

  it('drops six-quote inline env values in the launch parser', () => {
    const toml = [
      '[mcp_servers.srv]',
      `command = ${JSON.stringify(NODE)}`,
      'env = { A = """abc"""""" }',
      '',
    ].join('\n');
    const launchEntry = parseTomlLaunchSpec(toml).get('srv');
    expect(launchEntry?.command).toBe(NODE);
    expect(launchEntry?.env).toEqual({});
  });

  it('fails closed on six-quote triple-single command and env values', () => {
    const commandToml = [
      '[mcp_servers.srv]',
      "command = '''abc''''''",
      'args = ["x"]',
      '',
    ].join('\n');
    const staticEntry = parseTomlMcpServers(commandToml).entries.find((entry) => entry.name === 'srv');
    const launchEntry = parseTomlLaunchSpec(commandToml).get('srv');
    expect(staticEntry?.commandDisplay).toBeNull();
    expect(staticEntry?.argsCount).toBe(1);
    expect(launchEntry?.command).toBeNull();
    expect(launchEntry?.args).toEqual(['x']);

    const envToml = [
      '[mcp_servers.srv]',
      `command = ${JSON.stringify(NODE)}`,
      "env = { A = '''abc'''''' }",
      '',
    ].join('\n');
    expect(parseTomlLaunchSpec(envToml).get('srv')?.env).toEqual({});
  });

  it('probes a codex TOML server whose triple-quoted args contain quotes, apostrophes, and brackets', async () => {
    const dir = freshDir('probe-codex-triple-args');
    const codexHome = join(dir, 'codex');
    mkdirSync(codexHome, { recursive: true });
    const cfg = join(codexHome, 'config.toml');
    const expectedArgs = [FIXTURE, 'a"b', "don't]", 'x[y]z', 'a"b"'];
    const { env: fixtureEnvVars } = fixtureEnv(dir);
    writeFileSync(
      cfg,
      [
        '[mcp_servers.srv]',
        'command = """',
        `${NODE}"""`,
        'args = [',
        '  """',
        `${FIXTURE}""",`,
        '  """',
        'a"b""",',
        "  '''",
        "don't]''',",
        '  """',
        'x[y]z""",',
        '  """',
        'a"b"""",',
        ']',
        '',
        '[mcp_servers.srv.env]',
        ...Object.entries(fixtureEnvVars).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
        '',
      ].join('\n'),
      'utf8'
    );
    const env = { ...isoEnv(), CODEX_HOME: codexHome };
    const ctx = createAdapterContext({ projectDir: dir, env });
    const { server: rec } = resolveMcpServerForLaunch(ctx.fullInventory, 'srv', {
      agent: 'codex',
      scope: 'global',
    });
    const spec = readMcpServerLaunchSpec(ctx.fullInventory, rec, { env });
    expect(spec.command).toBe(NODE);
    expect(spec.args).toEqual(expectedArgs);

    const tracePath = join(dir, 'trace.jsonl');
    const result = await runMcpProbe({
      projectDir: dir,
      serverName: 'srv',
      env,
      scope: 'global',
      traceOutPath: tracePath,
    });
    expect(result.ok).toBe(true);
    expect(result.toolCount).toBe(3);
    const trace = readTraceLines(tracePath);
    expect(trace[0]?.kind).toBe('session_start');
    expect(trace.some((e) => e.kind === 'mcp_started' && e.ok === true)).toBe(true);
  }, 30000);
});
