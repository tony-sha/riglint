// Compact, ANSI-safe terminal report formatter (browser-safe ES2022, pure options.color flag)

import type {
  Finding,
  FormatOptions,
  PillarId,
  RigLintReport,
  Severity,
} from '../types/index.js';
import { redactReport, stripControlChars } from '../utils/index.js';

const PILLAR_SHORT: ReadonlyArray<{ id: PillarId; label: string }> = [
  { id: 'context-budget', label: 'Context' },
  { id: 'trigger-clarity', label: 'Triggers' },
  { id: 'rule-hygiene', label: 'Hygiene' },
  { id: 'sync-structure', label: 'Sync' },
];

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clean(str: string): string {
  return stripControlChars(str).replace(/\r?\n/g, ' ').trim();
}

function formatInt(value: number): string {
  const safe = Number.isFinite(value) ? Math.round(value) : 0;
  const neg = safe < 0;
  const digits = String(Math.abs(safe));
  let out = '';
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return neg ? `-${out}` : out;
}

function formatUsd(value: number): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return `$${safe.toFixed(2)}`;
}

function renderBar(ratio: number, width: number, fillChar = '█', emptyChar = '░'): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const filled = Math.round(clamped * width);
  return `${fillChar.repeat(filled)}${emptyChar.repeat(Math.max(0, width - filled))}`;
}

function wrapAnsi(code: string, text: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const ruleCmp = cmpCodeUnit(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    return cmpCodeUnit(a.id, b.id);
  });
}

function severityTag(sev: Severity, useColor: boolean): string {
  if (sev === 'error') return wrapAnsi('1;31', 'ERR ', useColor);
  if (sev === 'warn') return wrapAnsi('1;33', 'WARN', useColor);
  return wrapAnsi('36', 'INFO', useColor);
}

function gradeColor(grade: RigLintReport['score']['grade']): string {
  if (grade === 'A') return '1;32';
  if (grade === 'B') return '1;34';
  if (grade === 'C') return '1;33';
  return '1;31';
}

function buildContextTaxBar(tax: RigLintReport['contextTax'], width: number): string {
  const globalTok = Math.max(0, tax.globalInstructionsTokens);
  const projectTok = Math.max(0, tax.projectInstructionsTokens);
  const skillTok = Math.max(0, tax.skillMetadataTokens);
  const mcpTok = Math.max(0, tax.estimatedMcpTokens);
  const total = globalTok + projectTok + skillTok + mcpTok;
  if (total <= 0) return '·'.repeat(width);

  const parts: Array<{ count: number; ch: string }> = [
    { count: Math.round((globalTok / total) * width), ch: 'G' },
    { count: Math.round((projectTok / total) * width), ch: 'P' },
    { count: Math.round((skillTok / total) * width), ch: 'S' },
    { count: Math.round((mcpTok / total) * width), ch: 'M' },
  ];

  // Ensure every non-zero component shows at least 1 cell when width allows
  const values = [globalTok, projectTok, skillTok, mcpTok];
  for (let i = 0; i < parts.length; i++) {
    if (values[i] > 0 && parts[i].count === 0) parts[i].count = 1;
  }

  let bar = parts.map((p) => p.ch.repeat(p.count)).join('');
  if (bar.length > width) bar = bar.slice(0, width);
  if (bar.length < width) bar += '·'.repeat(width - bar.length);
  return bar;
}

