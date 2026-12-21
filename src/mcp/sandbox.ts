// Fail-closed WriteSandbox for MCP & Pi report exports (Node >= 20, zero runtime deps)

import * as fs from 'node:fs';
import * as path from 'node:path';

export const ALLOWED_WRITE_EXTENSIONS = Object.freeze(['.html', '.json', '.md', '.sarif'] as const);
export const DEFAULT_MAX_WRITE_BYTES = 10 * 1024 * 1024; // 10 MiB UTF-8 byte cap

export type WriteSandboxErrorCode =
  | 'WRITE_DISABLED'
  | 'INVALID_PATH'
  | 'DISALLOWED_EXTENSION'
  | 'SIZE_LIMIT_EXCEEDED'
  | 'PATH_ESCAPE'
  | 'SYMLINK_REJECTED'
  | 'FILE_EXISTS';

export class WriteSandboxError extends Error {
  readonly code: WriteSandboxErrorCode;
  constructor(code: WriteSandboxErrorCode, message: string) {
    super(message);
    this.name = 'WriteSandboxError';
    this.code = code;
  }
}

export interface WriteOptions {
  overwrite?: boolean;
}

export interface WriteResult {
  path: string;
  bytesWritten: number;
  overwritten: boolean;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:[^\\/]/;

function normalizeCaseForPlatform(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const normRoot = normalizeCaseForPlatform(path.resolve(rootPath));
  const normCandidate = normalizeCaseForPlatform(path.resolve(candidatePath));
  const rel = path.relative(normRoot, normCandidate);
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

function assertValidPathSyntax(rawPath: string): void {
  if (!rawPath || rawPath.trim().length === 0) {
    throw new WriteSandboxError('INVALID_PATH', 'Output path must be a non-empty string.');
  }
  if (rawPath.includes('\0') || CONTROL_CHAR_RE.test(rawPath)) {
    throw new WriteSandboxError('INVALID_PATH', 'Output path must not contain null bytes or control characters.');
  }
  if (WINDOWS_DRIVE_RELATIVE_RE.test(rawPath)) {
    throw new WriteSandboxError('INVALID_PATH', 'Windows drive-relative paths are not allowed.');
  }
  // Check NTFS Alternate Data Streams (colon outside an absolute Windows drive prefix like C:\)
  const colonCheckTarget = /^[A-Za-z]:[\\/]/.test(rawPath) ? rawPath.slice(2) : rawPath;
  if (colonCheckTarget.includes(':')) {
    throw new WriteSandboxError('INVALID_PATH', 'Colons (NTFS ADS streams) are not allowed in output paths.');
  }

  const normalizedSlashes = rawPath.replace(/\\/g, '/');
  const segments = normalizedSlashes.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') continue;
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      throw new WriteSandboxError('INVALID_PATH', 'Path segments must not end with trailing dots or spaces.');
    }
  }
}

