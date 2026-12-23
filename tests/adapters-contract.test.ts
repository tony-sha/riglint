import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import * as adaptersBarrel from '../src/adapters/index.js';
import {
  AdapterError,
  TraceWriter,
  TraceWriterError,
  clampDurationMs,
  compareAscii,
  createAdapterContext,
  extractClaudeMcpServerName,
  getLocalRedactOptions,
  hashExternalId,
  redactedDisplayPath,
  resolveMcpServerByName,
  resolveMcpServerForLaunch,
  resolveSkillByName,
} from '../src/adapters/index.js';
import type { TraceEventInput, TraceWriterOpenOptions } from '../src/adapters/index.js';
import { computeBaselineFingerprint } from '../src/trace/fingerprint.js';
import { parseTraceText, validateTraceEventLine } from '../src/trace/parse.js';
import type { AdapterErrorCode, TraceWriterErrorCode } from '../src/types/adapters.js';
import type {
  InstructionFile,
  McpServerRecord,
  RigInventory,
  SkillRecord,
} from '../src/types/inventory.js';
import { TraceInputError } from '../src/types/runtime.js';
import { shortHash } from '../src/utils/hash.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const FP = 'a'.repeat(64);
const EST = TOKEN_ESTIMATOR_VERSION;
const HEX12_A = '0123456789ab';
const HEX12_B = 'abcdef012345';
const MAX_TRACE_BYTES = 10 * 1024 * 1024;

let workRoot: string;
let bundlePath: string;
let concurrentChildScript: string;
let ownerProbeScript: string;
let replaceChildScript: string;
let rollbackChildScript: string;
let dirCounter = 0;

function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(workRoot, `${label}-${dirCounter}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function makeWriter(tracePath: string, overrides: Partial<TraceWriterOpenOptions> = {}): TraceWriter {
  return TraceWriter.open({
    tracePath,
    sessionId: 'sess-1',
    agent: 'claude',
    baselineFingerprint: FP,
    tokenEstimatorVersion: EST,
    ...overrides,
  });
}

function expectWriterError(fn: () => unknown, code: TraceWriterErrorCode): TraceWriterError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TraceWriterError);
  const error = caught as TraceWriterError;
  expect(error.code).toBe(code);
  expect(error.name).toBe('TraceWriterError');
  return error;
}

function expectAdapterError(fn: () => unknown, code: AdapterErrorCode): AdapterError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AdapterError);
  const error = caught as AdapterError;
  expect(error.code).toBe(code);
  expect(error.name).toBe('AdapterError');
  return error;
}

function expectFixedMessage(message: string, secrets: string[]): void {
  expect(typeof message).toBe('string');
  expect(message.length).toBeGreaterThan(0);
  expect(message.length).toBeLessThan(120);
  expect(message).not.toMatch(/[\r\n]/);
  for (const secret of secrets) {
    if (secret) expect(message).not.toContain(secret);
  }
}

function expectUnchanged(tracePath: string, before: Buffer): void {
  expect(readFileSync(tracePath).equals(before)).toBe(true);
}

function listResidue(dir: string): string[] {
  return readdirSync(dir).filter((entry) => /\.(lock|reclaim|release|stale)/.test(entry));
}

function eventLine(
  kind: string,
  sessionId: string,
  sequence: number,
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    schemaVersion: 1,
    eventId: shortHash(`event:${sessionId}:${sequence}`),
    sessionId,
    sequence,
    kind,
    ...extra,
  });
}

function startLine(sessionId = 's1', extra: Record<string, unknown> = {}): string {
  return eventLine('session_start', sessionId, 0, {
    agent: 'claude',
    baselineFingerprint: FP,
    tokenEstimatorVersion: EST,
    ...extra,
  });
}

function skillLine(
  sessionId: string,
  sequence: number,
  extra: Record<string, unknown> = {}
): string {
  return eventLine('skill_activated', sessionId, sequence, {
    skillId: HEX12_A,
    activationMode: 'trigger',
    ...extra,
  });
}

function endLine(sessionId: string, sequence: number, status = 'ok'): string {
  return eventLine('session_end', sessionId, sequence, { status });
}

function bulkStartLine(sessionId: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    eventId: `${sessionId}-0`,
    sessionId,
    sequence: 0,
    kind: 'session_start',
    agent: 'claude',
    baselineFingerprint: FP,
    tokenEstimatorVersion: EST,
  });
}

function bulkSkillLine(sessionId: string, sequence: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    eventId: `${sessionId}-${sequence}`,
    sessionId,
    sequence,
    kind: 'skill_activated',
    skillId: HEX12_A,
    activationMode: 'trigger',
  });
}

function buildSessionLines(sessionId: string, count: number): string[] {
  const lines = [bulkStartLine(sessionId)];
  for (let i = 1; i < count; i += 1) lines.push(bulkSkillLine(sessionId, i));
  return lines;
}

function runChild(
  scriptPath: string,
  args: string[],
  timeoutMs = 20_000
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`child timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
}

