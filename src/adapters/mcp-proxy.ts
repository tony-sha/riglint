import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import type { Readable, Writable } from 'node:stream';
import { StdioFrameDecoder } from '../mcp/stdio.js';
import type { AgentId } from '../types/inventory.js';
import type { SessionEndStatus } from '../types/runtime.js';
import { shortHash } from '../utils/hash.js';
import { createAdapterContext } from './context.js';
import { AdapterError, TraceWriterError } from './errors.js';
import { clampDurationMs, resolveMcpServerForLaunch } from './resolve.js';
import { TraceWriter } from './trace-writer.js';
import type { TraceEventInput } from './trace-writer.js';
import type { McpProxyOptions, McpProxyResult } from './types.js';

type FailureCode = 'timeout' | 'spawn_error' | 'protocol_error' | 'tool_error' | 'unknown';

interface NormalizedOptions {
  projectDir: string;
  tracePath: string;
  serverName: string;
  agent?: AgentId;
  scope?: 'project' | 'global';
  startupTimeoutMs: number;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  input: Readable;
  output: Writable;
  error: Writable;
  signal?: AbortSignal;
}

interface PendingCall {
  startedAt: number;
}

function invalidArgs(): AdapterError {
  return new AdapterError('MCP_PROXY_INVALID_ARGS');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isReadable(value: unknown): value is Readable {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.on === 'function' &&
    typeof candidate.off === 'function' &&
    typeof candidate.pause === 'function' &&
    typeof candidate.resume === 'function'
  );
}

function isWritable(value: unknown): value is Writable {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.on === 'function' &&
    typeof candidate.off === 'function' &&
    typeof candidate.write === 'function'
  );
}

function isAbortSignal(value: unknown): value is AbortSignal {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.aborted === 'boolean' &&
    typeof candidate.addEventListener === 'function' &&
    typeof candidate.removeEventListener === 'function'
  );
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

function idKey(id: unknown): string | null {
  if (typeof id === 'string') return `string:${id}`;
  if (typeof id === 'number') return `number:${String(id)}`;
  return null;
}

function signalExitCode(signal: NodeJS.Signals): number {
  const table = os.constants.signals as unknown as Record<string, number | undefined>;
  const number = table[signal];
  return typeof number === 'number' && number > 0 ? 128 + number : 1;
}

function normalizeOptions(raw: McpProxyOptions): NormalizedOptions {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalidArgs();
  const options = raw as unknown as Record<string, unknown>;

  const projectDir = options.projectDir;
  if (
    typeof projectDir !== 'string' ||
    projectDir.trim() === '' ||
    projectDir.includes('\0')
  ) {
    throw invalidArgs();
  }
  const tracePath = options.tracePath;
  if (
    typeof tracePath !== 'string' ||
    tracePath.length === 0 ||
    tracePath === '-' ||
    tracePath.includes('\0')
  ) {
    throw invalidArgs();
  }
  const serverName = options.serverName;
  if (
    typeof serverName !== 'string' ||
    serverName.trim() === '' ||
    serverName.includes('\0')
  ) {
    throw invalidArgs();
  }
  const command = options.command;
  if (typeof command !== 'string' || command.length === 0 || command.includes('\0')) {
    throw invalidArgs();
  }
  const rawArgs = options.args;
  if (!Array.isArray(rawArgs)) throw invalidArgs();
  const args: string[] = [];
  for (const item of rawArgs) {
    if (typeof item !== 'string' || item.includes('\0')) throw invalidArgs();
    args.push(item);
  }

  let startupTimeoutMs = 30_000;
  if (options.startupTimeoutMs !== undefined) {
    const value = options.startupTimeoutMs;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 100 ||
      value > 600_000
    ) {
      throw invalidArgs();
    }
    startupTimeoutMs = value;
  }

  let agent: AgentId | undefined;
  if (options.agent !== undefined) {
    if (typeof options.agent !== 'string' || options.agent.length === 0) throw invalidArgs();
    agent = options.agent as AgentId;
  }

  let scope: 'project' | 'global' | undefined;
  if (options.scope !== undefined) {
    if (options.scope !== 'project' && options.scope !== 'global') throw invalidArgs();
    scope = options.scope;
  }

  let cwd: string | undefined;
  if (options.cwd !== undefined) {
    if (
      typeof options.cwd !== 'string' ||
      options.cwd.length === 0 ||
      options.cwd.includes('\0')
    ) {
      throw invalidArgs();
    }
    cwd = options.cwd;
  }

  let env: Record<string, string | undefined> | undefined;
  if (options.env !== undefined) {
    if (
      typeof options.env !== 'object' ||
      options.env === null ||
      Array.isArray(options.env)
    ) {
      throw invalidArgs();
    }
    const copy: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(options.env as Record<string, unknown>)) {
      if (key.includes('\0')) throw invalidArgs();
      if (value !== undefined) {
        if (typeof value !== 'string' || value.includes('\0')) throw invalidArgs();
        copy[key] = value;
      }
    }
    env = copy;
  }

  const input = options.input === undefined ? process.stdin : options.input;
  if (!isReadable(input)) throw invalidArgs();
  const output = options.output === undefined ? process.stdout : options.output;
  if (!isWritable(output)) throw invalidArgs();
  const errorStream = options.error === undefined ? process.stderr : options.error;
  if (!isWritable(errorStream)) throw invalidArgs();

  let signal: AbortSignal | undefined;
  if (options.signal !== undefined) {
    if (!isAbortSignal(options.signal)) throw invalidArgs();
    signal = options.signal;
  }

  return {
    projectDir,
    tracePath,
    serverName,
    ...(agent === undefined ? {} : { agent }),
    ...(scope === undefined ? {} : { scope }),
    startupTimeoutMs,
    command,
    args,
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    input,
    output,
    error: errorStream,
    ...(signal === undefined ? {} : { signal }),
  };
}

