import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionEndStatus } from '../types/runtime.js';
import { shortHash } from '../utils/hash.js';
import { createAdapterContext, type AdapterContext } from './context.js';
import { AdapterError } from './errors.js';
import { TraceWriterError } from './errors.js';
import {
  clampDurationMs,
  extractClaudeMcpServerName,
  hashExternalId,
  resolveMcpServerByName,
  resolveSkillByName,
} from './resolve.js';
import { TraceWriter, type TraceEventInput } from './trace-writer.js';
import type { ClaudeHookOptions, ClaudeHookResult } from './types.js';

const MAX_HOOK_INPUT_BYTES = 1_048_576;
const MAX_STATE_BYTES = 4096;
const STATE_STALE_MS = 24 * 60 * 60 * 1000;
const HEX12_RE = /^[0-9a-f]{12}$/;
const SESSION_END_ERROR_RE = /error|fail/i;
const SESSION_END_ABORT_RE = /abort|interrupt|cancel/i;

interface StateRecord {
  startedAt: number;
  mcpServerId: string;
  turnId?: string;
}

interface RecognizedInput {
  raw: Record<string, unknown>;
  sessionId: string;
  eventName: string;
  turnId: string | undefined;
}

function isWellFormedUtf16(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function own(raw: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === code
  );
}

function invalidInput(): AdapterError {
  return new AdapterError('HOOK_INVALID_INPUT');
}

function ioError(): AdapterError {
  return new AdapterError('ADAPTER_IO_ERROR');
}

function parseHookInput(inputText: string): Record<string, unknown> {
  if (Buffer.byteLength(inputText, 'utf8') > MAX_HOOK_INPUT_BYTES) {
    throw new AdapterError('HOOK_INPUT_TOO_LARGE');
  }
  if (inputText.length === 0 || !isWellFormedUtf16(inputText)) {
    throw invalidInput();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(inputText);
  } catch {
    throw invalidInput();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw invalidInput();
  }
  return parsed as Record<string, unknown>;
}

function readStateDirOption(options: ClaudeHookOptions): string {
  const raw = options.stateDir === undefined
    ? path.join(os.tmpdir(), 'riglint-hook-state')
    : options.stateDir;
  if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  try {
    return path.resolve(raw);
  } catch {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
}

function verifyStateDir(dir: string, canonical: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw ioError();
    const rp = fs.realpathSync(dir);
    if (rp !== canonical) throw ioError();
    const cst = fs.lstatSync(canonical);
    if (cst.isSymbolicLink() || !cst.isDirectory()) throw ioError();
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
}

function ensureStateDir(dir: string): string {
  try {
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(dir);
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw ioError();
    }
    if (st !== null) {
      if (st.isSymbolicLink() || !st.isDirectory()) throw ioError();
    } else {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch {
        throw ioError();
      }
      st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw ioError();
    }
    const canonical = fs.realpathSync(dir);
    verifyStateDir(dir, canonical);
    return canonical;
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
}

function existingStateDir(dir: string): string | null {
  try {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return null;
      throw ioError();
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw ioError();
    const canonical = fs.realpathSync(dir);
    verifyStateDir(dir, canonical);
    return canonical;
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
}

function cleanupStaleStateFiles(canonicalDir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(canonicalDir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(canonicalDir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (now - st.mtimeMs > STATE_STALE_MS) {
        try {
          fs.unlinkSync(full);
        } catch {
          // best effort
        }
      }
    } catch {
      // best effort
    }
  }
}

function parseStateRecord(text: string): StateRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'startedAt' && key !== 'mcpServerId' && key !== 'turnId') return null;
  }
  const startedAt = obj.startedAt;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt < 0) {
    return null;
  }
  const mcpServerId = obj.mcpServerId;
  if (typeof mcpServerId !== 'string' || !HEX12_RE.test(mcpServerId)) return null;
  let turnId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'turnId')) {
    const candidate = obj.turnId;
    if (typeof candidate !== 'string' || !HEX12_RE.test(candidate)) return null;
    turnId = candidate;
  }
  return {
    startedAt,
    mcpServerId,
    ...(turnId !== undefined ? { turnId } : {}),
  };
}

function deleteRegularStateFile(file: string, canonicalDir: string): void {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return;
    fs.unlinkSync(file);
  } catch {
    // best effort
  }
  cleanupStaleStateFiles(canonicalDir);
}

