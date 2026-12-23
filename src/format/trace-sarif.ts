// SARIF 2.1.0 formatter for dynamic runtime-trace reports (browser-safe).
//
// The driver exposes exactly 24 rules: the same 18 static RULE_METADATA rules
// in the existing ASCII order (ruleIndex 0..17), followed by the six runtime
// RULE_METADATA_RUNTIME rules RL-RUN-01..06 (ruleIndex 18..23). Results list
// static findings first (static ruleId/id order) and then dynamic findings in
// the §5.9 order (severity error>warn>info, ruleId, id).
//
// The input report is expected to already be redacted by redactTraceReport;
// this formatter never touches disk or Node APIs.

import { getRuleI18n, resolveReportLocale } from '../i18n/index.js';
import { getRuntimeRuleI18n } from '../i18n/runtime-rules.js';
import { RULE_METADATA } from '../types/index.js';
import { RULE_METADATA_RUNTIME } from '../types/runtime.js';
import type { RigLintTraceReport, RuntimeRuleId } from '../types/runtime.js';
import type { Finding, ReportLocale, RuleId, Severity } from '../types/index.js';
import { stripControlChars } from '../utils/index.js';

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const SARIF_VERSION = '2.1.0';
const TOOL_INFO_URI = 'https://github.com/tony-sha/riglint';

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mapSeverity(severity: Severity): 'error' | 'warning' | 'note' {
  if (severity === 'error') return 'error';
  if (severity === 'warn') return 'warning';
  return 'note';
}

function normalizeArtifactUri(rawPath: string): string {
  let uri = stripControlChars(rawPath).replace(/\\/g, '/').trim();
  while (uri.startsWith('./')) {
    uri = uri.slice(2);
  }
  return uri || '.';
}

interface SarifFindingLike {
  id: string;
  ruleId: string;
  pillar: Finding['pillar'];
  severity: Severity;
  title: string;
  message: string;
  locations: Finding['locations'];
  evidence?: string;
  suggestion: string;
  estimatedStartupTokensSaved: number;
  estimatedOnDemandTokensSaved: number;
  aggregation?: Finding['aggregation'];
}

function sortStaticFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const ruleCmp = cmpCodeUnit(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    return cmpCodeUnit(a.id, b.id);
  });
}

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warn: 1, info: 2 };

function sortRuntimeFindings(findings: SarifFindingLike[]): SarifFindingLike[] {
  return [...findings].sort((a, b) => {
    const sevCmp = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevCmp !== 0) return sevCmp;
    const ruleCmp = cmpCodeUnit(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    return cmpCodeUnit(a.id, b.id);
  });
}

function mapResult(f: SarifFindingLike, ruleIndex: number) {
  const locations = f.locations.map((loc) => {
    const physicalLocation: Record<string, unknown> = {
      artifactLocation: {
        uri: normalizeArtifactUri(loc.path),
      },
    };
    if (typeof loc.line === 'number' && Number.isInteger(loc.line) && loc.line >= 1) {
      const region: Record<string, number> = { startLine: loc.line };
      if (
        typeof loc.endLine === 'number' &&
        Number.isInteger(loc.endLine) &&
        loc.endLine >= loc.line
      ) {
        region.endLine = loc.endLine;
      }
      physicalLocation.region = region;
    }
    return { physicalLocation };
  });

  const properties: Record<string, unknown> = {
    pillar: f.pillar,
    title: stripControlChars(f.title),
    suggestion: stripControlChars(f.suggestion),
    estimatedStartupTokensSaved: f.estimatedStartupTokensSaved,
    estimatedOnDemandTokensSaved: f.estimatedOnDemandTokensSaved,
  };
  if (f.evidence !== undefined && f.evidence.length > 0) {
    properties.evidence = stripControlChars(f.evidence);
  }
  if (f.aggregation !== undefined) {
    properties.aggregation = {
      total: f.aggregation.total,
      samples: f.aggregation.samples.map(stripControlChars),
      omitted: f.aggregation.omitted,
    };
  }

  return {
    ruleId: f.ruleId,
    ruleIndex,
    level: mapSeverity(f.severity),
    message: { text: stripControlChars(f.message) },
    partialFingerprints: {
      riglintFindingId: f.id,
    },
    locations,
    properties,
  };
}

