// CLI command execution for riglint (Node >= 20, zero runtime deps)

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runClaudeHook } from '../adapters/claude-hook.js';
import { runClaudeTranscriptAdapter } from '../adapters/claude-transcript.js';
import { runCodexExecAdapter } from '../adapters/codex-exec.js';
import { createAdapterContext, getLocalRedactOptions } from '../adapters/context.js';
import { AdapterError, TraceWriterError } from '../adapters/errors.js';
import { runMcpProbe } from '../adapters/mcp-probe.js';
import { runMcpProxy } from '../adapters/mcp-proxy.js';
import { writeAdapterOutputFile } from '../adapters/output-file.js';
import { runSkillProbe } from '../adapters/skill-probe.js';
import {
  auditInventory,
  mergeMcpMeasurementRecords,
  toMeasurementFailureCode,
  validateMcpMeasurementFile,
} from '../analyze/index.js';
import { scanRig, scanSkillDir } from '../discover/index.js';
import { formatMarkdownReport, formatSarifReport, formatTerminalReport } from '../format/index.js';
import { formatTraceMarkdownReport } from '../format/trace-markdown.js';
import { formatTraceSarifReport } from '../format/trace-sarif.js';
import { formatTraceTerminalReport } from '../format/trace-terminal.js';
import { startMcpStdioServer } from '../mcp/index.js';
import {
  collectInventoryLocaleTexts,
  detectLocaleStatsFromTexts,
  normalizeLocaleOption,
} from '../i18n/index.js';
import { getPresetInventory } from '../presets/index.js';
import { renderHtmlReport } from '../render/index.js';
import { renderTraceHtmlReport } from '../render/trace-html.js';
import { analyzeRuntimeTrace } from '../trace/analyze.js';
import { filterInventory, getBaselineManifest } from '../trace/fingerprint.js';
import { readTraceFile } from '../trace/file.js';
import { redactTraceReport } from '../trace/redact.js';
import { watchTrace } from '../trace/watch.js';
import {
  MAX_MCP_MEASUREMENT_FILE_BYTES,
  MAX_MCP_MEASUREMENT_SCHEMA_TOKENS,
  MAX_MCP_MEASUREMENT_TOOL_COUNT,
  MCP_MEASUREMENT_SCHEMA_VERSION,
  MeasurementInputError,
  type AuditOptions,
  type McpMeasurementRecord,
  type ReportLocale,
  type RigInventory,
  type RigLintReport,
} from '../types/index.js';
import { TraceInputError, type RigLintTraceReport } from '../types/runtime.js';
import { redactReport } from '../utils/index.js';
import { CliArgError, formatHelpText, parseCliArgs, type ParsedCliArgs } from './args.js';

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  isTty: boolean;
  env: Record<string, string | undefined>;
  cwd: string;
  stdin?: Readable | string | Buffer;
  stdoutStream?: Writable;
  stderrStream?: Writable;
}

const DEFAULT_VERSION = '0.2.0';

export function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Supports running from both dist/cli/commands.js and src/cli/commands.ts
    const pkgPath = path.resolve(here, '..', '..', 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.length > 0
      ? parsed.version
      : DEFAULT_VERSION;
  } catch {
    return DEFAULT_VERSION;
  }
}

