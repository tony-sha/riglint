import type { RedactOptions } from '../types/options.js';
import type { McpLaunchSpec } from '../types/adapters.js';
import { redactText } from '../utils/redact.js';
import type {
  McpProbeStderrClassification,
  McpProbeStdoutClassification,
} from './types.js';

export const MAX_STDOUT_CAPTURE_CHARS = 4096;
export const MAX_STDOUT_PREVIEW_CODE_POINTS = 160;
export const MAX_STDERR_SAMPLE_BYTES = 4096;

export interface StdoutDiagnostics {
  stdoutNonJson: boolean;
  stdoutBytes: number;
  stdoutClassification: McpProbeStdoutClassification;
  stdoutPreview?: string;
  stdoutPreviewTruncated?: boolean;
}

export interface StderrDiagnostics {
  stderrPresent: boolean;
  stderrBytes: number;
  stderrLines: number;
  stderrClassification: McpProbeStderrClassification;
  stderrSummary: string;
}

export interface StderrRawStats {
  bytes: number;
  newlines: number;
  lastByte: number;
  sample: string;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasBinaryControls(raw: string): boolean {
  let bad = 0;
  let total = 0;
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    total += 1;
    if (code === 0 || code === 0xfffd) bad += 1;
    else if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) bad += 1;
  }
  return total > 0 && bad / total > 0.1;
}

