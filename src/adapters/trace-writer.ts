import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentId } from '../types/inventory.js';
import type {
  InstructionLoadedEvent,
  McpCalledEvent,
  McpStartedEvent,
  RigRuntimeEvent,
  SessionEndEvent,
  SessionEndStatus,
  SessionStartEvent,
  SkillActivatedEvent,
} from '../types/runtime.js';
import { parseTraceText, validateTraceEventLine } from '../trace/parse.js';
import { shortHash } from '../utils/hash.js';
import { TraceWriterError } from './errors.js';

const MAX_TRACE_BYTES = 10 * 1024 * 1024;
const MAX_TRACE_PHYSICAL_LINES = 100_000;
const MAX_SESSION_EVENTS = 10_000;
const MAX_GLOBAL_EVENTS = 50_000;
const MAX_RUNTIME_STARTUP_TOKENS = 1_000_000;
const MAX_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_LOCK_MS = 10_000;
const LOCK_RETRY_MS = 25;

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const ESTIMATOR_RE = /^[A-Za-z0-9._-]{1,32}$/;

const AGENT_IDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'agents',
  'cursor',
  'gemini',
  'windsurf',
  'pi',
  'opencode',
  'copilot',
]);

const APPENDABLE_KINDS = new Set([
  'instruction_loaded',
  'skill_activated',
  'mcp_started',
  'mcp_called',
]);

const KIND_INPUT_KEYS: Record<string, ReadonlySet<string>> = {
  instruction_loaded: new Set(['kind', 'instructionId', 'tier', 'tokens', 'turnId', 'timestampMs']),
  skill_activated: new Set(['kind', 'skillId', 'activationMode', 'turnId', 'timestampMs']),
  mcp_started: new Set([
    'kind',
    'mcpServerId',
    'ok',
    'durationMs',
    'failureCode',
    'turnId',
    'timestampMs',
  ]),
  mcp_called: new Set([
    'kind',
    'mcpServerId',
    'ok',
    'durationMs',
    'failureCode',
    'turnId',
    'timestampMs',
  ]),
};

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_APPEND = fs.constants.O_APPEND ?? 0;
const O_CREAT = fs.constants.O_CREAT ?? 0;
const O_WRONLY = fs.constants.O_WRONLY ?? 0;
const O_RDONLY = fs.constants.O_RDONLY ?? 0;

const IS_WINDOWS = process.platform === 'win32';
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function randomNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // ignore
  }
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

function writerError(code: ConstructorParameters<typeof TraceWriterError>[0]): TraceWriterError {
  return new TraceWriterError(code);
}

