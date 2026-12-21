// GitHub PR comment / Step Summary Markdown formatter (browser-safe ES2022)

import type {
  Finding,
  FormatOptions,
  RigLintReport,
  Severity,
} from '../types/index.js';
import { redactReport, stripControlChars } from '../utils/index.js';

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escMdText(value: string): string {
  return stripControlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function escMdCell(value: string): string {
  return escMdText(value)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|');
}

function escMdCode(value: string): string {
  const cleaned = stripControlChars(value)
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
  const safe = cleaned.replace(/`/g, "'");
  return `\`${safe}\``;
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

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const ruleCmp = cmpCodeUnit(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    return cmpCodeUnit(a.id, b.id);
  });
}

export function formatMarkdownReport(
  report: RigLintReport,
  options?: FormatOptions,
): string {
  const safeReport =
    options?.redact === false || report.redacted
      ? report
      : redactReport(report, {
          homeDirs: options?.homeDirs,
          username: options?.username,
        });

  const reclaimableStartup = safeReport.findings.reduce(
    (sum, f) => sum + (Number.isFinite(f.estimatedStartupTokensSaved) ? Math.max(0, f.estimatedStartupTokensSaved) : 0),
    0,
  );
  const tax = safeReport.contextTax;
  const lines: string[] = [];

  lines.push(`## riglint Audit Report`);
  lines.push('');
  lines.push(
    `> **Score:** **${Math.round(safeReport.score.total)}/100 (Grade ${escMdText(safeReport.score.grade)})** · **Mode:** ${escMdCode(safeReport.mode)} · **Privacy:** ${safeReport.redacted ? 'Redacted' : 'Unredacted'} · **Tool:** ${escMdCode(`v${safeReport.toolVersion}`)}`,
  );
  lines.push('');

  // KPI Summary Table
  lines.push(`| Metric | Value | Notes |`);
  lines.push(`| :--- | ---: | :--- |`);
  lines.push(
    `| Health Score | **${Math.round(safeReport.score.total)}/100** | Grade ${escMdText(safeReport.score.grade)} (${safeReport.summary.errors}E / ${safeReport.summary.warnings}W / ${safeReport.summary.infos}I) |`,
  );
  lines.push(
    `| Startup Context Tax | **${formatInt(tax.totalEstimatedStartupTokens)} tok** | ${tax.pctOf128k.toFixed(1)}% of 128k · ${tax.pctOf200k.toFixed(1)}% of 200k |`,
  );
  lines.push(
    `| Est. Cost / 1,000 Turns | **${formatUsd(tax.estCostPer1000TurnsUncachedUsd)}** | ${formatUsd(tax.estCostPer1000TurnsCachedUsd)} cached ($3 / $0.30 per MTok ref) |`,
  );
  lines.push(
    `| Trigger Collisions | **${safeReport.collisions.length}** | ${safeReport.summary.uniqueSkills} unique skills (${safeReport.summary.skills} total records) |`,
  );
  lines.push(
    `| Reclaimable Tokens / Turn | **${formatInt(reclaimableStartup)} tok** | Always-loaded startup tokens across findings |`,
  );
  lines.push('');

  // Context Tax Breakdown
  lines.push(`### Context Tax Breakdown`);
  lines.push('');
  lines.push(`| Component | Basis | Tokens |`);
  lines.push(`| :--- | :--- | ---: |`);
  lines.push(`| Global Instructions | measured | ${formatInt(tax.globalInstructionsTokens)} |`);
  lines.push(`| Project Instructions | measured | ${formatInt(tax.projectInstructionsTokens)} |`);
  lines.push(`| Skill Metadata (deduped) | measured | ${formatInt(tax.skillMetadataTokens)} |`);
  lines.push(
    `| MCP Tool Schemas (${tax.enabledMcpCount} on / ${tax.disabledMcpCount} off) | estimated | ${formatInt(tax.estimatedMcpTokens)} |`,
  );
  lines.push(`| **Total Startup Tax** | **combined** | **${formatInt(tax.totalEstimatedStartupTokens)}** |`);
  lines.push('');

  // Trigger Collisions
  if (safeReport.collisions.length > 0) {
    lines.push(`### Skill Trigger Collisions`);
    lines.push('');
    lines.push(`| Skill A | Skill B | Score | Severity | Shared Terms |`);
    lines.push(`| :--- | :--- | ---: | :--- | :--- |`);
    for (const c of safeReport.collisions.slice(0, 10)) {
      const pct = `${Math.round(Math.max(0, Math.min(1, c.score)) * 100)}%`;
      const shared = c.sharedTerms.slice(0, 5).map(escMdCell).join(', ') || '—';
      lines.push(
        `| ${escMdCode(c.skillA)} | ${escMdCode(c.skillB)} | ${pct} | ${escMdText(c.severity)} | ${shared} |`,
      );
    }
    lines.push('');
  }

  // Diet Plan
  if (options?.showPlan !== false && safeReport.dietPlan.length > 0) {
    lines.push(`### Ranked Diet Plan`);
    lines.push('');
    lines.push(`| Rank | Rule | Action | Startup Saved | On-Demand Saved |`);
    lines.push(`| ---: | :--- | :--- | ---: | ---: |`);
    const orderedPlan = [...safeReport.dietPlan].sort((a, b) => a.rank - b.rank);
    for (const item of orderedPlan) {
      lines.push(
        `| #${item.rank} | ${escMdCode(item.ruleId)} | ${escMdCell(item.title)} — ${escMdCell(item.action)} | ${formatInt(item.startupTokensSaved)} | ${formatInt(item.onDemandTokensSaved)} |`,
      );
    }
    lines.push('');
  }

  // Collapsible Findings Details
  const sorted = sortFindings(safeReport.findings);
  const maxFindings =
    options?.maxFindings !== undefined ? Math.max(0, options.maxFindings) : sorted.length;
  const visible = sorted.slice(0, maxFindings);

  lines.push(`<details>`);
  lines.push(`<summary><strong>Findings (${sorted.length}: ${safeReport.summary.errors} errors, ${safeReport.summary.warnings} warnings, ${safeReport.summary.infos} info)</strong></summary>`);
  lines.push('');

  if (sorted.length === 0) {
    lines.push(`No findings detected.`);
  } else {
    lines.push(`| Severity | Rule | Title | Location | Suggestion |`);
    lines.push(`| :--- | :--- | :--- | :--- | :--- |`);
    for (const f of visible) {
      const loc = f.locations[0]
        ? `${f.locations[0].path}${f.locations[0].line !== undefined ? `:${f.locations[0].line}` : ''}`
        : '—';
      lines.push(
        `| ${escMdText(f.severity.toUpperCase())} | ${escMdCode(f.ruleId)} | ${escMdCell(f.title)} | ${loc === '—' ? '—' : escMdCode(loc)} | ${escMdCell(f.suggestion)} |`,
      );
    }
    if (sorted.length > visible.length) {
      lines.push('');
      lines.push(`_Showing ${visible.length} of ${sorted.length} findings._`);
    }
  }

  lines.push('');
  lines.push(`</details>`);

  return `${lines.join('\n')}\n`;
}
