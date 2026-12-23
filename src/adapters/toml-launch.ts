// Track C launch-spec TOML extractor.
//
// Unlike src/utils/toml-mcp.ts (the static scanner extractor, which only keeps
// allowlisted hash fields), this parser additionally recovers launch-only
// fields (cwd, env) for the explicit probe. It only returns strongly typed
// launch data for [mcp_servers.<name>] tables; every other table/key is
// ignored and raw values are never returned.

export interface TomlLaunchEntry {
  name: string;
  command: string | null;
  args: string[];
  cwd: string | null;
  url: string | null;
  explicitTransport: string | null;
  enabled: boolean;
  env: Record<string, string>;
}

const MAX_TOML_CHARS = 1024 * 1024; // 1 MiB bounded guard (caller enforces the read cap too)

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
    if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

// Parse a dotted/quoted key path such as `mcp_servers."my.server".command`.
// Returns the segments and the raw text after the `=` sign.
function readKeyPath(line: string): { segments: string[]; rest: string } | null {
  let i = 0;
  const len = line.length;
  const segments: string[] = [];

  for (;;) {
    while (i < len && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i >= len) return null;

    let seg = '';
    const ch = line[i];
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < len) {
        if (line[i] === '\\' && i + 1 < len) {
          seg += line[i] + line[i + 1];
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          closed = true;
          break;
        }
        seg += line[i++];
      }
      if (!closed) return null;
      seg = unescapeBasicString(seg);
    } else if (ch === "'") {
      i++;
      let closed = false;
      while (i < len) {
        if (line[i] === "'") {
          i++;
          closed = true;
          break;
        }
        seg += line[i++];
      }
      if (!closed) return null;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(line[i])) i++;
      if (i === start) return null;
      seg = line.slice(start, i);
    }
    segments.push(seg);

    while (i < len && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i < len && line[i] === '.') {
      i++;
      continue;
    }
    break;
  }

  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i >= len || line[i] !== '=') return null;
  i++;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++;
  return { segments, rest: line.slice(i) };
}

// Parse a table header inner text (`a."b.c".d`) into segments.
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
      while (i < len && (headerInner[i] === ' ' || headerInner[i] === '\t')) i++;
      if (i >= len) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

// Determine whether an accumulated value text has all strings closed and
// brackets balanced. Comments are ignored outside strings.
function tripleQuoteRunLength(text: string, start: number, quote: '"' | "'"): number {
  let run = 0;
  while (text[start + run] === quote) run++;
  return run;
}

function isValueComplete(text: string): boolean {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let tripleSingle = false;
  let tripleDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next2 = text.slice(i, i + 3);
    if (tripleDouble) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        const run = tripleQuoteRunLength(text, i, '"');
        if (run > 5) return true;
        if (run >= 3 && run <= 5) tripleDouble = false;
        i += run - 1;
      }
      continue;
    }
    if (tripleSingle) {
      if (ch === "'") {
        const run = tripleQuoteRunLength(text, i, "'");
        if (run > 5) return true;
        if (run >= 3 && run <= 5) tripleSingle = false;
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
      if (ch === "'") inSingle = false;
      continue;
    }
    if (next2 === '"""') {
      tripleDouble = true;
      i += 2;
      continue;
    }
    if (next2 === "'''") {
      tripleSingle = true;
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
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  return !inSingle && !inDouble && !tripleSingle && !tripleDouble && depth <= 0;
}

// Gather a (possibly multi-line) value starting at lines[startLine] with the
// already-read `firstRest`. Returns the full text and the next line index.
function gatherValue(
  lines: string[],
  startLine: number,
  firstRest: string
): { text: string; nextLine: number } {
  let text = firstRest;
  let lineIdx = startLine;
  if (isValueComplete(text)) return { text, nextLine: lineIdx + 1 };
  while (lineIdx + 1 < lines.length) {
    lineIdx++;
    text += '\n' + lines[lineIdx];
    if (isValueComplete(text)) break;
  }
  return { text, nextLine: lineIdx + 1 };
}

function stripLeadingNewline(value: string): string {
  return value.startsWith('\n') ? value.slice(1) : value;
}

function findTripleClose(text: string, start: number, delim: '"""' | "'''"): number {
  const isDouble = delim === '"""';
  const quote = isDouble ? '"' : "'";
  for (let i = start; i < text.length; i++) {
    if (isDouble && text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] !== quote) continue;
    const run = tripleQuoteRunLength(text, i, quote);
    if (run > 5) return -1;
    if (run >= 3 && run <= 5) return i + run - 3;
    i += run - 1;
  }
  return -1;
}

