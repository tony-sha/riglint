import * as fs from 'node:fs';
import { TextDecoder } from 'node:util';
import { formatTraceTerminalReport } from '../format/trace-terminal.js';
import { analyzeParsedTrace } from '../trace/analyze.js';
import { parseTraceText } from '../trace/parse.js';
import { redactTraceReport } from '../trace/redact.js';
import { TraceInputError } from '../types/runtime.js';
import type { RigLintTraceReport } from '../types/runtime.js';
import { createAdapterContext, type AdapterContext } from '../adapters/context.js';
import { AdapterError } from '../adapters/errors.js';
import type { TraceWatchOptions, TraceWatchResult } from '../adapters/types.js';

const MAX_TRACE_BYTES = 10 * 1024 * 1024;
const MAX_TRACE_LINES = 100_000;
const READ_CHUNK_BYTES = 64 * 1024;

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === code
  );
}

function invalidArgument(): AdapterError {
  return new AdapterError('WATCH_INVALID_ARGUMENT');
}

function mapFsError(err: unknown, continuous: boolean): 'missing' {
  if (isErrno(err, 'ENOENT')) {
    if (continuous) return 'missing';
    throw new AdapterError('TRACE_UNREADABLE');
  }
  if (isErrno(err, 'EACCES') || isErrno(err, 'EPERM')) {
    throw new AdapterError('TRACE_UNREADABLE');
  }
  throw new AdapterError('WATCH_FILE_ERROR');
}

function readBoundedTrace(tracePath: string, continuous: boolean): Buffer | null {
  let fd: number | null = null;
  try {
    let preStat: fs.Stats;
    try {
      preStat = fs.statSync(tracePath);
    } catch (err) {
      if (mapFsError(err, continuous) === 'missing') return null;
      throw new AdapterError('WATCH_FILE_ERROR');
    }
    if (!preStat.isFile()) {
      throw new AdapterError('TRACE_NOT_REGULAR_FILE');
    }

    const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
    try {
      fd = fs.openSync(tracePath, flags);
    } catch (err) {
      if (mapFsError(err, continuous) === 'missing') return null;
      throw new AdapterError('WATCH_FILE_ERROR');
    }

    let fdStat: fs.Stats;
    try {
      fdStat = fs.fstatSync(fd);
    } catch (err) {
      if (mapFsError(err, continuous) === 'missing') return null;
      throw new AdapterError('WATCH_FILE_ERROR');
    }
    if (!fdStat.isFile()) {
      throw new AdapterError('TRACE_NOT_REGULAR_FILE');
    }
    if (fdStat.size > MAX_TRACE_BYTES) {
      throw new AdapterError('TRACE_TOO_LARGE');
    }

    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const readLimit = MAX_TRACE_BYTES + 1;
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(buffer.length, readLimit - totalRead);
      let bytesRead: number;
      try {
        bytesRead = fs.readSync(fd, buffer, 0, toRead, null);
      } catch (err) {
        if (mapFsError(err, continuous) === 'missing') return null;
        throw new AdapterError('WATCH_FILE_ERROR');
      }
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > MAX_TRACE_BYTES) {
        throw new AdapterError('TRACE_TOO_LARGE');
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }

    const data = Buffer.concat(chunks, totalRead);

    let newlineCount = 0;
    for (let i = 0; i < totalRead; i++) {
      if (data[i] === 0x0a) {
        newlineCount += 1;
        if (newlineCount > MAX_TRACE_LINES) {
          throw new AdapterError('TRACE_LINE_LIMIT');
        }
      }
    }
    const physicalLines =
      totalRead === 0 ? 0 : newlineCount + (data[totalRead - 1] === 0x0a ? 0 : 1);
    if (physicalLines > MAX_TRACE_LINES) {
      throw new AdapterError('TRACE_LINE_LIMIT');
    }
    return data;
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw new AdapterError('WATCH_FILE_ERROR');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failures
      }
    }
  }
}

