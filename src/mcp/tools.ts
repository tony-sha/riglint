// MCP tool definitions & in-process runtime for riglint (zero stdout side effects)

import * as os from 'node:os';
import * as path from 'node:path';
import { auditInventory, validateMcpMeasurementRecords } from '../analyze/index.js';
import { scanRig } from '../discover/index.js';
import { formatMarkdownReport, formatSarifReport } from '../format/index.js';
import {
  collectInventoryLocaleTexts,
  detectLocaleStatsFromTexts,
  normalizeLocaleOption,
} from '../i18n/index.js';
import { renderHtmlReport } from '../render/index.js';
import { analyzeRuntimeTrace } from '../trace/analyze.js';
import { filterInventory } from '../trace/fingerprint.js';
import { redactTraceReport } from '../trace/redact.js';
import {
  MAX_MCP_MEASUREMENT_RECORDS,
  MAX_MCP_MEASUREMENT_SCHEMA_TOKENS,
  MAX_MCP_MEASUREMENT_TOOL_COUNT,
  MeasurementInputError,
  type McpMeasurementRecord,
  type RedactOptions,
  type RigInventory,
  type RigLintReport,
} from '../types/index.js';
import type { RigLintTraceReport } from '../types/runtime.js';
import { redactReport } from '../utils/index.js';
import { WriteSandbox, WriteSandboxError } from './sandbox.js';

export const MAX_TOOL_RESPONSE_BYTES = 18 * 1024; // 18 KiB compact guard
export const MAX_TRACE_TEXT_BYTES = 10_485_760; // 10 MiB (design §3.1)
export const MAX_TRACE_PHYSICAL_LINES = 100_000;

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpToolResult {
  content: McpTextContent[];
  isError?: boolean;
}

export interface RiglintMcpRuntimeOptions {
  outputDir?: string | null;
  toolVersion?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  cwd?: string;
}

export interface RiglintMcpRuntime {
  readonly sandbox: WriteSandbox;
  readonly toolVersion: string;
  readonly tools: ReadonlyArray<McpToolDefinition>;
  callTool(name: string, args?: Record<string, unknown>): McpToolResult;
}

const MCP_MEASUREMENT_RECORD_SCHEMA: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'serverRef',
    'configHash',
    'transport',
    'ok',
    'toolCount',
    'schemaTokenEstimate',
    'tokenEstimatorVersion',
  ],
  properties: {
    serverRef: { type: 'string', pattern: '^[0-9a-f]{12}$' },
    configHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    transport: { type: 'string', enum: ['stdio', 'http', 'sse', 'unknown'] },
    ok: { type: 'boolean' },
    toolCount: { type: 'integer', minimum: 0, maximum: MAX_MCP_MEASUREMENT_TOOL_COUNT },
    schemaTokenEstimate: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_MCP_MEASUREMENT_SCHEMA_TOKENS,
    },
    tokenEstimatorVersion: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[A-Za-z0-9._-]+$' },
    probedAt: {
      type: 'string',
      format: 'date-time',
      pattern:
        '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?(Z|[+-][0-9]{2}:[0-9]{2})$',
      minLength: 1,
      maxLength: 64,
    },
    failureCode: {
      type: 'string',
      enum: ['timeout', 'spawn_error', 'protocol_error', 'tool_error', 'unsupported_transport', 'unknown'],
    },
  },
});

const MCP_MEASUREMENTS_INPUT_SCHEMA: Record<string, unknown> = Object.freeze({
  type: 'array',
  maxItems: MAX_MCP_MEASUREMENT_RECORDS,
  description:
    'Optional MCP probe measurement records (opaque serverRef/configHash schemaVersion 1.0) to backfill Context Tax and scoring.',
  items: MCP_MEASUREMENT_RECORD_SCHEMA,
});

