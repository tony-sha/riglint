// Zero-backend browser Playground for riglint (zero innerHTML, strict CSP, OOPIF srcdoc preview)

import {
  analyzeParsedTrace,
  auditInventory,
  computeBaselineFingerprint,
  estimateTokens,
  parseTraceText,
  parseFrontmatter,
  redactTraceReport,
  redactReport,
  renderHtmlReport,
  renderTraceHtmlReport,
  scrubUrlOriginPath,
  sha256Hex,
  shortHash,
  TOKEN_ESTIMATOR_VERSION,
  type InstructionFile,
  type LocaleOption,
  type McpServerRecord,
  type RigInventory,
  type RigLintReport,
  type RigLintTraceReport,
  type SkillRecord,
} from './riglint.bundle.js';
import { buildTraceSample, type TracePresetName } from './trace-samples.js';
import {
  getPlaygroundPresetInventory,
  type PlaygroundPreset,
} from './playground-presets.js';
import { formatPlaygroundMetrics } from './playground-state.js';

type TabKey = 'CLAUDE.md' | 'AGENTS.md' | 'SKILL.md' | '.mcp.json';
type PlaygroundMode = 'static' | 'trace';

interface PlaygroundState {
  mode: PlaygroundMode;
  preset: PlaygroundPreset;
  tracePreset: TracePresetName;
  activeTab: TabKey;
  theme: 'light' | 'dark';
  lang: LocaleOption;
  baseInventory: RigInventory;
  files: Record<TabKey, string>;
  editableSkillIndex: number;
  traceText: string;
  traceBaselineKey: string;
  lastReport: RigLintReport | null;
  lastHtml: string;
  lastTraceReport: RigLintTraceReport | null;
  lastTraceHtml: string;
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required element #${id}`);
  }
  return el as T;
}

function formatInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function formatSkillDoc(skill: SkillRecord | undefined): string {
  if (!skill) {
    return [
      '---',
      'name: sample-skill',
      'description: Review TypeScript pull requests for correctness and test gaps. Do not use for CSS styling or infrastructure provisioning.',
      '---',
      '',
      '# Sample Skill',
      '',
      'Run targeted verification before summarizing changes.',
      '',
    ].join('\n');
  }
  const desc = skill.description || '';
  const body = skill.bodyContent || '';
  return [
    '---',
    `name: ${skill.name || skill.dirName}`,
    `description: ${JSON.stringify(desc)}`,
    '---',
    '',
    body,
  ].join('\n');
}