function decodeLine(
  decoder: TextDecoder,
  data: Buffer,
  start: number,
  end: number
): string {
  if (start === end) return '';
  try {
    return decoder.decode(data.subarray(start, end));
  } catch {
    return '\u0000';
  }
}

function decodeFullTrace(data: Buffer): string {
  if (data.length === 0) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const lines: string[] = [];
  let lineStart = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) {
      lines.push(decodeLine(decoder, data, lineStart, i));
      lineStart = i + 1;
    }
  }
  if (lineStart < data.length) {
    lines.push(decodeLine(decoder, data, lineStart, data.length));
  }
  const endsWithLf = data[data.length - 1] === 0x0a;
  return lines.join('\n') + (endsWithLf ? '\n' : '');
}

function findLastNewline(data: Buffer): number {
  for (let i = data.length - 1; i >= 0; i--) {
    if (data[i] === 0x0a) return i;
  }
  return -1;
}

function decodeCompletePrefix(data: Buffer, lastLf: number): string {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const lines: string[] = [];
  let lineStart = 0;
  for (let i = 0; i <= lastLf; i++) {
    if (data[i] === 0x0a) {
      lines.push(decodeLine(decoder, data, lineStart, i));
      lineStart = i + 1;
    }
  }
  return lines.join('\n') + '\n';
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => finish();
    const timer = setTimeout(finish, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) finish();
    }
  });
}

async function waitInterval(
  ms: number,
  signal: AbortSignal | undefined,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
): Promise<void> {
  if (signal?.aborted) return;
  if (!signal) {
    await sleepFn(ms);
    return;
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([sleepFn(ms, signal), abortPromise]);
  } finally {
    if (onAbort !== null) signal.removeEventListener('abort', onAbort);
  }
}

