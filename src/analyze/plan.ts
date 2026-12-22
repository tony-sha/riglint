import type { DietPlanItem, Finding, Severity } from '../types/index.js';

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildDietPlan(findings: readonly Finding[]): DietPlanItem[] {
  const actionable = findings.filter(
    (f) =>
      f.severity !== 'info' ||
      f.estimatedStartupTokensSaved > 0 ||
      f.estimatedOnDemandTokensSaved > 0,
  );

  const items = actionable.map((f) => {
    const targetPaths = Array.from(new Set(f.locations.map((l) => l.path))).sort(cmpStr);
    return {
      ruleId: f.ruleId,
      title: f.title,
      action: f.suggestion,
      startupTokensSaved: Math.max(0, f.estimatedStartupTokensSaved),
      onDemandTokensSaved: Math.max(0, f.estimatedOnDemandTokensSaved),
      severity: f.severity,
      targetPaths,
    };
  });

  items.sort((a, b) => {
    if (b.startupTokensSaved !== a.startupTokensSaved) {
      return b.startupTokensSaved - a.startupTokensSaved;
    }
    if (b.onDemandTokensSaved !== a.onDemandTokensSaved) {
      return b.onDemandTokensSaved - a.onDemandTokensSaved;
    }
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const ruleDiff = cmpStr(a.ruleId, b.ruleId);
    if (ruleDiff !== 0) return ruleDiff;
    return cmpStr(a.targetPaths[0] ?? '', b.targetPaths[0] ?? '');
  });

  return items.map((item, idx) => ({
    rank: idx + 1,
    ...item,
  }));
}
