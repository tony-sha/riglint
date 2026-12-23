// Buffer-based dual-framing stdio transport for MCP (Content-Length + NDJSON)
// Node >= 20, zero runtime dependencies, logs strictly to stderr.

import type { Readable, Writable } from 'node:stream';

export const MAX_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap

export type FramingMode = 'content-length' | 'ndjson';

export interface FramedMessage {
  mode: FramingMode;
  json: unknown;
}

export type MalformedFrameKind = 'malformed_json' | 'framing';

export interface MalformedFrameInfo {
  kind: MalformedFrameKind;
  raw: string;
}

export interface StdioFrameDecoderOptions {
  /** Best-effort observer for the first undecodable stdout bytes. Never log raw values. */
  onMalformedRaw?: (info: MalformedFrameInfo) => void;
}

const MAX_MALFORMED_RAW_CHARS = 4096;

function malformedSnippet(buf: Buffer): string {
  return buf.subarray(0, MAX_MALFORMED_RAW_CHARS).toString('utf8');
}

export class FramingError extends Error {
  readonly code: number;
  constructor(message: string, code = -32700) {
    super(message);
    this.name = 'FramingError';
    this.code = code;
  }
}

const CRLF_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const LF_LF = Buffer.from('\n\n', 'ascii');

export function parseContentLengthHeader(headerBlock: string): number {
  const lines = headerBlock.split(/\r?\n/);
  let found: number | null = null;
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    if (key !== 'content-length') continue;
    const rawVal = line.slice(colonIdx + 1).trim();
    if (!/^\d+$/.test(rawVal)) {
      throw new FramingError(`Invalid Content-Length header value: "${rawVal}"`, -32700);
    }
    const parsed = Number.parseInt(rawVal, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new FramingError(`Invalid Content-Length header value: "${rawVal}"`, -32700);
    }
    if (parsed > MAX_FRAME_BYTES) {
      throw new FramingError(
        `Content-Length ${parsed} exceeds maximum frame size of ${MAX_FRAME_BYTES} bytes`,
        -32600,
      );
    }
    if (found !== null && found !== parsed) {
      throw new FramingError('Conflicting duplicate Content-Length headers', -32700);
    }
    found = parsed;
  }
  if (found === null) {
    throw new FramingError('Missing Content-Length header', -32700);
  }
  return found;
}

function findHeaderTerminator(buf: Buffer): { index: number; length: number } | null {
  const crlfIdx = buf.indexOf(CRLF_CRLF);
  const lfIdx = buf.indexOf(LF_LF);
  if (crlfIdx === -1 && lfIdx === -1) return null;
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { index: crlfIdx, length: 4 };
  }
  return { index: lfIdx, length: 2 };
}

function looksLikeContentLengthPrefix(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 32);
  const head = buf.subarray(0, sampleLen).toString('ascii').toLowerCase();
  if (head.startsWith('content-length:')) return true;
  if ('content-length:'.startsWith(head)) return true;
  // Also recognize multi-header blocks starting with Content-Type etc.
  if (head.startsWith('content-type:')) return true;
  return false;
}

