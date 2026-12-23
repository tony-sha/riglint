// Strict, zero-dependency JSONL trace parser (browser-safe ES2022)

import type { AgentId } from '../types/inventory.js';
import type {
  DroppedEventCounts,
  EventCounts,
  ParsedDiagnostic,
  ParsedSessionSummary,
  ParsedTrace,
  ParsedTraceMeta,
  RigRuntimeEvent,
  SessionEndStatus,
  TraceDropReason,
} from '../types/runtime.js';
import { shortHash } from '../utils/hash.js';
import { TOKEN_ESTIMATOR_VERSION } from '../utils/tokens.js';

const MAX_LINE_BYTES = 4096;
const MAX_STRING_CODE_POINTS = 256;
const MAX_FIELDS = 16;
const MAX_SESSION_EVENTS = 10_000;
const MAX_GLOBAL_EVENTS = 50_000;
const MAX_TOKENS = 1_000_000;
const MAX_DURATION_MS = 600_000;

type EventKind =
  | 'session_start'
  | 'instruction_loaded'
  | 'skill_activated'
  | 'mcp_started'
  | 'mcp_called'
  | 'session_end';

type FailureCode = 'timeout' | 'spawn_error' | 'protocol_error' | 'tool_error' | 'unknown';
type InstructionTier = 'always-loaded' | 'conditional' | 'on-demand';
type ActivationMode = 'startup' | 'trigger' | 'explicit';

const DROP_REASONS: readonly TraceDropReason[] = [
  'invalid_json',
  'unsupported_schema',
  'unknown_kind',
  'unknown_field',
  'invalid_field',
  'too_many_fields',
  'too_deep',
  'line_too_long',
  'string_too_long',
  'duplicate_event_id',
  'orphan_event',
  'duplicate_session_start',
  'duplicate_session_end',
  'post_end_event',
  'sequence_gap',
  'sequence_regression',
  'session_event_limit',
];

// Exhaustive at compile time; mirrors ALL_AGENT_IDS without importing node:* modules.
const AGENT_ID_FLAGS: Record<AgentId, true> = {
  agents: true,
  claude: true,
  codex: true,
  copilot: true,
  cursor: true,
  gemini: true,
  opencode: true,
  pi: true,
  windsurf: true,
};
const AGENT_IDS: ReadonlySet<string> = new Set(Object.keys(AGENT_ID_FLAGS));

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HEX12_RE = /^[0-9a-f]{12}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const ESTIMATOR_VERSION_RE = /^[A-Za-z0-9._-]{1,32}$/;

const COMMON_KEYS: readonly string[] = [
  'schemaVersion',
  'kind',
  'eventId',
  'sessionId',
  'turnId',
  'sequence',
  'timestampMs',
];

const KIND_EXTRA_KEYS: Record<EventKind, readonly string[]> = {
  session_start: ['agent', 'baselineFingerprint', 'tokenEstimatorVersion', 'runtimeStartupTokens'],
  instruction_loaded: ['instructionId', 'tier', 'tokens'],
  skill_activated: ['skillId', 'activationMode'],
  mcp_started: ['mcpServerId', 'ok', 'durationMs', 'failureCode'],
  mcp_called: ['mcpServerId', 'ok', 'durationMs', 'failureCode'],
  session_end: ['status'],
};

const ALLOWED_KEYS: Record<EventKind, ReadonlySet<string>> = {
  session_start: new Set([...COMMON_KEYS, ...KIND_EXTRA_KEYS.session_start]),
  instruction_loaded: new Set([...COMMON_KEYS, ...KIND_EXTRA_KEYS.instruction_loaded]),
  skill_activated: new Set([...COMMON_KEYS, ...KIND_EXTRA_KEYS.skill_activated]),
  mcp_started: new Set([...COMMON_KEYS, ...KIND_EXTRA_KEYS.mcp_started]),
  mcp_called: new Set([...COMMON_KEYS, ...KIND_EXTRA_KEYS.mcp_called]),
  session_end: new Set([...COMMON_KEYS, ...KIND_EXTRA_KEYS.session_end]),
};

const FAILURE_CODES: ReadonlySet<string> = new Set<FailureCode>([
  'timeout',
  'spawn_error',
  'protocol_error',
  'tool_error',
  'unknown',
]);

const INSTRUCTION_TIERS: ReadonlySet<string> = new Set<InstructionTier>([
  'always-loaded',
  'conditional',
  'on-demand',
]);

