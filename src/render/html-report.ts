// Self-contained, CSP-locked editorial HTML report renderer (browser-safe ES2022)
// Uses strictly textContent, classList, dataset, and escaped SSR markup (no unsafe DOM sinks or links).

import {
  getDriftStatusLabel,
  getHtmlLabels,
  getMcpCoverageLabel,
  getPillarLabel,
  getPillarShortLabel,
  getScopeLabel,
  getSeverityLabel,
  resolveReportLocale,
} from '../i18n/index.js';
import type {
  AgentId,
  DriftMatrixRow,
  Finding,
  RenderHtmlOptions,
  ReportLocale,
  RigLintReport,
  Severity,
} from '../types/index.js';
import {
  escapeHtml,
  escapeJsonForScript,
  redactReport,
  sha256Base64,
  stripControlChars,
  truncateDisplayPath,
} from '../utils/index.js';
import {
  renderCollisionsSvg,
  renderContextTaxSvg,
  renderScoreGaugeSvg,
} from './svg-charts.js';

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

// Fixed static LF-only inline script. NEVER interpolate dynamic data here.
export const REPORT_INLINE_SCRIPT = [
  '(function () {',
  '  "use strict";',
  '  var root = document.documentElement;',
  '  var dataEl = document.getElementById("riglint-data");',
  '  var report = null;',
  '  if (dataEl && dataEl.textContent) {',
  '    try {',
  '      report = JSON.parse(dataEl.textContent);',
  '    } catch (_err) {',
  '      report = null;',
  '    }',
  '  }',
  '  var ui = {',
  '    copyPlan: "Copy Fix Plan",',
  '    copiedPlan: "Copied Fix Plan",',
  '    themeDark: "Obsidian Dark",',
  '    themeLight: "Paper Light",',
  '    findingsCountTemplate: "{visible} of {total} findings",',
  '    planHeader: "riglint Fix Plan",',
  '    startupTaxPrefix: "Startup Context Tax: ",',
  '    actionPrefix: "Action: ",',
  '    savingsPrefix: "Savings: ",',
  '    targetsPrefix: "Targets: ",',
  '    noFixesText: "No prioritized fixes required.",',
  '    startupLabel: "startup",',
  '    onDemandLabel: "on-demand",',
  '    tokensLabel: "tokens",',
  '    gradeWord: "Grade"',
  '  };',
  '  var uiEl = document.getElementById("riglint-ui");',
  '  if (uiEl && uiEl.textContent) {',
  '    try {',
  '      var parsedUi = JSON.parse(uiEl.textContent);',
  '      if (parsedUi && typeof parsedUi === "object") {',
  '        for (var k in ui) {',
  '          if (Object.prototype.hasOwnProperty.call(parsedUi, k) && typeof parsedUi[k] === "string") {',
  '            ui[k] = parsedUi[k];',
  '          }',
  '        }',
  '      }',
  '    } catch (_errUi) {}',
  '  }',
  '  var themeBtn = document.getElementById("rl-theme-toggle");',
  '  function syncThemeLabel() {',
  '    if (!themeBtn) return;',
  '    var current = root.getAttribute("data-theme") === "dark" ? "dark" : "light";',
  '    themeBtn.textContent = current === "dark" ? ui.themeLight : ui.themeDark;',
  '    themeBtn.setAttribute("aria-pressed", current === "dark" ? "true" : "false");',
  '  }',
  '  if (themeBtn) {',
  '    syncThemeLabel();',
  '    themeBtn.addEventListener("click", function () {',
  '      var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";',
  '      root.setAttribute("data-theme", next);',
  '      syncThemeLabel();',
  '    });',
  '  }',
  '  var state = { severity: "all", pillar: "all", query: "" };',
  '  var sevButtons = document.querySelectorAll("[data-filter-severity]");',
  '  var pillarButtons = document.querySelectorAll("[data-filter-pillar]");',
  '  var searchInput = document.getElementById("rl-search");',
  '  var countEl = document.getElementById("rl-findings-count");',
  '  var emptyEl = document.getElementById("rl-findings-empty");',
  '  var cards = document.querySelectorAll("[data-finding-card]");',
  '  function applyFilters() {',
  '    var shown = 0;',
  '    var q = state.query.toLowerCase();',
  '    for (var i = 0; i < cards.length; i++) {',
  '      var card = cards[i];',
  '      var sev = card.dataset.severity || "";',
  '      var pil = card.dataset.pillar || "";',
  '      var hay = (card.dataset.search || "").toLowerCase();',
  '      var match = (state.severity === "all" || sev === state.severity) &&',
  '        (state.pillar === "all" || pil === state.pillar) &&',
  '        (q === "" || hay.indexOf(q) !== -1);',
  '      card.hidden = !match;',
  '      if (match) shown++;',
  '    }',
  '    if (countEl) {',
  '      countEl.textContent = ui.findingsCountTemplate.replace("{visible}", String(shown)).replace("{total}", String(cards.length));',
  '    }',
  '    if (emptyEl) {',
  '      emptyEl.hidden = shown > 0 || cards.length === 0;',
  '    }',
  '  }',
  '  for (var s = 0; s < sevButtons.length; s++) {',
  '    sevButtons[s].addEventListener("click", function (ev) {',
  '      var btn = ev.currentTarget;',
  '      state.severity = btn.dataset.filterSeverity || "all";',
  '      for (var j = 0; j < sevButtons.length; j++) {',
  '        var active = sevButtons[j] === btn;',
  '        sevButtons[j].classList.toggle("is-active", active);',
  '        sevButtons[j].setAttribute("aria-pressed", active ? "true" : "false");',
  '      }',
  '      applyFilters();',
  '    });',
  '  }',
  '  for (var p = 0; p < pillarButtons.length; p++) {',
  '    pillarButtons[p].addEventListener("click", function (ev) {',
  '      var btn = ev.currentTarget;',
  '      state.pillar = btn.dataset.filterPillar || "all";',
  '      for (var j = 0; j < pillarButtons.length; j++) {',
  '        var active = pillarButtons[j] === btn;',
  '        pillarButtons[j].classList.toggle("is-active", active);',
  '        pillarButtons[j].setAttribute("aria-pressed", active ? "true" : "false");',
  '      }',
  '      applyFilters();',
  '    });',
  '  }',
  '  if (searchInput) {',
  '    searchInput.addEventListener("input", function () {',
  '      state.query = searchInput.value.trim();',
  '      applyFilters();',
  '    });',
  '  }',
  '  applyFilters();',
  '  function buildFixPlanText() {',
  '    if (!report) return "";',
  '    var lines = [];',
  '    lines.push(ui.planHeader + " (" + report.score.total + "/100, " + ui.gradeWord + " " + report.score.grade + ")");',
  '    lines.push(ui.startupTaxPrefix + report.contextTax.totalEstimatedStartupTokens + " " + ui.tokensLabel + " (" + report.contextTax.pctOf200k + "% / 200k)");',
  '    lines.push("");',
  '    if (Array.isArray(report.dietPlan) && report.dietPlan.length > 0) {',
  '      for (var i = 0; i < report.dietPlan.length; i++) {',
  '        var item = report.dietPlan[i];',
  '        lines.push("#" + item.rank + " [" + item.ruleId + "] " + item.title);',
  '        lines.push("   " + ui.actionPrefix + item.action);',
  '        lines.push("   " + ui.savingsPrefix + item.startupTokensSaved + " " + ui.startupLabel + " / " + item.onDemandTokensSaved + " " + ui.onDemandLabel + " " + ui.tokensLabel);',
  '        if (Array.isArray(item.targetPaths) && item.targetPaths.length > 0) {',
  '          lines.push("   " + ui.targetsPrefix + item.targetPaths.join(", "));',
  '        }',
  '      }',
  '    } else {',
  '      lines.push(ui.noFixesText);',
  '    }',
  '    return lines.join("\\n");',
  '  }',
  '  var copyBtn = document.getElementById("rl-copy-plan");',
  '  var copyPanel = document.getElementById("rl-copy-panel");',
  '  var copyArea = document.getElementById("rl-copy-textarea");',
  '  var copyClose = document.getElementById("rl-copy-close");',
  '  function showFallback(text) {',
  '    if (!copyPanel || !copyArea) return;',
  '    copyArea.value = text;',
  '    copyPanel.hidden = false;',
  '    copyArea.focus();',
  '    copyArea.select();',
  '  }',
  '  if (copyClose && copyPanel) {',
  '    copyClose.addEventListener("click", function () {',
  '      copyPanel.hidden = true;',
  '    });',
  '  }',
  '  if (copyBtn) {',
  '    copyBtn.addEventListener("click", function () {',
  '      var text = buildFixPlanText();',
  '      if (!text) return;',
  '      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {',
  '        navigator.clipboard.writeText(text).then(function () {',
  '          copyBtn.textContent = ui.copiedPlan;',
  '          setTimeout(function () { copyBtn.textContent = ui.copyPlan; }, 1800);',
  '        }, function () {',
  '          showFallback(text);',
  '        });',
  '      } else {',
  '        showFallback(text);',
  '      }',
  '    });',
  '  }',
  '})();',
].join('\n');

