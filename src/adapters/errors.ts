import type { AdapterErrorCode, TraceWriterErrorCode } from '../types/adapters.js';

const ADAPTER_ERROR_MESSAGES: Record<AdapterErrorCode, string> = {
  ADAPTER_INVALID_ARGUMENT: 'Invalid adapter argument.',
  ADAPTER_SCAN_FAILED: 'Rig scan failed.',
  ADAPTER_IO_ERROR: 'Adapter I/O operation failed.',
  HOOK_INVALID_INPUT: 'Hook input is invalid.',
  HOOK_INPUT_TOO_LARGE: 'Hook input exceeds the maximum size.',
  CODEX_INVALID_INPUT: 'Codex input is invalid.',
  CODEX_INPUT_TOO_LARGE: 'Codex input exceeds the maximum size.',
  CLAUDE_TRANSCRIPT_INVALID_INPUT: 'Claude transcript input is invalid.',
  CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE: 'Claude transcript input exceeds the maximum size.',
  CLAUDE_TRANSCRIPT_LINE_LIMIT: 'Claude transcript input exceeds the maximum line count.',
  CLAUDE_TRANSCRIPT_EVENT_LIMIT: 'Claude transcript input exceeds the maximum event count.',
  CLAUDE_TRANSCRIPT_IO_ERROR: 'Claude transcript I/O operation failed.',
  MCP_PROXY_INVALID_ARGS: 'Invalid MCP proxy arguments.',
  MCP_SERVER_NOT_FOUND: 'MCP server was not found.',
  MCP_SERVER_AMBIGUOUS: 'MCP server reference is ambiguous.',
  MCP_PROXY_SPAWN_FAILED: 'Failed to spawn the MCP proxy child process.',
  MCP_PROBE_UNSUPPORTED_TRANSPORT: 'MCP probe only supports stdio transport.',
  MCP_PROBE_NO_COMMAND: 'MCP server has no launchable stdio command.',
  MCP_PROBE_CONFIG_UNREADABLE: 'MCP server configuration is unreadable.',
  MCP_PROBE_SPAWN_FAILED: 'Failed to spawn the MCP probe child process.',
  MCP_PROBE_TIMEOUT: 'MCP probe timed out.',
  MCP_PROBE_PROTOCOL_ERROR: 'MCP probe encountered a protocol error.',
  SKILL_NOT_FOUND: 'Skill was not found.',
  WATCH_INVALID_ARGUMENT: 'Invalid trace watch argument.',
  WATCH_FILE_ERROR: 'Trace watch file operation failed.',
  TRACE_UNREADABLE: 'Trace file is not readable.',
  TRACE_NOT_REGULAR_FILE: 'Trace path is not a regular file.',
  TRACE_TOO_LARGE: 'Trace file exceeds the maximum size.',
  TRACE_LINE_LIMIT: 'Trace file exceeds the maximum line count.',
};

const TRACE_WRITER_ERROR_MESSAGES: Record<TraceWriterErrorCode, string> = {
  TRACE_WRITER_INVALID_ARGUMENT: 'Invalid trace writer argument.',
  TRACE_WRITER_INVALID_EVENT: 'Invalid trace event.',
  TRACE_WRITER_LOCK_TIMEOUT: 'Timed out acquiring the trace writer lock.',
  TRACE_WRITER_SESSION_CLOSED: 'Trace writer session is closed.',
  TRACE_WRITER_EVENT_LIMIT: 'Trace writer event limit reached.',
  TRACE_WRITER_TOO_LARGE: 'Trace writer file limit reached.',
  TRACE_WRITER_CORRUPT_TRACE: 'Existing trace file is corrupt.',
  TRACE_WRITER_IO_ERROR: 'Trace writer I/O operation failed.',
};

export type AdapterErrorDetail = string | number | boolean;

export interface AdapterErrorOptions {
  /** Optional fixed machine-readable diagnostic, safe to expose. */
  diagnosticCode?: string;
  /** Optional bounded, non-sensitive metadata. Never include raw user content. */
  details?: Readonly<Record<string, AdapterErrorDetail>>;
}

export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly diagnosticCode?: string;
  readonly details?: Readonly<Record<string, AdapterErrorDetail>>;

  constructor(code: AdapterErrorCode, message?: string, options?: AdapterErrorOptions) {
    super(message ?? ADAPTER_ERROR_MESSAGES[code]);
    this.name = 'AdapterError';
    this.code = code;
    if (options?.diagnosticCode !== undefined) this.diagnosticCode = options.diagnosticCode;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export class TraceWriterError extends Error {
  readonly code: TraceWriterErrorCode;

  constructor(code: TraceWriterErrorCode, message?: string) {
    super(message ?? TRACE_WRITER_ERROR_MESSAGES[code]);
    this.name = 'TraceWriterError';
    this.code = code;
  }
}