const ACTIVATION_MODES: ReadonlySet<string> = new Set<ActivationMode>([
  'startup',
  'trigger',
  'explicit',
]);

const SESSION_END_STATUSES: ReadonlySet<string> = new Set<SessionEndStatus>(['ok', 'error', 'aborted']);

function isEventKind(value: string): value is EventKind {
  return Object.prototype.hasOwnProperty.call(ALLOWED_KEYS, value);
}

// Equivalent to TextEncoder UTF-8 byte length without depending on DOM/Node globals.
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3; // lone surrogate encodes as U+FFFD
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0d) return false;
  }
  return true;
}

function compareCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Strict JSON parser (rejects duplicate keys, trailing content, bad escapes)
// ---------------------------------------------------------------------------

type JValue =
  | { readonly t: 'string'; readonly v: string }
  | { readonly t: 'number'; readonly raw: string }
  | { readonly t: 'boolean'; readonly v: boolean }
  | { readonly t: 'null' }
  | { readonly t: 'array'; readonly items: JValue[] }
  | { readonly t: 'object'; readonly entries: Map<string, JValue> };

const PARSE_FAIL = Symbol('riglint-trace-json-parse-fail');

function parseStrictJsonObject(text: string): Map<string, JValue> | null {
  const len = text.length;
  let pos = 0;

  function fail(): never {
    throw PARSE_FAIL;
  }

  function skipWs(): void {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  }

  function parseString(): string {
    // Caller guarantees text.charCodeAt(pos) === 0x22
    pos++;
    let out = '';
    while (pos < len) {
      const c = text.charCodeAt(pos);
      pos++;
      if (c === 0x22) return out;
      if (c < 0x20) fail();
      if (c === 0x5c) {
        if (pos >= len) fail();
        const e = text.charCodeAt(pos);
        pos++;
        if (e === 0x22) out += '"';
        else if (e === 0x5c) out += '\\';
        else if (e === 0x2f) out += '/';
        else if (e === 0x62) out += '\b';
        else if (e === 0x66) out += '\f';
        else if (e === 0x6e) out += '\n';
        else if (e === 0x72) out += '\r';
        else if (e === 0x74) out += '\t';
        else if (e === 0x75) {
          if (pos + 4 > len) fail();
          let code = 0;
          for (let i = 0; i < 4; i++) {
            const h = text.charCodeAt(pos + i);
            let digit: number;
            if (h >= 0x30 && h <= 0x39) digit = h - 0x30;
            else if (h >= 0x41 && h <= 0x46) digit = h - 0x41 + 10;
            else if (h >= 0x61 && h <= 0x66) digit = h - 0x61 + 10;
            else fail();
            code = (code << 4) | digit;
          }
          pos += 4;
          out += String.fromCharCode(code);
        } else {
          fail();
        }
      } else {
        out += text[pos - 1];
      }
    }
    fail();
  }

  function parseNumber(): JValue {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) fail();
    const first = text.charCodeAt(pos);
    if (first === 0x30) {
      pos++;
      if (pos < len) {
        const next = text.charCodeAt(pos);
        if (next >= 0x30 && next <= 0x39) fail();
      }
    } else if (first >= 0x31 && first <= 0x39) {
      pos++;
      while (pos < len) {
        const c = text.charCodeAt(pos);
        if (c >= 0x30 && c <= 0x39) pos++;
        else break;
      }
    } else {
      fail();
    }

    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++;
      let digits = 0;
      while (pos < len) {
        const c = text.charCodeAt(pos);
        if (c >= 0x30 && c <= 0x39) {
          pos++;
          digits++;
        } else break;
      }
      if (digits === 0) fail();
    }

    if (pos < len) {
      const e = text.charCodeAt(pos);
      if (e === 0x65 || e === 0x45) {
        pos++;
        if (pos < len) {
          const sign = text.charCodeAt(pos);
          if (sign === 0x2b || sign === 0x2d) pos++;
        }
        let digits = 0;
        while (pos < len) {
          const c = text.charCodeAt(pos);
          if (c >= 0x30 && c <= 0x39) {
            pos++;
            digits++;
          } else break;
        }
        if (digits === 0) fail();
      }
    }

    return { t: 'number', raw: text.slice(start, pos) };
  }

  function parseArray(): JValue[] {
    pos++; // '['
    const items: JValue[] = [];
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x5d) {
      pos++;
      return items;
    }
    while (true) {
      items.push(parseValue());
      skipWs();
      if (pos >= len) fail();
      const c = text.charCodeAt(pos);
      if (c === 0x2c) {
        pos++;
        continue;
      }
      if (c === 0x5d) {
        pos++;
        return items;
      }
      fail();
    }
  }

  function parseObject(): Map<string, JValue> {
    pos++; // '{'
    const entries = new Map<string, JValue>();
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
      return entries;
    }
    while (true) {
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x22) fail();
      const key = parseString();
      if (entries.has(key)) fail();
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x3a) fail();
      pos++;
      const value = parseValue();
      entries.set(key, value);
      skipWs();
      if (pos >= len) fail();
      const c = text.charCodeAt(pos);
      if (c === 0x2c) {
        pos++;
        continue;
      }
      if (c === 0x7d) {
        pos++;
        return entries;
      }
      fail();
    }
  }

  function parseValue(): JValue {
    skipWs();
    if (pos >= len) fail();
    const c = text.charCodeAt(pos);
    if (c === 0x7b) return { t: 'object', entries: parseObject() };
    if (c === 0x5b) return { t: 'array', items: parseArray() };
    if (c === 0x22) return { t: 'string', v: parseString() };
    if (c === 0x74) {
      if (text.startsWith('true', pos)) {
        pos += 4;
        return { t: 'boolean', v: true };
      }
      fail();
    }
    if (c === 0x66) {
      if (text.startsWith('false', pos)) {
        pos += 5;
        return { t: 'boolean', v: false };
      }
      fail();
    }
    if (c === 0x6e) {
      if (text.startsWith('null', pos)) {
        pos += 4;
        return { t: 'null' };
      }
      fail();
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return parseNumber();
    fail();
  }

  try {
    skipWs();
    if (pos >= len || text.charCodeAt(pos) !== 0x7b) return null;
    const entries = parseObject();
    skipWs();
    if (pos !== len) return null;
    return entries;
  } catch (err) {
    if (err === PARSE_FAIL) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Field validation
// ---------------------------------------------------------------------------

// Returns the numeric value only for canonical decimal integer literals that
// are non-negative safe integers: `0` or `[1-9][0-9]*`.
function parseCanonicalNonNegativeInteger(value: JValue | undefined): number | null {
  if (!value || value.t !== 'number') return null;
  const raw = value.raw;
  if (raw !== '0') {
    if (raw.length === 0) return null;
    const first = raw.charCodeAt(0);
    if (first < 0x31 || first > 0x39) return null;
    for (let i = 1; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      if (c < 0x30 || c > 0x39) return null;
    }
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) return null;
  if (num < 0) return null;
  return num;
}

function readString(entries: Map<string, JValue>, key: string): string | null {
  const value = entries.get(key);
  return value && value.t === 'string' ? value.v : null;
}

function validateAndBuildEvent(
  entries: Map<string, JValue>,
  kind: EventKind
): RigRuntimeEvent | null {
  const eventId = readString(entries, 'eventId');
  if (eventId === null || !ID_RE.test(eventId)) return null;

  const sessionId = readString(entries, 'sessionId');
  if (sessionId === null || !ID_RE.test(sessionId)) return null;

  const sequence = parseCanonicalNonNegativeInteger(entries.get('sequence'));
  if (sequence === null) return null;

  let turnId: string | undefined;
  if (entries.has('turnId')) {
    const value = readString(entries, 'turnId');
    if (value === null || !ID_RE.test(value)) return null;
    turnId = value;
  }

  if (entries.has('timestampMs')) {
    const timestamp = parseCanonicalNonNegativeInteger(entries.get('timestampMs'));
    if (timestamp === null) return null;
  }

  const base = {
    schemaVersion: 1 as const,
    eventId,
    sessionId,
    ...(turnId !== undefined ? { turnId } : {}),
    sequence,
  };

  switch (kind) {
    case 'session_start': {
      const agent = readString(entries, 'agent');
      if (agent === null || !AGENT_IDS.has(agent)) return null;
      const baselineFingerprint = readString(entries, 'baselineFingerprint');
      if (baselineFingerprint === null || !FINGERPRINT_RE.test(baselineFingerprint)) return null;
      const tokenEstimatorVersion = readString(entries, 'tokenEstimatorVersion');
      if (tokenEstimatorVersion === null || !ESTIMATOR_VERSION_RE.test(tokenEstimatorVersion)) {
        return null;
      }
      let runtimeStartupTokens: number | undefined;
      if (entries.has('runtimeStartupTokens')) {
        const tokens = parseCanonicalNonNegativeInteger(entries.get('runtimeStartupTokens'));
        if (tokens === null || tokens > MAX_TOKENS) return null;
        runtimeStartupTokens = tokens;
      }
      return {
        ...base,
        kind: 'session_start',
        agent: agent as AgentId,
        baselineFingerprint,
        tokenEstimatorVersion,
        ...(runtimeStartupTokens !== undefined ? { runtimeStartupTokens } : {}),
      };
    }
    case 'instruction_loaded': {
      const instructionId = readString(entries, 'instructionId');
      if (instructionId === null || !HEX12_RE.test(instructionId)) return null;
      const tier = readString(entries, 'tier');
      if (tier === null || !INSTRUCTION_TIERS.has(tier)) return null;
      const tokens = parseCanonicalNonNegativeInteger(entries.get('tokens'));
      if (tokens === null || tokens > MAX_TOKENS) return null;
      return {
        ...base,
        kind: 'instruction_loaded',
        instructionId,
        tier: tier as InstructionTier,
        tokens,
      };
    }
    case 'skill_activated': {
      const skillId = readString(entries, 'skillId');
      if (skillId === null || !HEX12_RE.test(skillId)) return null;
      const activationMode = readString(entries, 'activationMode');
      if (activationMode === null || !ACTIVATION_MODES.has(activationMode)) return null;
      return {
        ...base,
        kind: 'skill_activated',
        skillId,
        activationMode: activationMode as ActivationMode,
      };
    }
    case 'mcp_started': {
      const payload = validateMcpFields(entries);
      if (payload === null) return null;
      return { ...base, kind: 'mcp_started', ...payload };
    }
    case 'mcp_called': {
      const payload = validateMcpFields(entries);
      if (payload === null) return null;
      return { ...base, kind: 'mcp_called', ...payload };
    }
    case 'session_end': {
      const status = readString(entries, 'status');
      if (status === null || !SESSION_END_STATUSES.has(status)) return null;
      return {
        ...base,
        kind: 'session_end',
        status: status as SessionEndStatus,
      };
    }
  }
}

function validateMcpFields(entries: Map<string, JValue>): {
  mcpServerId: string;
  ok: boolean;
  durationMs: number;
  failureCode?: FailureCode;
} | null {
  const mcpServerId = readString(entries, 'mcpServerId');
  if (mcpServerId === null || !HEX12_RE.test(mcpServerId)) return null;

  const okValue = entries.get('ok');
  if (!okValue || okValue.t !== 'boolean') return null;
  const ok = okValue.v;

  const durationMs = parseCanonicalNonNegativeInteger(entries.get('durationMs'));
  if (durationMs === null || durationMs > MAX_DURATION_MS) return null;

  let failureCode: FailureCode | undefined;
  if (entries.has('failureCode')) {
    const code = readString(entries, 'failureCode');
    if (code === null || !FAILURE_CODES.has(code)) return null;
    failureCode = code as FailureCode;
  }
  if (!ok && failureCode === undefined) return null;
  if (ok && failureCode !== undefined) return null;

  return {
    mcpServerId,
    ok,
    durationMs,
    ...(failureCode !== undefined ? { failureCode } : {}),
  };
}

// ---------------------------------------------------------------------------
// Session state machine
// ---------------------------------------------------------------------------

interface SessionState {
  sessionId: string;
  agent: AgentId;
  baselineFingerprint: string;
  tokenEstimatorVersion: string;
  runtimeStartupTokens: number | null;
  ended: boolean;
  endStatus: SessionEndStatus | null;
  lastSequence: number;
  eventCount: number;
  instructionLoads: number;
  skillActivations: number;
  mcpStarts: number;
  mcpCalls: number;
  loadedInstructionTokens: number;
}

function splitPhysicalLines(content: string): string[] {
  if (content.length === 0) return [];
  const parts = content.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

interface LineValidationResult {
  event: RigRuntimeEvent | null;
  reason: TraceDropReason | null;
}

function validateStatelessLine(line: string): LineValidationResult {
  // Step 2: UTF-8 byte length
  if (utf8ByteLength(line) > MAX_LINE_BYTES) {
    return { event: null, reason: 'line_too_long' };
  }

  // Step 3: strict UTF-8 decode (unpaired surrogates are not valid UTF-8) + strict JSON
  if (hasUnpairedSurrogate(line)) {
    return { event: null, reason: 'invalid_json' };
  }
  const entries = parseStrictJsonObject(line);
  if (entries === null) {
    return { event: null, reason: 'invalid_json' };
  }

  // Step 4: depth limit (root object may only contain scalars)
  for (const value of entries.values()) {
    if (value.t === 'object' || value.t === 'array') {
      return { event: null, reason: 'too_deep' };
    }
  }

  // Step 5: field count
  if (entries.size > MAX_FIELDS) {
    return { event: null, reason: 'too_many_fields' };
  }

  // Step 6: schemaVersion
  const schemaVersion = parseCanonicalNonNegativeInteger(entries.get('schemaVersion'));
  if (schemaVersion === null) {
    return { event: null, reason: 'invalid_field' };
  }
  if (schemaVersion !== 1) {
    return { event: null, reason: 'unsupported_schema' };
  }

  // Step 7: kind
  const kindValue = entries.get('kind');
  if (!kindValue || kindValue.t !== 'string') {
    return { event: null, reason: 'invalid_field' };
  }
  const kindString = kindValue.v;
  if (!isEventKind(kindString)) {
    return { event: null, reason: 'unknown_kind' };
  }
  const kind = kindString;

  // Step 8: per-kind allowlist
  const allowed = ALLOWED_KEYS[kind];
  for (const key of entries.keys()) {
    if (!allowed.has(key)) {
      return { event: null, reason: 'unknown_field' };
    }
  }

  // Step 9: string code point length
  for (const value of entries.values()) {
    if (value.t === 'string' && codePointLength(value.v) > MAX_STRING_CODE_POINTS) {
      return { event: null, reason: 'string_too_long' };
    }
  }

  // Step 10: required/optional fields, types, ranges, mutual exclusion
  const event = validateAndBuildEvent(entries, kind);
  if (event === null) {
    return { event: null, reason: 'invalid_field' };
  }
  return { event, reason: null };
}

export function validateTraceEventLine(line: string): RigRuntimeEvent | null {
  let candidate = line;
  if (candidate.length > 0 && candidate.charCodeAt(candidate.length - 1) === 0x0d) {
    candidate = candidate.slice(0, -1);
  }
  if (isBlankLine(candidate)) return null;
  return validateStatelessLine(candidate).event;
}

export function parseTraceText(traceText: string): ParsedTrace {
  const inputBytes = utf8ByteLength(traceText);
  let content = traceText;
  if (content.length > 0 && content.charCodeAt(0) === 0xfeff) {
    content = content.slice(1);
  }
  const lines = splitPhysicalLines(content);
  const physicalLines = lines.length;

  const byReason = {} as Record<TraceDropReason, number>;
  for (const reason of DROP_REASONS) byReason[reason] = 0;
  let droppedTotal = 0;
  const drop = (reason: TraceDropReason): void => {
    byReason[reason] += 1;
    droppedTotal += 1;
  };

  const eventCounts: EventCounts = {
    session_start: 0,
    instruction_loaded: 0,
    skill_activated: 0,
    mcp_started: 0,
    mcp_called: 0,
    session_end: 0,
    total: 0,
  };

  const events: RigRuntimeEvent[] = [];
  const acceptedEventIds = new Set<string>();
  const sessions = new Map<string, SessionState>();

  let linesProcessed = 0;
  let truncated = false;
  let stopReason: 'eof' | 'event_limit' = 'eof';

  const processLine = (line: string): void => {
    // Steps 2-10: stateless line validation
    const validated = validateStatelessLine(line);
    if (validated.reason !== null) {
      drop(validated.reason);
      return;
    }
    const event = validated.event as RigRuntimeEvent;

    // Step 11: duplicate eventId among accepted events only
    if (acceptedEventIds.has(event.eventId)) {
      drop('duplicate_event_id');
      return;
    }

    // Step 12: session existence, duplicate start/end, post-end
    const existing = sessions.get(event.sessionId);
    if (event.kind === 'session_start') {
      if (existing) {
        if (!existing.ended) {
          drop('duplicate_session_start');
          return;
        }
        drop('post_end_event');
        return;
      }
      if (event.sequence !== 0) {
        drop('sequence_gap');
        return;
      }
      // Step 15: accept and create session
      const session: SessionState = {
        sessionId: event.sessionId,
        agent: event.agent,
        baselineFingerprint: event.baselineFingerprint,
        tokenEstimatorVersion: event.tokenEstimatorVersion,
        runtimeStartupTokens:
          event.runtimeStartupTokens !== undefined ? event.runtimeStartupTokens : null,
        ended: false,
        endStatus: null,
        lastSequence: 0,
        eventCount: 1,
        instructionLoads: 0,
        skillActivations: 0,
        mcpStarts: 0,
        mcpCalls: 0,
        loadedInstructionTokens: 0,
      };
      sessions.set(event.sessionId, session);
      acceptedEventIds.add(event.eventId);
      events.push(event);
      eventCounts.session_start += 1;
      eventCounts.total += 1;
      return;
    }

    if (!existing) {
      drop('orphan_event');
      return;
    }
    if (existing.ended) {
      if (event.kind === 'session_end') {
        drop('duplicate_session_end');
        return;
      }
      drop('post_end_event');
      return;
    }

    // Step 13: per-session accepted event limit (before sequence state changes)
    if (existing.eventCount >= MAX_SESSION_EVENTS) {
      drop('session_event_limit');
      return;
    }

    // Step 14: sequence checks
    const expected = existing.lastSequence + 1;
    if (event.sequence < expected) {
      drop('sequence_regression');
      return;
    }
    if (event.sequence > expected) {
      existing.lastSequence = event.sequence;
      drop('sequence_gap');
      return;
    }

    // Step 15: accept
    existing.lastSequence = event.sequence;
    existing.eventCount += 1;
    acceptedEventIds.add(event.eventId);
    events.push(event);
    eventCounts[event.kind] += 1;
    eventCounts.total += 1;
    switch (event.kind) {
      case 'instruction_loaded':
        existing.instructionLoads += 1;
        existing.loadedInstructionTokens += event.tokens;
        break;
      case 'skill_activated':
        existing.skillActivations += 1;
        break;
      case 'mcp_started':
        existing.mcpStarts += 1;
        break;
      case 'mcp_called':
        existing.mcpCalls += 1;
        break;
      case 'session_end':
        existing.ended = true;
        existing.endStatus = event.status;
        break;
      default:
        break;
    }
  };

  for (const rawLine of lines) {
    // Step 1: strip at most one trailing CR, skip blank lines, enforce global limit
    let line = rawLine;
    if (line.length > 0 && line.charCodeAt(line.length - 1) === 0x0d) {
      line = line.slice(0, -1);
    }
    if (isBlankLine(line)) {
      linesProcessed += 1;
      continue;
    }
    if (events.length >= MAX_GLOBAL_EVENTS) {
      truncated = true;
      stopReason = 'event_limit';
      break;
    }
    linesProcessed += 1;
    processLine(line);
  }

  const sessionSummaries: ParsedSessionSummary[] = [];
  let completeSessions = 0;
  for (const session of sessions.values()) {
    if (session.ended) completeSessions += 1;
    sessionSummaries.push({
      sessionRef: shortHash('session:' + session.sessionId),
      agent: session.agent,
      complete: session.ended,
      endStatus: session.endStatus,
      eventCount: session.eventCount,
      instructionLoads: session.instructionLoads,
      skillActivations: session.skillActivations,
      mcpStarts: session.mcpStarts,
      mcpCalls: session.mcpCalls,
      runtimeStartupTokens: session.runtimeStartupTokens,
      loadedInstructionTokens: session.loadedInstructionTokens,
      tokenEstimatorVersion: session.tokenEstimatorVersion,
    });
  }
  sessionSummaries.sort((a, b) => compareCodeUnit(a.sessionRef, b.sessionRef));

  const diagnostics: ParsedDiagnostic[] = [];
  for (const session of sessions.values()) {
    if (session.tokenEstimatorVersion !== TOKEN_ESTIMATOR_VERSION) {
      diagnostics.push({
        code: 'token_estimator_mismatch',
        sessionRef: shortHash('session:' + session.sessionId),
      });
    }
  }
  if (truncated) {
    diagnostics.push({ code: 'trace_truncated' });
  }
  diagnostics.sort((a, b) => {
    const byCode = compareCodeUnit(a.code, b.code);
    if (byCode !== 0) return byCode;
    return compareCodeUnit(a.sessionRef ?? '', b.sessionRef ?? '');
  });

  const droppedEvents: DroppedEventCounts = {
    total: droppedTotal,
    byReason,
  };

  const meta: ParsedTraceMeta = {
    schemaVersion: '1.0',
    tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    truncated,
    stopReason,
    deterministic: true,
    inputBytes,
    physicalLines,
    linesProcessed,
    acceptedEvents: events.length,
    totalSessions: sessionSummaries.length,
    completeSessions,
    incompleteSessions: sessionSummaries.length - completeSessions,
  };

  return {
    meta,
    sessions: sessionSummaries,
    events,
    eventCounts,
    droppedEvents,
    diagnostics,
  };
}
