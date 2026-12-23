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
import { truncateDisplayPath } from '../src/utils/index.js';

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
    expect(bundlePaths).toContain('references/build/asset.js');
    expect(bundlePaths).toContain('references/dist/bundle.js');
    expect(bundlePaths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(bundlePaths.some((p) => p.startsWith('scripts/build/'))).toBe(false);

    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const skl03 = report.findings.filter((f) => f.ruleId === 'RL-SKL-03');
    expect(skl03).toHaveLength(1);
    const finding = skl03[0];
    expect(finding.aggregation).toBeDefined();
    // 12 ordinary unused files + targeted.md + legal docs under references/build
    // and references/dist; used.md is referenced and dependency/script artifacts
    // are ignored.
    expect(finding.aggregation!.total).toBe(15);
    expect(finding.aggregation!.samples).toEqual([
      'references/build/asset.js',
      'references/dist/bundle.js',
      'references/ordinary/unused-00.md',
      'references/ordinary/unused-01.md',
      'references/ordinary/unused-02.md',
    ]);
    expect(finding.aggregation!.samples).toHaveLength(5);
    expect(finding.aggregation!.omitted).toBe(10);
    expect(finding.locations.map((loc) => loc.path)).toEqual(finding.aggregation!.samples);
    expect(finding.message).toContain('15 unreferenced bundled files');
    expect(finding.message).toContain('+10 more');
    expect(finding.evidence).toContain('unreferenced (15)');

    // Deterministic across repeated analysis.
    const again = auditInventory(inv, { lang: 'en', generatedAt: null });
    expect(again.findings.find((f) => f.ruleId === 'RL-SKL-03')!.id).toBe(finding.id);

    // JSON shape
    const parsed = JSON.parse(JSON.stringify(report)) as typeof report;
    const parsedFinding = parsed.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(parsedFinding.aggregation).toEqual(finding.aggregation);

    // Terminal / Markdown / HTML / SARIF consistency
    const terminal = formatTerminalReport(report, { lang: 'en', color: false, redact: false });
    expect(terminal).toContain('15 unreferenced bundled files');
    expect(terminal).toContain('5 representative paths listed');
    expect((terminal.match(/^       - /gm) ?? []).length).toBe(5);
    for (const sample of finding.aggregation!.samples) {
      expect(terminal).toContain(truncateDisplayPath(sample));
    }
    expect(terminal).not.toContain('unused-05.md');

    const verboseTerminal = formatTerminalReport(report, {
      lang: 'en',
      color: false,
      redact: false,
      verbose: true,
    });
    expect(verboseTerminal).toContain('5 representative paths listed');
    expect((verboseTerminal.match(/^       - /gm) ?? []).length).toBe(5);
    for (const sample of finding.aggregation!.samples) {
      expect(verboseTerminal).toContain(truncateDisplayPath(sample));
    }

    const markdown = formatMarkdownReport(report, { lang: 'en', redact: false });
    expect(markdown).toContain(
      '15 files: references/build/asset.js, references/dist/bundle.js, references/ordinary/unused-00.md, references/ordinary/unused-01.md, references/ordinary/unused-02.md (+10 more)',
    );
    expect(markdown).not.toContain('unused-05.md');

    const sarif = JSON.parse(formatSarifReport(report, { lang: 'en', redact: false })) as {
      runs: Array<{ results: Array<{ ruleId: string; properties?: { aggregation?: unknown } }> }>;
    };
    const sarifResult = sarif.runs[0].results.find((r) => r.ruleId === 'RL-SKL-03')!;
    expect(sarifResult.properties?.aggregation).toEqual(finding.aggregation);

    const html = renderHtmlReport(report, { lang: 'en', redact: false, generatedAt: null });
    expect(html).toContain('<details class="rl-aggregate-details">');
    expect(html).not.toContain('<details class="rl-aggregate-details" open');
    expect(html).toContain('<summary>Show 5 of 15 representative files</summary>');
    expect(html).toContain('+10 more omitted');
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
    expect(skl03[0].message).toContain('1 unreferenced bundled file');
    expect(skl03[0].evidence).toBe('unreferenced (1)');
  });

  it('keeps legal documentation directories inside skill references and omits no samples at 2-5 files', () => {
    const dir = makeTempDir('riglint-signal-docs-');
    writeFile(dir, 'SKILL.md', '---\nname: docs-boundary\ndescription: Docs in references.\n---\n\nBody.\n');
    writeFile(dir, 'references/build/guide.md', '# Build guide\n');
    writeFile(dir, 'references/dist/guide.md', '# Dist guide\n');
    writeFile(dir, 'references/target/guide.md', '# Target guide\n');
    const inv = scanSkillDir(dir, { homeDir: makeTempDir('riglint-signal-home-docs-') });
    expect(
      inv.skills[0].bundleFiles.map((f) => f.relPath).filter((rel) => rel.startsWith('references/')),
    ).toEqual([
      'references/build/guide.md',
      'references/dist/guide.md',
      'references/target/guide.md',
    ]);
    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(finding.aggregation).toEqual({
      total: 3,
      samples: [
        'references/build/guide.md',
        'references/dist/guide.md',
        'references/target/guide.md',
      ],
      omitted: 0,
    });
    expect(finding.locations.map((loc) => loc.path)).toEqual(finding.aggregation!.samples);
    expect(finding.message).not.toContain('more');
    expect(finding.evidence).toBe('unreferenced (3)');

    const markdown = formatMarkdownReport(report, { lang: 'en', redact: false });
    expect(markdown).toContain(
      '3 files: references/build/guide.md, references/dist/guide.md, references/target/guide.md |',
    );
    expect(markdown).not.toContain('(+0 more)');

    const html = renderHtmlReport(report, { lang: 'en', redact: false, generatedAt: null });
    expect(html).toContain('<summary>Show 3 of 3 representative files</summary>');
    expect(html).not.toContain('class="rl-aggregate-omitted"');
    expect(html).not.toContain('+0 more omitted');
  });

  it('counts a lone references/build/guide.md as a direct unreferenced finding', () => {
    const dir = makeTempDir('riglint-signal-docs-single-');
    writeFile(dir, 'SKILL.md', '---\nname: docs-single\ndescription: Build guide.\n---\n\nBody.\n');
    writeFile(dir, 'references/build/guide.md', '# Build guide\n');
    const inv = scanSkillDir(dir, { homeDir: makeTempDir('riglint-signal-home-docs-single-') });
    expect(
      inv.skills[0].bundleFiles.map((f) => f.relPath).filter((rel) => rel.startsWith('references/')),
    ).toEqual(['references/build/guide.md']);
    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(finding.aggregation).toBeUndefined();
    expect(finding.locations).toEqual([{ path: 'references/build/guide.md' }]);
    expect(finding.message).toContain('1 unreferenced bundled file');
    expect(finding.evidence).toBe('unreferenced (1)');
  });

  it('uses complete zh-CN aggregation copy including omitted counts', () => {
    const dir = makeTempDir('riglint-signal-zh-');
    writeFile(dir, 'SKILL.md', '---\nname: zh-noisy\ndescription: 中文聚合.\n---\n\n正文。\n');
    for (let i = 0; i < 6; i++) {
      writeFile(dir, `references/unused-${i}.md`, '# 未引用\n');
    }
    const inv = scanSkillDir(dir, { homeDir: makeTempDir('riglint-signal-home-zh-') });
    const report = auditInventory(inv, { lang: 'zh-CN', generatedAt: null });
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(finding.aggregation).toEqual({
      total: 6,
      samples: [
        'references/unused-0.md',
        'references/unused-1.md',
        'references/unused-2.md',
        'references/unused-3.md',
        'references/unused-4.md',
      ],
      omitted: 1,
    });
    expect(finding.message).toBe(
      '技能 "zh-noisy" 有 6 个未在 SKILL.md 中引用的附属文件（列出 5 个代表路径，另有 1 个未展示）。',
    );
    expect(finding.evidence).toBe('unreferenced (6); +1 more');

    const markdown = formatMarkdownReport(report, { lang: 'zh-CN', redact: false });
    expect(markdown).toContain(
      '6 个文件：references/unused-0.md、references/unused-1.md、references/unused-2.md、references/unused-3.md、references/unused-4.md（另有 1 个）',
    );
    const html = renderHtmlReport(report, { lang: 'zh-CN', redact: false, generatedAt: null });
    expect(html).toContain('<summary>查看 6 个文件中的 5 个代表项</summary>');
    expect(html).toContain('另有 1 个未展示');

    const terminalZh = formatTerminalReport(report, { lang: 'zh-CN', color: false, redact: false });
    expect(terminalZh).toContain('列出 5 个代表路径');
    expect((terminalZh.match(/^       - /gm) ?? []).length).toBe(5);
    for (const sample of finding.aggregation!.samples) {
      expect(terminalZh).toContain(truncateDisplayPath(sample));
    }
  });

  it('orders multiple aggregated findings deterministically across skills', () => {
    const proj = makeTempDir('riglint-signal-order-');
    writeFile(proj, 'CLAUDE.md', '# Project\n');
    for (const name of ['zeta', 'alpha']) {
      writeFile(
        proj,
        `.claude/skills/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${name} skill.\n---\n\nBody.\n`,
      );
      for (let i = 0; i < 6; i++) {
        writeFile(proj, `.claude/skills/${name}/references/ref-${i}.md`, '# Unused\n');
      }
    }
    const inv = scanRig({
      projectRoot: proj,
      includeGlobal: false,
      homeDir: makeTempDir('riglint-signal-home-order-'),
    });
    const first = auditInventory(inv, { lang: 'en', generatedAt: null }).findings.filter(
      (f) => f.ruleId === 'RL-SKL-03',
    );
    const second = auditInventory(inv, { lang: 'en', generatedAt: null }).findings.filter(
      (f) => f.ruleId === 'RL-SKL-03',
    );
    expect(first).toHaveLength(2);
    expect(first.map((f) => f.id)).toEqual(second.map((f) => f.id));
    expect(first.map((f) => f.aggregation?.samples[0])).toEqual([
      '.claude/skills/alpha/references/ref-0.md',
      '.claude/skills/zeta/references/ref-0.md',
    ]);
    for (const finding of first) {
      expect(finding.locations.map((loc) => loc.path)).toEqual(finding.aggregation!.samples);
    }
  });

  it('keeps long structured paths full and truncates only display layers', () => {
    const dir = makeTempDir('riglint-signal-long-');
    writeFile(dir, 'SKILL.md', '---\nname: long-path\ndescription: Long paths.\n---\n\nBody.\n');
    for (let i = 0; i < 6; i++) {
      writeFile(
        dir,
        `references/ordinary/a-${'segment-'.repeat(12)}${i}.md`,
        '# Long\n',
      );
    }
    const inv = scanSkillDir(dir, { homeDir: makeTempDir('riglint-signal-home-long-') });
    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    const longPath = finding.aggregation!.samples[0];
    expect(longPath.length).toBeGreaterThan(96);
    expect(finding.locations.map((loc) => loc.path)).toEqual(finding.aggregation!.samples);
    expect(finding.message).not.toContain('references/');
    expect(finding.evidence).not.toContain('references/');

    const truncated = truncateDisplayPath(longPath);
    expect(truncated).toContain('…');
    expect(truncated.length).toBeLessThanOrEqual(96);

    const terminal = formatTerminalReport(report, { lang: 'en', color: false, redact: false });
    expect(terminal).toContain(truncated);
    expect(terminal).not.toContain(longPath);

    const markdown = formatMarkdownReport(report, { lang: 'en', redact: false });
    expect(markdown).toContain(truncated);
    expect(markdown).not.toContain(longPath);

    const html = renderHtmlReport(report, { lang: 'en', redact: false, generatedAt: null });
    expect(html).toContain(`<code class="rl-path-chip">${truncated}</code>`);
    expect(html).not.toContain(`<code class="rl-path-chip">${longPath}</code>`);
    expect(html).toMatch(/data-search="[^"]*…[^"]*"/);
    expect(html).not.toMatch(new RegExp(`data-search="[^"]*${longPath}`));
    // Full paths remain in structured JSON embedded for the client.
    expect(html).toContain(longPath);
  });

  it('escapes pipes and backslashes in aggregated Markdown table cells', () => {
    const dir = makeTempDir('riglint-signal-escape-');
    writeFile(dir, 'SKILL.md', '---\nname: escape\ndescription: Escaping.\n---\n\nBody.\n');
    writeFile(dir, 'references/pipe|name.md', '# Pipe\n');
    writeFile(dir, 'references/back\\slash.md', '# Backslash\n');
    const inv = scanSkillDir(dir, { homeDir: makeTempDir('riglint-signal-home-escape-') });
    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(finding.aggregation!.samples).toEqual([
      'references/back\\slash.md',
      'references/pipe|name.md',
    ]);
    const markdown = formatMarkdownReport(report, { lang: 'en', redact: false });
    expect(markdown).toContain('references/back\\\\slash.md');
    expect(markdown).toContain('references/pipe\\|name.md');
    expect(markdown).not.toContain('references/back\\slash.md');
    expect(markdown).not.toContain('references/pipe|name.md');
  });

  it('keeps single >240-char paths structured and truncates only display layers', () => {
    const dir = makeTempDir('riglint-signal-single-long-');
    writeFile(dir, 'SKILL.md', '---\nname: single-long\ndescription: Long single path.\n---\n\nBody.\n');
    const relPath = `references/${'a'.repeat(90)}/${'b'.repeat(90)}/${'c'.repeat(60)}.md`;
    expect(relPath.length).toBeGreaterThan(240);
    writeFile(dir, relPath, '# Long\n');
    const inv = scanSkillDir(dir, { homeDir: makeTempDir('riglint-signal-home-single-long-') });
    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    const finding = report.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(finding.aggregation).toBeUndefined();
    expect(finding.locations).toEqual([{ path: relPath }]);
    expect(finding.message).not.toContain(relPath);
    expect(finding.message).not.toContain('references/');
    expect(finding.message.endsWith('…')).toBe(false);
    expect(finding.evidence).toBe('unreferenced (1)');

    const parsed = JSON.parse(JSON.stringify(report)) as typeof report;
    const parsedFinding = parsed.findings.find((f) => f.ruleId === 'RL-SKL-03')!;
    expect(parsedFinding.locations).toEqual([{ path: relPath }]);

    const zhFinding = auditInventory(inv, { lang: 'zh-CN', generatedAt: null }).findings.find(
      (f) => f.ruleId === 'RL-SKL-03',
    )!;
    expect(zhFinding.message).toContain('1 个未在 SKILL.md 中引用的附属文件');
    expect(zhFinding.message).not.toContain(relPath);
    expect(zhFinding.evidence).toBe('unreferenced (1)');

    const truncated = truncateDisplayPath(relPath);
    expect(truncated).toContain('…');
    expect(truncated.length).toBeLessThanOrEqual(96);

    const terminal = formatTerminalReport(report, { lang: 'en', color: false, redact: false });
    expect(terminal).toContain(truncated);
    expect(terminal).not.toContain(relPath);
    const verboseTerminal = formatTerminalReport(report, {
      lang: 'en',
      color: false,
      redact: false,
      verbose: true,
    });
    expect(verboseTerminal).toContain(truncated);
    expect(verboseTerminal).not.toContain(relPath);
    expect(verboseTerminal).toContain('unreferenced (1)');

    const markdown = formatMarkdownReport(report, { lang: 'en', redact: false });
    expect(markdown).toContain(truncated);
    expect(markdown).not.toContain(relPath);

    const html = renderHtmlReport(report, { lang: 'en', redact: false, generatedAt: null });
    expect(html).toContain(`<code class="rl-path-chip">${truncated}</code>`);
    expect(html).not.toContain(`<code class="rl-path-chip">${relPath}</code>`);
    // Full path remains in structured JSON embedded for the client.
    expect(html).toContain(relPath);
  });

  it('omits leading slashes when skillDirPath is empty for single and aggregated findings', () => {
    const singleDir = makeTempDir('riglint-signal-empty-dir-single-');
    writeFile(singleDir, 'SKILL.md', '---\nname: empty-single\ndescription: Empty dir.\n---\n\nBody.\n');
    writeFile(singleDir, 'references/orphan.md', '# Orphan\n');
    const singleScan = scanSkillDir(singleDir, {
      homeDir: makeTempDir('riglint-signal-home-empty-single-'),
    });
    const singleInv = {
      ...singleScan,
      skills: singleScan.skills.map((skill) => ({ ...skill, skillDirPath: '' })),
    };
    const singleFinding = auditInventory(singleInv, { lang: 'en', generatedAt: null }).findings.find(
      (f) => f.ruleId === 'RL-SKL-03',
    )!;
    expect(singleFinding.locations).toEqual([{ path: 'references/orphan.md' }]);
    expect(singleFinding.locations.every((loc) => !loc.path.startsWith('/'))).toBe(true);

    const multiDir = makeTempDir('riglint-signal-empty-dir-multi-');
    writeFile(multiDir, 'SKILL.md', '---\nname: empty-multi\ndescription: Empty dir.\n---\n\nBody.\n');
    writeFile(multiDir, 'references/a.md', '# A\n');
    writeFile(multiDir, 'references/b.md', '# B\n');
    const multiScan = scanSkillDir(multiDir, {
      homeDir: makeTempDir('riglint-signal-home-empty-multi-'),
    });
    const multiInv = {
      ...multiScan,
      skills: multiScan.skills.map((skill) => ({ ...skill, skillDirPath: '' })),
    };
    const multiFinding = auditInventory(multiInv, { lang: 'en', generatedAt: null }).findings.find(
      (f) => f.ruleId === 'RL-SKL-03',
    )!;
    expect(multiFinding.aggregation!.samples).toEqual(['references/a.md', 'references/b.md']);
    expect(multiFinding.locations.map((loc) => loc.path)).toEqual([
      'references/a.md',
      'references/b.md',
    ]);
    expect(multiFinding.aggregation!.samples.every((sample) => !sample.startsWith('/'))).toBe(true);
    expect(multiFinding.locations.every((loc) => !loc.path.startsWith('/'))).toBe(true);
  });

  it('retains project docs/build and docs/dist references without RL-REF-01 false positives', () => {
    const proj = makeTempDir('riglint-signal-project-docs-');
    writeFile(
      proj,
      'CLAUDE.md',
      [
        '# Project',
        '',
        'See [build guide](docs/build/guide.md) and `docs/dist/guide.md`.',
        'Ignored artifact link: [nested build](packages/lib/build/doc.md).',
        '',
      ].join('\n'),
    );
    writeFile(proj, 'docs/build/guide.md', '# Build guide\n');
    writeFile(proj, 'docs/dist/guide.md', '# Dist guide\n');
    writeFile(proj, 'references/build/ref.md', '# Ref build\n');
    writeFile(proj, 'packages/lib/build/doc.md', '# Ignored artifact\n');
    writeFile(proj, 'apps/web/node_modules/pkg/index.js', 'export {};\n');
    const inv = scanRig({
      projectRoot: proj,
      includeGlobal: false,
      homeDir: makeTempDir('riglint-signal-home-project-docs-'),
    });
    expect(inv.existingRelPaths).toContain('docs/build/guide.md');
    expect(inv.existingRelPaths).toContain('docs/dist/guide.md');
    expect(inv.existingRelPaths).toContain('references/build/ref.md');
    expect(inv.existingRelPaths).not.toContain('packages/lib/build/doc.md');
    expect(inv.existingRelPaths.some((p) => p.includes('node_modules'))).toBe(false);
    const report = auditInventory(inv, { lang: 'en', generatedAt: null });
    expect(report.findings.filter((f) => f.ruleId === 'RL-REF-01')).toEqual([]);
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
