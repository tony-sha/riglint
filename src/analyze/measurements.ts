// Browser-safe MCP measurement validation, matching and aggregation (Item 92)

import {
  MAX_MCP_MEASUREMENT_ESTIMATOR_LEN,
  MAX_MCP_MEASUREMENT_PROBED_AT_LEN,
  MAX_MCP_MEASUREMENT_RECORDS,
  MAX_MCP_MEASUREMENT_SCHEMA_TOKENS,
  MAX_MCP_MEASUREMENT_TOOL_COUNT,
  MCP_MEASUREMENT_FAILURE_CODES,
  MCP_MEASUREMENT_SCHEMA_VERSION,
  MCP_MEASUREMENT_TRANSPORTS,
  MeasurementInputError,
} from '../types/measurements.js';
import type {
  McpMeasurementFailureCode,
  McpMeasurementFile,
  McpMeasurementRecord,
  McpMeasurementServerDetail,
  McpMeasurementSource,
  McpMeasurementSummary,
  McpMeasurementTransport,
} from '../types/measurements.js';
import type { McpServerRecord } from '../types/index.js';
import { shortHash, TOKEN_ESTIMATOR_VERSION } from '../utils/index.js';

const SERVER_REF_RE = /^[0-9a-f]{12}$/;
const CONFIG_HASH_RE = /^[0-9a-f]{64}$/;
const ESTIMATOR_RE = /^[A-Za-z0-9._-]+$/;
const PROBED_AT_RE =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?(Z|[+-][0-9]{2}:[0-9]{2})$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

// Strict ISO 8601 subset: YYYY-MM-DDTHH:mm:ss[.SSS](Z|±HH:mm), real calendar
// dates only, no Date.parse roll-over or natural-language parsing.
function parseProbedAtMs(raw: string): number | null {
  if (raw.length < 1 || raw.length > MAX_MCP_MEASUREMENT_PROBED_AT_LEN) return null;
  const match = PROBED_AT_RE.exec(raw);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  const zone = match[8]!;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const millisecond = fraction.length === 0 ? 0 : Number(fraction.padEnd(3, '0'));
  let offsetMs = 0;
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
    const sign = zone[0] === '+' ? 1 : -1;
    offsetMs = sign * (offsetHour * 60 + offsetMinute) * 60000;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  const utcMs = date.getTime();
  if (!Number.isFinite(utcMs)) return null;
  return utcMs - offsetMs;
}

const TRANSPORT_SET: ReadonlySet<string> = new Set(MCP_MEASUREMENT_TRANSPORTS);
const FAILURE_CODE_SET: ReadonlySet<string> = new Set(MCP_MEASUREMENT_FAILURE_CODES);

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new MeasurementInputError('MEASUREMENTS_INVALID');
}

function tooLarge(): never {
  throw new MeasurementInputError('MEASUREMENTS_TOO_LARGE');
}

