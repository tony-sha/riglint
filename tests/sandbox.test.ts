import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_MAX_WRITE_BYTES, WriteSandbox, WriteSandboxError } from '../src/mcp/sandbox.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-sandbox-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function expectSandboxError(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.fail(`Expected WriteSandboxError(${code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(WriteSandboxError);
    expect((err as WriteSandboxError).code).toBe(code);
  }
}

describe('WriteSandbox adversarial security tests', () => {
  it('fails closed with WRITE_DISABLED when outputDir is not configured', () => {
    const sb = new WriteSandbox(null);
    expect(sb.enabled).toBe(false);
    expectSandboxError(() => sb.write('report.html', '<html></html>'), 'WRITE_DISABLED');
  });

  it('validates extension and UTF-8 byte cap BEFORE creating any parent directories', () => {
    const outDir = makeTempDir();
    const sb = new WriteSandbox(outDir);

    expectSandboxError(() => sb.write('nested/dir/evil.sh', '#!/bin/sh\n'), 'DISALLOWED_EXTENSION');
    expect(fs.existsSync(path.join(outDir, 'nested'))).toBe(false);

    // Multi-byte UTF-8 string whose .length < 10 MiB but byte length > 10 MiB!
    const multiByte = '中'.repeat(Math.floor(DEFAULT_MAX_WRITE_BYTES / 3) + 10);
    expect(multiByte.length).toBeLessThan(DEFAULT_MAX_WRITE_BYTES);
    expect(Buffer.byteLength(multiByte, 'utf8')).toBeGreaterThan(DEFAULT_MAX_WRITE_BYTES);

    expectSandboxError(() => sb.write('deep/dir/big.md', multiByte), 'SIZE_LIMIT_EXCEEDED');
    expect(fs.existsSync(path.join(outDir, 'deep'))).toBe(false);
  });

  it('rejects null bytes, control chars, NTFS ADS, Windows drive-relative, trailing dots/spaces, and outputPath === outputDir', () => {
    const outDir = makeTempDir();
    const sb = new WriteSandbox(outDir);

    expectSandboxError(() => sb.write('bad\0.html', 'x'), 'INVALID_PATH');
    expectSandboxError(() => sb.write('bad\n.html', 'x'), 'INVALID_PATH');
    expectSandboxError(() => sb.write('report.html:secret', 'x'), 'INVALID_PATH');
    expectSandboxError(() => sb.write('C:report.html', 'x'), 'INVALID_PATH');
    expectSandboxError(() => sb.write('dir./report.html', 'x'), 'INVALID_PATH');
    expectSandboxError(() => sb.write('dir /report.html', 'x'), 'INVALID_PATH');
    expectSandboxError(() => sb.write(outDir, 'x'), 'INVALID_PATH');
    expectSandboxError(() => sb.write('.', 'x'), 'INVALID_PATH');
  });

  it('rejects path traversal and symlink escapes (directory symlink & target symlink)', () => {
    const outDir = makeTempDir('riglint-sb-out-');
    const outsideDir = makeTempDir('riglint-sb-outside-');
    const sb = new WriteSandbox(outDir);

    expectSandboxError(() => sb.write('../outside.json', '{}'), 'PATH_ESCAPE');

    // Symlinked directory pointing outside sandbox
    const linkDir = path.join(outDir, 'escape-dir');
    fs.symlinkSync(outsideDir, linkDir);
    expectSandboxError(() => sb.write('escape-dir/report.json', '{}'), 'SYMLINK_REJECTED');
    expectSandboxError(() => sb.write('escape-dir/sub/report.json', '{}'), 'SYMLINK_REJECTED');

    // Symlinked target file
    const outsideFile = path.join(outsideDir, 'target.json');
    fs.writeFileSync(outsideFile, 'orig', 'utf8');
    const linkFile = path.join(outDir, 'link.json');
    fs.symlinkSync(outsideFile, linkFile);
    expectSandboxError(() => sb.write('link.json', '{}', { overwrite: true }), 'SYMLINK_REJECTED');
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('orig');
  });

  it('writes atomically with 0o600 permissions on POSIX and respects overwrite flag', () => {
    const outDir = makeTempDir();
    const sb = new WriteSandbox(outDir);

    const first = sb.write('sub/report.json', '{"ok":1}', { overwrite: false });
    expect(first.overwritten).toBe(false);
    expect(fs.readFileSync(first.path, 'utf8')).toBe('{"ok":1}');

    if (process.platform !== 'win32') {
      const mode = fs.statSync(first.path).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    expectSandboxError(() => sb.write('sub/report.json', '{"ok":2}', { overwrite: false }), 'FILE_EXISTS');

    const second = sb.write('sub/report.json', '{"ok":2}', { overwrite: true });
    expect(second.overwritten).toBe(true);
    expect(fs.readFileSync(second.path, 'utf8')).toBe('{"ok":2}');
  });
});
