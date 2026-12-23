// Safe atomic output-file writer for adapter CLI commands (Node-only).

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AdapterError } from './errors.js';

function invalidArgument(): AdapterError {
  return new AdapterError('ADAPTER_INVALID_ARGUMENT');
}

function ioError(): AdapterError {
  return new AdapterError('ADAPTER_IO_ERROR');
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return null;
    if (isErrno(err, 'ENOTDIR')) throw invalidArgument();
    throw ioError();
  }
}

function isRealDirectory(target: string): boolean {
  const st = lstatOrNull(target);
  return st !== null && !st.isSymbolicLink() && st.isDirectory();
}

function canonicalizeParent(parent: string): string {
  const existing = lstatOrNull(parent);
  if (existing !== null) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw invalidArgument();
    }
    let realParent: string;
    try {
      realParent = fs.realpathSync.native(parent);
    } catch {
      throw ioError();
    }
    if (!isRealDirectory(realParent)) throw invalidArgument();
    return realParent;
  }

  // Walk up to the nearest existing ancestor, canonicalize it, then create only
  // the missing directories (0700) without touching existing permissions.
  const missing: string[] = [];
  let cursor = parent;
  let existingAncestor: string | null = null;
  for (;;) {
    const st = lstatOrNull(cursor);
    if (st !== null) {
      if (st.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = fs.realpathSync.native(cursor);
        } catch {
          throw invalidArgument();
        }
        let resolvedStat: fs.Stats;
        try {
          resolvedStat = fs.statSync(resolved);
        } catch {
          throw invalidArgument();
        }
        if (!resolvedStat.isDirectory()) throw invalidArgument();
        existingAncestor = resolved;
      } else if (!st.isDirectory()) {
        throw invalidArgument();
      } else {
        try {
          existingAncestor = fs.realpathSync.native(cursor);
        } catch {
          throw ioError();
        }
      }
      break;
    }
    missing.push(path.basename(cursor));
    const next = path.dirname(cursor);
    if (next === cursor) throw invalidArgument();
    cursor = next;
  }

  if (existingAncestor === null) throw invalidArgument();
  let current = existingAncestor;
  for (let i = missing.length - 1; i >= 0; i--) {
    current = path.join(current, missing[i]);
    try {
      fs.mkdirSync(current, { mode: 0o700 });
    } catch (err) {
      if (isErrno(err, 'EEXIST')) {
        if (!isRealDirectory(current)) throw invalidArgument();
      } else if (isErrno(err, 'ENOTDIR')) {
        throw invalidArgument();
      } else {
        throw ioError();
      }
    }
  }
  if (!isRealDirectory(current)) throw invalidArgument();
  return current;
}

function rejectUnsafeTarget(target: string): void {
  const st = lstatOrNull(target);
  if (st === null) return;
  if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
    throw invalidArgument();
  }
}

/**
 * Atomically write manifest/adapter output without following symlinks.
 * Errors use fixed AdapterError codes and never include paths.
 */
export function writeAdapterOutputFile(
  targetPath: string,
  content: string,
  projectDir?: string,
): void {
  if (
    typeof targetPath !== 'string' ||
    targetPath === '' ||
    targetPath === '-' ||
    targetPath.includes('\0')
  ) {
    throw invalidArgument();
  }
  const resolved = path.resolve(targetPath);
  if (projectDir !== undefined && projectDir !== '') {
    const resolvedProject = path.resolve(projectDir);
    if (resolved === resolvedProject) throw invalidArgument();
    try {
      const realProject = fs.realpathSync.native(resolvedProject);
      if (fs.existsSync(resolved)) {
        const realTarget = fs.realpathSync.native(resolved);
        if (realTarget === realProject) throw invalidArgument();
      }
    } catch (err) {
      if (err instanceof AdapterError) throw err;
      // Ignore missing/non-canonicalizable project paths; parent checks still apply.
    }
  }

  rejectUnsafeTarget(resolved);
  const canonicalParent = canonicalizeParent(path.dirname(resolved));
  const finalTarget = path.join(canonicalParent, path.basename(resolved));
  rejectUnsafeTarget(finalTarget);

  const tempPath = path.join(
    canonicalParent,
    `.riglint-out-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  let fd: number | null = null;
  let tempCreated = false;
  try {
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(tempPath, flags, 0o600);
    tempCreated = true;
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Best effort; mode 0600 was requested at open time.
    }
    const buffer = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    rejectUnsafeTarget(finalTarget);
    fs.renameSync(tempPath, finalTarget);
    tempCreated = false;
    try {
      const dirFd = fs.openSync(canonicalParent, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best effort on platforms that do not support it.
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore cleanup failure
      }
    }
    if (tempCreated) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup failure
      }
    }
    if (err instanceof AdapterError) throw err;
    throw ioError();
  }
}
