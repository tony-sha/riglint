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
import type { McpProbeOptions, McpProbeResult } from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TOOL_VERSION = '0.0.0';
const MAX_PAGES = 20;
const MAX_TOOLS = 10_000;
const MAX_TOOLS_BYTES = 16 * 1024 * 1024;
const SIGKILL_GRACE_MS = 500;
const EXIT_GRACE_MS = 1_000;

type RuntimeFailureCode = 'timeout' | 'spawn_error' | 'protocol_error';

interface ProbeExecution {
  outcome: 'ok' | RuntimeFailureCode;
  initSucceeded: boolean;
  startupMs: number;
  toolsListMs: number;
  toolCount: number;
  schemaTokenEstimate: number;
}

class ProtocolAbort extends Error {
  readonly failureCode: RuntimeFailureCode;
  constructor(failureCode: RuntimeFailureCode) {
    super(failureCode);
    this.name = 'ProtocolAbort';
    this.failureCode = failureCode;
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
  };

  const decoder = new StdioFrameDecoder();
  const pending = new Map<number, { resolve: (msg: unknown) => void; reject: (err: ProtocolAbort) => void }>();

  let child: ChildProcess | null = null;
  let settled = false;
  let cleaned = false;
  let exitResolve: () => void = () => undefined;
  const exitPromise = new Promise<void>((resolve) => {
    exitResolve = resolve;
  });
  const spawnedAt = Date.now();
  const deadlineTimer = setTimeout(() => fail('timeout'), timeoutMs);
  // Do not keep the event loop alive solely for the deadline timer once done.
  if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    const proc = child;
    if (!proc || proc.pid === undefined) return;
    const pid = proc.pid;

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
  };

  function fail(code: RuntimeFailureCode): void {
    if (settled) return;
    settled = true;
    execution.outcome = code;
    for (const waiter of pending.values()) waiter.reject(new ProtocolAbort(code));
    pending.clear();
  }

  function sendServerResponse(id: unknown, response: Record<string, unknown>): void {
    const stdin = child?.stdin;
    if (!stdin) return;
    try {
      stdin.write(encodeFrame({ jsonrpc: '2.0', id, ...response }, framing));
    } catch {
      fail('protocol_error');
    }
  }

  function handleFrame(json: unknown): void {
    if (!isPlainObject(json)) {
      fail('protocol_error');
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
      fail('protocol_error');
      return;
    }
    const waiter = pending.get(id);
    if (!waiter) {
      fail('protocol_error');
      return;
    }
    pending.delete(id);
    waiter.resolve(message);
  }

  function wireChild(proc: ChildProcess): void {
    proc.on('error', () => {
      // ENOENT/EACCES/etc. Never surface the raw error or command.
      fail('spawn_error');
    });
    // `spawn` confirms the exec succeeded; until then a stream write error
    // must not misclassify a failed launch as a protocol error.
    proc.on('exit', () => {
      exitResolve();
      if (!settled) fail('protocol_error');
    });
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      let frames;
      try {
        frames = decoder.push(buf);
      } catch {
        fail('protocol_error');
        return;
      }
      for (const frame of frames) handleFrame(frame.json);
    });
    proc.stdout?.on('error', () => fail('protocol_error'));
    // Continuously drain and discard stderr; it must never be forwarded or stored.
    proc.stderr?.on('data', () => {
      /* discard */
    });
    proc.stderr?.on('error', () => {
      /* discard */
    });
    proc.stdin?.on('error', () => fail('protocol_error'));
  }

  function request(id: number, method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!child?.stdin) {
        reject(new ProtocolAbort('spawn_error'));
        return;
      }
      pending.set(id, { resolve, reject });
      try {
        child.stdin.write(
          encodeFrame({ jsonrpc: '2.0', id, method, params }, framing)
        );
      } catch {
        pending.delete(id);
        reject(new ProtocolAbort('protocol_error'));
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
      settled = true;
      return execution;
    }
    // The deadline may have fired while waiting for the spawn event; preserve
    // that recorded outcome instead of overwriting it.
    if (settled) return execution;

    // 1. initialize (id=1)
    let initResponse: unknown;
    try {
      initResponse = await request(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'riglint-probe', version: toolVersion },
      });
    } catch (err) {
      if (err instanceof ProtocolAbort) {
        execution.startupMs = Date.now() - spawnedAt;
        execution.outcome = err.failureCode;
        return execution;
      }
      throw err;
    }

    // A response arrived; anchor startup timing before validating its shape.
    execution.startupMs = Date.now() - spawnedAt;

    const initMsg = initResponse as Record<string, unknown>;
    if (initMsg.error !== null && initMsg.error !== undefined) {
      execution.outcome = 'protocol_error';
      return execution;
    }
    const initResult = initMsg.result;
    if (!isPlainObject(initResult)) {
      execution.outcome = 'protocol_error';
      return execution;
    }
    if (
      'protocolVersion' in initResult &&
      initResult.protocolVersion !== undefined &&
      typeof initResult.protocolVersion !== 'string'
    ) {
      execution.outcome = 'protocol_error';
      return execution;
    }

    execution.initSucceeded = true;

    // Trace hook (mcp_started ok) runs while the child is alive; a failure
    // throws and cleanup in finally reaps the child before the error propagates.
    params.onInitSucceeded?.(clampDurationMs(execution.startupMs));

    // Initialized notification (no response expected).
    try {
      child.stdin?.write(encodeFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }, framing));
    } catch {
      execution.outcome = 'protocol_error';
      return execution;
    }

    // 2. tools/list pagination
    const toolsFirstSentAt = Date.now();
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    let nextId = 2;
    let pages = 0;

    for (;;) {
      pages += 1;
      if (pages > MAX_PAGES) {
        execution.outcome = 'protocol_error';
        return execution;
      }

      const paramsPage: Record<string, unknown> = cursor === null ? {} : { cursor };
      let pageResponse: unknown;
      try {
        pageResponse = await request(nextId, 'tools/list', paramsPage);
      } catch (err) {
        if (err instanceof ProtocolAbort) {
          execution.outcome = err.failureCode;
          return execution;
        }
        throw err;
      }
      nextId += 1;

      const pageMsg = pageResponse as Record<string, unknown>;
      if (pageMsg.error !== null && pageMsg.error !== undefined) {
        execution.outcome = 'protocol_error';
        return execution;
      }
      const pageResult = pageMsg.result;
      if (!isPlainObject(pageResult) || !Array.isArray(pageResult.tools)) {
        execution.outcome = 'protocol_error';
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
        execution.outcome = 'protocol_error';
        return execution;
      }
      if (Buffer.byteLength(toolsJson, 'utf8') > MAX_TOOLS_BYTES) {
        execution.outcome = 'protocol_error';
        return execution;
      }

      const nextCursor = pageResult.nextCursor;
      if (nextCursor !== undefined && nextCursor !== null) {
        if (typeof nextCursor !== 'string' || nextCursor.length === 0) {
          execution.outcome = 'protocol_error';
          return execution;
        }
        if (seenCursors.has(nextCursor)) {
          execution.outcome = 'protocol_error';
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
    throw new AdapterError('MCP_PROBE_UNSUPPORTED_TRANSPORT');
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
  }

  return result;
}