class BackpressureSink {
  private readonly stream: Writable;
  private readonly onDrain: () => void;
  private waitingForDrain = false;
  private pausedSource: Readable | null = null;
  private broken = false;
  private waiters: Array<() => void> = [];

  constructor(stream: Writable) {
    this.stream = stream;
    this.onDrain = () => {
      if (!this.waitingForDrain) return;
      this.waitingForDrain = false;
      const source = this.pausedSource;
      this.pausedSource = null;
      if (source !== null) {
        try {
          source.resume();
        } catch {
          // ignore
        }
      }
      const waiters = this.waiters;
      this.waiters = [];
      for (const resolve of waiters) resolve();
    };
    stream.on('drain', this.onDrain);
  }

  get isBroken(): boolean {
    return this.broken;
  }

  write(chunk: Buffer, source: Readable): void {
    if (this.broken) return;
    let ok: boolean;
    try {
      ok = this.stream.write(chunk);
    } catch (err) {
      this.markBroken();
      throw err;
    }
    if (!ok && !this.waitingForDrain) {
      this.waitingForDrain = true;
      this.pausedSource = source;
      try {
        source.pause();
      } catch {
        // ignore
      }
    }
  }

  waitDrained(): Promise<void> {
    if (!this.waitingForDrain) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  markBroken(): void {
    this.broken = true;
    this.release();
  }

  release(): void {
    this.waitingForDrain = false;
    const source = this.pausedSource;
    this.pausedSource = null;
    if (source !== null) {
      try {
        source.resume();
      } catch {
        // ignore
      }
    }
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  detach(): void {
    this.stream.off('drain', this.onDrain);
    this.release();
  }
}

function recordSpawnFailure(writer: TraceWriter, mcpServerId: string): never {
  try {
    writer.append({
      kind: 'mcp_started',
      mcpServerId,
      ok: false,
      failureCode: 'spawn_error',
      durationMs: 0,
    });
    writer.close('error');
  } catch (err) {
    if (err instanceof TraceWriterError) throw err;
    throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
  }
  throw new AdapterError('MCP_PROXY_SPAWN_FAILED');
}

export async function runMcpProxy(options: McpProxyOptions): Promise<McpProxyResult> {
  const opts = normalizeOptions(options);

  let ctx;
  try {
    ctx = createAdapterContext({
      projectDir: opts.projectDir,
      ...(opts.env === undefined ? {} : { env: opts.env }),
    });
  } catch (err) {
    if (err instanceof AdapterError && err.code === 'ADAPTER_INVALID_ARGUMENT') {
      throw invalidArgs();
    }
    throw err;
  }

  const { server } = resolveMcpServerForLaunch(ctx.fullInventory, opts.serverName, {
    ...(opts.agent === undefined ? {} : { agent: opts.agent }),
    ...(opts.scope === undefined ? {} : { scope: opts.scope }),
  });

  const serverRef = shortHash('mcp:' + server.id);
  const sessionId = shortHash('mcp-proxy:' + randomBytes(16).toString('hex'));
  const writer = TraceWriter.open({
    tracePath: opts.tracePath,
    sessionId,
    agent: server.agent,
    baselineFingerprint: ctx.baselineFingerprint,
    tokenEstimatorVersion: ctx.tokenEstimatorVersion,
  });
  writer.ensureSessionStart();

  if (opts.signal?.aborted) {
    writer.close('aborted');
    return { exitCode: 1, serverRef, eventsWritten: writer.getEventsWritten() };
  }

  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(opts.env ?? {}),
  };
  const spawnAt = Date.now();
  let child: ChildProcessWithoutNullStreams;
  let spawnSucceeded = false;
  const earlyCloseRef: {
    value: { code: number | null; signal: NodeJS.Signals | null } | null;
  } = { value: null };
  const onEarlyClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (!spawnSucceeded) return;
    earlyCloseRef.value = { code, signal };
  };