function readRecord(value: unknown): McpMeasurementRecord {
  if (!isPlainObject(value)) invalid();
  const obj = value;

  if (!hasOwn(obj, 'serverRef')) invalid();
  const serverRef = obj.serverRef;
  if (typeof serverRef !== 'string' || !SERVER_REF_RE.test(serverRef)) invalid();

  if (!hasOwn(obj, 'configHash')) invalid();
  const configHash = obj.configHash;
  if (typeof configHash !== 'string' || !CONFIG_HASH_RE.test(configHash)) invalid();

  if (!hasOwn(obj, 'transport')) invalid();
  const transport = obj.transport;
  if (typeof transport !== 'string' || !TRANSPORT_SET.has(transport)) invalid();

  if (!hasOwn(obj, 'ok')) invalid();
  const ok = obj.ok;
  if (typeof ok !== 'boolean') invalid();

  if (!hasOwn(obj, 'toolCount')) invalid();
  const toolCount = obj.toolCount;
  if (
    typeof toolCount !== 'number' ||
    !Number.isInteger(toolCount) ||
    toolCount < 0 ||
    toolCount > MAX_MCP_MEASUREMENT_TOOL_COUNT
  ) {
    invalid();
  }

  if (!hasOwn(obj, 'schemaTokenEstimate')) invalid();
  const schemaTokenEstimate = obj.schemaTokenEstimate;
  if (
    typeof schemaTokenEstimate !== 'number' ||
    !Number.isInteger(schemaTokenEstimate) ||
    schemaTokenEstimate < 0 ||
    schemaTokenEstimate > MAX_MCP_MEASUREMENT_SCHEMA_TOKENS
  ) {
    invalid();
  }

  if (!hasOwn(obj, 'tokenEstimatorVersion')) invalid();
  const tokenEstimatorVersion = obj.tokenEstimatorVersion;
  if (
    typeof tokenEstimatorVersion !== 'string' ||
    tokenEstimatorVersion.length < 1 ||
    tokenEstimatorVersion.length > MAX_MCP_MEASUREMENT_ESTIMATOR_LEN ||
    !ESTIMATOR_RE.test(tokenEstimatorVersion)
  ) {
    invalid();
  }

  let probedAt: string | undefined;
  if (hasOwn(obj, 'probedAt') && obj.probedAt !== undefined) {
    const rawProbedAt = obj.probedAt;
    if (typeof rawProbedAt !== 'string' || parseProbedAtMs(rawProbedAt) === null) {
      invalid();
    }
    probedAt = rawProbedAt;
  }

  let failureCode: McpMeasurementFailureCode | undefined;
  const hasFailureCode = hasOwn(obj, 'failureCode') && obj.failureCode !== undefined;
  if (ok) {
    if (hasFailureCode) invalid();
  } else {
    if (!hasFailureCode) invalid();
    const rawCode = obj.failureCode;
    if (typeof rawCode !== 'string' || !FAILURE_CODE_SET.has(rawCode)) invalid();
    failureCode = rawCode as McpMeasurementFailureCode;
  }

  const record: McpMeasurementRecord = {
    serverRef,
    configHash,
    transport: transport as McpMeasurementTransport,
    ok,
    toolCount,
    schemaTokenEstimate,
    tokenEstimatorVersion,
  };
  if (probedAt !== undefined) record.probedAt = probedAt;
  if (failureCode !== undefined) record.failureCode = failureCode;
  return record;
}

export function validateMcpMeasurementRecords(value: unknown): McpMeasurementRecord[] {
  if (!Array.isArray(value)) invalid();
  if (value.length > MAX_MCP_MEASUREMENT_RECORDS) tooLarge();
  const records: McpMeasurementRecord[] = [];
  for (let i = 0; i < value.length; i++) {
    records.push(readRecord(value[i]));
  }
  return records;
}

export function validateMcpMeasurementFile(value: unknown): McpMeasurementFile {
  if (!isPlainObject(value)) invalid();
  if (!hasOwn(value, 'schemaVersion') || value.schemaVersion !== MCP_MEASUREMENT_SCHEMA_VERSION) {
    invalid();
  }
  if (!hasOwn(value, 'records')) invalid();
  const rawRecords = value.records;
  if (!Array.isArray(rawRecords)) invalid();
  if (rawRecords.length > MAX_MCP_MEASUREMENT_RECORDS) tooLarge();
  const records: McpMeasurementRecord[] = [];
  for (let i = 0; i < rawRecords.length; i++) {
    records.push(readRecord(rawRecords[i]));
  }
  return {
    schemaVersion: MCP_MEASUREMENT_SCHEMA_VERSION,
    records,
  };
}

export function toMeasurementFailureCode(raw: string | undefined): McpMeasurementFailureCode {
  if (raw !== undefined && FAILURE_CODE_SET.has(raw)) {
    return raw as McpMeasurementFailureCode;
  }
  return 'unknown';
}

function sameRecord(a: McpMeasurementRecord, b: McpMeasurementRecord): boolean {
  return (
    a.serverRef === b.serverRef &&
    a.configHash === b.configHash &&
    a.transport === b.transport &&
    a.ok === b.ok &&
    a.toolCount === b.toolCount &&
    a.schemaTokenEstimate === b.schemaTokenEstimate &&
    a.tokenEstimatorVersion === b.tokenEstimatorVersion &&
    a.probedAt === b.probedAt &&
    a.failureCode === b.failureCode
  );
}