beforeAll(() => {
  workRoot = mkdtempSync(join(tmpdir(), 'riglint-adapters-contract-'));
  bundlePath = join(workRoot, 'trace-writer.bundle.mjs');
  buildSync({
    entryPoints: [resolve(ROOT, 'src/adapters/trace-writer.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: bundlePath,
    logLevel: 'silent',
    absWorkingDir: ROOT,
  });

  concurrentChildScript = join(workRoot, 'concurrent-child.mjs');
  writeFileSync(
    concurrentChildScript,
    `import { pathToFileURL } from 'node:url';
const { TraceWriter } = await import(pathToFileURL(process.argv[2]).href);
const [tracePath, sessionId, countText, delayText, closeFlag] = process.argv.slice(3);
const count = Number(countText);
const delay = Number(delayText);
let writer;
try {
  writer = TraceWriter.open({
    tracePath,
    sessionId,
    agent: 'claude',
    baselineFingerprint: ${JSON.stringify(FP)},
    tokenEstimatorVersion: ${JSON.stringify(EST)},
    lockTimeoutMs: 15000,
    staleLockMs: 10000,
  });
  for (let i = 0; i < count; i += 1) {
    writer.append({
      kind: 'skill_activated',
      skillId: ${JSON.stringify(HEX12_A)},
      activationMode: 'trigger',
      turnId: 'turn-' + i,
    });
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  let closeSequence = null;
  if (closeFlag === '1') {
    const end = writer.close('ok');
    closeSequence = end === null ? null : end.sequence;
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    eventsWritten: writer.getEventsWritten(),
    closed: writer.isClosed(),
    closeSequence,
  }));
} catch (err) {
  process.stdout.write(JSON.stringify({
    ok: false,
    code: err && err.code,
    message: err && err.message,
    eventsWritten: writer ? writer.getEventsWritten() : null,
  }));
}
`
  );

  ownerProbeScript = join(workRoot, 'owner-probe-child.mjs');
  writeFileSync(
    ownerProbeScript,
    `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const mod = require('node:module');
const [bundlePath, tracePath, ownerPath, readyPath, goPath] = process.argv.slice(2);
const originalRenameSync = fs.renameSync;
let paused = false;
fs.renameSync = function (from, to) {
  const result = originalRenameSync.call(this, from, to);
  if (!paused && typeof to === 'string' && to === ownerPath) {
    paused = true;
    fs.writeFileSync(readyPath, 'ready');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(goPath) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  return result;
};
mod.syncBuiltinESMExports();
const { TraceWriter } = await import(pathToFileURL(bundlePath).href);
let writer;
try {
  writer = TraceWriter.open({
    tracePath,
    sessionId: 'owner-probe',
    agent: 'claude',
    baselineFingerprint: ${JSON.stringify(FP)},
    tokenEstimatorVersion: ${JSON.stringify(EST)},
    lockTimeoutMs: 5000,
    staleLockMs: 5000,
  });
  writer.append({ kind: 'skill_activated', skillId: ${JSON.stringify(HEX12_A)}, activationMode: 'trigger' });
  process.stdout.write(JSON.stringify({ ok: true, eventsWritten: writer.getEventsWritten() }));
} catch (err) {
  process.stdout.write(JSON.stringify({
    ok: false,
    code: err && err.code,
    message: err && err.message,
    eventsWritten: writer ? writer.getEventsWritten() : null,
  }));
}
`
  );

  replaceChildScript = join(workRoot, 'replace-child.mjs');
  writeFileSync(
    replaceChildScript,
    `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const mod = require('node:module');
const [bundlePath, tracePath, pauseMode, pauseTarget, readyPath, goPath] = process.argv.slice(2);
const originalOpenSync = fs.openSync;
let paused = false;
fs.openSync = function (target, flags, ...rest) {
  const fd = originalOpenSync.call(this, target, flags, ...rest);
  const matchesMode = pauseMode === 'dir'
    ? typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY) !== 0
    : typeof flags === 'number' && (flags & fs.constants.O_WRONLY) !== 0;
  if (!paused && typeof target === 'string' && target === pauseTarget && matchesMode) {
    paused = true;
    fs.writeFileSync(readyPath, 'ready');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(goPath) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  return fd;
};
mod.syncBuiltinESMExports();
const { TraceWriter } = await import(pathToFileURL(bundlePath).href);
let writer;
try {
  writer = TraceWriter.open({
    tracePath,
    sessionId: 'replace-sess',
    agent: 'claude',
    baselineFingerprint: ${JSON.stringify(FP)},
    tokenEstimatorVersion: ${JSON.stringify(EST)},
    lockTimeoutMs: 5000,
    staleLockMs: 5000,
  });
  writer.append({ kind: 'skill_activated', skillId: ${JSON.stringify(HEX12_A)}, activationMode: 'trigger' });
  process.stdout.write(JSON.stringify({ ok: true, eventsWritten: writer.getEventsWritten() }));
} catch (err) {
  process.stdout.write(JSON.stringify({
    ok: false,
    code: err && err.code,
    message: err && err.message,
    eventsWritten: writer ? writer.getEventsWritten() : null,
  }));
}
`
  );

  rollbackChildScript = join(workRoot, 'rollback-child.mjs');
  writeFileSync(
    rollbackChildScript,
    `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const mod = require('node:module');
const [bundlePath, tracePath] = process.argv.slice(2);
const originalWriteSync = fs.writeSync;
const marker = Buffer.from('ROLLBACK_MARKER');
let injected = false;
fs.writeSync = function (fd, buffer, offset, length, position) {
  if (!injected && Buffer.isBuffer(buffer)) {
    const start = typeof offset === 'number' ? offset : 0;
    const end = typeof length === 'number' ? start + length : buffer.length;
    if (buffer.subarray(start, end).includes(marker)) {
      injected = true;
      const partial = Math.max(1, Math.floor((end - start) / 2));
      originalWriteSync.call(this, fd, buffer, start, partial, position);
      const failure = new Error('injected write failure');
      failure.code = 'EIO';
      throw failure;
    }
  }
  return originalWriteSync.apply(this, arguments);
};
mod.syncBuiltinESMExports();
const { TraceWriter } = await import(pathToFileURL(bundlePath).href);
let writer;
try {
  writer = TraceWriter.open({
    tracePath,
    sessionId: 'rollback',
    agent: 'claude',
    baselineFingerprint: ${JSON.stringify(FP)},
    tokenEstimatorVersion: ${JSON.stringify(EST)},
    lockTimeoutMs: 5000,
    staleLockMs: 5000,
  });
  writer.append({
    kind: 'skill_activated',
    skillId: ${JSON.stringify(HEX12_A)},
    activationMode: 'trigger',
    turnId: 'ROLLBACK_MARKER',
  });
  process.stdout.write(JSON.stringify({ ok: true, eventsWritten: writer.getEventsWritten() }));
} catch (err) {
  process.stdout.write(JSON.stringify({
    ok: false,
    code: err && err.code,
    message: err && err.message,
    eventsWritten: writer ? writer.getEventsWritten() : null,
  }));
}
`
  );
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

describe('TraceWriter argument validation and open safety', () => {
  it('rejects invalid arguments with TRACE_WRITER_INVALID_ARGUMENT without touching the filesystem', () => {
    const parent = join(freshDir('invalid-args'), 'missing-parent');
    const tracePath = join(parent, 'trace.jsonl');
    const invalidCases: Array<[string, Partial<TraceWriterOpenOptions>]> = [
      ['empty tracePath', { tracePath: '' }],
      ['dash tracePath', { tracePath: '-' }],
      ['NUL tracePath', { tracePath: 'a\0b' }],
      ['empty sessionId', { sessionId: '' }],
      ['sessionId with space', { sessionId: 'bad id' }],
      ['sessionId with slash', { sessionId: 'a/b' }],
      ['sessionId too long', { sessionId: 'a'.repeat(65) }],
      ['unknown agent', { agent: 'unknown' as TraceWriterOpenOptions['agent'] }],
      ['empty agent', { agent: '' as TraceWriterOpenOptions['agent'] }],
      ['uppercase fingerprint', { baselineFingerprint: 'A'.repeat(64) }],
      ['short fingerprint', { baselineFingerprint: 'a'.repeat(63) }],
      ['non-hex fingerprint', { baselineFingerprint: 'g'.repeat(64) }],
      ['empty estimator', { tokenEstimatorVersion: '' }],
      ['estimator too long', { tokenEstimatorVersion: 'a'.repeat(33) }],
      ['estimator bad char', { tokenEstimatorVersion: 'bad/version' }],
      ['negative startup tokens', { runtimeStartupTokens: -1 }],
      ['startup tokens too large', { runtimeStartupTokens: 1_000_001 }],
      ['fractional startup tokens', { runtimeStartupTokens: 1.5 }],
      ['NaN startup tokens', { runtimeStartupTokens: Number.NaN }],
      ['lockTimeout below minimum', { lockTimeoutMs: 999 }],
      ['lockTimeout above maximum', { lockTimeoutMs: 60_001 }],
      ['fractional lockTimeout', { lockTimeoutMs: 1000.5 }],
      ['staleLock below minimum', { staleLockMs: 999 }],
      ['staleLock above maximum', { staleLockMs: 60_001 }],
      ['lockTimeout smaller than staleLock', { lockTimeoutMs: 5000, staleLockMs: 6000 }],
    ];
    for (const [label, overrides] of invalidCases) {
      const error = expectWriterError(
        () => makeWriter(tracePath, overrides),
        'TRACE_WRITER_INVALID_ARGUMENT'
      );
      expectFixedMessage(error.message, [parent, tracePath, 'sess-1']);
    }
    for (const badOptions of [null, [], 'x', 1] as unknown[]) {
      const error = expectWriterError(
        () => TraceWriter.open(badOptions as TraceWriterOpenOptions),
        'TRACE_WRITER_INVALID_ARGUMENT'
      );
      expectFixedMessage(error.message, [parent, tracePath]);
    }
    expect(existsSync(parent)).toBe(false);
  });

  it('accepts equal timeout bounds and does not create parents, files or locks on open', () => {
    const parent = join(freshDir('open-safety'), 'not-created');
    const tracePath = join(parent, 'trace.jsonl');
    const writer = makeWriter(tracePath, { lockTimeoutMs: 1000, staleLockMs: 1000 });
    expect(writer.isClosed()).toBe(false);
    expect(writer.getEventsWritten()).toBe(0);
    expect(existsSync(parent)).toBe(false);
    expect(existsSync(tracePath)).toBe(false);
    expect(existsSync(`${tracePath}.lock`)).toBe(false);
  });
});

describe('TraceWriter permissions, parent creation and target rejection', () => {
  it('creates missing parent directories with 0700 and the trace file with 0600', () => {
    const root = freshDir('perm-create');
    const tracePath = join(root, 'one', 'two', 'trace.jsonl');
    const writer = makeWriter(tracePath);
    writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' });
    expect(writer.getEventsWritten()).toBe(2);
    expect(statSync(join(root, 'one')).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, 'one', 'two')).mode & 0o777).toBe(0o700);
    expect(statSync(tracePath).mode & 0o777).toBe(0o600);
    expect(listResidue(join(root, 'one', 'two'))).toEqual([]);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(2);
    expect(parsed.droppedEvents.total).toBe(0);
  });

  it('preserves existing parent permissions and tightens an existing trace file to 0600', () => {
    const parent = freshDir('perm-existing');
    chmodSync(parent, 0o755);
    const tracePath = join(parent, 'trace.jsonl');
    writeFileSync(tracePath, '', { mode: 0o644 });
    chmodSync(tracePath, 0o644);
    const writer = makeWriter(tracePath);
    writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' });
    expect(statSync(parent).mode & 0o777).toBe(0o755);
    expect(statSync(tracePath).mode & 0o777).toBe(0o600);
  });

  it('rejects symlink, directory and FIFO targets without modifying them', () => {
    const dir = freshDir('target-reject');
    const outside = join(dir, 'outside.jsonl');
    writeFileSync(outside, 'OUTSIDE_SENTINEL\n');
    const linkTrace = join(dir, 'link.jsonl');
    symlinkSync(outside, linkTrace);
    expectWriterError(() => makeWriter(linkTrace), 'TRACE_WRITER_INVALID_ARGUMENT');
    expect(readFileSync(outside, 'utf8')).toBe('OUTSIDE_SENTINEL\n');

    const danglingTrace = join(dir, 'dangling.jsonl');
    symlinkSync(join(dir, 'does-not-exist'), danglingTrace);
    expectWriterError(() => makeWriter(danglingTrace), 'TRACE_WRITER_INVALID_ARGUMENT');
    expect(lstatSync(danglingTrace).isSymbolicLink()).toBe(true);

    const dirTrace = join(dir, 'target-dir');
    mkdirSync(dirTrace);
    expectWriterError(() => makeWriter(dirTrace), 'TRACE_WRITER_INVALID_ARGUMENT');
    expect(lstatSync(dirTrace).isDirectory()).toBe(true);

    const fifoTrace = join(dir, 'target.fifo');
    const mkfifo = spawnSync('mkfifo', [fifoTrace], { encoding: 'utf8' });
    expect(mkfifo.status).toBe(0);
    expectWriterError(() => makeWriter(fifoTrace), 'TRACE_WRITER_INVALID_ARGUMENT');
    expect(statSync(fifoTrace).isFIFO()).toBe(true);
  });

  it('rejects symlink and file parents on write without writing through links', () => {
    const dir = freshDir('parent-reject');
    const realDir = join(dir, 'real');
    mkdirSync(realDir);
    const linkParent = join(dir, 'link-parent');
    symlinkSync(realDir, linkParent, 'dir');
    const linkWriter = makeWriter(join(linkParent, 'trace.jsonl'));
    const linkError = expectWriterError(
      () => linkWriter.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_INVALID_ARGUMENT'
    );
    expectFixedMessage(linkError.message, [dir, realDir, 'trace.jsonl']);
    expect(readdirSync(realDir)).toEqual([]);

    const fileParent = join(dir, 'not-a-dir');
    writeFileSync(fileParent, 'FILE_PARENT_SENTINEL');
    expectWriterError(
      () => makeWriter(join(fileParent, 'trace.jsonl')),
      'TRACE_WRITER_INVALID_ARGUMENT'
    );
    expect(readFileSync(fileParent, 'utf8')).toBe('FILE_PARENT_SENTINEL');
  });

  it('rejects a target replaced by a symlink or directory after open', () => {
    const dir = freshDir('target-replaced');
    const tracePath = join(dir, 'trace.jsonl');
    const writer = makeWriter(tracePath);
    const outside = join(dir, 'outside.jsonl');
    writeFileSync(outside, 'OUTSIDE_SENTINEL\n');
    symlinkSync(outside, tracePath);
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_IO_ERROR'
    );
    expect(readFileSync(outside, 'utf8')).toBe('OUTSIDE_SENTINEL\n');
    rmSync(tracePath, { force: true });
    mkdirSync(tracePath);
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_IO_ERROR'
    );
    expect(lstatSync(tracePath).isDirectory()).toBe(true);
  });
});

describe('TraceWriter lock protocol', () => {
  function seedStaleDir(path: string, ownerAgeMs: number, withOwner = true): void {
    mkdirSync(path, { mode: 0o700 });
    if (withOwner) {
      writeFileSync(
        join(path, 'owner.json'),
        JSON.stringify({ pid: 999999, startedAt: Date.now() - ownerAgeMs, nonce: 'a'.repeat(32) }),
        { mode: 0o600 }
      );
      const old = new Date(Date.now() - ownerAgeMs);
      utimesSync(join(path, 'owner.json'), old, old);
    } else {
      const old = new Date(Date.now() - ownerAgeMs);
      utimesSync(path, old, old);
    }
  }

  it('reclaims a stale main lock and leaves no residue', () => {
    const dir = freshDir('stale-main');
    const tracePath = join(dir, 'trace.jsonl');
    seedStaleDir(`${tracePath}.lock`, 60_000);
    const writer = makeWriter(tracePath, { lockTimeoutMs: 2000, staleLockMs: 1000 });
    writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' });
    expect(writer.getEventsWritten()).toBe(2);
    expect(existsSync(`${tracePath}.lock`)).toBe(false);
    expect(listResidue(dir)).toEqual([]);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(2);
    expect(parsed.droppedEvents.total).toBe(0);
  });

  it('waits for a fresh lock whose owner.json is missing (A paused after mkdir)', () => {
    const dir = freshDir('owner-missing-fresh');
    const tracePath = join(dir, 'trace.jsonl');
    mkdirSync(`${tracePath}.lock`, { mode: 0o700 });
    const writer = makeWriter(tracePath, { lockTimeoutMs: 1000, staleLockMs: 1000 });
    const started = Date.now();
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_LOCK_TIMEOUT'
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(5000);
    expect(lstatSync(`${tracePath}.lock`).isDirectory()).toBe(true);
    expect(existsSync(tracePath)).toBe(false);
  });

  it('reclaims a stale lock whose owner.json is missing (A crashed after mkdir)', () => {
    const dir = freshDir('owner-missing-stale');
    const tracePath = join(dir, 'trace.jsonl');
    seedStaleDir(`${tracePath}.lock`, 60_000, false);
    const writer = makeWriter(tracePath, { lockTimeoutMs: 2000, staleLockMs: 1000 });
    writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' });
    expect(writer.getEventsWritten()).toBe(2);
    expect(listResidue(dir)).toEqual([]);
  });

  it('reclaims stale and missing-owner stale guard directories', () => {
    for (const withOwner of [true, false]) {
      const dir = freshDir(`guard-stale-${withOwner}`);
      const tracePath = join(dir, 'trace.jsonl');
      seedStaleDir(`${tracePath}.lock.reclaim`, 60_000, withOwner);
      const writer = makeWriter(tracePath, { lockTimeoutMs: 2000, staleLockMs: 1000 });
      writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' });
      expect(writer.getEventsWritten()).toBe(2);
      expect(listResidue(dir)).toEqual([]);
    }
  });

  it('waits for a fresh guard directory whose owner.json is missing', () => {
    const dir = freshDir('guard-fresh');
    const tracePath = join(dir, 'trace.jsonl');
    const guardDir = `${tracePath}.lock.reclaim`;
    mkdirSync(guardDir, { mode: 0o700 });
    // Keep the guard deterministically fresh for the whole wait: append() is
    // synchronous, so under load the directory mtime could otherwise cross the
    // stale threshold before TRACE_WRITER_LOCK_TIMEOUT is reached.
    const future = new Date(Date.now() + 60_000);
    utimesSync(guardDir, future, future);
    const writer = makeWriter(tracePath, { lockTimeoutMs: 1000, staleLockMs: 1000 });
    const started = Date.now();
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_LOCK_TIMEOUT'
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(5000);
    expect(lstatSync(guardDir).isDirectory()).toBe(true);
    expect(existsSync(tracePath)).toBe(false);
  });

  it('reclaims both a stale guard and a stale main lock', () => {
    const dir = freshDir('both-stale');
    const tracePath = join(dir, 'trace.jsonl');
    seedStaleDir(`${tracePath}.lock.reclaim`, 60_000);
    seedStaleDir(`${tracePath}.lock`, 60_000);
    const writer = makeWriter(tracePath, { lockTimeoutMs: 2000, staleLockMs: 1000 });
    writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' });
    expect(writer.getEventsWritten()).toBe(2);
    expect(listResidue(dir)).toEqual([]);
  });

  it('rejects malformed or symlinked owner.json and symlinked lock/guard directories', () => {
    const dir = freshDir('lock-invalid');
    const tracePath = join(dir, 'trace.jsonl');
    const lockDir = `${tracePath}.lock`;
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, 'owner.json'), '{bad json');
    let error = expectWriterError(
      () => makeWriter(tracePath).append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_IO_ERROR'
    );
    expectFixedMessage(error.message, [dir, tracePath, 'owner.json']);
    expect(readFileSync(join(lockDir, 'owner.json'), 'utf8')).toBe('{bad json');
    rmSync(lockDir, { recursive: true, force: true });

    mkdirSync(lockDir);
    const outsideOwner = join(dir, 'outside-owner.json');
    writeFileSync(outsideOwner, JSON.stringify({ pid: 1, startedAt: Date.now(), nonce: 'b'.repeat(32) }));
    symlinkSync(outsideOwner, join(lockDir, 'owner.json'));
    expectWriterError(
      () => makeWriter(tracePath).append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_IO_ERROR'
    );
    expect(readFileSync(outsideOwner, 'utf8')).toContain('"pid":1');
    rmSync(lockDir, { recursive: true, force: true });

    const outsideLock = join(dir, 'outside-lock');
    mkdirSync(outsideLock);
    symlinkSync(outsideLock, lockDir, 'dir');
    expectWriterError(
      () => makeWriter(tracePath).append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_IO_ERROR'
    );
    expect(readdirSync(outsideLock)).toEqual([]);
    rmSync(lockDir, { force: true });

    const guardDir = `${tracePath}.lock.reclaim`;
    const outsideGuard = join(dir, 'outside-guard');
    mkdirSync(outsideGuard);
    symlinkSync(outsideGuard, guardDir, 'dir');
    expectWriterError(
      () => makeWriter(tracePath).append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_IO_ERROR'
    );
    expect(readdirSync(outsideGuard)).toEqual([]);
    rmSync(guardDir, { force: true });
  });
});

