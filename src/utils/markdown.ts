// Fence-aware Markdown line scanner (zero backtracking regexes, LF-normalized)

export interface MarkdownHeading {
  level: number;
  text: string;
  line: number; // 1-based
}

export interface MarkdownLink {
  text: string;
  target: string;
  line: number; // 1-based
  isImage: boolean;
}

export interface MarkdownInlineCode {
  code: string;
  line: number; // 1-based
}

export interface MarkdownCodeBlock {
  lang: string;
  content: string;
  startLine: number; // 1-based opening fence line
  endLine: number;   // 1-based closing fence line (or last line if unclosed)
  isShell: boolean;
}

export interface MarkdownParagraph {
  text: string;
  startLine: number; // 1-based
  endLine: number;   // 1-based
}

export interface ScannedMarkdown {
  lines: string[];
  headings: MarkdownHeading[];
  links: MarkdownLink[];
  inlineCode: MarkdownInlineCode[];
  codeBlocks: MarkdownCodeBlock[];
  paragraphs: MarkdownParagraph[];
  policyText: string; // non-fenced, HTML comments & blockquotes stripped
}

const SHELL_LANGS = new Set(['', 'bash', 'sh', 'zsh', 'shell']);

export function stripHtmlComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('<!--', i);
    if (start === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = text.indexOf('-->', start + 4);
    if (end === -1) {
      // Preserve newlines from unclosed comment? Drop remainder.
      break;
    }
    // Preserve newline count so line numbers remain aligned
    const chunk = text.slice(start, end + 3);
    for (let k = 0; k < chunk.length; k++) {
      if (chunk.charCodeAt(k) === 10) out += '\n';
    }
    i = end + 3;
  }
  return out;
}

export function stripBlockquotes(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^[ \t]*>/.test(lines[i])) {
      kept.push('');
    } else {
      kept.push(lines[i]);
    }
  }
  return kept.join('\n');
}

function parseOpeningFence(line: string): { char: string; len: number; lang: string } | null {
  const match = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1];
  const info = match[2];
  // Backtick info strings must not contain backticks (CommonMark)
  if (fence[0] === '`' && info.includes('`')) return null;
  const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return { char: fence[0], len: fence.length, lang };
}

function isClosingFence(line: string, fenceChar: string, minLen: number): boolean {
  const match = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const seq = match[1];
  return seq[0] === fenceChar && seq.length >= minLen;
}

function scanInlineOnLine(
  rawLine: string,
  lineNumber: number,
  links: MarkdownLink[],
  inlineCode: MarkdownInlineCode[],
): void {
  const len = rawLine.length;
  let i = 0;
  // Track code spans so links inside inline code are NOT extracted as links
  while (i < len) {
    const ch = rawLine[i];

    // Escaped character
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === '`') {
      let tickEnd = i + 1;
      while (tickEnd < len && rawLine[tickEnd] === '`') tickEnd++;
      const tickCount = tickEnd - i;
      let search = tickEnd;
      let closeIdx = -1;
      while (search < len) {
        const nextTick = rawLine.indexOf('`', search);
        if (nextTick === -1) break;
        let runEnd = nextTick + 1;
        while (runEnd < len && rawLine[runEnd] === '`') runEnd++;
        if (runEnd - nextTick === tickCount) {
          closeIdx = nextTick;
          break;
        }
        search = runEnd;
      }
      if (closeIdx !== -1) {
        const inner = rawLine.slice(tickEnd, closeIdx).trim();
        inlineCode.push({ code: inner, line: lineNumber });
        i = closeIdx + tickCount;
        continue;
      }
      i = tickEnd;
      continue;
    }

    // Markdown link or image: [text](target) / ![alt](target)
    if (ch === '[' || (ch === '!' && i + 1 < len && rawLine[i + 1] === '[')) {
      const isImage = ch === '!';
      const openBracket = isImage ? i + 1 : i;
      // Find matching ']'
      let depth = 1;
      let k = openBracket + 1;
      let closeBracket = -1;
      while (k < len) {
        if (rawLine[k] === '\\' && k + 1 < len) {
          k += 2;
          continue;
        }
        if (rawLine[k] === '[') depth++;
        else if (rawLine[k] === ']') {
          depth--;
          if (depth === 0) {
            closeBracket = k;
            break;
          }
        }
        k++;
      }

      if (closeBracket !== -1 && closeBracket + 1 < len && rawLine[closeBracket + 1] === '(') {
        let p = closeBracket + 2;
        while (p < len && (rawLine[p] === ' ' || rawLine[p] === '\t')) p++;
        let target = '';
        let closeParen = -1;

        if (p < len && rawLine[p] === '<') {
          const endAngle = rawLine.indexOf('>', p + 1);
          if (endAngle !== -1) {
            target = rawLine.slice(p + 1, endAngle);
            let q = endAngle + 1;
            while (q < len && rawLine[q] !== ')') q++;
            if (q < len) closeParen = q;
          }
        } else {
          let parenDepth = 0;
          let t = p;
          while (t < len) {
            const c = rawLine[t];
            if (c === '\\' && t + 1 < len) {
              t += 2;
              continue;
            }
            if (c === '(') {
              parenDepth++;
            } else if (c === ')') {
              if (parenDepth === 0) {
                closeParen = t;
                break;
              }
              parenDepth--;
            } else if (parenDepth === 0 && (c === ' ' || c === '\t')) {
              // Optional title follows destination
              target = rawLine.slice(p, t);
              const q = rawLine.indexOf(')', t + 1);
              if (q !== -1) closeParen = q;
              break;
            }
            t++;
          }
          if (target === '' && closeParen !== -1) {
            target = rawLine.slice(p, closeParen);
          }
        }

        if (closeParen !== -1) {
          const text = rawLine.slice(openBracket + 1, closeBracket);
          links.push({
            text,
            target: target.trim(),
            line: lineNumber,
            isImage,
          });
          i = closeParen + 1;
          continue;
        }
      }
    }

    i++;
  }
}