function formatMcpPreviewJson(inventory: RigInventory): string {
  const servers: Record<string, Record<string, unknown>> = {};
  for (const srv of inventory.mcpServers) {
    const entry: Record<string, unknown> = {
      transport: srv.transport,
      enabled: srv.enabled,
    };
    if (srv.commandDisplay) {
      entry.command = srv.commandDisplay;
    }
    if (srv.urlOriginPath) {
      entry.url = srv.urlOriginPath;
    }
    servers[srv.name] = entry;
  }
  return `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
}

function loadPresetFiles(inventory: RigInventory): {
  files: Record<TabKey, string>;
  editableSkillIndex: number;
} {
  const claude = inventory.instructions.find(
    (f) => f.scope === 'project' && f.agent === 'claude' && f.path.toLowerCase().endsWith('claude.md'),
  ) ?? inventory.instructions.find((f) => f.agent === 'claude');
  const agents = inventory.instructions.find(
    (f) => f.scope === 'project' && f.agent === 'agents' && f.path.toLowerCase().endsWith('agents.md'),
  ) ?? inventory.instructions.find((f) => f.agent === 'agents');

  const skillIdx = inventory.skills.findIndex((s) => s.scope === 'project');
  const effectiveSkillIdx = skillIdx >= 0 ? skillIdx : (inventory.skills.length > 0 ? 0 : -1);
  const editableSkill = effectiveSkillIdx >= 0 ? inventory.skills[effectiveSkillIdx] : undefined;

  return {
    files: {
      'CLAUDE.md': claude?.content ?? '# Project Instructions\n\nUse `pnpm test` before opening PRs.\n',
      'AGENTS.md': agents?.content ?? '# Agent Guide\n\nKeep changes scoped and document breaking changes.\n',
      'SKILL.md': formatSkillDoc(editableSkill),
      '.mcp.json': formatMcpPreviewJson(inventory),
    },
    editableSkillIndex: effectiveSkillIdx,
  };
}

function makeInstruction(
  agent: 'claude' | 'agents',
  path: string,
  raw: string,
): InstructionFile {
  const content = raw.replace(/\r\n?/g, '\n');
  const lines = content === '' ? 0 : content.split('\n').length;
  return {
    id: shortHash(`project:${agent}:${path}`),
    agent,
    scope: 'project',
    tier: 'always-loaded',
    path,
    relDir: '',
    bytes: content.length,
    lines,
    tokens: estimateTokens(content),
    truncated: false,
    content,
    contentHash: sha256Hex(content),
  };
}

function applyVirtualFilesToInventory(state: PlaygroundState): {
  inventory: RigInventory;
  parseError: string | null;
} {
  const inv: RigInventory = {
    ...state.baseInventory,
    instructions: state.baseInventory.instructions.map((f) => ({ ...f })),
    skills: state.baseInventory.skills.map((s) => ({
      ...s,
      bundleFiles: s.bundleFiles.map((b) => ({ ...b })),
    })),
    mcpServers: state.baseInventory.mcpServers.map((m) => ({ ...m })),
    existingRelPaths: [...state.baseInventory.existingRelPaths],
    ignoredDirPrefixes: [...state.baseInventory.ignoredDirPrefixes],
    packageScripts: [...state.baseInventory.packageScripts],
    skippedTooLarge: [...state.baseInventory.skippedTooLarge],
  };

  // Update CLAUDE.md
  const claudeIdx = inv.instructions.findIndex(
    (f) => f.scope === 'project' && f.agent === 'claude' && f.path.toLowerCase().endsWith('claude.md'),
  );
  const nextClaude = makeInstruction(
    'claude',
    claudeIdx >= 0 ? inv.instructions[claudeIdx].path : 'CLAUDE.md',
    state.files['CLAUDE.md'],
  );
  if (claudeIdx >= 0) {
    inv.instructions[claudeIdx] = nextClaude;
  } else if (state.files['CLAUDE.md'].trim() !== '') {
    inv.instructions.push(nextClaude);
  }

  // Update AGENTS.md
  const agentsIdx = inv.instructions.findIndex(
    (f) => f.scope === 'project' && f.agent === 'agents' && f.path.toLowerCase().endsWith('agents.md'),
  );
  const nextAgents = makeInstruction(
    'agents',
    agentsIdx >= 0 ? inv.instructions[agentsIdx].path : 'AGENTS.md',
    state.files['AGENTS.md'],
  );
  if (agentsIdx >= 0) {
    inv.instructions[agentsIdx] = nextAgents;
  } else if (state.files['AGENTS.md'].trim() !== '') {
    inv.instructions.push(nextAgents);
  }

  // Update SKILL.md
  const rawSkill = state.files['SKILL.md'].replace(/\r\n?/g, '\n');
  const parsed = parseFrontmatter(rawSkill);
  const nameVal = typeof parsed.data.name === 'string' ? parsed.data.name : '';
  const descVal = typeof parsed.data.description === 'string' ? parsed.data.description : '';
  const body = parsed.body;
  const bodyLines = body === '' ? 0 : body.split('\n').length;
  const skillHash = sha256Hex(rawSkill);
  if (state.editableSkillIndex >= 0 && state.editableSkillIndex < inv.skills.length) {
    const prev = inv.skills[state.editableSkillIndex];
    inv.skills[state.editableSkillIndex] = {
      ...prev,
      hasFrontmatter: parsed.hasFrontmatter,
      frontmatterValid: parsed.valid,
      name: nameVal,
      description: descVal,
      metaTokens: estimateTokens(`${nameVal} ${descVal}`.trim()),
      bodyLineCount: bodyLines,
      bodyTokens: estimateTokens(body),
      bodyContent: body,
      contentHash: skillHash,
    };
  } else if (rawSkill.trim() !== '') {
    inv.skills.push({
      id: shortHash('project:claude:skills/edited/SKILL.md'),
      agent: 'claude',
      scope: 'project',
      dirName: nameVal || 'edited-skill',
      path: `skills/${nameVal || 'edited-skill'}/SKILL.md`,
      skillDirPath: `skills/${nameVal || 'edited-skill'}`,
      canonicalRealpathHash: shortHash(rawSkill),
      viaSymlink: false,
      hasFrontmatter: parsed.hasFrontmatter,
      frontmatterValid: parsed.valid,
      name: nameVal,
      description: descVal,
      metaTokens: estimateTokens(`${nameVal} ${descVal}`.trim()),
      bodyLineCount: bodyLines,
      bodyTokens: estimateTokens(body),
      bodyContent: body,
      contentHash: skillHash,
      bundleFiles: [{ relPath: 'SKILL.md', kind: 'skill', bytes: rawSkill.length, hash: skillHash, truncated: false }],
      hasReferences: false,
      truncated: false,
    });
  }

  // Update .mcp.json (strict allowlist parsing)
  let parseError: string | null = null;
  const rawMcp = state.files['.mcp.json'].trim();
  if (rawMcp !== '') {
    try {
      const obj = JSON.parse(rawMcp) as { mcpServers?: Record<string, unknown> };
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('Root must be a JSON object.');
      }
      const mcpMap = obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
        ? obj.mcpServers
        : {};
      const nextServers: McpServerRecord[] = [];
      for (const [serverName, rawCfg] of Object.entries(mcpMap)) {
        if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) continue;
        const cfg = rawCfg as Record<string, unknown>;
        const rawCmd = typeof cfg.command === 'string' ? cfg.command : null;
        const cmdBase = rawCmd ? rawCmd.replace(/\\/g, '/').split('/').pop() ?? null : null;
        const rawUrl = typeof cfg.url === 'string' ? cfg.url : null;
        const urlOriginPath = rawUrl ? scrubUrlOriginPath(rawUrl) : null;
        const transportVal = cfg.transport ?? cfg.type;
        const transport: McpServerRecord['transport'] =
          transportVal === 'http' || transportVal === 'sse' || transportVal === 'stdio'
            ? transportVal
            : urlOriginPath
              ? 'http'
              : cmdBase
                ? 'stdio'
                : 'unknown';
        const enabled = cfg.disabled === true ? false : cfg.enabled !== false;
        const argsCount = Array.isArray(cfg.args) ? cfg.args.length : 0;
        nextServers.push({
          id: shortHash(`project:claude:${serverName}:.mcp.json`),
          name: serverName,
          sourceFile: '.mcp.json',
          agent: 'claude',
          scope: 'project',
          transport,
          enabled,
          commandDisplay: cmdBase,
          argsCount,
          urlOriginPath,
          configHash: sha256Hex(JSON.stringify({ cmd: cmdBase, argsCount, urlOriginPath })),
          estimatedTokens: enabled ? 1800 : 0,
        });
      }
      inv.mcpServers = nextServers;
    } catch (err) {
      parseError = `.mcp.json parse error: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else {
    inv.mcpServers = [];
  }

  return { inventory: inv, parseError };
}

