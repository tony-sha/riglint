import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionEndStatus } from '../types/runtime.js';
import { shortHash } from '../utils/hash.js';
import { createAdapterContext, type AdapterContext } from './context.js';
import { AdapterError, TraceWriterError } from './errors.js';
import {
  clampDurationMs,
  extractClaudeMcpServerName,
  hashExternalId,
  resolveMcpServerByName,
  resolveSkillByName,
} from './resolve.js';
import { TraceWriter, type TraceEventInput } from './trace-writer.js';
import type { ClaudeTranscriptOptions, ClaudeTranscriptResult } from './types.js';

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_PHYSICAL_LINES = 100_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_TRACE_EVENTS = 10_000;
const MAX_PENDING_MCP_CALLS = 10_000;
const READ_CHUNK_BYTES = 65_536;

interface PendingMcpCall {
  mcpServerId: string;
  startedAtMs: number | null;
  turnId?: string;
}

interface ParsedTranscript {
  sessionId: string | null;
  context: AdapterContext | null;
  events: TraceEventInput[];
  invalidLines: number;
  ignoredLines: number;
  complete: boolean;
  truncated: boolean;
  mappedSkillActivations: number;
  mappedMcpCalls: number;
  apiError: boolean;
}

function isWellFormedUtf16(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length > 0) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function toolUseHash(rawId: string): string {
  return shortHash('claude-transcript-tool-use:' + rawId);
}

function contentHasUserInput(content: unknown): boolean {
  if (typeof content === 'string') return content.length > 0;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.length > 0) return true;
      continue;
    }
    if (!isPlainObject(block)) continue;
    const blockType = own(block, 'type');
    if (typeof blockType === 'string' && blockType !== 'tool_result') return true;
  }
  return false;
}

class TranscriptParser {
  private readonly projectDir: string;
  private readonly env: Record<string, string | undefined> | undefined;
  private context: AdapterContext | null = null;
  private sessionHash: string | null = null;
  private currentTurnKey: string | null = null;
  private readonly events: TraceEventInput[] = [];
  private readonly pending = new Map<string, PendingMcpCall>();
  private readonly seenSkillToolUses = new Set<string>();
  private readonly seenMcpToolUses = new Set<string>();
  private readonly knownNonMcpToolUses = new Set<string>();
  private invalidLines = 0;
  private ignoredLines = 0;
  private oversizedLines = 0;
  private orphanResults = 0;
  private mixedSession = false;
  private physicalLines = 0;
  private lineParts: string[] = [];
  private lineBytes = 0;
  private lineOversized = false;
  private mappedSkillActivations = 0;
  private mappedMcpCalls = 0;
  private apiError = false;

  constructor(projectDir: string, env: Record<string, string | undefined> | undefined) {
    this.projectDir = projectDir;
    this.env = env;
  }

