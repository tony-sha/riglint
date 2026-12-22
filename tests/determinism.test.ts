import { describe, expect, it } from 'vitest';
import {
  PRESET_NAMES,
  auditInventory,
  formatSarifReport,
  getPresetInventory,
  redactReport,
  renderCollisionsSvg,
  renderContextTaxSvg,
  renderHtmlReport,
  renderScoreGaugeSvg,
} from '../src/index.js';

describe('byte-for-byte determinism', () => {
  for (const preset of PRESET_NAMES) {
    it(`produces byte-identical JSON, SARIF, SVGs, and HTML for ${preset}`, () => {
      const runOnce = () => {
        const report = redactReport(
          auditInventory(getPresetInventory(preset), {
            generatedAt: null,
            toolVersion: '0.1.0',
          }),
        );
        return {
          json: JSON.stringify(report, null, 2),
          sarif: formatSarifReport(report, { redact: false }),
          scoreSvg: renderScoreGaugeSvg(report.score),
          taxSvg: renderContextTaxSvg(report.contextTax),
          collisionsSvg: renderCollisionsSvg(report.collisions),
          html: renderHtmlReport(report, { generatedAt: null, redact: false }),
        };
      };

      const a = runOnce();
      const b = runOnce();
      expect(a.json).toBe(b.json);
      expect(a.sarif).toBe(b.sarif);
      expect(a.scoreSvg).toBe(b.scoreSvg);
      expect(a.taxSvg).toBe(b.taxSvg);
      expect(a.collisionsSvg).toBe(b.collisionsSvg);
      expect(a.html).toBe(b.html);
    });
  }
});