function parseStringValue(text: string): string | null {
  const t = text.trim();
  if (t.startsWith('"""')) {
    const close = findTripleClose(t, 3, '"""');
    if (close === -1) return null;
    return unescapeBasicString(stripLeadingNewline(t.slice(3, close)));
  }
  if (t.startsWith("'''")) {
    const close = findTripleClose(t, 3, "'''");
    if (close === -1) return null;
    return stripLeadingNewline(t.slice(3, close));
  }
  if (t.startsWith('"')) {
    // Find the closing quote, honoring escapes; ignore trailing comment.
    for (let i = 1; i < t.length; i++) {
      if (t[i] === '\\') {
        i++;
        continue;
      }
      if (t[i] === '"') return unescapeBasicString(t.slice(1, i));
    }
    return null;
  }
  if (t.startsWith("'")) {
    for (let i = 1; i < t.length; i++) {
      if (t[i] === "'") return t.slice(1, i);
    }
    return null;
  }
  return null;
}

function parseBoolValue(text: string): boolean | null {
  const token = stripCommentOutsideQuotes(text).trim().toLowerCase();
  if (token === 'true') return true;
  if (token === 'false') return false;
  return null;
}

// Extract only string elements from a TOML array value. Non-string items are
// skipped. Mirrors the static scanner's string handling.
function parseStringArray(text: string): string[] {
  const open = text.indexOf('[');
  if (open === -1) return [];
  let depth = 0;
  let close = -1;
  let inSingle = false;
  let inDouble = false;
  let inTripleSingle = false;
  let inTripleDouble = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inTripleDouble) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        const run = tripleQuoteRunLength(text, i, '"');
        if (run > 5) return [];
        if (run >= 3 && run <= 5) inTripleDouble = false;
        i += run - 1;
      }
      continue;
    }
    if (inTripleSingle) {
      if (ch === "'") {
        const run = tripleQuoteRunLength(text, i, "'");
        if (run > 5) return [];
        if (run >= 3 && run <= 5) inTripleSingle = false;
        i += run - 1;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (text.startsWith('"""', i)) {
      inTripleDouble = true;
      i += 2;
    } else if (text.startsWith("'''", i)) {
      inTripleSingle = true;
      i += 2;
    } else if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [];
  const inner = text.slice(open + 1, close);
  const items: string[] = [];
  let i = 0;
  const len = inner.length;
  while (i < len) {
    while (i < len && /[\s,]/.test(inner[i])) i++;
    if (i >= len) break;
    if (inner[i] === '#') {
      while (i < len && inner[i] !== '\n') i++;
      continue;
    }
    if (inner.startsWith('"""', i)) {
      const start = i + 3;
      const close = findTripleClose(inner, start, '"""');
      if (close === -1) return [];
      items.push(unescapeBasicString(stripLeadingNewline(inner.slice(start, close))));
      i = close + 3;
      continue;
    }
    if (inner.startsWith("'''", i)) {
      const start = i + 3;
      const close = findTripleClose(inner, start, "'''");
      if (close === -1) return [];
      items.push(stripLeadingNewline(inner.slice(start, close)));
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
    // Non-string element — skip to next comma.
    while (i < len && inner[i] !== ',' && inner[i] !== '\n' && inner[i] !== '#') i++;
  }
  return items;
}

// Extract only string key/value pairs from an inline table (e.g. env = {...}).
function parseInlineStringTable(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const open = text.indexOf('{');
  if (open === -1) return out;
  let depth = 0;
  let close = -1;
  let inSingle = false;
  let inDouble = false;
  let inTripleSingle = false;
  let inTripleDouble = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inTripleDouble) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        const run = tripleQuoteRunLength(text, i, '"');
        if (run > 5) return {};
        if (run >= 3 && run <= 5) inTripleDouble = false;
        i += run - 1;
      }
      continue;
    }
    if (inTripleSingle) {
      if (ch === "'") {
        const run = tripleQuoteRunLength(text, i, "'");
        if (run > 5) return {};
        if (run >= 3 && run <= 5) inTripleSingle = false;
        i += run - 1;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (text.startsWith('"""', i)) {
      inTripleDouble = true;
      i += 2;
    } else if (text.startsWith("'''", i)) {
      inTripleSingle = true;
      i += 2;
    } else if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return out;
  const inner = text.slice(open + 1, close);

  // Split top-level pairs on commas.
  const pairs: string[] = [];
  let buf = '';
  let d = 0;
  let s = false;
  let db = false;
  let ts = false;
  let td = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (td) {
      if (ch === '\\') {
        buf += ch;
        if (i + 1 < inner.length) buf += inner[++i];
        continue;
      }
      if (ch === '"') {
        const run = tripleQuoteRunLength(inner, i, '"');
        if (run > 5) return {};
        buf += inner.slice(i, i + run);
        i += run - 1;
        if (run >= 3 && run <= 5) td = false;
        continue;
      }
      buf += ch;
      continue;
    }
    if (ts) {
      if (ch === "'") {
        const run = tripleQuoteRunLength(inner, i, "'");
        if (run > 5) return {};
        buf += inner.slice(i, i + run);
        i += run - 1;
        if (run >= 3 && run <= 5) ts = false;
        continue;
      }
      buf += ch;
      continue;
    }
    if (db) {
      buf += ch;
      if (ch === '\\') {
        if (i + 1 < inner.length) buf += inner[++i];
        continue;
      }
      if (ch === '"') db = false;
      continue;
    }
    if (s) {
      buf += ch;
      if (ch === "'") s = false;
      continue;
    }
    if (inner.startsWith('"""', i)) {
      td = true;
      buf += '"""';
      i += 2;
    } else if (inner.startsWith("'''", i)) {
      ts = true;
      buf += "'''";
      i += 2;
    } else if (ch === '"') {
      db = true;
      buf += ch;
    } else if (ch === "'") {
      s = true;
      buf += ch;
    } else if (ch === '{' || ch === '[') {
      d++;
      buf += ch;
    } else if (ch === '}' || ch === ']') {
      d--;
      buf += ch;
    } else if (ch === ',' && d === 0) {
      pairs.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim() !== '') pairs.push(buf);

  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const keyRaw = pair.slice(0, eq).trim();
    let key = keyRaw;
    if (keyRaw.startsWith('"') && keyRaw.endsWith('"') && keyRaw.length >= 2) {
      key = unescapeBasicString(keyRaw.slice(1, -1));
    } else if (keyRaw.startsWith("'") && keyRaw.endsWith("'") && keyRaw.length >= 2) {
      key = keyRaw.slice(1, -1);
    }
    const valueText = pair.slice(eq + 1);
    const value = parseStringValue(valueText);
    // Only own string values are retained.
    if (key !== '' && value !== null && Object.prototype.hasOwnProperty.call(out, key) === false) {
      out[key] = value;
    }
  }
  return out;
}