function dedupeRecords(records: readonly McpMeasurementRecord[]): McpMeasurementRecord[] {
  const out: McpMeasurementRecord[] = [];
  for (const record of records) {
    let duplicate = false;
    for (const seen of out) {
      if (sameRecord(seen, record)) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) out.push(record);
  }
  return out;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

interface ServerWork {
  server: McpServerRecord;
  usable: McpMeasurementRecord[];
  staleEstimator: boolean;
  staleConfig: boolean;
}

export interface ApplyMcpMeasurementsInput {
  servers: readonly McpServerRecord[];
  records: readonly McpMeasurementRecord[];
  assumption: number;
  measuredStartupTokens: number;
  staticMcpTokens: number;
  staticTotalStartupTokens: number;
  tokenEstimatorVersion?: string;
}

export function applyMcpMeasurements(input: ApplyMcpMeasurementsInput): McpMeasurementSummary {
  const estimatorVersion = input.tokenEstimatorVersion ?? TOKEN_ESTIMATOR_VERSION;
  const assumption = input.assumption;

  const serverByRef = new Map<string, McpServerRecord>();
  for (const server of input.servers) {
    const ref = shortHash(`mcp:${server.id}`);
    if (!serverByRef.has(ref)) serverByRef.set(ref, server);
  }

  const workByRef = new Map<string, ServerWork>();
  const ensureWork = (server: McpServerRecord, ref: string): ServerWork => {
    let work = workByRef.get(ref);
    if (!work) {
      work = { server, usable: [], staleEstimator: false, staleConfig: false };
      workByRef.set(ref, work);
    }
    return work;
  };

  let unmatchedRecords = 0;
  let staleRecords = 0;
  let ambiguousRecords = 0;
  let ignoredDisabledRecords = 0;

  for (const record of input.records) {
    const server = serverByRef.get(record.serverRef);
    if (!server) {
      unmatchedRecords += 1;
      continue;
    }
    if (!server.enabled) {
      ignoredDisabledRecords += 1;
      continue;
    }
    const work = ensureWork(server, record.serverRef);
    if (record.tokenEstimatorVersion !== estimatorVersion) {
      staleRecords += 1;
      work.staleEstimator = true;
      continue;
    }
    if (record.transport !== server.transport || record.configHash !== server.configHash) {
      staleRecords += 1;
      work.staleConfig = true;
      continue;
    }
    work.usable.push(record);
  }

  const details: McpMeasurementServerDetail[] = [];
  let enabledServers = 0;
  let measuredServers = 0;
  let probeFailedServers = 0;
  let unsupportedTransportServers = 0;
  let measuredMcpTokens = 0;

  for (const server of input.servers) {
    if (!server.enabled) continue;
    enabledServers += 1;
    const ref = shortHash(`mcp:${server.id}`);
    const work = ensureWork(server, ref);
    const staticTokens = assumption;
    let source: McpMeasurementSource;
    let measuredTokens: number | undefined;
    let toolCount: number | undefined;
    let probedAt: string | undefined;
    let effectiveTokens = assumption;

    if (server.transport !== 'stdio') {
      source = 'static_unsupported_transport';
      unsupportedTransportServers += 1;
    } else {
      const usable = dedupeRecords(work.usable);
      const okRecords = usable.filter((r) => r.ok === true);
      const failedRecords = usable.filter((r) => r.ok === false);

      if (okRecords.length > 0) {
        let chosen: McpMeasurementRecord | null = null;
        if (okRecords.length === 1) {
          chosen = okRecords[0];
        } else {
          let allHaveTime = true;
          const times = new Set<number>();
          for (const r of okRecords) {
            if (r.probedAt === undefined) {
              allHaveTime = false;
              break;
            }
            const ms = parseProbedAtMs(r.probedAt);
            if (ms === null || times.has(ms)) {
              allHaveTime = false;
              break;
            }
            times.add(ms);
          }
          if (allHaveTime) {
            let newest = okRecords[0];
            let newestMs = parseProbedAtMs(newest.probedAt as string);
            for (let i = 1; i < okRecords.length; i++) {
              const ms = parseProbedAtMs(okRecords[i].probedAt as string);
              if (ms !== null && (newestMs === null || ms > newestMs)) {
                newest = okRecords[i];
                newestMs = ms;
              }
            }
            chosen = newest;
          } else {
            ambiguousRecords += 1;
            source = 'static_ambiguous_duplicate';
          }
        }
        if (chosen !== null) {
          source = 'measured';
          measuredTokens = chosen.schemaTokenEstimate;
          effectiveTokens = measuredTokens;
          toolCount = chosen.toolCount;
          if (chosen.probedAt !== undefined) probedAt = chosen.probedAt;
          measuredServers += 1;
          measuredMcpTokens += measuredTokens;
        }
      } else if (failedRecords.length > 0) {
        source = 'static_probe_failed';
        probeFailedServers += 1;
      } else if (work.staleEstimator) {
        source = 'static_stale_estimator';
      } else if (work.staleConfig) {
        source = 'static_stale_config';
      } else {
        source = 'static_no_measurement';
      }
    }

    const detail: McpMeasurementServerDetail = {
      serverRef: ref,
      displayPath: server.sourceFile,
      transport: server.transport,
      source: source!,
      staticTokens,
      effectiveTokens,
    };
    if (measuredTokens !== undefined) detail.measuredTokens = measuredTokens;
    if (toolCount !== undefined) detail.toolCount = toolCount;
    if (probedAt !== undefined) detail.probedAt = probedAt;
    details.push(detail);
  }

  details.sort((a, b) => (a.serverRef < b.serverRef ? -1 : a.serverRef > b.serverRef ? 1 : 0));

  const estimatedServers = enabledServers - measuredServers;
  const estimatedUnmeasuredMcpTokens = estimatedServers * assumption;
  const effectiveMcpTokens = measuredMcpTokens + estimatedUnmeasuredMcpTokens;
  const effectiveTotalStartupTokens = input.measuredStartupTokens + effectiveMcpTokens;
  const deltaMcpTokens = effectiveMcpTokens - input.staticMcpTokens;
  const deltaTotalStartupTokens = effectiveTotalStartupTokens - input.staticTotalStartupTokens;

  const coverage: McpMeasurementSummary['coverage'] =
    enabledServers === 0 || measuredServers === 0
      ? 'none'
      : measuredServers === enabledServers
        ? 'complete'
        : 'partial';

  return {
    schemaVersion: MCP_MEASUREMENT_SCHEMA_VERSION,
    coverage,
    enabledServers,
    measuredServers,
    estimatedServers,
    probeFailedServers,
    unsupportedTransportServers,
    staticMcpTokens: input.staticMcpTokens,
    staticTotalStartupTokens: input.staticTotalStartupTokens,
    measuredMcpTokens,
    estimatedUnmeasuredMcpTokens,
    effectiveMcpTokens,
    effectiveTotalStartupTokens,
    deltaMcpTokens,
    deltaTotalStartupTokens,
    effectivePctOf128k: round1((effectiveTotalStartupTokens / 128000) * 100),
    effectivePctOf200k: round1((effectiveTotalStartupTokens / 200000) * 100),
    effectiveCostPer1000TurnsUncachedUsd: Math.round((effectiveTotalStartupTokens * 3) / 10) / 100,
    effectiveCostPer1000TurnsCachedUsd: Math.round((effectiveTotalStartupTokens * 3) / 100) / 100,
    unmatchedRecords,
    staleRecords,
    ambiguousRecords,
    ignoredDisabledRecords,
    servers: details,
  };
}

export function mergeMcpMeasurementRecords(
  existing: readonly McpMeasurementRecord[],
  next: McpMeasurementRecord,
): McpMeasurementRecord[] {
  const merged: McpMeasurementRecord[] = [];
  for (const record of existing) {
    if (record.serverRef !== next.serverRef) merged.push(record);
  }
  merged.push(next);
  merged.sort((a, b) => (a.serverRef < b.serverRef ? -1 : a.serverRef > b.serverRef ? 1 : 0));
  return merged;
}
