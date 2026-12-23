// Deterministic single linear-pass BPE-calibrated token estimator (zero backtracking regexes)

export const TOKEN_ESTIMATOR_VERSION = 'heuristic-v1';

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||   // CJK Unified Ideographs
    (cp >= 0x3400 && cp <= 0x4dbf) ||   // CJK Extension A
    (cp >= 0x3040 && cp <= 0x309f) ||   // Hiragana
    (cp >= 0x30a0 && cp <= 0x30ff) ||   // Katakana
    (cp >= 0xac00 && cp <= 0xd7af) ||   // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) ||   // CJK Compatibility Ideographs
    (cp >= 0x20000 && cp <= 0x2a6df)    // CJK Extension B
  );
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function estimateWordRunTokens(text: string, start: number, end: number): number {
  let tokens = 0;
  let chunkStart = start;
  for (let i = start + 1; i < end; i++) {
    const prev = text.charCodeAt(i - 1);
    const curr = text.charCodeAt(i);
    const next = i + 1 < end ? text.charCodeAt(i + 1) : 0;
    // Split on camelCase: lower -> Upper, or acronym boundary: Upper -> Upper+lower (e.g. HTTPServer -> HTTP | Server)
    if ((isAsciiLower(prev) && isAsciiUpper(curr)) || (isAsciiUpper(prev) && isAsciiUpper(curr) && isAsciiLower(next))) {
      const len = i - chunkStart;
      tokens += len <= 4 ? 1 : Math.ceil(len / 4.2);
      chunkStart = i;
    }
  }
  const tailLen = end - chunkStart;
  if (tailLen > 0) {
    tokens += tailLen <= 4 ? 1 : Math.ceil(tailLen / 4.2);
  }
  return tokens;
}

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;

  const normalized = text.replace(/\r\n?/g, '\n');
  const len = normalized.length;
  let total = 0;
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    const code = normalized.charCodeAt(i);

    if (code === 10) {
      total += 0.5;
      i++;
      atLineStart = true;
      continue;
    }

    if (code === 32 || code === 9) {
      let runEnd = i + 1;
      let width = code === 9 ? 4 : 1;
      while (runEnd < len) {
        const c = normalized.charCodeAt(runEnd);
        if (c === 32) {
          width += 1;
          runEnd++;
        } else if (c === 9) {
          width += 4;
          runEnd++;
        } else {
          break;
        }
      }
      // Leading indentation or multi-space runs consume tokens; single inter-word space folds into adjacent word token.
      if (atLineStart || width >= 2) {
        total += Math.ceil(width / 4);
      }
      i = runEnd;
      continue;
    }

    atLineStart = false;

    if (isAsciiLetter(code)) {
      let runEnd = i + 1;
      while (runEnd < len && isAsciiLetter(normalized.charCodeAt(runEnd))) {
        runEnd++;
      }
      total += estimateWordRunTokens(normalized, i, runEnd);
      i = runEnd;
      continue;
    }

    if (isAsciiDigit(code)) {
      let runEnd = i + 1;
      while (runEnd < len && isAsciiDigit(normalized.charCodeAt(runEnd))) {
        runEnd++;
      }
      total += Math.ceil((runEnd - i) / 3);
      i = runEnd;
      continue;
    }

    const cp = normalized.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (isCjkCodePoint(cp)) {
      total += 1.55;
      i += step;
      continue;
    }

    // Punctuation / symbols run (non-whitespace, non-ASCII-alnum, non-CJK)
    let runEnd = i + step;
    let punctCount = 1;
    while (runEnd < len) {
      const nextCode = normalized.charCodeAt(runEnd);
      if (isWhitespace(nextCode) || isAsciiLetter(nextCode) || isAsciiDigit(nextCode)) {
        break;
      }
      const nextCp = normalized.codePointAt(runEnd)!;
      if (isCjkCodePoint(nextCp)) {
        break;
      }
      punctCount++;
      runEnd += nextCp > 0xffff ? 2 : 1;
    }
    total += punctCount <= 2 ? 1 : Math.ceil(punctCount / 2);
    i = runEnd;
  }

  return Math.ceil(total);
}