describe('TraceWriter cross-process and concurrency', () => {
  it('serializes concurrent appends from multiple processes across sessions', async () => {
    const dir = freshDir('concurrent-sessions');
    const tracePath = join(dir, 'trace.jsonl');
    const lockDir = `${tracePath}.lock`;
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 999999, startedAt: Date.now() - 60_000, nonce: 'c'.repeat(32) }),
      { mode: 0o600 }
    );
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(lockDir, 'owner.json'), old, old);

    const sessions = ['proc-a', 'proc-b', 'proc-c', 'proc-d'];
    const results = await Promise.all(
      sessions.map((sessionId) =>
        runChild(concurrentChildScript, [bundlePath, tracePath, sessionId, '8', '2', '1'])
      )
    );
    let totalWritten = 0;
    for (const result of results) {
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      const payload = JSON.parse(result.stdout);
      expect(payload.ok).toBe(true);
      expect(payload.closed).toBe(true);
      expect(payload.eventsWritten).toBe(10);
      expect(payload.closeSequence).toBe(9);
      totalWritten += payload.eventsWritten;
    }
    expect(totalWritten).toBe(40);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(40);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.sessions).toHaveLength(4);
    for (const session of parsed.sessions) {
      expect(session.complete).toBe(true);
      expect(session.eventCount).toBe(10);
    }
    for (const event of parsed.events) {
      expect(event.eventId).toBe(shortHash(`event:${event.sessionId}:${event.sequence}`));
    }
    for (const sessionId of sessions) {
      const sequences = parsed.events
        .filter((event) => event.sessionId === sessionId)
        .map((event) => event.sequence);
      expect(sequences).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    }
    expect(listResidue(dir)).toEqual([]);
  });

  it('serializes concurrent appends to the same session and supports continuation', async () => {
    const dir = freshDir('concurrent-session');
    const tracePath = join(dir, 'trace.jsonl');
    const results = await Promise.all(
      ['one', 'two', 'three'].map((tag) =>
        runChild(concurrentChildScript, [bundlePath, tracePath, 'shared', '12', '2', '0'])
      )
    );
    let totalWritten = 0;
    for (const result of results) {
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      const payload = JSON.parse(result.stdout);
      expect(payload.ok).toBe(true);
      expect(payload.closed).toBe(false);
      totalWritten += payload.eventsWritten;
    }
    expect(totalWritten).toBe(37);
    let parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(37);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].complete).toBe(false);
    expect(parsed.sessions[0].eventCount).toBe(37);
    expect(parsed.events.map((event) => event.sequence)).toEqual(
      Array.from({ length: 37 }, (_, index) => index)
    );
    for (const event of parsed.events) {
      expect(event.eventId).toBe(shortHash(`event:shared:${event.sequence}`));
    }
    expect(listResidue(dir)).toEqual([]);

    const writer = makeWriter(tracePath, { sessionId: 'shared' });
    const end = writer.close('ok');
    expect(end?.sequence).toBe(37);
    expect(writer.getEventsWritten()).toBe(1);
    expect(writer.isClosed()).toBe(true);
    parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(38);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.sessions[0].complete).toBe(true);
    expect(listResidue(dir)).toEqual([]);
  });

  it('writes owner.json atomically with an opaque pid/startedAt/nonce payload', async () => {
    const dir = freshDir('owner-shape');
    const tracePath = join(dir, 'trace.jsonl');
    const ownerPath = join(`${tracePath}.lock`, 'owner.json');
    const readyPath = join(dir, 'ready');
    const goPath = join(dir, 'go');
    const childPromise = runChild(ownerProbeScript, [
      bundlePath,
      tracePath,
      ownerPath,
      readyPath,
      goPath,
    ]);
    await waitFor(() => existsSync(readyPath));
    try {
      const raw = readFileSync(ownerPath, 'utf8');
      const owner = JSON.parse(raw);
      expect(Object.keys(owner).sort()).toEqual(['nonce', 'pid', 'startedAt']);
      expect(typeof owner.pid).toBe('number');
      expect(Number.isInteger(owner.pid)).toBe(true);
      expect(owner.pid).toBeGreaterThan(0);
      expect(typeof owner.startedAt).toBe('number');
      expect(Number.isFinite(owner.startedAt)).toBe(true);
      expect(typeof owner.nonce).toBe('string');
      expect(owner.nonce).toMatch(/^[0-9a-f]{32}$/);
      expect(raw).not.toContain(tracePath);
      expect(raw).not.toContain(dir);
      expect(raw).not.toContain('owner-probe');
    } finally {
      writeFileSync(goPath, 'go');
    }
    const result = await childPromise;
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.eventsWritten).toBe(2);
    expect(listResidue(dir)).toEqual([]);
  });
});

describe('TraceWriter parent identity replacement (POSIX)', () => {
  it('detects a parent replaced by a symlink to an external directory after open', async () => {
    const dir = freshDir('replace-symlink');
    const parent = join(dir, 'project');
    mkdirSync(parent);
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const outsideTrace = join(outside, 'trace.jsonl');
    writeFileSync(outsideTrace, 'OUTSIDE_SENTINEL\n');
    const tracePath = join(parent, 'trace.jsonl');
    const oldParent = join(dir, 'project-old');
    const readyPath = join(dir, 'ready');
    const goPath = join(dir, 'go');

    const childPromise = runChild(replaceChildScript, [
      bundlePath,
      tracePath,
      'dir',
      parent,
      readyPath,
      goPath,
    ]);
    await waitFor(() => existsSync(readyPath));
    renameSync(parent, oldParent);
    symlinkSync(outside, parent, 'dir');
    writeFileSync(goPath, 'go');
    const result = await childPromise;
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const payload = JSON.parse(result.stdout);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('TRACE_WRITER_IO_ERROR');
    expectFixedMessage(payload.message, [dir, parent, tracePath, 'trace.jsonl', 'replace-sess']);
    expect(readFileSync(outsideTrace, 'utf8')).toBe('OUTSIDE_SENTINEL\n');
    expect(readdirSync(outside)).toEqual(['trace.jsonl']);
    expect(readdirSync(oldParent)).toEqual([]);
    expect(lstatSync(parent).isSymbolicLink()).toBe(true);
  });

  it('detects a parent replaced by a different inode after open', async () => {
    const dir = freshDir('replace-inode');
    const parent = join(dir, 'project');
    mkdirSync(parent);
    const tracePath = join(parent, 'trace.jsonl');
    const oldParent = join(dir, 'project-old');
    const newParent = join(dir, 'project-new');
    mkdirSync(newParent);
    writeFileSync(join(newParent, 'trace.jsonl'), 'NEW_PARENT_SENTINEL\n');
    const readyPath = join(dir, 'ready');
    const goPath = join(dir, 'go');

    const childPromise = runChild(replaceChildScript, [
      bundlePath,
      tracePath,
      'dir',
      parent,
      readyPath,
      goPath,
    ]);
    await waitFor(() => existsSync(readyPath));
    renameSync(parent, oldParent);
    renameSync(newParent, parent);
    writeFileSync(goPath, 'go');
    const result = await childPromise;
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('TRACE_WRITER_IO_ERROR');
    expectFixedMessage(payload.message, [dir, parent, tracePath, 'trace.jsonl']);
    expect(readFileSync(join(parent, 'trace.jsonl'), 'utf8')).toBe('NEW_PARENT_SENTINEL\n');
    expect(readdirSync(parent)).toEqual(['trace.jsonl']);
    expect(readdirSync(oldParent)).toEqual([]);
  });

  it('detects parent replacement while the trace file is open for append', async () => {
    const dir = freshDir('replace-trace-open');
    const parent = join(dir, 'project');
    mkdirSync(parent);
    const tracePath = join(parent, 'trace.jsonl');
    const seed = makeWriter(tracePath, { sessionId: 'seed' });
    seed.close('ok');
    const originalBytes = readFileSync(tracePath);
    const oldParent = join(dir, 'project-old');
    const newParent = join(dir, 'project-new');
    mkdirSync(newParent);
    writeFileSync(join(newParent, 'trace.jsonl'), 'NEW_PARENT_SENTINEL\n');
    const readyPath = join(dir, 'ready');
    const goPath = join(dir, 'go');

    const childPromise = runChild(replaceChildScript, [
      bundlePath,
      tracePath,
      'trace',
      tracePath,
      readyPath,
      goPath,
    ]);
    await waitFor(() => existsSync(readyPath));
    renameSync(parent, oldParent);
    renameSync(newParent, parent);
    writeFileSync(goPath, 'go');
    const result = await childPromise;
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('TRACE_WRITER_IO_ERROR');
    expectFixedMessage(payload.message, [dir, parent, tracePath, 'trace.jsonl']);
    expect(readFileSync(join(oldParent, 'trace.jsonl')).equals(originalBytes)).toBe(true);
    expect(readFileSync(join(parent, 'trace.jsonl'), 'utf8')).toBe('NEW_PARENT_SENTINEL\n');
    expect(readdirSync(parent)).toEqual(['trace.jsonl']);
  });
});