export function formatTraceSarifReport(report: RigLintTraceReport): string {
  const locale: ReportLocale = resolveReportLocale(
    undefined,
    report.baseline.locale ?? 'en',
  );

  // 18 static rules in the exact same ASCII order as formatSarifReport.
  const sortedStaticRuleIds = (Object.keys(RULE_METADATA) as RuleId[]).sort(cmpCodeUnit);
  // 6 runtime rules in RL-RUN-01..06 ASCII order.
  const sortedRuntimeRuleIds = (Object.keys(RULE_METADATA_RUNTIME) as RuntimeRuleId[]).sort(
    cmpCodeUnit,
  );

  const ruleIndexMap = new Map<string, number>();

  const staticRules = sortedStaticRuleIds.map((ruleId, idx) => {
    ruleIndexMap.set(ruleId, idx);
    const meta = RULE_METADATA[ruleId];
    const i18n = getRuleI18n(ruleId, locale);
    return {
      id: meta.id,
      name: meta.id.replace(/-/g, ''),
      shortDescription: { text: i18n.title },
      fullDescription: { text: i18n.shortDescription },
      help: { text: i18n.remediationSummary },
      defaultConfiguration: { level: mapSeverity(meta.defaultSeverity) },
      properties: {
        pillar: meta.pillar,
        tags: ['riglint', meta.pillar],
      },
    };
  });

  const runtimeRules = sortedRuntimeRuleIds.map((ruleId, idx) => {
    const ruleIndex = sortedStaticRuleIds.length + idx;
    ruleIndexMap.set(ruleId, ruleIndex);
    const meta = RULE_METADATA_RUNTIME[ruleId];
    const i18n = getRuntimeRuleI18n(ruleId, locale);
    return {
      id: meta.id,
      name: meta.id.replace(/-/g, ''),
      shortDescription: { text: i18n.title },
      fullDescription: { text: i18n.shortDescription },
      help: { text: i18n.suggestion },
      defaultConfiguration: { level: mapSeverity(meta.defaultSeverity) },
      properties: {
        pillar: meta.pillar,
        tags: ['riglint', 'runtime', meta.pillar],
      },
    };
  });

  const rules = [...staticRules, ...runtimeRules];

  const staticResults = sortStaticFindings(report.baseline.findings).map((f) =>
    mapResult(f, ruleIndexMap.get(f.ruleId) ?? -1),
  );

  const runtimeResults = sortRuntimeFindings(report.runtime.findings).map((f) =>
    mapResult(f, ruleIndexMap.get(f.ruleId) ?? -1),
  );

  const results = [...staticResults, ...runtimeResults];
  const baselineIncomplete =
    report.baseline.scanMeta.scanTruncated === true ||
    report.baseline.score.lowerBound === true ||
    report.baseline.score.incomplete === true ||
    report.baseline.summary.uniqueSkillsLowerBound === true ||
    report.baseline.summary.uniqueSkillsIncomplete === true;

  const sarif = {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: 'riglint',
            version: stripControlChars(report.toolVersion),
            informationUri: TOOL_INFO_URI,
            rules,
          },
        },
        results,
        properties: {
          redacted: report.redacted,
          mode: report.baseline.mode,
          score: report.baseline.score.total,
          grade: report.baseline.score.grade,
          ...(baselineIncomplete
            ? {
                incompleteScan: true,
                scoreLowerBound: true,
                scoreIncomplete: true,
                uniqueSkillsLowerBound: true,
                uniqueSkillsIncomplete: true,
              }
            : {}),
          trace: {
            baselineStatus: report.runtime.traceMeta.baselineStatus,
            totalSessions: report.runtime.traceMeta.totalSessions,
            acceptedEvents: report.runtime.traceMeta.acceptedEvents,
            droppedEvents: report.runtime.droppedEvents.total,
            dynamicFindings: report.runtime.findings.length,
          },
        },
      },
    ],
  };

  return `${JSON.stringify(sarif, null, 2)}\n`;
}