function initPlayground(): void {
  const initialPreset: PlaygroundPreset = 'bloated-monorepo';
  const baseInventory = getPlaygroundPresetInventory(initialPreset);
  const loaded = loadPresetFiles(baseInventory);

  const state: PlaygroundState = {
    mode: 'static',
    preset: initialPreset,
    tracePreset: 'clean-matched',
    activeTab: 'CLAUDE.md',
    theme: 'light',
    lang: 'auto',
    baseInventory,
    files: loaded.files,
    editableSkillIndex: loaded.editableSkillIndex,
    traceText: '',
    traceBaselineKey: '',
    lastReport: null,
    lastHtml: '',
    lastTraceReport: null,
    lastTraceHtml: '',
  };

  const editor = getEl<HTMLTextAreaElement>('pg-editor');
  const filePathEl = getEl<HTMLElement>('editor-file-path');
  const fileStatsEl = getEl<HTMLElement>('editor-file-stats');
  const errorEl = getEl<HTMLElement>('pg-editor-error');
  const statusEl = getEl<HTMLElement>('pg-status');
  const dietListEl = getEl<HTMLOListElement>('pg-diet-list');
  const dietSummaryEl = getEl<HTMLElement>('diet-summary');
  const staticIframe = getEl<HTMLIFrameElement>('report-frame');
  const traceIframe = getEl<HTMLIFrameElement>('trace-report-frame');
  const staticMetrics = getEl<HTMLElement>('static-metrics');
  const runtimeMetrics = getEl<HTMLElement>('runtime-metrics');
  const staticWorkspace = getEl<HTMLElement>('static-workspace');
  const runtimeWorkspace = getEl<HTMLElement>('runtime-workspace');
  const staticPresets = getEl<HTMLElement>('static-presets');
  const tracePresets = getEl<HTMLElement>('trace-presets');
  const traceEditor = getEl<HTMLTextAreaElement>('pg-trace-editor');
  const traceErrorEl = getEl<HTMLElement>('pg-trace-error');
  const traceEditorStatsEl = getEl<HTMLElement>('trace-editor-stats');
  const traceFindingsListEl = getEl<HTMLOListElement>('trace-findings-list');
  const traceFindingsSubEl = getEl<HTMLElement>('trace-findings-sub');
  const traceMetricFindings = getEl<HTMLElement>('trace-metric-findings');
  const traceMetricSeverity = getEl<HTMLElement>('trace-metric-severity');
  const traceMetricSessions = getEl<HTMLElement>('trace-metric-sessions');
  const traceMetricCoverage = getEl<HTMLElement>('trace-metric-coverage');
  const traceMetricBaseline = getEl<HTMLElement>('trace-metric-baseline');
  const traceMetricFingerprint = getEl<HTMLElement>('trace-metric-fingerprint');
  const traceMetricEvents = getEl<HTMLElement>('trace-metric-events');
  const traceMetricDropped = getEl<HTMLElement>('trace-metric-dropped');

  const metricScore = getEl<HTMLElement>('metric-score');
  const metricGrade = getEl<HTMLElement>('metric-grade');
  const metricIssues = getEl<HTMLElement>('metric-issues');
  const metricStartup = getEl<HTMLElement>('metric-startup-tokens');
  const metricSplit = getEl<HTMLElement>('metric-startup-split');
  const metricReclaim = getEl<HTMLElement>('metric-reclaimable');
  const metricPct = getEl<HTMLElement>('metric-pct-window');
  const metricCollisions = getEl<HTMLElement>('metric-collisions');
  const metricSkills = getEl<HTMLElement>('metric-skills-count');

  const btnTheme = getEl<HTMLButtonElement>('btn-theme');
  const btnCopyJson = getEl<HTMLButtonElement>('btn-copy-json');
  const btnDownload = getEl<HTMLButtonElement>('btn-download-html');
  const btnResetTrace = getEl<HTMLButtonElement>('btn-reset-trace');

  function updateEditorStats(): void {
    const text = state.files[state.activeTab];
    const lines = text === '' ? 0 : text.replace(/\r\n?/g, '\n').split('\n').length;
    const tokens = estimateTokens(text);
    filePathEl.textContent = state.activeTab;
    fileStatsEl.textContent = `${formatInt(lines)} lines · ~${formatInt(tokens)} tokens`;
  }

  function renderDietPlan(report: RigLintReport): void {
    const top = report.dietPlan.slice(0, 5);
    dietSummaryEl.textContent = `${report.dietPlan.length} total action${report.dietPlan.length === 1 ? '' : 's'}`;
    if (top.length === 0) {
      const empty = document.createElement('li');
      empty.textContent = 'No optimization actions needed — this rig looks clean.';
      dietListEl.replaceChildren(empty);
      return;
    }
    const items = top.map((item) => {
      const li = document.createElement('li');
      const head = document.createElement('div');
      head.className = 'pg-diet-item-head';
      head.textContent = `${item.ruleId} · ${item.title}`;
      const meta = document.createElement('div');
      meta.className = 'pg-diet-item-meta';
      const saved = item.startupTokensSaved > 0
        ? `saves ~${formatInt(item.startupTokensSaved)} startup tok`
        : item.onDemandTokensSaved > 0
          ? `saves ~${formatInt(item.onDemandTokensSaved)} on-demand tok`
          : item.severity;
      meta.textContent = `${saved} — ${item.action}`;
      li.append(head, meta);
      return li;
    });
    dietListEl.replaceChildren(...items);
  }

  function updateTraceEditorStats(): void {
    const text = state.traceText;
    const lines = text === '' ? 0 : text.replace(/\r\n?/g, '\n').split('\n').length;
    const report = state.lastTraceReport;
    if (report) {
      traceEditorStatsEl.textContent = `${formatInt(lines)} lines · ${formatInt(report.runtime.eventCounts.total)} events · ${formatInt(report.runtime.droppedEvents.total)} dropped`;
    } else {
      traceEditorStatsEl.textContent = `${formatInt(lines)} lines`;
    }
  }

  function renderRuntimeFindings(report: RigLintTraceReport): void {
    const findings = report.runtime.findings;
    traceFindingsSubEl.textContent = `${findings.length} finding${findings.length === 1 ? '' : 's'}`;
    if (findings.length === 0) {
      const empty = document.createElement('li');
      empty.textContent = 'No runtime findings for this trace.';
      traceFindingsListEl.replaceChildren(empty);
      return;
    }
    const items = findings.slice(0, 8).map((finding) => {
      const li = document.createElement('li');
      const head = document.createElement('div');
      head.className = 'pg-diet-item-head';
      head.textContent = `${finding.ruleId} · ${finding.title}`;
      const meta = document.createElement('div');
      meta.className = 'pg-diet-item-meta';
      meta.textContent = `${finding.severity} — ${finding.message}`;
      li.append(head, meta);
      return li;
    });
    traceFindingsListEl.replaceChildren(...items);
  }

  function buildCurrentBaseline(): {
    inventory: RigInventory;
    baseline: RigLintReport;
    fingerprint: string;
    parseError: string | null;
  } {
    const { inventory, parseError } = applyVirtualFilesToInventory(state);
    const baseline = auditInventory(inventory, {
      lang: state.lang,
      generatedAt: null,
      toolVersion: '0.1.1',
    });
    return {
      inventory,
      baseline,
      fingerprint: computeBaselineFingerprint(inventory),
      parseError,
    };
  }

  function regenerateTraceSample(): void {
    const { inventory, baseline, fingerprint } = buildCurrentBaseline();
    state.traceText = buildTraceSample({
      preset: state.tracePreset,
      inventory,
      baseline,
      fingerprint,
      tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    });
    state.traceBaselineKey = `${state.preset}:${fingerprint}`;
    state.lastTraceReport = null;
    state.lastTraceHtml = '';
    traceEditor.value = state.traceText;
    updateTraceEditorStats();
  }

  function ensureTraceSampleCurrent(): void {
    const { fingerprint } = buildCurrentBaseline();
    if (state.traceBaselineKey !== `${state.preset}:${fingerprint}` || state.traceText.trim() === '') {
      regenerateTraceSample();
    }
  }

  function recompute(): void {
    const started = performance.now();
    const { inventory, parseError } = applyVirtualFilesToInventory(state);
    errorEl.textContent = parseError ?? '';

    const rawReport = auditInventory(inventory, {
      lang: state.lang,
      generatedAt: null,
      toolVersion: '0.1.1',
    });
    const report = redactReport(rawReport);
    const reportLocale = report.locale ?? 'en';
    const html = renderHtmlReport(report, {
      lang: reportLocale,
      theme: state.theme,
      title:
        reportLocale === 'zh-CN'
          ? `riglint 报告 — ${state.preset}`
          : `riglint Report — ${state.preset}`,
      generatedAt: null,
      redact: false,
    });

    state.lastReport = report;
    state.lastHtml = html;

    const reclaimable = report.findings.reduce(
      (sum, f) => sum + Math.max(0, f.estimatedStartupTokensSaved),
      0,
    );

    const metricCopy = formatPlaygroundMetrics(report, reportLocale);
    metricScore.textContent = metricCopy.score;
    metricScore.dataset.incomplete = metricCopy.scanIncomplete ? 'true' : 'false';
    metricGrade.textContent = metricCopy.grade;
    metricGrade.dataset.grade = report.score.grade;
    metricGrade.dataset.incomplete = metricCopy.scanIncomplete ? 'true' : 'false';
    metricIssues.textContent = `${report.summary.errors} errors · ${report.summary.warnings} warnings · ${report.summary.infos} info`;
    const measurement = report.contextTax.mcpMeasurement;
    const effectiveTotal =
      measurement !== undefined && report.contextTax.effectiveTotalStartupTokens !== undefined
        ? report.contextTax.effectiveTotalStartupTokens
        : report.contextTax.totalEstimatedStartupTokens;
    const effectiveMcp =
      measurement !== undefined && report.contextTax.effectiveMcpTokens !== undefined
        ? report.contextTax.effectiveMcpTokens
        : report.contextTax.estimatedMcpTokens;
    metricStartup.textContent = `${formatInt(effectiveTotal)} tok`;
    if (measurement !== undefined) {
      metricSplit.textContent = `${formatInt(report.contextTax.measuredStartupTokens)} measured + ${formatInt(effectiveMcp)} MCP (${formatInt(measurement.measuredMcpTokens)} measured + ${formatInt(measurement.estimatedUnmeasuredMcpTokens)} est.)`;
    } else {
      metricSplit.textContent = `${formatInt(report.contextTax.measuredStartupTokens)} measured + ${formatInt(report.contextTax.estimatedMcpTokens)} est. MCP`;
    }
    metricReclaim.textContent = `${formatInt(reclaimable)} tok`;
    if (measurement !== undefined) {
      metricPct.textContent = `${measurement.effectivePctOf200k}% of 200k · ${measurement.effectivePctOf128k}% of 128k · coverage ${measurement.coverage} (${measurement.measuredServers}/${measurement.enabledServers} measured) · static ${formatInt(measurement.staticTotalStartupTokens)} tok`;
    } else {
      metricPct.textContent = `${report.contextTax.pctOf200k}% of 200k · ${report.contextTax.pctOf128k}% of 128k`;
    }
    metricCollisions.textContent = `${report.collisions.length} pair${report.collisions.length === 1 ? '' : 's'}`;
    metricSkills.textContent = metricCopy.skills;

    renderDietPlan(report);
    staticIframe.srcdoc = html;

    const elapsed = (performance.now() - started).toFixed(1);
    statusEl.textContent = `Audited locally in ${elapsed} ms`;
  }

  function recomputeTrace(): void {
    const started = performance.now();
    const { inventory, baseline, parseError } = buildCurrentBaseline();
    traceErrorEl.textContent = parseError ?? '';
    try {
      const parsed = parseTraceText(state.traceText);
      const reportLocale = baseline.locale ?? 'en';
      const rawReport = analyzeParsedTrace(parsed, {
        baseline,
        baselineInventory: inventory,
        fullInventory: inventory,
        locale: reportLocale,
      });
      const report = redactTraceReport(rawReport);
      const html = renderTraceHtmlReport(report, {
        lang: reportLocale,
        theme: state.theme,
        title:
          reportLocale === 'zh-CN'
            ? `riglint 轨迹报告 — ${state.tracePreset}`
            : `riglint Trace Report — ${state.tracePreset}`,
        generatedAt: null,
      });

      state.lastTraceReport = report;
      state.lastTraceHtml = html;

      const findings = report.runtime.findings;
      const errors = findings.filter((item) => item.severity === 'error').length;
      const warnings = findings.filter((item) => item.severity === 'warn').length;
      const infos = findings.filter((item) => item.severity === 'info').length;
      const meta = report.runtime.traceMeta;

      traceMetricFindings.textContent = formatInt(findings.length);
      traceMetricSeverity.textContent = `${formatInt(errors)} errors · ${formatInt(warnings)} warnings · ${formatInt(infos)} info`;
      traceMetricSessions.textContent = formatInt(meta.totalSessions);
      traceMetricCoverage.textContent = `${formatInt(meta.completeSessions)} complete · ${formatInt(meta.incompleteSessions)} incomplete`;
      traceMetricBaseline.textContent = meta.baselineStatus;
      traceMetricFingerprint.textContent = `fingerprint ${meta.baselineFingerprint.slice(0, 12)}`;
      traceMetricEvents.textContent = formatInt(report.runtime.eventCounts.total);
      traceMetricDropped.textContent = `${formatInt(report.runtime.droppedEvents.total)} dropped · ${formatInt(meta.physicalLines)} lines`;

      renderRuntimeFindings(report);
      traceIframe.srcdoc = html;
      updateTraceEditorStats();

      const elapsed = (performance.now() - started).toFixed(1);
      statusEl.textContent = `Trace analyzed locally in ${elapsed} ms`;
    } catch (error) {
      state.lastTraceReport = null;
      state.lastTraceHtml = '';
      traceIframe.srcdoc = '';
      traceMetricFindings.textContent = '—';
      traceMetricSeverity.textContent = 'Trace analysis failed';
      traceFindingsListEl.replaceChildren();
      traceErrorEl.textContent = error instanceof Error ? error.message : 'Unable to analyze runtime trace.';
      statusEl.textContent = 'Trace analysis failed';
    }
  }

  let debounceTimer: number | null = null;
  function scheduleRecompute(): void {
    statusEl.textContent = 'Updating...';
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
    }
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      recompute();
    }, 150);
  }

  let traceDebounceTimer: number | null = null;
  function scheduleTraceRecompute(): void {
    statusEl.textContent = 'Analyzing trace...';
    if (traceDebounceTimer !== null) {
      window.clearTimeout(traceDebounceTimer);
    }
    traceDebounceTimer = window.setTimeout(() => {
      traceDebounceTimer = null;
      recomputeTrace();
    }, 150);
  }

  function switchPreset(preset: PlaygroundPreset): void {
    state.preset = preset;
    state.baseInventory = getPlaygroundPresetInventory(preset);
    const next = loadPresetFiles(state.baseInventory);
    state.files = next.files;
    state.editableSkillIndex = next.editableSkillIndex;
    editor.value = state.files[state.activeTab];
    updateEditorStats();
    document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.preset === preset);
    });
    regenerateTraceSample();
    recompute();
  }

  function switchTracePreset(preset: TracePresetName): void {
    state.tracePreset = preset;
    document.querySelectorAll<HTMLButtonElement>('[data-trace-preset]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.tracePreset === preset);
    });
    regenerateTraceSample();
    recomputeTrace();
  }

  function switchMode(mode: PlaygroundMode): void {
    if (state.mode === mode) return;
    state.mode = mode;
    document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    staticMetrics.hidden = mode !== 'static';
    runtimeMetrics.hidden = mode !== 'trace';
    staticWorkspace.hidden = mode !== 'static';
    runtimeWorkspace.hidden = mode !== 'trace';
    staticPresets.hidden = mode !== 'static';
    tracePresets.hidden = mode !== 'trace';
    if (mode === 'trace') {
      ensureTraceSampleCurrent();
      recomputeTrace();
    } else {
      recompute();
    }
  }

  function switchTab(tab: TabKey): void {
    state.activeTab = tab;
    editor.value = state.files[tab];
    updateEditorStats();
    document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  document.querySelectorAll<HTMLButtonElement>('[data-lang]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const lang = btn.dataset.lang as LocaleOption | undefined;
      if (!lang) return;
      state.lang = lang;
      document.querySelectorAll<HTMLButtonElement>('[data-lang]').forEach((other) => {
        const active = other.dataset.lang === lang;
        other.classList.toggle('is-active', active);
        other.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (state.mode === 'trace') {
        recomputeTrace();
      } else {
        recompute();
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (mode === 'static' || mode === 'trace') {
        switchMode(mode);
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.preset as PlaygroundPreset | undefined;
      if (preset) switchPreset(preset);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-trace-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.tracePreset as TracePresetName | undefined;
      if (preset) switchTracePreset(preset);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as TabKey | undefined;
      if (tab) switchTab(tab);
    });
  });

  editor.addEventListener('input', () => {
    state.files[state.activeTab] = editor.value;
    updateEditorStats();
    scheduleRecompute();
  });

  traceEditor.addEventListener('input', () => {
    state.traceText = traceEditor.value;
    updateTraceEditorStats();
    scheduleTraceRecompute();
  });

  btnResetTrace.addEventListener('click', () => {
    regenerateTraceSample();
    recomputeTrace();
  });

  btnTheme.addEventListener('click', () => {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = state.theme;
    btnTheme.textContent = state.theme === 'light' ? 'Dark mode' : 'Light mode';
    if (state.mode === 'trace') {
      recomputeTrace();
    } else {
      recompute();
    }
  });

  function downloadHtml(html: string, filename: string): void {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    statusEl.textContent = `Downloaded ${filename}`;
  }

  btnDownload.addEventListener('click', () => {
    if (state.mode === 'trace') {
      if (!state.lastTraceHtml) return;
      downloadHtml(state.lastTraceHtml, `riglint-trace-${state.tracePreset}.html`);
      return;
    }
    if (!state.lastHtml) return;
    downloadHtml(state.lastHtml, `riglint-${state.preset}.html`);
  });

  btnCopyJson.addEventListener('click', async () => {
    const report = state.mode === 'trace' ? state.lastTraceReport : state.lastReport;
    if (!report) return;
    const jsonText = JSON.stringify(report, null, 2);
    try {
      await navigator.clipboard.writeText(jsonText);
      statusEl.textContent = state.mode === 'trace'
        ? 'Copied redacted trace JSON report'
        : 'Copied redacted JSON report';
    } catch {
      statusEl.textContent = 'Clipboard unavailable in this browser context';
    }
  });

  editor.value = state.files[state.activeTab];
  updateEditorStats();
  regenerateTraceSample();
  recompute();
}

initPlayground();
