import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { auditInventory } from '../src/analyze/index.js';
import { getPresetInventory } from '../src/presets/index.js';
import {
  formatPlaygroundMetrics,
  isReportScanIncomplete,
  markInventoryScanTruncated,
} from '../site/playground-state.js';

function cleanReport() {
  return auditInventory(getPresetInventory('clean-reference'), {
    lang: 'en',
    generatedAt: null,
    toolVersion: '0.1.1',
  });
}

describe('Playground incomplete scan branch', () => {
  it('marks the truncated Playground preset as a truncated scan', () => {
    const inventory = markInventoryScanTruncated(getPresetInventory('clean-reference'));
    expect(inventory.scanTruncated).toBe(true);
    const report = auditInventory(inventory, {
      lang: 'en',
      generatedAt: null,
      toolVersion: '0.1.1',
    });
    expect(report.scanMeta.scanTruncated).toBe(true);
    expect(report.score.lowerBound).toBe(true);
    expect(report.score.incomplete).toBe(true);
    expect(report.summary.uniqueSkillsLowerBound).toBe(true);
    expect(report.summary.uniqueSkillsIncomplete).toBe(true);
    expect(isReportScanIncomplete(report)).toBe(true);
  });

  it('detects each incomplete marker independently and ignores clean reports', () => {
    const base = cleanReport();
    expect(isReportScanIncomplete(base)).toBe(false);

    const cases = [
      { scanMeta: { ...base.scanMeta, scanTruncated: true } },
      { score: { ...base.score, lowerBound: true } },
      { score: { ...base.score, incomplete: true } },
      { summary: { ...base.summary, uniqueSkillsLowerBound: true } },
      { summary: { ...base.summary, uniqueSkillsIncomplete: true } },
    ];
    for (const patch of cases) {
      expect(isReportScanIncomplete({ ...base, ...patch })).toBe(true);
    }
  });

  it('formats EN and zh-CN score, grade, and unique-skill lower-bound copy', () => {
    const clean = cleanReport();
    expect(formatPlaygroundMetrics(clean, 'en')).toEqual({
      scanIncomplete: false,
      score: `${clean.score.total}/100`,
      grade: clean.score.grade,
      skills: `${clean.summary.uniqueSkills} unique / ${clean.summary.skills} total skills`,
    });

    const report = auditInventory(
      markInventoryScanTruncated(getPresetInventory('clean-reference')),
      { lang: 'en', generatedAt: null, toolVersion: '0.1.1' },
    );
    expect(formatPlaygroundMetrics(report, 'en')).toEqual({
      scanIncomplete: true,
      score: `${report.score.total}/100 (incomplete scan · lower bound)`,
      grade: `${report.score.grade} · INCOMPLETE`,
      skills: `${report.summary.uniqueSkills} unique (lower bound) / ${report.summary.skills} total skills`,
    });
    expect(formatPlaygroundMetrics(report, 'zh-CN')).toEqual({
      scanIncomplete: true,
      score: `${report.score.total}/100 (不完整扫描 · 下界)`,
      grade: `${report.score.grade} · 不完整`,
      skills: `${report.summary.uniqueSkills} 个独立技能（下界）/ ${report.summary.skills} 个总技能`,
    });
  });

  it('exposes a triggerable Playground preset chip and uses the shared helper', () => {
    const html = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
    expect(html).toContain('data-preset="truncated-scan"');
    const app = fs.readFileSync(new URL('../site/app.ts', import.meta.url), 'utf8');
    expect(app).toContain('formatPlaygroundMetrics');
    expect(app).toContain('getPlaygroundPresetInventory');
  });
});
