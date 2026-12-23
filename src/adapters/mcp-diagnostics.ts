import type { RedactOptions } from '../types/options.js';
import type { McpLaunchSpec } from '../types/adapters.js';
import { stripControlChars } from '../utils/escape.js';
import { isSensitiveKeyName, redactText } from '../utils/redact.js';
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
    else if (
      code < 0x20 &&
      code !== 0x09 &&
      code !== 0x0a &&
      code !== 0x0d &&
      code !== 0x1b &&
      code !== 0x07
    ) {
      bad += 1;
    }
  }
  return total > 0 && bad / total > 0.1;
}

function looksLikeBracketedIpv6Host(trimmed: string): boolean {
  const match = /^\[([^\]]+)\](?::\d{1,5})?(?:\s|$)/.exec(trimmed);
  if (!match) return false;
  const inner = match[1];
  return /^[0-9A-Fa-f:.]+$/.test(inner) && /:/.test(inner);
}

export function classifyStdout(raw: string): McpProbeStdoutClassification {
  if (hasBinaryControls(raw)) return 'binary';
  const clean = stripControlChars(raw);
  const trimmed = clean.trim();
  if (!trimmed) return 'empty';
  if (/^<!doctype\s+html\b/i.test(trimmed) || /^<html\b/i.test(trimmed)) return 'html';
  if (/^<\?xml\b/i.test(trimmed) || /^<[A-Za-z][\w:.-]*(?:\s|>)/.test(trimmed)) return 'xml';
  if (
    /^(?:\[?\s*(?:trace|debug|info|warn|warning|error|fatal|log)\s*\]?[:|\s])/i.test(trimmed) ||
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed)
  ) {
    return 'log';
  }
  if (trimmed.startsWith('{')) return 'json_like';
  if (trimmed.startsWith('[') && !looksLikeBracketedIpv6Host(trimmed)) return 'json_like';
  if (/[\p{L}\p{N}]/u.test(trimmed)) return 'plain_text';
  return 'unknown';
}

export function classifyStderr(sample: string): McpProbeStderrClassification {
  const clean = stripControlChars(sample);
  const trimmed = clean.trim();
  if (!trimmed) return 'empty';
  if (
    /(^|\n)\s*at\s+\S+/.test(clean) ||
    /traceback \(most recent call last\)/i.test(clean) ||
    /\b(?:Error|Exception|TypeError|ReferenceError|SyntaxError)\b[^\n]*\n\s+at\b/.test(clean)
  ) {
    return 'stack_trace';
  }
  if (/^\s*usage:/im.test(clean) || /\b(?:try|run)\b[^\n]*--help\b/i.test(clean)) return 'usage';
  const hasError = /\b(?:error|fatal|exception|failed|failure|panic)\b/i.test(clean);
  const hasWarning = /\b(?:warn|warning)\b/i.test(clean);
  if (hasWarning && !hasError) return 'warning';
  if (hasError) return 'error';
  if (
    /^\s*\[?(?:debug|info|notice|log)\]?/im.test(clean) ||
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(clean)
  ) {
    return 'log';
  }
  return 'unknown';
}

function normalizePreviewText(text: string): string {
  return stripControlChars(text).replace(/\s+/g, ' ').trim();
}

type LiteralKind = 'command' | 'path' | 'arg' | 'env';

interface LiteralRule {
  value: string;
  replacement: string;
  kind: LiteralKind;
}

const COMMON_ENV_VALUES = new Set([
  'production',
  'development',
  'staging',
  'prod',
  'dev',
  'local',
  'test',
  'testing',
  'debug',
  'info',
  'notice',
  'warn',
  'warning',
  'error',
  'fatal',
  'trace',
  'log',
  'true',
  'false',
  'null',
  'undefined',
  'default',
  'ok',
  'yes',
  'no',
  'on',
  'off',
  'auto',
  'none',
  'dark',
  'light',
  'utc',
  'http',
  'https',
  'ws',
  'wss',
  'tcp',
  'stdio',
  'sse',
  'json',
  'text',
  'html',
  'xml',
  'key',
  'value',
  'main',
  'index',
  'node',
]);

const NUMERIC_VALUE_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const SENSITIVE_ENV_KEY_RE =
  /(?:secret|token|password|passwd|pwd|credential|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|authorization|auth)/i;

const COMMON_FILE_EXTENSIONS = new Set([
  'json',
  'jsonl',
  'jsonc',
  'json5',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'mts',
  'cts',
  'tsx',
  'html',
  'htm',
  'xhtml',
  'css',
  'scss',
  'sass',
  'less',
  'md',
  'mdx',
  'markdown',
  'txt',
  'rst',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'xml',
  'xsl',
  'xsd',
  'svg',
  'csv',
  'tsv',
  'sql',
  'graphql',
  'proto',
  'vue',
  'svelte',
  'astro',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'scala',
  'swift',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'lua',
  'pl',
  'r',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'ico',
  'bmp',
  'tiff',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'zip',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar',
  'wasm',
  'lock',
  'log',
  'map',
  'bak',
  'tmp',
]);

