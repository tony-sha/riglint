// Pure Playground state helpers (no DOM, no generated bundle runtime import).

import type { RigInventory, RigLintReport } from './riglint.bundle.js';

export function markInventoryScanTruncated(inventory: RigInventory): RigInventory {
  return { ...inventory, scanTruncated: true };
}

export function isReportScanIncomplete(
  report: Pick<RigLintReport, 'scanMeta' | 'score' | 'summary'>,
): boolean {
  return (
    report.scanMeta.scanTruncated === true ||
    report.score.lowerBound === true ||
    report.score.incomplete === true ||
    report.summary.uniqueSkillsLowerBound === true ||
    report.summary.uniqueSkillsIncomplete === true
  );
}

export interface PlaygroundMetricCopy {
  scanIncomplete: boolean;
  score: string;
  grade: string;
  skills: string;
}

export function formatPlaygroundMetrics(
  report: Pick<RigLintReport, 'scanMeta' | 'score' | 'summary'>,
  locale: string,
): PlaygroundMetricCopy {
  const scanIncomplete = isReportScanIncomplete(report);
  const isZh = locale === 'zh-CN';
  const lowerBoundLabel = isZh ? '不完整扫描 · 下界' : 'incomplete scan · lower bound';
  return {
    scanIncomplete,
    score: scanIncomplete
      ? `${report.score.total}/100 (${lowerBoundLabel})`
      : `${report.score.total}/100`,
    grade: scanIncomplete
      ? `${report.score.grade} · ${isZh ? '不完整' : 'INCOMPLETE'}`
      : report.score.grade,
    skills: scanIncomplete
      ? isZh
        ? `${report.summary.uniqueSkills} 个独立技能（下界）/ ${report.summary.skills} 个总技能`
        : `${report.summary.uniqueSkills} unique (lower bound) / ${report.summary.skills} total skills`
      : `${report.summary.uniqueSkills} unique / ${report.summary.skills} total skills`,
  };
}
