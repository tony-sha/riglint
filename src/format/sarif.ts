// SARIF 2.1.0 JSON formatter (browser-safe ES2022, deterministic rule ordering)

import { getRuleI18n, resolveReportLocale } from '../i18n/index.js';
import { RULE_METADATA } from '../types/index.js';
import type {
  Finding,
  FormatOptions,
  ReportLocale,
  RigLintReport,
  RuleId,
  Severity,
} from '../types/index.js';
import { redactReport, stripControlChars } from '../utils/index.js';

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

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const ruleCmp = cmpCodeUnit(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    return cmpCodeUnit(a.id, b.id);
  });
}

export function formatSarifReport(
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
  const sortedRuleIds = (Object.keys(RULE_METADATA) as RuleId[]).sort(cmpCodeUnit);
  const ruleIndexMap = new Map<RuleId, number>();
  const rules = sortedRuleIds.map((ruleId, idx) => {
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

  const orderedFindings = sortFindings(safeReport.findings);
  const maxFindings =
    options?.maxFindings !== undefined
      ? Math.max(0, options.maxFindings)
      : orderedFindings.length;
  const results = orderedFindings.slice(0, maxFindings).map((f) => {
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
      ruleIndex: ruleIndexMap.get(f.ruleId) ?? -1,
      level: mapSeverity(f.severity),
      message: { text: stripControlChars(f.message) },
      partialFingerprints: {
        riglintFindingId: f.id,
      },
      locations,
      properties,
    };
  });

  const scanIncomplete =
    safeReport.scanMeta.scanTruncated === true ||
    safeReport.score.lowerBound === true ||
    safeReport.score.incomplete === true;
  const uniqueIncomplete =
    scanIncomplete ||
    safeReport.summary.uniqueSkillsLowerBound === true ||
    safeReport.summary.uniqueSkillsIncomplete === true;
  const runProperties: Record<string, unknown> = {
    redacted: safeReport.redacted,
    mode: safeReport.mode,
    score: safeReport.score.total,
    grade: safeReport.score.grade,
  };
  if (scanIncomplete) {
    runProperties.incompleteScan = true;
    runProperties.scoreLowerBound = true;
    runProperties.scoreIncomplete = true;
  }
  if (uniqueIncomplete) {
    runProperties.uniqueSkillsLowerBound = true;
    runProperties.uniqueSkillsIncomplete = true;
  }
  if (safeReport.score.staticTotal !== undefined) {
    runProperties.staticScore = safeReport.score.staticTotal;
  }
  if (safeReport.score.staticGrade !== undefined) {
    runProperties.staticGrade = safeReport.score.staticGrade;
  }
  const measurement = safeReport.contextTax.mcpMeasurement;
  if (measurement !== undefined) {
    runProperties.contextTax = {
      effectiveTotalStartupTokens: measurement.effectiveTotalStartupTokens,
      staticTotalStartupTokens: measurement.staticTotalStartupTokens,
      effectiveMcpTokens: measurement.effectiveMcpTokens,
      staticMcpTokens: measurement.staticMcpTokens,
      deltaMcpTokens: measurement.deltaMcpTokens,
      deltaTotalStartupTokens: measurement.deltaTotalStartupTokens,
      coverage: measurement.coverage,
      measuredServers: measurement.measuredServers,
      enabledServers: measurement.enabledServers,
      estimatedServers: measurement.estimatedServers,
      probeFailedServers: measurement.probeFailedServers,
      unsupportedTransportServers: measurement.unsupportedTransportServers,
      effectivePctOf128k: measurement.effectivePctOf128k,
      effectivePctOf200k: measurement.effectivePctOf200k,
    };
  }

  const sarif = {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: 'riglint',
            version: stripControlChars(safeReport.toolVersion),
            informationUri: TOOL_INFO_URI,
            rules,
          },
        },
        results,
        properties: runProperties,
      },
    ],
  };

  return `${JSON.stringify(sarif, null, 2)}\n`;
}
