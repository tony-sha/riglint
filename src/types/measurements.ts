// Browser-safe MCP measurement file contracts (Item 92)

export const MCP_MEASUREMENT_SCHEMA_VERSION = '1.0' as const;
export const MAX_MCP_MEASUREMENT_FILE_BYTES = 1_048_576;
export const MAX_MCP_MEASUREMENT_RECORDS = 1000;
export const MAX_MCP_MEASUREMENT_TOOL_COUNT = 10_000;
export const MAX_MCP_MEASUREMENT_SCHEMA_TOKENS = 5_000_000;
export const MAX_MCP_MEASUREMENT_PROBED_AT_LEN = 64;
export const MAX_MCP_MEASUREMENT_ESTIMATOR_LEN = 32;

export type McpMeasurementTransport = 'stdio' | 'http' | 'sse' | 'unknown';

export type McpMeasurementFailureCode =
  | 'timeout'
  | 'spawn_error'
  | 'protocol_error'
  | 'tool_error'
  | 'unsupported_transport'
  | 'unknown';

export const MCP_MEASUREMENT_TRANSPORTS: readonly McpMeasurementTransport[] = Object.freeze([
  'stdio',
  'http',
  'sse',
  'unknown',
]);

export const MCP_MEASUREMENT_FAILURE_CODES: readonly McpMeasurementFailureCode[] = Object.freeze([
  'timeout',
  'spawn_error',
  'protocol_error',
  'tool_error',
  'unsupported_transport',
  'unknown',
]);

export interface McpMeasurementRecord {
  serverRef: string;
  configHash: string;
  transport: McpMeasurementTransport;
  ok: boolean;
  toolCount: number;
  schemaTokenEstimate: number;
  tokenEstimatorVersion: string;
  probedAt?: string;
  failureCode?: McpMeasurementFailureCode;
}

export interface McpMeasurementFile {
  schemaVersion: '1.0';
  records: McpMeasurementRecord[];
}

export type McpMeasurementSource =
  | 'measured'
  | 'static_no_measurement'
  | 'static_probe_failed'
  | 'static_unsupported_transport'
  | 'static_stale_config'
  | 'static_stale_estimator'
  | 'static_ambiguous_duplicate';

export interface McpMeasurementServerDetail {
  serverRef: string;
  displayPath: string;
  transport: McpMeasurementTransport;
  source: McpMeasurementSource;
  staticTokens: number;
  measuredTokens?: number;
  effectiveTokens: number;
  toolCount?: number;
  probedAt?: string;
}

export type McpMeasurementCoverage = 'complete' | 'partial' | 'none';

export interface McpMeasurementSummary {
  schemaVersion: '1.0';
  coverage: McpMeasurementCoverage;
  enabledServers: number;
  measuredServers: number;
  estimatedServers: number;
  probeFailedServers: number;
  unsupportedTransportServers: number;
  staticMcpTokens: number;
  staticTotalStartupTokens: number;
  measuredMcpTokens: number;
  estimatedUnmeasuredMcpTokens: number;
  effectiveMcpTokens: number;
  effectiveTotalStartupTokens: number;
  deltaMcpTokens: number;
  deltaTotalStartupTokens: number;
  effectivePctOf128k: number;
  effectivePctOf200k: number;
  effectiveCostPer1000TurnsUncachedUsd: number;
  effectiveCostPer1000TurnsCachedUsd: number;
  unmatchedRecords: number;
  staleRecords: number;
  ambiguousRecords: number;
  ignoredDisabledRecords: number;
  servers: McpMeasurementServerDetail[];
}

export type MeasurementErrorCode =
  | 'MEASUREMENTS_INVALID'
  | 'MEASUREMENTS_TOO_LARGE'
  | 'MEASUREMENTS_UNREADABLE'
  | 'MEASUREMENTS_NOT_REGULAR_FILE'
  | 'MEASUREMENTS_IO_ERROR';

const MEASUREMENT_ERROR_MESSAGES: Readonly<Record<MeasurementErrorCode, string>> = Object.freeze({
  MEASUREMENTS_INVALID: 'Invalid MCP measurement input.',
  MEASUREMENTS_TOO_LARGE: 'MCP measurement input exceeds size limits.',
  MEASUREMENTS_UNREADABLE: 'Unable to read MCP measurement input.',
  MEASUREMENTS_NOT_REGULAR_FILE: 'MCP measurement input is not a regular file.',
  MEASUREMENTS_IO_ERROR: 'Unable to write MCP measurement output.',
});

export class MeasurementInputError extends Error {
  readonly code: MeasurementErrorCode;

  constructor(code: MeasurementErrorCode) {
    super(MEASUREMENT_ERROR_MESSAGES[code]);
    this.name = 'MeasurementInputError';
    this.code = code;
  }
}
