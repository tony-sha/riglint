// Bounded trace file reader (Node-only; not part of the browser-safe core)

import * as fs from 'node:fs';
import { TextDecoder } from 'node:util';
import { TraceInputError } from '../types/runtime.js';

const MAX_TRACE_BYTES = 10 * 1024 * 1024;
const MAX_TRACE_LINES = 100_000;
const READ_CHUNK_BYTES = 64 * 1024;

function decodeLine(decoder: TextDecoder, data: Buffer, start: number, end: number): string {
  if (start === end) return '';
  try {
    return decoder.decode(data.subarray(start, end));
  } catch {
    // Invalid UTF-8 on one line must not abort the read; replace it so the
    // parser records invalid_json and continues with later lines.
    return '\u0000';
  }
}

export function readTraceFile(tracePath: string): {
  text: string;
  bytes: number;
  physicalLines: number;
} {
  if (tracePath === '' || tracePath === '-') {
    throw new TraceInputError('TRACE_INVALID_ARGUMENT');
  }

  let fd: number | null = null;
  try {
    let preStat: fs.Stats;
    try {
      preStat = fs.statSync(tracePath);
    } catch {
      throw new TraceInputError('TRACE_UNREADABLE');
    }
    if (!preStat.isFile()) {
      throw new TraceInputError('TRACE_NOT_REGULAR_FILE');
    }

    const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
    try {
      fd = fs.openSync(tracePath, flags);
    } catch {
      throw new TraceInputError('TRACE_UNREADABLE');
    }

    let fdStat: fs.Stats;
    try {
      fdStat = fs.fstatSync(fd);
    } catch {
      throw new TraceInputError('TRACE_UNREADABLE');
    }
    if (!fdStat.isFile()) {
      throw new TraceInputError('TRACE_NOT_REGULAR_FILE');
    }
    if (fdStat.size > MAX_TRACE_BYTES) {
      throw new TraceInputError('TRACE_TOO_LARGE');
    }

    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const readLimit = MAX_TRACE_BYTES + 1;
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(buffer.length, readLimit - totalRead);
      let bytesRead: number;
      try {
        bytesRead = fs.readSync(fd, buffer, 0, toRead, null);
      } catch {
        throw new TraceInputError('TRACE_UNREADABLE');
      }
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > MAX_TRACE_BYTES) {
        throw new TraceInputError('TRACE_TOO_LARGE');
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }

    const data = Buffer.concat(chunks, totalRead);

    let newlineCount = 0;
    for (let i = 0; i < totalRead; i++) {
      if (data[i] === 0x0a) {
        newlineCount += 1;
        if (newlineCount > MAX_TRACE_LINES) {
          throw new TraceInputError('TRACE_LINE_LIMIT');
        }
      }
    }
    const physicalLines =
      totalRead === 0 ? 0 : newlineCount + (data[totalRead - 1] === 0x0a ? 0 : 1);
    if (physicalLines > MAX_TRACE_LINES) {
      throw new TraceInputError('TRACE_LINE_LIMIT');
    }

    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const lines: string[] = [];
    if (totalRead > 0) {
      let lineStart = 0;
      for (let i = 0; i < totalRead; i++) {
        if (data[i] === 0x0a) {
          lines.push(decodeLine(decoder, data, lineStart, i));
          lineStart = i + 1;
        }
      }
      if (lineStart < totalRead) {
        lines.push(decodeLine(decoder, data, lineStart, totalRead));
      }
    }

    const endsWithLf = totalRead > 0 && data[totalRead - 1] === 0x0a;
    const text = lines.join('\n') + (endsWithLf ? '\n' : '');
    return { text, bytes: totalRead, physicalLines };
  } catch (err) {
    if (err instanceof TraceInputError) throw err;
    throw new TraceInputError('TRACE_UNREADABLE');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failures
      }
    }
  }
}