  try {
    child = spawn(opts.command, opts.args, {
      cwd: opts.cwd ?? opts.projectDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      shell: false,
    }) as ChildProcessWithoutNullStreams;
  } catch {
    recordSpawnFailure(writer, server.id);
  }

  child.on('close', onEarlyClose);
  try {
    await new Promise<void>((resolve, reject) => {
      const onSpawn = (): void => {
        spawnSucceeded = true;
        child.off('error', onError);
        resolve();
      };
      const onError = (): void => {
        child.off('spawn', onSpawn);
        reject(new Error('spawn failed'));
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
    });
  } catch {
    child.off('close', onEarlyClose);
    recordSpawnFailure(writer, server.id);
  }

  const onChildErrorNoop = (): void => {
    // Post-spawn child errors must never become uncaught exceptions.
  };
  child.on('error', onChildErrorNoop);

  return await new Promise<McpProxyResult>((resolve, reject) => {
    const input = opts.input;
    const output = opts.output;
    const errorStream = opts.error;
    const clientDecoder = new StdioFrameDecoder();
    const serverDecoder = new StdioFrameDecoder();

    const stdinSink = new BackpressureSink(child.stdin);
    const outputSink = new BackpressureSink(output);
    const errorSink = new BackpressureSink(errorStream);

    let clientDecoderFailed = false;
    let serverDecoderFailed = false;
    let protocolFailure = false;
    let initializeRequested = false;
    let initializePending = false;
    let initializeRecorded = false;
    let initializeKey: string | null = null;
    let initializeEarlyExit = false;
    let abortRequested = false;
    let timedOut = false;
    let outputEpipe = false;
    let fatalError: unknown = null;
    let finalizing = false;
    let finalized = false;
    let childClosed = false;
    let startupTimer: NodeJS.Timeout | null = null;
    let killEscalationTimer: NodeJS.Timeout | null = null;
    let abortListener: (() => void) | null = null;

    const pendingCalls = new Map<string, PendingCall>();
    const cancelledKeys = new Set<string>();

    function startedEvent(
      ok: boolean,
      durationMs: number,
      failureCode?: FailureCode
    ): TraceEventInput {
      const base = {
        kind: 'mcp_started' as const,
        mcpServerId: server.id,
        ok,
        durationMs: clampDurationMs(durationMs),
      };
      return failureCode === undefined ? base : { ...base, failureCode };
    }

    function calledEvent(
      ok: boolean,
      durationMs: number,
      failureCode?: FailureCode
    ): TraceEventInput {
      const base = {
        kind: 'mcp_called' as const,
        mcpServerId: server.id,
        ok,
        durationMs: clampDurationMs(durationMs),
      };
      return failureCode === undefined ? base : { ...base, failureCode };
    }

    function clearStartupTimer(): void {
      if (startupTimer !== null) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
    }

    function clearKillTimer(): void {
      if (killEscalationTimer !== null) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
    }

    function sendKill(signal: NodeJS.Signals): void {
      const pid = child.pid;
      if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          // Fall through to child.kill().
        }
      }
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    }

    function terminateChild(): void {
      if (childClosed || finalized) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      sendKill('SIGTERM');
      if (killEscalationTimer === null) {
        killEscalationTimer = setTimeout(() => {
          killEscalationTimer = null;
          if (childClosed || finalized) return;
          if (child.exitCode !== null || child.signalCode !== null) return;
          sendKill('SIGKILL');
        }, 500);
      }
    }

    function handleFatal(err: unknown): void {
      if (fatalError === null) {
        fatalError =
          err instanceof TraceWriterError ? err : new TraceWriterError('TRACE_WRITER_IO_ERROR');
      }
      clearStartupTimer();
      terminateChild();
    }

    function appendStartedSafe(
      ok: boolean,
      durationMs: number,
      failureCode?: FailureCode
    ): boolean {
      try {
        writer.append(startedEvent(ok, durationMs, failureCode));
        return true;
      } catch (err) {
        handleFatal(err);
        return false;
      }
    }

    function appendCalledSafe(
      ok: boolean,
      durationMs: number,
      failureCode?: FailureCode
    ): boolean {
      try {
        writer.append(calledEvent(ok, durationMs, failureCode));
        return true;
      } catch (err) {
        handleFatal(err);
        return false;
      }
    }

    function handleServerDecoderFailure(): void {
      serverDecoderFailed = true;
      protocolFailure = true;
      if (initializePending && !initializeRecorded) {
        initializePending = false;
        initializeRecorded = true;
        clearStartupTimer();
        appendStartedSafe(false, clampDurationMs(Date.now() - spawnAt), 'protocol_error');
      }
    }

    function armStartupTimer(): void {
      clearStartupTimer();
      startupTimer = setTimeout(() => {
        startupTimer = null;
        handleStartupTimeout();
      }, opts.startupTimeoutMs);
    }

    function handleStartupTimeout(): void {
      if (timedOut || abortRequested || finalized || finalizing) return;
      if (!initializePending || initializeRecorded) return;
      timedOut = true;
      clearStartupTimer();
      const now = Date.now();
      initializePending = false;
      initializeRecorded = true;
      protocolFailure = true;
      if (fatalError === null) {
        let ok = true;
        try {
          writer.append(startedEvent(false, clampDurationMs(now - spawnAt), 'timeout'));
        } catch (err) {
          handleFatal(err);
          ok = false;
        }
        if (ok && pendingCalls.size > 0) {
          const events: TraceEventInput[] = [];
          for (const entry of pendingCalls.values()) {
            events.push(
              calledEvent(false, clampDurationMs(now - entry.startedAt), 'protocol_error')
            );
          }
          pendingCalls.clear();
          protocolFailure = true;
          for (const event of events) {
            try {
              writer.append(event);
            } catch (err) {
              handleFatal(err);
              break;
            }
          }
        } else if (pendingCalls.size > 0) {
          pendingCalls.clear();
        }
      }
      if (!childClosed) terminateChild();
    }

    function handleAbort(): void {
      if (abortRequested || finalized) return;
      abortRequested = true;
      clearStartupTimer();
      const now = Date.now();
      if (fatalError === null) {
        let ok = true;
        if (pendingCalls.size > 0) {
          const events: TraceEventInput[] = [];
          for (const entry of pendingCalls.values()) {
            events.push(
              calledEvent(false, clampDurationMs(now - entry.startedAt), 'protocol_error')
            );
          }
          pendingCalls.clear();
          protocolFailure = true;
          for (const event of events) {
            try {
              writer.append(event);
            } catch (err) {
              handleFatal(err);
              ok = false;
              break;
            }
          }
        }
        if (ok && initializePending && !initializeRecorded) {
          initializePending = false;
          initializeRecorded = true;
          protocolFailure = true;
          try {
            writer.append(
              startedEvent(false, clampDurationMs(now - spawnAt), 'protocol_error')
            );
          } catch (err) {
            handleFatal(err);
          }
        }
      }
      if (!childClosed) terminateChild();
    }

    function handleClientMessage(message: unknown): void {
      if (!isPlainObject(message)) return;
      if (message.jsonrpc !== '2.0') return;
      const method = message.method;
      if (typeof method !== 'string') return;

      if (method === 'notifications/cancelled') {
        const params = message.params;
        if (!isPlainObject(params)) return;
        const key = idKey(params.requestId);
        if (key === null) return;
        const entry = pendingCalls.get(key);
        if (entry === undefined) return;
        pendingCalls.delete(key);
        cancelledKeys.add(key);
        appendCalledSafe(false, clampDurationMs(Date.now() - entry.startedAt), 'unknown');
        return;
      }

      if (method === 'initialize') {
        if (initializeRequested) return;
        const key = idKey(message.id);
        if (key === null) return;
        initializeRequested = true;
        initializeKey = key;
        const now = Date.now();
        if (serverDecoderFailed) {
          if (!initializeRecorded) {
            initializeRecorded = true;
            protocolFailure = true;
            appendStartedSafe(false, clampDurationMs(now - spawnAt), 'protocol_error');
          }
          return;
        }
        initializePending = true;
        armStartupTimer();
        return;
      }

      if (method === 'tools/call') {
        const key = idKey(message.id);
        if (key === null) return;
        if (pendingCalls.has(key)) return;
        cancelledKeys.delete(key);
        pendingCalls.set(key, { startedAt: Date.now() });
      }
    }

    function handleServerMessage(message: unknown): void {
      if (!isPlainObject(message)) return;
      if (message.jsonrpc !== '2.0') return;
      if ('method' in message) return;
      const key = idKey(message.id);
      if (key === null) return;

      if (
        initializePending &&
        initializeKey !== null &&
        key === initializeKey &&
        !initializeRecorded
      ) {
        initializePending = false;
        initializeRecorded = true;
        clearStartupTimer();
        const durationMs = clampDurationMs(Date.now() - spawnAt);
        const hasError = message.error !== null && message.error !== undefined;
        if (hasError) {
          protocolFailure = true;
          appendStartedSafe(false, durationMs, 'protocol_error');
        } else if (isPlainObject(message.result)) {
          appendStartedSafe(true, durationMs);
        } else {
          protocolFailure = true;
          appendStartedSafe(false, durationMs, 'protocol_error');
        }
        return;
      }

      if (cancelledKeys.has(key)) {
        cancelledKeys.delete(key);
        return;
      }

      const entry = pendingCalls.get(key);
      if (entry === undefined) return;
      pendingCalls.delete(key);
      const durationMs = clampDurationMs(Date.now() - entry.startedAt);
      const hasError = message.error !== null && message.error !== undefined;
      if (hasError) {
        appendCalledSafe(false, durationMs, 'tool_error');
      } else if (isPlainObject(message.result)) {
        appendCalledSafe(true, durationMs);
      } else {
        protocolFailure = true;
        appendCalledSafe(false, durationMs, 'protocol_error');
      }
    }

    function handleOutputError(err: unknown): void {
      outputSink.markBroken();
      if (isErrnoCode(err, 'EPIPE')) {
        outputEpipe = true;
        clearStartupTimer();
        if (!childClosed) terminateChild();
      }
    }

    const onInputData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      try {
        stdinSink.write(buf, input);
      } catch {
        // stdinSink marks itself broken; transparent forwarding continues if possible.
      }
      if (clientDecoderFailed) return;
      let frames: ReturnType<StdioFrameDecoder['push']>;
      try {
        frames = clientDecoder.push(buf);
      } catch {
        clientDecoderFailed = true;
        return;
      }
      for (const frame of frames) {
        if (fatalError !== null || finalizing || finalized) break;
        handleClientMessage(frame.json);
      }
    };
    const onInputEnd = (): void => {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    };
    const onInputError = (): void => {
      // Never let input errors become uncaught exceptions.
    };
    const onInputClose = (): void => {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    };

