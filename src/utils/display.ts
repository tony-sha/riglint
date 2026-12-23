// Display-only truncation helpers for long paths (browser-safe ES2022).
// Structured report fields always keep full paths; only rendered output uses these.

export const MAX_DISPLAY_PATH_LEN = 96;

export function truncateDisplayPath(
  value: string,
  maxLen: number = MAX_DISPLAY_PATH_LEN,
): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 1) return '…';
  const keep = maxLen - 1;
  const head = Math.ceil(keep * 0.45);
  const tail = keep - head;
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}