  feed(text: string): void {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        this.appendLineText(text.slice(start, i));
        this.finishLine();
        start = i + 1;
      }
    }
    if (start < text.length) this.appendLineText(text.slice(start));
  }

  finish(): ParsedTranscript {
    if (this.lineParts.length > 0 || this.lineOversized) this.finishLine();
    const hasSession = this.sessionHash !== null;
    const complete =
      hasSession &&
      this.invalidLines === 0 &&
      this.oversizedLines === 0 &&
      this.orphanResults === 0 &&
      this.pending.size === 0 &&
      !this.mixedSession;
    return {
      sessionId: this.sessionHash,
      context: this.context,
      events: this.events,
      invalidLines: this.invalidLines,
      ignoredLines: this.ignoredLines,
      complete,
      truncated: this.oversizedLines > 0,
      mappedSkillActivations: this.mappedSkillActivations,
      mappedMcpCalls: this.mappedMcpCalls,
      apiError: this.apiError,
    };
  }

  private appendLineText(part: string): void {
    if (part.length === 0 || this.lineOversized) return;
    const bytes = Buffer.byteLength(part, 'utf8');
    if (this.lineBytes + bytes > MAX_LINE_BYTES + 1) {
      this.lineOversized = true;
      this.lineParts = [];
      this.lineBytes = 0;
      return;
    }
    this.lineParts.push(part);
    this.lineBytes += bytes;
  }

  private resetLine(): void {
    this.lineParts = [];
    this.lineBytes = 0;
    this.lineOversized = false;
  }

  private finishLine(): void {
    this.physicalLines += 1;
    if (this.physicalLines > MAX_PHYSICAL_LINES) {
      throw new AdapterError('CLAUDE_TRANSCRIPT_LINE_LIMIT');
    }
    if (this.lineOversized) {
      this.oversizedLines += 1;
      this.resetLine();
      return;
    }
    let line = this.lineParts.length === 1 ? this.lineParts[0] : this.lineParts.join('');
    this.resetLine();
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      this.oversizedLines += 1;
      return;
    }
    if (line.trim() === '') return;
    this.processLine(line);
  }

  private getContext(): AdapterContext {
    if (this.context === null) {
      this.context = createAdapterContext({
        projectDir: this.projectDir,
        env: this.env,
      });
    }
    return this.context;
  }

  private processLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.invalidLines += 1;
      return;
    }
    if (!isPlainObject(parsed)) {
      this.invalidLines += 1;
      return;
    }

    const rawSessionId = own(parsed, 'sessionId');
    if (!nonEmptyString(rawSessionId)) {
      this.ignoredLines += 1;
      return;
    }
    const sessionHash = hashExternalId('claude-transcript-session', rawSessionId);
    if (this.sessionHash === null) {
      this.sessionHash = sessionHash;
      this.getContext();
    } else if (sessionHash !== this.sessionHash) {
      this.ignoredLines += 1;
      this.mixedSession = true;
      return;
    }

    const type = own(parsed, 'type');
    if (own(parsed, 'isApiErrorMessage') === true || type === 'api_error') {
      this.apiError = true;
    }
    if (type !== 'user' && type !== 'assistant') return;

    const rawMessage = own(parsed, 'message');
    const message = isPlainObject(rawMessage) ? rawMessage : null;
    const content = message === null ? undefined : own(message, 'content');
    const isSidechain = own(parsed, 'isSidechain') === true;
    const rawUuid = own(parsed, 'uuid');
    const uuid = nonEmptyString(rawUuid) ? rawUuid : null;
    const rawPromptId = own(parsed, 'promptId');
    const promptId = nonEmptyString(rawPromptId) ? rawPromptId : null;
    const timestampMs = parseTimestampMs(own(parsed, 'timestamp'));

    let lineTurnId: string | undefined;
    if (!isSidechain) {
      if (promptId !== null) {
        this.currentTurnKey = promptId;
        lineTurnId = hashExternalId('claude-transcript-turn', promptId);
      } else if (type === 'user' && contentHasUserInput(content)) {
        if (uuid !== null) {
          this.currentTurnKey = uuid;
          lineTurnId = hashExternalId('claude-transcript-turn', uuid);
        } else {
          this.currentTurnKey = null;
          lineTurnId = undefined;
        }
      } else if (this.currentTurnKey !== null) {
        lineTurnId = hashExternalId('claude-transcript-turn', this.currentTurnKey);
      }
    }

    if (!Array.isArray(content)) return;
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (!isPlainObject(block)) continue;
      const blockType = own(block, 'type');
      if (blockType === 'tool_use') {
        this.processToolUse(block, i, uuid, lineTurnId, timestampMs);
      } else if (blockType === 'tool_result') {
        this.processToolResult(block, timestampMs);
      }
    }
  }

  private processToolUse(
    block: Record<string, unknown>,
    blockIndex: number,
    uuid: string | null,
    turnId: string | undefined,
    timestampMs: number | null
  ): void {
    const rawName = own(block, 'name');
    if (!nonEmptyString(rawName)) return;
    const rawId = own(block, 'id');
    const toolUseId = nonEmptyString(rawId) ? rawId : null;

    if (rawName === 'Skill') {
      const fallbackKey =
        uuid !== null
          ? uuid + ':' + String(blockIndex)
          : 'line:' + String(this.physicalLines) + ':' + String(blockIndex);
      const dedupKey = shortHash(
        'claude-transcript-skill-tool-use:' + (toolUseId !== null ? toolUseId : fallbackKey)
      );
      if (this.seenSkillToolUses.has(dedupKey)) return;
      this.seenSkillToolUses.add(dedupKey);
      if (toolUseId !== null) this.knownNonMcpToolUses.add(toolUseHash(toolUseId));

      const rawInput = own(block, 'input');
      if (!isPlainObject(rawInput)) return;
      const rawSkill = own(rawInput, 'skill');
      let skillName: string | null = nonEmptyString(rawSkill) ? rawSkill : null;
      if (skillName === null) {
        const rawFallbackName = own(rawInput, 'name');
        if (nonEmptyString(rawFallbackName)) skillName = rawFallbackName;
      }
      if (skillName === null) return;

      const context = this.getContext();
      const entity = resolveSkillByName(context.fullInventory, skillName, 'claude');
      this.pushEvent({
        kind: 'skill_activated',
        skillId: entity.id,
        activationMode: 'trigger',
        ...(turnId !== undefined ? { turnId } : {}),
      });
      this.mappedSkillActivations += 1;
      return;
    }

    if (rawName.startsWith('mcp__')) {
      if (toolUseId === null) return;
      const key = toolUseHash(toolUseId);
      if (this.seenMcpToolUses.has(key) || this.pending.has(key)) return;
      const context = this.getContext();
      const serverName = extractClaudeMcpServerName(context.fullInventory, undefined, rawName);
      if (serverName === null) {
        this.knownNonMcpToolUses.add(key);
        return;
      }
      const entity = resolveMcpServerByName(context.fullInventory, serverName, 'claude');
      if (this.pending.size >= MAX_PENDING_MCP_CALLS) {
        throw new AdapterError('CLAUDE_TRANSCRIPT_EVENT_LIMIT');
      }
      this.pending.set(key, {
        mcpServerId: entity.id,
        startedAtMs: timestampMs,
        ...(turnId !== undefined ? { turnId } : {}),
      });
      this.seenMcpToolUses.add(key);
      return;
    }

    if (toolUseId !== null) {
      this.knownNonMcpToolUses.add(toolUseHash(toolUseId));
    }
  }

  private processToolResult(block: Record<string, unknown>, timestampMs: number | null): void {
    const rawToolUseId = own(block, 'tool_use_id');
    if (!nonEmptyString(rawToolUseId)) {
      this.orphanResults += 1;
      return;
    }
    const key = toolUseHash(rawToolUseId);
    const pending = this.pending.get(key);
    if (pending === undefined) {
      if (this.knownNonMcpToolUses.has(key)) return;
      this.orphanResults += 1;
      return;
    }
    this.pending.delete(key);
    const ok = own(block, 'is_error') !== true;
    let durationMs = 0;
    if (
      pending.startedAtMs !== null &&
      timestampMs !== null &&
      timestampMs >= pending.startedAtMs
    ) {
      durationMs = clampDurationMs(timestampMs - pending.startedAtMs);
    }
    this.pushEvent({
      kind: 'mcp_called',
      mcpServerId: pending.mcpServerId,
      ok,
      durationMs,
      ...(ok ? {} : { failureCode: 'tool_error' as const }),
      ...(pending.turnId !== undefined ? { turnId: pending.turnId } : {}),
    });
    this.mappedMcpCalls += 1;
  }

  private pushEvent(event: TraceEventInput): void {
    if (this.events.length + 2 > MAX_TRACE_EVENTS) {
      throw new AdapterError('CLAUDE_TRANSCRIPT_EVENT_LIMIT');
    }
    this.events.push(event);
  }
}