describe('TraceWriter existing trace validation, limits and rollback', () => {
  it('rejects corrupt traces for every write operation without changing bytes', () => {
    const corruptCases: Array<[string, string]> = [
      ['invalid JSON', 'not json\n'],
      ['orphan event', `${skillLine('orphan', 1)}\n`],
      [
        'duplicate sequence',
        `${startLine('dup')}\n${skillLine('dup', 1)}\n${skillLine('dup', 1, { eventId: 'dup-e1b' })}\n`,
      ],
      ['sequence gap', `${startLine('gap')}\n${skillLine('gap', 2)}\n`],
      [
        'duplicate eventId',
        `${startLine('de')}\n${skillLine('de', 1, { eventId: JSON.parse(startLine('de')).eventId })}\n`,
      ],
    ];
    for (const [label, content] of corruptCases) {
      const dir = freshDir('corrupt');
      const tracePath = join(dir, 'trace.jsonl');
      writeFileSync(tracePath, content);
      const before = readFileSync(tracePath);
      const operations: Array<[string, (writer: TraceWriter) => unknown]> = [
        ['ensureSessionStart', (writer) => writer.ensureSessionStart()],
        [
          'append',
          (writer) =>
            writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
        ],
        ['close', (writer) => writer.close('ok')],
      ];
      for (const [opName, operation] of operations) {
        const writer = makeWriter(tracePath, { sessionId: 'probe' });
        const error = expectWriterError(
          () => operation(writer),
          'TRACE_WRITER_CORRUPT_TRACE'
        );
        expectFixedMessage(error.message, [dir, tracePath, 'probe', label]);
        expectUnchanged(tracePath, before);
        expect(writer.getEventsWritten()).toBe(0);
        expect(listResidue(dir)).toEqual([]);
        expect(opName.length).toBeGreaterThan(0);
      }
    }
  });

  it('rejects a half-written trailing line without changing bytes', () => {
    const dir = freshDir('half-line');
    const tracePath = join(dir, 'trace.jsonl');
    writeFileSync(tracePath, startLine('half'));
    const before = readFileSync(tracePath);
    const operations: Array<(writer: TraceWriter) => unknown> = [
      (writer) => writer.ensureSessionStart(),
      (writer) =>
        writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      (writer) => writer.close('ok'),
    ];
    for (const operation of operations) {
      const writer = makeWriter(tracePath, { sessionId: 'half' });
      const error = expectWriterError(() => operation(writer), 'TRACE_WRITER_IO_ERROR');
      expectFixedMessage(error.message, [dir, tracePath, 'half']);
      expectUnchanged(tracePath, before);
      expect(listResidue(dir)).toEqual([]);
    }
  });

  it('enforces the 10,000 event per-session limit at the exact boundary', () => {
    const dir = freshDir('limit-session');
    const tracePath = join(dir, 'trace.jsonl');
    writeFileSync(tracePath, `${buildSessionLines('s10k', 9999).join('\n')}\n`);
    const writer = makeWriter(tracePath, { sessionId: 's10k' });
    const event = writer.append({
      kind: 'skill_activated',
      skillId: HEX12_A,
      activationMode: 'trigger',
    });
    expect(event.sequence).toBe(9999);
    expect(writer.getEventsWritten()).toBe(1);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(10_000);
    expect(parsed.droppedEvents.total).toBe(0);
    const before = readFileSync(tracePath);
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_EVENT_LIMIT'
    );
    expectUnchanged(tracePath, before);
    expectWriterError(() => writer.close('ok'), 'TRACE_WRITER_EVENT_LIMIT');
    expect(writer.isClosed()).toBe(false);
    expectUnchanged(tracePath, before);
    expect(listResidue(dir)).toEqual([]);
  });

  it('enforces the 50,000 global event limit and rolls back batches that cross it', () => {
    const dir = freshDir('limit-global');
    const tracePath = join(dir, 'trace.jsonl');
    const baseLines: string[] = [];
    for (let i = 0; i < 4; i += 1) baseLines.push(...buildSessionLines(`bulk${i}`, 10_000));
    baseLines.push(...buildSessionLines('bulk4', 9999));
    const baseContent = `${baseLines.join('\n')}\n`;

    writeFileSync(tracePath, baseContent);
    const writer = makeWriter(tracePath, { sessionId: 'bulk4' });
    const event = writer.append({
      kind: 'skill_activated',
      skillId: HEX12_A,
      activationMode: 'trigger',
    });
    expect(event.sequence).toBe(9999);
    expect(writer.getEventsWritten()).toBe(1);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(50_000);
    expect(parsed.droppedEvents.total).toBe(0);
    const before = readFileSync(tracePath);
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_EVENT_LIMIT'
    );
    expectUnchanged(tracePath, before);
    expect(listResidue(dir)).toEqual([]);

    const tracePath2 = join(dir, 'trace2.jsonl');
    writeFileSync(tracePath2, baseContent);
    const before2 = readFileSync(tracePath2);
    const freshWriter = makeWriter(tracePath2, { sessionId: 'fresh' });
    expectWriterError(
      () =>
        freshWriter.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_EVENT_LIMIT'
    );
    expectUnchanged(tracePath2, before2);
    expect(freshWriter.getEventsWritten()).toBe(0);
    expect(listResidue(dir)).toEqual([]);
  });

  it('enforces the 10 MiB file limit for appends and oversized existing files', () => {
    const dir = freshDir('limit-bytes');
    const tracePath = join(dir, 'trace.jsonl');
    const start = startLine('big');
    const startBytes = Buffer.byteLength(start, 'utf8');
    const nearPad = MAX_TRACE_BYTES - 34 - startBytes;
    writeFileSync(tracePath, `${start}\n${' '.repeat(nearPad)}\n`);
    expect(statSync(tracePath).size).toBe(MAX_TRACE_BYTES - 32);
    const writer = makeWriter(tracePath, { sessionId: 'big' });
    writer.ensureSessionStart();
    expect(writer.getEventsWritten()).toBe(0);
    const before = readFileSync(tracePath);
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_TOO_LARGE'
    );
    expectUnchanged(tracePath, before);
    expect(listResidue(dir)).toEqual([]);

    const overPath = join(dir, 'over.jsonl');
    const overPad = MAX_TRACE_BYTES + 1 - startBytes - 2;
    writeFileSync(overPath, `${start}\n${' '.repeat(overPad)}\n`);
    expect(statSync(overPath).size).toBe(MAX_TRACE_BYTES + 1);
    const beforeOver = readFileSync(overPath);
    const overWriter = makeWriter(overPath, { sessionId: 'big' });
    expectWriterError(() => overWriter.ensureSessionStart(), 'TRACE_WRITER_TOO_LARGE');
    expectUnchanged(overPath, beforeOver);
    expect(listResidue(dir)).toEqual([]);
  });

  it('enforces the 100,000 physical line limit at the exact boundary', () => {
    const dir = freshDir('limit-lines');
    const tracePath = join(dir, 'trace.jsonl');
    writeFileSync(tracePath, `${startLine('lines')}\n${'\n'.repeat(99_998)}`);
    expect(readFileSync(tracePath, 'utf8').split('\n').length - 1).toBe(99_999);
    const writer = makeWriter(tracePath, { sessionId: 'lines' });
    const event = writer.append({
      kind: 'skill_activated',
      skillId: HEX12_A,
      activationMode: 'trigger',
    });
    expect(event.sequence).toBe(1);
    expect(writer.getEventsWritten()).toBe(1);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(2);
    expect(parsed.droppedEvents.total).toBe(0);
    const before = readFileSync(tracePath);
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_TOO_LARGE'
    );
    expectUnchanged(tracePath, before);
    expect(listResidue(dir)).toEqual([]);
  });

  it('rolls back a partially written batch and reports TRACE_WRITER_IO_ERROR', async () => {
    const dir = freshDir('rollback');
    const tracePath = join(dir, 'trace.jsonl');
    const seed = makeWriter(tracePath, { sessionId: 'seed' });
    seed.close('ok');
    const before = readFileSync(tracePath);
    const result = await runChild(rollbackChildScript, [bundlePath, tracePath]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const payload = JSON.parse(result.stdout);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('TRACE_WRITER_IO_ERROR');
    expect(payload.eventsWritten).toBe(0);
    expectFixedMessage(payload.message, [dir, tracePath, 'rollback', 'ROLLBACK_MARKER']);
    expectUnchanged(tracePath, before);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(2);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(listResidue(dir)).toEqual([]);
  });
});

