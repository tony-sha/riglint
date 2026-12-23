// Pure-JS YAML frontmatter parser (BOM stripping, LF normalization, quoted colons, URLs, lists, block scalars, nested mappings)

export interface FrontmatterMapping {
  [key: string]: FrontmatterValue;
}

export type FrontmatterValue = string | string[] | boolean | number | FrontmatterMapping;

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  valid: boolean;
  data: Record<string, FrontmatterValue>;
  body: string;
  bodyStartLine: number; // 1-based line number in LF-normalized content
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && raw[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t') {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw;
}

function unquoteDouble(inner: string): string {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      i++;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === '\\') out += '\\';
      else if (next === '"') out += '"';
      else if (next === '/') out += '/';
      else out += next;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseScalar(rawInput: string): { value: string | boolean | number; valid: boolean } {
  const trimmed = stripInlineComment(rawInput).trim();
  if (trimmed === '') return { value: '', valid: true };

  if (trimmed.startsWith('"')) {
    // Must end with unescaped double quote
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      return { value: '', valid: false };
    }
    let backslashes = 0;
    for (let i = trimmed.length - 2; i >= 1 && trimmed[i] === '\\'; i--) {
      backslashes++;
    }
    if (backslashes % 2 === 1) {
      return { value: '', valid: false };
    }
    return { value: unquoteDouble(trimmed.slice(1, -1)), valid: true };
  }

  if (trimmed.startsWith("'")) {
    if (trimmed.length < 2 || !trimmed.endsWith("'")) {
      return { value: '', valid: false };
    }
    return { value: trimmed.slice(1, -1).replace(/''/g, "'"), valid: true };
  }

  if (trimmed === 'true') return { value: true, valid: true };
  if (trimmed === 'false') return { value: false, valid: true };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    return { value: Number(trimmed), valid: true };
  }

  return { value: trimmed, valid: true };
}

function parseInlineList(raw: string): { items: string[]; valid: boolean } {
  if (!raw.startsWith('[') || !raw.endsWith(']')) {
    return { items: [], valid: false };
  }
  const inner = raw.slice(1, -1).trim();
  if (inner === '') return { items: [], valid: true };

  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && inDouble) {
      current += ch;
      if (i + 1 < inner.length) {
        current += inner[++i];
      }
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && inner[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === ',' && !inSingle && !inDouble) {
      const parsed = parseScalar(current);
      if (!parsed.valid) return { items: [], valid: false };
      items.push(String(parsed.value));
      current = '';
      continue;
    }
    current += ch;
  }

  if (inSingle || inDouble) return { items: [], valid: false };
  const last = current.trim();
  if (last !== '') {
    const parsed = parseScalar(current);
    if (!parsed.valid) return { items: [], valid: false };
    items.push(String(parsed.value));
  }
  return { items, valid: true };
}

function splitKeyValue(line: string): { key: string; rest: string } | null {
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
    if (ch === ':' && !inSingle && !inDouble) {
      const next = i + 1 < line.length ? line[i + 1] : '';
      if (next === '' || next === ' ' || next === '\t') {
        let key = line.slice(0, i).trim();
        if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) {
          key = unquoteDouble(key.slice(1, -1));
        } else if (key.length >= 2 && key.startsWith("'") && key.endsWith("'")) {
          key = key.slice(1, -1).replace(/''/g, "'");
        }
        if (!key) return null;
        return { key, rest: line.slice(i + 1) };
      }
    }
  }
  return null;
}

function foldBlockLines(lines: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') {
      parts.push('\n');
    } else if (i > 0 && lines[i - 1] !== '') {
      parts.push(' ' + line);
    } else {
      parts.push(line);
    }
  }
  return parts.join('');
}

function consumeBlockScalar(
  fmLines: string[],
  startIndex: number,
  indicator: string,
): { value: string; nextIndex: number } {
  const style = indicator[0]; // '>' or '|'
  const chomp = indicator.length > 1 ? indicator[1] : ''; // '-' or '+' or ''

  const collected: string[] = [];
  let blockIndent: number | null = null;
  let i = startIndex;

  while (i < fmLines.length) {
    const line = fmLines[i];
    if (line.trim() === '') {
      collected.push('');
      i++;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (blockIndent === null) {
      if (indent === 0) break;
      blockIndent = indent;
    }
    if (indent < blockIndent) break;
    collected.push(line.slice(blockIndent));
    i++;
  }

  let trailingEmpty = 0;
  while (collected.length > 0 && collected[collected.length - 1] === '') {
    collected.pop();
    trailingEmpty++;
  }

  let result = style === '>' ? foldBlockLines(collected) : collected.join('\n');
  if (chomp === '+') {
    result += '\n'.repeat(trailingEmpty + (collected.length > 0 ? 1 : 0));
  } else if (chomp === '-') {
    // Strip trailing newline
  } else if (collected.length > 0) {
    result += '\n';
  }

  return { value: result, nextIndex: i };
}

interface ValueParseResult<T> {
  value: T;
  nextIndex: number;
  valid: boolean;
}

function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('#');
}

function leadingIndent(line: string): { indent: number; hasTab: boolean } {
  let indent = 0;
  let hasTab = false;
  while (indent < line.length && (line[indent] === ' ' || line[indent] === '\t')) {
    if (line[indent] === '\t') hasTab = true;
    indent++;
  }
  return { indent, hasTab };
}