function readState(dir: string, stateKey: string): StateRecord | null {
  let canonical: string | null;
  try {
    canonical = existingStateDir(dir);
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
  if (canonical === null) return null;
  const file = path.join(canonical, `${stateKey}.json`);
  let preStat: fs.Stats;
  try {
    preStat = fs.lstatSync(file);
  } catch (err) {
    if (isErrno(err, 'ENOENT')) {
      cleanupStaleStateFiles(canonical);
      return null;
    }
    throw ioError();
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) throw ioError();

  let fd: number | null = null;
  let invalid = false;
  let record: StateRecord | null = null;
  try {
    const posixFlags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    try {
      fd = fs.openSync(file, posixFlags);
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return null;
      throw ioError();
    }
    let fdStat: fs.Stats;
    try {
      fdStat = fs.fstatSync(fd);
    } catch {
      throw ioError();
    }
    if (!fdStat.isFile()) throw ioError();
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) throw ioError();
    if (process.platform === 'win32') {
      try {
        const rp = fs.realpathSync(file);
        if (rp !== file) throw ioError();
      } catch (err) {
        if (err instanceof AdapterError) throw err;
        throw ioError();
      }
    }
    if (fdStat.size > MAX_STATE_BYTES) {
      invalid = true;
    } else {
      const buf = Buffer.alloc(MAX_STATE_BYTES + 1);
      let total = 0;
      while (total <= MAX_STATE_BYTES) {
        let n: number;
        try {
          n = fs.readSync(fd, buf, total, buf.length - total, null);
        } catch {
          throw ioError();
        }
        if (n === 0) break;
        total += n;
        if (total > MAX_STATE_BYTES) {
          invalid = true;
          break;
        }
      }
      if (!invalid) {
        let text: string;
        let decoded = true;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, total));
        } catch {
          decoded = false;
          text = '';
        }
        if (!decoded) {
          invalid = true;
        } else {
          record = parseStateRecord(text);
          if (record === null) invalid = true;
        }
      }
    }
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
  if (invalid) {
    deleteRegularStateFile(file, canonical);
    return null;
  }
  cleanupStaleStateFiles(canonical);
  return record;
}

