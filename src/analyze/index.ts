import { resolveAuditLocale } from '../i18n/index.js';
import type { AuditOptions, Finding, PillarId, ReportLocale, RigInventory, RigLintReport, Severity } from '../types/index.js';
import { analyzeCollisions } from './collisions.js';
import { analyzeContradictions } from './contradictions.js';
import { buildDietPlan } from './plan.js';
import { analyzeReferences } from './references.js';
import { computeScore } from './score.js';
import { analyzeSkillsAndDrift } from './skills-drift.js';
import { analyzeTax } from './tax.js';

export { analyzeTax, computeContextTax, DEFAULT_MAX_STARTUP_TOKENS_ERROR, DEFAULT_MAX_STARTUP_TOKENS_WARN, DEFAULT_MCP_TOKENS_PER_SERVER } from './tax.js';
export { analyzeCollisions, stripNegativeBoundaryClauses, DEFAULT_COLLISION_ERROR_THRESHOLD, DEFAULT_COLLISION_WARN_THRESHOLD } from './collisions.js';
export { analyzeContradictions } from './contradictions.js';
export { analyzeReferences } from './references.js';
export { analyzeSkillsAndDrift } from './skills-drift.js';
export { computeScore } from './score.js';
export { buildDietPlan } from './plan.js';
export {
  applyMcpMeasurements,
  mergeMcpMeasurementRecords,
  toMeasurementFailureCode,
  validateMcpMeasurementFile,
  validateMcpMeasurementRecords,
} from './measurements.js';

const MAX_MESSAGE_LEN = 320;
const MAX_EVIDENCE_LEN = 240;

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

const PILLAR_ORDER: Readonly<Record<PillarId, number>> = Object.freeze({
  'context-budget': 0,
  'trigger-clarity': 1,
  'rule-hygiene': 2,
  'sync-structure': 3,
});

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

function normalizeFinding(finding: Finding): Finding {
  const normalized: Finding = {
    ...finding,
    message: clip(finding.message, MAX_MESSAGE_LEN),
    estimatedStartupTokensSaved: Math.max(0, Math.round(finding.estimatedStartupTokensSaved)),
    estimatedOnDemandTokensSaved: Math.max(0, Math.round(finding.estimatedOnDemandTokensSaved)),
  };
  if (finding.evidence !== undefined) {
    normalized.evidence = clip(finding.evidence, MAX_EVIDENCE_LEN);
  }
  if (finding.aggregation !== undefined) {
    // Keep structured sample paths consistent with locations[].path (full
    // relative paths); display layers truncate long paths by width.
    normalized.aggregation = {
      total: finding.aggregation.total,
      samples: [...finding.aggregation.samples],
      omitted: finding.aggregation.omitted,
    };
  }
  return normalized;
}

function sortFindings(findings: Finding[]): Finding[] {
  return findings.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const pilDiff = PILLAR_ORDER[a.pillar] - PILLAR_ORDER[b.pillar];
    if (pilDiff !== 0) return pilDiff;
    const ruleDiff = cmpStr(a.ruleId, b.ruleId);
    if (ruleDiff !== 0) return ruleDiff;
    const pathDiff = cmpStr(a.locations[0]?.path ?? '', b.locations[0]?.path ?? '');
    if (pathDiff !== 0) return pathDiff;
    const lineDiff = (a.locations[0]?.line ?? 0) - (b.locations[0]?.line ?? 0);
    if (lineDiff !== 0) return lineDiff;
    return cmpStr(a.id, b.id);
  });
}

export function auditInventory(inventory: RigInventory, options?: AuditOptions): RigLintReport {
  const locale: ReportLocale = resolveAuditLocale(inventory, options?.lang);
  const taxResult = analyzeTax(inventory, options, locale);
  const collisionResult = analyzeCollisions(inventory, options, locale);
  const contradictionFindings = analyzeContradictions(inventory, locale);
  const referenceFindings = analyzeReferences(inventory, locale);
  const driftResult = analyzeSkillsAndDrift(inventory, locale);

  const otherFindings = [
    ...collisionResult.findings,
    ...contradictionFindings,
    ...referenceFindings,
    ...driftResult.findings,
  ];
  const findings = sortFindings(
    [...taxResult.findings, ...otherFindings].map(normalizeFinding),
  );

  const scanTruncated = inventory.scanTruncated === true;
  const score = computeScore(findings);
  if (scanTruncated) {
    score.lowerBound = true;
    score.incomplete = true;
  }
  if (options?.mcpMeasurements !== undefined) {
    const { mcpMeasurements: _ignored, ...staticOptions } = options;
    const staticTaxResult = analyzeTax(inventory, staticOptions, locale);
    const staticFindings = sortFindings(
      [...staticTaxResult.findings, ...otherFindings].map(normalizeFinding),
    );
    const staticScore = computeScore(staticFindings);
    score.staticTotal = staticScore.total;
    score.staticGrade = staticScore.grade;
  }
  const dietPlan = buildDietPlan(findings);

  const uniqueSkills = new Set(
    inventory.skills.map((s) => s.canonicalRealpathHash || `${s.scope}:${s.agent}:${s.skillDirPath}`),
  ).size;

  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const f of findings) {
    if (f.severity === 'error') errors += 1;
    else if (f.severity === 'warn') warnings += 1;
    else infos += 1;
  }

  return {
    schemaVersion: '1.0',
    toolVersion: options?.toolVersion ?? '0.1.1',
    generatedAt: options?.generatedAt ?? null,
    redacted: false,
    locale,
    mode: inventory.mode,
    summary: {
      instructionFiles: inventory.instructions.length,
      skills: inventory.skills.length,
      uniqueSkills,
      ...(scanTruncated
        ? { uniqueSkillsLowerBound: true, uniqueSkillsIncomplete: true }
        : {}),
      mcpServers: inventory.mcpServers.length,
      enabledMcpServers: taxResult.contextTax.enabledMcpCount,
      errors,
      warnings,
      infos,
    },
    score,
    contextTax: taxResult.contextTax,
    findings,
    collisions: collisionResult.collisions,
    driftMatrix: driftResult.driftMatrix,
    dietPlan,
    scanMeta: {
      scanTruncated,
      skippedSymlinkEscapes: inventory.skippedSymlinkEscapes,
      skippedTooLarge: [...inventory.skippedTooLarge].sort(cmpStr),
    },
  };
}