function parseInputText(inputText: string, projectDir: string, env: ClaudeTranscriptOptions['env']): ParsedTranscript {
  if (Buffer.byteLength(inputText, 'utf8') > MAX_INPUT_BYTES) {
    throw new AdapterError('CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE');
  }
  if (!isWellFormedUtf16(inputText)) {
    throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
  }
  let text = inputText;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const parser = new TranscriptParser(projectDir, env);
  parser.feed(text);
  return parser.finish();
}

function parseInputFile(inputPath: string, projectDir: string, env: ClaudeTranscriptOptions['env']): ParsedTranscript {
  const absolutePath = path.resolve(inputPath);
  let fd: number | null = null;
  try {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(absolutePath);
    } catch {
      throw new AdapterError('CLAUDE_TRANSCRIPT_IO_ERROR');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
    }
    const flags =
      fs.constants.O_RDONLY |
      (process.platform === 'win32'
        ? 0
        : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      fd = fs.openSync(absolutePath, flags);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
      }
      throw new AdapterError('CLAUDE_TRANSCRIPT_IO_ERROR');
    }
    let fst: fs.Stats;
    try {
      fst = fs.fstatSync(fd);
    } catch {
      throw new AdapterError('CLAUDE_TRANSCRIPT_IO_ERROR');
    }
    if (!fst.isFile()) {
      throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
    }
    if (fst.size > MAX_INPUT_BYTES) {
      throw new AdapterError('CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE');
    }

    const decoder = new TextDecoder('utf-8', { fatal: true });
    const parser = new TranscriptParser(projectDir, env);
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      let read: number;
      try {
        read = fs.readSync(fd, scratch, 0, scratch.length, null);
      } catch {
        throw new AdapterError('CLAUDE_TRANSCRIPT_IO_ERROR');
      }
      if (read === 0) break;
      total += read;
      if (total > MAX_INPUT_BYTES) {
        throw new AdapterError('CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE');
      }
      let text: string;
      try {
        text = decoder.decode(scratch.subarray(0, read), { stream: true });
      } catch {
        throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
      }
      if (text.length > 0) parser.feed(text);
    }
    let tail: string;
    try {
      tail = decoder.decode();
    } catch {
      throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
    }
    if (tail.length > 0) parser.feed(tail);
    return parser.finish();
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