function writeState(dir: string, stateKey: string, record: StateRecord): void {
  let canonical: string;
  try {
    canonical = ensureStateDir(dir);
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
  const target = path.join(canonical, `${stateKey}.json`);
  try {
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) throw ioError();
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw err;
    }
    cleanupStaleStateFiles(canonical);
    verifyStateDir(dir, canonical);

    const tempName = `.${stateKey}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const tempPath = path.join(canonical, tempName);
    const data = Buffer.from(JSON.stringify(record), 'utf8');
    let fd: number | null = null;
    let renamed = false;
    try {
      try {
        fd = fs.openSync(tempPath, 'wx', 0o600);
      } catch {
        throw ioError();
      }
      let written = 0;
      while (written < data.length) {
        let n: number;
        try {
          n = fs.writeSync(fd, data, written, data.length - written);
        } catch {
          throw ioError();
        }
        if (n <= 0) throw ioError();
        written += n;
      }
      try {
        fs.fsyncSync(fd);
      } catch {
        throw ioError();
      }
      fs.closeSync(fd);
      fd = null;

      verifyStateDir(dir, canonical);
      try {
        const st = fs.lstatSync(target);
        if (st.isSymbolicLink() || !st.isFile()) throw ioError();
      } catch (err) {
        if (!isErrno(err, 'ENOENT')) throw err;
      }
      try {
        fs.renameSync(tempPath, target);
      } catch {
        throw ioError();
      }
      renamed = true;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (!renamed) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore
        }
      }
    }
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
}

function removeStateFile(dir: string, stateKey: string): void {
  let canonical: string | null;
  try {
    canonical = existingStateDir(dir);
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
  if (canonical === null) return;
  const file = path.join(canonical, `${stateKey}.json`);
  try {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch (err) {
      if (isErrno(err, 'ENOENT')) {
        cleanupStaleStateFiles(canonical);
        return;
      }
      throw ioError();
    }
    if (st.isSymbolicLink() || !st.isFile()) throw ioError();
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw ioError();
    }
    cleanupStaleStateFiles(canonical);
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
}

function createContext(options: ClaudeHookOptions): AdapterContext {
  return createAdapterContext({ projectDir: options.projectDir, env: options.env });
}

function currentTime(options: ClaudeHookOptions): number {
  if (typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)) {
    return options.nowMs;
  }
  return Date.now();
}

function openWriter(
  options: ClaudeHookOptions,
  context: AdapterContext,
  sessionId: string
): TraceWriter {
  return TraceWriter.open({
    tracePath: options.tracePath,
    sessionId,
    agent: 'claude',
    baselineFingerprint: context.baselineFingerprint,
    tokenEstimatorVersion: context.tokenEstimatorVersion,
  });
}

function isSessionClosed(err: unknown): boolean {
  return err instanceof TraceWriterError && err.code === 'TRACE_WRITER_SESSION_CLOSED';
}

function hasMcpPayload(raw: Record<string, unknown>): boolean {
  const mcpServer = own(raw, 'mcp_server');
  if (typeof mcpServer === 'string' && mcpServer.trim() !== '') return true;
  if (
    typeof mcpServer === 'object' &&
    mcpServer !== null &&
    !Array.isArray(mcpServer)
  ) {
    const name = (mcpServer as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim() !== '') return true;
  }
  const toolName = own(raw, 'tool_name');
  if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
    return toolName.slice('mcp__'.length) !== '';
  }
  return false;
}

function recognizedInput(raw: Record<string, unknown>): RecognizedInput | null {
  const sessionIdRaw = own(raw, 'session_id');
  const eventName = own(raw, 'hook_event_name');
  if (!isNonEmptyString(sessionIdRaw) || !isNonEmptyString(eventName)) return null;
  const promptId = own(raw, 'prompt_id');
  const turnId = isNonEmptyString(promptId)
    ? hashExternalId('claude-turn', promptId)
    : undefined;
  return {
    raw,
    sessionId: hashExternalId('claude-session', sessionIdRaw),
    eventName,
    turnId,
  };
}

function handleSessionStart(input: RecognizedInput, options: ClaudeHookOptions): ClaudeHookResult {
  const context = createContext(options);
  const writer = openWriter(options, context, input.sessionId);
  try {
    writer.ensureSessionStart();
  } catch (err) {
    if (isSessionClosed(err)) {
      return { handled: true, eventKind: input.eventName, eventsWritten: 0 };
    }
    throw err;
  }
  return {
    handled: true,
    eventKind: input.eventName,
    eventsWritten: writer.getEventsWritten(),
  };
}

function handleSessionEnd(input: RecognizedInput, options: ClaudeHookOptions): ClaudeHookResult {
  const texts: string[] = [];
  for (const key of ['reason', 'status']) {
    const value = own(input.raw, key);
    if (typeof value === 'string') texts.push(value);
  }
  let status: SessionEndStatus = 'ok';
  if (texts.some((text) => SESSION_END_ERROR_RE.test(text))) {
    status = 'error';
  } else if (texts.some((text) => SESSION_END_ABORT_RE.test(text))) {
    status = 'aborted';
  }
  const context = createContext(options);
  const writer = openWriter(options, context, input.sessionId);
  try {
    writer.close(status);
  } catch (err) {
    if (isSessionClosed(err)) {
      return { handled: true, eventKind: input.eventName, eventsWritten: 0 };
    }
    throw err;
  }
  return {
    handled: true,
    eventKind: input.eventName,
    eventsWritten: writer.getEventsWritten(),
  };
}

function readSkillName(raw: Record<string, unknown>): string | null {
  const toolName = own(raw, 'tool_name');
  if (toolName !== 'Skill') return null;
  const toolInput = own(raw, 'tool_input');
  if (typeof toolInput !== 'object' || toolInput === null || Array.isArray(toolInput)) {
    return null;
  }
  const skill = (toolInput as { skill?: unknown }).skill;
  if (typeof skill !== 'string' || skill.trim() === '') return null;
  return skill;
}

function handleSkill(
  input: RecognizedInput,
  skillName: string,
  options: ClaudeHookOptions
): ClaudeHookResult {
  const context = createContext(options);
  const resolved = resolveSkillByName(context.fullInventory, skillName, 'claude');
  const writer = openWriter(options, context, input.sessionId);
  const eventInput: TraceEventInput = {
    kind: 'skill_activated',
    skillId: resolved.id,
    activationMode: 'trigger',
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
  };
  try {
    writer.append(eventInput);
  } catch (err) {
    if (isSessionClosed(err)) {
      return { handled: true, eventKind: input.eventName, eventsWritten: 0 };
    }
    throw err;
  }
  return {
    handled: true,
    eventKind: input.eventName,
    eventsWritten: writer.getEventsWritten(),
  };
}

function handleMcpPre(input: RecognizedInput, options: ClaudeHookOptions): ClaudeHookResult {
  const toolUseId = own(input.raw, 'tool_use_id');
  if (!isNonEmptyString(toolUseId)) return { handled: false, eventsWritten: 0 };
  if (!hasMcpPayload(input.raw)) return { handled: false, eventsWritten: 0 };
  const context = createContext(options);
  const name = extractClaudeMcpServerName(
    context.fullInventory,
    own(input.raw, 'mcp_server'),
    own(input.raw, 'tool_name')
  );
  if (name === null) return { handled: false, eventsWritten: 0 };
  const resolved = resolveMcpServerByName(context.fullInventory, name, 'claude');
  const stateKey = shortHash('hook-state:' + input.sessionId + ':' + toolUseId);
  const stateDir = readStateDirOption(options);
  const record: StateRecord = {
    startedAt: currentTime(options),
    mcpServerId: resolved.id,
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
  };
  writeState(stateDir, stateKey, record);
  return { handled: true, eventKind: input.eventName, eventsWritten: 0 };
}

function handleMcpPost(input: RecognizedInput, options: ClaudeHookOptions): ClaudeHookResult {
  const toolUseId = own(input.raw, 'tool_use_id');
  const hasStateKey = isNonEmptyString(toolUseId);
  const payloadPotential = hasMcpPayload(input.raw);
  if (!hasStateKey && !payloadPotential) return { handled: false, eventsWritten: 0 };

  const stateKey = hasStateKey
    ? shortHash('hook-state:' + input.sessionId + ':' + toolUseId)
    : null;
  const stateDir = stateKey !== null ? readStateDirOption(options) : null;
  const state = stateKey !== null && stateDir !== null
    ? readState(stateDir, stateKey)
    : null;
  if (!payloadPotential && state === null) return { handled: false, eventsWritten: 0 };

  let context: AdapterContext | null = null;
  let mcpServerId: string | null = null;
  if (payloadPotential) {
    context = createContext(options);
    const name = extractClaudeMcpServerName(
      context.fullInventory,
      own(input.raw, 'mcp_server'),
      own(input.raw, 'tool_name')
    );
    if (name !== null) {
      mcpServerId = resolveMcpServerByName(context.fullInventory, name, 'claude').id;
    } else if (state !== null) {
      mcpServerId = state.mcpServerId;
    } else {
      return { handled: false, eventsWritten: 0 };
    }
  } else if (state !== null) {
    mcpServerId = state.mcpServerId;
  }
  if (mcpServerId === null) return { handled: false, eventsWritten: 0 };
  if (context === null) context = createContext(options);

  const durationRaw = own(input.raw, 'duration_ms');
  let durationMs: number;
  if (
    typeof durationRaw === 'number' &&
    Number.isFinite(durationRaw) &&
    durationRaw >= 0
  ) {
    durationMs = clampDurationMs(durationRaw);
  } else if (state !== null) {
    const now = currentTime(options);
    durationMs = now >= state.startedAt
      ? clampDurationMs(now - state.startedAt)
      : 0;
  } else {
    durationMs = 0;
  }

  const ok = input.eventName === 'PostToolUse';
  let failureCode: 'unknown' | 'tool_error' | undefined;
  if (!ok) {
    failureCode = own(input.raw, 'is_interrupt') === true ? 'unknown' : 'tool_error';
  }
  const turnId = input.turnId !== undefined ? input.turnId : state?.turnId;
  const eventInput: TraceEventInput = {
    kind: 'mcp_called',
    mcpServerId,
    ok,
    durationMs,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(failureCode !== undefined ? { failureCode } : {}),
  };
  const writer = openWriter(options, context, input.sessionId);
  try {
    writer.append(eventInput);
  } catch (err) {
    if (isSessionClosed(err)) {
      if (stateKey !== null && stateDir !== null) removeStateFile(stateDir, stateKey);
      return { handled: true, eventKind: input.eventName, eventsWritten: 0 };
    }
    throw err;
  }
  if (stateKey !== null && stateDir !== null) removeStateFile(stateDir, stateKey);
  return {
    handled: true,
    eventKind: input.eventName,
    eventsWritten: writer.getEventsWritten(),
  };
}

export function runClaudeHook(options: ClaudeHookOptions): ClaudeHookResult {
  if (typeof options !== 'object' || options === null) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  const inputText = options.inputText;
  if (typeof inputText !== 'string') throw invalidInput();
  const raw = parseHookInput(inputText);
  const recognized = recognizedInput(raw);
  if (recognized === null) return { handled: false, eventsWritten: 0 };

  switch (recognized.eventName) {
    case 'SessionStart':
      return handleSessionStart(recognized, options);
    case 'SessionEnd':
      return handleSessionEnd(recognized, options);
    case 'PreToolUse': {
      const skillName = readSkillName(raw);
      if (skillName !== null) {
        return handleSkill(recognized, skillName, options);
      }
      return handleMcpPre(recognized, options);
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return handleMcpPost(recognized, options);
    default:
      return { handled: false, eventsWritten: 0 };
  }
}
