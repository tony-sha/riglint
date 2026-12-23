// Shared MCP transport resolution for JSON/TOML extraction and launch probing.

export type ResolvedMcpTransport = 'stdio' | 'http' | 'sse' | 'unknown';

/**
 * Resolve an MCP server's transport from its declared type/transport plus
 * command/URL fallbacks. Explicit known transports (including aliases local /
 * remote, case/whitespace-insensitive) override command/URL. A command that is
 * empty or whitespace-only is not an observable stdio launch.
 */
export function resolveMcpTransport(
  explicit: string | null | undefined,
  command: string | null | undefined,
  url: string | null | undefined,
): ResolvedMcpTransport {
  const norm = typeof explicit === 'string' ? explicit.trim().toLowerCase() : '';
  if (norm === 'stdio' || norm === 'local') return 'stdio';
  if (
    norm === 'http' ||
    norm === 'streamable-http' ||
    norm === 'streamable_http' ||
    norm === 'remote'
  ) {
    return 'http';
  }
  if (norm === 'sse') return 'sse';

  if (typeof command === 'string' && command.trim() !== '') return 'stdio';

  const trimmedUrl = typeof url === 'string' ? url.trim() : '';
  if (trimmedUrl !== '') {
    if (/\/sse(?:\/|$|\?|#)/i.test(trimmedUrl)) return 'sse';
    return 'http';
  }
  return 'unknown';
}
