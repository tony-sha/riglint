import type { AgentId } from './inventory.js';

export type AdapterErrorCode =
  | 'ADAPTER_INVALID_ARGUMENT'
  | 'ADAPTER_SCAN_FAILED'
  | 'ADAPTER_IO_ERROR'
  | 'HOOK_INVALID_INPUT'
  | 'HOOK_INPUT_TOO_LARGE'
  | 'CODEX_INVALID_INPUT'
  | 'CODEX_INPUT_TOO_LARGE'
  | 'MCP_PROXY_INVALID_ARGS'
  | 'MCP_SERVER_NOT_FOUND'
  | 'MCP_SERVER_AMBIGUOUS'
  | 'MCP_PROXY_SPAWN_FAILED'
  | 'MCP_PROBE_UNSUPPORTED_TRANSPORT'
  | 'MCP_PROBE_NO_COMMAND'
  | 'MCP_PROBE_CONFIG_UNREADABLE'
  | 'MCP_PROBE_SPAWN_FAILED'
  | 'MCP_PROBE_TIMEOUT'
  | 'MCP_PROBE_PROTOCOL_ERROR'
  | 'SKILL_NOT_FOUND'
  | 'WATCH_INVALID_ARGUMENT'
  | 'WATCH_FILE_ERROR'
  | 'TRACE_UNREADABLE'
  | 'TRACE_NOT_REGULAR_FILE'
  | 'TRACE_TOO_LARGE'
  | 'TRACE_LINE_LIMIT';

export type TraceWriterErrorCode =
  | 'TRACE_WRITER_INVALID_ARGUMENT'
  | 'TRACE_WRITER_INVALID_EVENT'
  | 'TRACE_WRITER_LOCK_TIMEOUT'
  | 'TRACE_WRITER_SESSION_CLOSED'
  | 'TRACE_WRITER_EVENT_LIMIT'
  | 'TRACE_WRITER_TOO_LARGE'
  | 'TRACE_WRITER_CORRUPT_TRACE'
  | 'TRACE_WRITER_IO_ERROR';

export interface ResolvedEntity {
  id: string;
  known: boolean;
  displayPath: string | null;
  agent: AgentId | null;
  scope: 'project' | 'global' | null;
}

export interface McpLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string | null;
}
