import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditInventory } from '../src/analyze/index.js';
import { scanRig, scanSkillDir } from '../src/discover/index.js';
import {
  formatMarkdownReport,
  formatSarifReport,
  formatTerminalReport,
} from '../src/format/index.js';
import { createRiglintMcpRuntime } from '../src/mcp/index.js';
import { renderHtmlReport } from '../src/render/index.js';
import type { LocaleOption, RigInventory } from '../src/types/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeNoisySkillDir(): string {
  const dir = makeTempDir('riglint-signal-skill-');
  writeFile(
    dir,
    'SKILL.md',
    '---\nname: noisy\ndescription: Helps verify report signal.\n---\n\nSee [used](references/used.md).\n',
  );
  writeFile(dir, 'references/used.md', '# Used\n');
  writeFile(dir, 'references/targeted.md', '# Target named but not referenced\n');
  for (let i = 0; i < 12; i++) {
    writeFile(dir, `references/ordinary/unused-${String(i).padStart(2, '0')}.md`, '# Unused\n');
  }
  writeFile(dir, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
  writeFile(dir, 'references/node_modules/pkg/index.js', 'module.exports = 1;\n');
  writeFile(dir, 'references/build/asset.js', 'console.log(1);\n');
  writeFile(dir, 'references/dist/bundle.js', 'console.log(1);\n');
  writeFile(dir, 'scripts/build/out.js', 'console.log(1);\n');
  return dir;
}