export class StdioFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly options: StdioFrameDecoderOptions;

  constructor(options: StdioFrameDecoderOptions = {}) {
    this.options = options;
  }

  private reportMalformed(raw: string, kind: MalformedFrameKind): void {
    if (!this.options.onMalformedRaw) return;
    try {
      this.options.onMalformedRaw({ kind, raw: raw.slice(0, MAX_MALFORMED_RAW_CHARS) });
    } catch {
      // Diagnostics must never affect decoding.
    }
  }

  /** Bounded sample of currently buffered, not-yet-decoded bytes. */
  pendingSample(maxChars = MAX_MALFORMED_RAW_CHARS): string {
    const limit = Math.max(0, Math.min(maxChars, MAX_MALFORMED_RAW_CHARS));
    return this.buffer.subarray(0, limit).toString('utf8');
  }

  push(chunk: Buffer): FramedMessage[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);

    const messages: FramedMessage[] = [];
    while (this.buffer.length > 0) {
      // Strip leading CR/LF blank lines between frames (never strip spaces before checking)
      let start = 0;
      while (start < this.buffer.length && (this.buffer[start] === 0x0d || this.buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
      }
      if (this.buffer.length === 0) break;

      if (looksLikeContentLengthPrefix(this.buffer)) {
        const term = findHeaderTerminator(this.buffer);
        if (!term) {
          if (this.buffer.length > 16 * 1024) {
            const raw = malformedSnippet(this.buffer);
            this.buffer = Buffer.alloc(0);
            this.reportMalformed(raw, 'framing');
            throw new FramingError('Header block exceeded 16 KiB limit', -32700);
          }
          break; // wait for more bytes
        }
        const headerStr = this.buffer.subarray(0, term.index).toString('ascii');
        let contentLength: number;
        try {
          contentLength = parseContentLengthHeader(headerStr);
        } catch (err) {
          const raw = malformedSnippet(this.buffer);
          // Discard malformed frame header and rethrow
          this.buffer = this.buffer.subarray(term.index + term.length);
          this.reportMalformed(raw, 'framing');
          throw err;
        }
        const bodyStart = term.index + term.length;
        const frameEnd = bodyStart + contentLength;
        if (this.buffer.length < frameEnd) {
          break; // wait for full body
        }
        const bodyBuf = this.buffer.subarray(bodyStart, frameEnd);
        this.buffer = this.buffer.subarray(frameEnd);
        const bodyText = bodyBuf.toString('utf8');
        let json: unknown;
        try {
          json = JSON.parse(bodyText);
        } catch {
          this.reportMalformed(bodyText, 'malformed_json');
          throw new FramingError('Malformed JSON payload in Content-Length frame', -32700);
        }
        messages.push({ mode: 'content-length', json });
        continue;
      }

      // NDJSON mode: wait for newline
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (this.buffer.length > MAX_FRAME_BYTES) {
          const raw = malformedSnippet(this.buffer);
          this.buffer = Buffer.alloc(0);
          this.reportMalformed(raw, 'framing');
          throw new FramingError(`NDJSON line exceeds maximum frame size of ${MAX_FRAME_BYTES} bytes`, -32600);
        }
        break;
      }
      if (nlIdx > MAX_FRAME_BYTES) {
        const raw = malformedSnippet(this.buffer.subarray(0, nlIdx));
        this.buffer = this.buffer.subarray(nlIdx + 1);
        this.reportMalformed(raw, 'framing');
        throw new FramingError(`NDJSON line exceeds maximum frame size of ${MAX_FRAME_BYTES} bytes`, -32600);
      }
      let lineBuf = this.buffer.subarray(0, nlIdx);
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }
      const lineText = lineBuf.toString('utf8').trim();
      if (lineText.length === 0) continue;
      let json: unknown;
      try {
        json = JSON.parse(lineText);
      } catch {
        this.reportMalformed(lineText, 'malformed_json');
        throw new FramingError('Malformed JSON payload in NDJSON line', -32700);
      }
      messages.push({ mode: 'ndjson', json });
    }

    return messages;
  }
}

export function encodeFrame(payload: unknown, mode: FramingMode): Buffer {
  const jsonText = JSON.stringify(payload);
  const body = Buffer.from(jsonText, 'utf8');
  if (mode === 'ndjson') {
    return Buffer.concat([body, Buffer.from('\n', 'utf8')]);
  }
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

export function writeFrame(stream: Writable, payload: unknown, mode: FramingMode): void {
  const frame = encodeFrame(payload, mode);
  stream.write(frame);
}

export function logStderr(message: string, stderr: Writable = process.stderr): void {
  stderr.write(`[riglint-mcp] ${message}\n`);
}

export interface AttachTransportOptions {
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
  onMessage: (message: FramedMessage) => Promise<void> | void;
  onError?: (err: FramingError, defaultMode: FramingMode) => void;
}

export function attachStdioTransport(options: AttachTransportOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const stderr = options.stderr ?? process.stderr;
  const decoder = new StdioFrameDecoder();
  let lastMode: FramingMode = 'ndjson';
  let chain = Promise.resolve();

  return new Promise<void>((resolve) => {
    input.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      let frames: FramedMessage[];
      try {
        frames = decoder.push(buf);
      } catch (err) {
        const framingErr =
          err instanceof FramingError
            ? err
            : new FramingError(err instanceof Error ? err.message : String(err), -32700);
        logStderr(`Framing error: ${framingErr.message}`, stderr);
        if (options.onError) {
          options.onError(framingErr, lastMode);
        }
        return;
      }
      for (const frame of frames) {
        lastMode = frame.mode;
        chain = chain
          .then(() => options.onMessage(frame))
          .catch((err: unknown) => {
            logStderr(
              `Unhandled handler error: ${err instanceof Error ? err.message : String(err)}`,
              stderr,
            );
          });
      }
    });

    input.on('end', () => {
      chain.then(() => resolve(), () => resolve());
    });

    input.on('error', (err: Error) => {
      logStderr(`Input stream error: ${err.message}`, stderr);
      chain.then(() => resolve(), () => resolve());
    });

    input.resume();
  });
}