    const onStdoutData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      try {
        outputSink.write(buf, child.stdout);
      } catch (err) {
        handleOutputError(err);
      }
      if (serverDecoderFailed) return;
      let frames: ReturnType<StdioFrameDecoder['push']>;
      try {
        frames = serverDecoder.push(buf);
      } catch {
        handleServerDecoderFailure();
        return;
      }
      for (const frame of frames) {
        if (fatalError !== null || finalizing || finalized) break;
        handleServerMessage(frame.json);
      }
    };
    const onStdoutError = (): void => {
      outputSink.markBroken();
    };
    const onStderrData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      try {
        errorSink.write(buf, child.stderr);
      } catch {
        // errorSink marks itself broken.
      }
    };
    const onStderrError = (): void => {
      errorSink.markBroken();
    };
    const onStdinError = (): void => {
      stdinSink.markBroken();
    };
    const onOutputError = (err: unknown): void => {
      handleOutputError(err);
    };
    const onOutputClose = (): void => {
      outputSink.markBroken();
    };
    const onErrorStreamError = (): void => {
      errorSink.markBroken();
    };
    const onErrorStreamClose = (): void => {
      errorSink.markBroken();
    };

    function cleanup(): void {
      clearStartupTimer();
      clearKillTimer();
      if (opts.signal !== undefined && abortListener !== null) {
        try {
          opts.signal.removeEventListener('abort', abortListener);
        } catch {
          // ignore
        }
        abortListener = null;
      }
      input.off('data', onInputData);
      input.off('end', onInputEnd);
      input.off('error', onInputError);
      input.off('close', onInputClose);
      output.off('error', onOutputError);
      output.off('close', onOutputClose);
      errorStream.off('error', onErrorStreamError);
      errorStream.off('close', onErrorStreamClose);
      child.stdin.off('error', onStdinError);
      child.stdout.off('data', onStdoutData);
      child.stdout.off('error', onStdoutError);
      child.stderr.off('data', onStderrData);
      child.stderr.off('error', onStderrError);
      child.off('close', onChildClose);
      child.off('error', onChildErrorNoop);
      stdinSink.detach();
      outputSink.detach();
      errorSink.detach();
      try {
        input.pause();
      } catch {
        // ignore
      }
    }

    async function finalizeAfterClose(
      code: number | null,
      signal: NodeJS.Signals | null
    ): Promise<void> {
      if (finalizing || finalized) return;
      finalizing = true;
      childClosed = true;
      clearStartupTimer();
      clearKillTimer();
      const exitNow = Date.now();
      await Promise.all([outputSink.waitDrained(), errorSink.waitDrained()]);
      try {
        if (fatalError !== null) throw fatalError;

        if (
          !abortRequested &&
          !timedOut &&
          !serverDecoderFailed &&
          initializePending &&
          !initializeRecorded
        ) {
          initializeEarlyExit = true;
          initializePending = false;
          initializeRecorded = true;
          protocolFailure = true;
          writer.append(
            startedEvent(false, clampDurationMs(exitNow - spawnAt), 'protocol_error')
          );
        }

        if (pendingCalls.size > 0) {
          const events: TraceEventInput[] = [];
          for (const entry of pendingCalls.values()) {
            events.push(
              calledEvent(false, clampDurationMs(exitNow - entry.startedAt), 'protocol_error')
            );
          }
          pendingCalls.clear();
          protocolFailure = true;
          for (const event of events) writer.append(event);
        }

        let exitCode: number;
        if (abortRequested || timedOut || outputEpipe || initializeEarlyExit) {
          exitCode = 1;
        } else if (typeof code === 'number') {
          exitCode = code;
        } else if (signal !== null) {
          exitCode = signalExitCode(signal);
        } else {
          exitCode = 1;
        }

        let status: SessionEndStatus;
        if (abortRequested) {
          status = 'aborted';
        } else if (
          protocolFailure ||
          serverDecoderFailed ||
          timedOut ||
          outputEpipe ||
          initializeEarlyExit ||
          exitCode !== 0
        ) {
          status = 'error';
        } else {
          status = 'ok';
        }
        writer.close(status);
        cleanup();
        finalized = true;
        resolve({ exitCode, serverRef, eventsWritten: writer.getEventsWritten() });
      } catch (err) {
        cleanup();
        finalized = true;
        reject(err);
      }
    }

    const onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      void finalizeAfterClose(code, signal);
    };

    input.on('data', onInputData);
    input.on('end', onInputEnd);
    input.on('error', onInputError);
    input.on('close', onInputClose);
    output.on('error', onOutputError);
    output.on('close', onOutputClose);
    errorStream.on('error', onErrorStreamError);
    errorStream.on('close', onErrorStreamClose);
    child.stdin.on('error', onStdinError);
    child.stdout.on('data', onStdoutData);
    child.stdout.on('error', onStdoutError);
    child.stderr.on('data', onStderrData);
    child.stderr.on('error', onStderrError);
    child.on('close', onChildClose);
    child.off('close', onEarlyClose);

    const registerAbort = (): void => {
      if (opts.signal === undefined) return;
      if (opts.signal.aborted) {
        handleAbort();
        return;
      }
      abortListener = () => {
        handleAbort();
      };
      opts.signal.addEventListener('abort', abortListener, { once: true });
    };

    const earlyClose = earlyCloseRef.value;
    if (earlyClose !== null) {
      if (opts.signal?.aborted) handleAbort();
      void finalizeAfterClose(earlyClose.code, earlyClose.signal);
    } else {
      registerAbort();
    }
  });
}
