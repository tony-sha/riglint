// Compact ANSI-safe terminal formatter for runtime-trace reports.
//
// Shows the static baseline summary alongside runtime statistics, coverage,
// token comparison, Skill/MCP stats, unknown references, dropped counts and
// dynamic findings. The report must already be redacted; only counts, enums,
// numbers, fixed text and 12-char short hashes are rendered.

import { resolveReportLocale } from '../i18n/index.js';
import { getTraceUiLabels } from '../i18n/trace-ui.js';
import type {
  RigLintTraceReport,
  RuntimeFinding,
  TraceFormatOptions,
} from '../types/runtime.js';
import type { Severity } from '../types/index.js';
import { stripControlChars } from '../utils/index.js';

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clean(str: unknown): string {
  return stripControlChars(String(str ?? '')).replace(/\r?\n/g, ' ').trim();
}

function formatInt(value: number | null | undefined): string {
  const safe = Number.isFinite(value as number) ? Math.round(value as number) : 0;
  const neg = safe < 0;
  const digits = String(Math.abs(safe));
  let out = '';
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return neg ? `-${out}` : out;
}

function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  return `${formatInt(value)}ms`;
}

function formatRel(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  return `${(value * 100).toFixed(1)}%`;
}

function wrapAnsi(code: string, text: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function severityTag(sev: Severity, useColor: boolean, word: string): string {
  if (sev === 'error') return wrapAnsi('1;31', word, useColor);
  if (sev === 'warn') return wrapAnsi('1;33', word, useColor);
  return wrapAnsi('36', word, useColor);
}

function sortFindings(findings: RuntimeFinding[]): RuntimeFinding[] {
  return [...findings].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const ruleCmp = cmpCodeUnit(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    return cmpCodeUnit(a.id, b.id);
  });
}

