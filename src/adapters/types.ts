import type { Readable, Writable } from 'node:stream';
import type { AgentId } from '../types/inventory.js';
import type { RigLintTraceReport } from '../types/runtime.js';

export interface McpProxyOptions {
  projectDir: string;
  tracePath: string;
  serverName: string;
  agent?: AgentId;
  scope?: 'project' | 'global';
  startupTimeoutMs?: number;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: Readable;
  output?: Writable;
  error?: Writable;
  signal?: AbortSignal;
}

export interface McpProxyResult {
  exitCode: number;
  serverRef: string;
  eventsWritten: number;
}

export interface ClaudeHookOptions {
  projectDir: string;
  tracePath: string;
  inputText: string;
  nowMs?: number;
  stateDir?: string;
  env?: Record<string, string | undefined>;
}

export interface ClaudeHookResult {
  handled: boolean;
  eventKind?: string;
  eventsWritten: number;
}

export interface CodexExecOptions {
  projectDir: string;
  tracePath: string;
  inputText: string;
  nowMs?: () => number;
  env?: Record<string, string | undefined>;
}

export interface CodexExecResult {
  handled: boolean;
  eventsWritten: number;
  invalidLines: number;
}

export interface ClaudeTranscriptOptions {
  projectDir: string;
  tracePath: string;
  inputPath?: string;
  inputText?: string;
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
}

export interface ClaudeTranscriptResult {
  handled: boolean;
  eventsWritten: number;
  invalidLines: number;
  ignoredLines: number;
  complete: boolean;
  truncated: boolean;
  mappedSkillActivations: number;
  mappedMcpCalls: number;
}

export interface TraceWatchOptions {
  tracePath: string;
  projectDir: string;
  intervalMs?: number;
  once?: boolean;
  maxUpdates?: number;
  json?: boolean;
  locale?: 'en' | 'zh-CN';
  projectOnly?: boolean;
  globalOnly?: boolean;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  onUpdate?: (text: string, report: RigLintTraceReport) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface TraceWatchResult {
  updates: number;
}

export interface ReadMcpServerLaunchSpecOptions {
  env?: Record<string, string | undefined>;
}

export interface McpProbeOptions {
  projectDir: string;
  serverName: string;
  agent?: AgentId;
  scope?: 'project' | 'global';
  framing?: 'ndjson' | 'content-length';
  timeoutMs?: number;
  traceOutPath?: string;
  toolVersion?: string;
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
}

export type McpProbeFailureStage = 'spawn' | 'initialize' | 'tools/list';

export type McpProbeFailureReason =
  | 'spawn_failed'
  | 'timeout'
  | 'stdout_not_json'
  | 'framing_error'
  | 'early_exit'
  | 'handshake_error'
  | 'version_mismatch'
  | 'invalid_response'
  | 'tools_error'
  | 'pagination_error'
  | 'tool_limit'
  | 'write_error'
  | 'protocol_error';

export type McpProbeStdoutClassification =
  | 'empty'
  | 'json_like'
  | 'html'
  | 'xml'
  | 'log'
  | 'plain_text'
  | 'binary'
  | 'unknown';

export type McpProbeStderrClassification =
  | 'empty'
  | 'log'
  | 'warning'
  | 'error'
  | 'stack_trace'
  | 'usage'
  | 'unknown';

export interface McpProbeResult {
  ok: boolean;
  serverRef: string;
  displayPath: string;
  transport: 'stdio';
  startupMs: number;
  toolsListMs: number;
  toolCount: number;
  schemaTokenEstimate: number;
  configHash: string;
  tokenEstimatorVersion: string;
  probedAt: string;
  failureCode?: 'timeout' | 'spawn_error' | 'protocol_error';
  /** Diagnostics below are only present when `ok` is false. */
  failureStage?: McpProbeFailureStage;
  failureReason?: McpProbeFailureReason;
  exitCode?: number;
  exitSignal?: string;
  stdoutNonJson?: boolean;
  stdoutBytes?: number;
  stdoutClassification?: McpProbeStdoutClassification;
  /** Sanitized, bounded single-line preview of the first undecodable stdout bytes. */
  stdoutPreview?: string;
  stdoutPreviewTruncated?: boolean;
  stderrPresent?: boolean;
  stderrBytes?: number;
  stderrLines?: number;
  stderrClassification?: McpProbeStderrClassification;
  /** Fixed, non-raw summary; raw stderr is never exposed. */
  stderrSummary?: string;
}

export interface SkillProbeOptions {
  projectDir: string;
  skillName: string;
  agent?: AgentId;
  scope?: 'project' | 'global';
  traceOutPath?: string;
  env?: Record<string, string | undefined>;
}

export interface SkillProbeResult {
  ok: true;
  skillRef: string;
  displayPath: string;
  metaTokens: number;
  bodyTokens: number;
  totalTokens: number;
  bundleFiles: number;
  hasReferences: boolean;
  frontmatterValid: boolean;
  truncated: boolean;
}
