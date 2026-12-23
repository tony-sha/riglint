// Browser-safe shared ignore rules for project discovery and skill bundle analysis.

export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

// Dependency/cache directories are never meaningful project inputs or skill
// documentation, so they are ignored at any depth in every scan mode.
export const IGNORED_DEPENDENCY_DIRS: readonly string[] = [
  'node_modules',
  '.git',
  'vendor',
  '.venv',
  '__pycache__',
];

// Build-output directories are ignored by default, but skill bundles may
// legitimately keep documentation under names like `references/build/`.
export const IGNORED_BUILD_DIRS: readonly string[] = [
  'dist',
  'dist-server',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  'target',
];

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

const DEPENDENCY_SEGMENTS = new Set(IGNORED_DEPENDENCY_DIRS);
const BUILD_SEGMENTS = new Set(IGNORED_BUILD_DIRS);
const DOCS_CONTEXT_ROOTS = new Set(['references', 'docs']);

function isOrcaWorkspacesPair(segments: string[], index: number): boolean {
  return (
    segments[index] === '.orca' &&
    index + 1 < segments.length &&
    segments[index + 1] === 'workspaces'
  );
}

/**
 * Project scan ignore rule.
 *
 * Dependency/cache and `.orca/workspaces` directories are ignored at any depth,
 * as are build-output directories outside documentation context, so nested
 * monorepo artifacts never consume file/depth caps. Build-output names inside a
 * top-level `docs/` or `references/` context are legal documentation (for
 * example `docs/build/guide.md`), symmetric with the skill bundle rule.
 */
export function isIgnoredProjectDir(relPosixPath: string): boolean {
  const clean = toPosixPath(relPosixPath).replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  const segments = clean.split('/');
  let inDocsContext = false;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (isOrcaWorkspacesPair(segments, i)) return true;
    if (DEPENDENCY_SEGMENTS.has(segment)) return true;
    if (!inDocsContext && i === 0 && DOCS_CONTEXT_ROOTS.has(segment)) {
      inDocsContext = true;
      continue;
    }
    if (BUILD_SEGMENTS.has(segment) && !inDocsContext) return true;
  }
  return false;
}

/**
 * Skill bundle artifact ignore rule.
 *
 * Dependency/cache directories are ignored at any depth. Build-output
 * directories are ignored unless they appear inside a documentation context
 * rooted at `references/` or `docs/` (for example `references/build/guide.md`
 * is a legal documentation file, while `scripts/build/out.js` is an artifact).
 */
export function isIgnoredArtifactPath(relPath: string): boolean {
  const clean = toPosixPath(relPath).replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  const segments = clean.split('/');
  let inDocsContext = false;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (isOrcaWorkspacesPair(segments, i)) return true;
    if (DEPENDENCY_SEGMENTS.has(segment)) return true;
    if (!inDocsContext && i === 0 && DOCS_CONTEXT_ROOTS.has(segment)) {
      inDocsContext = true;
      continue;
    }
    if (!inDocsContext && DOCS_CONTEXT_ROOTS.has(segment) && i > 0) {
      // Nested docs contexts under a non-docs root (for example
      // `scripts/docs/build/`) are not legal skill documentation.
      continue;
    }
    if (BUILD_SEGMENTS.has(segment) && !inDocsContext) return true;
  }
  return false;
}