function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_KEY_RE.test(key) || isSensitiveKeyName(key);
}

function addRule(
  rules: LiteralRule[],
  value: string,
  replacement: string,
  kind: LiteralKind,
  minLength = 2,
): void {
  if (typeof value !== 'string') return;
  if (value.length < minLength) return;
  if (value.trim() === '') return;
  if (rules.some((rule) => rule.value === value)) return;
  rules.push({ value, replacement, kind });
}

function addEnvRule(rules: LiteralRule[], key: string, rawValue: string): void {
  if (typeof rawValue !== 'string') return;
  const value = rawValue;
  if (value.trim() === '') return;
  const sensitiveKey = isSensitiveEnvKey(key);
  const trimmed = value.trim();
  if (!sensitiveKey) {
    if (trimmed.length < 4) return;
    if (COMMON_ENV_VALUES.has(trimmed.toLowerCase())) return;
    if (NUMERIC_VALUE_RE.test(trimmed)) return;
  }
  const normalized = value.replace(/\r\n?/g, '\n');
  const variants = new Set<string>([value, normalized, stripControlChars(value)]);
  if (sensitiveKey && normalized.includes('\n')) {
    // Probe stdout capture is line-bounded: when a sensitive env value contains
    // newlines, the first captured malformed line may contain only its prefix.
    const firstLine = normalized.slice(0, normalized.indexOf('\n'));
    if (firstLine.trim().length >= 4) variants.add(firstLine);
  }
  for (const variant of variants) {
    addRule(rules, variant, '[REDACTED_ENV]', 'env', 1);
  }
}

function literalPattern(rule: LiteralRule): string {
  const escaped = escapeRegexLiteral(rule.value);
  const startsWord = /^[A-Za-z0-9_]/.test(rule.value);
  const endsWord = /[A-Za-z0-9_]$/.test(rule.value);
  let pattern = '';
  if (rule.kind === 'path' || rule.kind === 'command') {
    pattern += `(?<![A-Za-z0-9_.\\\\/_-])`;
  } else if (startsWord) {
    pattern += `(?<![A-Za-z0-9_])`;
  }
  pattern += escaped;
  if (rule.kind === 'path') {
    // Allow project/cwd directory literals to absorb the rest of the path.
    pattern += `(?![A-Za-z0-9_.-])(?:[\\\\/][^\\s"'<>)\\]},;]*)?`;
  } else if (rule.kind === 'command') {
    pattern += `(?![A-Za-z0-9_.\\\\/_-])`;
  } else if (endsWord) {
    pattern += `(?![A-Za-z0-9_])`;
  }
  return pattern;
}

