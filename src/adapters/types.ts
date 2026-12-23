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
}

export interface McpProbeResult {
  ok: boolean;
  serverRef: string;
  displayPath: string;
  transport: 'stdio';
  startupMs: number;
  toolsListMs: number;
  toolCount: number;
  schemaTokenEstimate: number;
  failureCode?: 'timeout' | 'spawn_error' | 'protocol_error';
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
