// Pure-JS YAML frontmatter parser (BOM stripping, LF normalization, quoted colons, URLs, lists, block scalars, nested mappings)

export type FrontmatterArray = FrontmatterValue[];

export interface FrontmatterMapping {
  [key: string]: FrontmatterValue;
}

export type FrontmatterValue = string | boolean | number | FrontmatterArray | FrontmatterMapping;

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  valid: boolean;
  data: Record<string, FrontmatterValue>;
  body: string;
  bodyStartLine: number; // 1-based line number in LF-normalized content
}

function createMapping(): FrontmatterMapping {
  return {};
}

function setMappingValue(map: FrontmatterMapping, key: string, value: FrontmatterValue): void {
  // Use defineProperty so YAML keys like "__proto__" become safe own data properties
  // instead of invoking Object.prototype.__proto__.
  Object.defineProperty(map, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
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

function parseQuotedString(trimmed: string): { value: string; valid: boolean } | null {
  if (trimmed.startsWith('"')) {
    let out = '';
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) return { value: '', valid: false };
        const next = trimmed[++i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '\\') out += '\\';
        else if (next === '"') out += '"';
        else if (next === '/') out += '/';
        else out += next;
        continue;
      }
      if (ch === '"') {
        return i === trimmed.length - 1
          ? { value: out, valid: true }
          : { value: '', valid: false };
      }
      out += ch;
    }
    return { value: '', valid: false };
  }

  if (trimmed.startsWith("'")) {
    let out = '';
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        return i === trimmed.length - 1
          ? { value: out, valid: true }
          : { value: '', valid: false };
      }
      out += ch;
    }
    return { value: '', valid: false };
  }

  return null;
}

function parseScalar(rawInput: string): { value: string | boolean | number; valid: boolean } {
  const trimmed = stripInlineComment(rawInput).trim();
  if (trimmed === '') return { value: '', valid: true };

  const quoted = parseQuotedString(trimmed);
  if (quoted) return quoted;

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

function splitFlowEntries(inner: string): { entries: string[]; valid: boolean } {
  const entries: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && inDouble) {
      current += ch;
      if (i + 1 < inner.length) current += inner[++i];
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
    if (!inSingle && !inDouble) {
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        if (depth === 0) return { entries: [], valid: false };
        depth--;
      }
      if (ch === ',' && depth === 0) {
        entries.push(current);
        current = '';
        continue;
      }
    }
    current += ch;
  }

  if (inSingle || inDouble || depth !== 0) return { entries: [], valid: false };
  entries.push(current);
  return { entries, valid: true };
}

function findFlowColon(entry: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && entry[i + 1] === "'") {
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
    if (ch === ':' && !inSingle && !inDouble) return i;
  }
  return -1;
}

function parseFlowKey(raw: string): { key: string; valid: boolean } {
  const trimmed = raw.trim();
  if (trimmed === '') return { key: '', valid: false };
  const quoted = parseQuotedString(trimmed);
  if (quoted) return { key: quoted.value, valid: quoted.valid };
  if (/[{}[\],]/.test(trimmed)) return { key: '', valid: false };
  if (/^[&*!|>]/.test(trimmed)) return { key: '', valid: false };
  return { key: trimmed, valid: true };
}

function parseFlowSequence(rawInput: string): { value: FrontmatterArray; valid: boolean } {
  const raw = rawInput.trim();
  const items: FrontmatterArray = [];
  if (!raw.startsWith('[') || !raw.endsWith(']')) return { value: items, valid: false };
  const inner = raw.slice(1, -1).trim();
  if (inner === '') return { value: items, valid: true };

  const split = splitFlowEntries(inner);
  if (!split.valid) return { value: items, valid: false };

  let valid = true;
  for (let idx = 0; idx < split.entries.length; idx++) {
    const entry = split.entries[idx].trim();
    if (entry === '') {
      if (idx === split.entries.length - 1 && idx > 0) continue;
      valid = false;
      continue;
    }
    const parsed = parseFlowValue(entry);
    if (!parsed.valid) valid = false;
    if (typeof parsed.value === 'string' || typeof parsed.value === 'boolean' || typeof parsed.value === 'number') {
      items.push(String(parsed.value));
    } else {
      items.push(parsed.value);
    }
  }
  return { value: items, valid };
}

function isUnsupportedFlowPlainScalar(raw: string): boolean {
  if (/^[&*!|>]/.test(raw)) return true;
  if (/[{}[\]]/.test(raw)) return true;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === ':' && (i === raw.length - 1 || raw[i + 1] === ' ' || raw[i + 1] === '\t')) {
      return true;
    }
  }
  return false;
}