export function formatTraceTerminalReport(
  report: RigLintTraceReport,
  options?: TraceFormatOptions,
): string {
  const useColor = options?.color === true;
  const locale = resolveReportLocale(options?.lang, report.baseline.locale ?? 'en');
  const L = getTraceUiLabels(locale);

  const bold = (s: string): string => wrapAnsi('1', s, useColor);
  const dim = (s: string): string => wrapAnsi('2', s, useColor);

  const r = report.runtime;
  const b = report.baseline;
  const lines: string[] = [];

  lines.push(
    `${bold(`riglint v${clean(report.toolVersion)}`)}  ${dim(
      `${L.runtimeTag}  ${L.redactedBadge}=${report.redacted ? L.yes : L.no}`,
    )}`,
  );
  lines.push(dim('─'.repeat(78)));

  // ---- Static baseline summary -------------------------------------------
  lines.push(bold(L.baselineHeading));
  const scoreVal = Math.round(Math.max(0, Math.min(100, b.score.total)));
  const scanIncomplete =
    b.scanMeta.scanTruncated === true ||
    b.score.lowerBound === true ||
    b.score.incomplete === true ||
    b.summary.uniqueSkillsLowerBound === true ||
    b.summary.uniqueSkillsIncomplete === true;
  const scoreLabel = scanIncomplete
    ? `${scoreVal}/100 (${clean(b.score.grade)}) · ${L.incompleteScanLowerBound}`
    : `${scoreVal}/100 (${clean(b.score.grade)})`;
  lines.push(
    `  ${L.score}: ${bold(scoreLabel)}   ${L.errors}: ${b.summary.errors}   ${L.warnings}: ${b.summary.warnings}   ${L.infos}: ${b.summary.infos}   ${L.collisions}: ${b.collisions.length}`,
  );
  lines.push(
    `  ${L.contextTax}: ${formatInt(b.contextTax.totalEstimatedStartupTokens)} tok   ${L.instructions}: ${b.summary.instructionFiles}   ${L.skills}: ${b.summary.skills}${scanIncomplete ? ` (${L.incompleteScanLowerBound})` : ''}   ${L.mcpServers}: ${b.summary.mcpServers}`,
  );

  // ---- Runtime overview ----------------------------------------------------
  const tm = r.traceMeta;
  lines.push('');
  lines.push(bold(L.runtimeHeading));
  lines.push(
    `  ${L.baselineStatus}: ${L.baselineStatusValues[tm.baselineStatus]}   ${L.traceTruncated}: ${tm.truncated ? L.yes : L.no}   ${L.stopReason}: ${clean(tm.stopReason)}`,
  );
  lines.push(
    `  ${L.totalSessions}: ${formatInt(tm.totalSessions)} (${L.completeSessions} ${tm.completeSessions}, ${L.incompleteSessions} ${tm.incompleteSessions})   ${L.matchedSessions}: ${r.coverage.matchedSessions}   ${L.mismatchSessions}: ${r.coverage.mismatchSessions}`,
  );
  lines.push(
    `  ${L.acceptedEvents}: ${formatInt(tm.acceptedEvents)}   ${L.totalEvents}: ${formatInt(r.eventCounts.total)}   ${L.droppedEvents}: ${formatInt(r.droppedEvents.total)}`,
  );
  lines.push(
    `  ${L.linesProcessed}: ${formatInt(tm.linesProcessed)} / ${L.physicalLines} ${formatInt(tm.physicalLines)}   ${L.inputBytes}: ${formatInt(tm.inputBytes)}`,
  );
  lines.push(
    `  ${L.fingerprint}: ${dim(clean(tm.baselineFingerprint).slice(0, 12))}   ${L.estimatorVersion}: ${dim(clean(tm.tokenEstimatorVersion))}`,
  );

  // Event counts
  const ec = r.eventCounts;
  lines.push('');
  lines.push(bold(L.eventCountsHeading));
  lines.push(
    `  ${L.eventSessionStart}=${ec.session_start}  ${L.eventInstructionLoaded}=${ec.instruction_loaded}  ${L.eventSkillActivated}=${ec.skill_activated}  ${L.eventMcpStarted}=${ec.mcp_started}  ${L.eventMcpCalled}=${ec.mcp_called}  ${L.eventSessionEnd}=${ec.session_end}  ${dim(`${L.totalEvents}=${ec.total}`)}`,
  );

  // Coverage
  const cov = r.coverage;
  lines.push('');
  lines.push(bold(L.coverageHeading));
  lines.push(
    `  ${cov.incomplete ? wrapAnsi('1;33', L.coverageIncomplete, useColor) : wrapAnsi('1;32', L.coverageComplete, useColor)}  ` +
      `${L.sessionsWithStartupTokens}: ${cov.sessionsWithStartupTokens}  ${L.incompleteTurnGroups}: ${cov.incompleteTurnGroups}  ${L.unmappedSkillActivations}: ${cov.unmappedSkillActivations}`,
  );
  if (cov.rulesEvaluated.length > 0) {
    lines.push(`  ${L.rulesEvaluated}: ${dim(cov.rulesEvaluated.join(', '))}`);
  }

  // ---- Sessions ------------------------------------------------------------
  if (r.sessions.length > 0) {
    const sessions = [...r.sessions].sort((a, z) => cmpCodeUnit(a.sessionRef, z.sessionRef));
    lines.push('');
    lines.push(bold(`${L.overviewHeading} · ${L.colSession}`));
    for (const s of sessions) {
      const end = s.endStatus ? L.endStatusValues[s.endStatus] : '-';
      lines.push(
        `  ${dim(s.sessionRef)}  ${clean(s.agent)}  ${L.baselineStatusValues[s.baselineStatus]}  ${s.complete ? L.yes : L.no}  ${end}  ` +
          `ev=${s.eventCount} instr=${s.instructionLoads} skill=${s.skillActivations} mcp=${s.mcpStarts}/${s.mcpCalls}  ` +
          `rtok=${s.runtimeStartupTokens === null ? '-' : formatInt(s.runtimeStartupTokens)}`,
      );
    }
  }

  // ---- Token comparison ----------------------------------------------------
  if (r.tokenComparison.length > 0) {
    const tokens = [...r.tokenComparison].sort((a, z) =>
      cmpCodeUnit(a.sessionRef, z.sessionRef),
    );
    lines.push('');
    lines.push(bold(L.tokenHeading));
    for (const t of tokens) {
      const sevWord =
        t.severity === 'error'
          ? L.severityValues.error
          : t.severity === 'warn'
            ? L.severityValues.warn
            : t.severity === 'ok'
              ? L.yes
              : L.unknown;
      lines.push(
        `  ${dim(t.sessionRef)}  ${L.tokenStatusValues[t.status]}  ` +
          `static=${formatInt(t.staticStartupTokens)} runtime=${t.runtimeStartupTokens === null ? '-' : formatInt(t.runtimeStartupTokens)} ` +
          `Δ=${t.deltaAbs === null ? '-' : formatInt(t.deltaAbs)} (${formatRel(t.deltaRel)})  [${sevWord}]`,
      );
    }
  }

  // ---- Skill stats ---------------------------------------------------------
  if (r.skillActivations.length > 0) {
    const skills = [...r.skillActivations].sort((a, z) =>
      cmpCodeUnit(a.skillRef, z.skillRef),
    );
    lines.push('');
    lines.push(bold(L.skillsHeading));
    for (const s of skills) {
      const flag = s.unknown ? ` ${wrapAnsi('1;33', L.colUnknown, useColor)}` : '';
      lines.push(
        `  ${dim(s.skillRef)}${flag}  act=${s.activations} sess=${s.sessions} turns=${s.turns}  ` +
          `(${L.modeStartup}=${s.modes.startup} ${L.modeTrigger}=${s.modes.trigger} ${L.modeExplicit}=${s.modes.explicit})`,
      );
    }
  }

  // ---- MCP stats -----------------------------------------------------------
  if (r.mcpStats.length > 0) {
    const servers = [...r.mcpStats].sort((a, z) => cmpCodeUnit(a.serverRef, z.serverRef));
    lines.push('');
    lines.push(bold(L.mcpHeading));
    for (const m of servers) {
      const enabled =
        m.enabled === null ? L.unknown : m.enabled ? L.enabled : L.disabled;
      const flag = m.unknown ? ` ${wrapAnsi('1;33', L.colUnknown, useColor)}` : '';
      lines.push(
        `  ${dim(m.serverRef)}${flag}  ${L.colEnabled}=${enabled}  ` +
          `start=${m.starts}${m.startFailures ? `/${wrapAnsi('1;31', String(m.startFailures), useColor)}` : ''} ` +
          `call=${m.calls}${m.callFailures ? `/${wrapAnsi('1;31', String(m.callFailures), useColor)}` : ''}  ` +
          `max=${formatMs(m.maxStartDurationMs)}/${formatMs(m.maxCallDurationMs)}  sess=${m.sessions}`,
      );
    }
  }

  // ---- Unknown references --------------------------------------------------
  if (r.unknownReferences.length > 0) {
    const unknowns = [...r.unknownReferences].sort((a, z) => {
      const k = cmpCodeUnit(a.kind, z.kind);
      return k !== 0 ? k : cmpCodeUnit(a.refHash, z.refHash);
    });
    lines.push('');
    lines.push(bold(L.unknownHeading));
    for (const u of unknowns) {
      lines.push(
        `  ${L.kindValues[u.kind]}  ${dim(u.refHash)}  ${L.colCount}=${u.count}  ${L.colSessions}=${u.sessions}`,
      );
    }
  }

  // ---- Dropped events ------------------------------------------------------
  const droppedEntries = Object.entries(r.droppedEvents.byReason).filter(
    ([, n]) => n > 0,
  );
  lines.push('');
  lines.push(bold(`${L.droppedHeading} (${formatInt(r.droppedEvents.total)})`));
  if (droppedEntries.length === 0) {
    lines.push(`  ${dim(L.none)}`);
  } else {
    for (const [reason, n] of droppedEntries) {
      lines.push(`  ${L.dropReasonValues[reason] ?? clean(reason)}: ${n}`);
    }
  }

  // ---- Dynamic findings ---------------------------------------------------
  const sorted = sortFindings(r.findings);
  const maxFindings =
    options?.maxFindings !== undefined
      ? Math.max(0, options.maxFindings)
      : options?.verbose === true
        ? sorted.length
        : 20;

  lines.push('');
  lines.push(bold(`${L.findingsHeading} (${sorted.length})`));
  if (sorted.length === 0) {
    lines.push(`  ${wrapAnsi('32', L.noFindings, useColor)}`);
  } else {
    const visible = sorted.slice(0, maxFindings);
    for (const f of visible) {
      lines.push(
        `  ${severityTag(f.severity, useColor, L.severityValues[f.severity])} ${bold(clean(f.ruleId))}  ${clean(f.title)}`,
      );
      lines.push(`       ${clean(f.message)}`);
      if (options?.verbose === true || f.evidence) {
        if (f.evidence) lines.push(`       ${dim(clean(f.evidence))}`);
        lines.push(`       ${dim(`${L.colSuggestion}: ${clean(f.suggestion)}`)}`);
      }
    }
    if (sorted.length > visible.length) {
      lines.push(dim(L.omittedRows(sorted.length - visible.length)));
    }
  }

  // ---- Diagnostics ---------------------------------------------------------
  if (r.diagnostics.length > 0) {
    const diags = [...r.diagnostics].sort((a, z) => {
      const c = cmpCodeUnit(a.code, z.code);
      return c !== 0 ? c : cmpCodeUnit(a.sessionRef ?? '', z.sessionRef ?? '');
    });
    lines.push('');
    lines.push(bold(L.diagnosticsHeading));
    for (const d of diags) {
      lines.push(`  ${dim(clean(d.code))}${d.sessionRef ? `  ${dim(d.sessionRef)}` : ''}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
