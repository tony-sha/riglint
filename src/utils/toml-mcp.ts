// Strictly scoped bounded TOML extractor ONLY for [mcp_servers.*] (zero secret retention, browser-safe ES2022)

import { sha256Hex } from './hash.js';
import { scrubUrlOriginPath } from './redact.js';

export interface ParsedTomlMcpEntry {
  name: string;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  enabled: boolean;
  commandDisplay: string | null; // executable basename only
  argsCount: number;
  urlOriginPath: string | null;  // scrubbed scheme://host[:port]/path
  configHash: string;            // sha256Hex of normalized { cmd, args, urlOriginPath }
}

export interface ParsedTomlMcpResult {
  entries: ParsedTomlMcpEntry[];
  warnings: string[]; // safe static codes only; NEVER echoes raw TOML lines or values
}

const SECRET_SUBTABLES = new Set(['env', 'http_headers', 'env_http_headers', 'oauth']);
const MAX_TOML_CHARS = 1024 * 1024; // 1 MiB bounded guard

interface RawServerAccumulator {
  name: string;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean | null;
  disabled: boolean | null;
  explicitTransport: string | null;
}

function commandBasename(cmd: string): string | null {
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const base = parts[parts.length - 1];
  return base || null;
}

function stripCommentOutsideQuotes(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unescapeBasicString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      i++;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === 'f') out += '\f';
      else if (next === '"') out += '"';
      else if (next === '\\') out += '\\';
      else out += next;
    } else {
      out += ch;
    }
  }
  return out;
}

function tripleQuoteRunLength(text: string, start: number, quote: '"' | "'"): number {
  let run = 0;
  while (text[start + run] === quote) run++;
  return run;
}

function scanTripleClose(
  text: string,
  start: number,
  delim: '"""' | "'''",
): { close: number; invalid: boolean } {
  const isDouble = delim === '"""';
  const quote = isDouble ? '"' : "'";
  for (let i = start; i < text.length; i++) {
    if (isDouble && text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] !== quote) continue;
    const run = tripleQuoteRunLength(text, i, quote);
    if (run > 5) return { close: -1, invalid: true };
    if (run >= 3 && run <= 5) return { close: i + run - 3, invalid: false };
    i += run - 1;
  }
  return { close: -1, invalid: false };
}

function findTripleClose(text: string, start: number, delim: '"""' | "'''"): number {
  return scanTripleClose(text, start, delim).close;
}

function parseTableSegments(headerInner: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = headerInner.length;

  while (i < len) {
    while (i < len && (headerInner[i] === ' ' || headerInner[i] === '\t')) i++;
    if (i >= len) break;

    let seg = '';
    const ch = headerInner[i];
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < len) {
        if (headerInner[i] === '\\' && i + 1 < len) {
          seg += headerInner[i] + headerInner[i + 1];
          i += 2;
          continue;
        }
        if (headerInner[i] === '"') {
          i++;
          closed = true;
          break;
        }
        seg += headerInner[i++];
      }
      if (!closed) return null;
      seg = unescapeBasicString(seg);
    } else if (ch === "'") {
      i++;
      let closed = false;
      while (i < len) {
        if (headerInner[i] === "'") {
          i++;
          closed = true;
          break;
        }
        seg += headerInner[i++];
      }
      if (!closed) return null;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(headerInner[i])) i++;
      if (i === start) return null;
      seg = headerInner.slice(start, i);
    }

    segments.push(seg);
    while (i < len && (headerInner[i] === ' ' || headerInner[i] === '\t')) i++;
    if (i < len) {
      if (headerInner[i] !== '.') return null;
      i++;
      // Trailing dot is invalid
      let j = i;
      while (j < len && (headerInner[j] === ' ' || headerInner[j] === '\t')) j++;
      if (j >= len) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

function readKey(line: string): { key: string; rest: string } | null {
  let i = 0;
  const len = line.length;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i >= len) return null;

  let key = '';
  if (line[i] === '"') {
    i++;
    let closed = false;
    while (i < len) {
      if (line[i] === '\\' && i + 1 < len) {
        key += line[i] + line[i + 1];
        i += 2;
        continue;
      }
      if (line[i] === '"') {
        i++;
        closed = true;
        break;
      }
      key += line[i++];
    }
    if (!closed) return null;
    key = unescapeBasicString(key);
  } else if (line[i] === "'") {
    i++;
    let closed = false;
    while (i < len) {
      if (line[i] === "'") {
        i++;
        closed = true;
        break;
      }
      key += line[i++];
    }
    if (!closed) return null;
  } else {
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/.test(line[i])) i++;
    if (i === start) return null;
    key = line.slice(start, i);
  }

  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i >= len || line[i] !== '=') return null;
  i++;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++;
  return { key, rest: line.slice(i) };
}

