import { getRuleI18n, getSeverityLabel, resolveAuditLocale } from '../i18n/index.js';
import { RULE_METADATA } from '../types/index.js';
import type { AuditOptions, ContextTaxBreakdown, Finding, InstructionFile, ReportLocale, RigInventory } from '../types/index.js';
import { estimateTokens, redactText, scanMarkdown, shortHash } from '../utils/index.js';
import { applyMcpMeasurements } from './measurements.js';

export const DEFAULT_MCP_TOKENS_PER_SERVER = 1800;
export const DEFAULT_MAX_STARTUP_TOKENS_WARN = 8000;
export const DEFAULT_MAX_STARTUP_TOKENS_ERROR = 20000;

const MIN_DUPLICATE_PARAGRAPH_CHARS = 120;
const MAX_MESSAGE_LEN = 320;
const MAX_EVIDENCE_LEN = 240;
const MAX_PREVIEW_LEN = 160;

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

function normalizeParagraph(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function skillRealpathKey(skill: RigInventory['skills'][number]): string {
  return skill.canonicalRealpathHash || `${skill.scope}:${skill.agent}:${skill.skillDirPath}`;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function resolveMcpTokensPerServer(options?: AuditOptions): number {
  const raw = options?.mcpTokensPerServer;
  if (raw !== undefined && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return DEFAULT_MCP_TOKENS_PER_SERVER;
}

export function computeContextTax(inventory: RigInventory, options?: AuditOptions): ContextTaxBreakdown {
  let globalInstructionsTokens = 0;
  let projectInstructionsTokens = 0;
  let conditionalTokens = 0;

  for (const inst of inventory.instructions) {
    if (inst.tier === 'conditional') {
      conditionalTokens += inst.tokens;
    } else if (inst.scope === 'global') {
      globalInstructionsTokens += inst.tokens;
    } else {
      projectInstructionsTokens += inst.tokens;
    }
  }

  // Deduplicate identical symlinked skill directories via canonicalRealpathHash
  const seenSkills = new Set<string>();
  let skillMetadataTokens = 0;
  let onDemandSkillBodyTokens = 0;
  for (const skill of inventory.skills) {
    const key = skillRealpathKey(skill);
    if (seenSkills.has(key)) continue;
    seenSkills.add(key);
    skillMetadataTokens += skill.metaTokens;
    onDemandSkillBodyTokens += skill.bodyTokens;
  }

  let enabledMcpCount = 0;
  let disabledMcpCount = 0;
  for (const mcp of inventory.mcpServers) {
    if (mcp.enabled) enabledMcpCount += 1;
    else disabledMcpCount += 1;
  }

  const mcpTokensPerServerAssumption = resolveMcpTokensPerServer(options);
  const measuredStartupTokens = globalInstructionsTokens + projectInstructionsTokens + skillMetadataTokens;
  const estimatedMcpTokens = enabledMcpCount * mcpTokensPerServerAssumption;
  const totalEstimatedStartupTokens = measuredStartupTokens + estimatedMcpTokens;

  const pctOf128k = round1((totalEstimatedStartupTokens / 128000) * 100);
  const pctOf200k = round1((totalEstimatedStartupTokens / 200000) * 100);
  // $3/MTok uncached and $0.30/MTok cached per 1,000 turns (integer-scaled to avoid binary float drift)
  const estCostPer1000TurnsUncachedUsd = Math.round((totalEstimatedStartupTokens * 3) / 10) / 100;
  const estCostPer1000TurnsCachedUsd = Math.round((totalEstimatedStartupTokens * 3) / 100) / 100;

  const breakdown: ContextTaxBreakdown = {
    globalInstructionsTokens,
    projectInstructionsTokens,
    skillMetadataTokens,
    measuredStartupTokens,
    estimatedMcpTokens,
    enabledMcpCount,
    disabledMcpCount,
    totalEstimatedStartupTokens,
    conditionalTokens,
    onDemandSkillBodyTokens,
    pctOf128k,
    pctOf200k,
    estCostPer1000TurnsUncachedUsd,
    estCostPer1000TurnsCachedUsd,
    mcpTokensPerServerAssumption,
  };

  if (options?.mcpMeasurements !== undefined) {
    const mcpMeasurement = applyMcpMeasurements({
      servers: inventory.mcpServers,
      records: options.mcpMeasurements,
      assumption: mcpTokensPerServerAssumption,
      measuredStartupTokens,
      staticMcpTokens: estimatedMcpTokens,
      staticTotalStartupTokens: totalEstimatedStartupTokens,
    });
    breakdown.effectiveMcpTokens = mcpMeasurement.effectiveMcpTokens;
    breakdown.effectiveTotalStartupTokens = mcpMeasurement.effectiveTotalStartupTokens;
    breakdown.mcpMeasurement = mcpMeasurement;
  }

  return breakdown;
}

interface ParagraphOccurrence {
  file: InstructionFile;
  startLine: number;
  endLine: number;
  rawPreview: string;
}

export function analyzeTax(
  inventory: RigInventory,
  options?: AuditOptions,
  localeArg?: ReportLocale,
): { contextTax: ContextTaxBreakdown; findings: Finding[] } {
  const locale: ReportLocale = localeArg ?? resolveAuditLocale(inventory, options?.lang);
  const isZh = locale === 'zh-CN';
  const contextTax = computeContextTax(inventory, options);
  const findings: Finding[] = [];

  const warnBudget =
    options?.maxStartupTokensWarn !== undefined && Number.isFinite(options.maxStartupTokensWarn)
      ? options.maxStartupTokensWarn
      : DEFAULT_MAX_STARTUP_TOKENS_WARN;
  const errorBudget =
    options?.maxStartupTokensError !== undefined && Number.isFinite(options.maxStartupTokensError)
      ? options.maxStartupTokensError
      : DEFAULT_MAX_STARTUP_TOKENS_ERROR;

  // RL-TAX-01: total estimated cold-start context tax
  const mcpMeasurement = contextTax.mcpMeasurement;
  const effectiveTotalStartupTokens = contextTax.effectiveTotalStartupTokens ?? contextTax.totalEstimatedStartupTokens;
  const effectiveMcpTokens = contextTax.effectiveMcpTokens ?? contextTax.estimatedMcpTokens;
  if (effectiveTotalStartupTokens > warnBudget) {
    const meta = RULE_METADATA['RL-TAX-01'];
    const i18n = getRuleI18n('RL-TAX-01', locale);
    const severity = effectiveTotalStartupTokens > errorBudget ? 'error' : 'warn';
    const threshold = severity === 'error' ? errorBudget : warnBudget;
    const locations = inventory.instructions
      .filter((f) => f.tier === 'always-loaded')
      .map((f) => f.path)
      .sort(cmpStr)
      .slice(0, 3)
      .map((p) => ({ path: p }));
    if (locations.length === 0) {
      const mcpPaths = Array.from(
        new Set(inventory.mcpServers.filter((m) => m.enabled).map((m) => m.sourceFile)),
      )
        .sort(cmpStr)
        .slice(0, 3);
      for (const p of mcpPaths) locations.push({ path: p });
    }
    if (locations.length === 0) {
      locations.push({ path: '(startup-context)' });
    }

    if (mcpMeasurement) {
      const effectivePct128 = round1((effectiveTotalStartupTokens / 128000) * 100);
      const effectivePct200 = round1((effectiveTotalStartupTokens / 200000) * 100);
      findings.push({
        id: shortHash(
          `RL-TAX-01:${severity}:${effectiveTotalStartupTokens}:${mcpMeasurement.measuredServers}/${mcpMeasurement.enabledServers}`,
        ),
        ruleId: 'RL-TAX-01',
        pillar: meta.pillar,
        severity,
        title: i18n.title,
        message: clip(
          isZh
            ? `生效启动上下文为 ${effectiveTotalStartupTokens} tokens（实测 ${contextTax.measuredStartupTokens} + 生效 MCP ${effectiveMcpTokens}），超出 ${threshold}-token ${getSeverityLabel(severity, locale)}阈值（占 128k 的 ${effectivePct128}%，占 200k 的 ${effectivePct200}%）。`
            : `Effective startup context is ${effectiveTotalStartupTokens} tokens (measured ${contextTax.measuredStartupTokens} + effective MCP ${effectiveMcpTokens}), exceeding the ${threshold}-token ${severity} threshold (${effectivePct128}% of 128k, ${effectivePct200}% of 200k).`,
          MAX_MESSAGE_LEN,
        ),
        locations,
        evidence: clip(
          isZh
            ? `effectiveTotal=${effectiveTotalStartupTokens}，effectiveMcp=${effectiveMcpTokens}（${mcpMeasurement.measuredServers}/${mcpMeasurement.enabledServers} 已实测，${mcpMeasurement.estimatedServers} 估算 @${contextTax.mcpTokensPerServerAssumption}），staticMcp=${mcpMeasurement.staticMcpTokens}，delta=${mcpMeasurement.deltaMcpTokens}，measuredStartup=${contextTax.measuredStartupTokens}`
            : `effectiveTotal=${effectiveTotalStartupTokens}, effectiveMcp=${effectiveMcpTokens} (${mcpMeasurement.measuredServers}/${mcpMeasurement.enabledServers} measured, ${mcpMeasurement.estimatedServers} est @${contextTax.mcpTokensPerServerAssumption}), staticMcp=${mcpMeasurement.staticMcpTokens}, delta=${mcpMeasurement.deltaMcpTokens}, measuredStartup=${contextTax.measuredStartupTokens}`,
          MAX_EVIDENCE_LEN,
        ),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: Math.max(0, effectiveTotalStartupTokens - warnBudget),
        estimatedOnDemandTokensSaved: 0,
      });
    } else {
      findings.push({
        id: shortHash(`RL-TAX-01:${severity}:${contextTax.totalEstimatedStartupTokens}`),
        ruleId: 'RL-TAX-01',
        pillar: meta.pillar,
        severity,
        title: i18n.title,
        message: clip(
          isZh
            ? `估算启动上下文为 ${contextTax.totalEstimatedStartupTokens} tokens（实测 ${contextTax.measuredStartupTokens} + MCP 估算 ${contextTax.estimatedMcpTokens}），超出 ${threshold}-token ${getSeverityLabel(severity, locale)}阈值（占 128k 的 ${contextTax.pctOf128k}%，占 200k 的 ${contextTax.pctOf200k}%）。`
            : `Estimated startup context is ${contextTax.totalEstimatedStartupTokens} tokens (measured ${contextTax.measuredStartupTokens} + estimated MCP ${contextTax.estimatedMcpTokens}), exceeding the ${threshold}-token ${severity} threshold (${contextTax.pctOf128k}% of 128k, ${contextTax.pctOf200k}% of 200k).`,
          MAX_MESSAGE_LEN,
        ),
        locations,
        evidence: clip(
          `measured=${contextTax.measuredStartupTokens}, estimatedMcp=${contextTax.estimatedMcpTokens} (${contextTax.enabledMcpCount} enabled @ ${contextTax.mcpTokensPerServerAssumption}/server)`,
          MAX_EVIDENCE_LEN,
        ),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: Math.max(0, contextTax.totalEstimatedStartupTokens - warnBudget),
        estimatedOnDemandTokensSaved: 0,
      });
    }
  }

  // RL-TAX-02: oversized always-loaded instruction file
  const sortedInstructions = [...inventory.instructions].sort(
    (a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path),
  );
  for (const file of sortedInstructions) {
    if (file.tier !== 'always-loaded') continue;
    const isError = file.tokens > 6000;
    const isWarn = file.tokens > 2500 || file.lines > 200;
    if (!isError && !isWarn) continue;

    const meta = RULE_METADATA['RL-TAX-02'];
    const i18n = getRuleI18n('RL-TAX-02', locale);
    const severity = isError ? 'error' : 'warn';
    const saved = Math.max(0, file.tokens - 1500);

    findings.push({
      id: shortHash(`RL-TAX-02:${file.path}`),
      ruleId: 'RL-TAX-02',
      pillar: meta.pillar,
      severity,
      title: i18n.title,
      message: clip(
        isZh
          ? `${file.path} 为常驻加载文件，共 ${file.lines} 行、消耗 ${file.tokens} tokens（阈值：警告 2500 tokens / 200 行，错误 6000 tokens）。`
          : `${file.path} is always loaded and uses ${file.tokens} tokens across ${file.lines} lines (threshold: 2500 tokens / 200 lines warn, 6000 tokens error).`,
        MAX_MESSAGE_LEN,
      ),
      locations: [{ path: file.path, line: 1, endLine: Math.max(1, file.lines) }],
      evidence: clip(`${file.tokens} tokens, ${file.lines} lines (${file.scope} ${file.agent})`, MAX_EVIDENCE_LEN),
      suggestion: i18n.remediationSummary,
      estimatedStartupTokensSaved: saved,
      estimatedOnDemandTokensSaved: 0,
    });
  }

  // RL-TAX-03: duplicated normalized paragraphs >= 120 chars across 2+ instruction files
  const paragraphGroups = new Map<string, { normalized: string; occurrences: ParagraphOccurrence[] }>();
  for (const file of sortedInstructions) {
    if (!file.content) continue;
    const scanned = scanMarkdown(file.content);
    const seenInFile = new Set<string>();
    for (const para of scanned.paragraphs) {
      const normalized = normalizeParagraph(para.text);
      if (normalized.length < MIN_DUPLICATE_PARAGRAPH_CHARS) continue;
      const hash = shortHash(normalized);
      if (seenInFile.has(hash)) continue;
      seenInFile.add(hash);

      let group = paragraphGroups.get(hash);
      if (!group) {
        group = { normalized, occurrences: [] };
        paragraphGroups.set(hash, group);
      }
      group.occurrences.push({
        file,
        startLine: para.startLine,
        endLine: para.endLine,
        rawPreview: para.text.replace(/\s+/g, ' ').trim(),
      });
    }
  }

  const dupHashes = Array.from(paragraphGroups.keys()).sort(cmpStr);
  for (const hash of dupHashes) {
    const group = paragraphGroups.get(hash)!;
    const distinctFiles = new Set(group.occurrences.map((o) => o.file.path));
    if (distinctFiles.size < 2) continue;

    const meta = RULE_METADATA['RL-TAX-03'];
    const i18n = getRuleI18n('RL-TAX-03', locale);
    const paraTokens = estimateTokens(group.normalized);
    const alwaysLoadedCount = group.occurrences.filter((o) => o.file.tier === 'always-loaded').length;
    const startupSaved = alwaysLoadedCount > 1 ? Math.max(0, paraTokens * (alwaysLoadedCount - 1)) : 0;
    const extraNonStartup = Math.max(0, distinctFiles.size - Math.max(1, alwaysLoadedCount));
    const onDemandSaved = Math.max(0, paraTokens * extraNonStartup);

    const locations = group.occurrences.map((o) => ({
      path: o.file.path,
      line: o.startLine,
      endLine: o.endLine,
    }));
    const preview = clip(redactText(group.occurrences[0].rawPreview), MAX_PREVIEW_LEN);
    const lineSummary = group.occurrences
      .map((o) => `${o.file.path}:${o.startLine}-${o.endLine}`)
      .join(', ');

    findings.push({
      id: shortHash(`RL-TAX-03:${hash}`),
      ruleId: 'RL-TAX-03',
      pillar: meta.pillar,
      severity: 'warn',
      title: i18n.title,
      message: clip(
        isZh
          ? `相同段落（约 ${paraTokens} tokens，哈希 ${hash}）出现在 ${distinctFiles.size} 个指令文件中：${lineSummary}。`
          : `Identical paragraph (~${paraTokens} tokens, hash ${hash}) appears in ${distinctFiles.size} instruction files: ${lineSummary}.`,
        MAX_MESSAGE_LEN,
      ),
      locations,
      evidence: clip(`[${hash}] ${preview}`, MAX_EVIDENCE_LEN),
      suggestion: i18n.remediationSummary,
      estimatedStartupTokensSaved: startupSaved,
      estimatedOnDemandTokensSaved: onDemandSaved,
    });
  }

  // RL-TAX-04: high enabled MCP count (>6 warn / >12 error)
  if (contextTax.enabledMcpCount > 6) {
    const meta = RULE_METADATA['RL-TAX-04'];
    const i18n = getRuleI18n('RL-TAX-04', locale);
    const severity = contextTax.enabledMcpCount > 12 ? 'error' : 'warn';
    const enabledPaths = Array.from(
      new Set(inventory.mcpServers.filter((m) => m.enabled).map((m) => m.sourceFile)),
    ).sort(cmpStr);
    const locations = enabledPaths.length > 0 ? enabledPaths.map((p) => ({ path: p })) : [{ path: '(mcp-config)' }];
    const saved = Math.max(0, (contextTax.enabledMcpCount - 6) * contextTax.mcpTokensPerServerAssumption);

    if (mcpMeasurement) {
      findings.push({
        id: shortHash(`RL-TAX-04:${severity}:${contextTax.enabledMcpCount}`),
        ruleId: 'RL-TAX-04',
        pillar: meta.pillar,
        severity,
        title: i18n.title,
        message: clip(
          isZh
            ? `已启用 ${contextTax.enabledMcpCount} 个 MCP 服务，带来约 ${effectiveMcpTokens} 生效 tokens（${mcpMeasurement.measuredServers}/${mcpMeasurement.enabledServers} 已实测，${mcpMeasurement.estimatedServers} 估算 @${contextTax.mcpTokensPerServerAssumption}；仍按启用数量判定）。支持延迟/按需加载工具的客户端冷启动开销更低。`
            : `${contextTax.enabledMcpCount} enabled MCP servers add ~${effectiveMcpTokens} effective tokens (${mcpMeasurement.measuredServers}/${mcpMeasurement.enabledServers} measured, ${mcpMeasurement.estimatedServers} estimated @${contextTax.mcpTokensPerServerAssumption}; still judged by count). Clients using lazy/deferred MCP tool loading incur lower cold-start tax.`,
          MAX_MESSAGE_LEN,
        ),
        locations,
        evidence: clip(
          `enabled=${contextTax.enabledMcpCount}, disabled=${contextTax.disabledMcpCount}, effectiveMcp=${effectiveMcpTokens}, staticMcp=${mcpMeasurement.staticMcpTokens}, measured=${mcpMeasurement.measuredServers}/${mcpMeasurement.enabledServers}`,
          MAX_EVIDENCE_LEN,
        ),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: saved,
        estimatedOnDemandTokensSaved: 0,
      });
    } else {
      findings.push({
        id: shortHash(`RL-TAX-04:${severity}:${contextTax.enabledMcpCount}`),
        ruleId: 'RL-TAX-04',
        pillar: meta.pillar,
        severity,
        title: i18n.title,
        message: clip(
          isZh
            ? `已启用 ${contextTax.enabledMcpCount} 个 MCP 服务，估算增加约 ${contextTax.estimatedMcpTokens} 启动 tokens（按 ${contextTax.mcpTokensPerServerAssumption}/服务）。支持延迟/按需加载工具的客户端冷启动开销更低。`
            : `${contextTax.enabledMcpCount} enabled MCP servers add ~${contextTax.estimatedMcpTokens} estimated startup tokens (@${contextTax.mcpTokensPerServerAssumption}/server). Clients using lazy/deferred MCP tool loading incur lower cold-start tax.`,
          MAX_MESSAGE_LEN,
        ),
        locations,
        evidence: clip(
          `enabled=${contextTax.enabledMcpCount}, disabled=${contextTax.disabledMcpCount}, estTokens=${contextTax.estimatedMcpTokens}`,
          MAX_EVIDENCE_LEN,
        ),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: saved,
        estimatedOnDemandTokensSaved: 0,
      });
    }
  }

  // RL-TAX-05: oversized skill description (>350 chars or >120 tokens, CJK-fair)
  const seenSkillDesc = new Set<string>();
  const sortedSkills = [...inventory.skills].sort(
    (a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path),
  );
  for (const skill of sortedSkills) {
    const key = skillRealpathKey(skill);
    if (seenSkillDesc.has(key)) continue;
    seenSkillDesc.add(key);

    if (skill.description.length > 350 || skill.metaTokens > 120) {
      const meta = RULE_METADATA['RL-TAX-05'];
      const i18n = getRuleI18n('RL-TAX-05', locale);
      const label = skill.name || skill.dirName;
      findings.push({
        id: shortHash(`RL-TAX-05:${skill.path}:${label}`),
        ruleId: 'RL-TAX-05',
        pillar: meta.pillar,
        severity: 'warn',
        title: i18n.title,
        message: clip(
          isZh
            ? `技能 "${label}" 的描述占用 ${skill.description.length} 字符 / ${skill.metaTokens} 启动元数据 tokens（上限：350 字符或 120 tokens）。`
            : `Skill "${label}" description uses ${skill.description.length} chars / ${skill.metaTokens} startup metadata tokens (limit: 350 chars or 120 tokens).`,
          MAX_MESSAGE_LEN,
        ),
        locations: [{ path: skill.path, line: 1 }],
        evidence: clip(redactText(skill.description.replace(/\s+/g, ' ').trim()), MAX_EVIDENCE_LEN),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: Math.max(0, skill.metaTokens - 60),
        estimatedOnDemandTokensSaved: 0,
      });
    }
  }

  return { contextTax, findings };
}