describe('RL-SKL-03 report aggregation and artifact ignores', () => {
  it('aggregates multiple unreferenced files per skill, ignores artifact dirs, and keeps ordinary files', () => {
    const skillDir = makeNoisySkillDir();
    const inv = scanSkillDir(skillDir, { homeDir: makeTempDir('riglint-signal-home-') });
    expect(inv.skills).toHaveLength(1);
    const bundlePaths = inv.skills[0].bundleFiles.map((f) => f.relPath);
    expect(bundlePaths).toContain('references/ordinary/unused-00.md');
    expect(bundlePaths).toContain('references/targeted.md');
    expect(bundlePaths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(bundlePaths.some((p) => p.includes('/build/'))).toBe(false);
    expect(bundlePaths.some((p) => p.includes('/dist/'))).toBe(false);

    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const skl03 = report.findings.filter((f) => f.ruleId === 'RL-SKL-03');
    expect(skl03).toHaveLength(1);
    const finding = skl03[0];
    expect(finding.aggregation).toBeDefined();
    // 12 ordinary unused files + targeted.md; used.md is referenced and artifacts are ignored.
    expect(finding.aggregation!.total).toBe(13);
    expect(finding.aggregation!.samples).toHaveLength(5);
    expect(finding.aggregation!.omitted).toBe(8);
    expect(finding.aggregation!.samples.every((s) => s.startsWith('references/ordinary/'))).toBe(true);
    expect(finding.locations).toHaveLength(5);
    expect(finding.message).toContain('13 unreferenced bundled files');
    expect(finding.message).toContain('+8 more');
    expect(finding.evidence).toContain('unreferenced (13)');

    // Deterministic across repeated analysis.
    const again = auditInventory(inv, { lang: 'en', generatedAt: null });
    expect(again.findings.find((f) => f.ruleId === 'RL-SKL-03')!.id).toBe(finding.id);

    // JSON shape
    const parsed = JSON.parse(JSON.stringify(report)) as typeof report;
    const parsedFinding = parsed.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(parsedFinding.aggregation).toEqual(finding.aggregation);

    // Terminal / Markdown / HTML / SARIF consistency
    const terminal = formatTerminalReport(report, { lang: 'en', color: false, redact: false });
    expect(terminal).toContain('13 unreferenced bundled files');
    expect(terminal).not.toContain('unused-05.md');

    const markdown = formatMarkdownReport(report, { lang: 'en', redact: false });
    expect(markdown).toContain('13 files: references/ordinary/unused-00.md');
    expect(markdown).toContain('(+8 more)');
    expect(markdown).not.toContain('unused-05.md');

    const sarif = JSON.parse(formatSarifReport(report, { lang: 'en', redact: false })) as {
      runs: Array<{ results: Array<{ ruleId: string; properties?: { aggregation?: unknown } }> }>;
    };
    const sarifResult = sarif.runs[0].results.find((r) => r.ruleId === 'RL-SKL-03')!;
    expect(sarifResult.properties?.aggregation).toEqual(finding.aggregation);

    const html = renderHtmlReport(report, { lang: 'en', redact: false, generatedAt: null });
    expect(html).toContain('<details class="rl-aggregate-details">');
    expect(html).not.toContain('<details class="rl-aggregate-details" open');
    expect(html).toContain('<summary>Show 5 of 13 representative files</summary>');
    expect(html).toContain('+8 more omitted');
    expect(html).not.toContain('unused-05.md');
    expect((html.match(/data-finding-card="1"/g) ?? []).length).toBe(report.findings.length);
  });

  it('keeps single unreferenced files as a direct finding without aggregation', () => {
    const dir = makeTempDir('riglint-signal-single-');
    writeFile(dir, 'SKILL.md', '---\nname: single\ndescription: One orphan.\n---\n\nBody.\n');
    writeFile(dir, 'references/orphan.md', '# Orphan\n');
    const inv = scanSkillDir(dir, { homeDir: makeTempDir('riglint-signal-home-single-') });
    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const skl03 = report.findings.filter((f) => f.ruleId === 'RL-SKL-03');
    expect(skl03).toHaveLength(1);
    expect(skl03[0].aggregation).toBeUndefined();
    expect(skl03[0].evidence).toBe('unreferenced: references/orphan.md');
  });
});

function makeTruncatedProject(): string {
  const proj = makeTempDir('riglint-signal-trunc-');
  writeFile(proj, 'CLAUDE.md', '# Project\n\nKeep changes focused.\n');
  writeFile(
    proj,
    '.claude/skills/alpha/SKILL.md',
    '---\nname: alpha\ndescription: Alpha skill.\n---\n\nBody.\n',
  );
  writeFile(proj, '.claude/skills/alpha/references/one.md', '# One\n');
  writeFile(proj, '.claude/skills/alpha/references/two.md', '# Two\n');
  // Depth cap 6: a file at depth 7 sets scanTruncated without creating 2,000 files.
  writeFile(proj, 'a/b/c/d/e/f/g/leaf.txt', 'too deep');
  return proj;
}

function makeCleanProject(): string {
  const proj = makeTempDir('riglint-signal-clean-');
  writeFile(proj, 'CLAUDE.md', '# Project\n\nKeep changes focused.\n');
  writeFile(proj, 'package.json', JSON.stringify({ scripts: { test: 'vitest run' } }));
  writeFile(
    proj,
    '.claude/skills/clean/SKILL.md',
    '---\nname: clean\ndescription: Clean skill.\n---\n\nSee [guide](references/guide.md).\n',
  );
  writeFile(proj, '.claude/skills/clean/references/guide.md', '# Guide\n');
  return proj;
}

function parseMcpBody(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

describe('truncated scan lower-bound reporting', () => {
  it('marks score and unique skills as incomplete/lower bounds across formats and MCP (en + zh-CN)', () => {
    const proj = makeTruncatedProject();
    const home = makeTempDir('riglint-signal-trunc-home-');
    const inv = scanRig({ projectRoot: proj, includeGlobal: false, homeDir: home });
    expect(inv.scanTruncated).toBe(true);
    const runtime = createRiglintMcpRuntime({ outputDir: null, cwd: proj, homeDir: home });

    for (const lang of ['en', 'zh-CN'] as LocaleOption[]) {
      const report = auditInventory(inv, { lang, generatedAt: null });
      expect(report.scanMeta.scanTruncated).toBe(true);
      expect(report.score.lowerBound).toBe(true);
      expect(report.score.incomplete).toBe(true);
      expect(report.summary.uniqueSkillsLowerBound).toBe(true);
      expect(report.summary.uniqueSkillsIncomplete).toBe(true);
      const grade = report.score.grade;
      const total = report.score.total;

      const terminal = formatTerminalReport(report, { lang, color: false, redact: false });
      if (lang === 'en') {
        expect(terminal).toContain(`${total}/100 (${grade}) · incomplete scan · lower bound`);
        expect(terminal).toContain('lower bound; incomplete scan');
        expect(terminal).toContain('incomplete scan: scan truncated at safety cap');
      } else {
        expect(terminal).toContain(`${total}/100 (${grade}) · 不完整扫描 · 下界`);
        expect(terminal).toContain('下界；不完整扫描');
        expect(terminal).toContain('不完整扫描：扫描达到安全上限已截断');
      }

      const markdown = formatMarkdownReport(report, { lang, redact: false });
      if (lang === 'en') {
        expect(markdown).toContain('Incomplete scan — lower bound');
        expect(markdown).toContain('unique skills (lower bound; incomplete scan)');
        expect(markdown).toContain('**Incomplete scan:** scan truncated at safety cap');
      } else {
        expect(markdown).toContain('不完整扫描 · 下界');
        expect(markdown).toContain('个独立技能（下界；不完整扫描）');
        expect(markdown).toContain('**不完整扫描：** 扫描达到安全上限已截断');
      }

      const html = renderHtmlReport(report, { lang, redact: false, generatedAt: null });
      if (lang === 'en') {
        expect(html).toContain(`GRADE ${grade} · INCOMPLETE`);
        expect(html).toContain('incomplete scan — lower bound');
        expect(html).toContain('unique skills (lower bound; incomplete scan)');
        expect(html).toContain('incomplete scan: scan truncated at cap');
      } else {
        expect(html).toContain(`等级 ${grade} · 不完整`);
        expect(html).toContain('不完整扫描 · 下界');
        expect(html).toContain('个独立技能（下界；不完整扫描）');
        expect(html).toContain('不完整扫描：扫描达到上限已截断');
      }

      const json = JSON.parse(JSON.stringify(report)) as {
        score: { lowerBound?: boolean; incomplete?: boolean };
        summary: { uniqueSkillsLowerBound?: boolean; uniqueSkillsIncomplete?: boolean };
        scanMeta: { scanTruncated: boolean };
      };
      expect(json.score.lowerBound).toBe(true);
      expect(json.score.incomplete).toBe(true);
      expect(json.summary.uniqueSkillsLowerBound).toBe(true);
      expect(json.summary.uniqueSkillsIncomplete).toBe(true);
      expect(json.scanMeta.scanTruncated).toBe(true);

      const sarif = JSON.parse(formatSarifReport(report, { lang, redact: false })) as {
        runs: Array<{ properties: Record<string, unknown> }>;
      };
      expect(sarif.runs[0].properties.incompleteScan).toBe(true);
      expect(sarif.runs[0].properties.scoreLowerBound).toBe(true);
      expect(sarif.runs[0].properties.uniqueSkillsLowerBound).toBe(true);

      const auditRes = runtime.callTool('riglint_audit', {
        targetDir: proj,
        projectOnly: true,
        deterministic: true,
        lang,
      });
      expect(auditRes.isError).toBeFalsy();
      const auditBody = parseMcpBody(auditRes.content[0].text);
      expect(auditBody.incompleteScan).toBe(true);
      expect(auditBody.scoreLowerBound).toBe(true);
      expect(auditBody.scoreIncomplete).toBe(true);
      expect(auditBody.uniqueSkillsLowerBound).toBe(true);
      expect(auditBody.uniqueSkillsIncomplete).toBe(true);
      expect((auditBody.score as { lowerBound?: boolean }).lowerBound).toBe(true);
      expect((auditBody.summary as { uniqueSkillsLowerBound?: boolean }).uniqueSkillsLowerBound).toBe(true);

      const collisionsRes = runtime.callTool('riglint_skill_collisions', {
        targetDir: proj,
        projectOnly: true,
        lang,
      });
      expect(collisionsRes.isError).toBeFalsy();
      const collisionsBody = parseMcpBody(collisionsRes.content[0].text);
      expect(collisionsBody.incompleteScan).toBe(true);
      expect(collisionsBody.scoreLowerBound).toBe(true);
      expect(collisionsBody.uniqueSkillsLowerBound).toBe(true);

      const taxRes = runtime.callTool('riglint_context_tax', {
        targetDir: proj,
        projectOnly: true,
        lang,
      });
      expect(taxRes.isError).toBeFalsy();
      const taxBody = parseMcpBody(taxRes.content[0].text);
      expect(taxBody.incompleteScan).toBe(true);
      expect(taxBody.scoreLowerBound).toBe(true);
    }
  });

  it('does not add incomplete/lower-bound hints on complete scans', () => {
    const proj = makeCleanProject();
    const home = makeTempDir('riglint-signal-clean-home-');
    const inv = scanRig({ projectRoot: proj, includeGlobal: false, homeDir: home });
    expect(inv.scanTruncated).toBe(false);
    const runtime = createRiglintMcpRuntime({ outputDir: null, cwd: proj, homeDir: home });

    for (const lang of ['en', 'zh-CN'] as LocaleOption[]) {
      const report = auditInventory(inv, { lang, generatedAt: null });
      expect(report.scanMeta.scanTruncated).toBe(false);
      expect(report.score.lowerBound).toBeUndefined();
      expect(report.score.incomplete).toBeUndefined();
      expect(report.summary.uniqueSkillsLowerBound).toBeUndefined();
      expect(report.summary.uniqueSkillsIncomplete).toBeUndefined();

      const terminal = formatTerminalReport(report, { lang, color: false, redact: false });
      const markdown = formatMarkdownReport(report, { lang, redact: false });
      const html = renderHtmlReport(report, { lang, redact: false, generatedAt: null });
      const sarif = JSON.parse(formatSarifReport(report, { lang, redact: false })) as {
        runs: Array<{ properties: Record<string, unknown> }>;
      };
      const hintPattern = lang === 'en' ? /incomplete|lower bound/i : /不完整|下界/;
      expect(terminal).not.toMatch(hintPattern);
      expect(markdown).not.toMatch(hintPattern);
      expect(html).not.toMatch(hintPattern);
      expect(sarif.runs[0].properties.incompleteScan).toBeUndefined();
      expect(sarif.runs[0].properties.scoreLowerBound).toBeUndefined();
      expect(sarif.runs[0].properties.uniqueSkillsLowerBound).toBeUndefined();

      const auditRes = runtime.callTool('riglint_audit', {
        targetDir: proj,
        projectOnly: true,
        deterministic: true,
        lang,
      });
      const body = parseMcpBody(auditRes.content[0].text);
      expect(body.incompleteScan).toBeUndefined();
      expect(body.scoreLowerBound).toBeUndefined();
      expect(body.uniqueSkillsLowerBound).toBeUndefined();
    }
  });
});