function consumeBalanced(
  lines: string[],
  startLine: number,
  initialRest: string,
  openCh: string,
  closeCh: string,
): { raw: string; nextLine: number; ok: boolean } {
  let buf = initialRest;
  let lineIdx = startLine;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTripleSingle = false;
  let inTripleDouble = false;
  let invalid = false;

  const scan = (s: string, offset: number): number => {
    for (let i = offset; i < s.length; i++) {
      const ch = s[i];
      if (inTripleDouble) {
        if (ch === '\\') {
          i++;
        } else if (ch === '"') {
          const run = tripleQuoteRunLength(s, i, '"');
          if (run > 5) {
            invalid = true;
            return -1;
          }
          if (run >= 3 && run <= 5) inTripleDouble = false;
          i += run - 1;
        }
        continue;
      }
      if (inTripleSingle) {
        if (ch === "'") {
          const run = tripleQuoteRunLength(s, i, "'");
          if (run > 5) {
            invalid = true;
            return -1;
          }
          if (run >= 3 && run <= 5) inTripleSingle = false;
          i += run - 1;
        }
        continue;
      }
      if (inDouble) {
        if (ch === '\\') {
          i++;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (inSingle) {
        if (ch === "'") {
          inSingle = false;
        }
        continue;
      }
      if (ch === '#') {
        return -1; // rest of line is comment
      }
      if (s.startsWith('"""', i)) {
        inTripleDouble = true;
        i += 2;
        continue;
      }
      if (s.startsWith("'''", i)) {
        inTripleSingle = true;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  };

  let closePos = scan(buf, 0);
  while (closePos === -1 && !invalid && depth > 0 && lineIdx + 1 < lines.length) {
    lineIdx++;
    const prevLen = buf.length + 1;
    buf += '\n' + lines[lineIdx];
    closePos = scan(buf, prevLen);
  }

  if (invalid || depth !== 0 || closePos === -1) {
    return { raw: '', nextLine: lineIdx + 1, ok: false };
  }
  return { raw: buf.slice(0, closePos + 1), nextLine: lineIdx + 1, ok: true };
}

function consumeTripleString(
  lines: string[],
  startLine: number,
  initialRest: string,
  delim: '"""' | "'''",
): { value: string; nextLine: number; ok: boolean } {
  const isDouble = delim === '"""';
  let combined = initialRest.slice(3);
  let trimFirstLineBreak = false;
  if (combined.startsWith('\n')) combined = combined.slice(1);
  else if (combined === '') trimFirstLineBreak = true;
  let lineIdx = startLine;

  let scan = scanTripleClose(combined, 0, delim);
  while (scan.close === -1 && !scan.invalid && lineIdx + 1 < lines.length) {
    lineIdx++;
    if (trimFirstLineBreak) {
      combined += lines[lineIdx];
      trimFirstLineBreak = false;
      scan = scanTripleClose(combined, 0, delim);
    } else {
      const prevLen = combined.length + 1;
      combined += '\n' + lines[lineIdx];
      scan = scanTripleClose(combined, prevLen, delim);
    }
  }

  if (scan.invalid || scan.close === -1) {
    return { value: '', nextLine: lineIdx + 1, ok: false };
  }
  const closeIdx = scan.close;
  const inner = combined.slice(0, closeIdx);
  return {
    value: isDouble ? unescapeBasicString(inner) : inner,
    nextLine: lineIdx + 1,
    ok: true,
  };
}

function parseSingleStringValue(rest: string): string | null {
  const trimmed = stripCommentOutsideQuotes(rest).trim();
  if (trimmed.startsWith('"') && trimmed.length >= 2 && trimmed.endsWith('"')) {
    return unescapeBasicString(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("'") && trimmed.length >= 2 && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function parseStringArray(rawArray: string): string[] {
  if (!rawArray.startsWith('[') || !rawArray.endsWith(']')) return [];
  const inner = rawArray.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  const len = inner.length;

  while (i < len) {
    while (i < len && (inner[i] === ' ' || inner[i] === '\t' || inner[i] === '\n' || inner[i] === ',')) {
      i++;
    }
    if (i >= len) break;
    if (inner[i] === '#') {
      while (i < len && inner[i] !== '\n') i++;
      continue;
    }

    if (inner.startsWith('"""', i)) {
      const start = i + 3;
      const close = findTripleClose(inner, start, '"""');
      if (close === -1) return [];
      let value = inner.slice(start, close);
      if (value.startsWith('\n')) value = value.slice(1);
      items.push(unescapeBasicString(value));
      i = close + 3;
      continue;
    }
    if (inner.startsWith("'''", i)) {
      const start = i + 3;
      const close = findTripleClose(inner, start, "'''");
      if (close === -1) return [];
      let value = inner.slice(start, close);
      if (value.startsWith('\n')) value = value.slice(1);
      items.push(value);
      i = close + 3;
      continue;
    }
    if (inner[i] === '"') {
      i++;
      const start = i;
      while (i < len && inner[i] !== '"') {
        if (inner[i] === '\\') i++;
        i++;
      }
      items.push(unescapeBasicString(inner.slice(start, i)));
      i++;
      continue;
    }
    if (inner[i] === "'") {
      i++;
      const start = i;
      while (i < len && inner[i] !== "'") i++;
      items.push(inner.slice(start, i));
      i++;
      continue;
    }

    // Non-string scalar element — skip safely until delimiter
    while (i < len && inner[i] !== ',' && inner[i] !== '\n' && inner[i] !== '#') {
      i++;
    }
  }

  return items;
}

function resolveTransport(acc: RawServerAccumulator): 'stdio' | 'http' | 'sse' | 'unknown' {
  const explicit = acc.explicitTransport?.trim().toLowerCase();
  if (explicit === 'stdio' || explicit === 'http' || explicit === 'sse') {
    return explicit;
  }
  if (explicit === 'streamable-http' || explicit === 'streamable_http') {
    return 'http';
  }
  if (acc.command) return 'stdio';
  if (acc.url) {
    if (/\/sse(?:\/|$|\?|#)/i.test(acc.url)) return 'sse';
    return 'http';
  }
  return 'unknown';
}

export function parseTomlMcpServers(tomlContent: string): ParsedTomlMcpResult {
  const warnings: string[] = [];
  if (tomlContent.length > MAX_TOML_CHARS) {
    warnings.push('toml_size_limit_exceeded');
    return { entries: [], warnings };
  }

  const normalized = tomlContent.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  const accumulators = new Map<string, RawServerAccumulator>();
  let currentServer: RawServerAccumulator | null = null;
  let skippingSection = true;

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    // Table header (ignore [[array_of_tables]] safely as skipped)
    if (trimmed.startsWith('[[')) {
      currentServer = null;
      skippingSection = true;
      i++;
      continue;
    }

    if (trimmed.startsWith('[')) {
      const noComment = stripCommentOutsideQuotes(trimmed).trim();
      if (!noComment.endsWith(']')) {
        warnings.push('invalid_table_header');
        currentServer = null;
        skippingSection = true;
        i++;
        continue;
      }
      const inner = noComment.slice(1, -1).trim();
      const segments = parseTableSegments(inner);
      if (!segments) {
        warnings.push('invalid_table_header');
        currentServer = null;
        skippingSection = true;
        i++;
        continue;
      }

      if (segments[0] === 'mcp_servers' && segments.length >= 2) {
        const serverName = segments[1];
        if (segments.length === 2) {
          let acc = accumulators.get(serverName);
          if (!acc) {
            acc = {
              name: serverName,
              command: null,
              args: [],
              url: null,
              enabled: null,
              disabled: null,
              explicitTransport: null,
            };
            accumulators.set(serverName, acc);
          }
          currentServer = acc;
          skippingSection = false;
        } else {
          // Immediately discard secret subtables (.env, .http_headers, .env_http_headers, .oauth) and any other nested subtables
          const subKey = segments[2];
          if (SECRET_SUBTABLES.has(subKey)) {
            currentServer = null;
            skippingSection = true;
          } else {
            currentServer = null;
            skippingSection = true;
          }
        }
      } else {
        currentServer = null;
        skippingSection = true;
      }
      i++;
      continue;
    }

    const kv = readKey(rawLine);
    if (!kv) {
      i++;
      continue;
    }

    const { key, rest } = kv;
    const restTrimStart = rest.trimStart();

    // Always consume multi-line structures safely even while skipping, so inner lines can't spoof [mcp_servers.*] headers
    if (restTrimStart.startsWith('[')) {
      const arr = consumeBalanced(lines, i, restTrimStart, '[', ']');
      if (!arr.ok) warnings.push('unterminated_array');
      if (!skippingSection && currentServer && key === 'args' && arr.ok) {
        currentServer.args = parseStringArray(arr.raw);
      }
      i = arr.nextLine;
      continue;
    }

    if (restTrimStart.startsWith('{')) {
      // Inline table (e.g. env = { ... }, http_headers = { ... }) — consume and ALWAYS discard
      const tbl = consumeBalanced(lines, i, restTrimStart, '{', '}');
      if (!tbl.ok) warnings.push('unterminated_inline_table');
      i = tbl.nextLine;
      continue;
    }

    if (restTrimStart.startsWith('"""')) {
      const ml = consumeTripleString(lines, i, restTrimStart, '"""');
      if (!ml.ok) warnings.push('unterminated_string');
      if (!skippingSection && currentServer && ml.ok) {
        if (key === 'command') currentServer.command = ml.value;
        else if (key === 'url') currentServer.url = ml.value;
        else if (key === 'type' || key === 'transport') currentServer.explicitTransport = ml.value;
      }
      i = ml.nextLine;
      continue;
    }

    if (restTrimStart.startsWith("'''")) {
      const ml = consumeTripleString(lines, i, restTrimStart, "'''");
      if (!ml.ok) warnings.push('unterminated_string');
      if (!skippingSection && currentServer && ml.ok) {
        if (key === 'command') currentServer.command = ml.value;
        else if (key === 'url') currentServer.url = ml.value;
        else if (key === 'type' || key === 'transport') currentServer.explicitTransport = ml.value;
      }
      i = ml.nextLine;
      continue;
    }

    if (!skippingSection && currentServer) {
      const valClean = stripCommentOutsideQuotes(restTrimStart).trim();
      if (key === 'command') {
        const s = parseSingleStringValue(restTrimStart);
        if (s !== null) currentServer.command = s;
      } else if (key === 'url') {
        const s = parseSingleStringValue(restTrimStart);
        if (s !== null) currentServer.url = s;
      } else if (key === 'type' || key === 'transport') {
        const s = parseSingleStringValue(restTrimStart);
        if (s !== null) currentServer.explicitTransport = s;
      } else if (key === 'enabled') {
        if (valClean === 'true') currentServer.enabled = true;
        else if (valClean === 'false') currentServer.enabled = false;
      } else if (key === 'disabled') {
        if (valClean === 'true') currentServer.disabled = true;
        else if (valClean === 'false') currentServer.disabled = false;
      }
      // All other keys (env, headers, bearer_token_env_var, oauth, etc.) are intentionally dropped
    }

    i++;
  }

  const entries: ParsedTomlMcpEntry[] = [];
  for (const acc of accumulators.values()) {
    const enabled =
      acc.disabled === true ? false : acc.enabled === false ? false : true;
    const commandDisplay = acc.command ? commandBasename(acc.command) : null;
    const urlOriginPath = acc.url ? scrubUrlOriginPath(acc.url) : null;
    const configHash = sha256Hex(
      JSON.stringify({
        cmd: acc.command ?? null,
        args: acc.args,
        urlOriginPath,
      }),
    );

    entries.push({
      name: acc.name,
      transport: resolveTransport(acc),
      enabled,
      commandDisplay,
      argsCount: acc.args.length,
      urlOriginPath,
      configHash,
    });
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, warnings };
}