function newEntry(name: string): TomlLaunchEntry {
  return {
    name,
    command: null,
    args: [],
    cwd: null,
    url: null,
    explicitTransport: null,
    enabled: true,
    env: {},
  };
}

export function parseTomlLaunchSpec(content: string): Map<string, TomlLaunchEntry> {
  const entries = new Map<string, TomlLaunchEntry>();
  if (typeof content !== 'string' || content.length === 0 || content.length > MAX_TOML_CHARS) {
    return entries;
  }
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let tablePath: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    if (trimmed.startsWith('[[')) {
      // Array-of-tables is not a supported launch table; reset context.
      tablePath = [];
      i++;
      continue;
    }

    if (trimmed.startsWith('[')) {
      const noComment = stripCommentOutsideQuotes(trimmed).trim();
      if (noComment.startsWith('[') && noComment.endsWith(']') && noComment.length >= 2) {
        const inner = noComment.slice(1, -1).trim();
        const segments = parseTableSegments(inner);
        tablePath = segments ?? [];
      } else {
        tablePath = [];
      }
      i++;
      continue;
    }

    const kv = readKeyPath(rawLine);
    if (!kv) {
      i++;
      continue;
    }

    const gathered = gatherValue(lines, i, kv.rest);
    i = gathered.nextLine;
    const valueText = gathered.text;

    const fullPath = [...tablePath, ...kv.segments];
    applyPath(entries, fullPath, valueText);
  }

  return entries;
}

function applyPath(
  entries: Map<string, TomlLaunchEntry>,
  fullPath: string[],
  valueText: string
): void {
  if (fullPath.length < 2 || fullPath[0] !== 'mcp_servers') return;
  const name = fullPath[1];
  if (typeof name !== 'string' || name === '') return;
  const entry = entries.get(name) ?? newEntry(name);

  const rest = fullPath.slice(2);
  if (rest.length === 0) return;

  if (rest.length === 1) {
    const field = rest[0];
    if (field === 'command') {
      const v = parseStringValue(valueText);
      if (v !== null) entry.command = v;
    } else if (field === 'args') {
      entry.args = parseStringArray(valueText);
    } else if (field === 'cwd') {
      const v = parseStringValue(valueText);
      if (v !== null) entry.cwd = v;
    } else if (field === 'url') {
      const v = parseStringValue(valueText);
      if (v !== null) entry.url = v;
    } else if (field === 'type' || field === 'transport') {
      const v = parseStringValue(valueText);
      if (v !== null) entry.explicitTransport = v;
    } else if (field === 'enabled') {
      const v = parseBoolValue(valueText);
      if (v !== null) entry.enabled = v;
    } else if (field === 'disabled') {
      const v = parseBoolValue(valueText);
      if (v === true) entry.enabled = false;
      else if (v === false) entry.enabled = true;
    } else if (field === 'env') {
      const inline = parseInlineStringTable(valueText);
      for (const [k, v] of Object.entries(inline)) {
        if (!Object.prototype.hasOwnProperty.call(entry.env, k)) entry.env[k] = v;
      }
    }
    // Any other single field is ignored.
  } else if (rest.length === 2 && rest[0] === 'env') {
    // [mcp_servers.<name>.env] KEY = "value" (or dotted env key).
    const envKey = rest[1];
    const v = parseStringValue(valueText);
    if (envKey !== '' && v !== null) entry.env[envKey] = v;
  }
  // All deeper / unrelated subtables are ignored.

  entries.set(name, entry);
}

export function parseTomlLaunchServer(
  content: string,
  serverName: string
): TomlLaunchEntry | null {
  const all = parseTomlLaunchSpec(content);
  return all.get(serverName) ?? null;
}