export function classifyStdout(raw: string): McpProbeStdoutClassification {
  if (hasBinaryControls(raw)) return 'binary';
  const trimmed = raw.trim();
  if (!trimmed) return 'empty';
  if (/^<!doctype\s+html\b/i.test(trimmed) || /^<html\b/i.test(trimmed)) return 'html';
  if (/^<\?xml\b/i.test(trimmed) || /^<[A-Za-z][\w:.-]*(?:\s|>)/.test(trimmed)) return 'xml';
  if (/^[{[]/.test(trimmed)) return 'json_like';
  if (
    /^(?:\[?\s*(?:trace|debug|info|warn|warning|error|fatal|log)\s*\]?[:|\s])/i.test(trimmed) ||
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed)
  ) {
    return 'log';
  }
  if (/[A-Za-z0-9]/.test(trimmed)) return 'plain_text';
  return 'unknown';
}

export function classifyStderr(sample: string): McpProbeStderrClassification {
  const trimmed = sample.trim();
  if (!trimmed) return 'empty';
  if (
    /(^|\n)\s*at\s+\S+/.test(sample) ||
    /traceback \(most recent call last\)/i.test(sample) ||
    /\b(?:Error|Exception|TypeError|ReferenceError|SyntaxError)\b[^\n]*\n\s+at\b/.test(sample)
  ) {
    return 'stack_trace';
  }
  if (/^\s*usage:/im.test(sample) || /\b(?:try|run)\b[^\n]*--help\b/i.test(sample)) return 'usage';
  const hasError = /\b(?:error|fatal|exception|failed|failure|panic)\b/i.test(sample);
  const hasWarning = /\b(?:warn|warning)\b/i.test(sample);
  if (hasWarning && !hasError) return 'warning';
  if (hasError) return 'error';
  if (
    /^\s*\[?(?:debug|info|notice|log)\]?/im.test(sample) ||
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(sample)
  ) {
    return 'log';
  }
  return 'unknown';
}

function normalizePreviewText(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function replaceLiteral(
  text: string,
  literal: string,
  replacement: string,
  literals: Array<{ value: string; replacement: string }>,
): void {
  if (literal.length < 2) return;
  if (!literals.some((item) => item.value === literal)) {
    literals.push({ value: literal, replacement });
  }
}

export interface StdoutPreviewSanitizeParams {
  raw: string;
  spec: McpLaunchSpec;
  projectDir: string;
  redactOptions?: RedactOptions;
}

export function sanitizeStdoutPreview(params: StdoutPreviewSanitizeParams): {
  preview?: string;
  truncated?: boolean;
} {
  const { raw, spec, projectDir, redactOptions } = params;
  const classification = classifyStdout(raw);
  if (classification === 'binary' || classification === 'empty') return {};

  let text = normalizePreviewText(raw);
  if (!text) return {};

  // Replace exact launch metadata before generic patterns so env/arg values
  // are reported with their precise category rather than a broader heuristic.
  const literals: Array<{ value: string; replacement: string }> = [];
  replaceLiteral(text, spec.command, '[REDACTED_COMMAND]', literals);
  replaceLiteral(text, projectDir, '[REDACTED_PATH]', literals);
  if (spec.cwd) replaceLiteral(text, spec.cwd, '[REDACTED_PATH]', literals);
  for (const arg of spec.args) {
    replaceLiteral(text, arg, '[REDACTED_ARG]', literals);
    const eq = arg.indexOf('=');
    if (eq >= 0) replaceLiteral(text, arg.slice(eq + 1), '[REDACTED_ARG]', literals);
  }
  for (const value of Object.values(spec.env)) {
    replaceLiteral(text, value, '[REDACTED_ENV]', literals);
  }
  literals.sort((a, b) => b.value.length - a.value.length);
  for (const item of literals) {
    text = text.replace(new RegExp(escapeRegexLiteral(item.value), 'gi'), item.replacement);
  }

  // Redact uppercase underscore identifiers before introducing placeholders.
  text = text.replace(/\b[A-Z][A-Z0-9]*(?:_[A-Za-z0-9]+){2,}\b/g, '[REDACTED_IDENTIFIER]');

  text = redactText(text, redactOptions);

  text = text.replace(/\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g, '[REDACTED_URL]');
  text = text.replace(/\blocalhost(?::\d+)?\b/gi, '[REDACTED_HOST]');
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[REDACTED_HOST]');
  text = text.replace(
    /\b(?:[A-Za-z0-9-]+\.)+(?:com|net|org|io|dev|invalid|internal|local|ai|co|app|cloud|test)(?::\d+)?\b/gi,
    '[REDACTED_HOST]',
  );

  text = text.replace(
    /\b(authorization|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|credential|secret|token)\b(\s*[:=]\s*)["']?[^\s"',;]+["']?/gi,
    '$1$2[REDACTED]',
  );

  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'<>|]+/g, '[REDACTED_PATH]');
  text = text.replace(/\\\\[^\s"'<>|]+/g, '[REDACTED_PATH]');
  text = text.replace(/(^|[\s"'`(=:,;\[])(~[\\/][^\s"'<>)\]},;]+)/g, '$1[REDACTED_PATH]');
  text = text.replace(/(^|[\s"'`(=:,;\[])(\/(?!\/)[^\s"'<>)\]},;]+)/g, '$1[REDACTED_PATH]');
  text = text.replace(
    /(^|[\s"'`(=:,;\[])((?:\.{1,2}[\\/]|[A-Za-z_.~@+-][A-Za-z0-9_.~@+-]*[\\/])[^\s"'<>)\]},;]*)/g,
    '$1[REDACTED_PATH]',
  );

  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, (token) => {
    if (/\d/.test(token) && /[A-Za-z]/.test(token)) return '[REDACTED_TOKEN]';
    return token;
  });

  text = normalizePreviewText(text);
  if (!text) return {};

  const codePoints = Array.from(text);
  const truncated = codePoints.length > MAX_STDOUT_PREVIEW_CODE_POINTS;
  const preview = truncated
    ? `${codePoints.slice(0, MAX_STDOUT_PREVIEW_CODE_POINTS).join('')}...`
    : text;
  return { preview, truncated };
}

export function buildStdoutDiagnostics(params: {
  raw: { raw: string; kind: 'malformed_json' | 'framing' } | null;
  bytes: number;
  spec: McpLaunchSpec;
  projectDir: string;
  redactOptions?: RedactOptions;
}): StdoutDiagnostics {
  const { raw, bytes, spec, projectDir, redactOptions } = params;
  const stdoutClassification: McpProbeStdoutClassification = raw
    ? classifyStdout(raw.raw)
    : bytes > 0
      ? 'json_like'
      : 'empty';
  const diagnostics: StdoutDiagnostics = {
    stdoutNonJson: raw !== null,
    stdoutBytes: bytes,
    stdoutClassification,
  };
  if (raw) {
    const safe = sanitizeStdoutPreview({ raw: raw.raw, spec, projectDir, redactOptions });
    if (safe.preview !== undefined) {
      diagnostics.stdoutPreview = safe.preview;
      diagnostics.stdoutPreviewTruncated = safe.truncated === true;
    }
  }
  return diagnostics;
}

export function stderrLineCount(stats: StderrRawStats): number {
  if (stats.bytes === 0) return 0;
  return stats.newlines + (stats.lastByte === 0x0a ? 0 : 1);
}

export function buildStderrDiagnostics(stats: StderrRawStats): StderrDiagnostics {
  const lines = stderrLineCount(stats);
  const present = stats.bytes > 0;
  const classification: McpProbeStderrClassification = present
    ? classifyStderr(stats.sample)
    : 'empty';
  const stderrSummary = present
    ? `stderr non-empty: classification=${classification} lines=${lines} bytes=${stats.bytes}; raw content omitted for privacy`
    : 'stderr empty';
  return {
    stderrPresent: present,
    stderrBytes: stats.bytes,
    stderrLines: lines,
    stderrClassification: classification,
    stderrSummary,
  };
}
