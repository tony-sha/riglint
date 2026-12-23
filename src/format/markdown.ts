// GitHub PR comment / Step Summary Markdown formatter (browser-safe ES2022)

import { getMarkdownLabels, getMcpCoverageLabel, getSeverityLabel, resolveReportLocale } from '../i18n/index.js';
import type {
  Finding,
  FormatOptions,
  ReportLocale,
  RigLintReport,
  Severity,
} from '../types/index.js';
import { redactReport, stripControlChars, truncateDisplayPath } from '../utils/index.js';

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

function formatSignedInt(value: number): string {
  const safe = Number.isFinite(value) ? Math.round(value) : 0;
  return safe > 0 ? `+${formatInt(safe)}` : formatInt(safe);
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

  const locale: ReportLocale = resolveReportLocale(options?.lang, safeReport.locale ?? 'en');
  const labels = getMarkdownLabels(locale);

  const reclaimableStartup = safeReport.findings.reduce(
    (sum, f) => sum + (Number.isFinite(f.estimatedStartupTokensSaved) ? Math.max(0, f.estimatedStartupTokensSaved) : 0),
    0,
  );
  const tax = safeReport.contextTax;
  const scanIncomplete =
    safeReport.scanMeta.scanTruncated === true ||
    safeReport.score.lowerBound === true ||
    safeReport.score.incomplete === true;
  const uniqueIncomplete =
    scanIncomplete ||
    safeReport.summary.uniqueSkillsLowerBound === true ||
    safeReport.summary.uniqueSkillsIncomplete === true;
  const measurement = tax.mcpMeasurement;
  const effectiveTotalStartupTokens =
    measurement !== undefined && tax.effectiveTotalStartupTokens !== undefined
      ? tax.effectiveTotalStartupTokens
      : tax.totalEstimatedStartupTokens;
  const effectiveMcpTokens =
    measurement !== undefined && tax.effectiveMcpTokens !== undefined
      ? tax.effectiveMcpTokens
      : tax.estimatedMcpTokens;
  const displayPct128 = measurement !== undefined ? measurement.effectivePctOf128k : tax.pctOf128k;
  const displayPct200 = measurement !== undefined ? measurement.effectivePctOf200k : tax.pctOf200k;
  const displayCostUncached =
    measurement !== undefined
      ? measurement.effectiveCostPer1000TurnsUncachedUsd
      : tax.estCostPer1000TurnsUncachedUsd;
  const displayCostCached =
    measurement !== undefined
      ? measurement.effectiveCostPer1000TurnsCachedUsd
      : tax.estCostPer1000TurnsCachedUsd;
  const lines: string[] = [];

  lines.push(labels.heading);
  lines.push('');
  const quoteArgs = [
    Math.round(safeReport.score.total),
    escMdText(safeReport.score.grade),
    escMdCode(safeReport.mode),
    safeReport.redacted ? labels.redacted : labels.unredacted,
    escMdCode(`v${safeReport.toolVersion}`),
  ] as const;
  lines.push(
    scanIncomplete
      ? labels.quoteLineIncomplete(...quoteArgs)
      : labels.quoteLine(...quoteArgs),
  );
  lines.push('');
  if (scanIncomplete) {
    lines.push(labels.scanTruncatedNote);
    lines.push('');
  }

  // KPI Summary Table
  lines.push(labels.kpiHeader);
  lines.push(`| :--- | ---: | :--- |`);
  const scoreRowArgs = [
    Math.round(safeReport.score.total),
    escMdText(safeReport.score.grade),
    safeReport.summary.errors,
    safeReport.summary.warnings,
    safeReport.summary.infos,
  ] as const;
  lines.push(
    scanIncomplete
      ? labels.kpiScoreRowIncomplete(...scoreRowArgs)
      : labels.kpiScoreRow(...scoreRowArgs),
  );
  lines.push(
    labels.kpiTaxRow(
      formatInt(effectiveTotalStartupTokens),
      displayPct128.toFixed(1),
      displayPct200.toFixed(1),
    ),
  );
  lines.push(
    labels.kpiCostRow(
      formatUsd(displayCostUncached),
      formatUsd(displayCostCached),
    ),
  );
  const collisionRowArgs = [
    safeReport.collisions.length,
    safeReport.summary.uniqueSkills,
    safeReport.summary.skills,
  ] as const;
  lines.push(
    uniqueIncomplete
      ? labels.kpiCollisionsRowIncomplete(...collisionRowArgs)
      : labels.kpiCollisionsRow(...collisionRowArgs),
  );
  lines.push(labels.kpiReclaimRow(formatInt(reclaimableStartup)));
  lines.push('');

  // Context Tax Breakdown
  lines.push(labels.taxHeading);
  lines.push('');
  lines.push(labels.taxHeader);
  lines.push(`| :--- | :--- | ---: |`);
  lines.push(labels.taxGlobalRow(formatInt(tax.globalInstructionsTokens)));
  lines.push(labels.taxProjectRow(formatInt(tax.projectInstructionsTokens)));
  lines.push(labels.taxSkillRow(formatInt(tax.skillMetadataTokens)));
  lines.push(labels.taxMcpRow(tax.enabledMcpCount, tax.disabledMcpCount, formatInt(tax.estimatedMcpTokens)));
  lines.push(labels.taxTotalRow(formatInt(tax.totalEstimatedStartupTokens)));
  if (measurement !== undefined) {
    lines.push(
      labels.taxEffectiveMcpRow(
        measurement.measuredServers,
        measurement.enabledServers,
        measurement.estimatedServers,
        formatInt(effectiveMcpTokens),
      ),
    );
    lines.push(
      labels.taxCoverageRow(
        getMcpCoverageLabel(measurement.coverage, locale),
        measurement.measuredServers,
        measurement.enabledServers,
        measurement.probeFailedServers,
        measurement.unsupportedTransportServers,
      ),
    );
    lines.push(
      labels.taxStaticBaselineRow(
        formatInt(measurement.staticMcpTokens),
        formatInt(measurement.staticTotalStartupTokens),
        formatSignedInt(measurement.deltaMcpTokens),
        formatSignedInt(measurement.deltaTotalStartupTokens),
      ),
    );
  }
  lines.push('');

  // Trigger Collisions
  if (safeReport.collisions.length > 0) {
    lines.push(labels.collisionsHeading);
    lines.push('');
    lines.push(labels.collisionsHeader);
    lines.push(`| :--- | :--- | ---: | :--- | :--- |`);
    for (const c of safeReport.collisions.slice(0, 10)) {
      const pct = `${Math.round(Math.max(0, Math.min(1, c.score)) * 100)}%`;
      const shared = c.sharedTerms.slice(0, 5).map(escMdCell).join(', ') || '—';
      const sevDisplay = locale === 'zh-CN' ? getSeverityLabel(c.severity, locale) : c.severity;
      lines.push(
        `| ${escMdCode(c.skillA)} | ${escMdCode(c.skillB)} | ${pct} | ${escMdText(sevDisplay)} | ${shared} |`,
      );
    }
    lines.push('');
  }

  // Diet Plan
  if (options?.showPlan !== false && safeReport.dietPlan.length > 0) {
    lines.push(labels.planHeading);
    lines.push('');
    lines.push(labels.planHeader);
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
  lines.push(`<summary><strong>${escMdText(labels.findingsSummary(sorted.length, safeReport.summary.errors, safeReport.summary.warnings, safeReport.summary.infos))}</strong></summary>`);
  lines.push('');

  if (sorted.length === 0) {
    lines.push(labels.findingsClean);
  } else {
    lines.push(labels.findingsHeader);
    lines.push(`| :--- | :--- | :--- | :--- | :--- |`);
    for (const f of visible) {
      const loc = f.aggregation
        ? labels.aggregateLocation(
            f.aggregation.total,
            f.aggregation.samples.map((sample) => truncateDisplayPath(sample)),
            f.aggregation.omitted,
          )
        : f.locations[0]
          ? `${truncateDisplayPath(f.locations[0].path)}${f.locations[0].line !== undefined ? `:${f.locations[0].line}` : ''}`
          : '—';
      const sevDisplay = locale === 'zh-CN' ? getSeverityLabel(f.severity, locale) : f.severity.toUpperCase();
      lines.push(
        `| ${escMdText(sevDisplay)} | ${escMdCode(f.ruleId)} | ${escMdCell(f.title)} | ${loc === '—' ? '—' : f.aggregation ? escMdCell(loc) : escMdCode(loc)} | ${escMdCell(f.suggestion)} |`,
      );
    }
    if (sorted.length > visible.length) {
      lines.push('');
      lines.push(labels.findingsShowing(visible.length, sorted.length));
    }
  }

  lines.push('');
  lines.push(`</details>`);

  return `${lines.join('\n')}\n`;
}
