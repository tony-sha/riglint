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

// Strips ANSI/ECMA-48 escape sequences (CSI, OSC, DCS/SOS/PM/APC, 2-char ESC,
// C1 forms), C0/C1 control chars, bidi/format controls, and BOM.
// Preserves \t (0x09) and \n (0x0a).
export function stripControlChars(str: string): string {
  // 1) OSC/DCS/SOS/PM/APC string sequences (7-bit introducers and C1 forms),
  //    terminated by BEL, ST (ESC \ or C1 ST), or end-of-string if unclosed.
  let out = str.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '');
  out = out.replace(/\x9d[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '');
  out = out.replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c|\x07|$)/g, '');
  out = out.replace(/[\x90\x98\x9e\x9f][\s\S]*?(?:\x1b\\|\x9c|\x07|$)/g, '');
  // 2) CSI sequences: ESC [ or C1 CSI, params/intermediates/final
  out = out.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  out = out.replace(/\x9b[0-?]*[ -/]*[@-~]/g, '');
  // 3) Charset selection / 2-char ESC sequences (e.g., ESC ( B, ESC c, ESC =)
  out = out.replace(/\x1b[()][0-9A-Za-z]/g, '');
  // 2-byte / short ESC sequences (final byte 0x30..0x7e, with optional intermediates).
  out = out.replace(/\x1b[ -/]*[0-~]/g, '');
  // 4) Disallowed C0 + C1 controls, DEL, lone ESC
  out = out.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  // 5) Unicode bidi/format controls and BOM
  out = out.replace(/[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '');
  return out;
}