function writeFileSafe(filePath: string, content: string): void {
  if (filePath.includes('\0')) {
    throw new Error('Output path must not contain null bytes.');
  }
  const resolved = path.resolve(filePath);
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true });
  try {
    const st = fs.lstatSync(resolved);
    if (st.isDirectory()) {
      throw new Error(`Output path is a directory: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  fs.writeFileSync(resolved, content, { encoding: 'utf8' });
}

function resolveCliLocale(
  args: ParsedCliArgs,
  inventory: RigInventory,
  env: Record<string, string | undefined>,
): ReportLocale {
  // Exact CLI precedence (design-v2 §1.3):
  // explicit --lang > RIGLINT_LANG (ignored when --deterministic) > content detection > LC_ALL/LANG starting with zh (ignored when --deterministic) > "en"
  if (args.lang !== null && args.lang !== 'auto') {
    return args.lang;
  }
  if (!args.deterministic && env.RIGLINT_LANG && env.RIGLINT_LANG.trim() !== '') {
    const envLang = normalizeLocaleOption(env.RIGLINT_LANG);
    if (envLang !== 'auto') {
      return envLang;
    }
  }
  const stats = detectLocaleStatsFromTexts(collectInventoryLocaleTexts(inventory));
  if (stats.cjkChars > 0 || stats.latinLetters > 0) {
    return stats.locale;
  }
  if (!args.deterministic) {
    const sysLocale = (env.LC_ALL || env.LANG || '').trim().toLowerCase();
    if (sysLocale.startsWith('zh')) {
      return 'zh-CN';
    }
  }
  return 'en';
}

function buildAuditOptions(
  args: ParsedCliArgs,
  version: string,
  locale: ReportLocale,
  mcpMeasurements?: McpMeasurementRecord[],
): AuditOptions {
  const opts: AuditOptions = {
    lang: locale,
    generatedAt: args.deterministic ? null : new Date().toISOString(),
    toolVersion: version,
  };
  if (args.maxStartupTokens !== null) {
    opts.maxStartupTokensWarn = args.maxStartupTokens;
    opts.maxStartupTokensError = Math.max(
      args.maxStartupTokens,
      Math.round(args.maxStartupTokens * 2.5),
    );
  }
  if (mcpMeasurements !== undefined) {
    opts.mcpMeasurements = mcpMeasurements;
  }
  return opts;
}

function evaluateExitCode(report: RigLintReport, args: ParsedCliArgs): number {
  const belowMinScore = args.minScore !== null && report.score.total < args.minScore;
  if (belowMinScore) {
    return 2;
  }
  if (args.strict) {
    if (report.summary.errors > 0) {
      return 2;
    }
    if (args.failOn === 'warn' && report.summary.warnings > 0) {
      return 2;
    }
  }
  return 0;
}

export interface TraceExitCodeOptions {
  strict?: boolean;
  failOn?: 'error' | 'warn' | null;
  minScore?: number | null;
}

/**
 * Trace-specific gate evaluation (design v4 §7.2). Independent of the static
 * evaluateExitCode so the existing static behaviour is byte-for-byte unchanged.
 * Every enabled gate is evaluated; any failure yields 2. Baseline mismatch is
 * a diagnostic only and never gates.
 */
export function evaluateTraceExitCode(
  report: RigLintTraceReport,
  options: TraceExitCodeOptions,
): number {
  let exitCode = 0;

  if (options.minScore !== null && options.minScore !== undefined) {
    if (report.baseline.score.total < options.minScore) {
      exitCode = 2;
    }
  }

  const staticErrors = report.baseline.summary.errors;
  const staticWarnings = report.baseline.summary.warnings;
  let dynamicErrors = 0;
  let dynamicWarnings = 0;
  for (const finding of report.runtime.findings) {
    if (finding.severity === 'error') {
      dynamicErrors += 1;
    } else if (finding.severity === 'warn') {
      dynamicWarnings += 1;
    }
  }

  // --strict and --fail-on error both gate errors; --fail-on warn implies
  // strict and additionally gates warnings.
  const gateErrors = options.strict === true || options.failOn === 'error' || options.failOn === 'warn';
  const gateWarnings = options.failOn === 'warn';

  if (gateErrors && (staticErrors > 0 || dynamicErrors > 0)) {
    exitCode = 2;
  }
  if (gateWarnings && (staticWarnings > 0 || dynamicWarnings > 0)) {
    exitCode = 2;
  }

  return exitCode;
}

function fixedTraceInputError(err: unknown): string {
  if (err instanceof TraceInputError) {
    return err.message; // fixed code map; never contains path or trace content
  }
  return 'Failed to read or analyze the trace file.';
}

const MAX_HOOK_INPUT_BYTES = 1_048_576;
const MAX_CODEX_INPUT_BYTES = 10_485_760;
const MAX_CLAUDE_TRANSCRIPT_INPUT_BYTES = 33_554_432;

function fixedFailureCode(err: unknown, fallback: string): string {
  if (err instanceof AdapterError || err instanceof TraceWriterError || err instanceof MeasurementInputError) {
    return err.code;
  }
  return fallback;
}

function writeFixedFailure(io: CliIo, code: string): void {
  io.stderr(`riglint: ${code}\n`);
}

function resolveDirArg(io: CliIo, targetDir: string | null): string {
  return path.resolve(io.cwd, targetDir ?? '.');
}

async function readStdinBounded(
  io: CliIo,
  maxBytes: number,
  tooLargeCode:
    | 'HOOK_INPUT_TOO_LARGE'
    | 'CODEX_INPUT_TOO_LARGE'
    | 'CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE',
): Promise<Buffer> {
  const source = io.stdin ?? process.stdin;
  if (typeof source === 'string') {
    const buffer = Buffer.from(source, 'utf8');
    if (buffer.length > maxBytes) throw new AdapterError(tooLargeCode);
    return buffer;
  }
  if (Buffer.isBuffer(source)) {
    if (source.length > maxBytes) throw new AdapterError(tooLargeCode);
    return source;
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      source.off('data', onData);
      source.off('end', onEnd);
      source.off('error', onError);
      source.off('close', onClose);
    };

    const fail = (code: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (typeof source.destroy === 'function' && !source.destroyed) source.destroy();
      } catch {
        // Best-effort stop; the bounded read is already complete.
      }
      reject(new AdapterError(code as 'ADAPTER_IO_ERROR'));
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > maxBytes) {
        fail(tooLargeCode);
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onClose = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (): void => {
      fail('ADAPTER_IO_ERROR');
    };

    if (source.readableEnded) {
      resolve(Buffer.alloc(0));
      return;
    }
    source.on('data', onData);
    source.on('end', onEnd);
    source.on('error', onError);
    source.on('close', onClose);
  });
}

function decodeUtf8Strict(
  bytes: Buffer,
  invalidCode:
    | 'HOOK_INVALID_INPUT'
    | 'CODEX_INVALID_INPUT'
    | 'CLAUDE_TRANSCRIPT_INVALID_INPUT',
  ignoreBom: boolean,
): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: ignoreBom }).decode(bytes);
  } catch {
    throw new AdapterError(invalidCode);
  }
}

function readRegularFileBounded(filePath: string, maxBytes: number): Buffer {
  let fd: number | null = null;
  try {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      throw new AdapterError('ADAPTER_IO_ERROR');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AdapterError('CODEX_INVALID_INPUT');
    }
    const flags =
      fs.constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0));
    try {
      fd = fs.openSync(filePath, flags);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new AdapterError('CODEX_INVALID_INPUT');
      }
      throw new AdapterError('ADAPTER_IO_ERROR');
    }
    let fst: fs.Stats;
    try {
      fst = fs.fstatSync(fd);
    } catch {
      throw new AdapterError('ADAPTER_IO_ERROR');
    }
    if (!fst.isFile()) throw new AdapterError('CODEX_INVALID_INPUT');
    if (fst.size > maxBytes) throw new AdapterError('CODEX_INPUT_TOO_LARGE');

    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(65_536);
    for (;;) {
      let read: number;
      try {
        read = fs.readSync(fd, scratch, 0, scratch.length, null);
      } catch {
        throw new AdapterError('ADAPTER_IO_ERROR');
      }
      if (read === 0) break;
      total += read;
      if (total > maxBytes) throw new AdapterError('CODEX_INPUT_TOO_LARGE');
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }
    return Buffer.concat(chunks);
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw new AdapterError('ADAPTER_IO_ERROR');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function readMeasurementsFile(filePath: string, allowMissing: boolean): McpMeasurementRecord[] {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (allowMissing && code === 'ENOENT') return [];
    throw new MeasurementInputError('MEASUREMENTS_UNREADABLE');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new MeasurementInputError('MEASUREMENTS_NOT_REGULAR_FILE');
  }

  let fd: number | null = null;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0));
    try {
      fd = fs.openSync(filePath, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ELOOP') throw new MeasurementInputError('MEASUREMENTS_NOT_REGULAR_FILE');
      throw new MeasurementInputError('MEASUREMENTS_UNREADABLE');
    }
    let fst: fs.Stats;
    try {
      fst = fs.fstatSync(fd);
    } catch {
      throw new MeasurementInputError('MEASUREMENTS_UNREADABLE');
    }
    if (!fst.isFile()) throw new MeasurementInputError('MEASUREMENTS_NOT_REGULAR_FILE');
    if (fst.size > MAX_MCP_MEASUREMENT_FILE_BYTES) {
      throw new MeasurementInputError('MEASUREMENTS_TOO_LARGE');
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(65_536);
    for (;;) {
      let read: number;
      try {
        read = fs.readSync(fd, scratch, 0, scratch.length, null);
      } catch {
        throw new MeasurementInputError('MEASUREMENTS_UNREADABLE');
      }
      if (read === 0) break;
      total += read;
      if (total > MAX_MCP_MEASUREMENT_FILE_BYTES) {
        throw new MeasurementInputError('MEASUREMENTS_TOO_LARGE');
      }
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }

    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks));
    } catch {
      throw new MeasurementInputError('MEASUREMENTS_INVALID');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new MeasurementInputError('MEASUREMENTS_INVALID');
    }
    return validateMcpMeasurementFile(parsed).records;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function formatMcpProbeSummary(result: Awaited<ReturnType<typeof runMcpProbe>>): string {
  const lines = [
    `ok: ${result.ok}`,
    `serverRef: ${result.serverRef}`,
    `displayPath: ${result.displayPath}`,
    `transport: ${result.transport}`,
    `startupMs: ${result.startupMs}`,
    `toolsListMs: ${result.toolsListMs}`,
    `toolCount: ${result.toolCount}`,
    `schemaTokenEstimate: ${result.schemaTokenEstimate}`,
  ];
  if (result.failureCode !== undefined) lines.push(`failureCode: ${result.failureCode}`);
  if (result.failureStage !== undefined) lines.push(`failureStage: ${result.failureStage}`);
  if (result.failureReason !== undefined) lines.push(`failureReason: ${result.failureReason}`);
  if (result.exitCode !== undefined) lines.push(`exitCode: ${result.exitCode}`);
  if (result.exitSignal !== undefined) lines.push(`exitSignal: ${result.exitSignal}`);
  if (result.stdoutNonJson !== undefined) lines.push(`stdoutNonJson: ${result.stdoutNonJson}`);
  if (result.stdoutBytes !== undefined) lines.push(`stdoutBytes: ${result.stdoutBytes}`);
  if (result.stdoutClassification !== undefined) {
    lines.push(`stdoutClassification: ${result.stdoutClassification}`);
  }
  if (result.stdoutPreview !== undefined) lines.push(`stdoutPreview: ${result.stdoutPreview}`);
  if (result.stdoutPreviewTruncated !== undefined) {
    lines.push(`stdoutPreviewTruncated: ${result.stdoutPreviewTruncated}`);
  }
  if (result.stderrPresent !== undefined) lines.push(`stderrPresent: ${result.stderrPresent}`);
  if (result.stderrBytes !== undefined) lines.push(`stderrBytes: ${result.stderrBytes}`);
  if (result.stderrLines !== undefined) lines.push(`stderrLines: ${result.stderrLines}`);
  if (result.stderrClassification !== undefined) {
    lines.push(`stderrClassification: ${result.stderrClassification}`);
  }
  if (result.stderrSummary !== undefined) lines.push(`stderrSummary: ${result.stderrSummary}`);
  return `${lines.join('\n')}\n`;
}

function formatSkillProbeSummary(result: ReturnType<typeof runSkillProbe>): string {
  return `${[
    `ok: ${result.ok}`,
    `skillRef: ${result.skillRef}`,
    `displayPath: ${result.displayPath}`,
    `metaTokens: ${result.metaTokens}`,
    `bodyTokens: ${result.bodyTokens}`,
    `totalTokens: ${result.totalTokens}`,
    `bundleFiles: ${result.bundleFiles}`,
    `hasReferences: ${result.hasReferences}`,
    `frontmatterValid: ${result.frontmatterValid}`,
    `truncated: ${result.truncated}`,
  ].join('\n')}\n`;
}

function runManifestCli(args: ParsedCliArgs, io: CliIo): number {
  try {
    const projectDir = resolveDirArg(io, args.targetDir);
    const context = createAdapterContext({ projectDir, env: io.env });
    const manifest = getBaselineManifest(
      context.fullInventory,
      getLocalRedactOptions(context.fullInventory),
    );
    const content = `${JSON.stringify(manifest, null, 2)}\n`;
    if (args.outPath !== null) {
      writeAdapterOutputFile(path.resolve(io.cwd, args.outPath), content, projectDir);
    }
    io.stdout(content);
    return 0;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'ADAPTER_SCAN_FAILED'));
    return 1;
  }
}

async function runMcpProxyCli(args: ParsedCliArgs, io: CliIo): Promise<number> {
  const controller = new AbortController();
  const onSignal = (): void => {
    controller.abort();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const projectDir = resolveDirArg(io, args.targetDir);
    const tracePath = path.resolve(io.cwd, args.tracePath ?? '');
    const rawInput = io.stdin ?? process.stdin;
    const input =
      typeof rawInput === 'string' || Buffer.isBuffer(rawInput)
        ? Readable.from([rawInput])
        : rawInput;
    const result = await runMcpProxy({
      projectDir,
      tracePath,
      serverName: args.serverName ?? '',
      command: args.passthrough[0] ?? '',
      args: args.passthrough.slice(1),
      input,
      output: io.stdoutStream ?? process.stdout,
      error: io.stderrStream ?? process.stderr,
      signal: controller.signal,
      env: io.env,
      ...(args.agent === null ? {} : { agent: args.agent }),
      ...(args.scope === null ? {} : { scope: args.scope }),
      ...(args.startupTimeoutMs === null ? {} : { startupTimeoutMs: args.startupTimeoutMs }),
    });
    return result.exitCode;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'MCP_PROXY_INVALID_ARGS'));
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function runHookCli(args: ParsedCliArgs, io: CliIo): Promise<number> {
  try {
    const bytes = await readStdinBounded(io, MAX_HOOK_INPUT_BYTES, 'HOOK_INPUT_TOO_LARGE');
    const inputText = decodeUtf8Strict(bytes, 'HOOK_INVALID_INPUT', false);
    runClaudeHook({
      projectDir: resolveDirArg(io, args.targetDir),
      tracePath: path.resolve(io.cwd, args.tracePath ?? ''),
      inputText,
      env: io.env,
    });
    return 0;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'ADAPTER_IO_ERROR'));
    return 1;
  }
}

async function runCodexExecCli(args: ParsedCliArgs, io: CliIo): Promise<number> {
  try {
    let bytes: Buffer;
    if (args.inputPath === null || args.inputPath === '-') {
      bytes = await readStdinBounded(io, MAX_CODEX_INPUT_BYTES, 'CODEX_INPUT_TOO_LARGE');
    } else {
      bytes = readRegularFileBounded(
        path.resolve(io.cwd, args.inputPath),
        MAX_CODEX_INPUT_BYTES,
      );
    }
    const inputText = decodeUtf8Strict(bytes, 'CODEX_INVALID_INPUT', true);
    runCodexExecAdapter({
      projectDir: resolveDirArg(io, args.targetDir),
      tracePath: path.resolve(io.cwd, args.tracePath ?? ''),
      inputText,
      env: io.env,
    });
    return 0;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'ADAPTER_IO_ERROR'));
    return 1;
  }
}

async function runClaudeTranscriptCli(args: ParsedCliArgs, io: CliIo): Promise<number> {
  try {
    const projectDir = resolveDirArg(io, args.targetDir);
    const tracePath = path.resolve(io.cwd, args.tracePath ?? '');
    if (args.inputPath === null || args.inputPath === '-') {
      const bytes = await readStdinBounded(
        io,
        MAX_CLAUDE_TRANSCRIPT_INPUT_BYTES,
        'CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE',
      );
      const inputText = decodeUtf8Strict(
        bytes,
        'CLAUDE_TRANSCRIPT_INVALID_INPUT',
        false,
      );
      runClaudeTranscriptAdapter({
        projectDir,
        tracePath,
        inputText,
        env: io.env,
      });
    } else {
      runClaudeTranscriptAdapter({
        projectDir,
        tracePath,
        inputPath: path.resolve(io.cwd, args.inputPath),
        env: io.env,
      });
    }
    return 0;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'CLAUDE_TRANSCRIPT_IO_ERROR'));
    return 1;
  }
}

function resolveWatchLocale(args: ParsedCliArgs, projectDir: string, io: CliIo): ReportLocale {
  if (args.lang === 'en' || args.lang === 'zh-CN') return args.lang;
  try {
    if (io.env.RIGLINT_LANG && io.env.RIGLINT_LANG.trim() !== '') {
      const envLang = normalizeLocaleOption(io.env.RIGLINT_LANG);
      if (envLang !== 'auto') return envLang;
    }
    try {
      const inventory = scanRig({
        projectRoot: projectDir,
        includeProject: true,
        includeGlobal: true,
        env: io.env,
      });
      const stats = detectLocaleStatsFromTexts(collectInventoryLocaleTexts(inventory));
      if (stats.cjkChars > 0 || stats.latinLetters > 0) return stats.locale;
    } catch {
      // watchTrace will report the authoritative scan error.
    }
    const sysLocale = (io.env.LC_ALL || io.env.LANG || '').trim().toLowerCase();
    if (sysLocale.startsWith('zh')) return 'zh-CN';
    return 'en';
  } catch {
    return 'en';
  }
}

async function runTraceWatchCli(args: ParsedCliArgs, io: CliIo): Promise<number> {
  const controller = new AbortController();
  const onSignal = (): void => {
    controller.abort();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const projectDir = resolveDirArg(io, args.targetDir);
    const tracePath = path.resolve(io.cwd, args.tracePath ?? '');
    const locale = resolveWatchLocale(args, projectDir, io);
    await watchTrace({
      tracePath,
      projectDir,
      intervalMs: args.intervalMs ?? undefined,
      once: args.once,
      maxUpdates: args.maxUpdates ?? undefined,
      json: args.json,
      locale,
      projectOnly: args.projectOnly,
      globalOnly: args.globalOnly,
      signal: controller.signal,
      env: io.env,
      onUpdate: (text: string) => {
        io.stdout(`${text}\n`);
      },
    });
    return 0;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'WATCH_FILE_ERROR'));
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function runProbeMcpCli(
  args: ParsedCliArgs,
  io: CliIo,
  version: string,
): Promise<number> {
  const projectDir = resolveDirArg(io, args.targetDir);
  const measurementsOutPath =
    args.measurementsOutPath === null ? null : path.resolve(io.cwd, args.measurementsOutPath);
  let existingRecords: McpMeasurementRecord[] = [];
  if (measurementsOutPath !== null) {
    try {
      existingRecords = readMeasurementsFile(measurementsOutPath, true);
    } catch (err) {
      writeFixedFailure(io, fixedFailureCode(err, 'MEASUREMENTS_INVALID'));
      return 1;
    }
  }

  try {
    const result = await runMcpProbe({
      projectDir,
      serverName: args.serverName ?? '',
      toolVersion: version,
      env: io.env,
      ...(args.agent === null ? {} : { agent: args.agent }),
      ...(args.scope === null ? {} : { scope: args.scope }),
      ...(args.framing === null ? {} : { framing: args.framing }),
      ...(args.timeoutMs === null ? {} : { timeoutMs: args.timeoutMs }),
      ...(args.traceOutPath === null
        ? {}
        : { traceOutPath: path.resolve(io.cwd, args.traceOutPath) }),
    });

    if (measurementsOutPath !== null) {
      const record: McpMeasurementRecord = {
        serverRef: result.serverRef,
        configHash: result.configHash,
        transport: 'stdio',
        ok: result.ok,
        toolCount: result.ok
          ? Math.min(MAX_MCP_MEASUREMENT_TOOL_COUNT, Math.max(0, Math.trunc(result.toolCount)))
          : 0,
        schemaTokenEstimate: result.ok
          ? Math.min(MAX_MCP_MEASUREMENT_SCHEMA_TOKENS, Math.max(0, Math.trunc(result.schemaTokenEstimate)))
          : 0,
        tokenEstimatorVersion: result.tokenEstimatorVersion,
        probedAt: result.probedAt,
      };
      if (!result.ok) {
        record.failureCode = toMeasurementFailureCode(result.failureCode);
      }
      const records = mergeMcpMeasurementRecords(existingRecords, record);
      const file = {
        schemaVersion: MCP_MEASUREMENT_SCHEMA_VERSION,
        records,
      };
      try {
        writeAdapterOutputFile(
          measurementsOutPath,
          `${JSON.stringify(file, null, 2)}\n`,
          projectDir,
        );
      } catch {
        writeFixedFailure(io, 'MEASUREMENTS_IO_ERROR');
        return 1;
      }
    }

    io.stdout(args.json ? `${JSON.stringify(result)}\n` : formatMcpProbeSummary(result));
    return result.ok ? 0 : 1;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'ADAPTER_SCAN_FAILED'));
    return 1;
  }
}

function runProbeSkillCli(args: ParsedCliArgs, io: CliIo): number {
  try {
    const result = runSkillProbe({
      projectDir: resolveDirArg(io, args.targetDir),
      skillName: args.skillName ?? '',
      env: io.env,
      ...(args.agent === null ? {} : { agent: args.agent }),
      ...(args.scope === null ? {} : { scope: args.scope }),
      ...(args.traceOutPath === null
        ? {}
        : { traceOutPath: path.resolve(io.cwd, args.traceOutPath) }),
    });
    io.stdout(args.json ? `${JSON.stringify(result)}\n` : formatSkillProbeSummary(result));
    return 0;
  } catch (err) {
    writeFixedFailure(io, fixedFailureCode(err, 'ADAPTER_SCAN_FAILED'));
    return 1;
  }
}

async function runTraceCli(args: ParsedCliArgs, io: CliIo, version: string): Promise<number> {
  if (args.tracePath === null) {
    io.stderr('riglint error: Missing <trace.jsonl> argument for trace command.\n');
    return 1;
  }

  // One full scan across project + global roots; the view filter is applied
  // afterwards via filterInventory (design §4.3 / §7.2). The baseline
  // fingerprint always comes from the unfiltered fullInventory.
  let fullInventory: RigInventory;
  try {
    const resolvedRoot = path.resolve(io.cwd, args.targetDir ?? '.');
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      throw new Error('Target directory not found or is not a directory.');
    }
    fullInventory = scanRig({
      projectRoot: resolvedRoot,
      includeProject: true,
      includeGlobal: true,
      env: io.env,
    });
  } catch {
    io.stderr('riglint error: Target directory not found or is not a directory.\n');
    return 1;
  }

  let baselineInventory: RigInventory;
  try {
    baselineInventory = filterInventory(fullInventory, {
      projectOnly: args.projectOnly,
      globalOnly: args.globalOnly,
    });
  } catch {
    io.stderr('riglint error: Failed to build the baseline inventory.\n');
    return 1;
  }

  let resolvedLocale: ReportLocale;
  try {
    resolvedLocale = resolveCliLocale(args, baselineInventory, io.env);
  } catch {
    resolvedLocale = 'en';
  }

  const auditOptions = buildAuditOptions(args, version, resolvedLocale);
  const baseline = auditInventory(baselineInventory, auditOptions);

  const resolvedTracePath = path.resolve(io.cwd, args.tracePath);
  let traceText: string;
  try {
    const fileResult = readTraceFile(resolvedTracePath);
    traceText = fileResult.text;
  } catch (err) {
    io.stderr(`riglint error: ${fixedTraceInputError(err)}\n`);
    return 1;
  }

  let report: RigLintTraceReport;
  try {
    const rawTraceReport = analyzeRuntimeTrace({
      traceText,
      baseline,
      baselineInventory,
      fullInventory,
      locale: resolvedLocale,
    });
    const redactOpts = getLocalRedactOptions(baselineInventory);
    report = redactTraceReport(rawTraceReport, redactOpts);
  } catch (err) {
    if (err instanceof TraceInputError) {
      io.stderr(`riglint error: ${err.message}\n`);
    } else {
      io.stderr('riglint error: Failed to analyze the runtime trace.\n');
    }
    return 1;
  }

  // Independent file outputs via the shared safe writer.
  try {
    if (args.htmlPath !== null) {
      const html = renderTraceHtmlReport(report, {
        lang: resolvedLocale,
        generatedAt: auditOptions.generatedAt ?? null,
      });
      writeFileSafe(path.resolve(io.cwd, args.htmlPath), html);
    }
    if (args.jsonOutPath !== null) {
      writeFileSafe(
        path.resolve(io.cwd, args.jsonOutPath),
        `${JSON.stringify(report, null, 2)}\n`,
      );
    }
    if (args.sarifOutPath !== null) {
      writeFileSafe(
        path.resolve(io.cwd, args.sarifOutPath),
        `${formatTraceSarifReport(report)}\n`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint write error: ${message}\n`);
    return 1;
  }

  if (args.json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else if (args.markdown) {
    io.stdout(
      `${formatTraceMarkdownReport(report, { lang: resolvedLocale })}\n`,
    );
  } else if (args.sarif) {
    io.stdout(`${formatTraceSarifReport(report)}\n`);
  } else {
    const colorDisabled = args.noColor || !io.isTty || Boolean(io.env.NO_COLOR);
    io.stdout(
      `${formatTraceTerminalReport(report, {
        lang: resolvedLocale,
        color: !colorDisabled,
      })}\n`,
    );
  }

  return evaluateTraceExitCode(report, {
    strict: args.strict,
    failOn: args.failOn,
    minScore: args.minScore,
  });
}

export async function runCli(argv: readonly string[], customIo?: Partial<CliIo>): Promise<number> {
  const io: CliIo = {
    stdout: customIo?.stdout ?? ((chunk: string) => { process.stdout.write(chunk); }),
    stderr: customIo?.stderr ?? ((chunk: string) => { process.stderr.write(chunk); }),
    isTty: customIo?.isTty ?? Boolean(process.stdout.isTTY),
    env: customIo?.env ?? process.env,
    cwd: customIo?.cwd ?? process.cwd(),
    stdin: customIo?.stdin ?? process.stdin,
    stdoutStream: customIo?.stdoutStream ?? process.stdout,
    stderrStream: customIo?.stderrStream ?? process.stderr,
  };

  const version = readPackageVersion();
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliArgError && err.code !== undefined) {
      io.stderr(`riglint: ${err.code}\n`);
      return 1;
    }
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint error: ${message}\n`);
    return 1;
  }

  if (args.help) {
    io.stdout(formatHelpText(version));
    return 0;
  }
  if (args.version) {
    io.stdout(`${version}\n`);
    return 0;
  }

  if (args.command === 'manifest') {
    return runManifestCli(args, io);
  }
  if (args.command === 'mcp-proxy') {
    return await runMcpProxyCli(args, io);
  }
  if (args.command === 'hook') {
    return await runHookCli(args, io);
  }
  if (args.command === 'adapter') {
    if (args.subcommand === 'claude-transcript') {
      return await runClaudeTranscriptCli(args, io);
    }
    return await runCodexExecCli(args, io);
  }
  if (args.command === 'trace-watch') {
    return await runTraceWatchCli(args, io);
  }
  if (args.command === 'probe') {
    if (args.subcommand === 'skill') {
      return runProbeSkillCli(args, io);
    }
    return await runProbeMcpCli(args, io, version);
  }

  if (args.command === 'mcp') {
    const outputDir = args.outputDir ?? io.env.RIGLINT_OUTPUT_DIR ?? null;
    try {
      await startMcpStdioServer({
        outputDir: outputDir ? path.resolve(io.cwd, outputDir) : null,
        toolVersion: version,
      });
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      io.stderr(`riglint mcp error: ${message}\n`);
      return 1;
    }
  }

  if (args.command === 'trace') {
    return runTraceCli(args, io, version);
  }

  let mcpMeasurements: McpMeasurementRecord[] | undefined;
  if (args.measurementsPath !== null) {
    try {
      mcpMeasurements = readMeasurementsFile(path.resolve(io.cwd, args.measurementsPath), false);
    } catch (err) {
      writeFixedFailure(io, fixedFailureCode(err, 'MEASUREMENTS_INVALID'));
      return 1;
    }
  }

  let inventory: RigInventory;
  try {
    if (args.command === 'preset') {
      if (!args.presetName) {
        throw new CliArgError('Missing preset name.');
      }
      inventory = getPresetInventory(args.presetName);
    } else if (args.command === 'skill-check') {
      if (!args.targetDir) {
        throw new CliArgError('Missing <skill-dir> argument.');
      }
      const resolvedSkillDir = path.resolve(io.cwd, args.targetDir);
      if (!fs.existsSync(resolvedSkillDir) || !fs.statSync(resolvedSkillDir).isDirectory()) {
        throw new Error(`Skill directory not found: ${args.targetDir}`);
      }
      inventory = scanSkillDir(resolvedSkillDir);
    } else {
      const includeProject = !args.globalOnly;
      const includeGlobal = !args.projectOnly;
      const resolvedRoot = includeProject
        ? path.resolve(io.cwd, args.targetDir ?? '.')
        : null;
      if (resolvedRoot !== null) {
        if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
          throw new Error(`Target directory not found: ${args.targetDir ?? '.'}`);
        }
      }
      inventory = scanRig({
        projectRoot: resolvedRoot,
        includeProject,
        includeGlobal,
        env: io.env,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint error: ${message}\n`);
    return 1;
  }

  let resolvedLocale: ReportLocale;
  try {
    resolvedLocale = resolveCliLocale(args, inventory, io.env);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint error: ${message}\n`);
    return 1;
  }

  const auditOptions = buildAuditOptions(args, version, resolvedLocale, mcpMeasurements);
  const rawReport = auditInventory(inventory, auditOptions);
  const redactOpts = getLocalRedactOptions(inventory);
  const redactedReport = redactReport(rawReport, redactOpts);

  try {
    if (args.htmlPath !== null) {
      const defaultTitle =
        resolvedLocale === 'zh-CN' ? 'riglint 配置审计报告' : 'riglint Audit Report';
      const html = renderHtmlReport(redactedReport, {
        lang: resolvedLocale,
        title: args.presetName
          ? (resolvedLocale === 'zh-CN'
              ? `riglint 报告 — ${args.presetName}`
              : `riglint Report — ${args.presetName}`)
          : defaultTitle,
        generatedAt: auditOptions.generatedAt ?? null,
        redact: false, // already redacted above
      });
      writeFileSafe(path.resolve(io.cwd, args.htmlPath), html);
    }
    if (args.jsonOutPath !== null) {
      writeFileSafe(
        path.resolve(io.cwd, args.jsonOutPath),
        `${JSON.stringify(redactedReport, null, 2)}\n`,
      );
    }
    if (args.sarifOutPath !== null) {
      const sarif = formatSarifReport(redactedReport, { lang: resolvedLocale, redact: false });
      writeFileSafe(path.resolve(io.cwd, args.sarifOutPath), `${sarif}\n`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint write error: ${message}\n`);
    return 1;
  }

  if (args.json) {
    io.stdout(`${JSON.stringify(redactedReport, null, 2)}\n`);
  } else if (args.markdown) {
    io.stdout(`${formatMarkdownReport(redactedReport, { lang: resolvedLocale, redact: false, showPlan: args.plan })}\n`);
  } else if (args.sarif) {
    io.stdout(`${formatSarifReport(redactedReport, { lang: resolvedLocale, redact: false })}\n`);
  } else {
    const colorDisabled = args.noColor || !io.isTty || Boolean(io.env.NO_COLOR);
    const displayReport = args.redact ? redactedReport : rawReport;
    io.stdout(
      `${formatTerminalReport(displayReport, {
        lang: resolvedLocale,
        color: !colorDisabled,
        redact: false,
        showPlan: args.plan,
      })}\n`,
    );
  }

  return evaluateExitCode(redactedReport, args);
}
