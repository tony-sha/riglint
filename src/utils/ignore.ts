// Browser-safe shared ignore rules for project discovery and skill bundle analysis.

export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export const IGNORED_PROJECT_DIRS: readonly string[] = [
  'node_modules',
  '.git',
  'dist',
  'dist-server',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  'target',
  'vendor',
  '.venv',
  '__pycache__',
  '.orca/workspaces',
];

export const IGNORED_DIR_PREFIXES: readonly string[] = IGNORED_PROJECT_DIRS.map((d) => `${d}/`).sort(
  compareCodeUnit,
);

const IGNORED_DIR_SEGMENTS = new Set(
  IGNORED_PROJECT_DIRS.filter((dir) => !dir.includes('/')),
);

export function isIgnoredProjectDir(relPosixPath: string): boolean {
  const clean = toPosixPath(relPosixPath).replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  for (let i = 0; i < IGNORED_PROJECT_DIRS.length; i++) {
    const dir = IGNORED_PROJECT_DIRS[i];
    if (clean === dir || clean.startsWith(`${dir}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when any path segment belongs to an ignored dependency/build
 * directory, or when the path contains the `.orca/workspaces` pair.
 * Matching is segment-aware so ordinary names like `targeted.md` are kept.
 */
export function isIgnoredArtifactPath(relPath: string): boolean {
  const clean = toPosixPath(relPath).replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  const segments = clean.split('/');
  for (let i = 0; i < segments.length; i++) {
    if (IGNORED_DIR_SEGMENTS.has(segments[i])) return true;
    if (
      segments[i] === '.orca' &&
      i + 1 < segments.length &&
      segments[i + 1] === 'workspaces'
    ) {
      return true;
    }
  }
  return false;
}