export function formatTerminalReport(
  report: RigLintReport,
  options?: FormatOptions,
): string {
  const useColor = options?.color === true;
  const safeReport =
    options?.redact === false || report.redacted
      ? report
      : redactReport(report, {
          homeDirs: options?.homeDirs,
          username: options?.username,
        });

  const bold = (s: string): string => wrapAnsi('1', s, useColor);
  const dim = (s: string): string => wrapAnsi('2', s, useColor);

  const lines: string[] = [];
  const privacyLabel = safeReport.redacted ? 'redacted' : 'unredacted';
  lines.push(
    `${bold(`riglint v${clean(safeReport.toolVersion)}`)}  ${dim(`mode=${clean(safeReport.mode)}  privacy=${privacyLabel}`)}`,
  );
  lines.push(dim('─'.repeat(78)));

  // Health Score + Pillars
  const scoreVal = Math.round(Math.max(0, Math.min(100, safeReport.score.total)));
  const scoreBar = renderBar(scoreVal / 100, 24);
  const gradeBadge = wrapAnsi(gradeColor(safeReport.score.grade), `${scoreVal}/100 (${safeReport.score.grade})`, useColor);
  lines.push(`Health Score  [${scoreBar}] ${gradeBadge}`);

  const pillarLine = PILLAR_SHORT.map((p) => {
    const entry = safeReport.score.pillars[p.id];
    const s = Math.round(entry?.score ?? 0);
    const m = Math.round(entry?.max ?? 25);
    return `${p.label} ${s}/${m}`;
  }).join('  ·  ');
  lines.push(`Pillars       ${dim(pillarLine)}`);

  // Context Tax breakdown
  const tax = safeReport.contextTax;
  const taxBar = buildContextTaxBar(tax, 24);
  lines.push(
    `Context Tax   [${taxBar}] ${formatInt(tax.totalEstimatedStartupTokens)} tok (${tax.pctOf128k.toFixed(1)}% 128k | ${tax.pctOf200k.toFixed(1)}% 200k)`,
  );
  lines.push(
    dim(
      `              G=${formatInt(tax.globalInstructionsTokens)}  P=${formatInt(tax.projectInstructionsTokens)}  S=${formatInt(tax.skillMetadataTokens)}  M=${formatInt(tax.estimatedMcpTokens)} (est., ${tax.enabledMcpCount} on / ${tax.disabledMcpCount} off)  ~${formatUsd(tax.estCostPer1000TurnsUncachedUsd)}/1k turns`,
    ),
  );

  lines.push(
    `Inventory     ${safeReport.summary.instructionFiles} instructions · ${safeReport.summary.skills} skills (${safeReport.summary.uniqueSkills} unique) · ${safeReport.summary.mcpServers} MCP (${safeReport.summary.enabledMcpServers} enabled)`,
  );
  lines.push(
    `Summary       ${safeReport.summary.errors} error(s) · ${safeReport.summary.warnings} warn(s) · ${safeReport.summary.infos} info(s) · ${safeReport.collisions.length} collision(s)`,
  );

  // Top 3 Diet Plan wins
  if (options?.showPlan !== false && safeReport.dietPlan.length > 0) {
    const topPlan = [...safeReport.dietPlan].sort((a, b) => a.rank - b.rank).slice(0, 3);
    lines.push('');
    lines.push(bold('Top 3 Diet Plan Wins'));
    for (const item of topPlan) {
      const saveParts: string[] = [];
      if (item.startupTokensSaved > 0) {
        saveParts.push(`-${formatInt(item.startupTokensSaved)} startup`);
      }
      if (item.onDemandTokensSaved > 0) {
        saveParts.push(`-${formatInt(item.onDemandTokensSaved)} on-demand`);
      }
      const saveStr = saveParts.length > 0 ? ` (${saveParts.join(' / ')} tok)` : '';
      lines.push(`  #${item.rank} ${clean(item.ruleId)}  ${clean(item.title)}${dim(saveStr)}`);
      if (options?.verbose === true) {
        lines.push(`     ${dim(clean(item.action))}`);
      }
    }
  }

  // Findings ledger
  const sorted = sortFindings(safeReport.findings);
  const maxFindings =
    options?.maxFindings !== undefined
      ? Math.max(0, options.maxFindings)
      : options?.verbose === true
        ? sorted.length
        : 20;

  lines.push('');
  lines.push(bold(`Findings (${sorted.length})`));
  if (sorted.length === 0) {
    lines.push(`  ${wrapAnsi('32', 'No findings detected. Clean rig!', useColor)}`);
  } else {
    const visible = sorted.slice(0, maxFindings);
    for (const f of visible) {
      const primaryLoc = f.locations[0];
      const locStr = primaryLoc
        ? `${clean(primaryLoc.path)}${primaryLoc.line !== undefined ? `:${primaryLoc.line}` : ''}`
        : '';
      lines.push(
        `  ${severityTag(f.severity, useColor)} ${bold(clean(f.ruleId))}  ${clean(f.title)}`,
      );
      if (locStr) lines.push(`       ${dim(locStr)}`);
      if (options?.verbose === true) {
        lines.push(`       ${clean(f.message)}`);
        if (f.evidence) lines.push(`       ${dim(`evidence: ${clean(f.evidence)}`)}`);
        lines.push(`       ${dim(`fix: ${clean(f.suggestion)}`)}`);
      }
    }
    if (sorted.length > visible.length) {
      lines.push(
        dim(`  … ${sorted.length - visible.length} more finding(s) omitted (use --verbose or --html for full ledger).`),
      );
    }
  }

  // Scan meta notes
  const notes: string[] = [];
  if (safeReport.scanMeta.scanTruncated) notes.push('scan truncated at safety cap');
  if (safeReport.scanMeta.skippedSymlinkEscapes > 0) {
    notes.push(`${safeReport.scanMeta.skippedSymlinkEscapes} symlink escape(s) skipped`);
  }
  if (safeReport.scanMeta.skippedTooLarge.length > 0) {
    notes.push(`${safeReport.scanMeta.skippedTooLarge.length} oversized file(s) skipped`);
  }
  if (notes.length > 0) {
    lines.push('');
    lines.push(dim(`Notes: ${notes.join(' · ')}`));
  }

  return `${lines.join('\n')}\n`;
}
