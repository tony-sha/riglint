// Track C explicit MCP stdio probe.
//
// Spawns the launch spec recovered by readMcpServerLaunchSpec, performs a
// bounded initialize + tools/list JSON-RPC exchange over dual-framing stdio,
// records only coarse lifecycle events to the TraceWriter, and always reaps
// the child process group. Raw command/args/env/URL/tool names are never
// logged or returned.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createAdapterContext } from './context.js';
import { AdapterError, TraceWriterError } from './errors.js';
import { readMcpServerLaunchSpec } from './mcp-launch.js';
import { clampDurationMs, redactedDisplayPath, resolveMcpServerForLaunch } from './resolve.js';
import { TraceWriter } from './trace-writer.js';
import { StdioFrameDecoder, encodeFrame, type FramingMode } from '../mcp/stdio.js';
import { estimateTokens } from '../utils/tokens.js';
import { shortHash } from '../utils/hash.js';
import type { McpLaunchSpec } from '../types/adapters.js';
import type { RedactOptions } from '../types/options.js';
import {
  MAX_STDERR_SAMPLE_BYTES,
  MAX_STDOUT_CAPTURE_CHARS,
  buildStderrDiagnostics,
  buildStdoutDiagnostics,
  type StderrRawStats,
} from './mcp-diagnostics.js';
import type {
  McpProbeFailureReason,
  McpProbeFailureStage,
  McpProbeOptions,
  McpProbeResult,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TOOL_VERSION = '0.0.0';
const MAX_PAGES = 20;
const MAX_TOOLS = 10_000;
const MAX_TOOLS_BYTES = 16 * 1024 * 1024;
const SIGKILL_GRACE_MS = 500;
const EXIT_GRACE_MS = 1_000;
const NATURAL_EXIT_GRACE_MS = 100;

type RuntimeFailureCode = 'timeout' | 'spawn_error' | 'protocol_error';
type MalformedStdout = { raw: string; kind: 'malformed_json' | 'framing' };

const EXPECTED_PROTOCOL_VERSION = '2025-03-26';

interface ProbeExecution {
  outcome: 'ok' | RuntimeFailureCode;
  initSucceeded: boolean;
  startupMs: number;
  toolsListMs: number;
  toolCount: number;
  schemaTokenEstimate: number;
  failureStage?: McpProbeFailureStage;
  failureReason?: McpProbeFailureReason;
  exitCode?: number;
  exitSignal?: string;
  stdoutRaw: MalformedStdout | null;
  stdoutBytes: number;
  stderrStats: StderrRawStats;
}

function defaultFailureReason(code: RuntimeFailureCode): McpProbeFailureReason {
  if (code === 'timeout') return 'timeout';
  if (code === 'spawn_error') return 'spawn_failed';
  return 'protocol_error';
}

class ProtocolAbort extends Error {
  readonly failureCode: RuntimeFailureCode;
  readonly failureStage: McpProbeFailureStage;
  readonly failureReason: McpProbeFailureReason;
  constructor(
    failureCode: RuntimeFailureCode,
    failureStage: McpProbeFailureStage,
    failureReason: McpProbeFailureReason,
  ) {
    super(failureCode);
    this.name = 'ProtocolAbort';
    this.failureCode = failureCode;
    this.failureStage = failureStage;
    this.failureReason = failureReason;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateOptions(options: McpProbeOptions): {
  serverName: string;
  framing: FramingMode;
  timeoutMs: number;
} {
  const serverName = options?.serverName;
  if (typeof serverName !== 'string' || serverName.trim() === '') {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }

  let framing: FramingMode = 'ndjson';
  if (options.framing !== undefined) {
    if (options.framing !== 'ndjson' && options.framing !== 'content-length') {
      throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
    }
    framing = options.framing;
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (options.timeoutMs !== undefined) {
    const t = options.timeoutMs;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < MIN_TIMEOUT_MS || t > MAX_TIMEOUT_MS) {
      throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
    }
    timeoutMs = t;
  }

  if (options.nowMs !== undefined && typeof options.nowMs !== 'function') {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }

  return { serverName, framing, timeoutMs };
}

interface RunProtocolParams {
  spec: McpLaunchSpec;
  projectDir: string;
  framing: FramingMode;
  timeoutMs: number;
  toolVersion: string;
  redactOptions?: RedactOptions;
  traceEnv?: Record<string, string | undefined>;
  onInitSucceeded?: (startupMs: number) => void;
}

// Runs the JSON-RPC exchange. The child process group is always reaped before
// the returned promise settles (or rejects). A TraceWriterError thrown by
// onInitSucceeded propagates after cleanup via finally.
async function runProtocol(params: RunProtocolParams): Promise<ProbeExecution> {
  const { spec, projectDir, framing, timeoutMs, toolVersion } = params;

  const execution: ProbeExecution = {
    outcome: 'protocol_error',
    initSucceeded: false,
    startupMs: 0,
    toolsListMs: 0,
    toolCount: 0,
    schemaTokenEstimate: 0,
    stdoutRaw: null,
    stdoutBytes: 0,
    stderrStats: { bytes: 0, newlines: 0, lastByte: -1, sample: '' },
  };

  let stage: McpProbeFailureStage = 'spawn';
  const decoder = new StdioFrameDecoder({
    onMalformedRaw: (info) => {
      if (execution.stdoutRaw !== null) return;
      execution.stdoutRaw = {
        raw: info.raw.slice(0, MAX_STDOUT_CAPTURE_CHARS),
        kind: info.kind,
      };
    },
  });
  const pending = new Map<number, { resolve: (msg: unknown) => void; reject: (err: ProtocolAbort) => void }>();

  let child: ChildProcess | null = null;
  let settled = false;
  let cleaned = false;
  let cleaningUp = false;
  let intentionalKill = false;
  let exitRecorded = false;
  let exitResolve: () => void = () => undefined;
  const exitPromise = new Promise<void>((resolve) => {
    exitResolve = resolve;
  });
  let closeResolve: () => void = () => undefined;
  const closePromise = new Promise<void>((resolve) => {
    closeResolve = resolve;
  });
  const spawnedAt = Date.now();
  const deadlineTimer = setTimeout(() => fail('timeout', 'timeout'), timeoutMs);
  // Do not keep the event loop alive solely for the deadline timer once done.
  if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();

  function recordNaturalExit(
    code: number | null | undefined,
    signal: NodeJS.Signals | string | null | undefined,
  ): void {
    if (exitRecorded || intentionalKill) return;
    exitRecorded = true;
    if (typeof code === 'number' && Number.isInteger(code)) execution.exitCode = code;
    if (typeof signal === 'string' && /^[A-Za-z0-9_+-]{1,32}$/.test(signal)) {
      execution.exitSignal = signal;
    }
  }

  function capturePendingStdout(): void {
    if (execution.stdoutRaw !== null) return;
    const pendingRaw = decoder.pendingSample(MAX_STDOUT_CAPTURE_CHARS);
    if (pendingRaw.length === 0) return;
    execution.stdoutRaw = {
      raw: pendingRaw.slice(0, MAX_STDOUT_CAPTURE_CHARS),
      kind: 'framing',
    };
  }

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    const proc = child;
    if (!proc || proc.pid === undefined) return;
    const pid = proc.pid;

    // If the child already exited (for example stdout pollution followed by a
    // crash), retain its code before cleanup starts signalling the group.
    if (proc.exitCode !== null || proc.signalCode !== null) {
      recordNaturalExit(proc.exitCode, proc.signalCode);
    } else {
      // Give an imminent natural exit a brief window so combined failure cases
      // keep their real exitCode instead of racing our SIGTERM.
      await Promise.race([exitPromise, delay(NATURAL_EXIT_GRACE_MS)]);
      if (proc.exitCode !== null || proc.signalCode !== null) {
        recordNaturalExit(proc.exitCode, proc.signalCode);
      }
    }

    cleaningUp = true;
    intentionalKill = true;

    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }

    const killGroup = (signal: NodeJS.Signals): void => {
      if (process.platform === 'win32') {
        try {
          proc.kill(signal);
        } catch {
          // ignore
        }
        return;
      }
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          proc.kill(signal);
        } catch {
          // group already gone
        }
      }
    };

    // Signal the whole detached group (including descendants), escalate to
    // SIGKILL after the grace window, and wait for the direct child to exit.
    killGroup('SIGTERM');
    await Promise.race([exitPromise, delay(SIGKILL_GRACE_MS)]);
    killGroup('SIGKILL');
    await Promise.race([exitPromise, delay(EXIT_GRACE_MS)]);
    await Promise.race([closePromise, delay(EXIT_GRACE_MS)]);
  };

  function fail(code: RuntimeFailureCode, reason?: McpProbeFailureReason): void {
    if (settled) return;
    capturePendingStdout();
    settled = true;
    const stageAtFailure = stage;
    const reasonAtFailure = reason ?? defaultFailureReason(code);
    execution.outcome = code;
    execution.failureStage = stageAtFailure;
    execution.failureReason = reasonAtFailure;
    for (const waiter of pending.values()) {
      waiter.reject(new ProtocolAbort(code, stageAtFailure, reasonAtFailure));
    }
    pending.clear();
  }

  function sendServerResponse(id: unknown, response: Record<string, unknown>): void {
    const stdin = child?.stdin;
    if (!stdin) return;
    try {
      stdin.write(encodeFrame({ jsonrpc: '2.0', id, ...response }, framing));
    } catch {
      fail('protocol_error', 'write_error');
    }
  }

  function handleFrame(json: unknown): void {
    if (!isPlainObject(json)) {
      fail('protocol_error', 'invalid_response');
      return;
    }
    const message = json as Record<string, unknown>;

    if (typeof message.method === 'string') {
      // Server→client request (has id) or notification (no id).
      if (message.id !== undefined && message.id !== null) {
        if (message.method === 'ping') {
          sendServerResponse(message.id, { result: {} });
        } else {
          sendServerResponse(message.id, {
            error: { code: -32601, message: 'Method not found' },
          });
        }
      }
      // Notifications are ignored.
      return;
    }

    // Client response: correlate by our numeric request id.
    const id = message.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
      fail('protocol_error', 'invalid_response');
      return;
    }
    const waiter = pending.get(id);
    if (!waiter) {
      fail('protocol_error', 'invalid_response');
      return;
    }
    pending.delete(id);
    waiter.resolve(message);
  }

  function wireChild(proc: ChildProcess): void {
    proc.on('error', () => {
      // ENOENT/EACCES/etc. Never surface the raw error or command.
      fail('spawn_error', 'spawn_failed');
    });
    // `spawn` confirms the exec succeeded; until then a stream write error
    // must not misclassify a failed launch as a protocol error.
    proc.on('exit', (code, signal) => {
      recordNaturalExit(code, signal);
      exitResolve();
      if (!settled) fail('protocol_error', 'early_exit');
    });
    proc.on('close', () => {
      capturePendingStdout();
      closeResolve();
    });
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      execution.stdoutBytes += buf.length;
      if (settled) {
        // Preserve already-failed diagnostics when stdout flushes after an
        // early exit/timeout. The settled outcome is never changed.
        try {
          decoder.push(buf);
        } catch {
          // already failed; keep the first malformed sample
        }
        return;
      }
      let frames;
      try {
        frames = decoder.push(buf);
      } catch {
        const kind = execution.stdoutRaw?.kind;
        fail(
          'protocol_error',
          kind === 'malformed_json' ? 'stdout_not_json' : 'framing_error',
        );
        return;
      }
      for (const frame of frames) {
        if (settled) break;
        handleFrame(frame.json);
      }
    });
    proc.stdout?.on('error', () => fail('protocol_error'));
    // Drain stderr into bounded counters/classification only; raw text is never
    // forwarded, stored beyond the bounded sample, or returned.
    let stderrSampleBytes = 0;
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      execution.stderrStats.bytes += buf.length;
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 0x0a) execution.stderrStats.newlines += 1;
      }
      if (buf.length > 0) execution.stderrStats.lastByte = buf[buf.length - 1] ?? -1;
      if (stderrSampleBytes < MAX_STDERR_SAMPLE_BYTES) {
        const remaining = MAX_STDERR_SAMPLE_BYTES - stderrSampleBytes;
        const piece = buf.subarray(0, Math.min(buf.length, remaining));
        execution.stderrStats.sample += piece.toString('utf8');
        stderrSampleBytes += piece.length;
      }
    });
    proc.stderr?.on('error', () => {
      /* discard */
    });
    proc.stdin?.on('error', () => {
      if (cleaningUp || settled) return;
      // A child that exits immediately after responding can close stdin before
      // the parent observes the exit event. Give an imminent exit a short grace
      // window so it is classified as early_exit rather than a write failure.
      const timer = setTimeout(() => {
        if (cleaningUp || settled) return;
        if (proc.exitCode !== null || proc.signalCode !== null) {
          fail('protocol_error', 'early_exit');
        } else {
          fail('protocol_error', 'write_error');
        }
      }, 50);
      timer.unref?.();
    });
  }

  function request(id: number, method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!child?.stdin) {
        reject(new ProtocolAbort('spawn_error', 'spawn', 'spawn_failed'));
        return;
      }
      if (settled) {
        const code: RuntimeFailureCode =
          execution.outcome === 'ok' ? 'protocol_error' : execution.outcome;
        reject(
          new ProtocolAbort(
            code,
            execution.failureStage ?? stage,
            execution.failureReason ?? defaultFailureReason(code),
          ),
        );
        return;
      }
      pending.set(id, { resolve, reject });
      try {
        child.stdin.write(
          encodeFrame({ jsonrpc: '2.0', id, method, params }, framing)
        );
      } catch {
        fail('protocol_error', 'write_error');
      }
    });
  }

  let allTools: unknown[] = [];

  try {
    try {
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd ?? projectDir,
        env: { ...process.env, ...spec.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        shell: false,
        windowsHide: true,
      });
    } catch {
      execution.outcome = 'spawn_error';
      execution.failureStage = 'spawn';
      execution.failureReason = 'spawn_failed';
      settled = true;
      return execution;
    }

    wireChild(child);

    // Wait for the actual exec to succeed (or fail) before speaking JSON-RPC.
    // This makes ENOENT/EACCES deterministically `spawn_error` even if the
    // stdin stream emits an error before the child 'error' listener runs.
    const spawnReady = await new Promise<boolean>((resolve) => {
      let done = false;
      const onSpawn = (): void => {
        if (done) return;
        done = true;
        resolve(true);
      };
      const onError = (): void => {
        if (done) return;
        done = true;
        resolve(false);
      };
      child?.once('spawn', onSpawn);
      child?.once('error', onError);
    });
    if (!spawnReady) {
      execution.outcome = 'spawn_error';
      execution.failureStage = 'spawn';
      execution.failureReason = 'spawn_failed';
      settled = true;
      return execution;
    }
    // The deadline may have fired while waiting for the spawn event; preserve
    // that recorded outcome instead of overwriting it.
    if (settled) return execution;

    stage = 'initialize';

    // 1. initialize (id=1)
    let initResponse: unknown;
    try {
      initResponse = await request(1, 'initialize', {
        protocolVersion: EXPECTED_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'riglint-probe', version: toolVersion },
      });
    } catch (err) {
      if (err instanceof ProtocolAbort) {
        execution.startupMs = Date.now() - spawnedAt;
        execution.outcome = err.failureCode;
        execution.failureStage ??= err.failureStage;
        execution.failureReason ??= err.failureReason;
        return execution;
      }
      throw err;
    }

    // A response arrived; anchor startup timing before validating its shape.
    execution.startupMs = Date.now() - spawnedAt;

    const initMsg = initResponse as Record<string, unknown>;
    if (initMsg.error !== null && initMsg.error !== undefined) {
      fail('protocol_error', 'handshake_error');
      return execution;
    }
    const initResult = initMsg.result;
    if (!isPlainObject(initResult)) {
      fail('protocol_error', 'invalid_response');
      return execution;
    }
    if ('protocolVersion' in initResult && initResult.protocolVersion !== undefined) {
      if (
        typeof initResult.protocolVersion !== 'string' ||
        initResult.protocolVersion !== EXPECTED_PROTOCOL_VERSION
      ) {
        fail('protocol_error', 'version_mismatch');
        return execution;
      }
    }

    execution.initSucceeded = true;

    // Trace hook (mcp_started ok) runs while the child is alive; a failure
    // throws and cleanup in finally reaps the child before the error propagates.
    params.onInitSucceeded?.(clampDurationMs(execution.startupMs));

    // Initialized notification (no response expected).
    try {
      child.stdin?.write(encodeFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }, framing));
    } catch {
      fail('protocol_error', 'write_error');
      return execution;
    }

    // 2. tools/list pagination
    stage = 'tools/list';
    const toolsFirstSentAt = Date.now();
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    let nextId = 2;
    let pages = 0;

    for (;;) {
      pages += 1;
      if (pages > MAX_PAGES) {
        fail('protocol_error', 'tool_limit');
        return execution;
      }

      const paramsPage: Record<string, unknown> = cursor === null ? {} : { cursor };
      let pageResponse: unknown;
      try {
        pageResponse = await request(nextId, 'tools/list', paramsPage);
      } catch (err) {
        if (err instanceof ProtocolAbort) {
          execution.outcome = err.failureCode;
          execution.failureStage ??= err.failureStage;
          execution.failureReason ??= err.failureReason;
          return execution;
        }
        throw err;
      }
      nextId += 1;

      const pageMsg = pageResponse as Record<string, unknown>;
      if (pageMsg.error !== null && pageMsg.error !== undefined) {
        fail('protocol_error', 'tools_error');
        return execution;
      }
      const pageResult = pageMsg.result;
      if (!isPlainObject(pageResult) || !Array.isArray(pageResult.tools)) {
        fail('protocol_error', 'invalid_response');
        return execution;
      }

      const tools = pageResult.tools as unknown[];
      allTools = allTools.concat(tools);
      const toolsJson = JSON.stringify(allTools);
      // Capture coarse metrics before any limit rejection so a failed probe
      // still reports how much was collected.
      execution.toolCount = allTools.length;
      execution.schemaTokenEstimate = estimateTokens(toolsJson);

      if (allTools.length > MAX_TOOLS) {
        fail('protocol_error', 'tool_limit');
        return execution;
      }
      if (Buffer.byteLength(toolsJson, 'utf8') > MAX_TOOLS_BYTES) {
        fail('protocol_error', 'tool_limit');
        return execution;
      }

      const nextCursor = pageResult.nextCursor;
      if (nextCursor !== undefined && nextCursor !== null) {
        if (typeof nextCursor !== 'string' || nextCursor.length === 0) {
          fail('protocol_error', 'pagination_error');
          return execution;
        }
        if (seenCursors.has(nextCursor)) {
          fail('protocol_error', 'pagination_error');
          return execution;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        cursor = null;
        execution.toolsListMs = Date.now() - toolsFirstSentAt;
        break;
      }
    }

    settled = true;
    execution.outcome = 'ok';
    return execution;
  } finally {
    clearTimeout(deadlineTimer);
    await cleanup();
    capturePendingStdout();
  }
}

