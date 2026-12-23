// Compact, ANSI-safe terminal report formatter (browser-safe ES2022, pure options.color flag)

import {
  getMcpSourceLabel,
  getPillarShortLabel,
  getSeverityLabel,
  getTerminalLabels,
  resolveReportLocale,
} from '../i18n/index.js';
import type {
  Finding,
  FormatOptions,
  PillarId,
  ReportLocale,
  RigLintReport,
  Severity,
} from '../types/index.js';
import { redactReport, stripControlChars, truncateDisplayPath } from '../utils/index.js';

const PILLAR_IDS: readonly PillarId[] = [
  'context-budget',
  'trigger-clarity',
  'rule-hygiene',
  'sync-structure',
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

function severityTag(sev: Severity, useColor: boolean, locale: ReportLocale): string {
  if (locale === 'zh-CN') {
    const label = getSeverityLabel(sev, locale);
    if (sev === 'error') return wrapAnsi('1;31', label, useColor);
    if (sev === 'warn') return wrapAnsi('1;33', label, useColor);
    return wrapAnsi('36', label, useColor);
  }
  if (sev === 'error') return wrapAnsi('1;31', 'ERR ', useColor);
  if (sev === 'warn') return wrapAnsi('1;33', 'WARN', useColor);
  return wrapAnsi('36', 'INFO', useColor);
}

function formatSignedInt(value: number): string {
  const safe = Number.isFinite(value) ? Math.round(value) : 0;
  return safe > 0 ? `+${formatInt(safe)}` : formatInt(safe);
}

function gradeColor(grade: RigLintReport['score']['grade']): string {
  if (grade === 'A') return '1;32';
  if (grade === 'B') return '1;34';
  if (grade === 'C') return '1;33';
  return '1;31';
}

function buildContextTaxBar(
  tax: RigLintReport['contextTax'],
  width: number,
  mcpTokensOverride?: number,
): string {
  const globalTok = Math.max(0, tax.globalInstructionsTokens);
  const projectTok = Math.max(0, tax.projectInstructionsTokens);
  const skillTok = Math.max(0, tax.skillMetadataTokens);
  const mcpTok = Math.max(0, mcpTokensOverride ?? tax.estimatedMcpTokens);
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

  const locale: ReportLocale = resolveReportLocale(options?.lang, safeReport.locale ?? 'en');
  const labels = getTerminalLabels(locale);

  const bold = (s: string): string => wrapAnsi('1', s, useColor);
  const dim = (s: string): string => wrapAnsi('2', s, useColor);

  const lines: string[] = [];
  const privacyLabel = safeReport.redacted ? labels.redacted : labels.unredacted;
  lines.push(
    `${bold(`riglint v${clean(safeReport.toolVersion)}`)}  ${dim(`${labels.mode}=${clean(safeReport.mode)}  ${labels.privacy}=${privacyLabel}`)}`,
  );
  lines.push(dim('─'.repeat(78)));

  // Health Score + Pillars
  const scanIncomplete =
    safeReport.scanMeta.scanTruncated === true ||
    safeReport.score.lowerBound === true ||
    safeReport.score.incomplete === true;
  const uniqueIncomplete =
    scanIncomplete ||
    safeReport.summary.uniqueSkillsLowerBound === true ||
    safeReport.summary.uniqueSkillsIncomplete === true;
  const scoreVal = Math.round(Math.max(0, Math.min(100, safeReport.score.total)));
  const scoreBar = renderBar(scoreVal / 100, 24);
  const scoreText = scanIncomplete
    ? `${scoreVal}/100 (${safeReport.score.grade}) · ${labels.incompleteScanLowerBound}`
    : `${scoreVal}/100 (${safeReport.score.grade})`;
  const gradeBadge = wrapAnsi(gradeColor(safeReport.score.grade), scoreText, useColor);
  const staticScoreNote =
    safeReport.score.staticTotal !== undefined && safeReport.score.staticGrade !== undefined
      ? `  ${dim(labels.staticBaseline(safeReport.score.staticTotal, safeReport.score.staticGrade))}`
      : '';
  lines.push(`${labels.healthScore} [${scoreBar}] ${gradeBadge}${staticScoreNote}`);

  const pillarLine = PILLAR_IDS.map((id) => {
    const entry = safeReport.score.pillars[id];
    const s = Math.round(entry?.score ?? 0);
    const m = Math.round(entry?.max ?? 25);
    return `${getPillarShortLabel(id, locale)} ${s}/${m}`;
  }).join('  ·  ');
  lines.push(`${labels.pillars} ${dim(pillarLine)}`);

  // Context Tax breakdown
  const tax = safeReport.contextTax;
  const measurement = tax.mcpMeasurement;
  const effectiveMcpTokens =
    measurement !== undefined && tax.effectiveMcpTokens !== undefined
      ? tax.effectiveMcpTokens
      : tax.estimatedMcpTokens;
  const effectiveTotalTokens =
    measurement !== undefined && tax.effectiveTotalStartupTokens !== undefined
      ? tax.effectiveTotalStartupTokens
      : tax.totalEstimatedStartupTokens;
  const pct128 = measurement !== undefined ? measurement.effectivePctOf128k : tax.pctOf128k;
  const pct200 = measurement !== undefined ? measurement.effectivePctOf200k : tax.pctOf200k;
  const costUncached =
    measurement !== undefined ? measurement.effectiveCostPer1000TurnsUncachedUsd : tax.estCostPer1000TurnsUncachedUsd;
  const taxBar = buildContextTaxBar(tax, 24, measurement !== undefined ? effectiveMcpTokens : undefined);
  lines.push(
    `${labels.contextTax} [${taxBar}] ${formatInt(effectiveTotalTokens)} tok (${pct128.toFixed(1)}% 128k | ${pct200.toFixed(1)}% 200k)`,
  );
  if (measurement !== undefined) {
    lines.push(
      dim(
        `              ${labels.mcpSourceSummary(
          measurement.measuredServers,
          measurement.enabledServers,
          measurement.estimatedServers,
          measurement.probeFailedServers,
          measurement.unsupportedTransportServers,
          formatInt(measurement.staticMcpTokens),
          formatSignedInt(measurement.deltaMcpTokens),
        )}`,
      ),
    );
  }
  lines.push(
    dim(
      `              G=${formatInt(tax.globalInstructionsTokens)}  P=${formatInt(tax.projectInstructionsTokens)}  S=${formatInt(tax.skillMetadataTokens)}  M=${formatInt(effectiveMcpTokens)} (${labels.estLabel(tax.enabledMcpCount, tax.disabledMcpCount)})  ~${formatUsd(costUncached)}${labels.turnsSuffix}`,
    ),
  );

  lines.push(
    `${labels.inventory} ${labels.inventoryLine(safeReport.summary.instructionFiles, safeReport.summary.skills, safeReport.summary.uniqueSkills, safeReport.summary.mcpServers, safeReport.summary.enabledMcpServers, uniqueIncomplete)}`,
  );
  lines.push(
    `${labels.summary} ${labels.summaryLine(safeReport.summary.errors, safeReport.summary.warnings, safeReport.summary.infos, safeReport.collisions.length)}`,
  );

  if (options?.verbose === true && measurement !== undefined) {
    lines.push('');
    lines.push(bold(labels.mcpSourcesHeading));
    const servers = [...measurement.servers].sort((a, b) => cmpCodeUnit(a.serverRef, b.serverRef));
    for (const server of servers) {
      const detail = labels.mcpServerDetail(
        server.measuredTokens !== undefined ? formatInt(server.measuredTokens) : '—',
        formatInt(server.staticTokens),
        formatInt(server.effectiveTokens),
      );
      lines.push(
        dim(
          labels.mcpServerLine(
            clean(server.serverRef),
            clean(server.displayPath),
            getMcpSourceLabel(server.source, locale),
            detail,
          ),
        ),
      );
    }
  }

  // Top 3 Diet Plan wins
  if (options?.showPlan !== false && safeReport.dietPlan.length > 0) {
    const topPlan = [...safeReport.dietPlan].sort((a, b) => a.rank - b.rank).slice(0, 3);
    lines.push('');
    lines.push(bold(labels.topPlanTitle));
    for (const item of topPlan) {
      const saveParts: string[] = [];
      if (item.startupTokensSaved > 0) {
        saveParts.push(labels.savingsStartup(formatInt(item.startupTokensSaved)));
      }
      if (item.onDemandTokensSaved > 0) {
        saveParts.push(labels.savingsOnDemand(formatInt(item.onDemandTokensSaved)));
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
  lines.push(bold(labels.findingsTitle(sorted.length)));
  if (sorted.length === 0) {
    lines.push(`  ${wrapAnsi('32', labels.cleanRig, useColor)}`);
  } else {
    const visible = sorted.slice(0, maxFindings);
    for (const f of visible) {
      const primaryLoc = f.locations[0];
      const locStr = primaryLoc
        ? `${truncateDisplayPath(clean(primaryLoc.path))}${primaryLoc.line !== undefined ? `:${primaryLoc.line}` : ''}`
        : '';
      lines.push(
        `  ${severityTag(f.severity, useColor, locale)} ${bold(clean(f.ruleId))}  ${clean(f.title)}`,
      );
      if (f.aggregation) {
        lines.push(`       ${dim(clean(f.message))}`);
        for (const sample of f.aggregation.samples) {
          lines.push(`       - ${dim(truncateDisplayPath(clean(sample)))}`);
        }
      } else if (locStr) {
        lines.push(`       ${dim(locStr)}`);
      }
      if (options?.verbose === true) {
        if (!f.aggregation) lines.push(`       ${clean(f.message)}`);
        if (f.evidence) lines.push(`       ${dim(`${labels.evidencePrefix} ${clean(f.evidence)}`)}`);
        lines.push(`       ${dim(`${labels.fixPrefix} ${clean(f.suggestion)}`)}`);
      }
    }
    if (sorted.length > visible.length) {
      lines.push(dim(labels.omittedLine(sorted.length - visible.length)));
    }
  }

  // Scan meta notes
  const notes: string[] = [];
  if (safeReport.scanMeta.scanTruncated) notes.push(labels.noteTruncated);
  if (safeReport.scanMeta.skippedSymlinkEscapes > 0) {
    notes.push(labels.noteSymlinks(safeReport.scanMeta.skippedSymlinkEscapes));
  }
  if (safeReport.scanMeta.skippedTooLarge.length > 0) {
    notes.push(labels.noteTooLarge(safeReport.scanMeta.skippedTooLarge.length));
  }
  if (notes.length > 0) {
    lines.push('');
    lines.push(dim(`${labels.notesPrefix} ${notes.join(' · ')}`));
  }

  return `${lines.join('\n')}\n`;
}