function applyLiteralRules(text: string, rules: LiteralRule[]): string {
  const sorted = [...rules].sort((a, b) => b.value.length - a.value.length);
  let out = text;
  for (const rule of sorted) {
    const re = new RegExp(literalPattern(rule), 'g');
    if (rule.kind === 'env' && /[A-Za-z0-9_]$/.test(rule.value)) {
      out = out.replace(re, (match: string, offset: number, whole: string) => {
        const after = whole.slice(offset + match.length);
        const before = whole.slice(0, offset);
        const followedByDelimiter = /^[ \t]*[:=]/.test(after);
        const precededByDelimiter = /[:=][ \t]*$/.test(before);
        // Only skip an env value in key-name position (not after "=" or ":").
        if (followedByDelimiter && !precededByDelimiter) return match;
        return rule.replacement;
      });
    } else {
      out = out.replace(re, rule.replacement);
    }
  }
  return out;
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

  let text = stripControlChars(raw);
  if (text.trim() === '') return {};

  // Temporarily mask MIME media types so relative-path scrubbing does not
  // swallow values such as "text/html" in Content-Type headers.
  const mimeKeeps: string[] = [];
  text = text.replace(
    /\b(Content-Type[ \t]*:[ \t]*)([A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+)/gi,
    (_match: string, prefix: string, value: string) => {
      const token = `__mime${mimeKeeps.length}__`;
      mimeKeeps.push(value);
      return `${prefix}${token}`;
    },
  );

  // 1) Whole URLs (including schemes and userinfo) are removed before any
  //    literal or generic replacement so later rules cannot expose
  //    user:pass@host or have protocol text rewritten inside a URL.
  text = text.replace(/\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g, '[REDACTED_URL]');

  // 2) Sensitive env raw values are replaced as complete literals before the
  //    generic redactor can stop at whitespace/punctuation and leave suffixes.
  const sensitiveEnvRules: LiteralRule[] = [];
  for (const [key, value] of Object.entries(spec.env)) {
    if (isSensitiveEnvKey(key)) addEnvRule(sensitiveEnvRules, key, value);
  }
  text = applyLiteralRules(text, sensitiveEnvRules);

  // 3) Structured URL / KV / sensitive-token redaction before any launch
  //    metadata replacement.
  text = redactText(text, redactOptions);
  text = text.replace(/\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g, '[REDACTED_URL]');

  // 4) Launch metadata literal replacement on whitespace-preserving text.
  const rules: LiteralRule[] = [];
  addRule(rules, spec.command, '[REDACTED_COMMAND]', 'command', 2);
  addRule(rules, projectDir, '[REDACTED_PATH]', 'path', 2);
  if (spec.cwd) addRule(rules, spec.cwd, '[REDACTED_PATH]', 'path', 2);
  for (const arg of spec.args) {
    addRule(rules, arg, '[REDACTED_ARG]', 'arg', 3);
    const eq = arg.indexOf('=');
    if (eq >= 0) addRule(rules, arg.slice(eq + 1), '[REDACTED_ARG]', 'arg', 3);
  }
  for (const [key, value] of Object.entries(spec.env)) {
    addEnvRule(rules, key, value);
  }
  text = applyLiteralRules(text, rules);

  // Catch any value exposed after a key was turned into a placeholder.
  text = redactText(text, redactOptions);

  // 3) Uppercase identifiers, generic paths/hosts, and long tokens.
  text = text.replace(/\b[A-Z][A-Z0-9]*(?:_[A-Za-z0-9]+){2,}\b/g, '[REDACTED_IDENTIFIER]');
  text = redactText(text, redactOptions);

  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'<>|]+/g, '[REDACTED_PATH]');
  text = text.replace(/\\\\[^\s"'<>|]+/g, '[REDACTED_PATH]');
  text = text.replace(
    /(^|[\s"'`(=:,;\[])(~[\\/](?!")(?:(?!\\")[^\s"'<>)\]},;])+)/g,
    '$1[REDACTED_PATH]',
  );
  text = text.replace(
    /(^|[\s"'`(=:,;\[])(\/(?!\/)(?:(?!\\")[^\s"'<>)\]},;])+)/g,
    '$1[REDACTED_PATH]',
  );
  text = text.replace(
    /(^|[\s"'`(=:,;\[])((?:\.{1,2}[\\/](?!")|[A-Za-z_.~@+-][A-Za-z0-9_.~@+-]*[\\/](?!"))(?:(?!\\")[^\s"'<>)\]},;])*)/g,
    '$1[REDACTED_PATH]',
  );

  text = text.replace(/\blocalhost(?::\d{1,5})?\b/gi, '[REDACTED_HOST]');
  text = text.replace(/\[[0-9A-Fa-f:.]+\](?::\d{1,5})?/g, (host) =>
    /:/.test(host) ? '[REDACTED_HOST]' : host,
  );
  text = text.replace(
    /(?<![A-Za-z0-9:])(?:[0-9A-Fa-f]{1,4}:){2,7}[0-9A-Fa-f]{0,4}(?::\d{1,5})?/g,
    '[REDACTED_HOST]',
  );
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[REDACTED_HOST]');
  text = text.replace(
    /(?<![A-Za-z0-9_-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}(?::\d{1,5})?(?![A-Za-z0-9_-])/g,
    (host: string, offset: number, whole: string) => {
      const hostname = host.replace(/:\d{1,5}$/, '');
      const labels = hostname.split('.');
      const extension = labels[labels.length - 1].toLowerCase();
      const before = whole.slice(Math.max(0, offset - 48), offset);
      const after = whole.slice(offset + host.length);
      const hasPort = /:\d{1,5}$/.test(host);
      const hostContext =
        hasPort ||
        /(?:\b(?:host|hostname|server|address|endpoint|origin|upstream|target|proxy)[ \t]*[:=][ \t]*)$/i.test(
          before,
        ) ||
        /(?:\/\/|@)$/.test(before);
      if (!hostContext) {
        if (COMMON_FILE_EXTENSIONS.has(extension)) return host;
        if (isSensitiveKeyName(hostname) && /^[ \t]*[:=]/.test(after)) return host;
        if (/^[ \t]*=/.test(after)) return host;
      }
      return '[REDACTED_HOST]';
    },
  );

  text = text.replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, (token) => {
    const hasDigit = /\d/.test(token);
    const hasLetter = /[A-Za-z]/.test(token);
    const unique = new Set(token).size;
    const highEntropy = unique >= 10 && unique / token.length >= 0.75;
    if ((hasDigit && hasLetter) || highEntropy) {
      return '[REDACTED_TOKEN]';
    }
    return token;
  });

  for (let i = mimeKeeps.length - 1; i >= 0; i -= 1) {
    text = text.split(`__mime${i}__`).join(mimeKeeps[i]);
  }

  text = normalizePreviewText(text);
  if (!text) return {};

  const codePoints = Array.from(text);
  const truncated = codePoints.length > MAX_STDOUT_PREVIEW_CODE_POINTS;
  const preview = truncated
    ? `${codePoints.slice(0, MAX_STDOUT_PREVIEW_CODE_POINTS - 3).join('')}...`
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
      ? 'unknown'
      : 'empty';
  const diagnostics: StdoutDiagnostics = {
    stdoutNonJson: raw !== null && stdoutClassification !== 'empty',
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