function runClaudeTranscript(options: ClaudeTranscriptOptions): ClaudeTranscriptResult {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  if (typeof options.projectDir !== 'string' || typeof options.tracePath !== 'string') {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  const hasInputText = options.inputText !== undefined;
  const hasInputPath = options.inputPath !== undefined;
  if (hasInputText === hasInputPath) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  if (hasInputText && typeof options.inputText !== 'string') {
    throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
  }
  if (
    hasInputPath &&
    (typeof options.inputPath !== 'string' ||
      options.inputPath.length === 0 ||
      options.inputPath.includes('\0'))
  ) {
    throw new AdapterError('CLAUDE_TRANSCRIPT_INVALID_INPUT');
  }

  const parsed = hasInputText
    ? parseInputText(options.inputText as string, options.projectDir, options.env)
    : parseInputFile(options.inputPath as string, options.projectDir, options.env);

  if (parsed.sessionId === null || parsed.context === null) {
    return {
      handled: false,
      eventsWritten: 0,
      invalidLines: parsed.invalidLines,
      ignoredLines: parsed.ignoredLines,
      complete: false,
      truncated: parsed.truncated,
      mappedSkillActivations: parsed.mappedSkillActivations,
      mappedMcpCalls: parsed.mappedMcpCalls,
    };
  }

  const complete = parsed.complete;
  const totalEvents = 1 + parsed.events.length + (complete ? 1 : 0);
  if (totalEvents > MAX_TRACE_EVENTS) {
    throw new AdapterError('CLAUDE_TRANSCRIPT_EVENT_LIMIT');
  }

  const writer = TraceWriter.open({
    tracePath: options.tracePath,
    sessionId: parsed.sessionId,
    agent: 'claude',
    baselineFingerprint: parsed.context.baselineFingerprint,
    tokenEstimatorVersion: parsed.context.tokenEstimatorVersion,
  });
  if (parsed.events.length > 0) {
    writer.appendMany(parsed.events);
  } else if (!complete) {
    writer.ensureSessionStart();
  }
  if (complete) {
    const status: SessionEndStatus = parsed.apiError ? 'error' : 'ok';
    writer.close(status);
  }

  return {
    handled: true,
    eventsWritten: writer.getEventsWritten(),
    invalidLines: parsed.invalidLines,
    ignoredLines: parsed.ignoredLines,
    complete,
    truncated: parsed.truncated,
    mappedSkillActivations: parsed.mappedSkillActivations,
    mappedMcpCalls: parsed.mappedMcpCalls,
  };
}

export function runClaudeTranscriptAdapter(options: ClaudeTranscriptOptions): ClaudeTranscriptResult {
  try {
    return runClaudeTranscript(options);
  } catch (err) {
    if (err instanceof AdapterError || err instanceof TraceWriterError) throw err;
    throw new AdapterError('CLAUDE_TRANSCRIPT_IO_ERROR');
  }
}