interface ValidatedOptions {
  tracePath: string;
  projectDir: string;
  intervalMs: number;
  once: boolean;
  maxUpdates: number | undefined;
  json: boolean;
  locale: 'en' | 'zh-CN';
  projectOnly: boolean;
  globalOnly: boolean;
  signal: AbortSignal | undefined;
  env: Record<string, string | undefined> | undefined;
  onUpdate: ((text: string, report: RigLintTraceReport) => void) | undefined;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function validateOptions(options: TraceWatchOptions): ValidatedOptions {
  if (typeof options !== 'object' || options === null) {
    throw invalidArgument();
  }
  const tracePath = options.tracePath;
  if (
    typeof tracePath !== 'string' ||
    tracePath === '' ||
    tracePath === '-' ||
    tracePath.includes('\0')
  ) {
    throw invalidArgument();
  }
  if (
    options.projectOnly !== undefined &&
    typeof options.projectOnly !== 'boolean'
  ) {
    throw invalidArgument();
  }
  if (
    options.globalOnly !== undefined &&
    typeof options.globalOnly !== 'boolean'
  ) {
    throw invalidArgument();
  }
  const projectOnly = options.projectOnly === true;
  const globalOnly = options.globalOnly === true;
  if (projectOnly && globalOnly) throw invalidArgument();

  let intervalMs = 500;
  if (options.intervalMs !== undefined) {
    if (
      typeof options.intervalMs !== 'number' ||
      !Number.isInteger(options.intervalMs) ||
      options.intervalMs < 20 ||
      options.intervalMs > 60000
    ) {
      throw invalidArgument();
    }
    intervalMs = options.intervalMs;
  }

  if (options.once !== undefined && typeof options.once !== 'boolean') {
    throw invalidArgument();
  }
  const once = options.once === true;

  let maxUpdates: number | undefined;
  if (options.maxUpdates !== undefined) {
    if (
      typeof options.maxUpdates !== 'number' ||
      !Number.isInteger(options.maxUpdates) ||
      options.maxUpdates < 1
    ) {
      throw invalidArgument();
    }
    maxUpdates = options.maxUpdates;
  }
  if (once && maxUpdates !== undefined && maxUpdates !== 1) {
    throw invalidArgument();
  }

  if (options.json !== undefined && typeof options.json !== 'boolean') {
    throw invalidArgument();
  }
  const json = options.json === true;

  let locale: 'en' | 'zh-CN' = 'en';
  if (options.locale !== undefined) {
    if (options.locale !== 'en' && options.locale !== 'zh-CN') {
      throw invalidArgument();
    }
    locale = options.locale;
  }

  if (options.onUpdate !== undefined && typeof options.onUpdate !== 'function') {
    throw invalidArgument();
  }
  if (options.sleep !== undefined && typeof options.sleep !== 'function') {
    throw invalidArgument();
  }

  return {
    tracePath,
    projectDir: options.projectDir,
    intervalMs,
    once,
    maxUpdates,
    json,
    locale,
    projectOnly,
    globalOnly,
    signal: options.signal,
    env: options.env,
    onUpdate: options.onUpdate,
    sleep: options.sleep ?? defaultSleep,
  };
}

function emitReport(
  opts: ValidatedOptions,
  context: AdapterContext,
  text: string
): void {
  const parsed = parseTraceText(text);
  const raw = analyzeParsedTrace(parsed, {
    baseline: context.baseline,
    baselineInventory: context.baselineInventory,
    fullInventory: context.fullInventory,
    locale: opts.locale,
  });
  const report = redactTraceReport(raw, context.redactOptions);
  const output = opts.json
    ? JSON.stringify(report)
    : formatTraceTerminalReport(report, { lang: opts.locale, color: false });
  if (opts.onUpdate !== undefined) {
    opts.onUpdate(output, report);
  }
}

async function watchTraceImpl(options: TraceWatchOptions): Promise<TraceWatchResult> {
  const opts = validateOptions(options);
  if (opts.signal?.aborted) return { updates: 0 };

  const context = createAdapterContext({
    projectDir: opts.projectDir,
    env: opts.env,
    projectOnly: opts.projectOnly,
    globalOnly: opts.globalOnly,
  });

  if (opts.once) {
    const data = readBoundedTrace(opts.tracePath, false);
    const text = decodeFullTrace(data ?? Buffer.alloc(0));
    emitReport(opts, context, text);
    return { updates: 1 };
  }

  let updates = 0;
  let previousPrefix: Buffer | null = null;
  const sleepFn = opts.sleep;

  while (!opts.signal?.aborted) {
    const data = readBoundedTrace(opts.tracePath, true);
    if (data !== null) {
      const lastLf = findLastNewline(data);
      if (lastLf >= 0) {
        const prefix = Buffer.from(data.subarray(0, lastLf + 1));
        if (previousPrefix === null || !previousPrefix.equals(prefix)) {
          const text = decodeCompletePrefix(data, lastLf);
          emitReport(opts, context, text);
          previousPrefix = prefix;
          updates += 1;
          if (opts.maxUpdates !== undefined && updates >= opts.maxUpdates) {
            return { updates };
          }
          if (opts.signal?.aborted) return { updates };
        }
      }
    }
    if (opts.signal?.aborted) return { updates };
    try {
      await waitInterval(opts.intervalMs, opts.signal, sleepFn);
    } catch (err) {
      if (opts.signal?.aborted) return { updates };
      if (err instanceof AdapterError) throw err;
      throw new AdapterError('WATCH_FILE_ERROR');
    }
  }
  return { updates };
}

export async function watchTrace(options: TraceWatchOptions): Promise<TraceWatchResult> {
  try {
    return await watchTraceImpl(options);
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    if (err instanceof TraceInputError) {
      switch (err.code) {
        case 'TRACE_UNREADABLE':
          throw new AdapterError('TRACE_UNREADABLE');
        case 'TRACE_NOT_REGULAR_FILE':
          throw new AdapterError('TRACE_NOT_REGULAR_FILE');
        case 'TRACE_TOO_LARGE':
          throw new AdapterError('TRACE_TOO_LARGE');
        case 'TRACE_LINE_LIMIT':
          throw new AdapterError('TRACE_LINE_LIMIT');
        case 'TRACE_INVALID_ARGUMENT':
          throw new AdapterError('WATCH_INVALID_ARGUMENT');
      }
    }
    throw new AdapterError('WATCH_FILE_ERROR');
  }
}
