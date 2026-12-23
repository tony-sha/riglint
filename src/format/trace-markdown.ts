// GitHub-flavored Markdown formatter for runtime-trace reports (browser-safe).
//
// Renders the static baseline summary plus runtime statistics, coverage, token
// comparison, Skill/MCP stats, unknown references, dropped counts and dynamic
// findings. The report is expected to already be redacted.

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

function escMdText(value: unknown): string {
  return stripControlChars(String(value ?? ''))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function escMdCell(value: unknown): string {
  return escMdText(value)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|');
}

function code(value: unknown): string {
  return `\`${escMdText(value).replace(/`/g, "'")}\``;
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

function formatRel(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  return `${(value * 100).toFixed(1)}%`;
}

function mdTable(headers: string[], rows: unknown[][]): string {
  const head = `| ${headers.map((h) => escMdCell(h)).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${row.map((c) => escMdCell(c)).join(' | ')} |`).join('\n');
  return [head, sep, body].join('\n');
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

function yesNo(value: boolean, L: ReturnType<typeof getTraceUiLabels>): string {
  return value ? L.yes : L.no;
}

export function formatTraceMarkdownReport(
  report: RigLintTraceReport,
  options?: TraceFormatOptions,
): string {
  const locale = resolveReportLocale(options?.lang, report.baseline.locale ?? 'en');
  const L = getTraceUiLabels(locale);

  const r = report.runtime;
  const b = report.baseline;
  const tm = r.traceMeta;
  const out: string[] = [];

  out.push(`# ${L.title}`);
  out.push('');
  out.push(
    `> riglint v${escMdText(report.toolVersion)} · ${L.runtimeTag} · ${L.redactedBadge}: ${yesNo(report.redacted, L)}`,
  );
  out.push('');

  // ---- Static baseline -----------------------------------------------------
  out.push(`## ${L.baselineHeading}`);
  out.push('');
  const scanIncomplete =
    b.scanMeta.scanTruncated === true ||
    b.score.lowerBound === true ||
    b.score.incomplete === true ||
    b.summary.uniqueSkillsLowerBound === true ||
    b.summary.uniqueSkillsIncomplete === true;
  out.push(
    `- **${L.score}:** ${Math.round(b.score.total)}/100 (${escMdText(b.score.grade)})${scanIncomplete ? ` · ${escMdText(L.incompleteScanLowerBound)}` : ''}`,
  );
  out.push(
    `- **${L.errors}/${L.warnings}/${L.infos}:** ${b.summary.errors} / ${b.summary.warnings} / ${b.summary.infos}`,
  );
  out.push(
    `- **${L.collisions}:** ${b.collisions.length} · **${L.contextTax}:** ${formatInt(b.contextTax.totalEstimatedStartupTokens)} tok`,
  );
  out.push(
    `- **${L.instructions}/${L.skills}/${L.mcpServers}:** ${b.summary.instructionFiles} / ${b.summary.skills}${scanIncomplete ? ` (${escMdText(L.incompleteScanLowerBound)})` : ''} / ${b.summary.mcpServers}`,
  );
  out.push('');

  // ---- Overview ------------------------------------------------------------
  out.push(`## ${L.runtimeHeading}`);
  out.push('');
  out.push(`### ${L.overviewHeading}`);
  out.push('');
  out.push(
    `- **${L.baselineStatus}:** ${L.baselineStatusValues[tm.baselineStatus]} · **${L.traceTruncated}:** ${yesNo(tm.truncated, L)} · **${L.stopReason}:** ${escMdText(tm.stopReason)}`,
  );
  out.push(
    `- **${L.totalSessions}:** ${formatInt(tm.totalSessions)} (${L.completeSessions} ${tm.completeSessions}, ${L.incompleteSessions} ${tm.incompleteSessions})`,
  );
  out.push(
    `- **${L.acceptedEvents}:** ${formatInt(tm.acceptedEvents)} · **${L.totalEvents}:** ${formatInt(r.eventCounts.total)} · **${L.droppedEvents}:** ${formatInt(r.droppedEvents.total)}`,
  );
  out.push(
    `- **${L.linesProcessed}/${L.physicalLines}:** ${formatInt(tm.linesProcessed)} / ${formatInt(tm.physicalLines)} · **${L.inputBytes}:** ${formatInt(tm.inputBytes)}`,
  );
  out.push(
    `- **${L.fingerprint}:** ${code(tm.baselineFingerprint.slice(0, 12))} · **${L.estimatorVersion}:** ${code(tm.tokenEstimatorVersion)}`,
  );
  out.push('');

  // Event counts
  const ec = r.eventCounts;
  out.push(`### ${L.eventCountsHeading}`);
  out.push('');
  out.push(
    mdTable(
      [
        L.eventSessionStart,
        L.eventInstructionLoaded,
        L.eventSkillActivated,
        L.eventMcpStarted,
        L.eventMcpCalled,
        L.eventSessionEnd,
        L.totalEvents,
      ],
      [[ec.session_start, ec.instruction_loaded, ec.skill_activated, ec.mcp_started, ec.mcp_called, ec.session_end, ec.total]],
    ),
  );
  out.push('');

  // Coverage
  const cov = r.coverage;
  out.push(`### ${L.coverageHeading}`);
  out.push('');
  out.push(
    `- **${cov.incomplete ? L.coverageIncomplete : L.coverageComplete}**`,
  );
  out.push(
    `- ${L.completeSessions}: ${cov.completeSessions} · ${L.incompleteSessions}: ${cov.incompleteSessions} · ${L.matchedSessions}: ${cov.matchedSessions} · ${L.mismatchSessions}: ${cov.mismatchSessions}`,
  );
  out.push(
    `- ${L.sessionsWithStartupTokens}: ${cov.sessionsWithStartupTokens} · ${L.incompleteTurnGroups}: ${cov.incompleteTurnGroups} · ${L.unmappedSkillActivations}: ${cov.unmappedSkillActivations}`,
  );
  if (cov.rulesEvaluated.length > 0) {
    out.push(`- ${L.rulesEvaluated}: ${cov.rulesEvaluated.map((x) => code(x)).join(' ')}`);
  }
  out.push('');

  // Sessions
  out.push(`### ${L.colSession}`);
  out.push('');
  if (r.sessions.length === 0) {
    out.push(`_${L.none}_`);
    out.push('');
  } else {
    const sessions = [...r.sessions].sort((a, z) => cmpCodeUnit(a.sessionRef, z.sessionRef));
    out.push(
      mdTable(
        [L.colSession, L.colAgent, L.colBaseline, L.colComplete, L.colEnd, L.colEvents, L.colInstructions, L.colSkillActs, L.colMcpStarts, L.colMcpCalls, L.colRuntimeTokens],
        sessions.map((s) => [
          code(s.sessionRef),
          s.agent,
          L.baselineStatusValues[s.baselineStatus],
          yesNo(s.complete, L),
          s.endStatus ? L.endStatusValues[s.endStatus] : '-',
          s.eventCount,
          s.instructionLoads,
          s.skillActivations,
          s.mcpStarts,
          s.mcpCalls,
          s.runtimeStartupTokens === null ? '-' : formatInt(s.runtimeStartupTokens),
        ]),
      ),
    );
    out.push('');
  }

  // Token comparison
  out.push(`### ${L.tokenHeading}`);
  out.push('');
  if (r.tokenComparison.length === 0) {
    out.push(`_${L.none}_`);
    out.push('');
  } else {
    const tokens = [...r.tokenComparison].sort((a, z) => cmpCodeUnit(a.sessionRef, z.sessionRef));
    out.push(
      mdTable(
        [L.colSession, L.colTokenStatus, L.colStaticTokens, L.colRuntime, L.colDeltaAbs, L.colDeltaRel],
        tokens.map((t) => [
          code(t.sessionRef),
          L.tokenStatusValues[t.status],
          formatInt(t.staticStartupTokens),
          t.runtimeStartupTokens === null ? '-' : formatInt(t.runtimeStartupTokens),
          t.deltaAbs === null ? '-' : formatInt(t.deltaAbs),
          formatRel(t.deltaRel),
        ]),
      ),
    );
    out.push('');
  }

  // Skill stats
  out.push(`### ${L.skillsHeading}`);
  out.push('');
  if (r.skillActivations.length === 0) {
    out.push(`_${L.none}_`);
    out.push('');
  } else {
    const skills = [...r.skillActivations].sort((a, z) => cmpCodeUnit(a.skillRef, z.skillRef));
    out.push(
      mdTable(
        [L.colSkill, L.colUnknown, L.colActivations, L.colSessions, L.colTurns, L.modeStartup, L.modeTrigger, L.modeExplicit],
        skills.map((s) => [
          code(s.skillRef),
          yesNo(s.unknown, L),
          s.activations,
          s.sessions,
          s.turns,
          s.modes.startup,
          s.modes.trigger,
          s.modes.explicit,
        ]),
      ),
    );
    out.push('');
  }

  // MCP stats
  out.push(`### ${L.mcpHeading}`);
  out.push('');
  if (r.mcpStats.length === 0) {
    out.push(`_${L.none}_`);
    out.push('');
  } else {
    const servers = [...r.mcpStats].sort((a, z) => cmpCodeUnit(a.serverRef, z.serverRef));
    out.push(
      mdTable(
        [L.colServer, L.colUnknown, L.colEnabled, L.colStarts, L.colStartFailures, L.colCalls, L.colCallFailures, L.colMaxStartMs, L.colMaxCallMs, L.colSessions],
        servers.map((m) => [
          code(m.serverRef),
          yesNo(m.unknown, L),
          m.enabled === null ? L.unknown : m.enabled ? L.enabled : L.disabled,
          m.starts,
          m.startFailures,
          m.calls,
          m.callFailures,
          m.maxStartDurationMs === null ? '-' : m.maxStartDurationMs,
          m.maxCallDurationMs === null ? '-' : m.maxCallDurationMs,
          m.sessions,
        ]),
      ),
    );
    out.push('');
  }

  // Unknown references
  out.push(`### ${L.unknownHeading}`);
  out.push('');
  if (r.unknownReferences.length === 0) {
    out.push(`_${L.none}_`);
    out.push('');
  } else {
    const unknowns = [...r.unknownReferences].sort((a, z) => {
      const k = cmpCodeUnit(a.kind, z.kind);
      return k !== 0 ? k : cmpCodeUnit(a.refHash, z.refHash);
    });
    out.push(
      mdTable(
        [L.colKind, L.colRef, L.colCount, L.colSessions],
        unknowns.map((u) => [L.kindValues[u.kind], code(u.refHash), u.count, u.sessions]),
      ),
    );
    out.push('');
  }

  // Dropped events
  out.push(`### ${L.droppedHeading} (${formatInt(r.droppedEvents.total)})`);
  out.push('');
  const droppedEntries = Object.entries(r.droppedEvents.byReason).filter(([, n]) => n > 0);
  if (droppedEntries.length === 0) {
    out.push(`_${L.none}_`);
    out.push('');
  } else {
    out.push(
      mdTable(
        [L.colReason, L.colReasonCount],
        droppedEntries.map(([reason, n]) => [L.dropReasonValues[reason] ?? reason, n]),
      ),
    );
    out.push('');
  }

  // Dynamic findings
  out.push(`## ${L.findingsHeading} (${r.findings.length})`);
  out.push('');
  const findings = sortFindings(r.findings);
  if (findings.length === 0) {
    out.push(`_${L.noFindings}_`);
    out.push('');
  } else {
    findings.forEach((f, idx) => {
      out.push(
        `### ${idx + 1}. [${escMdText(L.severityValues[f.severity])}] ${code(f.ruleId)} ${escMdText(f.title)}`,
      );
      out.push('');
      out.push(`- **${L.colMessage}:** ${escMdText(f.message)}`);
      out.push(`- **${L.colSuggestion}:** ${escMdText(f.suggestion)}`);
      if (f.evidence) out.push(`- **${L.colEvidence}:** ${escMdText(f.evidence)}`);
      const locs = f.locations
        .map((loc) => `${escMdText(loc.path)}${loc.line !== undefined ? `:${loc.line}` : ''}`)
        .join(', ');
      if (locs) out.push(`- **${L.colLocation}:** ${code(locs)}`);
      out.push('');
    });
  }

  // Diagnostics
  out.push(`## ${L.diagnosticsHeading}`);
  out.push('');
  if (r.diagnostics.length === 0) {
    out.push(`_${L.noDiagnostics}_`);
    out.push('');
  } else {
    const diags = [...r.diagnostics].sort((a, z) => {
      const c = cmpCodeUnit(a.code, z.code);
      return c !== 0 ? c : cmpCodeUnit(a.sessionRef ?? '', z.sessionRef ?? '');
    });
    out.push(mdTable([L.colCode, L.colSession], diags.map((d) => [d.code, d.sessionRef ? code(d.sessionRef) : '-'])));
    out.push('');
  }

  return `${out.join('\n')}\n`;
}