describe('TraceWriter state transitions, sequence, eventId and timestamps', () => {
  it('writes every appendable event kind, preserves timestampMs on the wire and round-trips through parseTraceText', () => {
    const dir = freshDir('full-output');
    const tracePath = join(dir, 'trace.jsonl');
    const writer = makeWriter(tracePath, {
      sessionId: 'full',
      agent: 'codex',
      runtimeStartupTokens: 1234,
    });
    expect(writer.isClosed()).toBe(false);
    expect(writer.getEventsWritten()).toBe(0);
    writer.ensureSessionStart();
    writer.ensureSessionStart();
    expect(writer.getEventsWritten()).toBe(1);
    const ts = 1_700_000_000_000;
    const e1 = writer.append({
      kind: 'instruction_loaded',
      instructionId: HEX12_B,
      tier: 'always-loaded',
      tokens: 321,
      turnId: 'turn-1',
      timestampMs: ts,
    });
    const e2 = writer.append({
      kind: 'skill_activated',
      skillId: HEX12_A,
      activationMode: 'explicit',
      turnId: 'turn-1',
      timestampMs: ts + 1,
    });
    const e3 = writer.append({
      kind: 'mcp_started',
      mcpServerId: HEX12_B,
      ok: true,
      durationMs: 42,
      turnId: 'turn-2',
    });
    const e4 = writer.append({
      kind: 'mcp_started',
      mcpServerId: HEX12_B,
      ok: false,
      durationMs: 600_000,
      failureCode: 'timeout',
    });
    const e5 = writer.append({
      kind: 'mcp_called',
      mcpServerId: HEX12_B,
      ok: true,
      durationMs: 0,
    });
    const e6 = writer.append({
      kind: 'mcp_called',
      mcpServerId: HEX12_B,
      ok: false,
      durationMs: 10,
      failureCode: 'tool_error',
      timestampMs: ts + 2,
    });
    const end = writer.close('aborted');
    expect(end?.sequence).toBe(7);
    expect(writer.getEventsWritten()).toBe(8);
    expect(writer.isClosed()).toBe(true);
    expect(e1.sequence).toBe(1);
    expect(e1.eventId).toBe(shortHash('event:full:1'));
    expect(e1.timestampMs).toBe(ts);
    expect(e2.timestampMs).toBe(ts + 1);
    expect(Object.prototype.hasOwnProperty.call(e3, 'timestampMs')).toBe(false);
    expect(e6.timestampMs).toBe(ts + 2);
    expect(e6.eventId).toBe(shortHash('event:full:6'));
    expect(writer.close('ok')).toBeNull();
    expectWriterError(() => writer.ensureSessionStart(), 'TRACE_WRITER_SESSION_CLOSED');
    expectWriterError(
      () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_SESSION_CLOSED'
    );
    expect(writer.getEventsWritten()).toBe(8);

    const wire = readFileSync(tracePath, 'utf8');
    const lines = wire.trimEnd().split('\n');
    expect(lines).toHaveLength(8);
    expect(lines[0]).not.toContain('timestampMs');
    expect(lines[1]).toContain(`"timestampMs":${ts}`);
    expect(lines[7]).not.toContain('timestampMs');
    const parsed = parseTraceText(wire);
    expect(parsed.meta.acceptedEvents).toBe(8);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events).toHaveLength(8);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].complete).toBe(true);
    expect(parsed.sessions[0].endStatus).toBe('aborted');
    expect(parsed.sessions[0].eventCount).toBe(8);
    for (const event of parsed.events) {
      expect(Object.prototype.hasOwnProperty.call(event, 'timestampMs')).toBe(false);
      expect(event.eventId).toBe(shortHash(`event:full:${event.sequence}`));
    }
    expect(parsed.events.map((event) => event.kind)).toEqual([
      'session_start',
      'instruction_loaded',
      'skill_activated',
      'mcp_started',
      'mcp_started',
      'mcp_called',
      'mcp_called',
      'session_end',
    ]);
    expect(parsed.events[1].turnId).toBe('turn-1');
    expect(listResidue(dir)).toEqual([]);
  });

  it('continues an existing trace across writer instances and enforces closed sessions', () => {
    const dir = freshDir('continuation');
    const tracePath = join(dir, 'trace.jsonl');
    const writer1 = makeWriter(tracePath, { sessionId: 'cont' });
    const first = writer1.append({
      kind: 'skill_activated',
      skillId: HEX12_A,
      activationMode: 'trigger',
    });
    expect(first.sequence).toBe(1);
    expect(writer1.getEventsWritten()).toBe(2);

    const writer2 = makeWriter(tracePath, { sessionId: 'cont' });
    const second = writer2.append({
      kind: 'instruction_loaded',
      instructionId: HEX12_B,
      tier: 'conditional',
      tokens: 12,
    });
    expect(second.sequence).toBe(2);
    expect(second.eventId).toBe(shortHash('event:cont:2'));
    const end = writer2.close('ok');
    expect(end?.sequence).toBe(3);
    expect(writer2.getEventsWritten()).toBe(2);
    expect(writer2.isClosed()).toBe(true);
    expect(writer2.close('error')).toBeNull();
    expectWriterError(
      () => writer2.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_SESSION_CLOSED'
    );
    expectWriterError(
      () => writer1.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_SESSION_CLOSED'
    );

    const writer3 = makeWriter(tracePath, { sessionId: 'cont' });
    expectWriterError(() => writer3.ensureSessionStart(), 'TRACE_WRITER_SESSION_CLOSED');
    expectWriterError(
      () => writer3.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
      'TRACE_WRITER_SESSION_CLOSED'
    );
    expect(writer3.close('ok')).toBeNull();
    expect(writer3.isClosed()).toBe(true);
    expect(writer3.getEventsWritten()).toBe(0);

    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(4);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.sessions[0].complete).toBe(true);
    expect(parsed.sessions[0].eventCount).toBe(4);
    expect(parsed.events.map((event) => event.sequence)).toEqual([0, 1, 2, 3]);
    for (const event of parsed.events) {
      expect(event.eventId).toBe(shortHash(`event:cont:${event.sequence}`));
    }
    expect(listResidue(dir)).toEqual([]);
  });

  it('writes start and end when closing an unstarted session and validates close status first', () => {
    const parent = join(freshDir('close-unstarted'), 'not-created');
    const tracePath = join(parent, 'trace.jsonl');
    const writer = makeWriter(tracePath, { sessionId: 'closer' });
    expectWriterError(
      () => writer.close('done' as Parameters<TraceWriter['close']>[0]),
      'TRACE_WRITER_INVALID_EVENT'
    );
    expect(existsSync(parent)).toBe(false);
    expect(writer.isClosed()).toBe(false);
    const end = writer.close('error');
    expect(end?.sequence).toBe(1);
    expect(end?.kind).toBe('session_end');
    expect(writer.getEventsWritten()).toBe(2);
    expect(writer.isClosed()).toBe(true);
    expect(writer.close('ok')).toBeNull();
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.acceptedEvents).toBe(2);
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events.map((event) => event.kind)).toEqual(['session_start', 'session_end']);
    expect(parsed.events.map((event) => event.sequence)).toEqual([0, 1]);
    expect(parsed.sessions[0].endStatus).toBe('error');
  });

  it('rejects mismatched session metadata and duplicate eventIds without writing bytes', () => {
    const dir = freshDir('metadata');
    const tracePath = join(dir, 'trace.jsonl');
    const seed = makeWriter(tracePath, { sessionId: 'meta' });
    seed.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' });
    const before = readFileSync(tracePath);
    const mismatches: Array<Partial<TraceWriterOpenOptions>> = [
      { agent: 'codex' },
      { baselineFingerprint: 'b'.repeat(64) },
      { tokenEstimatorVersion: 'other-v1' },
    ];
    for (const overrides of mismatches) {
      const writer = makeWriter(tracePath, { sessionId: 'meta', ...overrides });
      expectWriterError(
        () => writer.append({ kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger' }),
        'TRACE_WRITER_INVALID_EVENT'
      );
      expectWriterError(() => writer.ensureSessionStart(), 'TRACE_WRITER_INVALID_EVENT');
      expectWriterError(() => writer.close('ok'), 'TRACE_WRITER_INVALID_EVENT');
      expect(writer.isClosed()).toBe(false);
      expect(writer.getEventsWritten()).toBe(0);
      expectUnchanged(tracePath, before);
      expect(listResidue(dir)).toEqual([]);
    }

    const collisionPath = join(dir, 'collision.jsonl');
    const collisionId = shortHash('event:target:1');
    const collisionContent =
      `${JSON.stringify({
        schemaVersion: 1,
        eventId: collisionId,
        sessionId: 'other',
        sequence: 0,
        kind: 'session_start',
        agent: 'claude',
        baselineFingerprint: FP,
        tokenEstimatorVersion: EST,
      })}\n` +
      `${JSON.stringify({
        schemaVersion: 1,
        eventId: 'other-e1',
        sessionId: 'other',
        sequence: 1,
        kind: 'skill_activated',
        skillId: HEX12_A,
        activationMode: 'trigger',
      })}\n`;
    writeFileSync(collisionPath, collisionContent);
    const collisionBefore = readFileSync(collisionPath);
    const collisionWriter = makeWriter(collisionPath, { sessionId: 'target' });
    expectWriterError(
      () =>
        collisionWriter.append({
          kind: 'skill_activated',
          skillId: HEX12_A,
          activationMode: 'trigger',
        }),
      'TRACE_WRITER_INVALID_EVENT'
    );
    expectUnchanged(collisionPath, collisionBefore);
    expect(collisionWriter.getEventsWritten()).toBe(0);
    expect(listResidue(dir)).toEqual([]);
  });

  it('rejects invalid append inputs before touching the filesystem', () => {
    const parent = join(freshDir('invalid-events'), 'not-created');
    const tracePath = join(parent, 'trace.jsonl');
    const writer = makeWriter(tracePath, { sessionId: 'invalid' });
    const invalidInputs: unknown[] = [
      null,
      [],
      'x',
      { kind: 'session_start', agent: 'claude', baselineFingerprint: FP, tokenEstimatorVersion: EST },
      { kind: 'session_end', status: 'ok' },
      { kind: 'skill_activated' },
      { kind: 'skill_activated', skillId: HEX12_A },
      { kind: 'skill_activated', skillId: 'bad', activationMode: 'trigger' },
      { kind: 'skill_activated', skillId: HEX12_A, activationMode: 'auto' },
      { kind: 'instruction_loaded', instructionId: HEX12_B, tier: 'eager', tokens: 1 },
      {
        kind: 'mcp_started',
        mcpServerId: HEX12_B,
        ok: true,
        durationMs: 1,
        failureCode: 'timeout',
      },
      { kind: 'mcp_started', mcpServerId: HEX12_B, ok: false, durationMs: 1 },
      { kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger', extra: 1 },
      { kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger', turnId: 'bad id' },
      {
        kind: 'skill_activated',
        skillId: HEX12_A,
        activationMode: 'trigger',
        timestampMs: 1.5,
      },
      {
        kind: 'skill_activated',
        skillId: HEX12_A,
        activationMode: 'trigger',
        timestampMs: -1,
      },
    ];
    for (const input of invalidInputs) {
      expectWriterError(
        () => writer.append(input as Parameters<TraceWriter['append']>[0]),
        'TRACE_WRITER_INVALID_EVENT'
      );
      expect(existsSync(parent)).toBe(false);
      expect(writer.getEventsWritten()).toBe(0);
    }
    const valid = writer.append({
      kind: 'skill_activated',
      skillId: HEX12_A,
      activationMode: 'trigger',
    });
    expect(valid.sequence).toBe(1);
    expect(writer.getEventsWritten()).toBe(2);
    expect(existsSync(tracePath)).toBe(true);
  });

  it('keeps fixed error messages free of paths and identifiers', () => {
    const dir = freshDir('no-leak');
    const tracePath = join(dir, 'secret-trace-name.jsonl');
    const secrets = [dir, tracePath, 'secret-trace-name.jsonl', 'secret-session', HEX12_A];
    const invalid = expectWriterError(
      () => makeWriter(tracePath, { sessionId: 'secret-session', tracePath: '' }),
      'TRACE_WRITER_INVALID_ARGUMENT'
    );
    expectFixedMessage(invalid.message, secrets);
    writeFileSync(tracePath, 'not json\n');
    const corrupt = expectWriterError(
      () =>
        makeWriter(tracePath, { sessionId: 'secret-session' }).append({
          kind: 'skill_activated',
          skillId: HEX12_A,
          activationMode: 'trigger',
        }),
      'TRACE_WRITER_CORRUPT_TRACE'
    );
    expectFixedMessage(corrupt.message, secrets);
    writeFileSync(tracePath, startLine('secret-session'));
    const half = expectWriterError(
      () => makeWriter(tracePath, { sessionId: 'secret-session' }).ensureSessionStart(),
      'TRACE_WRITER_IO_ERROR'
    );
    expectFixedMessage(half.message, secrets);
    const timeoutDir = freshDir('no-leak-lock');
    const timeoutTrace = join(timeoutDir, 'secret-trace-name.jsonl');
    mkdirSync(`${timeoutTrace}.lock`);
    const timeout = expectWriterError(
      () =>
        makeWriter(timeoutTrace, {
          sessionId: 'secret-session',
          lockTimeoutMs: 1000,
          staleLockMs: 1000,
        }).ensureSessionStart(),
      'TRACE_WRITER_LOCK_TIMEOUT'
    );
    expectFixedMessage(timeout.message, [...secrets, timeoutDir, timeoutTrace]);
  });
});

describe('validateTraceEventLine pure schema validation', () => {
  const startObject = {
    schemaVersion: 1,
    eventId: 'evt-0',
    sessionId: 's1',
    sequence: 0,
    kind: 'session_start',
    agent: 'claude',
    baselineFingerprint: FP,
    tokenEstimatorVersion: EST,
  };
  const instructionObject = {
    schemaVersion: 1,
    eventId: 'evt-i',
    sessionId: 's1',
    sequence: 1,
    kind: 'instruction_loaded',
    instructionId: HEX12_B,
    tier: 'conditional',
    tokens: 10,
    turnId: 'turn-1',
  };
  const skillObject = {
    schemaVersion: 1,
    eventId: 'evt-s',
    sessionId: 's1',
    sequence: 1,
    kind: 'skill_activated',
    skillId: HEX12_A,
    activationMode: 'trigger',
  };
  const mcpStartedObject = {
    schemaVersion: 1,
    eventId: 'evt-m',
    sessionId: 's1',
    sequence: 1,
    kind: 'mcp_started',
    mcpServerId: HEX12_B,
    ok: true,
    durationMs: 10,
  };
  const mcpCalledObject = {
    schemaVersion: 1,
    eventId: 'evt-c',
    sessionId: 's1',
    sequence: 1,
    kind: 'mcp_called',
    mcpServerId: HEX12_B,
    ok: true,
    durationMs: 0,
  };
  const endObject = {
    schemaVersion: 1,
    eventId: 'evt-e',
    sessionId: 's1',
    sequence: 1,
    kind: 'session_end',
    status: 'ok',
  };

  function rawField(
    object: Record<string, unknown>,
    key: string,
    rawValue: string
  ): string {
    const clone = { ...object };
    delete clone[key];
    const json = JSON.stringify(clone);
    return `${json.slice(0, -1)},${JSON.stringify(key)}:${rawValue}}`;
  }

  function without(
    object: Record<string, unknown>,
    key: string
  ): Record<string, unknown> {
    const clone = { ...object };
    delete clone[key];
    return clone;
  }

  it('accepts valid lines for every kind, optional fields and CRLF endings', () => {
    const positives: Array<[string, string]> = [
      ['session_start', JSON.stringify(startObject)],
      [
        'session_start timestampMs',
        JSON.stringify({ ...startObject, runtimeStartupTokens: 0, timestampMs: 1_700_000_000_000 }),
      ],
      ['instruction_loaded', JSON.stringify(instructionObject)],
      ['skill_activated', JSON.stringify({ ...skillObject, activationMode: 'startup' })],
      ['skill_activated explicit', JSON.stringify({ ...skillObject, activationMode: 'explicit' })],
      ['mcp_started ok', JSON.stringify(mcpStartedObject)],
      [
        'mcp_started failure',
        JSON.stringify({
          ...mcpStartedObject,
          ok: false,
          durationMs: 600_000,
          failureCode: 'spawn_error',
        }),
      ],
      ['mcp_called ok', JSON.stringify({ ...mcpCalledObject, durationMs: 123 })],
      [
        'mcp_called failure',
        JSON.stringify({ ...mcpCalledObject, ok: false, failureCode: 'tool_error' }),
      ],
      ['session_end ok', JSON.stringify(endObject)],
      ['session_end error', JSON.stringify({ ...endObject, status: 'error' })],
      ['session_end aborted', JSON.stringify({ ...endObject, status: 'aborted' })],
    ];
    for (const [label, line] of positives) {
      const event = validateTraceEventLine(line);
      expect(event, label).not.toBeNull();
      expect(event?.schemaVersion).toBe(1);
      expect(Object.prototype.hasOwnProperty.call(event, 'timestampMs')).toBe(false);
      expect(validateTraceEventLine(`${line}\r`)?.eventId).toBe(event?.eventId);
    }
    expect(validateTraceEventLine('   ')).toBeNull();
    expect(validateTraceEventLine('\t')).toBeNull();
    expect(validateTraceEventLine('\r')).toBeNull();
    expect(validateTraceEventLine('')).toBeNull();
  });

  it('is stateless: it accepts orphan non-start lines and repeated eventIds', () => {
    const orphan = validateTraceEventLine(
      JSON.stringify({ ...skillObject, sequence: 99, sessionId: 'never-seen' })
    );
    expect(orphan?.kind).toBe('skill_activated');
    expect(orphan?.sequence).toBe(99);
    const duplicate = JSON.stringify(endObject);
    expect(validateTraceEventLine(duplicate)).not.toBeNull();
    expect(validateTraceEventLine(duplicate)).not.toBeNull();
  });

  it('rejects malformed, out-of-range and cross-field invalid lines', () => {
    const tooManyFields: Record<string, unknown> = { ...endObject };
    for (let i = 0; i < 11; i += 1) tooManyFields[`extra${i}`] = i;
    const unpairedSurrogateLine = `${JSON.stringify(endObject).slice(0, -1)},"turnId":"\uD800"}`;
    const negatives: Array<[string, string]> = [
      ['blank', '   '],
      ['invalid JSON', '{'],
      ['trailing content', `${JSON.stringify(endObject)} x`],
      [
        'duplicate keys',
        '{"schemaVersion":1,"schemaVersion":1,"eventId":"evt-e","sessionId":"s1","sequence":1,"kind":"session_end","status":"ok"}',
      ],
      ['array root', '[]'],
      ['missing schemaVersion', JSON.stringify(without(endObject, 'schemaVersion'))],
      ['schemaVersion 2', JSON.stringify({ ...endObject, schemaVersion: 2 })],
      ['schemaVersion 1.0', rawField(endObject, 'schemaVersion', '1.0')],
      ['schemaVersion string', JSON.stringify({ ...endObject, schemaVersion: '1' })],
      ['unknown kind', JSON.stringify({ ...endObject, kind: 'foo' })],
      ['kind wrong type', JSON.stringify({ ...endObject, kind: 1 })],
      ['unknown field', JSON.stringify({ ...endObject, extra: 'x' })],
      ['nested object', JSON.stringify({ ...startObject, agent: { name: 'claude' } })],
      ['array value', JSON.stringify({ ...skillObject, activationMode: ['trigger'] })],
      ['too many fields', JSON.stringify(tooManyFields)],
      ['string too long', JSON.stringify({ ...endObject, turnId: 'a'.repeat(257) })],
      ['line too long', 'x'.repeat(4097)],
      ['unpaired surrogate', unpairedSurrogateLine],
      ['eventId invalid', JSON.stringify({ ...endObject, eventId: 'bad id' })],
      ['sessionId invalid', JSON.stringify({ ...endObject, sessionId: 'bad id' })],
      ['sequence negative', JSON.stringify({ ...endObject, sequence: -1 })],
      ['sequence 1.0', rawField(endObject, 'sequence', '1.0')],
      ['turnId invalid', JSON.stringify({ ...endObject, turnId: 'bad id' })],
      ['turnId too long', JSON.stringify({ ...endObject, turnId: 'a'.repeat(65) })],
      ['timestampMs negative', JSON.stringify({ ...endObject, timestampMs: -1 })],
      ['timestampMs fractional', JSON.stringify({ ...endObject, timestampMs: 1.5 })],
      ['timestampMs exponent', rawField(endObject, 'timestampMs', '1e3')],
      ['timestampMs string', JSON.stringify({ ...endObject, timestampMs: '1000' })],
      ['skillId invalid', JSON.stringify({ ...skillObject, skillId: '0123456789ag' })],
      ['activationMode invalid', JSON.stringify({ ...skillObject, activationMode: 'auto' })],
      ['mcpServerId invalid', JSON.stringify({ ...mcpStartedObject, mcpServerId: 'xyz' })],
      ['ok string', JSON.stringify({ ...mcpStartedObject, ok: 'true' })],
      ['ok number', JSON.stringify({ ...mcpStartedObject, ok: 1 })],
      ['duration negative', JSON.stringify({ ...mcpStartedObject, durationMs: -1 })],
      ['duration above max', JSON.stringify({ ...mcpStartedObject, durationMs: 600_001 })],
      ['duration 1.0', rawField(mcpStartedObject, 'durationMs', '10.0')],
      ['failureCode invalid', JSON.stringify({ ...mcpStartedObject, ok: false, failureCode: 'boom' })],
      [
        'ok true with failureCode',
        JSON.stringify({ ...mcpStartedObject, ok: true, failureCode: 'timeout' }),
      ],
      ['ok false without failureCode', JSON.stringify({ ...mcpStartedObject, ok: false })],
      [
        'mcp_called ok false without failureCode',
        JSON.stringify({ ...mcpCalledObject, ok: false }),
      ],
      ['session_end status invalid', JSON.stringify({ ...endObject, status: 'done' })],
      ['session_start missing agent', JSON.stringify(without(startObject, 'agent'))],
      [
        'session_start startup tokens too large',
        JSON.stringify({ ...startObject, runtimeStartupTokens: 1_000_001 }),
      ],
      [
        'session_start fingerprint invalid',
        JSON.stringify({ ...startObject, baselineFingerprint: 'a'.repeat(63) }),
      ],
      [
        'session_start estimator invalid',
        JSON.stringify({ ...startObject, tokenEstimatorVersion: 'bad/version' }),
      ],
      ['instruction tier invalid', JSON.stringify({ ...instructionObject, tier: 'eager' })],
      ['instruction tokens negative', JSON.stringify({ ...instructionObject, tokens: -1 })],
      ['instruction tokens above max', JSON.stringify({ ...instructionObject, tokens: 1_000_001 })],
      ['instructionId invalid', JSON.stringify({ ...instructionObject, instructionId: 'xyz' })],
    ];
    for (const [label, line] of negatives) {
      expect(validateTraceEventLine(line), label).toBeNull();
    }
  });
});

function compileTimeTraceEventInputAssertions(): void {
  const valid: TraceEventInput[] = [
    { kind: 'instruction_loaded', instructionId: HEX12_A, tier: 'always-loaded', tokens: 1 },
    {
      kind: 'instruction_loaded',
      instructionId: HEX12_A,
      tier: 'conditional',
      tokens: 2,
      turnId: 'turn-1',
      timestampMs: 1,
    },
    { kind: 'skill_activated', skillId: HEX12_B, activationMode: 'trigger' },
    {
      kind: 'skill_activated',
      skillId: HEX12_B,
      activationMode: 'startup',
      turnId: 'turn-2',
      timestampMs: 0,
    },
    { kind: 'skill_activated', skillId: HEX12_B, activationMode: 'explicit' },
    { kind: 'mcp_started', mcpServerId: HEX12_A, ok: true, durationMs: 0 },
    {
      kind: 'mcp_started',
      mcpServerId: HEX12_A,
      ok: false,
      durationMs: 10,
      failureCode: 'timeout',
    },
    {
      kind: 'mcp_called',
      mcpServerId: HEX12_A,
      ok: true,
      durationMs: 1,
      turnId: 'turn-3',
      timestampMs: 2,
    },
    {
      kind: 'mcp_called',
      mcpServerId: HEX12_A,
      ok: false,
      durationMs: 1,
      failureCode: 'tool_error',
    },
  ];
  void valid;
  // @ts-expect-error session_start is not an appendable TraceEventInput
  const start: TraceEventInput = { kind: 'session_start', agent: 'claude', baselineFingerprint: FP, tokenEstimatorVersion: EST };
  // @ts-expect-error session_end is not an appendable TraceEventInput
  const end: TraceEventInput = { kind: 'session_end', status: 'ok' };
  // @ts-expect-error skill_activated requires skillId and activationMode
  const missingSkill: TraceEventInput = { kind: 'skill_activated' };
  // @ts-expect-error skill_activated requires activationMode
  const missingMode: TraceEventInput = { kind: 'skill_activated', skillId: HEX12_A };
  // @ts-expect-error instruction_loaded requires instructionId, tier and tokens
  const missingInstruction: TraceEventInput = { kind: 'instruction_loaded' };
  // @ts-expect-error instruction_loaded requires tokens
  const missingTokens: TraceEventInput = { kind: 'instruction_loaded', instructionId: HEX12_A, tier: 'always-loaded' };
  // @ts-expect-error mcp_started requires mcpServerId, ok and durationMs
  const missingMcp: TraceEventInput = { kind: 'mcp_started' };
  // @ts-expect-error mcp_called requires durationMs
  const missingDuration: TraceEventInput = { kind: 'mcp_called', mcpServerId: HEX12_A, ok: true };
  // @ts-expect-error activationMode must be a valid literal
  const badMode: TraceEventInput = { kind: 'skill_activated', skillId: HEX12_A, activationMode: 'auto' };
  // @ts-expect-error ok must be boolean
  const badOk: TraceEventInput = { kind: 'mcp_started', mcpServerId: HEX12_A, ok: 'yes', durationMs: 0 };
  // @ts-expect-error extra properties are rejected
  const extra: TraceEventInput = { kind: 'skill_activated', skillId: HEX12_A, activationMode: 'trigger', extra: true };
  void [start, end, missingSkill, missingMode, missingInstruction, missingTokens];
  void [missingMcp, missingDuration, badMode, badOk, extra];
}

describe('TraceEventInput compile-time contract', () => {
  it('keeps the compile-time assertion helper reachable', () => {
    expect(typeof compileTimeTraceEventInputAssertions).toBe('function');
  });
});

function writeRigFixture(
  root: string,
  skillName: string,
  description: string
): void {
  mkdirSync(join(root, '.claude', 'skills', skillName), { recursive: true });
  writeFileSync(join(root, '.claude', 'CLAUDE.md'), '# Instructions\n');
  writeFileSync(
    join(root, '.claude', 'skills', skillName, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: ${description}\n---\n# Body\n`
  );
}

describe('createAdapterContext', () => {
  it('scans full inventory, builds a project/global baseline and keeps fullInventory fingerprinting', () => {
    const projectDir = freshDir('ctx-project');
    const fakeHome = freshDir('ctx-home');
    writeRigFixture(projectDir, 'proj-skill', 'Project skill');
    writeRigFixture(fakeHome, 'global-skill', 'Global skill');
    writeFileSync(join(projectDir, 'CLAUDE.md'), '# Project instructions\n');

    const ctx = createAdapterContext({ projectDir, homeDir: fakeHome, env: {} });
    const fullNames = ctx.fullInventory.skills.map((skill) => skill.name).sort();
    expect(fullNames).toEqual(['global-skill', 'proj-skill']);
    expect(ctx.baselineInventory.skills.map((skill) => skill.name).sort()).toEqual([
      'global-skill',
      'proj-skill',
    ]);
    expect(ctx.baseline.generatedAt).toBeNull();
    expect(ctx.baselineFingerprint).toBe(computeBaselineFingerprint(ctx.fullInventory));
    expect(ctx.tokenEstimatorVersion).toBe(EST);
    expect(ctx.redactOptions).toEqual(getLocalRedactOptions(ctx.fullInventory));
    expect(ctx.redactOptions.homeDirs).toContain(fakeHome);
    expect(ctx.fullInventory.projectRoot).toBe(ctx.projectRoot);

    const projectOnly = createAdapterContext({
      projectDir,
      homeDir: fakeHome,
      env: {},
      projectOnly: true,
    });
    expect(projectOnly.fullInventory.skills.map((skill) => skill.name).sort()).toEqual([
      'global-skill',
      'proj-skill',
    ]);
    expect(projectOnly.baselineInventory.skills.map((skill) => skill.name)).toEqual([
      'proj-skill',
    ]);
    expect(projectOnly.baseline.generatedAt).toBeNull();
    expect(projectOnly.baselineFingerprint).toBe(
      computeBaselineFingerprint(projectOnly.fullInventory)
    );
    expect(projectOnly.baselineFingerprint).not.toBe(
      computeBaselineFingerprint(projectOnly.baselineInventory)
    );

    const globalOnly = createAdapterContext({
      projectDir,
      homeDir: fakeHome,
      env: {},
      globalOnly: true,
    });
    expect(globalOnly.fullInventory.skills.map((skill) => skill.name).sort()).toEqual([
      'global-skill',
      'proj-skill',
    ]);
    expect(globalOnly.baselineInventory.skills.map((skill) => skill.name)).toEqual([
      'global-skill',
    ]);
    expect(globalOnly.baselineFingerprint).toBe(
      computeBaselineFingerprint(globalOnly.fullInventory)
    );
    expect(globalOnly.baselineFingerprint).not.toBe(
      computeBaselineFingerprint(globalOnly.baselineInventory)
    );
  });

  it('rejects projectOnly plus globalOnly with AdapterError without leaking TraceInputError', () => {
    const projectDir = freshDir('ctx-flags');
    const fakeHome = freshDir('ctx-flags-home');
    const error = expectAdapterError(
      () =>
        createAdapterContext({
          projectDir,
          homeDir: fakeHome,
          env: {},
          projectOnly: true,
          globalOnly: true,
        }),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expect(error).not.toBeInstanceOf(TraceInputError);
    expectFixedMessage(error.message, [projectDir, fakeHome]);
  });

  it('rejects invalid projectDir values with a fixed AdapterError message', () => {
    const fakeHome = freshDir('ctx-invalid-home');
    const fileDir = freshDir('ctx-invalid-file');
    const filePath = join(fileDir, 'not-a-dir.txt');
    writeFileSync(filePath, 'x');
    const missing = join(workRoot, 'ctx-missing-dir');
    const badValues: unknown[] = ['', '   ', 'bad\0path', missing, filePath, null];
    for (const bad of badValues) {
      const error = expectAdapterError(
        () =>
          createAdapterContext({
            projectDir: bad as string,
            homeDir: fakeHome,
            env: {},
          }),
        'ADAPTER_INVALID_ARGUMENT'
      );
      expect(error).not.toBeInstanceOf(TraceInputError);
      expectFixedMessage(error.message, [missing, filePath, fileDir, fakeHome]);
    }
  });
});

function fixtureSkill(
  id: string,
  agent: SkillRecord['agent'],
  scope: SkillRecord['scope'],
  name: string,
  overrides: Partial<SkillRecord> = {}
): SkillRecord {
  return {
    id,
    agent,
    scope,
    dirName: name,
    path: `${scope === 'project' ? '.claude' : '~/.claude'}/skills/${id}/SKILL.md`,
    skillDirPath: `${scope === 'project' ? '.claude' : '~/.claude'}/skills/${id}`,
    canonicalRealpathHash: '1'.repeat(64),
    viaSymlink: false,
    hasFrontmatter: true,
    frontmatterValid: true,
    name,
    description: '',
    metaTokens: 1,
    bodyLineCount: 1,
    bodyTokens: 1,
    bodyContent: 'body',
    contentHash: '2'.repeat(64),
    bundleFiles: [],
    hasReferences: false,
    truncated: false,
    ...overrides,
  };
}

function fixtureMcp(
  id: string,
  agent: McpServerRecord['agent'],
  scope: McpServerRecord['scope'],
  name: string,
  overrides: Partial<McpServerRecord> = {}
): McpServerRecord {
  return {
    id,
    name,
    sourceFile: `~/.claude.json#${id}`,
    agent,
    scope,
    transport: 'stdio',
    enabled: true,
    commandDisplay: 'demo-server',
    argsCount: 0,
    urlOriginPath: null,
    configHash: '3'.repeat(64),
    estimatedTokens: 1800,
    ...overrides,
  };
}

function fixtureInventory(overrides: Partial<RigInventory> = {}): RigInventory {
  return {
    schemaVersion: '1.0',
    mode: 'full',
    projectRoot: '/Users/alice/project',
    homeDir: '/Users/alice',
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

describe('adapter resolve helpers', () => {
  it('compares strings by ASCII code unit order', () => {
    expect(compareAscii('a', 'a')).toBe(0);
    expect(compareAscii('A', 'a')).toBeLessThan(0);
    expect(compareAscii('a', 'A')).toBeGreaterThan(0);
    expect(compareAscii('claude', 'codex')).toBeLessThan(0);
    expect(compareAscii('a', 'aa')).toBeLessThan(0);
    expect(compareAscii('aa', 'a')).toBeGreaterThan(0);
  });

  it('resolves skills with preferredAgent, project scope, agent and id tie-breaks', () => {
    const inventory = fixtureInventory({
      skills: [
        fixtureSkill('s-glob-claude', 'claude', 'global', 'DEMO'),
        fixtureSkill('s-glob-codex', 'codex', 'global', 'demo'),
        fixtureSkill('s-proj-codex', 'codex', 'project', 'demo'),
        fixtureSkill('s-proj-claude-b', 'claude', 'project', 'Demo'),
        fixtureSkill('s-proj-claude-a', 'claude', 'project', 'demo '),
        fixtureSkill('s-only-proj-claude', 'claude', 'project', 'onlyglobal'),
        fixtureSkill('s-only-glob-codex', 'codex', 'global', 'OnlyGlobal'),
      ],
    });
    const defaultPick = resolveSkillByName(inventory, '  DeMo  ');
    expect(defaultPick).toMatchObject({
      id: 's-proj-claude-a',
      known: true,
      displayPath: '.claude/skills/s-proj-claude-a/SKILL.md',
      agent: 'claude',
      scope: 'project',
    });
    expect(resolveSkillByName(inventory, 'demo', 'codex').id).toBe('s-proj-codex');
    expect(resolveSkillByName(inventory, 'demo', 'pi').id).toBe('s-proj-claude-a');
    expect(resolveSkillByName(inventory, 'onlyglobal').id).toBe('s-only-proj-claude');
    expect(resolveSkillByName(inventory, 'onlyglobal', 'codex').id).toBe(
      's-only-glob-codex'
    );
    const unknown = resolveSkillByName(inventory, 'Missing');
    expect(unknown).toEqual({
      id: shortHash('skill:missing'),
      known: false,
      displayPath: null,
      agent: null,
      scope: null,
    });
    const empty = resolveSkillByName(inventory, '   ');
    expect(empty.id).toBe(shortHash('skill:'));
    expect(empty.known).toBe(false);
  });

  it('resolves MCP servers by exact match, longest suffix, and tie-breaks', () => {
    const inventory = fixtureInventory({
      mcpServers: [
        fixtureMcp('m-glob-bar-claude', 'claude', 'global', 'bar'),
        fixtureMcp('m-proj-bar-codex', 'codex', 'project', 'bar'),
        fixtureMcp('m-proj-bar-claude-b', 'claude', 'project', 'bar'),
        fixtureMcp('m-proj-bar-claude-a', 'claude', 'project', 'bar'),
        fixtureMcp('m-glob-foo-bar', 'claude', 'global', 'foo_bar'),
        fixtureMcp('m-proj-foo-bar-claude', 'claude', 'project', 'foo_bar'),
        fixtureMcp('m-proj-qux-claude', 'claude', 'project', 'qux'),
        fixtureMcp('m-exact-x-qux', 'codex', 'global', 'x_qux'),
        fixtureMcp('m-glob-baz-codex', 'codex', 'global', 'baz'),
        fixtureMcp('m-proj-baz-claude', 'claude', 'project', 'baz'),
      ],
    });
    const bar = resolveMcpServerByName(inventory, 'bar');
    expect(bar).toMatchObject({
      id: 'm-proj-bar-claude-a',
      known: true,
      displayPath: '~/.claude.json#m-proj-bar-claude-a',
      agent: 'claude',
      scope: 'project',
    });
    expect(resolveMcpServerByName(inventory, 'bar', 'codex').id).toBe('m-proj-bar-codex');
    expect(resolveMcpServerByName(inventory, 'bar', 'pi').id).toBe('m-proj-bar-claude-a');
    expect(resolveMcpServerByName(inventory, 'baz').id).toBe('m-proj-baz-claude');
    expect(resolveMcpServerByName(inventory, 'baz', 'codex').id).toBe('m-glob-baz-codex');
    expect(resolveMcpServerByName(inventory, 'plugin_foo_bar').id).toBe(
      'm-proj-foo-bar-claude'
    );
    expect(resolveMcpServerByName(inventory, 'plugin_foo_bar', 'pi').id).toBe(
      'm-proj-foo-bar-claude'
    );
    expect(resolveMcpServerByName(inventory, 'x_qux').id).toBe('m-exact-x-qux');
    const unknown = resolveMcpServerByName(inventory, 'Nope');
    expect(unknown).toEqual({
      id: shortHash('mcp:Nope'),
      known: false,
      displayPath: null,
      agent: null,
      scope: null,
    });
    expect(resolveMcpServerByName(inventory, '').id).toBe(shortHash('mcp:'));
    expect(resolveMcpServerByName(inventory, ' bar ').id).toBe(shortHash('mcp: bar '));
  });

  it('resolves launch specs only by exact name with agent and scope filters', () => {
    const inventory = fixtureInventory({
      mcpServers: [
        fixtureMcp('m-dup-claude-proj', 'claude', 'project', 'dup'),
        fixtureMcp('m-dup-codex-proj', 'codex', 'project', 'dup'),
        fixtureMcp('m-dup-claude-glob', 'claude', 'global', 'dup'),
        fixtureMcp('m-proj-other', 'claude', 'project', 'other'),
      ],
    });
    expectAdapterError(
      () => resolveMcpServerForLaunch(inventory, 'dup'),
      'MCP_SERVER_AMBIGUOUS'
    );
    expectAdapterError(
      () => resolveMcpServerForLaunch(inventory, 'dup', { agent: 'claude' }),
      'MCP_SERVER_AMBIGUOUS'
    );
    const codex = resolveMcpServerForLaunch(inventory, 'dup', { agent: 'codex' });
    expect(codex.server.id).toBe('m-dup-codex-proj');
    expect(codex.entity).toEqual({
      id: 'm-dup-codex-proj',
      known: true,
      displayPath: '~/.claude.json#m-dup-codex-proj',
      agent: 'codex',
      scope: 'project',
    });
    expect(resolveMcpServerForLaunch(inventory, 'dup', { scope: 'global' }).server.id).toBe(
      'm-dup-claude-glob'
    );
    expect(
      resolveMcpServerForLaunch(inventory, 'dup', { agent: 'claude', scope: 'project' })
        .server.id
    ).toBe('m-dup-claude-proj');
    expect(resolveMcpServerForLaunch(inventory, 'other').entity.id).toBe('m-proj-other');
    expectAdapterError(
      () => resolveMcpServerForLaunch(inventory, 'x_dup'),
      'MCP_SERVER_NOT_FOUND'
    );
    expectAdapterError(
      () => resolveMcpServerForLaunch(inventory, ''),
      'MCP_SERVER_NOT_FOUND'
    );
    expectAdapterError(
      () => resolveMcpServerForLaunch(inventory, 'dup', { agent: 'pi' }),
      'MCP_SERVER_NOT_FOUND'
    );
  });

  it('extracts Claude MCP server names from fields, tool prefixes and fallbacks', () => {
    const inventory = fixtureInventory({
      mcpServers: [
        fixtureMcp('m-alpha', 'claude', 'global', 'alpha'),
        fixtureMcp('m-alpha-tools', 'claude', 'global', 'alpha_tools'),
        fixtureMcp('m-alpha-beta', 'claude', 'global', 'alpha__beta'),
        fixtureMcp('m-beta', 'claude', 'global', 'beta'),
      ],
    });
    expect(extractClaudeMcpServerName(inventory, '  alpha  ', null)).toBe('  alpha  ');
    expect(extractClaudeMcpServerName(inventory, { name: ' beta ' }, null)).toBe(' beta ');
    expect(extractClaudeMcpServerName(inventory, 'alpha', 'mcp__beta__call')).toBe('alpha');
    expect(extractClaudeMcpServerName(inventory, { name: '   ' }, 'mcp__beta__call')).toBe(
      'beta'
    );
    expect(extractClaudeMcpServerName(inventory, { name: 123 }, 'mcp__alpha__x')).toBe(
      'alpha'
    );
    expect(extractClaudeMcpServerName(inventory, ['alpha'], 'mcp__alpha__x')).toBe(
      'alpha'
    );
    expect(extractClaudeMcpServerName(inventory, null, 'mcp__alpha__x')).toBe('alpha');
    expect(extractClaudeMcpServerName(inventory, '', 'mcp__alpha_tools__run')).toBe(
      'alpha_tools'
    );
    expect(extractClaudeMcpServerName(inventory, null, 'mcp__alpha__beta__run')).toBe(
      'alpha__beta'
    );
    expect(extractClaudeMcpServerName(inventory, null, 'mcp__unknown__tool')).toBe(
      'unknown'
    );
    expect(extractClaudeMcpServerName(inventory, null, 'mcp__single')).toBe('single');
    expect(extractClaudeMcpServerName(inventory, null, 'mcp____')).toBeNull();
    expect(extractClaudeMcpServerName(inventory, null, 'mcp__')).toBeNull();
    expect(extractClaudeMcpServerName(inventory, null, 'notmcp__alpha__x')).toBeNull();
    expect(extractClaudeMcpServerName(inventory, null, null)).toBeNull();
    expect(extractClaudeMcpServerName(inventory, null, 42)).toBeNull();
  });

  it('hashes external ids with the documented prefixes and clamps durations', () => {
    const prefixes = [
      'claude-session',
      'claude-turn',
      'codex-thread',
      'codex-stream',
      'hook-state',
    ] as const;
    for (const prefix of prefixes) {
      expect(hashExternalId(prefix, 'raw-id:with:colons')).toBe(
        shortHash(`${prefix}:raw-id:with:colons`)
      );
      expect(hashExternalId(prefix, '')).toBe(shortHash(`${prefix}:`));
    }
    expect(clampDurationMs(Number.NaN)).toBe(0);
    expect(clampDurationMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampDurationMs(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampDurationMs(-5)).toBe(0);
    expect(clampDurationMs(0)).toBe(0);
    expect(clampDurationMs(123.9)).toBe(123);
    expect(clampDurationMs(599_999.9)).toBe(599_999);
    expect(clampDurationMs(600_000)).toBe(600_000);
    expect(clampDurationMs(600_001)).toBe(600_000);
    expect(clampDurationMs(1_000_000_000)).toBe(600_000);
  });

  it('redacts absolute display paths while preserving relative and home-relative paths', () => {
    expect(redactedDisplayPath('/opt/secret/file')).toBe('<redacted-absolute-path>');
    expect(redactedDisplayPath('C:\\data\\secret')).toBe('<redacted-absolute-path>');
    expect(redactedDisplayPath('D:/data/secret')).toBe('<redacted-absolute-path>');
    expect(redactedDisplayPath('\\\\server\\share\\x')).toBe('[REDACTED_UNC_PATH]');
    expect(redactedDisplayPath('/Users/alice/project/file.md')).toBe(
      '~/project/file.md'
    );
    expect(redactedDisplayPath('/home/bob/proj')).toBe('~/proj');
    expect(
      redactedDisplayPath('/custom/home/proj/file.md', { homeDirs: ['/custom/home'] })
    ).toBe('~/proj/file.md');
    expect(redactedDisplayPath('skills/demo/SKILL.md')).toBe('skills/demo/SKILL.md');
    expect(redactedDisplayPath('~/project/file.md')).toBe('~/project/file.md');
    expect(redactedDisplayPath('relative/C:\\data')).toBe('relative/C:\\data');
  });
});

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('browser-safe boundary and frozen barrel exports', () => {
  it('keeps src/index.ts and src/types/adapters.ts free of Node-only and adapter implementation references', () => {
    const browserFiles = ['src/index.ts', 'src/types/adapters.ts'];
    for (const rel of browserFiles) {
      const stripped = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
      expect(stripped, `${rel} node:`).not.toMatch(/\bnode:/);
      expect(stripped, `${rel} NodeJS`).not.toMatch(/\bNodeJS\b/);
      expect(stripped, `${rel} AbortSignal`).not.toMatch(/\bAbortSignal\b/);
      expect(stripped, `${rel} streams`).not.toMatch(/\b(?:Readable|Writable)\b/);
      expect(stripped, `${rel} adapters/`).not.toContain('adapters/');
    }
    const indexSource = stripComments(readFileSync(join(ROOT, 'src/index.ts'), 'utf8'));
    const specifiers = [...indexSource.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map(
      (match) => match[1]
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier).not.toMatch(/^node:/);
      expect(specifier).not.toContain('adapters');
    }
    const adapterTypesSource = stripComments(
      readFileSync(join(ROOT, 'src/types/adapters.ts'), 'utf8')
    );
    const typeSpecifiers = [
      ...adapterTypesSource.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g),
    ].map((match) => match[1]);
    for (const specifier of typeSpecifiers) {
      expect(specifier).not.toMatch(/^node:/);
      expect(specifier).not.toContain('adapters');
    }
    expect(adapterTypesSource).not.toMatch(
      /\bexport\s+(?:const|let|var|function|class|enum|default)\b/
    );
  });

  it('re-exports adapter types from src/types/index.ts with type-only syntax', () => {
    const typesIndex = stripComments(
      readFileSync(join(ROOT, 'src/types/index.ts'), 'utf8')
    );
    expect(typesIndex).toContain(
      "export type { AdapterErrorCode, TraceWriterErrorCode, ResolvedEntity, McpLaunchSpec } from './adapters.js';"
    );
    expect((typesIndex.match(/\.\/adapters\.js/g) ?? []).length).toBe(1);
    expect(typesIndex).not.toMatch(
      /\bexport\s+(?!type\b)[^;]*from\s*['"]\.\/adapters\.js['"]/
    );
  });

  it('exposes the complete frozen barrel of runtime and type exports', () => {
    const runtimeExports = [
      'AdapterError',
      'TraceWriterError',
      'TraceWriter',
      'createAdapterContext',
      'getLocalRedactOptions',
      'resolveSkillByName',
      'resolveMcpServerByName',
      'resolveMcpServerForLaunch',
      'extractClaudeMcpServerName',
      'hashExternalId',
      'clampDurationMs',
      'redactedDisplayPath',
      'compareAscii',
      'runMcpProxy',
      'runClaudeHook',
      'runCodexExecAdapter',
      'watchTrace',
      'readMcpServerLaunchSpec',
      'runMcpProbe',
      'runSkillProbe',
    ];
    for (const name of runtimeExports) {
      expect(
        Object.prototype.hasOwnProperty.call(adaptersBarrel, name),
        `missing runtime export ${name}`
      ).toBe(true);
    }
    const barrelSource = readFileSync(join(ROOT, 'src/adapters/index.ts'), 'utf8');
    const typeExports = [
      'AdapterErrorCode',
      'TraceWriterErrorCode',
      'ResolvedEntity',
      'McpLaunchSpec',
      'McpProxyOptions',
      'McpProxyResult',
      'ClaudeHookOptions',
      'ClaudeHookResult',
      'CodexExecOptions',
      'CodexExecResult',
      'TraceWatchOptions',
      'TraceWatchResult',
      'ReadMcpServerLaunchSpecOptions',
      'McpProbeOptions',
      'McpProbeResult',
      'SkillProbeOptions',
      'SkillProbeResult',
      'AdapterContext',
      'CreateAdapterContextOptions',
      'TraceWriterOpenOptions',
      'TraceEventInput',
    ];
    for (const name of typeExports) {
      expect(barrelSource, `missing type export ${name}`).toMatch(
        new RegExp(`\\b${name}\\b`)
      );
    }
  });
});