export function scanMarkdown(content: string): ScannedMarkdown {
  const normalized = content.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  const headings: MarkdownHeading[] = [];
  const links: MarkdownLink[] = [];
  const inlineCode: MarkdownInlineCode[] = [];
  const codeBlocks: MarkdownCodeBlock[] = [];
  const paragraphs: MarkdownParagraph[] = [];
  const nonFencedLines: string[] = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let fenceStartLine = 0;
  let fenceBuffer: string[] = [];

  let paraBuffer: string[] = [];
  let paraStartLine = 0;
  let paraEndLine = 0;

  let inHtmlComment = false;

  const flushParagraph = (): void => {
    if (paraBuffer.length > 0) {
      const text = paraBuffer.join('\n').trim();
      if (text.length > 0) {
        paragraphs.push({
          text,
          startLine: paraStartLine,
          endLine: paraEndLine,
        });
      }
      paraBuffer = [];
      paraStartLine = 0;
      paraEndLine = 0;
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineNo = idx + 1;

    if (inFence) {
      if (isClosingFence(rawLine, fenceChar, fenceLen)) {
        codeBlocks.push({
          lang: fenceLang,
          content: fenceBuffer.join('\n'),
          startLine: fenceStartLine,
          endLine: lineNo,
          isShell: SHELL_LANGS.has(fenceLang),
        });
        inFence = false;
        fenceBuffer = [];
      } else {
        fenceBuffer.push(rawLine);
      }
      nonFencedLines.push('');
      continue;
    }

    // Check opening fence only when not inside an HTML comment
    if (!inHtmlComment) {
      const openFence = parseOpeningFence(rawLine);
      if (openFence) {
        flushParagraph();
        inFence = true;
        fenceChar = openFence.char;
        fenceLen = openFence.len;
        fenceLang = openFence.lang;
        fenceStartLine = lineNo;
        fenceBuffer = [];
        nonFencedLines.push('');
        continue;
      }
    }

    // Strip HTML comments on this line (supporting multi-line comments)
    let cleaned = '';
    let pos = 0;
    while (pos < rawLine.length) {
      if (inHtmlComment) {
        const endComment = rawLine.indexOf('-->', pos);
        if (endComment === -1) {
          pos = rawLine.length;
        } else {
          inHtmlComment = false;
          pos = endComment + 3;
        }
      } else {
        const startComment = rawLine.indexOf('<!--', pos);
        if (startComment === -1) {
          cleaned += rawLine.slice(pos);
          pos = rawLine.length;
        } else {
          cleaned += rawLine.slice(pos, startComment);
          inHtmlComment = true;
          pos = startComment + 4;
        }
      }
    }

    nonFencedLines.push(cleaned);

    const trimmed = cleaned.trim();
    if (trimmed === '') {
      flushParagraph();
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed.replace(/[ \t]+/g, ''))) {
      flushParagraph();
      continue;
    }

    // ATX heading
    const headingMatch = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(cleaned);
    if (headingMatch) {
      flushParagraph();
      headings.push({
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
        line: lineNo,
      });
      scanInlineOnLine(headingMatch[2], lineNo, links, inlineCode);
      continue;
    }

    // Extract inline links and inline code
    scanInlineOnLine(cleaned, lineNo, links, inlineCode);

    // Blockquote lines are not plain body paragraphs (still scanned for inline links/code above)
    if (/^[ \t]*>/.test(cleaned)) {
      flushParagraph();
      continue;
    }

    if (paraBuffer.length === 0) {
      paraStartLine = lineNo;
    }
    paraBuffer.push(cleaned);
    paraEndLine = lineNo;
  }

  // Flush trailing unclosed fence or paragraph
  if (inFence) {
    codeBlocks.push({
      lang: fenceLang,
      content: fenceBuffer.join('\n'),
      startLine: fenceStartLine,
      endLine: lines.length,
      isShell: SHELL_LANGS.has(fenceLang),
    });
  }
  flushParagraph();

  const policyText = stripBlockquotes(nonFencedLines.join('\n'));

  return {
    lines,
    headings,
    links,
    inlineCode,
    codeBlocks,
    paragraphs,
    policyText,
  };
}
