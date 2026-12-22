// Safe XML/HTML/JSON-script escaping and terminal/SVG control-char stripping

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeJsonForScript(obj: unknown): string {
  const json = JSON.stringify(obj);
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// Strips ANSI CSI/OSC escape sequences, stray ESC sequences, \r, \x00-\x08, \x0b-\x1f, and \x7f.
// Preserves \t (0x09) and \n (0x0a).
export function stripControlChars(str: string): string {
  // 1) OSC sequences: ESC ] ... (BEL | ESC \)
  let out = str.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  // 2) CSI sequences: ESC [ params intermediates final
  out = out.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  // 3) Remaining 2-char ESC sequences (e.g., ESC c, ESC =, ESC >)
  out = out.replace(/\x1b[@-Z\\-_]/g, '');
  // 4) Disallowed C0 control chars + DEL + lone ESC
  out = out.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  return out;
}