export const MCP_TOOL_DEFINITIONS: ReadonlyArray<McpToolDefinition> = Object.freeze([
  {
    name: 'riglint_audit',
    description:
      'Audit AI coding agent rigs (CLAUDE.md, AGENTS.md, Cursor, Gemini, MCP configs, SKILL.md) for Context Tax, trigger collisions, rule contradictions, dead references, and cross-agent drift. Strictly read-only and redacted.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        projectOnly: { type: 'boolean', description: 'Scan only project files, skipping global configs.' },
        globalOnly: { type: 'boolean', description: 'Scan only global agent configs.' },
        deterministic: { type: 'boolean', description: 'Omit wall-clock timestamp for reproducible output.' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
        measurements: MCP_MEASUREMENTS_INPUT_SCHEMA,
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'riglint_context_tax',
    description:
      'Measure cold-start Context Tax across global instructions, project instructions, skill metadata, and enabled MCP servers, plus ranked Diet Plan token savings.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        projectOnly: { type: 'boolean', description: 'Scan only project files.' },
        globalOnly: { type: 'boolean', description: 'Scan only global agent configs.' },
        mcpTokensPerServer: { type: 'number', description: 'Estimated tokens per enabled MCP server (default 1800).' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
        measurements: MCP_MEASUREMENTS_INPUT_SCHEMA,
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'riglint_skill_collisions',
    description:
      'Detect overlapping Skill trigger descriptions (EN + CJK), missing negative boundaries, and cross-agent skill drift matrix.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        projectOnly: { type: 'boolean', description: 'Scan only project skills.' },
        globalOnly: { type: 'boolean', description: 'Scan only global skills.' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'riglint_export_report',
    description:
      'Export a redacted audit report (html, json, md, sarif) into the configured output directory. Fail-closed (WRITE_DISABLED) unless --output-dir / RIGLINT_OUTPUT_DIR is set.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        outputPath: { type: 'string', description: 'Relative or contained output file path (.html, .json, .md, .sarif).' },
        format: {
          type: 'string',
          enum: ['html', 'json', 'md', 'sarif'],
          description: 'Report format to export.',
        },
        overwrite: { type: 'boolean', description: 'Allow overwriting an existing regular file (default false).' },
        projectOnly: { type: 'boolean', description: 'Scan only project files.' },
        globalOnly: { type: 'boolean', description: 'Scan only global agent configs.' },
        deterministic: { type: 'boolean', description: 'Omit wall-clock timestamp for reproducible output.' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
      },
      required: ['outputPath', 'format'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'riglint_runtime_trace',
    description:
      'Analyze an explicit Agent runtime trace JSONL against the static rig baseline. Read-only, redacted, and size-bounded; returns compact runtime statistics and dynamic findings.',
    inputSchema: {
      type: 'object',
      properties: {
        traceText: { type: 'string', description: 'Raw JSONL runtime trace text (UTF-8, up to 10 MiB / 100,000 lines).' },
        targetDir: { type: 'string', minLength: 1, description: 'Project directory used for the static baseline (defaults to cwd).' },
        projectOnly: { type: 'boolean', description: 'Use only project files for the baseline view.' },
        globalOnly: { type: 'boolean', description: 'Use only global agent configs for the baseline view.' },
        deterministic: { type: 'boolean', description: 'Omit wall-clock timestamp for reproducible output.' },
        lang: {
          type: 'string',
          enum: ['en', 'zh-CN', 'auto'],
          description: 'Report language (auto detects baseline content).',
        },
      },
      required: ['traceText', 'targetDir'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

function normalizePathForCheck(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function validateAuditTargetDir(rawDir: string, homeDir?: string): string {
  if (rawDir.includes('\0')) {
    throw new Error('Target directory must not contain null bytes.');
  }
  const resolved = path.resolve(rawDir);
  const norm = normalizePathForCheck(resolved);

  // Reject filesystem root
  if (norm === '' || norm === '/' || /^[a-z]:$/i.test(norm)) {
    throw new Error('Refusing to audit filesystem root directory.');
  }

  const effectiveHome = homeDir ?? os.homedir();
  if (effectiveHome) {
    const normHome = normalizePathForCheck(effectiveHome);
    const forbiddenSubdirs = ['.ssh', '.aws'];
    for (const sub of forbiddenSubdirs) {
      const forbidden = `${normHome}/${sub}`;
      if (norm === forbidden || norm.startsWith(`${forbidden}/`)) {
        throw new Error(`Refusing to audit sensitive directory: ~/${sub}`);
      }
    }
  }

  // Also reject any path ending in /.ssh or /.aws directly
  if (/(?:^|\/)\.(?:ssh|aws)(?:\/|$)/i.test(norm)) {
    throw new Error('Refusing to audit sensitive credential directory.');
  }

  return resolved;
}

function getRedactOpts(inventory: RigInventory): RedactOptions {
  const homeDirs: string[] = [];
  if (inventory.homeDir) homeDirs.push(inventory.homeDir);
  try {
    const osHome = os.homedir();
    if (osHome && !homeDirs.includes(osHome)) homeDirs.push(osHome);
  } catch {
    // ignore
  }
  let username: string | undefined;
  try {
    username = os.userInfo().username || undefined;
  } catch {
    username = undefined;
  }
  return { homeDirs, username };
}

function cloneCompactArray<T>(arr: readonly T[]): T[] {
  return [...arr];
}

export function compactToolPayload(
  payload: Record<string, unknown>,
  maxBytes: number = MAX_TOOL_RESPONSE_BYTES,
): string {
  // Trace envelopes carry top-level baseline + runtime and need a dedicated
  // totals-injection / fixed-order array truncation strategy (design v4 §7.3).
  if (isTraceEnvelope(payload)) {
    return compactTraceEnvelope(payload, maxBytes);
  }

  const serializedInitial = JSON.stringify(payload);
  if (Buffer.byteLength(serializedInitial, 'utf8') <= maxBytes) {
    return serializedInitial;
  }

  const work: Record<string, unknown> = { ...payload };
  // Normal 18 KiB compaction trims only top-level arrays. Per-server
  // mcpMeasurement.servers details stay intact unless the payload still does
  // not fit after all top-level arrays are exhausted and the fallback runs.
  const arrayKeys: Array<{ key: string; totalKey: string }> = [
    { key: 'findings', totalKey: 'totalFindings' },
    { key: 'collisions', totalKey: 'totalCollisions' },
    { key: 'driftMatrix', totalKey: 'totalDriftRows' },
    { key: 'dietPlan', totalKey: 'totalDietItems' },
  ];

  for (const { key, totalKey } of arrayKeys) {
    if (Array.isArray(work[key])) {
      const original = work[key] as unknown[];
      if (work[totalKey] === undefined) {
        work[totalKey] = original.length;
      }
      work[key] = cloneCompactArray(original);
    }
  }

  work.truncated = true;

  // Iteratively shrink the largest array BEFORE JSON.stringify until under budget
  for (let guard = 0; guard < 200; guard++) {
    const candidate = JSON.stringify(work);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return candidate;
    }
    let largestKey: string | null = null;
    let largestLen = 0;
    for (const { key } of arrayKeys) {
      const val = work[key];
      if (Array.isArray(val) && val.length > largestLen) {
        largestLen = val.length;
        largestKey = key;
      }
    }
    if (!largestKey || largestLen === 0) {
      break;
    }
    const nextLen = largestLen > 1 ? Math.floor(largestLen / 2) : 0;
    const arr = work[largestKey] as unknown[];
    work[largestKey] = arr.slice(0, nextLen);
  }

  // Final guaranteed-valid JSON fallback if metadata alone was oversized
  const fallback: Record<string, unknown> = {
    truncated: true,
    note: 'Response compacted to stay under 18 KiB limit.',
  };
  if (work.totalFindings !== undefined) fallback.totalFindings = work.totalFindings;
  if (work.totalCollisions !== undefined) fallback.totalCollisions = work.totalCollisions;
  if (work.totalDriftRows !== undefined) fallback.totalDriftRows = work.totalDriftRows;
  if (work.score !== undefined) fallback.score = work.score;
  if (work.summary !== undefined) fallback.summary = work.summary;
  if (work.contextTax !== undefined) fallback.contextTax = compactContextTaxFallback(work.contextTax);
  if (work.scanMeta !== undefined) fallback.scanMeta = work.scanMeta;
  for (const key of [
    'incompleteScan',
    'scoreLowerBound',
    'scoreIncomplete',
    'uniqueSkillsLowerBound',
    'uniqueSkillsIncomplete',
  ]) {
    if (work[key] !== undefined) fallback[key] = work[key];
  }
  const fullFallback = JSON.stringify(fallback);
  if (Buffer.byteLength(fullFallback, 'utf8') <= maxBytes) {
    return fullFallback;
  }

  // Measurement-aware minimal fallback: preserve static/effective score markers,
  // effective Context Tax values, coverage/counts and static baseline even when
  // the caller's byte budget is tiny (e.g. 300 B). When the scan is truncated,
  // lower-bound markers take priority over lower-priority measurement fields so
  // an incomplete scan is never presented as complete.
  const tiny = buildTinyMeasurementFallback(work, maxBytes);
  if (tiny !== null) return tiny;
  return fullFallback;
}

const SCAN_MARKER_KEYS = [
  'incompleteScan',
  'scoreLowerBound',
  'scoreIncomplete',
  'uniqueSkillsLowerBound',
  'uniqueSkillsIncomplete',
] as const;

function compactContextTaxFallback(value: unknown): unknown {
  const tax = asRecord(value);
  if (tax === null) return value;
  const measurement = asRecord(tax.mcpMeasurement);
  if (measurement === null) return value;
  const trimmed: Record<string, unknown> = {};
  for (const key of Object.keys(measurement)) {
    if (key === 'servers') continue;
    trimmed[key] = measurement[key];
  }
  trimmed.servers = [];
  return { ...tax, mcpMeasurement: trimmed };
}

function buildTinyMeasurementFallback(
  work: Record<string, unknown>,
  maxBytes: number,
): string | null {
  const score = asRecord(work.score);
  const tax = asRecord(work.contextTax);
  const measurement = tax === null ? null : asRecord(tax.mcpMeasurement);
  if (score === null || tax === null || measurement === null) return null;

  const pick = (record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (record[key] !== undefined) out[key] = record[key];
    }
    return out;
  };
  const measurementPriority = [
    'coverage',
    'enabledServers',
    'measuredServers',
    'staticMcpTokens',
    'staticTotalStartupTokens',
    'estimatedServers',
    'probeFailedServers',
    'unsupportedTransportServers',
  ];
  const markers: Record<string, unknown> = {};
  for (const key of SCAN_MARKER_KEYS) {
    if (work[key] !== undefined) markers[key] = work[key];
  }
  const scanMeta = asRecord(work.scanMeta);
  const scanIncomplete =
    scanMeta?.scanTruncated === true ||
    score.lowerBound === true ||
    score.incomplete === true ||
    markers.incompleteScan === true ||
    markers.scoreLowerBound === true ||
    markers.scoreIncomplete === true;
  const markerVariants: Record<string, unknown>[] = [];
  if (scanIncomplete) {
    if (markers.incompleteScan === undefined) markers.incompleteScan = true;
    if (markers.scoreLowerBound === undefined) markers.scoreLowerBound = true;
    markerVariants.push({ ...markers });
    const core: Record<string, unknown> = {
      incompleteScan: markers.incompleteScan,
      scoreLowerBound: markers.scoreLowerBound,
    };
    if (markers.scoreIncomplete !== undefined) core.scoreIncomplete = markers.scoreIncomplete;
    markerVariants.push(core);
    markerVariants.push({
      incompleteScan: markers.incompleteScan,
      scoreLowerBound: markers.scoreLowerBound,
    });
  } else {
    markerVariants.push({});
  }
  // Progressive trimming keeps every required marker while adapting to the
  // caller's budget and larger numeric values.
  const scoreVariants = [
    pick(score, ['total', 'grade', 'staticTotal', 'staticGrade']),
    pick(score, ['staticTotal', 'staticGrade']),
  ];
  const minMeasurementFields = scanIncomplete ? 1 : 2;
  for (const markerPart of markerVariants) {
    for (const scorePart of scoreVariants) {
      for (let count = measurementPriority.length; count >= minMeasurementFields; count--) {
        const candidate: Record<string, unknown> = {
          truncated: true,
          ...markerPart,
          score: scorePart,
          contextTax: {
            effectiveMcpTokens: tax.effectiveMcpTokens,
            effectiveTotalStartupTokens: tax.effectiveTotalStartupTokens,
            mcpMeasurement: pick(measurement, measurementPriority.slice(0, count)),
          },
        };
        const serialized = JSON.stringify(candidate);
        if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Trace-envelope compaction (design v4 §7.3)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asFiniteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isTraceEnvelope(payload: Record<string, unknown>): boolean {
  return asRecord(payload.baseline) !== null && asRecord(payload.runtime) !== null;
}

/** Count physical lines per design §3.1: split on 0x0A and drop the empty
 *  trailing segment produced by a final newline. Empty lines still count. */
export function countPhysicalTraceLines(text: string): number {
  const parts = text.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts.length;
}

export function computeTraceTotals(runtime: Record<string, unknown>): Record<string, number> {
  const eventCounts = asRecord(runtime.eventCounts);
  const droppedEvents = asRecord(runtime.droppedEvents);
  const skillActivations = asArray(runtime.skillActivations);
  let totalSkillActivations = 0;
  for (const entry of skillActivations) {
    const rec = asRecord(entry);
    if (rec) totalSkillActivations += asFiniteNumber(rec.activations);
  }
  return {
    totalSessions: asArray(runtime.sessions).length,
    totalEvents: asFiniteNumber(eventCounts?.total),
    totalSkillActivations,
    totalMcpServers: asArray(runtime.mcpStats).length,
    totalUnknownRefs: asArray(runtime.unknownReferences).length,
    totalDroppedEvents: asFiniteNumber(droppedEvents?.total),
  };
}

// Fixed truncation order (design §7.3). Earlier arrays are drained first.
const TRACE_ARRAY_ORDER: ReadonlyArray<{ container: 'baseline' | 'runtime'; key: string }> = [
  { container: 'baseline', key: 'findings' },
  { container: 'baseline', key: 'collisions' },
  { container: 'baseline', key: 'driftMatrix' },
  { container: 'baseline', key: 'dietPlan' },
  { container: 'runtime', key: 'findings' },
  { container: 'runtime', key: 'sessions' },
  { container: 'runtime', key: 'mcpStats' },
  { container: 'runtime', key: 'skillActivations' },
  { container: 'runtime', key: 'tokenComparison' },
  { container: 'runtime', key: 'unknownReferences' },
];

function compactTraceEnvelope(
  payload: Record<string, unknown>,
  maxBytes: number,
): string {
  const baselineSrc = asRecord(payload.baseline) ?? {};
  const runtimeSrc = asRecord(payload.runtime) ?? {};
  const totals = computeTraceTotals(runtimeSrc);

  // Shallow-clone the two containers so truncation never mutates the input.
  const baseline: Record<string, unknown> = { ...baselineSrc };
  const runtime: Record<string, unknown> = { ...runtimeSrc };
  runtime.totals = totals;
  // The transport envelope carries the compaction marker; the field is part of
  // the frozen RigRuntimeReport type and is required by the Pi/MCP contract.
  runtime.compacted = true;

  const work: Record<string, unknown> = { ...payload, baseline, runtime };

  const serialized = JSON.stringify(work);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return serialized;
  }

  // Shrink the first non-empty array in the fixed order, keeping its head.
  for (let guard = 0; guard < 5000; guard += 1) {
    const candidate = JSON.stringify(work);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return candidate;
    }
    let target: { container: 'baseline' | 'runtime'; key: string } | null = null;
    for (const spec of TRACE_ARRAY_ORDER) {
      const container = spec.container === 'baseline' ? baseline : runtime;
      const value = container[spec.key];
      if (Array.isArray(value) && value.length > 0) {
        target = spec;
        break;
      }
    }
    if (!target) {
      break; // every ordered array is empty; fall through to fixed fallback
    }
    const container = target.container === 'baseline' ? baseline : runtime;
    const arr = container[target.key] as unknown[];
    const nextLength = arr.length > 1 ? Math.floor(arr.length / 2) : 0;
    container[target.key] = arr.slice(0, nextLength);
  }

  // Fixed guaranteed-small fallback (design §7.3).
  const fallbackBaseline = {
    summary: baseline.summary,
    score: baseline.score,
    scanMeta: baseline.scanMeta,
  };
  const fallbackRuntime = {
    traceMeta: runtime.traceMeta,
    eventCounts: runtime.eventCounts,
    coverage: runtime.coverage,
    droppedEvents: runtime.droppedEvents,
    totals,
    compacted: true,
  };
  const fallback: Record<string, unknown> = {
    schemaVersion: payload.schemaVersion,
    toolVersion: payload.toolVersion,
    redacted: payload.redacted,
    truncated: true,
    baseline: fallbackBaseline,
    runtime: fallbackRuntime,
  };
  for (const key of [
    'incompleteScan',
    'scoreLowerBound',
    'scoreIncomplete',
    'uniqueSkillsLowerBound',
    'uniqueSkillsIncomplete',
  ]) {
    if (payload[key] !== undefined) fallback[key] = payload[key];
  }
  return JSON.stringify(fallback);
}

function errorResult(message: string): McpToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

class TraceToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'TraceToolError';
    this.code = code;
  }
}

const TRACE_ALLOWED_KEYS = new Set([
  'traceText',
  'targetDir',
  'projectOnly',
  'globalOnly',
  'deterministic',
  'lang',
]);

function resolveTraceLocale(
  lang: 'en' | 'zh-CN' | 'auto',
  inventory: RigInventory,
): 'en' | 'zh-CN' {
  if (lang === 'en' || lang === 'zh-CN') {
    return lang;
  }
  // MCP never consults process locale/env; detect from baseline text only.
  const stats = detectLocaleStatsFromTexts(collectInventoryLocaleTexts(inventory));
  return stats.cjkChars > 0 ? 'zh-CN' : 'en';
}

function validateTraceArguments(rawArgs: Record<string, unknown>): {
  traceText: string;
  targetDir: string;
  projectOnly: boolean;
  globalOnly: boolean;
  deterministic: boolean;
  lang: 'en' | 'zh-CN' | 'auto';
} {
  for (const key of Object.keys(rawArgs)) {
    if (!TRACE_ALLOWED_KEYS.has(key)) {
      throw new TraceToolError('INVALID_ARGUMENTS', 'Invalid arguments for riglint_runtime_trace.');
    }
  }

  if (typeof rawArgs.traceText !== 'string') {
    throw new TraceToolError('INVALID_ARGUMENTS', 'traceText must be a string.');
  }
  const traceText = rawArgs.traceText;

  if (typeof rawArgs.targetDir !== 'string' || rawArgs.targetDir.trim() === '') {
    throw new TraceToolError('INVALID_ARGUMENTS', 'targetDir must be a non-empty string.');
  }
  const targetDir = rawArgs.targetDir;

  const projectOnly = rawArgs.projectOnly === undefined ? false : rawArgs.projectOnly;
  const globalOnly = rawArgs.globalOnly === undefined ? false : rawArgs.globalOnly;
  if (typeof projectOnly !== 'boolean' || typeof globalOnly !== 'boolean') {
    throw new TraceToolError('INVALID_ARGUMENTS', 'projectOnly and globalOnly must be booleans.');
  }
  if (projectOnly && globalOnly) {
    throw new TraceToolError('INVALID_ARGUMENTS', 'Cannot combine projectOnly and globalOnly.');
  }

  const deterministic = rawArgs.deterministic === undefined ? false : rawArgs.deterministic;
  if (typeof deterministic !== 'boolean') {
    throw new TraceToolError('INVALID_ARGUMENTS', 'deterministic must be a boolean.');
  }

  let lang: 'en' | 'zh-CN' | 'auto' = 'auto';
  if (rawArgs.lang !== undefined) {
    if (rawArgs.lang !== 'en' && rawArgs.lang !== 'zh-CN' && rawArgs.lang !== 'auto') {
      throw new TraceToolError('INVALID_ARGUMENTS', 'lang must be one of "en", "zh-CN", or "auto".');
    }
    lang = rawArgs.lang;
  }

  // Size budgets (design §3.1): inclusive boundaries; only excess rejects.
  if (Buffer.byteLength(traceText, 'utf8') > MAX_TRACE_TEXT_BYTES) {
    throw new TraceToolError('TRACE_TOO_LARGE', 'Trace text exceeds the maximum size.');
  }
  if (countPhysicalTraceLines(traceText) > MAX_TRACE_PHYSICAL_LINES) {
    throw new TraceToolError('TRACE_LINE_LIMIT', 'Trace text exceeds the maximum line count.');
  }

  return { traceText, targetDir, projectOnly, globalOnly, deterministic, lang };
}

function okJsonResult(payload: Record<string, unknown>): McpToolResult {
  return {
    content: [{ type: 'text', text: compactToolPayload(payload) }],
  };
}

export function createRiglintMcpRuntime(options?: RiglintMcpRuntimeOptions): RiglintMcpRuntime {
  const sandbox = new WriteSandbox(options?.outputDir ?? null);
  const toolVersion = options?.toolVersion ?? '0.2.0';
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();

  function runAudit(args: Record<string, unknown>): {
    inventory: RigInventory;
    report: RigLintReport;
  } {
    let mcpMeasurements: McpMeasurementRecord[] | undefined;
    if (args.measurements !== undefined) {
      mcpMeasurements = validateMcpMeasurementRecords(args.measurements);
    }
    const projectOnly = args.projectOnly === true;
    const globalOnly = args.globalOnly === true;
    if (projectOnly && globalOnly) {
      throw new Error('Cannot combine projectOnly and globalOnly.');
    }
    const includeProject = !globalOnly;
    const includeGlobal = !projectOnly;
    const rawTarget = typeof args.targetDir === 'string' && args.targetDir.trim() !== ''
      ? path.resolve(cwd, args.targetDir)
      : cwd;
    const resolvedTarget = includeProject
      ? validateAuditTargetDir(rawTarget, options?.homeDir)
      : null;

    const inventory = scanRig({
      projectRoot: resolvedTarget,
      includeProject,
      includeGlobal,
      homeDir: options?.homeDir,
      env,
    });
    const mcpTokensPerServer =
      typeof args.mcpTokensPerServer === 'number' && Number.isFinite(args.mcpTokensPerServer) && args.mcpTokensPerServer >= 0
        ? args.mcpTokensPerServer
        : undefined;
    // MCP & Pi NEVER consult process.env.RIGLINT_LANG / LC_ALL / LANG (design-v2 §1.3).
    let langOption: 'auto' | 'en' | 'zh-CN' = 'auto';
    if (args.lang !== undefined) {
      if (typeof args.lang !== 'string') {
        throw new Error('Invalid lang parameter: expected string ("auto", "en", "zh-CN", or "zh").');
      }
      langOption = normalizeLocaleOption(args.lang);
    }
    const rawReport = auditInventory(inventory, {
      lang: langOption,
      generatedAt: args.deterministic === true ? null : new Date().toISOString(),
      toolVersion,
      mcpTokensPerServer,
      ...(mcpMeasurements !== undefined ? { mcpMeasurements } : {}),
    });
    const report = redactReport(rawReport, getRedactOpts(inventory));
    return { inventory, report };
  }

  function runRuntimeTrace(rawArgs: Record<string, unknown>): RigLintTraceReport {
    const validated = validateTraceArguments(rawArgs);

    let resolvedTarget: string;
    try {
      const rawTarget = path.resolve(cwd, validated.targetDir);
      resolvedTarget = validateAuditTargetDir(rawTarget, options?.homeDir);
    } catch {
      throw new TraceToolError('TARGET_INVALID', 'Target directory is not allowed or invalid.');
    }

    let fullInventory: RigInventory;
    let baselineInventory: RigInventory;
    try {
      // One full scan; the project/global view is produced by filterInventory.
      fullInventory = scanRig({
        projectRoot: resolvedTarget,
        includeProject: true,
        includeGlobal: true,
        homeDir: options?.homeDir,
        env,
      });
      baselineInventory = filterInventory(fullInventory, {
        projectOnly: validated.projectOnly,
        globalOnly: validated.globalOnly,
      });
    } catch {
      throw new TraceToolError('SCAN_FAILED', 'Failed to scan the target directory.');
    }

    const locale = resolveTraceLocale(validated.lang, baselineInventory);
    let baseline: RigLintReport;
    let rawTraceReport: RigLintTraceReport;
    try {
      baseline = auditInventory(baselineInventory, {
        lang: locale,
        generatedAt: validated.deterministic ? null : new Date().toISOString(),
        toolVersion,
      });
      rawTraceReport = analyzeRuntimeTrace({
        traceText: validated.traceText,
        baseline,
        baselineInventory,
        fullInventory,
        locale,
      });
    } catch {
      throw new TraceToolError('SCAN_FAILED', 'Failed to analyze the runtime trace.');
    }

    try {
      return redactTraceReport(rawTraceReport, getRedactOpts(baselineInventory));
    } catch {
      throw new TraceToolError('SCAN_FAILED', 'Failed to redact the runtime trace report.');
    }
  }

  return {
    sandbox,
    toolVersion,
    tools: MCP_TOOL_DEFINITIONS,
    callTool(name: string, rawArgs?: Record<string, unknown>): McpToolResult {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        switch (name) {
          case 'riglint_audit': {
            const { report } = runAudit(args);
            const scanTruncated = report.scanMeta.scanTruncated === true;
            return okJsonResult({
              schemaVersion: report.schemaVersion,
              toolVersion: report.toolVersion,
              redacted: report.redacted,
              locale: report.locale,
              mode: report.mode,
              summary: report.summary,
              score: report.score,
              contextTax: report.contextTax,
              findings: report.findings,
              collisions: report.collisions,
              driftMatrix: report.driftMatrix,
              dietPlan: report.dietPlan,
              scanMeta: report.scanMeta,
              ...(scanTruncated
                ? {
                    incompleteScan: true,
                    scoreLowerBound: true,
                    scoreIncomplete: true,
                    uniqueSkillsLowerBound: true,
                    uniqueSkillsIncomplete: true,
                  }
                : {}),
            });
          }

          case 'riglint_context_tax': {
            const { report } = runAudit(args);
            const taxFindings = report.findings.filter((f) => f.pillar === 'context-budget');
            const scanTruncated = report.scanMeta.scanTruncated === true;
            return okJsonResult({
              redacted: report.redacted,
              locale: report.locale,
              score: report.score.pillars['context-budget'],
              overallScore: report.score,
              contextTax: report.contextTax,
              findings: taxFindings,
              dietPlan: report.dietPlan,
              scanMeta: report.scanMeta,
              ...(scanTruncated
                ? {
                    incompleteScan: true,
                    scoreLowerBound: true,
                    scoreIncomplete: true,
                  }
                : {}),
            });
          }

          case 'riglint_skill_collisions': {
            const { report } = runAudit(args);
            const triggerFindings = report.findings.filter(
              (f) => f.pillar === 'trigger-clarity' || f.ruleId.startsWith('RL-DRF-'),
            );
            const scanTruncated = report.scanMeta.scanTruncated === true;
            return okJsonResult({
              redacted: report.redacted,
              locale: report.locale,
              skills: report.summary.skills,
              uniqueSkills: report.summary.uniqueSkills,
              score: report.score,
              collisions: report.collisions,
              driftMatrix: report.driftMatrix,
              findings: triggerFindings,
              scanMeta: report.scanMeta,
              ...(scanTruncated
                ? {
                    incompleteScan: true,
                    scoreLowerBound: true,
                    scoreIncomplete: true,
                    uniqueSkillsLowerBound: true,
                    uniqueSkillsIncomplete: true,
                  }
                : {}),
            });
          }

          case 'riglint_export_report': {
            const outputPath = typeof args.outputPath === 'string' ? args.outputPath : '';
            const format = typeof args.format === 'string' ? args.format.toLowerCase() : '';
            const overwrite = args.overwrite === true;

            if (!sandbox.enabled) {
              throw new WriteSandboxError(
                'WRITE_DISABLED',
                'WRITE_DISABLED: Disk writes are disabled. Configure --output-dir or RIGLINT_OUTPUT_DIR to enable exports.',
              );
            }
            if (!['html', 'json', 'md', 'sarif'].includes(format)) {
              throw new Error(`Invalid format "${format}". Expected one of: html, json, md, sarif.`);
            }
            const { report } = runAudit(args);
            let content: string;
            if (format === 'html') {
              content = renderHtmlReport(report, {
                lang: report.locale,
                generatedAt: report.generatedAt,
                redact: false,
              });
            } else if (format === 'json') {
              content = `${JSON.stringify(report, null, 2)}\n`;
            } else if (format === 'md') {
              content = `${formatMarkdownReport(report, { lang: report.locale, redact: false })}\n`;
            } else {
              content = `${formatSarifReport(report, { lang: report.locale, redact: false })}\n`;
            }
            const result = sandbox.write(outputPath, content, { overwrite });
            return okJsonResult({
              ok: true,
              format,
              path: result.path,
              bytesWritten: result.bytesWritten,
              overwritten: result.overwritten,
              redacted: true,
            });
          }

          case 'riglint_runtime_trace': {
            const traceReport = runRuntimeTrace(args);
            return okJsonResult(traceReport as unknown as Record<string, unknown>);
          }

          default:
            return errorResult(`Unknown tool: ${name}`);
        }
      } catch (err) {
        if (err instanceof MeasurementInputError) {
          return errorResult(`${err.code}: ${err.message}`);
        }
        if (err instanceof TraceToolError) {
          return errorResult(`${err.code}: ${err.message}`);
        }
        if (err instanceof WriteSandboxError) {
          return errorResult(`${err.code}: ${err.message}`);
        }
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