export interface TraceWriterOpenOptions {
  tracePath: string;
  sessionId: string;
  agent: AgentId;
  baselineFingerprint: string;
  tokenEstimatorVersion: string;
  runtimeStartupTokens?: number;
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

type DistributeOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type AppendableEvent =
  | InstructionLoadedEvent
  | SkillActivatedEvent
  | McpStartedEvent
  | McpCalledEvent;

export type TraceEventInput = DistributeOmit<
  AppendableEvent,
  'schemaVersion' | 'eventId' | 'sessionId' | 'sequence'
>;

interface ParentContext {
  canonicalParent: string;
  canonicalTracePath: string;
  baseName: string;
  dev: bigint;
  ino: bigint;
  dirFd: number | null;
}

interface LockHandle {
  lockDir: string;
  ownerPath: string;
  nonce: string;
  dev: bigint;
  ino: bigint;
}

interface DirIdentity {
  dev: bigint;
  ino: bigint;
}

interface OwnerPayload {
  pid: number;
  startedAt: number;
  nonce: string;
}

type OwnerState =
  | { kind: 'missing'; mtimeMs: number }
  | { kind: 'present'; owner: OwnerPayload; mtimeMs: number }
  | { kind: 'invalid' };

interface TargetSessionState {
  exists: boolean;
  ended: boolean;
  lastSequence: number;
  eventCount: number;
  agent: AgentId | null;
  baselineFingerprint: string | null;
  tokenEstimatorVersion: string | null;
}

interface TraceFileState {
  exists: boolean;
  bytes: number;
  physicalLines: number;
  acceptedEvents: number;
  eventIds: Set<string>;
  session: TargetSessionState;
}

function emptySessionState(): TargetSessionState {
  return {
    exists: false,
    ended: false,
    lastSequence: -1,
    eventCount: 0,
    agent: null,
    baselineFingerprint: null,
    tokenEstimatorVersion: null,
  };
}

function emptyTraceState(): TraceFileState {
  return {
    exists: false,
    bytes: 0,
    physicalLines: 0,
    acceptedEvents: 0,
    eventIds: new Set<string>(),
    session: emptySessionState(),
  };
}

function lstatBigInt(target: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(target, { bigint: true });
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return null;
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
}

function closeParent(parent: ParentContext | null): void {
  if (parent && parent.dirFd !== null) {
    const fd = parent.dirFd;
    parent.dirFd = null;
    closeQuietly(fd);
  }
}

function ensureCanonicalTraceParent(absoluteTracePath: string): ParentContext {
  const rawParent = path.dirname(absoluteTracePath);
  const baseName = path.basename(absoluteTracePath);
  if (baseName === '' || baseName === '.' || baseName === '..') {
    throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
  }

  let finalParent: string;
  let existingParentStat: fs.BigIntStats | null;
  try {
    existingParentStat = fs.lstatSync(rawParent, { bigint: true });
  } catch (err) {
    if (!isErrno(err, 'ENOENT')) {
      if (isErrno(err, 'ENOTDIR')) throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    existingParentStat = null;
  }

  if (existingParentStat !== null) {
    if (existingParentStat.isSymbolicLink() || !existingParentStat.isDirectory()) {
      throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
    }
    try {
      finalParent = fs.realpathSync.native(rawParent);
    } catch {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
  } else {
    const missingSegments: string[] = [];
    let cursor = rawParent;
    let ancestor: string | null = null;
    while (ancestor === null) {
      missingSegments.push(path.basename(cursor));
      const next = path.dirname(cursor);
      if (next === cursor) {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      cursor = next;
      try {
        const st = fs.lstatSync(cursor, { bigint: true });
        if (st.isSymbolicLink()) {
          ancestor = fs.realpathSync.native(cursor);
        } else if (st.isDirectory()) {
          ancestor = fs.realpathSync.native(cursor);
        } else {
          throw writerError('TRACE_WRITER_IO_ERROR');
        }
      } catch (err) {
        if (err instanceof TraceWriterError) throw err;
        if (isErrno(err, 'ENOENT')) continue;
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
    }
    let current = ancestor;
    for (let i = missingSegments.length - 1; i >= 0; i--) {
      const segment = missingSegments[i];
      if (segment === '') {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      current = path.join(current, segment);
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (err) {
        if (isErrno(err, 'EEXIST')) {
          try {
            const st = fs.lstatSync(current, { bigint: true });
            if (st.isSymbolicLink() || !st.isDirectory()) {
              throw writerError('TRACE_WRITER_IO_ERROR');
            }
          } catch (statErr) {
            if (statErr instanceof TraceWriterError) throw statErr;
            throw writerError('TRACE_WRITER_IO_ERROR');
          }
        } else {
          throw writerError('TRACE_WRITER_IO_ERROR');
        }
      }
    }
    try {
      finalParent = fs.realpathSync.native(rawParent);
    } catch {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
  }

  let finalStat: fs.BigIntStats | null;
  try {
    finalStat = fs.lstatSync(finalParent, { bigint: true });
  } catch {
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (finalStat === null || finalStat.isSymbolicLink() || !finalStat.isDirectory()) {
    throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
  }

  let dirFd: number | null = null;
  let dev: bigint;
  let ino: bigint;
  if (!IS_WINDOWS) {
    try {
      const openedFd = fs.openSync(finalParent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      dirFd = openedFd;
      const fst = fs.fstatSync(openedFd, { bigint: true });
      if (!fst.isDirectory()) {
        closeQuietly(openedFd);
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      dev = fst.dev;
      ino = fst.ino;
    } catch (err) {
      if (dirFd !== null) {
        closeQuietly(dirFd);
        dirFd = null;
      }
      if (err instanceof TraceWriterError) throw err;
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
  } else {
    dev = finalStat.dev;
    ino = finalStat.ino;
  }

  const canonicalTracePath = path.join(finalParent, baseName);
  const ctx: ParentContext = {
    canonicalParent: finalParent,
    canonicalTracePath,
    baseName,
    dev,
    ino,
    dirFd,
  };
  verifyParentIdentity(ctx);
  return ctx;
}

function verifyParentIdentity(ctx: ParentContext): void {
  let st: fs.BigIntStats | null;
  try {
    st = fs.lstatSync(ctx.canonicalParent, { bigint: true });
  } catch {
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (
    st === null ||
    st.isSymbolicLink() ||
    !st.isDirectory() ||
    st.dev !== ctx.dev ||
    st.ino !== ctx.ino
  ) {
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (!IS_WINDOWS && ctx.dirFd !== null) {
    let fst: fs.BigIntStats;
    try {
      fst = fs.fstatSync(ctx.dirFd, { bigint: true });
    } catch {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    if (!fst.isDirectory() || fst.dev !== ctx.dev || fst.ino !== ctx.ino) {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
  }
}

function readDirOwner(dirPath: string): OwnerState {
  let dirStat: fs.BigIntStats;
  try {
    dirStat = fs.lstatSync(dirPath, { bigint: true });
  } catch (err) {
    if (isErrno(err, 'ENOENT')) throw new Error('MISSING_DIR');
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  const ownerPath = path.join(dirPath, 'owner.json');
  let ownerStat: fs.BigIntStats | null;
  try {
    ownerStat = fs.lstatSync(ownerPath, { bigint: true });
  } catch (err) {
    if (isErrno(err, 'ENOENT')) {
      return { kind: 'missing', mtimeMs: Number(dirStat.mtimeMs) };
    }
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (ownerStat === null) {
    return { kind: 'missing', mtimeMs: Number(dirStat.mtimeMs) };
  }
  if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
    return { kind: 'invalid' };
  }
  let fd = -1;
  try {
    fd = fs.openSync(ownerPath, O_RDONLY | (IS_WINDOWS ? 0 : O_NOFOLLOW));
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.size > 4096n) return { kind: 'invalid' };
    const buf = Buffer.alloc(Number(fst.size));
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== buf.length) return { kind: 'invalid' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch {
      return { kind: 'invalid' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { kind: 'invalid' };
    }
    const rec = parsed as Record<string, unknown>;
    const pid = rec.pid;
    const startedAt = rec.startedAt;
    const nonce = rec.nonce;
    if (
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof startedAt !== 'number' ||
      !Number.isFinite(startedAt) ||
      typeof nonce !== 'string' ||
      nonce.length === 0 ||
      nonce.length > 256
    ) {
      return { kind: 'invalid' };
    }
    return {
      kind: 'present',
      owner: { pid, startedAt, nonce },
      mtimeMs: Number(fst.mtimeMs),
    };
  } catch (err) {
    if (err instanceof TraceWriterError) throw err;
    if (isErrno(err, 'ENOENT')) {
      return { kind: 'missing', mtimeMs: Number(dirStat.mtimeMs) };
    }
    throw writerError('TRACE_WRITER_IO_ERROR');
  } finally {
    if (fd >= 0) closeQuietly(fd);
  }
}

function ownerFresh(state: OwnerState, staleLockMs: number, now: number): boolean {
  if (state.kind === 'invalid') return false;
  return now - state.mtimeMs <= staleLockMs;
}

function writeOwnerAtomically(
  dirPath: string,
  expected: DirIdentity,
  nonce: string,
  timeoutCode: 'TRACE_WRITER_LOCK_TIMEOUT' | 'TRACE_WRITER_IO_ERROR'
): void {
  const payload: OwnerPayload = { pid: process.pid, startedAt: Date.now(), nonce };
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  const tempPath = path.join(dirPath, `.owner.${nonce}.${randomNonce()}.tmp`);
  const ownerPath = path.join(dirPath, 'owner.json');
  let fd = -1;
  let tempCreated = false;
  try {
    const st = fs.lstatSync(dirPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== expected.dev || st.ino !== expected.ino) {
      throw writerError(timeoutCode);
    }
    fd = fs.openSync(
      tempPath,
      O_WRONLY | O_CREAT | fs.constants.O_EXCL | (IS_WINDOWS ? 0 : O_NOFOLLOW),
      0o600
    );
    tempCreated = true;
    let written = 0;
    while (written < data.length) {
      const n = fs.writeSync(fd, data, written, data.length - written, null);
      if (n <= 0) throw writerError('TRACE_WRITER_IO_ERROR');
      written += n;
    }
    fs.fsyncSync(fd);
    closeQuietly(fd);
    fd = -1;
    const after = fs.lstatSync(dirPath, { bigint: true });
    if (after.isSymbolicLink() || !after.isDirectory() || after.dev !== expected.dev || after.ino !== expected.ino) {
      throw writerError(timeoutCode);
    }
    fs.renameSync(tempPath, ownerPath);
    tempCreated = false;
    try {
      const now = new Date();
      fs.utimesSync(ownerPath, now, now);
    } catch {
      // mtime from rename already fresh
    }
  } catch (err) {
    if (fd >= 0) {
      closeQuietly(fd);
      fd = -1;
    }
    if (tempCreated) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore
      }
    }
    if (err instanceof TraceWriterError) throw err;
    if (timeoutCode === 'TRACE_WRITER_LOCK_TIMEOUT' && (isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR'))) {
      throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
    }
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
}

function dirHasFreshness(
  dirPath: string,
  staleLockMs: number
): 'fresh' | 'stale' | 'invalid' | 'missing' {
  let owner: OwnerState;
  try {
    owner = readDirOwner(dirPath);
  } catch (err) {
    if (err instanceof Error && err.message === 'MISSING_DIR') return 'missing';
    throw err;
  }
  if (owner.kind === 'invalid') return 'invalid';
  return ownerFresh(owner, staleLockMs, Date.now()) ? 'fresh' : 'stale';
}

function safeReleaseOwnedDir(
  parent: ParentContext,
  dirPath: string,
  handle: LockHandle
): void {
  try {
    verifyParentIdentity(parent);
    const st = fs.lstatSync(dirPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== handle.dev || st.ino !== handle.ino) {
      return;
    }
    const owner = readDirOwner(dirPath);
    if (owner.kind !== 'present' || owner.owner.nonce !== handle.nonce) return;
    const releasePath = `${dirPath}.release.${handle.nonce}.${randomNonce()}`;
    fs.renameSync(dirPath, releasePath);
    try {
      verifyParentIdentity(parent);
    } catch {
      // The directory is already moved; do not operate on the original path.
    }
    let movedOwner: OwnerState;
    try {
      movedOwner = readDirOwner(releasePath);
    } catch {
      movedOwner = { kind: 'invalid' };
    }
    if (movedOwner.kind === 'present' && movedOwner.owner.nonce === handle.nonce) {
      try {
        fs.rmSync(releasePath, { recursive: true, force: true });
      } catch {
        // release is best-effort cleanup
      }
    } else {
      try {
        if (lstatBigInt(dirPath) === null) {
          fs.renameSync(releasePath, dirPath);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // release must not fail a completed write
  }
}

function acquireGuard(
  parent: ParentContext,
  lockDir: string,
  deadline: number,
  staleLockMs: number
): LockHandle {
  const guardDir = `${lockDir}.reclaim`;
  const guardOwnerPath = path.join(guardDir, 'owner.json');
  while (true) {
    if (Date.now() >= deadline) throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
    let dirStat: fs.BigIntStats | null;
    try {
      dirStat = fs.lstatSync(guardDir, { bigint: true });
    } catch (err) {
      if (isErrno(err, 'ENOENT')) dirStat = null;
      else throw writerError('TRACE_WRITER_IO_ERROR');
    }
    if (dirStat === null) {
      verifyParentIdentity(parent);
      try {
        fs.mkdirSync(guardDir, { mode: 0o700 });
      } catch (err) {
        verifyParentIdentity(parent);
        if (isErrno(err, 'EEXIST') || isErrno(err, 'ENOENT')) {
          sleepSync(LOCK_RETRY_MS);
          continue;
        }
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      verifyParentIdentity(parent);
      let freshStat: fs.BigIntStats;
      try {
        freshStat = fs.lstatSync(guardDir, { bigint: true });
      } catch {
        throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
      }
      if (freshStat.isSymbolicLink() || !freshStat.isDirectory()) {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      const identity: DirIdentity = { dev: freshStat.dev, ino: freshStat.ino };
      const nonce = randomNonce();
      writeOwnerAtomically(guardDir, identity, nonce, 'TRACE_WRITER_LOCK_TIMEOUT');
      verifyParentIdentity(parent);
      return {
        lockDir: guardDir,
        ownerPath: guardOwnerPath,
        nonce,
        dev: identity.dev,
        ino: identity.ino,
      };
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    const freshness = dirHasFreshness(guardDir, staleLockMs);
    if (freshness === 'invalid') throw writerError('TRACE_WRITER_IO_ERROR');
    if (freshness === 'missing') continue;
    if (freshness === 'fresh') {
      sleepSync(LOCK_RETRY_MS);
      continue;
    }
    reclaimStaleDir(parent, guardDir, staleLockMs, undefined, null);
  }
}

function releaseGuard(parent: ParentContext, guard: LockHandle): void {
  safeReleaseOwnedDir(parent, guard.lockDir, guard);
}

function reclaimStaleDir(
  parent: ParentContext,
  dirPath: string,
  staleLockMs: number,
  expectedOwnerNonce: string | null | undefined,
  expectedIdentity: DirIdentity | null | undefined
): boolean {
  let ownerBefore: OwnerState;
  try {
    ownerBefore = readDirOwner(dirPath);
  } catch (err) {
    if (err instanceof Error && err.message === 'MISSING_DIR') return false;
    throw err;
  }
  if (ownerBefore.kind === 'invalid') throw writerError('TRACE_WRITER_IO_ERROR');
  if (ownerFresh(ownerBefore, staleLockMs, Date.now())) return false;
  let dirStat: fs.BigIntStats;
  try {
    dirStat = fs.lstatSync(dirPath, { bigint: true });
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return false;
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (expectedIdentity !== null && expectedIdentity !== undefined) {
    if (dirStat.dev !== expectedIdentity.dev || dirStat.ino !== expectedIdentity.ino) return false;
  }
  if (expectedOwnerNonce === null) {
    if (ownerBefore.kind !== 'missing') return false;
  } else if (expectedOwnerNonce !== undefined) {
    if (ownerBefore.kind !== 'present' || ownerBefore.owner.nonce !== expectedOwnerNonce) return false;
  }
  verifyParentIdentity(parent);
  const stalePath = `${dirPath}.stale.${randomNonce()}`;
  try {
    fs.renameSync(dirPath, stalePath);
  } catch (err) {
    verifyParentIdentity(parent);
    if (isErrno(err, 'ENOENT')) return false;
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  try {
    verifyParentIdentity(parent);
  } catch (err) {
    // Moved stale directory is already detached from the lock path.
    try {
      if (lstatBigInt(dirPath) === null) fs.renameSync(stalePath, dirPath);
    } catch {
      // ignore
    }
    throw err;
  }
  let movedStat: fs.BigIntStats | null;
  try {
    movedStat = fs.lstatSync(stalePath, { bigint: true });
  } catch {
    movedStat = null;
  }
  let movedOwner: OwnerState;
  try {
    movedOwner = readDirOwner(stalePath);
  } catch {
    movedOwner = { kind: 'invalid' };
  }
  const movedStale =
    movedOwner.kind !== 'invalid' &&
    !ownerFresh(movedOwner, staleLockMs, Date.now()) &&
    movedStat !== null &&
    movedStat.isDirectory() &&
    !movedStat.isSymbolicLink() &&
    movedStat.dev === dirStat.dev &&
    movedStat.ino === dirStat.ino &&
    (ownerBefore.kind === 'missing'
      ? movedOwner.kind === 'missing'
      : movedOwner.kind === 'present' &&
        movedOwner.owner.nonce === (ownerBefore as { owner: OwnerPayload }).owner.nonce);
  if (!movedStale) {
    try {
      if (lstatBigInt(dirPath) === null) {
        fs.renameSync(stalePath, dirPath);
      }
    } catch {
      // Never delete a fresh directory.
    }
    return false;
  }
  try {
    fs.rmSync(stalePath, { recursive: true, force: true });
  } catch {
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  return true;
}

function acquireLock(
  parent: ParentContext,
  tracePath: string,
  lockTimeoutMs: number,
  staleLockMs: number
): LockHandle {
  const lockDir = `${tracePath}.lock`;
  const ownerPath = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + lockTimeoutMs;
  while (true) {
    if (Date.now() >= deadline) throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
    const guardDir = `${lockDir}.reclaim`;

    let guardStat: fs.BigIntStats | null;
    try {
      guardStat = fs.lstatSync(guardDir, { bigint: true });
    } catch (err) {
      if (isErrno(err, 'ENOENT')) guardStat = null;
      else throw writerError('TRACE_WRITER_IO_ERROR');
    }
    if (guardStat !== null) {
      if (guardStat.isSymbolicLink() || !guardStat.isDirectory()) {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      const freshness = dirHasFreshness(guardDir, staleLockMs);
      if (freshness === 'invalid') throw writerError('TRACE_WRITER_IO_ERROR');
      if (freshness === 'missing') continue;
      if (freshness === 'fresh') {
        sleepSync(LOCK_RETRY_MS);
        continue;
      }
      reclaimStaleDir(parent, guardDir, staleLockMs, undefined, null);
      continue;
    }

    verifyParentIdentity(parent);
    let created = false;
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      created = true;
    } catch (err) {
      verifyParentIdentity(parent);
      if (isErrno(err, 'EEXIST')) {
        created = false;
      } else if (isErrno(err, 'ENOENT')) {
        continue;
      } else {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
    }
    if (created) {
      verifyParentIdentity(parent);
      let st: fs.BigIntStats;
      try {
        st = fs.lstatSync(lockDir, { bigint: true });
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      const identity: DirIdentity = { dev: st.dev, ino: st.ino };
      const nonce = randomNonce();
      try {
        writeOwnerAtomically(lockDir, identity, nonce, 'TRACE_WRITER_LOCK_TIMEOUT');
      } catch (err) {
        try {
          const still = fs.lstatSync(lockDir, { bigint: true });
          if (still.isDirectory() && still.dev === identity.dev && still.ino === identity.ino) {
            const currentOwner = readDirOwner(lockDir);
            if (currentOwner.kind === 'missing') {
              fs.rmdirSync(lockDir);
            }
          }
        } catch {
          // ignore cleanup failure
        }
        if (err instanceof TraceWriterError && err.code === 'TRACE_WRITER_LOCK_TIMEOUT') {
          continue;
        }
        throw err;
      }
      verifyParentIdentity(parent);
      return {
        lockDir,
        ownerPath,
        nonce,
        dev: identity.dev,
        ino: identity.ino,
      };
    }

    let lockStat: fs.BigIntStats;
    try {
      lockStat = fs.lstatSync(lockDir, { bigint: true });
    } catch (err) {
      if (isErrno(err, 'ENOENT')) continue;
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    if (lockStat.isSymbolicLink() || !lockStat.isDirectory()) {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    let owner: OwnerState;
    try {
      owner = readDirOwner(lockDir);
    } catch (err) {
      if (err instanceof Error && err.message === 'MISSING_DIR') continue;
      throw err;
    }
    if (owner.kind === 'invalid') throw writerError('TRACE_WRITER_IO_ERROR');
    if (ownerFresh(owner, staleLockMs, Date.now())) {
      sleepSync(LOCK_RETRY_MS);
      continue;
    }

    const expectedNonce = owner.kind === 'present' ? owner.owner.nonce : null;
    const expectedIdentity: DirIdentity = { dev: lockStat.dev, ino: lockStat.ino };
    let guard: LockHandle;
    try {
      guard = acquireGuard(parent, lockDir, deadline, staleLockMs);
    } catch (err) {
      if (err instanceof TraceWriterError && err.code === 'TRACE_WRITER_LOCK_TIMEOUT') {
        continue;
      }
      throw err;
    }
    try {
      reclaimStaleDir(parent, lockDir, staleLockMs, expectedNonce, expectedIdentity);
    } finally {
      releaseGuard(parent, guard);
    }
  }
}

function verifyLockHeld(parent: ParentContext, lock: LockHandle): void {
  verifyParentIdentity(parent);
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(lock.lockDir, { bigint: true });
  } catch {
    throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== lock.dev || st.ino !== lock.ino) {
    throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
  }
  let owner: OwnerState;
  try {
    owner = readDirOwner(lock.lockDir);
  } catch {
    throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
  }
  if (owner.kind !== 'present' || owner.owner.nonce !== lock.nonce) {
    throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
  }
  try {
    const now = new Date();
    fs.utimesSync(lock.ownerPath, now, now);
  } catch {
    throw writerError('TRACE_WRITER_LOCK_TIMEOUT');
  }
}

function releaseLock(parent: ParentContext, lock: LockHandle, staleLockMs: number): void {
  try {
    const deadline = Date.now() + Math.min(2_000, Math.max(1_000, LOCK_RETRY_MS * 4));
    let guard: LockHandle;
    try {
      guard = acquireGuard(parent, lock.lockDir, deadline, staleLockMs);
    } catch {
      return;
    }
    try {
      let st: fs.BigIntStats;
      try {
        st = fs.lstatSync(lock.lockDir, { bigint: true });
      } catch {
        return;
      }
      if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== lock.dev || st.ino !== lock.ino) {
        return;
      }
      let owner: OwnerState;
      try {
        owner = readDirOwner(lock.lockDir);
      } catch {
        return;
      }
      if (owner.kind !== 'present' || owner.owner.nonce !== lock.nonce) return;
      verifyParentIdentity(parent);
      const releasePath = `${lock.lockDir}.release.${lock.nonce}.${randomNonce()}`;
      try {
        fs.renameSync(lock.lockDir, releasePath);
      } catch {
        return;
      }
      let movedOwner: OwnerState;
      try {
        movedOwner = readDirOwner(releasePath);
      } catch {
        movedOwner = { kind: 'invalid' };
      }
      if (movedOwner.kind === 'present' && movedOwner.owner.nonce === lock.nonce) {
        try {
          fs.rmSync(releasePath, { recursive: true, force: true });
        } catch {
          // ignore
        }
      } else {
        try {
          if (lstatBigInt(lock.lockDir) === null) {
            fs.renameSync(releasePath, lock.lockDir);
          }
        } catch {
          // ignore
        }
      }
    } finally {
      releaseGuard(parent, guard);
    }
  } catch {
    // release is best-effort cleanup
  }
}

function readBufferFromFd(fd: number, initialStateSize: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = 64 * 1024;
  if (initialStateSize > MAX_TRACE_BYTES) {
    throw writerError('TRACE_WRITER_TOO_LARGE');
  }
  while (true) {
    const remainingBudget = MAX_TRACE_BYTES + 1 - total;
    if (remainingBudget <= 0) throw writerError('TRACE_WRITER_TOO_LARGE');
    const size = Math.min(chunkSize, remainingBudget);
    const buf = Buffer.allocUnsafe(size);
    let n: number;
    try {
      n = fs.readSync(fd, buf, 0, size, total);
    } catch {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    if (n <= 0) break;
    chunks.push(buf.subarray(0, n));
    total += n;
    if (total > MAX_TRACE_BYTES) throw writerError('TRACE_WRITER_TOO_LARGE');
  }
  return Buffer.concat(chunks, total);
}

function readLatestState(parent: ParentContext, sessionId: string): TraceFileState {
  const tracePath = parent.canonicalTracePath;
  verifyParentIdentity(parent);
  let lst: fs.BigIntStats | null;
  try {
    lst = fs.lstatSync(tracePath, { bigint: true });
  } catch (err) {
    if (isErrno(err, 'ENOENT')) {
      verifyParentIdentity(parent);
      return emptyTraceState();
    }
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  verifyParentIdentity(parent);
  if (lst === null) return emptyTraceState();
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw writerError('TRACE_WRITER_IO_ERROR');
  }
  if (lst.size > BigInt(MAX_TRACE_BYTES)) {
    throw writerError('TRACE_WRITER_TOO_LARGE');
  }
  let fd = -1;
  try {
    try {
      fd = fs.openSync(tracePath, O_RDONLY | (IS_WINDOWS ? 0 : O_NOFOLLOW));
    } catch (err) {
      if (isErrno(err, 'ENOENT')) {
        verifyParentIdentity(parent);
        return emptyTraceState();
      }
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    let fst: fs.BigIntStats;
    try {
      fst = fs.fstatSync(fd, { bigint: true });
    } catch {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    if (!fst.isFile()) throw writerError('TRACE_WRITER_IO_ERROR');
    verifyParentIdentity(parent);
    if (fst.size > BigInt(MAX_TRACE_BYTES)) {
      throw writerError('TRACE_WRITER_TOO_LARGE');
    }
    let buf: Buffer;
    buf = readBufferFromFd(fd, Number(fst.size));
    if (buf.length > MAX_TRACE_BYTES) throw writerError('TRACE_WRITER_TOO_LARGE');
    if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    let physicalLines = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) physicalLines += 1;
    }
    if (physicalLines > MAX_TRACE_PHYSICAL_LINES) {
      throw writerError('TRACE_WRITER_TOO_LARGE');
    }
    const text = buf.toString('utf8');
    let parsed;
    try {
      parsed = parseTraceText(text);
    } catch {
      throw writerError('TRACE_WRITER_CORRUPT_TRACE');
    }
    if (parsed.droppedEvents.total !== 0) {
      throw writerError('TRACE_WRITER_CORRUPT_TRACE');
    }
    if (parsed.meta.truncated || parsed.meta.acceptedEvents >= MAX_GLOBAL_EVENTS) {
      throw writerError('TRACE_WRITER_EVENT_LIMIT');
    }
    const session = emptySessionState();
    const eventIds = new Set<string>();
    for (const event of parsed.events) {
      eventIds.add(event.eventId);
      if (event.sessionId !== sessionId) continue;
      if (event.kind === 'session_start') {
        session.exists = true;
        session.ended = false;
        session.lastSequence = event.sequence;
        session.eventCount = 1;
        session.agent = event.agent;
        session.baselineFingerprint = event.baselineFingerprint;
        session.tokenEstimatorVersion = event.tokenEstimatorVersion;
      } else {
        session.lastSequence = event.sequence;
        session.eventCount += 1;
        if (event.kind === 'session_end') session.ended = true;
      }
    }
    return {
      exists: true,
      bytes: buf.length,
      physicalLines,
      acceptedEvents: parsed.meta.acceptedEvents,
      eventIds,
      session,
    };
  } finally {
    if (fd >= 0) closeQuietly(fd);
  }
}

function buildEnvelope(
  sessionId: string,
  sequence: number
): { schemaVersion: 1; eventId: string; sessionId: string; sequence: number } {
  return {
    schemaVersion: 1,
    eventId: shortHash('event:' + sessionId + ':' + sequence),
    sessionId,
    sequence,
  };
}

function buildStartEvent(
  sessionId: string,
  agent: AgentId,
  baselineFingerprint: string,
  tokenEstimatorVersion: string,
  runtimeStartupTokens: number | undefined
): SessionStartEvent {
  return {
    ...buildEnvelope(sessionId, 0),
    kind: 'session_start',
    agent,
    baselineFingerprint,
    tokenEstimatorVersion,
    ...(runtimeStartupTokens !== undefined ? { runtimeStartupTokens } : {}),
  };
}

function buildEndEvent(sessionId: string, sequence: number, status: SessionEndStatus): SessionEndEvent {
  return {
    ...buildEnvelope(sessionId, sequence),
    kind: 'session_end',
    status,
  };
}

function buildAppendCandidate(
  sessionId: string,
  sequence: number,
  input: unknown
): RigRuntimeEvent {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw writerError('TRACE_WRITER_INVALID_EVENT');
  }
  const rec = input as Record<string, unknown>;
  const kind = rec.kind;
  if (typeof kind !== 'string' || !APPENDABLE_KINDS.has(kind)) {
    throw writerError('TRACE_WRITER_INVALID_EVENT');
  }
  const allowed = KIND_INPUT_KEYS[kind];
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) throw writerError('TRACE_WRITER_INVALID_EVENT');
  }
  const candidate: Record<string, unknown> = {
    ...buildEnvelope(sessionId, sequence),
  };
  for (const key of Object.keys(rec)) {
    const value = rec[key];
    if (value !== undefined) candidate[key] = value;
  }
  try {
    JSON.stringify(candidate);
  } catch {
    throw writerError('TRACE_WRITER_INVALID_EVENT');
  }
  return candidate as unknown as RigRuntimeEvent;
}

function serializeCandidate(candidate: RigRuntimeEvent): string {
  try {
    const line = JSON.stringify(candidate);
    if (typeof line !== 'string') throw new Error('not string');
    return line;
  } catch {
    throw writerError('TRACE_WRITER_INVALID_EVENT');
  }
}

export class TraceWriter {
  private readonly absoluteTracePath: string;
  private readonly sessionId: string;
  private readonly agent: AgentId;
  private readonly baselineFingerprint: string;
  private readonly tokenEstimatorVersion: string;
  private readonly runtimeStartupTokens: number | undefined;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private closed = false;
  private eventsWritten = 0;

  private constructor(
    absoluteTracePath: string,
    options: TraceWriterOpenOptions,
    lockTimeoutMs: number,
    staleLockMs: number
  ) {
    this.absoluteTracePath = absoluteTracePath;
    this.sessionId = options.sessionId;
    this.agent = options.agent;
    this.baselineFingerprint = options.baselineFingerprint;
    this.tokenEstimatorVersion = options.tokenEstimatorVersion;
    this.runtimeStartupTokens = options.runtimeStartupTokens;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  static open(options: TraceWriterOpenOptions): TraceWriter {
    try {
      if (typeof options !== 'object' || options === null || Array.isArray(options)) {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      const tracePath = options.tracePath;
      if (
        typeof tracePath !== 'string' ||
        tracePath.length === 0 ||
        tracePath === '-' ||
        tracePath.includes('\0')
      ) {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      const sessionId = options.sessionId;
      if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      const agent = options.agent;
      if (typeof agent !== 'string' || !AGENT_IDS.has(agent)) {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      const baselineFingerprint = options.baselineFingerprint;
      if (typeof baselineFingerprint !== 'string' || !FINGERPRINT_RE.test(baselineFingerprint)) {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      const tokenEstimatorVersion = options.tokenEstimatorVersion;
      if (
        typeof tokenEstimatorVersion !== 'string' ||
        !ESTIMATOR_RE.test(tokenEstimatorVersion)
      ) {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      const runtimeStartupTokens = options.runtimeStartupTokens;
      if (runtimeStartupTokens !== undefined) {
        if (
          typeof runtimeStartupTokens !== 'number' ||
          !Number.isInteger(runtimeStartupTokens) ||
          runtimeStartupTokens < 0 ||
          runtimeStartupTokens > MAX_RUNTIME_STARTUP_TOKENS
        ) {
          throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
        }
      }
      const lockTimeoutMs =
        options.lockTimeoutMs === undefined ? DEFAULT_LOCK_TIMEOUT_MS : options.lockTimeoutMs;
      const staleLockMs =
        options.staleLockMs === undefined ? DEFAULT_STALE_LOCK_MS : options.staleLockMs;
      if (
        typeof lockTimeoutMs !== 'number' ||
        !Number.isInteger(lockTimeoutMs) ||
        lockTimeoutMs < MIN_TIMEOUT_MS ||
        lockTimeoutMs > MAX_TIMEOUT_MS ||
        typeof staleLockMs !== 'number' ||
        !Number.isInteger(staleLockMs) ||
        staleLockMs < MIN_TIMEOUT_MS ||
        staleLockMs > MAX_TIMEOUT_MS ||
        lockTimeoutMs < staleLockMs
      ) {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      let absoluteTracePath: string;
      try {
        absoluteTracePath = path.resolve(tracePath);
      } catch {
        throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
      }
      let existing: fs.BigIntStats | null;
      try {
        existing = fs.lstatSync(absoluteTracePath, { bigint: true });
      } catch (err) {
        if (isErrno(err, 'ENOENT')) existing = null;
        else if (isErrno(err, 'ENOTDIR')) throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
        else throw writerError('TRACE_WRITER_IO_ERROR');
      }
      if (existing !== null) {
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw writerError('TRACE_WRITER_INVALID_ARGUMENT');
        }
      }
      return new TraceWriter(absoluteTracePath, options, lockTimeoutMs, staleLockMs);
    } catch (err) {
      if (err instanceof TraceWriterError) throw err;
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  getEventsWritten(): number {
    return this.eventsWritten;
  }

  ensureSessionStart(): void {
    if (this.closed) throw writerError('TRACE_WRITER_SESSION_CLOSED');
    this.withLockedOperation((parent, lock) => {
      const state = readLatestState(parent, this.sessionId);
      this.verifyLock(parent, lock);
      const session = state.session;
      if (session.exists) {
        if (session.ended) throw writerError('TRACE_WRITER_SESSION_CLOSED');
        this.checkExistingSessionMetadata(session);
        return;
      }
      const start = buildStartEvent(
        this.sessionId,
        this.agent,
        this.baselineFingerprint,
        this.tokenEstimatorVersion,
        this.runtimeStartupTokens
      );
      this.commitBatch(parent, lock, state, [start]);
    });
  }

  append(event: TraceEventInput): RigRuntimeEvent {
    return this.appendMany([event])[0];
  }

  appendMany(events: readonly TraceEventInput[]): RigRuntimeEvent[] {
    if (!Array.isArray(events)) throw writerError('TRACE_WRITER_INVALID_EVENT');
    if (events.length === 0) return [];
    if (this.closed) throw writerError('TRACE_WRITER_SESSION_CLOSED');
    // Validate every caller input before touching the filesystem so an invalid
    // event never creates parent directories, lock directories, or a trace file.
    for (const event of events) {
      const prevalidated = buildAppendCandidate(this.sessionId, 0, event);
      if (validateTraceEventLine(serializeCandidate(prevalidated)) === null) {
        throw writerError('TRACE_WRITER_INVALID_EVENT');
      }
    }
    try {
      return this.withLockedOperation((parent, lock) => {
        const state = readLatestState(parent, this.sessionId);
        this.verifyLock(parent, lock);
        const session = state.session;
        let sequence: number;
        const batch: RigRuntimeEvent[] = [];
        if (session.exists) {
          if (session.ended) throw writerError('TRACE_WRITER_SESSION_CLOSED');
          this.checkExistingSessionMetadata(session);
          sequence = session.lastSequence + 1;
        } else {
          batch.push(
            buildStartEvent(
              this.sessionId,
              this.agent,
              this.baselineFingerprint,
              this.tokenEstimatorVersion,
              this.runtimeStartupTokens
            )
          );
          sequence = 1;
        }
        const candidates: RigRuntimeEvent[] = [];
        for (const event of events) {
          const candidate = buildAppendCandidate(this.sessionId, sequence, event);
          batch.push(candidate);
          candidates.push(candidate);
          sequence += 1;
        }
        this.commitBatch(parent, lock, state, batch);
        return candidates;
      });
    } catch (err) {
      if (err instanceof TraceWriterError) throw err;
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
  }

  close(status: SessionEndStatus): RigRuntimeEvent | null {
    if (status !== 'ok' && status !== 'error' && status !== 'aborted') {
      throw writerError('TRACE_WRITER_INVALID_EVENT');
    }
    if (this.closed) return null;
    try {
      return this.withLockedOperation((parent, lock) => {
        const state = readLatestState(parent, this.sessionId);
        this.verifyLock(parent, lock);
        const session = state.session;
        if (session.exists) {
          if (session.ended) {
            this.closed = true;
            return null;
          }
          this.checkExistingSessionMetadata(session);
          const end = buildEndEvent(this.sessionId, session.lastSequence + 1, status);
          this.commitBatch(parent, lock, state, [end]);
          this.closed = true;
          return end;
        }
        const start = buildStartEvent(
          this.sessionId,
          this.agent,
          this.baselineFingerprint,
          this.tokenEstimatorVersion,
          this.runtimeStartupTokens
        );
        const end = buildEndEvent(this.sessionId, 1, status);
        this.commitBatch(parent, lock, state, [start, end]);
        this.closed = true;
        return end;
      });
    } catch (err) {
      if (err instanceof TraceWriterError) throw err;
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
  }

  private checkExistingSessionMetadata(session: TargetSessionState): void {
    if (
      session.agent !== this.agent ||
      session.baselineFingerprint !== this.baselineFingerprint ||
      session.tokenEstimatorVersion !== this.tokenEstimatorVersion
    ) {
      throw writerError('TRACE_WRITER_INVALID_EVENT');
    }
  }

  private verifyLock(parent: ParentContext, lock: LockHandle): void {
    verifyLockHeld(parent, lock);
  }

  private withLockedOperation<T>(
    action: (parent: ParentContext, lock: LockHandle) => T
  ): T {
    let parent: ParentContext | null = null;
    try {
      parent = ensureCanonicalTraceParent(this.absoluteTracePath);
      const lock = acquireLock(parent, parent.canonicalTracePath, this.lockTimeoutMs, this.staleLockMs);
      try {
        try {
          verifyLockHeld(parent, lock);
          return action(parent, lock);
        } catch (err) {
          if (err instanceof TraceWriterError) throw err;
          throw writerError('TRACE_WRITER_IO_ERROR');
        }
      } finally {
        releaseLock(parent, lock, this.staleLockMs);
      }
    } catch (err) {
      if (err instanceof TraceWriterError) throw err;
      throw writerError('TRACE_WRITER_IO_ERROR');
    } finally {
      closeParent(parent);
    }
  }

  private commitBatch(
    parent: ParentContext,
    lock: LockHandle,
    state: TraceFileState,
    batch: RigRuntimeEvent[]
  ): void {
    if (batch.length === 0) return;
    const lines: string[] = [];
    for (const candidate of batch) {
      lines.push(serializeCandidate(candidate));
    }
    const simulation = this.simulateBatch(state, batch, lines);
    this.verifyLock(parent, lock);
    const buf = Buffer.from(simulation.lines.map((line) => line + '\n').join(''), 'utf8');
    if (buf.length !== simulation.bytesAdded) {
      throw writerError('TRACE_WRITER_IO_ERROR');
    }
    this.writeBatch(parent, lock, state, buf);
    this.eventsWritten += batch.length;
  }

  private simulateBatch(
    state: TraceFileState,
    batch: RigRuntimeEvent[],
    lines: string[]
  ): { lines: string[]; bytesAdded: number } {
    const eventIds = new Set(state.eventIds);
    let globalCount = state.acceptedEvents;
    let physicalLines = state.physicalLines;
    let bytes = state.bytes;
    let sessionExists = state.session.exists;
    let sessionEnded = state.session.ended;
    let lastSequence = state.session.lastSequence;
    let sessionCount = state.session.eventCount;
    let bytesAdded = 0;

    for (let i = 0; i < batch.length; i++) {
      const candidate = batch[i];
      const line = lines[i];
      const parsed = validateTraceEventLine(line);
      if (
        parsed === null ||
        parsed.kind !== candidate.kind ||
        parsed.sessionId !== candidate.sessionId ||
        parsed.sequence !== candidate.sequence ||
        parsed.eventId !== candidate.eventId
      ) {
        throw writerError('TRACE_WRITER_INVALID_EVENT');
      }
      if (eventIds.has(parsed.eventId)) {
        throw writerError('TRACE_WRITER_INVALID_EVENT');
      }
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (parsed.kind === 'session_start') {
        if (sessionExists || parsed.sequence !== 0) {
          throw writerError('TRACE_WRITER_INVALID_EVENT');
        }
        if (globalCount + 1 > MAX_GLOBAL_EVENTS) {
          throw writerError('TRACE_WRITER_EVENT_LIMIT');
        }
        if (sessionCount + 1 > MAX_SESSION_EVENTS) {
          throw writerError('TRACE_WRITER_EVENT_LIMIT');
        }
        if (bytes + lineBytes > MAX_TRACE_BYTES || physicalLines + 1 > MAX_TRACE_PHYSICAL_LINES) {
          throw writerError('TRACE_WRITER_TOO_LARGE');
        }
        if (
          parsed.agent !== this.agent ||
          parsed.baselineFingerprint !== this.baselineFingerprint ||
          parsed.tokenEstimatorVersion !== this.tokenEstimatorVersion
        ) {
          throw writerError('TRACE_WRITER_INVALID_EVENT');
        }
        sessionExists = true;
        sessionEnded = false;
        lastSequence = 0;
        sessionCount = 1;
      } else {
        if (!sessionExists) throw writerError('TRACE_WRITER_INVALID_EVENT');
        if (sessionEnded) throw writerError('TRACE_WRITER_SESSION_CLOSED');
        if (parsed.sequence !== lastSequence + 1) {
          throw writerError('TRACE_WRITER_INVALID_EVENT');
        }
        if (globalCount + 1 > MAX_GLOBAL_EVENTS) {
          throw writerError('TRACE_WRITER_EVENT_LIMIT');
        }
        if (sessionCount + 1 > MAX_SESSION_EVENTS) {
          throw writerError('TRACE_WRITER_EVENT_LIMIT');
        }
        if (bytes + lineBytes > MAX_TRACE_BYTES || physicalLines + 1 > MAX_TRACE_PHYSICAL_LINES) {
          throw writerError('TRACE_WRITER_TOO_LARGE');
        }
        lastSequence = parsed.sequence;
        sessionCount += 1;
        if (parsed.kind === 'session_end') sessionEnded = true;
      }
      eventIds.add(parsed.eventId);
      globalCount += 1;
      physicalLines += 1;
      bytes += lineBytes;
      bytesAdded += lineBytes;
    }
    return { lines, bytesAdded };
  }

  private writeBatch(
    parent: ParentContext,
    lock: LockHandle,
    state: TraceFileState,
    buf: Buffer
  ): void {
    verifyParentIdentity(parent);
    let fd = -1;
    const preSize = state.bytes;
    let wroteData = false;
    try {
      if (IS_WINDOWS) {
        const lst = lstatBigInt(parent.canonicalTracePath);
        if (lst !== null && (lst.isSymbolicLink() || !lst.isFile())) {
          throw writerError('TRACE_WRITER_IO_ERROR');
        }
      }
      try {
        fd = fs.openSync(
          parent.canonicalTracePath,
          O_WRONLY | O_CREAT | O_APPEND | (IS_WINDOWS ? 0 : O_NOFOLLOW),
          0o600
        );
      } catch {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      let fst: fs.BigIntStats;
      try {
        fst = fs.fstatSync(fd, { bigint: true });
      } catch {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      if (!fst.isFile()) throw writerError('TRACE_WRITER_IO_ERROR');
      verifyParentIdentity(parent);
      try {
        fs.fchmodSync(fd, 0o600);
        fst = fs.fstatSync(fd, { bigint: true });
      } catch {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      if (fst.size !== BigInt(preSize)) {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      this.verifyLock(parent, lock);
      let written = 0;
      wroteData = buf.length > 0;
      while (written < buf.length) {
        let n: number;
        try {
          n = fs.writeSync(fd, buf, written, buf.length - written, null);
        } catch {
          throw writerError('TRACE_WRITER_IO_ERROR');
        }
        if (n <= 0) throw writerError('TRACE_WRITER_IO_ERROR');
        written += n;
      }
      try {
        fs.fsyncSync(fd);
      } catch {
        throw writerError('TRACE_WRITER_IO_ERROR');
      }
      closeQuietly(fd);
      fd = -1;
    } catch (err) {
      if (fd >= 0) {
        if (
          wroteData &&
          !(err instanceof TraceWriterError && err.code === 'TRACE_WRITER_LOCK_TIMEOUT')
        ) {
          try {
            fs.ftruncateSync(fd, preSize);
          } catch {
            // best-effort rollback
          }
        }
        closeQuietly(fd);
        fd = -1;
      }
      if (err instanceof TraceWriterError) throw err;
      throw writerError('TRACE_WRITER_IO_ERROR');
    } finally {
      if (fd >= 0) closeQuietly(fd);
    }
  }
}