export async function runMcpProbe(options: McpProbeOptions): Promise<McpProbeResult> {
  const { serverName, framing, timeoutMs } = validateOptions(options);

  const context = createAdapterContext({ projectDir: options.projectDir, env: options.env });
  const nowMs = options.nowMs ?? Date.now;
  let probedAtMs = nowMs();
  if (typeof probedAtMs !== 'number' || !Number.isFinite(probedAtMs)) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  const probedAt = new Date(probedAtMs).toISOString();
  const { server } = resolveMcpServerForLaunch(context.fullInventory, serverName, {
    agent: options.agent,
    scope: options.scope,
  });

  if (server.transport !== 'stdio') {
    throw new AdapterError('MCP_PROBE_UNSUPPORTED_TRANSPORT', undefined, {
      diagnosticCode: 'unsupported_transport',
      details: { transport: server.transport },
    });
  }

  // Config stage: any failure here throws before trace creation or spawn.
  const spec = readMcpServerLaunchSpec(context.fullInventory, server, { env: options.env });

  const serverRef = shortHash('mcp:' + server.id);
  const displayPath = redactedDisplayPath(server.sourceFile, context.redactOptions);

  let writer: TraceWriter | null = null;
  if (typeof options.traceOutPath === 'string' && options.traceOutPath.length > 0) {
    const sessionId = shortHash('probe-mcp:' + randomBytes(16).toString('hex'));
    writer = TraceWriter.open({
      tracePath: options.traceOutPath,
      sessionId,
      agent: server.agent,
      baselineFingerprint: context.baselineFingerprint,
      tokenEstimatorVersion: context.tokenEstimatorVersion,
    });
    writer.ensureSessionStart();
  }

  let execution: ProbeExecution;
  try {
    execution = await runProtocol({
      spec,
      projectDir: context.projectRoot,
      framing,
      timeoutMs,
      toolVersion: options.toolVersion ?? DEFAULT_TOOL_VERSION,
      redactOptions: context.redactOptions,
      onInitSucceeded: (startupMs) => {
        // Write while the child is still alive; a TraceWriterError propagates
        // through runProtocol's finally cleanup before reaching us.
        writer?.append({
          kind: 'mcp_started',
          mcpServerId: server.id,
          ok: true,
          durationMs: startupMs,
        });
      },
    });
  } catch (err) {
    // TraceWriterError from the post-init mcp_started write already had the
    // child reaped by runProtocol's finally. It takes priority over any
    // runtime outcome. No further trace writes are attempted.
    if (err instanceof TraceWriterError) throw err;
    throw err;
  }

  // Child is fully reaped here. Record the terminal lifecycle events. Any
  // TraceWriterError from these writes propagates with cleanup already done.
  if (writer) {
    if (execution.outcome === 'spawn_error') {
      writer.append({
        kind: 'mcp_started',
        mcpServerId: server.id,
        ok: false,
        durationMs: 0,
        failureCode: 'spawn_error',
      });
      writer.close('error');
    } else if (execution.outcome !== 'ok' && !execution.initSucceeded) {
      writer.append({
        kind: 'mcp_started',
        mcpServerId: server.id,
        ok: false,
        durationMs: clampDurationMs(execution.startupMs),
        failureCode: execution.outcome as RuntimeFailureCode,
      });
      writer.close('error');
    } else if (execution.outcome === 'ok') {
      writer.close('ok');
    } else {
      // Initialize succeeded (mcp_started ok already committed); only the
      // session end records the later tools/list/timeout failure.
      writer.close('error');
    }
  }

  const result: McpProbeResult = {
    ok: execution.outcome === 'ok',
    serverRef,
    displayPath,
    transport: 'stdio',
    startupMs: clampDurationMs(execution.startupMs),
    toolsListMs: clampDurationMs(execution.toolsListMs),
    toolCount: execution.toolCount,
    schemaTokenEstimate: execution.schemaTokenEstimate,
    configHash: server.configHash,
    tokenEstimatorVersion: context.tokenEstimatorVersion,
    probedAt,
  };

  if (execution.outcome !== 'ok') {
    result.failureCode = execution.outcome;
    result.failureStage = execution.failureStage ?? 'spawn';
    result.failureReason = execution.failureReason ?? defaultFailureReason(execution.outcome);
    if (execution.exitCode !== undefined) result.exitCode = execution.exitCode;
    if (execution.exitSignal !== undefined) result.exitSignal = execution.exitSignal;

    const stdout = buildStdoutDiagnostics({
      raw: execution.stdoutRaw,
      bytes: execution.stdoutBytes,
      spec,
      projectDir: context.projectRoot,
      redactOptions: context.redactOptions,
    });
    result.stdoutNonJson = stdout.stdoutNonJson;
    result.stdoutBytes = stdout.stdoutBytes;
    result.stdoutClassification = stdout.stdoutClassification;
    if (stdout.stdoutPreview !== undefined) {
      result.stdoutPreview = stdout.stdoutPreview;
      result.stdoutPreviewTruncated = stdout.stdoutPreviewTruncated === true;
    }

    const stderr = buildStderrDiagnostics(execution.stderrStats);
    result.stderrPresent = stderr.stderrPresent;
    result.stderrBytes = stderr.stderrBytes;
    result.stderrLines = stderr.stderrLines;
    result.stderrClassification = stderr.stderrClassification;
    result.stderrSummary = stderr.stderrSummary;
  }

  return result;
}