function parseFlowValue(rawInput: string): { value: FrontmatterValue; valid: boolean } {
  const raw = rawInput.trim();
  if (raw === '') return { value: '', valid: true };
  if (raw.startsWith('{')) {
    const mapping = parseFlowMapping(raw);
    return { value: mapping.value, valid: mapping.valid };
  }
  if (raw.startsWith('[')) {
    const sequence = parseFlowSequence(raw);
    return { value: sequence.value, valid: sequence.valid };
  }
  if (!raw.startsWith('"') && !raw.startsWith("'") && isUnsupportedFlowPlainScalar(raw)) {
    return { value: '', valid: false };
  }
  const scalar = parseScalar(raw);
  return { value: scalar.value, valid: scalar.valid };
}

function parseFlowMapping(rawInput: string): { value: FrontmatterMapping; valid: boolean } {
  const raw = rawInput.trim();
  const map = createMapping();
  if (!raw.startsWith('{') || !raw.endsWith('}')) return { value: map, valid: false };
  const inner = raw.slice(1, -1).trim();
  if (inner === '') return { value: map, valid: true };

  const split = splitFlowEntries(inner);
  if (!split.valid) return { value: map, valid: false };

  let valid = true;
  for (let idx = 0; idx < split.entries.length; idx++) {
    const entry = split.entries[idx].trim();
    if (entry === '') {
      // YAML allows a single trailing comma in flow mappings.
      if (idx === split.entries.length - 1 && idx > 0) continue;
      valid = false;
      continue;
    }
    const colon = findFlowColon(entry);
    if (colon < 0) {
      valid = false;
      continue;
    }
    const keyParsed = parseFlowKey(entry.slice(0, colon));
    if (!keyParsed.valid) {
      valid = false;
      continue;
    }
    const valueParsed = parseFlowValue(entry.slice(colon + 1));
    if (!valueParsed.valid) valid = false;
    setMappingValue(map, keyParsed.key, valueParsed.value);
  }
  return { value: map, valid };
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
        if (key.startsWith('"') || key.startsWith("'")) {
          const parsed = parseQuotedString(key);
          if (!parsed || !parsed.valid) return null;
          key = parsed.value;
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
  parentIndent: number,
): { value: string; nextIndex: number; valid: boolean } {
  const style = indicator[0]; // '>' or '|'
  const chomp = indicator.length > 1 ? indicator[1] : ''; // '-' or '+' or ''

  const collected: string[] = [];
  let blockIndent: number | null = null;
  let valid = true;
  let i = startIndex;

  while (i < fmLines.length) {
    const line = fmLines[i];
    if (line.trim() === '') {
      collected.push('');
      i++;
      continue;
    }
    let spaces = 0;
    while (spaces < line.length && line[spaces] === ' ') spaces++;
    const nextChar = line[spaces];
    if (blockIndent === null) {
      if (spaces <= parentIndent) {
        if (nextChar === '\t') valid = false;
        break;
      }
      blockIndent = spaces;
    } else if (spaces < blockIndent) {
      if (nextChar === '\t') valid = false;
      break;
    }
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

  return { value: result, nextIndex: i, valid };
}

/**
 * Consume a legal YAML multi-line *plain* scalar continuation.
 *
 * Plain scalars may start on the same line as their key (`description: inline`)
 * or on the following lines (`description:` with deeper-indented prose).
 * Continuation lines must be indented strictly beyond the key's mapping indent.
 * Folding follows YAML rules: adjacent non-empty lines join with a single space;
 * each blank line contributes a newline (so two blank lines yield `\n\n`).
 *
 * A continuation line that itself carries a mapping colon (`key: value`) is not
 * legal inside a plain scalar (Psych: "mapping values are not allowed in this
 * context"), so the result is flagged invalid while indexing stays consistent.
 */
function consumePlainScalarContinuation(
  fmLines: string[],
  startIndex: number,
  parentIndent: number,
  initialValue: string,
): { value: string; nextIndex: number; valid: boolean; hasContent: boolean } {
  const collected: string[] = [];
  let i = startIndex;
  let valid = true;
  let hasContent = false;

  while (i < fmLines.length) {
    const line = fmLines[i];
    if (isBlankLine(line)) {
      collected.push('');
      i++;
      continue;
    }
    if (isCommentLine(line)) {
      i++;
      continue;
    }
    const leading = leadingIndent(line);
    if (leading.hasTab) {
      // Tabs are illegal indentation in YAML.
      valid = false;
      i++;
      continue;
    }
    if (leading.indent <= parentIndent) break;

    const content = line.slice(leading.indent).trim();
    if (splitKeyValue(content)) {
      valid = false;
    }
    collected.push(content);
    hasContent = true;
    i++;
  }

  while (collected.length > 0 && collected[collected.length - 1] === '') {
    collected.pop();
  }
  // With no inline text, blank lines before the first content line are ignored
  // (YAML does not emit a leading newline for an empty-valued key).
  if (initialValue === '') {
    while (collected.length > 0 && collected[0] === '') {
      collected.shift();
    }
  }

  const lines = initialValue ? [initialValue, ...collected] : collected;
  const value = lines.length > 0 ? foldBlockLines(lines) : initialValue;
  return { value, nextIndex: i, valid, hasContent };
}

interface ValueParseResult<T> {
  value: T;
  nextIndex: number;
  valid: boolean;
}

function isBlankLine(line: string): boolean {
  return line.trim() === '';
}

function isCommentLine(line: string): boolean {
  return line.trimStart().startsWith('#');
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
): ValueParseResult<FrontmatterArray> {
  const items: FrontmatterArray = [];
  let valid = true;
  let i = startIndex;

  while (i < fmLines.length) {
    const line = fmLines[i];
    if (isBlankLine(line)) {
      i++;
      continue;
    }
    const leading = leadingIndent(line);
    if (leading.hasTab) {
      valid = false;
      i++;
      continue;
    }
    if (isCommentLine(line)) {
      i++;
      continue;
    }
    if (leading.indent < indent) break;
    if (leading.indent > indent) {
      // Over-indented content is not owned by a preceding scalar item.
      valid = false;
      i++;
      continue;
    }
    const trimmed = line.slice(leading.indent);
    if (!isSequenceItemStart(trimmed)) break;

    const afterDash = trimmed.slice(1);
    let sep = 0;
    while (sep < afterDash.length && (afterDash[sep] === ' ' || afterDash[sep] === '\t')) sep++;
    const rest = afterDash.slice(sep);
    const restNoComment = stripInlineComment(rest).trim();

    if (restNoComment === '') {
      // Bare "-" item: may own an indented nested block, but not a sibling item.
      let j = i + 1;
      while (j < fmLines.length) {
        const next = fmLines[j];
        if (isBlankLine(next)) {
          j++;
          continue;
        }
        const nextLeading = leadingIndent(next);
        if (nextLeading.hasTab) break;
        if (isCommentLine(next)) {
          j++;
          continue;
        }
        break;
      }
      if (j < fmLines.length) {
        const nextLeading = leadingIndent(fmLines[j]);
        if (!nextLeading.hasTab && nextLeading.indent > indent) {
          const nextTrimmed = fmLines[j].slice(nextLeading.indent);
          const child = isSequenceItemStart(nextTrimmed)
            ? parseBlockSequence(fmLines, j, nextLeading.indent)
            : parseBlockMapping(fmLines, j, nextLeading.indent);
          if (!child.valid) valid = false;
          items.push(child.value);
          i = child.nextIndex;
          continue;
        }
      }
      items.push('');
      i++;
      continue;
    }

    if (/^[|>][+-]?$/.test(restNoComment)) {
      const block = consumeBlockScalar(fmLines, i + 1, restNoComment, indent);
      if (!block.valid) valid = false;
      items.push(block.value);
      i = block.nextIndex;
      continue;
    }

    if (restNoComment.startsWith('[')) {
      const listParsed = parseInlineList(restNoComment);
      if (!listParsed.valid) valid = false;
      items.push(listParsed.items);
      i++;
      continue;
    }

    if (restNoComment.startsWith('{')) {
      const flow = parseFlowMapping(restNoComment);
      if (!flow.valid) valid = false;
      items.push(flow.value);
      i++;
      continue;
    }

    const kv = splitKeyValue(rest);
    if (kv) {
      const contentIndent = leading.indent + 1 + sep;
      const entry = parseMappingEntry(fmLines, kv, contentIndent, i + 1);
      const map = createMapping();
      setMappingValue(map, entry.key, entry.value);
      if (!entry.valid) valid = false;
      const continuation = parseBlockMapping(fmLines, entry.nextIndex, contentIndent);
      if (!continuation.valid) valid = false;
      for (const [key, value] of Object.entries(continuation.value)) {
        setMappingValue(map, key, value);
      }
      items.push(map);
      i = continuation.nextIndex;
      continue;
    }

    const scalar = parseScalar(rest);
    if (!scalar.valid) valid = false;
    items.push(String(scalar.value));
    i++;
  }

  return { value: items, nextIndex: i, valid };
}

interface MappingEntryResult {
  key: string;
  value: FrontmatterValue;
  nextIndex: number;
  valid: boolean;
}

function parseMappingEntry(
  fmLines: string[],
  kv: { key: string; rest: string },
  parentIndent: number,
  childStartIndex: number,
): MappingEntryResult {
  const { key } = kv;
  const rawVal = stripInlineComment(kv.rest).trim();

  if (/^[|>][+-]?$/.test(rawVal)) {
    const block = consumeBlockScalar(fmLines, childStartIndex, rawVal, parentIndent);
    return { key, value: block.value, nextIndex: block.nextIndex, valid: block.valid };
  }

  if (rawVal === '') {
    const child = parseBlockValue(fmLines, childStartIndex, parentIndent);
    return { key, value: child.value, nextIndex: child.nextIndex, valid: child.valid };
  }

  if (rawVal.startsWith('[')) {
    const listParsed = parseInlineList(rawVal);
    return { key, value: listParsed.items, nextIndex: childStartIndex, valid: listParsed.valid };
  }

  if (rawVal.startsWith('{')) {
    const flow = parseFlowMapping(rawVal);
    return { key, value: flow.value, nextIndex: childStartIndex, valid: flow.valid };
  }

  const scalar = parseScalar(kv.rest);
  if (!scalar.valid) {
    return { key, value: scalar.value, nextIndex: childStartIndex, valid: false };
  }

  // Quoted scalars and flow/block indicators cannot gain plain-scalar
  // continuation lines; only an unquoted inline plain scalar may fold.
  const isQuoted = rawVal.startsWith('"') || rawVal.startsWith("'");
  if (isQuoted || childStartIndex >= fmLines.length) {
    return { key, value: scalar.value, nextIndex: childStartIndex, valid: true };
  }

  const continuation = consumePlainScalarContinuation(
    fmLines,
    childStartIndex,
    parentIndent,
    String(scalar.value),
  );
  // No deeper-indented content: preserve the original scalar type and the prior
  // nextIndex so the parent mapping keeps processing the next sibling.
  if (!continuation.hasContent) {
    return { key, value: scalar.value, nextIndex: childStartIndex, valid: scalar.valid };
  }
  return {
    key,
    value: continuation.value,
    nextIndex: continuation.nextIndex,
    valid: continuation.valid,
  };
}

function parseBlockMapping(
  fmLines: string[],
  startIndex: number,
  indent: number,
): ValueParseResult<FrontmatterMapping> {
  const map = createMapping();
  let valid = true;
  let i = startIndex;

  while (i < fmLines.length) {
    const rawLine = fmLines[i];
    if (isBlankLine(rawLine)) {
      i++;
      continue;
    }

    const leading = leadingIndent(rawLine);
    if (leading.hasTab) {
      valid = false;
      i++;
      continue;
    }
    if (isCommentLine(rawLine)) {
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

    const entry = parseMappingEntry(fmLines, kv, indent, i + 1);
    setMappingValue(map, entry.key, entry.value);
    if (!entry.valid) valid = false;
    i = entry.nextIndex;
  }

  return { value: map, nextIndex: i, valid };
}

function parseBlockValue(
  fmLines: string[],
  startIndex: number,
  parentIndent: number,
): ValueParseResult<FrontmatterValue> {
  let j = startIndex;
  while (j < fmLines.length) {
    const line = fmLines[j];
    if (isBlankLine(line)) {
      j++;
      continue;
    }
    const leading = leadingIndent(line);
    if (leading.hasTab) {
      return { value: '', nextIndex: startIndex, valid: true };
    }
    if (isCommentLine(line)) {
      j++;
      continue;
    }
    break;
  }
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
    // A deeper-indented first line that is not a mapping entry is the start of
    // a legal multi-line plain scalar (e.g. a wrapped `description:`). Quoted
    // and flow/block-indicator lines keep the previous mapping-based handling.
    const startsScalarIndicator = /^["'[{|>]/.test(trimmed);
    if (!splitKeyValue(trimmed) && !startsScalarIndicator) {
      const scalar = consumePlainScalarContinuation(fmLines, j, parentIndent, '');
      return { value: scalar.value, nextIndex: scalar.nextIndex, valid: scalar.valid };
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