export const REPORT_SCRIPT_CSP_HASH = sha256Base64(REPORT_INLINE_SCRIPT);

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanHtml(value: string): string {
  return escapeHtml(stripControlChars(value));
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

function collectMatrixAgents(rows: DriftMatrixRow[]): AgentId[] {
  const set = new Set<AgentId>();
  for (let i = 0; i < rows.length; i++) {
    const keys = Object.keys(rows[i].agents) as AgentId[];
    for (let j = 0; j < keys.length; j++) {
      set.add(keys[j]);
    }
  }
  return Array.from(set).sort(cmpCodeUnit);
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

function renderDriftMatrixSection(rows: DriftMatrixRow[], locale: ReportLocale): string {
  const labels = getHtmlLabels(locale);
  if (rows.length === 0) {
    return [
      `<section class="rl-card" aria-labelledby="rl-drift-heading">`,
      `  <div class="rl-section-head">`,
      `    <h2 id="rl-drift-heading">${cleanHtml(labels.driftHeading)}</h2>`,
      `    <span class="rl-chip">${cleanHtml(labels.driftEmptyChip)}</span>`,
      `  </div>`,
      `  <p class="rl-muted-note">${cleanHtml(labels.driftEmptyNote)}</p>`,
      `</section>`,
    ].join('\n');
  }

  const agents = collectMatrixAgents(rows);
  const driftedCount = rows.filter((r) => r.status === 'drifted').length;
  const headerCells = agents.map((agent) => `<th>${cleanHtml(agent)}</th>`).join('');

  const bodyRows = rows
    .map((row) => {
      const statusClass =
        row.status === 'drifted'
          ? 'rl-badge rl-badge-warn'
          : row.status === 'synced'
            ? 'rl-badge rl-badge-ok'
            : 'rl-badge rl-badge-info';
      const agentCells = agents
        .map((agent) => {
          const entry = row.agents[agent];
          if (!entry) return `<td class="rl-cell-empty">—</td>`;
          const badgeCls =
            entry.status === 'drifted'
              ? 'rl-cell-pill is-drifted'
              : entry.status === 'symlink'
                ? 'rl-cell-pill is-symlink'
                : 'rl-cell-pill is-synced';
          return [
            `<td>`,
            `  <span class="${badgeCls}">${cleanHtml(getDriftStatusLabel(entry.status, locale))}</span>`,
            `  <div class="rl-mono-sub">${cleanHtml(entry.hashShort)} · ${formatInt(entry.bytes)} B</div>`,
            `  <div class="rl-mono-path"><code>${cleanHtml(entry.path)}</code></div>`,
            `</td>`,
          ].join('');
        })
        .join('');
      const diffText =
        row.differingFiles.length > 0
          ? row.differingFiles.map((f) => `<code>${cleanHtml(f)}</code>`).join(' ')
          : '<span class="rl-muted">—</span>';

      return [
        `<tr>`,
        `  <td class="rl-skill-name"><code>${cleanHtml(row.skillName)}</code></td>`,
        `  <td><span class="rl-scope-pill">${cleanHtml(getScopeLabel(row.scope, locale))}</span></td>`,
        `  <td><span class="${statusClass}">${cleanHtml(getDriftStatusLabel(row.status, locale))}</span></td>`,
        `  ${agentCells}`,
        `  <td class="rl-diff-files">${diffText}</td>`,
        `</tr>`,
      ].join('');
    })
    .join('\n');

  return [
    `<section class="rl-card" aria-labelledby="rl-drift-heading">`,
    `  <div class="rl-section-head">`,
    `    <h2 id="rl-drift-heading">${cleanHtml(labels.driftHeading)}</h2>`,
    `    <span class="rl-chip">${cleanHtml(labels.driftSummaryChip(rows.length, driftedCount))}</span>`,
    `  </div>`,
    `  <div class="rl-table-wrap">`,
    `    <table class="rl-table">`,
    `      <thead><tr><th>${cleanHtml(labels.driftColSkill)}</th><th>${cleanHtml(labels.driftColScope)}</th><th>${cleanHtml(labels.driftColStatus)}</th>${headerCells}<th>${cleanHtml(labels.driftColDiff)}</th></tr></thead>`,
    `      <tbody>`,
    bodyRows,
    `      </tbody>`,
    `    </table>`,
    `  </div>`,
    `</section>`,
  ].join('\n');
}

function renderDietPlanSection(report: RigLintReport, locale: ReportLocale): string {
  const labels = getHtmlLabels(locale);
  if (report.dietPlan.length === 0) {
    return [
      `<section class="rl-card" aria-labelledby="rl-plan-heading">`,
      `  <div class="rl-section-head">`,
      `    <h2 id="rl-plan-heading">${cleanHtml(labels.planHeading)}</h2>`,
      `    <span class="rl-chip">${cleanHtml(labels.planEmptyChip)}</span>`,
      `  </div>`,
      `  <p class="rl-muted-note">${cleanHtml(labels.planEmptyNote)}</p>`,
      `</section>`,
    ].join('\n');
  }

  const ordered = [...report.dietPlan].sort((a, b) => a.rank - b.rank);
  const cards = ordered
    .map((item) => {
      const sevCls = `rl-badge rl-badge-${item.severity}`;
      const targets =
        item.targetPaths.length > 0
          ? `<div class="rl-targets">${item.targetPaths
              .map((p) => `<code class="rl-path-chip">${cleanHtml(p)}</code>`)
              .join('')}</div>`
          : '';
      const saveParts: string[] = [];
      if (item.startupTokensSaved > 0) {
        saveParts.push(labels.planSavingsStartup(formatInt(item.startupTokensSaved)));
      }
      if (item.onDemandTokensSaved > 0) {
        saveParts.push(labels.planSavingsOnDemand(formatInt(item.onDemandTokensSaved)));
      }
      const savingsBadge =
        saveParts.length > 0
          ? `<span class="rl-savings">${cleanHtml(saveParts.join(' / '))} ${cleanHtml(labels.planTokUnit)}</span>`
          : '';
      return [
        `<article class="rl-plan-card">`,
        `  <div class="rl-plan-top">`,
        `    <span class="rl-rank">#${item.rank}</span>`,
        `    <span class="rl-rule-pill">${cleanHtml(item.ruleId)}</span>`,
        `    <span class="${sevCls}">${cleanHtml(getSeverityLabel(item.severity, locale))}</span>`,
        savingsBadge ? `    ${savingsBadge}` : '',
        `  </div>`,
        `  <h3>${cleanHtml(item.title)}</h3>`,
        `  <p>${cleanHtml(item.action)}</p>`,
        targets,
        `</article>`,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  return [
    `<section class="rl-card" aria-labelledby="rl-plan-heading">`,
    `  <div class="rl-section-head">`,
    `    <h2 id="rl-plan-heading">${cleanHtml(labels.planHeading)}</h2>`,
    `    <span class="rl-chip">${cleanHtml(labels.planSummaryChip(ordered.length))}</span>`,
    `  </div>`,
    `  <div class="rl-plan-grid">`,
    cards,
    `  </div>`,
    `</section>`,
  ].join('\n');
}

function renderFindingsSection(report: RigLintReport, locale: ReportLocale): string {
  const labels = getHtmlLabels(locale);
  const ordered = sortFindings(report.findings);
  const cardsHtml = ordered
    .map((f) => {
      const searchBlob = stripControlChars(
        [
          f.ruleId,
          f.title,
          f.message,
          f.evidence ?? '',
          f.suggestion,
          ...(f.aggregation
            ? f.aggregation.samples.map((sample) => truncateDisplayPath(sample))
            : f.locations.map((l) => truncateDisplayPath(l.path))),
        ].join(' '),
      );
      const locHtml = f.aggregation
        ? ''
        : f.locations
            .map((loc) => {
              const lineSuffix =
                loc.line !== undefined
                  ? loc.endLine !== undefined && loc.endLine !== loc.line
                    ? `:${loc.line}-${loc.endLine}`
                    : `:${loc.line}`
                  : '';
              return `<code class="rl-path-chip">${cleanHtml(`${truncateDisplayPath(loc.path)}${lineSuffix}`)}</code>`;
            })
            .join('');
      const aggregateHtml = f.aggregation
        ? [
            `<details class="rl-aggregate-details">`,
            `  <summary>${cleanHtml(labels.aggregateDetailsSummary(f.aggregation.total, f.aggregation.samples.length))}</summary>`,
            `  <ul class="rl-aggregate-list">`,
            ...f.aggregation.samples.map(
              (sample) => `    <li><code class="rl-path-chip">${cleanHtml(truncateDisplayPath(sample))}</code></li>`,
            ),
            `  </ul>`,
            f.aggregation.omitted > 0
              ? `  <p class="rl-aggregate-omitted">${cleanHtml(labels.aggregateOmitted(f.aggregation.omitted))}</p>`
              : '',
            `</details>`,
          ]
            .filter(Boolean)
            .join('\n')
        : '';
      const evidenceHtml =
        f.evidence !== undefined && f.evidence.length > 0
          ? `<pre class="rl-evidence">${cleanHtml(f.evidence)}</pre>`
          : '';
      const saveChips: string[] = [];
      if (f.estimatedStartupTokensSaved > 0) {
        saveChips.push(labels.findingSavingsStartup(formatInt(f.estimatedStartupTokensSaved)));
      }
      if (f.estimatedOnDemandTokensSaved > 0) {
        saveChips.push(labels.findingSavingsOnDemand(formatInt(f.estimatedOnDemandTokensSaved)));
      }
      const savingsHtml =
        saveChips.length > 0
          ? `<span class="rl-savings">${cleanHtml(saveChips.join(' · '))}</span>`
          : '';

      return [
        `<article class="rl-finding rl-sev-${f.severity}" data-finding-card="1" data-severity="${cleanHtml(f.severity)}" data-pillar="${cleanHtml(f.pillar)}" data-search="${escapeHtml(searchBlob)}">`,
        `  <div class="rl-finding-head">`,
        `    <span class="rl-badge rl-badge-${f.severity}">${cleanHtml(getSeverityLabel(f.severity, locale))}</span>`,
        `    <span class="rl-rule-pill">${cleanHtml(f.ruleId)}</span>`,
        `    <span class="rl-pillar-pill">${cleanHtml(getPillarLabel(f.pillar, locale))}</span>`,
        `    ${savingsHtml}`,
        `  </div>`,
        `  <h3>${cleanHtml(f.title)}</h3>`,
        `  <p class="rl-finding-msg">${cleanHtml(f.message)}</p>`,
        locHtml ? `  <div class="rl-targets">${locHtml}</div>` : '',
        aggregateHtml ? `  ${aggregateHtml}` : '',
        evidenceHtml ? `  ${evidenceHtml}` : '',
        `  <p class="rl-suggestion"><strong>${cleanHtml(labels.fixPrefix)}</strong> ${cleanHtml(f.suggestion)}</p>`,
        `</article>`,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  const noFindingsNote =
    ordered.length === 0
      ? `<p class="rl-muted-note">${cleanHtml(labels.findingsClean)}</p>`
      : `<p class="rl-muted-note" id="rl-findings-empty" hidden>${cleanHtml(labels.findingsNoMatch)}</p>`;

  const initialCount = labels.ui.findingsCountTemplate
    .replace('{visible}', String(ordered.length))
    .replace('{total}', String(ordered.length));

  return [
    `<section class="rl-card" aria-labelledby="rl-findings-heading">`,
    `  <div class="rl-section-head">`,
    `    <h2 id="rl-findings-heading">${cleanHtml(labels.findingsHeading)}</h2>`,
    `    <span class="rl-chip" id="rl-findings-count">${cleanHtml(initialCount)}</span>`,
    `  </div>`,
    `  <div class="rl-controls" role="region" aria-label="${cleanHtml(labels.findingsFilterAria)}">`,
    `    <div class="rl-pill-group" role="group" aria-label="${cleanHtml(labels.severityFilterAria)}">`,
    `      <button type="button" class="rl-pill is-active" data-filter-severity="all" aria-pressed="true">${cleanHtml(labels.filterAll)}</button>`,
    `      <button type="button" class="rl-pill" data-filter-severity="error" aria-pressed="false">${cleanHtml(labels.filterError(report.summary.errors))}</button>`,
    `      <button type="button" class="rl-pill" data-filter-severity="warn" aria-pressed="false">${cleanHtml(labels.filterWarn(report.summary.warnings))}</button>`,
    `      <button type="button" class="rl-pill" data-filter-severity="info" aria-pressed="false">${cleanHtml(labels.filterInfo(report.summary.infos))}</button>`,
    `    </div>`,
    `    <div class="rl-pill-group" role="group" aria-label="${cleanHtml(labels.pillarFilterAria)}">`,
    `      <button type="button" class="rl-pill is-active" data-filter-pillar="all" aria-pressed="true">${cleanHtml(labels.filterAllPillars)}</button>`,
    `      <button type="button" class="rl-pill" data-filter-pillar="context-budget" aria-pressed="false">${cleanHtml(getPillarShortLabel('context-budget', locale))}</button>`,
    `      <button type="button" class="rl-pill" data-filter-pillar="trigger-clarity" aria-pressed="false">${cleanHtml(getPillarShortLabel('trigger-clarity', locale))}</button>`,
    `      <button type="button" class="rl-pill" data-filter-pillar="rule-hygiene" aria-pressed="false">${cleanHtml(getPillarShortLabel('rule-hygiene', locale))}</button>`,
    `      <button type="button" class="rl-pill" data-filter-pillar="sync-structure" aria-pressed="false">${cleanHtml(getPillarShortLabel('sync-structure', locale))}</button>`,
    `    </div>`,
    `    <input id="rl-search" class="rl-search" type="search" placeholder="${cleanHtml(labels.searchPlaceholder)}" aria-label="${cleanHtml(labels.searchAria)}" autocomplete="off">`,
    `  </div>`,
    `  <div class="rl-findings-list">`,
    cardsHtml,
    `  </div>`,
    `  ${noFindingsNote}`,
    `</section>`,
  ].join('\n');
}

const REPORT_CSS = `
:root, html[data-theme="light"] {
  --rl-bg: #faf8f5;
  --rl-surface: #ffffff;
  --rl-surface-alt: #f1ece4;
  --rl-ink: #181715;
  --rl-muted: #5c574f;
  --rl-border: #e2dcd3;
  --rl-accent: #b8292f;
  --rl-ok: #1f7a4c;
  --rl-ok-bg: #e7f4ec;
  --rl-warn: #8c5a09;
  --rl-warn-bg: #fbf2de;
  --rl-err: #a32026;
  --rl-err-bg: #fae9ea;
  --rl-info: #22547e;
  --rl-info-bg: #e8f1f8;
  color-scheme: light;
}
html[data-theme="dark"] {
  --rl-bg: #121316;
  --rl-surface: #1a1c21;
  --rl-surface-alt: #24272f;
  --rl-ink: #e8e6e1;
  --rl-muted: #9ea4b0;
  --rl-border: #2d313b;
  --rl-accent: #e05a60;
  --rl-ok: #5bc28c;
  --rl-ok-bg: #172d23;
  --rl-warn: #e6b355;
  --rl-warn-bg: #2f2514;
  --rl-err: #f07b80;
  --rl-err-bg: #311a1d;
  --rl-info: #7ab6e8;
  --rl-info-bg: #182534;
  color-scheme: dark;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--rl-bg);
  color: var(--rl-ink);
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Helvetica, Arial, sans-serif;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.rl-wrap {
  max-width: 1080px;
  margin: 0 auto;
  padding: 28px 20px 64px;
}
.rl-masthead {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  padding-bottom: 20px;
  border-bottom: 2px solid var(--rl-ink);
  margin-bottom: 24px;
}
.rl-brand {
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--rl-accent);
  margin-bottom: 4px;
}
.rl-masthead h1 {
  margin: 0 0 6px;
  font-family: Georgia, "Times New Roman", serif;
  font-size: 28px;
  line-height: 1.15;
  letter-spacing: -0.01em;
}
.rl-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  color: var(--rl-muted);
}
.rl-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.rl-btn {
  appearance: none;
  border: 1px solid var(--rl-border);
  background: var(--rl-surface);
  color: var(--rl-ink);
  border-radius: 8px;
  padding: 8px 13px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.rl-btn:hover { border-color: var(--rl-accent); }
.rl-btn-primary {
  background: var(--rl-accent);
  border-color: var(--rl-accent);
  color: #ffffff;
}
.rl-btn-primary:hover { opacity: 0.92; }
.rl-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.rl-badge-ok { background: var(--rl-ok-bg); color: var(--rl-ok); }
.rl-badge-warn { background: var(--rl-warn-bg); color: var(--rl-warn); }
.rl-badge-error { background: var(--rl-err-bg); color: var(--rl-err); }
.rl-badge-info { background: var(--rl-info-bg); color: var(--rl-info); }
.rl-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 14px;
  margin-bottom: 20px;
}
.rl-kpi {
  background: var(--rl-surface);
  border: 1px solid var(--rl-border);
  border-radius: 12px;
  padding: 16px 18px;
}
.rl-kpi-label {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--rl-muted);
  margin-bottom: 6px;
}
.rl-kpi-val {
  font-size: 28px;
  font-weight: 700;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
}
.rl-kpi-sub {
  margin-top: 6px;
  font-size: 12px;
  color: var(--rl-muted);
}
.rl-charts {
  display: grid;
  gap: 16px;
  margin-bottom: 20px;
}
.rl-chart-card {
  background: var(--rl-surface);
  border: 1px solid var(--rl-border);
  border-radius: 12px;
  padding: 12px;
  overflow-x: auto;
}
.rl-chart-card svg {
  display: block;
  width: 100%;
  height: auto;
  max-width: 760px;
  margin: 0 auto;
}
.rl-card {
  background: var(--rl-surface);
  border: 1px solid var(--rl-border);
  border-radius: 12px;
  padding: 20px;
  margin-bottom: 20px;
}
.rl-section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 14px;
}
.rl-section-head h2 {
  margin: 0;
  font-family: Georgia, "Times New Roman", serif;
  font-size: 20px;
}
.rl-chip {
  font-size: 11.5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--rl-surface-alt);
  color: var(--rl-muted);
}
.rl-table-wrap { overflow-x: auto; }
.rl-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.rl-table th, .rl-table td {
  text-align: left;
  padding: 10px 10px;
  border-bottom: 1px solid var(--rl-border);
  vertical-align: top;
}
.rl-table th {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--rl-muted);
}
.rl-cell-pill {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
}
.rl-cell-pill.is-synced { background: var(--rl-ok-bg); color: var(--rl-ok); }
.rl-cell-pill.is-drifted { background: var(--rl-warn-bg); color: var(--rl-warn); }
.rl-cell-pill.is-symlink { background: var(--rl-info-bg); color: var(--rl-info); }
.rl-cell-empty, .rl-muted { color: var(--rl-muted); }
.rl-mono-sub {
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--rl-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.rl-mono-path code, .rl-path-chip, .rl-skill-name code, .rl-diff-files code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  word-break: break-all;
}
.rl-scope-pill, .rl-rule-pill, .rl-pillar-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: var(--rl-surface-alt);
  color: var(--rl-ink);
}
.rl-plan-grid {
  display: grid;
  gap: 12px;
}
.rl-plan-card, .rl-finding {
  border: 1px solid var(--rl-border);
  border-radius: 10px;
  padding: 14px 16px;
  background: var(--rl-bg);
}
.rl-finding.rl-sev-error { border-left: 4px solid var(--rl-err); }
.rl-finding.rl-sev-warn { border-left: 4px solid var(--rl-warn); }
.rl-finding.rl-sev-info { border-left: 4px solid var(--rl-info); }
.rl-plan-top, .rl-finding-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}
.rl-rank {
  font-weight: 800;
  font-size: 13px;
  color: var(--rl-accent);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.rl-savings {
  margin-left: auto;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  color: var(--rl-ok);
  font-weight: 600;
}
.rl-plan-card h3, .rl-finding h3 {
  margin: 0 0 6px;
  font-size: 15px;
}
.rl-plan-card p, .rl-finding-msg, .rl-suggestion {
  margin: 0 0 8px;
  font-size: 13px;
}
.rl-targets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}
.rl-path-chip {
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--rl-surface);
  border: 1px solid var(--rl-border);
  color: var(--rl-ink);
}
.rl-aggregate-details {
  margin: 0 0 8px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--rl-border);
  background: var(--rl-surface);
  font-size: 12px;
}
.rl-aggregate-details summary {
  cursor: pointer;
  font-weight: 600;
}
.rl-aggregate-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}
.rl-aggregate-omitted {
  margin: 8px 0 0;
  color: var(--rl-muted);
  font-size: 11.5px;
}
.rl-evidence {
  margin: 0 0 8px;
  padding: 9px 11px;
  border-radius: 6px;
  border: 1px solid var(--rl-border);
  background: var(--rl-surface);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}
.rl-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  margin-bottom: 14px;
}
.rl-pill-group {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.rl-pill {
  appearance: none;
  border: 1px solid var(--rl-border);
  background: var(--rl-surface-alt);
  color: var(--rl-ink);
  border-radius: 999px;
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.rl-pill.is-active {
  background: var(--rl-ink);
  border-color: var(--rl-ink);
  color: var(--rl-bg);
}
.rl-search {
  flex: 1 1 220px;
  min-width: 180px;
  padding: 7px 12px;
  border-radius: 8px;
  border: 1px solid var(--rl-border);
  background: var(--rl-surface);
  color: var(--rl-ink);
  font-size: 13px;
}
.rl-findings-list {
  display: grid;
  gap: 12px;
}
.rl-muted-note {
  margin: 8px 0 0;
  color: var(--rl-muted);
  font-size: 13px;
}
.rl-copy-panel {
  margin: 0 0 20px;
  background: var(--rl-surface);
  border: 1px solid var(--rl-accent);
  border-radius: 12px;
  padding: 14px;
}
.rl-copy-panel textarea {
  width: 100%;
  min-height: 150px;
  margin-top: 8px;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--rl-border);
  background: var(--rl-bg);
  color: var(--rl-ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}
.rl-footer {
  margin-top: 28px;
  padding-top: 14px;
  border-top: 1px solid var(--rl-border);
  font-size: 12px;
  color: var(--rl-muted);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
}
@media print {
  .rl-actions, .rl-controls, .rl-copy-panel { display: none !important; }
  .rl-finding[hidden] { display: block !important; }
}
`;

export function renderHtmlReport(
  report: RigLintReport,
  options?: RenderHtmlOptions,
): string {
  const safeReport =
    options?.redact === false || report.redacted
      ? report
      : redactReport(report, {
          homeDirs: options?.homeDirs,
          username: options?.username,
        });

  const locale: ReportLocale = resolveReportLocale(options?.lang, safeReport.locale ?? 'en');
  const labels = getHtmlLabels(locale);
  const theme = options?.theme === 'dark' ? 'dark' : 'light';
  const title = options?.title ? stripControlChars(options.title) : labels.defaultTitle;
  const generatedAtRaw =
    options?.generatedAt !== undefined ? options.generatedAt : safeReport.generatedAt;
  const generatedAt = generatedAtRaw ? stripControlChars(generatedAtRaw) : null;

  const reclaimableStartup = safeReport.findings.reduce(
    (sum, f) => sum + (Number.isFinite(f.estimatedStartupTokensSaved) ? Math.max(0, f.estimatedStartupTokensSaved) : 0),
    0,
  );
  const reclaimableOnDemand = safeReport.findings.reduce(
    (sum, f) => sum + (Number.isFinite(f.estimatedOnDemandTokensSaved) ? Math.max(0, f.estimatedOnDemandTokensSaved) : 0),
    0,
  );

  const collisionErrors = safeReport.collisions.filter((c) => c.severity === 'error').length;
  const collisionWarns = safeReport.collisions.length - collisionErrors;
  const scanIncomplete =
    safeReport.scanMeta.scanTruncated === true ||
    safeReport.score.lowerBound === true ||
    safeReport.score.incomplete === true;
  const uniqueIncomplete =
    scanIncomplete ||
    safeReport.summary.uniqueSkillsLowerBound === true ||
    safeReport.summary.uniqueSkillsIncomplete === true;
  const scoreForChart = scanIncomplete
    ? { ...safeReport.score, lowerBound: true, incomplete: true }
    : safeReport.score;

  const hasMeasurement = safeReport.contextTax.mcpMeasurement !== undefined;
  const inlineScript = hasMeasurement
    ? REPORT_INLINE_SCRIPT.replace(
        'report.contextTax.totalEstimatedStartupTokens',
        '(report.contextTax.effectiveTotalStartupTokens != null ? report.contextTax.effectiveTotalStartupTokens : report.contextTax.totalEstimatedStartupTokens)',
      ).replace(
        'report.contextTax.pctOf200k',
        '(report.contextTax.mcpMeasurement && report.contextTax.mcpMeasurement.effectivePctOf200k != null ? report.contextTax.mcpMeasurement.effectivePctOf200k : report.contextTax.pctOf200k)',
      )
    : REPORT_INLINE_SCRIPT;
  const scriptCspHash = hasMeasurement ? sha256Base64(inlineScript) : REPORT_SCRIPT_CSP_HASH;
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptCspHash}'; img-src data:; base-uri 'none'; form-action 'none';`;

  const scoreSvg = renderScoreGaugeSvg(scoreForChart, locale);
  const taxSvg = renderContextTaxSvg(safeReport.contextTax, locale);
  const tax = safeReport.contextTax;
  const measurement = tax.mcpMeasurement;
  const kpiScoreBase = scanIncomplete
    ? labels.kpiScoreSubIncomplete(safeReport.score.grade, safeReport.summary.errors, safeReport.summary.warnings, safeReport.summary.infos)
    : labels.kpiScoreSub(safeReport.score.grade, safeReport.summary.errors, safeReport.summary.warnings, safeReport.summary.infos);
  const kpiScoreSubText =
    safeReport.score.staticTotal !== undefined && safeReport.score.staticGrade !== undefined
      ? `${kpiScoreBase} · ${labels.kpiScoreStatic(safeReport.score.staticTotal, safeReport.score.staticGrade)}`
      : kpiScoreBase;
  const kpiTaxTotal =
    measurement !== undefined && tax.effectiveTotalStartupTokens !== undefined
      ? tax.effectiveTotalStartupTokens
      : tax.totalEstimatedStartupTokens;
  const kpiTaxSubText =
    measurement !== undefined
      ? labels.kpiTaxSubMeasured(
          measurement.effectivePctOf200k.toFixed(1),
          formatUsd(measurement.effectiveCostPer1000TurnsUncachedUsd),
          getMcpCoverageLabel(measurement.coverage, locale),
          measurement.measuredServers,
          measurement.enabledServers,
          formatInt(measurement.staticTotalStartupTokens),
        )
      : labels.kpiTaxSub(
          tax.pctOf200k.toFixed(1),
          formatUsd(tax.estCostPer1000TurnsUncachedUsd),
        );
  const collisionsSvg = renderCollisionsSvg(safeReport.collisions, locale);

  const privacyBadge = safeReport.redacted
    ? `<span class="rl-badge rl-badge-ok" title="${cleanHtml(labels.privacyRedactedTitle)}">${cleanHtml(labels.privacyRedacted)}</span>`
    : `<span class="rl-badge rl-badge-warn" title="${cleanHtml(labels.privacyUnredactedTitle)}">${cleanHtml(labels.privacyUnredacted)}</span>`;

  const scanNotes: string[] = [];
  if (safeReport.scanMeta.scanTruncated) scanNotes.push(labels.scanTruncated);
  if (safeReport.scanMeta.skippedSymlinkEscapes > 0) {
    scanNotes.push(labels.scanSymlinks(safeReport.scanMeta.skippedSymlinkEscapes));
  }
  if (safeReport.scanMeta.skippedTooLarge.length > 0) {
    scanNotes.push(labels.scanTooLarge(safeReport.scanMeta.skippedTooLarge.length));
  }

  return [
    `<!DOCTYPE html>`,
    `<html lang="${locale}" data-theme="${theme}">`,
    `<head>`,
    `  <meta charset="utf-8">`,
    `  <meta name="viewport" content="width=device-width, initial-scale=1">`,
    `  <meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `  <title>${escapeHtml(title)}</title>`,
    `  <style>${REPORT_CSS}</style>`,
    `</head>`,
    `<body>`,
    `  <main class="rl-wrap">`,
    `    <header class="rl-masthead">`,
    `      <div>`,
    `        <div class="rl-brand">${cleanHtml(labels.brand)}</div>`,
    `        <h1>${escapeHtml(title)}</h1>`,
    `        <div class="rl-meta">`,
    `          <span>v${cleanHtml(safeReport.toolVersion)}</span>`,
    `          <span>·</span>`,
    `          <span>${cleanHtml(labels.modePrefix)} ${cleanHtml(safeReport.mode)}</span>`,
    generatedAt ? `          <span>·</span><span>${escapeHtml(generatedAt)}</span>` : '',
    `          ${privacyBadge}`,
    `        </div>`,
    `      </div>`,
    `      <div class="rl-actions">`,
    `        <button type="button" class="rl-btn" id="rl-theme-toggle" aria-pressed="${theme === 'dark' ? 'true' : 'false'}">${cleanHtml(theme === 'dark' ? labels.ui.themeLight : labels.ui.themeDark)}</button>`,
    `        <button type="button" class="rl-btn rl-btn-primary" id="rl-copy-plan">${cleanHtml(labels.ui.copyPlan)}</button>`,
    `      </div>`,
    `    </header>`,
    `    <section class="rl-copy-panel" id="rl-copy-panel" hidden>`,
    `      <div class="rl-section-head">`,
    `        <strong>${cleanHtml(labels.copyPanelTitle)}</strong>`,
    `        <button type="button" class="rl-btn" id="rl-copy-close">${cleanHtml(labels.close)}</button>`,
    `      </div>`,
    `      <textarea id="rl-copy-textarea" readonly aria-label="${cleanHtml(labels.copyTextareaAria)}"></textarea>`,
    `    </section>`,
    `    <section class="rl-kpis" aria-label="${cleanHtml(labels.kpiAria)}">`,
    `      <div class="rl-kpi">`,
    `        <div class="rl-kpi-label">${cleanHtml(labels.kpiScoreLabel)}</div>`,
    `        <div class="rl-kpi-val">${Math.round(safeReport.score.total)}<span style="font-size:15px;font-weight:500;color:var(--rl-muted)">/100</span></div>`,
    `        <div class="rl-kpi-sub">${cleanHtml(kpiScoreSubText)}</div>`,
    `      </div>`,
    `      <div class="rl-kpi">`,
    `        <div class="rl-kpi-label">${cleanHtml(labels.kpiTaxLabel)}</div>`,
    `        <div class="rl-kpi-val">${formatInt(kpiTaxTotal)}</div>`,
    `        <div class="rl-kpi-sub">${cleanHtml(kpiTaxSubText)}</div>`,
    `      </div>`,
    `      <div class="rl-kpi">`,
    `        <div class="rl-kpi-label">${cleanHtml(labels.kpiCollisionsLabel)}</div>`,
    `        <div class="rl-kpi-val">${safeReport.collisions.length}</div>`,
    `        <div class="rl-kpi-sub">${cleanHtml(
          uniqueIncomplete
            ? labels.kpiCollisionsSubIncomplete(collisionErrors, collisionWarns, safeReport.summary.uniqueSkills)
            : labels.kpiCollisionsSub(collisionErrors, collisionWarns, safeReport.summary.uniqueSkills),
        )}</div>`,
    `      </div>`,
    `      <div class="rl-kpi">`,
    `        <div class="rl-kpi-label">${cleanHtml(labels.kpiReclaimLabel)}</div>`,
    `        <div class="rl-kpi-val">${formatInt(reclaimableStartup)}</div>`,
    `        <div class="rl-kpi-sub">${cleanHtml(labels.kpiReclaimSub(formatInt(reclaimableOnDemand)))}</div>`,
    `      </div>`,
    `    </section>`,
    `    <section class="rl-charts" aria-label="${cleanHtml(labels.chartsAria)}">`,
    `      <div class="rl-chart-card">${scoreSvg}</div>`,
    `      <div class="rl-chart-card">${taxSvg}</div>`,
    `      <div class="rl-chart-card">${collisionsSvg}</div>`,
    `    </section>`,
    renderDriftMatrixSection(safeReport.driftMatrix, locale),
    renderDietPlanSection(safeReport, locale),
    renderFindingsSection(safeReport, locale),
    `    <footer class="rl-footer">`,
    `      <span>${cleanHtml(labels.footerLeft(safeReport.toolVersion))}</span>`,
    `      <span>${escapeHtml(scanNotes.length > 0 ? scanNotes.join(' · ') : labels.footerSummary(safeReport.summary.instructionFiles, safeReport.summary.skills, safeReport.summary.mcpServers))}</span>`,
    `    </footer>`,
    `  </main>`,
    `  <script type="application/json" id="riglint-data">${escapeJsonForScript(safeReport)}</script>`,
    `  <script type="application/json" id="riglint-ui">${escapeJsonForScript(labels.ui)}</script>`,
    `  <script>${inlineScript}</script>`,
    `</body>`,
    `</html>`,
    ``,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}