function findNearestExistingAncestor(targetPath: string): {
  ancestor: string;
  missingSegments: string[];
} {
  let current = path.resolve(targetPath);
  const missing: string[] = [];
  while (true) {
    try {
      fs.lstatSync(current);
      return { ancestor: current, missingSegments: missing.reverse() };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new WriteSandboxError('INVALID_PATH', `Cannot resolve existing ancestor for: ${targetPath}`);
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function verifyExistingSegmentsNoSymlink(rootReal: string, candidateParent: string): void {
  const rel = path.relative(rootReal, candidateParent);
  if (rel === '' || rel === '.') return;
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new WriteSandboxError('PATH_ESCAPE', 'Output path escapes configured output directory.');
  }
  const parts = rel.split(path.sep).filter((s) => s.length > 0);
  let cur = rootReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new WriteSandboxError('SYMLINK_REJECTED', `Refusing to traverse symlink segment: ${part}`);
      }
      if (!st.isDirectory()) {
        throw new WriteSandboxError('INVALID_PATH', `Parent path segment is not a directory: ${part}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }
}

function ensureDirectoriesNoSymlink(rootReal: string, targetDir: string): void {
  if (!isWithinRoot(rootReal, targetDir)) {
    throw new WriteSandboxError('PATH_ESCAPE', 'Target parent directory escapes configured output directory.');
  }
  const rel = path.relative(rootReal, targetDir);
  if (rel === '' || rel === '.') return;
  const parts = rel.split(path.sep).filter((s) => s.length > 0);
  let cur = rootReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    let exists = false;
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new WriteSandboxError('SYMLINK_REJECTED', `Refusing to write through symlink directory: ${part}`);
      }
      if (!st.isDirectory()) {
        throw new WriteSandboxError('INVALID_PATH', `Path segment is not a directory: ${part}`);
      }
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    if (!exists) {
      fs.mkdirSync(cur, { mode: 0o700 });
    }
    const resolvedCur = fs.realpathSync(cur);
    if (!isWithinRoot(rootReal, resolvedCur)) {
      throw new WriteSandboxError('PATH_ESCAPE', 'Created directory escaped configured output directory.');
    }
  }
}

export class WriteSandbox {
  readonly outputDir: string | null;
  readonly maxBytes: number;

  constructor(outputDir?: string | null, maxBytes: number = DEFAULT_MAX_WRITE_BYTES) {
    if (outputDir === null || outputDir === undefined || outputDir.trim() === '') {
      this.outputDir = null;
    } else {
      assertValidPathSyntax(outputDir);
      this.outputDir = path.resolve(outputDir);
    }
    this.maxBytes = maxBytes;
  }

  get enabled(): boolean {
    return this.outputDir !== null;
  }

  write(requestedPath: string, content: string, options?: WriteOptions): WriteResult {
    // 1. Fail-closed check
    if (this.outputDir === null) {
      throw new WriteSandboxError(
        'WRITE_DISABLED',
        'Disk writes are disabled. Restart with --output-dir <dir> (or RIGLINT_OUTPUT_DIR) to enable exports.',
      );
    }

    // 2. Path syntax validation
    assertValidPathSyntax(requestedPath);

    // 3. Reject outputPath === outputDir before extension check
    const resolvedCandidate = path.isAbsolute(requestedPath)
      ? path.resolve(requestedPath)
      : path.resolve(this.outputDir, requestedPath);

    if (normalizeCaseForPlatform(resolvedCandidate) === normalizeCaseForPlatform(this.outputDir)) {
      throw new WriteSandboxError('INVALID_PATH', 'Output path must not equal the output directory itself.');
    }

    // 4. Extension validation BEFORE creating any directories
    const ext = path.extname(requestedPath).toLowerCase();
    if (!(ALLOWED_WRITE_EXTENSIONS as readonly string[]).includes(ext)) {
      throw new WriteSandboxError(
        'DISALLOWED_EXTENSION',
        `Extension "${ext || '(none)'}" is not allowed. Allowed: ${ALLOWED_WRITE_EXTENSIONS.join(', ')}`,
      );
    }

    // 5. UTF-8 byte size validation BEFORE creating any directories
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > this.maxBytes) {
      throw new WriteSandboxError(
        'SIZE_LIMIT_EXCEEDED',
        `Content size (${bytes} bytes) exceeds maximum limit (${this.maxBytes} bytes).`,
      );
    }

    const overwrite = options?.overwrite === true;

    if (!isWithinRoot(this.outputDir, resolvedCandidate)) {
      throw new WriteSandboxError('PATH_ESCAPE', 'Output path escapes configured output directory.');
    }

    // 6. Verify nearest existing ancestor containment for outputDir itself
    const { ancestor: rootAncestor, missingSegments: rootMissing } = findNearestExistingAncestor(this.outputDir);
    const rootAncestorReal = fs.realpathSync(rootAncestor);
    const logicalRootFromAncestor =
      rootMissing.length > 0 ? path.join(rootAncestorReal, ...rootMissing) : rootAncestorReal;

    // Verify existing ancestor containment for requested target BEFORE creating any directory
    const { ancestor: targetAncestor, missingSegments: targetMissing } = findNearestExistingAncestor(resolvedCandidate);
    const targetAncestorSt = fs.lstatSync(targetAncestor);
    if (isWithinRoot(this.outputDir, targetAncestor) && targetAncestorSt.isSymbolicLink()) {
      throw new WriteSandboxError('SYMLINK_REJECTED', 'Target path resolves through a symbolic link.');
    }
    const targetAncestorReal = fs.realpathSync(targetAncestor);
    if (targetMissing.length === 0) {
      // Target already exists: verify containment and overwrite flag BEFORE touching disk
      if (!isWithinRoot(logicalRootFromAncestor, targetAncestorReal)) {
        throw new WriteSandboxError('PATH_ESCAPE', 'Existing target escapes configured output directory.');
      }
      if (targetAncestorSt.isDirectory()) {
        throw new WriteSandboxError('INVALID_PATH', 'Output path points to an existing directory.');
      }
      if (!overwrite) {
        throw new WriteSandboxError('FILE_EXISTS', `Refusing to overwrite existing file: ${path.basename(resolvedCandidate)}`);
      }
    } else {
      if (!isWithinRoot(logicalRootFromAncestor, targetAncestorReal)) {
        throw new WriteSandboxError('PATH_ESCAPE', 'Output path ancestor escapes configured output directory.');
      }
    }

    // Check outputDir itself if it exists and is a symlink
    try {
      const rootSt = fs.lstatSync(this.outputDir);
      if (rootSt.isSymbolicLink()) {
        throw new WriteSandboxError('SYMLINK_REJECTED', 'Configured output directory must not be a symbolic link.');
      }
      if (!rootSt.isDirectory()) {
        throw new WriteSandboxError('INVALID_PATH', 'Configured output directory is not a directory.');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    // Verify no symlink in existing parent segments between rootRealNow and targetDir
    if (fs.existsSync(this.outputDir)) {
      const rootRealNow = fs.realpathSync(this.outputDir);
      const relParent = path.relative(this.outputDir, path.dirname(resolvedCandidate));
      const mappedParent = relParent === '' ? rootRealNow : path.join(rootRealNow, relParent);
      verifyExistingSegmentsNoSymlink(rootRealNow, mappedParent);
    }

    // Re-check final parent/target directory is not equal to outputDir
    if (normalizeCaseForPlatform(resolvedCandidate) === normalizeCaseForPlatform(logicalRootFromAncestor)) {
      throw new WriteSandboxError('INVALID_PATH', 'Output path must not equal the output directory itself.');
    }

    // 7. Create outputDir and missing parent segments one-by-one rejecting symlinks
    if (!fs.existsSync(this.outputDir)) {
      ensureDirectoriesNoSymlink(rootAncestorReal, logicalRootFromAncestor);
    }
    const rootReal = fs.realpathSync(this.outputDir);
    const relFromRoot = path.relative(this.outputDir, resolvedCandidate);
    const finalTarget = path.join(rootReal, relFromRoot);

    if (normalizeCaseForPlatform(finalTarget) === normalizeCaseForPlatform(rootReal)) {
      throw new WriteSandboxError('INVALID_PATH', 'Output path must not equal the output directory itself.');
    }
    if (!isWithinRoot(rootReal, finalTarget)) {
      throw new WriteSandboxError('PATH_ESCAPE', 'Final output path escapes configured output directory.');
    }

    const parentDir = path.dirname(finalTarget);
    ensureDirectoriesNoSymlink(rootReal, parentDir);

    // 8. Final symlink check on parent & target before atomic write
    const parentReal = fs.realpathSync(parentDir);
    if (!isWithinRoot(rootReal, parentReal)) {
      throw new WriteSandboxError('PATH_ESCAPE', 'Parent directory realpath escapes configured output directory.');
    }

    let existed = false;
    try {
      const targetSt = fs.lstatSync(finalTarget);
      if (targetSt.isSymbolicLink()) {
        throw new WriteSandboxError('SYMLINK_REJECTED', 'Refusing to write to a symbolic link target.');
      }
      if (targetSt.isDirectory()) {
        throw new WriteSandboxError('INVALID_PATH', 'Output path points to a directory.');
      }
      existed = true;
      if (!overwrite) {
        throw new WriteSandboxError('FILE_EXISTS', `Refusing to overwrite existing file: ${path.basename(finalTarget)}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const exclusiveFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | noFollow;
    const fileMode = process.platform === 'win32' ? undefined : 0o600;

    if (!overwrite) {
      let fd: number;
      try {
        fd = fs.openSync(finalTarget, exclusiveFlags, fileMode);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          throw new WriteSandboxError('FILE_EXISTS', `Refusing to overwrite existing file: ${path.basename(finalTarget)}`);
        }
        if (code === 'ELOOP') {
          throw new WriteSandboxError('SYMLINK_REJECTED', 'Refusing to follow symbolic link at target path.');
        }
        throw err;
      }
      try {
        // Extra safety check on Windows where O_NOFOLLOW is 0
        if (process.platform === 'win32') {
          const postSt = fs.lstatSync(finalTarget);
          if (postSt.isSymbolicLink()) {
            throw new WriteSandboxError('SYMLINK_REJECTED', 'Target became a symbolic link.');
          }
        }
        fs.writeFileSync(fd, content, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { path: finalTarget, bytesWritten: bytes, overwritten: false };
    }

    // Atomic overwrite via temp file in same sandboxed directory
    const tempName = `.riglint-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`;
    const tempPath = path.join(parentReal, tempName);
    let fd: number;
    try {
      fd = fs.openSync(tempPath, exclusiveFlags, fileMode);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        throw new WriteSandboxError('SYMLINK_REJECTED', 'Refusing to follow symbolic link for temporary file.');
      }
      throw err;
    }
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } catch (err) {
      fs.closeSync(fd);
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    fs.closeSync(fd);

    // Re-check target isn't a symlink right before rename
    try {
      const checkSt = fs.lstatSync(finalTarget);
      if (checkSt.isSymbolicLink()) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore
        }
        throw new WriteSandboxError('SYMLINK_REJECTED', 'Refusing to replace a symbolic link target.');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore
        }
        throw err;
      }
    }

    fs.renameSync(tempPath, finalTarget);
    return { path: finalTarget, bytesWritten: bytes, overwritten: existed };
  }
}