function isSequenceItemStart(trimmed: string): boolean {
  return trimmed === '-' || /^-[ \t]/.test(trimmed);
}

function parseBlockSequence(
  fmLines: string[],
  startIndex: number,
  indent: number,
): ValueParseResult<string[]> {
  const items: string[] = [];
  let valid = true;
  let i = startIndex;

  while (i < fmLines.length) {
    const line = fmLines[i];
    if (isBlankOrComment(line)) {
      i++;
      continue;
    }
    const leading = leadingIndent(line);
    if (leading.hasTab) {
      valid = false;
      i++;
      continue;
    }
    if (leading.indent < indent) break;
    if (leading.indent > indent) {
      // Over-indented content is not a valid scalar sequence item.
      valid = false;
      i++;
      continue;
    }
    const trimmed = line.slice(leading.indent);
    const match = /^-(?:[ \t]+(.*))?$/.exec(trimmed);
    if (!match) break;
    const itemParsed = parseScalar(match[1] ?? '');
    if (!itemParsed.valid) valid = false;
    items.push(String(itemParsed.value));
    i++;
  }

  return { value: items, nextIndex: i, valid };
}

function parseBlockMapping(
  fmLines: string[],
  startIndex: number,
  indent: number,
): ValueParseResult<FrontmatterMapping> {
  const map: FrontmatterMapping = {};
  let valid = true;
  let i = startIndex;

  while (i < fmLines.length) {
    const rawLine = fmLines[i];
    if (isBlankOrComment(rawLine)) {
      i++;
      continue;
    }

    const leading = leadingIndent(rawLine);
    if (leading.hasTab) {
      valid = false;
      i++;
      continue;
    }
    if (leading.indent < indent) break;
    if (leading.indent > indent) {
      // Unexpected indented line not owned by a nested value
      valid = false;
      i++;
      continue;
    }

    const line = rawLine.slice(leading.indent);
    if (isSequenceItemStart(line)) {
      valid = false;
      i++;
      continue;
    }

    const kv = splitKeyValue(line);
    if (!kv) {
      valid = false;
      i++;
      continue;
    }

    const { key } = kv;
    const rawVal = stripInlineComment(kv.rest).trim();

    if (/^[|>][+-]?$/.test(rawVal)) {
      const block = consumeBlockScalar(fmLines, i + 1, rawVal);
      map[key] = block.value;
      i = block.nextIndex;
      continue;
    }

    if (rawVal === '') {
      const child = parseBlockValue(fmLines, i + 1, indent);
      if (!child.valid) valid = false;
      map[key] = child.value;
      i = child.nextIndex;
      continue;
    }

    if (rawVal.startsWith('[')) {
      const listParsed = parseInlineList(rawVal);
      if (!listParsed.valid) valid = false;
      map[key] = listParsed.items;
      i++;
      continue;
    }

    if (rawVal === '{}') {
      map[key] = {};
      i++;
      continue;
    }

    const scalar = parseScalar(kv.rest);
    if (!scalar.valid) valid = false;
    map[key] = scalar.value;
    i++;
  }

  return { value: map, nextIndex: i, valid };
}

function parseBlockValue(
  fmLines: string[],
  startIndex: number,
  parentIndent: number,
): ValueParseResult<FrontmatterValue> {
  let j = startIndex;
  while (j < fmLines.length && isBlankOrComment(fmLines[j])) j++;
  if (j >= fmLines.length) {
    return { value: '', nextIndex: startIndex, valid: true };
  }

  const leading = leadingIndent(fmLines[j]);
  if (leading.hasTab) {
    return { value: '', nextIndex: startIndex, valid: true };
  }

  const trimmed = fmLines[j].slice(leading.indent);
  const isSequence = isSequenceItemStart(trimmed);

  if (leading.indent > parentIndent) {
    if (isSequence) {
      const seq = parseBlockSequence(fmLines, j, leading.indent);
      return { value: seq.value, nextIndex: seq.nextIndex, valid: seq.valid };
    }
    const map = parseBlockMapping(fmLines, j, leading.indent);
    return { value: map.value, nextIndex: map.nextIndex, valid: map.valid };
  }

  // YAML permits a block sequence to be indented at the same level as its key.
  if (leading.indent === parentIndent && isSequence) {
    const seq = parseBlockSequence(fmLines, j, leading.indent);
    return { value: seq.value, nextIndex: seq.nextIndex, valid: seq.valid };
  }

  return { value: '', nextIndex: startIndex, valid: true };
}

export function parseFrontmatter(content: string): ParsedFrontmatter {
  const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const normalized = withoutBom.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0])) {
    return {
      hasFrontmatter: false,
      valid: true,
      data: {},
      body: normalized,
      bodyStartLine: 1,
    };
  }

  let closingIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closingIdx = i;
      break;
    }
  }

  if (closingIdx === -1) {
    return {
      hasFrontmatter: true,
      valid: false,
      data: {},
      body: normalized,
      bodyStartLine: 1,
    };
  }

  const fmLines = lines.slice(1, closingIdx);
  const bodyLines = lines.slice(closingIdx + 1);
  const body = bodyLines.join('\n');
  const bodyStartLine = closingIdx + 2;

  const parsed = parseBlockMapping(fmLines, 0, 0);

  return {
    hasFrontmatter: true,
    valid: parsed.valid,
    data: parsed.value,
    body,
    bodyStartLine,
  };
}
