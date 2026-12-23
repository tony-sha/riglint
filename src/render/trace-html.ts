// Server-rendered HTML for runtime-trace reports.
//
// Reuses the exact static document skeleton via renderHtmlReport (so the CSP
// meta, REPORT_INLINE_SCRIPT hash and #riglint-data embedding are unchanged),
// then injects a fully server-rendered runtime panel immediately before the
// static footer. No inline script is added and no dynamic value is inserted
// without HTML escaping. The #riglint-data payload stays the redacted baseline.

import { resolveReportLocale } from '../i18n/index.js';
import { getTraceUiLabels } from '../i18n/trace-ui.js';
import type { TraceUiLabels } from '../i18n/trace-ui.js';
import type { RigLintTraceReport, TraceHtmlOptions } from '../types/runtime.js';
import { escapeHtml, stripControlChars } from '../utils/escape.js';
import { renderHtmlReport } from './html-report.js';
import { redactTraceReport } from '../trace/redact.js';

function esc(value: unknown): string {
  return escapeHtml(stripControlChars(String(value ?? '')));
}

function formatInt(value: number | null | undefined): string {
  const safe = Number.isFinite(value as number) ? Math.round(value as number) : 0;
  return String(safe);
}

function formatRel(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  return `${(value * 100).toFixed(1)}%`;
}

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function table(headers: string[], rows: unknown[][]): string {
  const head = headers.map((h) => `<th>${esc(h)}</th>`).join('');
  const body = rows
    .map(
      (row) =>
        `      <tr>${row.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`,
    )
    .join('\n');
  return [
    `  <div class="rl-table-wrap">`,
    `    <table class="rl-table">`,
    `      <thead><tr>${head}</tr></thead>`,
    `      <tbody>`,
    body,
    `      </tbody>`,
    `    </table>`,
    `  </div>`,
  ].join('\n');
}

function section(title: string, bodyHtml: string, id?: string): string {
  const headingId = id ? ` id="${esc(id)}"` : '';
  return [
    `    <section class="rl-card"${headingId ? ` aria-labelledby="${esc(id)}"` : ''}>`,
    `      <div class="rl-section-head">`,
    `        <h2${headingId}>${esc(title)}</h2>`,
    `      </div>`,
    bodyHtml,
    `    </section>`,
  ].join('\n');
}

