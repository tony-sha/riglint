import type { SessionEndStatus } from '../types/runtime.js';
import { sha256Hex } from '../utils/hash.js';
import { createAdapterContext, type AdapterContext } from './context.js';
import { AdapterError } from './errors.js';
import { clampDurationMs, hashExternalId, resolveMcpServerByName } from './resolve.js';
import { TraceWriter, type TraceEventInput } from './trace-writer.js';
import type { CodexExecOptions, CodexExecResult } from './types.js';

const MAX_CODEX_INPUT_BYTES = 10_485_760;

interface PendingCall {
  startedAt: number;
  serverName: string;
}

interface RecordedCall {
  serverName: string;
  ok: boolean;
  failureCode?: 'unknown' | 'tool_error' | 'protocol_error';
  durationMs: number;
}

interface ParsedStream {
  threadId: string | null;
  calls: RecordedCall[];
  pending: PendingCall[];
  stickyError: boolean;
  invalidLines: number;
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

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function finiteDuration(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return clampDurationMs(value);
  }
  return null;
}

function pickDuration(item: Record<string, unknown>): number | null {
  const a = finiteDuration(own(item, 'duration_ms'));
  if (a !== null) return a;
  const b = finiteDuration(own(item, 'durationMs'));
  if (b !== null) return b;
  const c = finiteDuration(own(item, 'duration'));
  if (c !== null) return c;
  return null;
}

function parseStream(inputText: string, nowMs: () => number): ParsedStream {
  let threadId: string | null = null;
  const calls: RecordedCall[] = [];
  const pending = new Map<string, PendingCall>();
  const completedIds = new Set<string>();
  let stickyError = false;
  let invalidLines = 0;

  let text = inputText;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  for (const line of lines) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalidLines++;
      continue;
    }
    if (!isPlainObject(parsed)) {
      invalidLines++;
      continue;
    }
    const type = own(parsed, 'type');
    if (type === 'thread.started') {
      if (threadId === null) {
        const rawThreadId = own(parsed, 'thread_id');
        if (nonEmptyString(rawThreadId)) {
          threadId = rawThreadId;
        }
      }
      continue;
    }
    if (type === 'turn.failed' || type === 'error') {
      stickyError = true;
      continue;
    }
    if (type !== 'item.started' && type !== 'item.completed') continue;

    const rawItem = own(parsed, 'item');
    if (!isPlainObject(rawItem)) continue;
    const itemKind = rawItem.type ?? rawItem.item_type;
    if (itemKind !== 'mcp_tool_call') continue;

    const idRaw = own(rawItem, 'id');
    const id = nonEmptyString(idRaw) ? idRaw : null;
    const serverRaw = own(rawItem, 'server');
    const serverName = nonEmptyString(serverRaw) ? serverRaw : null;

    if (type === 'item.started') {
      if (id === null) continue;
      pending.set(id, {
        startedAt: nowMs(),
        serverName: serverName ?? '',
      });
      completedIds.delete(id);
      continue;
    }

    // item.completed
    if (id !== null && completedIds.has(id)) continue;
    const start = id !== null ? pending.get(id) : undefined;
    const resolvedServerName =
      serverName !== null ? serverName : start !== undefined ? start.serverName : '';

    const statusRaw = own(rawItem, 'status');
    const status = typeof statusRaw === 'string' ? statusRaw.toLowerCase() : '';
    let ok: boolean;
    let failureCode: 'unknown' | 'tool_error' | undefined;
    if (status === 'completed') {
      ok = true;
    } else if (status === 'failed' || status === 'error') {
      ok = false;
      failureCode = 'tool_error';
    } else if (status === 'interrupted') {
      ok = false;
      failureCode = 'unknown';
    } else if (status !== '') {
      ok = false;
      failureCode = 'unknown';
    } else if (
      Object.prototype.hasOwnProperty.call(rawItem, 'error') &&
      own(rawItem, 'error') !== null &&
      own(rawItem, 'error') !== undefined
    ) {
      ok = false;
      failureCode = 'tool_error';
    } else {
      ok = true;
    }

    let durationMs = pickDuration(rawItem);
    if (durationMs === null) {
      if (start !== undefined) {
        durationMs = clampDurationMs(nowMs() - start.startedAt);
      } else {
        durationMs = 0;
      }
    }
    calls.push({
      serverName: resolvedServerName,
      ok,
      ...(failureCode !== undefined ? { failureCode } : {}),
      durationMs,
    });
    if (id !== null) {
      pending.delete(id);
      completedIds.add(id);
    }
  }

  const pendingList = Array.from(pending.values());
  if (pendingList.length > 0) {
    const now = nowMs();
    for (const call of pendingList) {
      calls.push({
        serverName: call.serverName,
        ok: false,
        failureCode: 'protocol_error',
        durationMs: clampDurationMs(now - call.startedAt),
      });
    }
  }

  return {
    threadId,
    calls,
    pending: pendingList,
    stickyError,
    invalidLines,
  };
}

function resolveServerName(context: AdapterContext, serverName: string): string {
  return resolveMcpServerByName(context.fullInventory, serverName, 'codex').id;
}

export function runCodexExecAdapter(options: CodexExecOptions): CodexExecResult {
  if (typeof options !== 'object' || options === null) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  const inputText = options.inputText;
  if (typeof inputText !== 'string') {
    throw new AdapterError('CODEX_INVALID_INPUT');
  }
  if (Buffer.byteLength(inputText, 'utf8') > MAX_CODEX_INPUT_BYTES) {
    throw new AdapterError('CODEX_INPUT_TOO_LARGE');
  }
  if (!isWellFormedUtf16(inputText)) {
    throw new AdapterError('CODEX_INVALID_INPUT');
  }
  const nowFn = typeof options.nowMs === 'function' ? options.nowMs : () => Date.now();
  const parsed = parseStream(inputText, nowFn);
  const hasSession = parsed.threadId !== null || parsed.calls.length > 0;
  if (!hasSession) {
    return { handled: false, eventsWritten: 0, invalidLines: parsed.invalidLines };
  }

  const sessionId = parsed.threadId !== null
    ? hashExternalId('codex-thread', parsed.threadId)
    : hashExternalId('codex-stream', sha256Hex(inputText));

  const context = createAdapterContext({
    projectDir: options.projectDir,
    env: options.env,
  });

  const writer = TraceWriter.open({
    tracePath: options.tracePath,
    sessionId,
    agent: 'codex',
    baselineFingerprint: context.baselineFingerprint,
    tokenEstimatorVersion: context.tokenEstimatorVersion,
  });
  writer.ensureSessionStart();
  for (const call of parsed.calls) {
    const eventInput: TraceEventInput = {
      kind: 'mcp_called',
      mcpServerId: resolveServerName(context, call.serverName),
      ok: call.ok,
      durationMs: call.durationMs,
      ...(call.failureCode !== undefined ? { failureCode: call.failureCode } : {}),
    };
    writer.append(eventInput);
  }
  const status: SessionEndStatus =
    parsed.stickyError || parsed.pending.length > 0 ? 'error' : 'ok';
  writer.close(status);
  return {
    handled: true,
    eventsWritten: writer.getEventsWritten(),
    invalidLines: parsed.invalidLines,
  };
}
