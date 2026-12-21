import type { Finding, PillarId, RuleId, ScoreBreakdown } from '../types/index.js';

const PILLAR_MAX = 25;

// Frozen per-rule caps from design-v2 §3.4 (all info findings incur 0 penalty)
const RULE_CAPS: Readonly<Record<RuleId, number>> = Object.freeze({
  'RL-TAX-01': 14,
  'RL-TAX-02': 10,
  'RL-TAX-03': 6,
  'RL-TAX-04': 8,
  'RL-TAX-05': 5,
  'RL-COL-01': 18,
  'RL-COL-02': 9,
  'RL-COL-03': 0,
  'RL-CON-01': 20,
  'RL-REF-01': 12,
  'RL-REF-02': 9,
  'RL-SKL-01': 16,
  'RL-SKL-02': 9,
  'RL-SKL-03': 0,
  'RL-SKL-04': 0,
  'RL-DRF-01': 12,
  'RL-DRF-02': 0,
  'RL-DRF-03': 9,
});

const RULE_PILLAR: Readonly<Record<RuleId, PillarId>> = Object.freeze({
  'RL-TAX-01': 'context-budget',
  'RL-TAX-02': 'context-budget',
  'RL-TAX-03': 'context-budget',
  'RL-TAX-04': 'context-budget',
  'RL-TAX-05': 'context-budget',
  'RL-COL-01': 'trigger-clarity',
  'RL-COL-02': 'trigger-clarity',
  'RL-COL-03': 'trigger-clarity',
  'RL-CON-01': 'rule-hygiene',
  'RL-REF-01': 'rule-hygiene',
  'RL-REF-02': 'rule-hygiene',
  'RL-SKL-01': 'sync-structure',
  'RL-SKL-02': 'sync-structure',
  'RL-SKL-03': 'sync-structure',
  'RL-SKL-04': 'sync-structure',
  'RL-DRF-01': 'sync-structure',
  'RL-DRF-02': 'sync-structure',
  'RL-DRF-03': 'sync-structure',
});

function penaltyForFinding(finding: Finding): number {
  if (finding.severity === 'info') return 0;

  switch (finding.ruleId) {
    case 'RL-TAX-01':
      return finding.severity === 'error' ? 14 : 6;
    case 'RL-TAX-02':
      return finding.severity === 'error' ? 8 : 4;
    case 'RL-TAX-03':
      return 3;
    case 'RL-TAX-04':
      return finding.severity === 'error' ? 8 : 4;
    case 'RL-TAX-05':
      return 1;
    case 'RL-COL-01':
      return finding.severity === 'error' ? 9 : 5;
    case 'RL-COL-02':
      return 3;
    case 'RL-COL-03':
      return 0;
    case 'RL-CON-01':
      return finding.severity === 'error' ? 8 : 0;
    case 'RL-REF-01':
      return 2;
    case 'RL-REF-02':
      return 3;
    case 'RL-SKL-01':
      return 8;
    case 'RL-SKL-02':
      return 3;
    case 'RL-SKL-03':
      return 0;
    case 'RL-SKL-04':
      return 0;
    case 'RL-DRF-01':
      return 4;
    case 'RL-DRF-02':
      return 0;
    case 'RL-DRF-03':
      return 3;
  }
}

function gradeForScore(total: number): ScoreBreakdown['grade'] {
  if (total >= 90) return 'A';
  if (total >= 75) return 'B';
  if (total >= 60) return 'C';
  if (total >= 40) return 'D';
  return 'F';
}

export function computeScore(findings: readonly Finding[]): ScoreBreakdown {
  const perRuleRaw = new Map<RuleId, number>();
  for (const finding of findings) {
    const pen = penaltyForFinding(finding);
    if (pen <= 0) continue;
    perRuleRaw.set(finding.ruleId, (perRuleRaw.get(finding.ruleId) ?? 0) + pen);
  }

  const pillarDeductions: Record<PillarId, number> = {
    'context-budget': 0,
    'trigger-clarity': 0,
    'rule-hygiene': 0,
    'sync-structure': 0,
  };

  for (const [ruleId, raw] of perRuleRaw.entries()) {
    const capped = Math.min(raw, RULE_CAPS[ruleId]);
    pillarDeductions[RULE_PILLAR[ruleId]] += capped;
  }

  const makePillar = (id: PillarId): { score: number; max: 25; deductions: number } => {
    const deductions = pillarDeductions[id];
    const score = Math.max(0, PILLAR_MAX - deductions);
    return { score, max: 25, deductions };
  };

  const pillars: ScoreBreakdown['pillars'] = {
    'context-budget': makePillar('context-budget'),
    'trigger-clarity': makePillar('trigger-clarity'),
    'rule-hygiene': makePillar('rule-hygiene'),
    'sync-structure': makePillar('sync-structure'),
  };

  const total =
    pillars['context-budget'].score +
    pillars['trigger-clarity'].score +
    pillars['rule-hygiene'].score +
    pillars['sync-structure'].score;

  return {
    total,
    grade: gradeForScore(total),
    pillars,
  };
}