function kpi(label: string, value: string, sub?: string): string {
  return [
    `      <div class="rl-kpi">`,
    `        <div class="rl-kpi-label">${esc(label)}</div>`,
    `        <div class="rl-kpi-val">${esc(value)}</div>`,
    sub !== undefined ? `        <div class="rl-kpi-sub">${esc(sub)}</div>` : '',
    `      </div>`,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function renderRuntimePanel(report: RigLintTraceReport, locale: 'en' | 'zh-CN'): string {
  const L: TraceUiLabels = getTraceUiLabels(locale);
  const r = report.runtime;
  const tm = r.traceMeta;
  const parts: string[] = [];

  // Heading + status badges
  const statusClass =
    tm.baselineStatus === 'matched'
      ? 'rl-badge-ok'
      : tm.baselineStatus === 'mismatch'
        ? 'rl-badge-warn'
        : 'rl-badge-info';
  parts.push(
    [
      `    <section class="rl-card" aria-labelledby="rl-trace-heading">`,
      `      <div class="rl-section-head">`,
      `        <h2 id="rl-trace-heading">${esc(L.runtimeHeading)}</h2>`,
      `        <span class="rl-badge ${statusClass}">${esc(L.baselineStatusValues[tm.baselineStatus])}</span>`,
      `        <span class="rl-badge rl-badge-info">${esc(L.redactedBadge)}</span>`,
      tm.truncated ? `<span class="rl-badge rl-badge-warn">${esc(L.traceTruncated)}</span>` : '',
      `      </div>`,
      `      <p class="rl-muted-note">${esc(L.subtitle)}</p>`,
      `      <div class="rl-kpis">`,
      kpi(L.totalSessions, formatInt(tm.totalSessions), `${L.completeSessions} ${tm.completeSessions} · ${L.incompleteSessions} ${tm.incompleteSessions}`),
      kpi(L.totalEvents, formatInt(r.eventCounts.total), `${L.acceptedEvents} ${tm.acceptedEvents}`),
      kpi(L.droppedEvents, formatInt(r.droppedEvents.total), `${L.linesProcessed} ${tm.linesProcessed}/${tm.physicalLines}`),
      kpi(L.coverageHeading, r.coverage.incomplete ? L.coverageIncomplete : L.coverageComplete, `${L.matchedSessions} ${r.coverage.matchedSessions} · ${L.mismatchSessions} ${r.coverage.mismatchSessions}`),
      kpi(L.findingsHeading, formatInt(r.findings.length), `${L.fingerprint} ${tm.baselineFingerprint.slice(0, 12)}`),
      `      </div>`,
      `    </section>`,
    ]
      .filter((line) => line !== '')
      .join('\n'),
  );

  // Event counts
  const ec = r.eventCounts;
  parts.push(
    section(
      L.eventCountsHeading,
      table(
        [L.eventSessionStart, L.eventInstructionLoaded, L.eventSkillActivated, L.eventMcpStarted, L.eventMcpCalled, L.eventSessionEnd, L.totalEvents],
        [[ec.session_start, ec.instruction_loaded, ec.skill_activated, ec.mcp_started, ec.mcp_called, ec.session_end, ec.total]],
      ),
    ),
  );

  // Coverage
  const cov = r.coverage;
  const coverageBody = [
    `<p class="rl-muted-note">${esc(
      `${L.sessionsWithStartupTokens}: ${cov.sessionsWithStartupTokens} · ${L.incompleteTurnGroups}: ${cov.incompleteTurnGroups} · ${L.unmappedSkillActivations}: ${cov.unmappedSkillActivations}`,
    )}</p>`,
    cov.rulesEvaluated.length > 0
      ? `<p class="rl-muted-note">${esc(L.rulesEvaluated)}: ${esc(cov.rulesEvaluated.join(', '))}</p>`
      : '',
  ]
    .filter((line) => line !== '')
    .join('\n');
  parts.push(section(L.coverageHeading, coverageBody));

  // Sessions
  if (r.sessions.length > 0) {
    const sessions = [...r.sessions].sort((a, z) => cmpCodeUnit(a.sessionRef, z.sessionRef));
    parts.push(
      section(
        L.colSession,
        table(
          [L.colSession, L.colAgent, L.colBaseline, L.colComplete, L.colEnd, L.colEvents, L.colInstructions, L.colSkillActs, L.colMcpStarts, L.colMcpCalls, L.colRuntimeTokens],
          sessions.map((s) => [
            s.sessionRef,
            s.agent,
            L.baselineStatusValues[s.baselineStatus],
            s.complete ? L.yes : L.no,
            s.endStatus ? L.endStatusValues[s.endStatus] : '-',
            s.eventCount,
            s.instructionLoads,
            s.skillActivations,
            s.mcpStarts,
            s.mcpCalls,
            s.runtimeStartupTokens === null ? '-' : s.runtimeStartupTokens,
          ]),
        ),
      ),
    );
  }

  // Token comparison
  if (r.tokenComparison.length > 0) {
    const tokens = [...r.tokenComparison].sort((a, z) => cmpCodeUnit(a.sessionRef, z.sessionRef));
    parts.push(
      section(
        L.tokenHeading,
        table(
          [L.colSession, L.colTokenStatus, L.colStaticTokens, L.colRuntime, L.colDeltaAbs, L.colDeltaRel],
          tokens.map((t) => [
            t.sessionRef,
            L.tokenStatusValues[t.status],
            t.staticStartupTokens,
            t.runtimeStartupTokens === null ? '-' : t.runtimeStartupTokens,
            t.deltaAbs === null ? '-' : t.deltaAbs,
            formatRel(t.deltaRel),
          ]),
        ),
      ),
    );
  }

  // Skill stats
  if (r.skillActivations.length > 0) {
    const skills = [...r.skillActivations].sort((a, z) => cmpCodeUnit(a.skillRef, z.skillRef));
    parts.push(
      section(
        L.skillsHeading,
        table(
          [L.colSkill, L.colUnknown, L.colActivations, L.colSessions, L.colTurns, L.modeStartup, L.modeTrigger, L.modeExplicit],
          skills.map((s) => [
            s.skillRef,
            s.unknown ? L.yes : L.no,
            s.activations,
            s.sessions,
            s.turns,
            s.modes.startup,
            s.modes.trigger,
            s.modes.explicit,
          ]),
        ),
      ),
    );
  }

  // MCP stats
  if (r.mcpStats.length > 0) {
    const servers = [...r.mcpStats].sort((a, z) => cmpCodeUnit(a.serverRef, z.serverRef));
    parts.push(
      section(
        L.mcpHeading,
        table(
          [L.colServer, L.colUnknown, L.colEnabled, L.colStarts, L.colStartFailures, L.colCalls, L.colCallFailures, L.colMaxStartMs, L.colMaxCallMs, L.colSessions],
          servers.map((m) => [
            m.serverRef,
            m.unknown ? L.yes : L.no,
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
      ),
    );
  }

  // Unknown references
  if (r.unknownReferences.length > 0) {
    const unknowns = [...r.unknownReferences].sort((a, z) => {
      const k = cmpCodeUnit(a.kind, z.kind);
      return k !== 0 ? k : cmpCodeUnit(a.refHash, z.refHash);
    });
    parts.push(
      section(
        L.unknownHeading,
        table(
          [L.colKind, L.colRef, L.colCount, L.colSessions],
          unknowns.map((u) => [L.kindValues[u.kind], u.refHash, u.count, u.sessions]),
        ),
      ),
    );
  }

  // Dropped events
  const droppedEntries = Object.entries(r.droppedEvents.byReason).filter(([, n]) => n > 0);
  parts.push(
    section(
      `${L.droppedHeading} (${formatInt(r.droppedEvents.total)})`,
      droppedEntries.length === 0
        ? `<p class="rl-muted-note">${esc(L.none)}</p>`
        : table(
            [L.colReason, L.colReasonCount],
            droppedEntries.map(([reason, n]) => [L.dropReasonValues[reason] ?? reason, n]),
          ),
    ),
  );

  // Dynamic findings
  const findings = [...r.findings].sort((a, z) => {
    const rank = { error: 0, warn: 1, info: 2 } as const;
    const sev = rank[a.severity] - rank[z.severity];
    if (sev !== 0) return sev;
    const rule = cmpCodeUnit(a.ruleId, z.ruleId);
    return rule !== 0 ? rule : cmpCodeUnit(a.id, z.id);
  });

  const findingArticles =
    findings.length === 0
      ? [`<p class="rl-muted-note">${esc(L.noFindings)}</p>`].join('\n')
      : findings
          .map((f) => {
            const locs = f.locations
              .map((loc) => `${esc(loc.path)}${loc.line !== undefined ? `:${loc.line}` : ''}`)
              .join(', ');
            return [
              `        <article class="rl-finding rl-sev-${esc(f.severity)}">`,
              `          <div class="rl-finding-head">`,
              `            <span class="rl-badge rl-badge-${esc(f.severity)}">${esc(L.severityValues[f.severity])}</span>`,
              `            <span class="rl-rule-pill">${esc(f.ruleId)}</span>`,
              `          </div>`,
              `          <h3>${esc(f.title)}</h3>`,
              `          <p class="rl-finding-msg">${esc(f.message)}</p>`,
              locs ? `          <div class="rl-targets">${locs}</div>` : '',
              f.evidence ? `          <p class="rl-muted-note">${esc(f.evidence)}</p>` : '',
              `          <p class="rl-suggestion"><strong>${esc(L.colSuggestion)}</strong> ${esc(f.suggestion)}</p>`,
              `        </article>`,
            ]
              .filter((line) => line !== '')
              .join('\n');
          })
          .join('\n');

  parts.push(section(`${L.findingsHeading} (${findings.length})`, findingArticles));

  // Diagnostics
  if (r.diagnostics.length > 0) {
    const diags = [...r.diagnostics].sort((a, z) => {
      const c = cmpCodeUnit(a.code, z.code);
      return c !== 0 ? c : cmpCodeUnit(a.sessionRef ?? '', z.sessionRef ?? '');
    });
    parts.push(
      section(
        L.diagnosticsHeading,
        table(
          [L.colCode, L.colSession],
          diags.map((d) => [d.code, d.sessionRef ?? '-']),
        ),
      ),
    );
  }

  return parts.join('\n');
}

export function renderTraceHtmlReport(
  report: RigLintTraceReport,
  options?: TraceHtmlOptions,
): string {
  // Direct callers may pass an unredacted report. Sanitize both the static
  // baseline and the runtime panel before rendering, using the same redaction
  // options as renderHtmlReport.
  const safeReport =
    !report.redacted || !report.baseline.redacted
      ? redactTraceReport(report, {
          homeDirs: options?.homeDirs,
          username: options?.username,
        })
      : report;

  const locale = resolveReportLocale(options?.lang, safeReport.baseline.locale ?? 'en');

  // Build the static document. The baseline is redacted above (or already
  // redacted by the entry layer); renderHtmlReport keeps its own self-redaction
  // fallback and CSP/#riglint-data embedding unchanged.
  const staticHtml = renderHtmlReport(safeReport.baseline, {
    lang: options?.lang,
    theme: options?.theme,
    title: options?.title,
    generatedAt: options?.generatedAt,
    homeDirs: options?.homeDirs,
    username: options?.username,
  });

  const panel = renderRuntimePanel(safeReport, locale);

  const footerMarker = '    <footer class="rl-footer">';
  if (staticHtml.includes(footerMarker)) {
    return staticHtml.replace(footerMarker, `${panel}\n${footerMarker}`);
  }

  const mainClose = '  </main>';
  if (staticHtml.includes(mainClose)) {
    return staticHtml.replace(mainClose, `${panel}\n${mainClose}`);
  }

  return `${staticHtml}\n${panel}\n`;
}
