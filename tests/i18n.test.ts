import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/commands.js';
import { createRiglintMcpRuntime } from '../src/mcp/index.js';
import { registerRiglintExtension, type PiCommandDefinition, type PiExtensionAPI, type PiToolDefinition } from '../src/pi/index.js';
import {
  PRESET_NAMES,
  REPORT_INLINE_SCRIPT,
  REPORT_SCRIPT_CSP_HASH,
  auditInventory,
  detectInventoryLocale,
  detectLocaleFromTexts,
  formatMarkdownReport,
  formatSarifReport,
  formatTerminalReport,
  getPresetInventory,
  normalizeLocaleOption,
  redactReport,
  renderCollisionsSvg,
  renderContextTaxSvg,
  renderHtmlReport,
  renderScoreGaugeSvg,
  stringDisplayWidth,
  truncateDisplayWidth,
} from '../src/index.js';
import type { RigInventory, RigLintReport } from '../src/types/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-i18n-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.RIGLINT_LANG;
  delete process.env.LC_ALL;
  delete process.env.LANG;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function execCli(argv: string[], opts?: { cwd?: string; env?: Record<string, string | undefined> }) {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    isTty: false,
    env: { NO_COLOR: '1', ...(opts?.env ?? {}) },
    cwd: opts?.cwd ?? process.cwd(),
  });
  return { code, stdout: out, stderr: err };
}

describe('i18n locale normalization & detection', () => {
  it('normalizes supported locale aliases and rejects invalid values', () => {
    expect(normalizeLocaleOption(undefined)).toBe('auto');
    expect(normalizeLocaleOption('auto')).toBe('auto');
    expect(normalizeLocaleOption('en')).toBe('en');
    expect(normalizeLocaleOption('en-US')).toBe('en');
    expect(normalizeLocaleOption('en-GB')).toBe('en');
    expect(normalizeLocaleOption('zh')).toBe('zh-CN');
    expect(normalizeLocaleOption('zh-CN')).toBe('zh-CN');
    expect(normalizeLocaleOption('ZH-HANS')).toBe('zh-CN');
    expect(normalizeLocaleOption('zh-TW')).toBe('zh-CN');
    expect(normalizeLocaleOption('zh-HK')).toBe('zh-CN');
    expect(() => normalizeLocaleOption('fr-FR')).toThrow(/Invalid locale/);
  });

  it('detects mixed Chinese titles as zh-CN and ignores tiny Chinese snippets in long English docs', () => {
    expect(detectLocaleFromTexts(['Q4 延迟分析'])).toBe('zh-CN');
    const longEnglish = Array.from({ length: 5000 }, () => 'word').join(' ');
    expect(detectLocaleFromTexts([`${longEnglish}\n例如：请统一使用 pnpm。`])).toBe('en');

    // Strips fenced code, inline code, URLs, and YAML keys before counting
    const stripped = [
      '```ts',
      'const longEnglishVariableName = "lots of english code tokens here";',
      '```',
      '`some_very_long_english_command_flag_and_path`',
      '[link](https://example.com/very/long/english/url/path/segment)',
      'description: 接口文档助手',
    ].join('\n');
    expect(detectLocaleFromTexts([stripped])).toBe('zh-CN');
  });

  it('detects Chinese project inventory automatically while English presets stay en', () => {
    expect(detectInventoryLocale(getPresetInventory('bloated-monorepo'))).toBe('en');
    expect(detectInventoryLocale(getPresetInventory('clean-reference'))).toBe('en');
    // colliding-skills intentionally includes 2 Chinese skills (~10.4% CJK, >= 12 chars & >= 8%)
    expect(detectInventoryLocale(getPresetInventory('colliding-skills'))).toBe('zh-CN');
    const base = getPresetInventory('clean-reference');
    const zhInv: RigInventory = {
      ...base,
      instructions: [
        {
          ...base.instructions[0],
          content: '# 项目开发规范\n\n所有新增接口必须补充单元测试，提交前运行 `npm test` 并保持代码风格一致。',
        },
      ],
    };
    expect(detectInventoryLocale(zhInv)).toBe('zh-CN');
    expect(auditInventory(zhInv).locale).toBe('zh-CN');
  });
});

describe('Language-independent Finding IDs & SARIF fingerprints', () => {
  it('produces identical Finding.id and SARIF partialFingerprints across en and zh-CN (including RL-SKL-01)', () => {
    for (const preset of PRESET_NAMES) {
      const inv = getPresetInventory(preset);
      const enReport = auditInventory(inv, { lang: 'en', generatedAt: null, toolVersion: '0.1.0' });
      const zhReport = auditInventory(inv, { lang: 'zh-CN', generatedAt: null, toolVersion: '0.1.0' });

      expect(enReport.locale).toBe('en');
      expect(zhReport.locale).toBe('zh-CN');
      expect(zhReport.findings.map((f) => f.id)).toEqual(enReport.findings.map((f) => f.id));
      expect(zhReport.findings.map((f) => f.ruleId)).toEqual(enReport.findings.map((f) => f.ruleId));

      const enSarif = JSON.parse(formatSarifReport(enReport, { lang: 'en', redact: false })) as {
        runs: Array<{
          tool: { driver: { rules: Array<{ id: string; shortDescription: { text: string } }> } };
          results: Array<{ ruleId: string; partialFingerprints: { riglintFindingId: string } }>;
        }>;
      };
      const zhSarif = JSON.parse(formatSarifReport(zhReport, { lang: 'zh-CN', redact: false })) as typeof enSarif;

      expect(zhSarif.runs[0].results.map((r) => r.partialFingerprints.riglintFindingId)).toEqual(
        enSarif.runs[0].results.map((r) => r.partialFingerprints.riglintFindingId),
      );
      expect(zhSarif.runs[0].tool.driver.rules[0].shortDescription.text).not.toBe(
        enSarif.runs[0].tool.driver.rules[0].shortDescription.text,
      );
    }

    // Explicit RL-SKL-01 frontmatter error parity
    const base = getPresetInventory('clean-reference');
    const badSkillInv: RigInventory = {
      ...base,
      skills: [
        {
          ...base.skills[0],
          hasFrontmatter: true,
          frontmatterValid: true,
          name: 'Bad_Slug',
          description: '',
        },
      ],
    };
    const enBad = auditInventory(badSkillInv, { lang: 'en' });
    const zhBad = auditInventory(badSkillInv, { lang: 'zh-CN' });
    const enSkl01 = enBad.findings.find((f) => f.ruleId === 'RL-SKL-01');
    const zhSkl01 = zhBad.findings.find((f) => f.ruleId === 'RL-SKL-01');
    expect(enSkl01).toBeDefined();
    expect(zhSkl01).toBeDefined();
    expect(zhSkl01!.id).toBe(enSkl01!.id);
    expect(zhSkl01!.message).toContain('SKILL.md frontmatter 无效');
  });
});

describe('CLI --lang / RIGLINT_LANG / --deterministic precedence', () => {
  it('enforces exact CLI precedence and exits 1 on invalid --lang', async () => {
    const bad = await execCli(['preset', 'clean-reference', '--lang', 'invalid']);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('Invalid locale');

    const explicitZh = await execCli(['preset', 'clean-reference', '--lang', 'zh-CN', '--json'], {
      env: { RIGLINT_LANG: 'en', LC_ALL: 'en_US.UTF-8' },
    });
    expect(explicitZh.code).toBe(0);
    expect((JSON.parse(explicitZh.stdout) as RigLintReport).locale).toBe('zh-CN');

    const envZh = await execCli(['preset', 'clean-reference', '--json'], {
      env: { RIGLINT_LANG: 'zh-CN' },
    });
    expect(envZh.code).toBe(0);
    expect((JSON.parse(envZh.stdout) as RigLintReport).locale).toBe('zh-CN');

    const detIgnoresEnv = await execCli(['preset', 'clean-reference', '--deterministic', '--json'], {
      env: { RIGLINT_LANG: 'zh-CN', LC_ALL: 'zh_CN.UTF-8' },
    });
    expect(detIgnoresEnv.code).toBe(0);
    expect((JSON.parse(detIgnoresEnv.stdout) as RigLintReport).locale).toBe('en');

    // Content detection wins over LC_ALL/LANG on non-empty English repo
    const enProj = makeTempDir('riglint-en-proj-');
    fs.writeFileSync(path.join(enProj, 'CLAUDE.md'), '# Project Rules\n\nAlways run unit tests before committing changes.\n', 'utf8');
    const enWins = await execCli([enProj, '--project-only', '--json'], {
      env: { LC_ALL: 'zh_CN.UTF-8', LANG: 'zh_CN.UTF-8' },
    });
    expect(enWins.code).toBe(0);
    expect((JSON.parse(enWins.stdout) as RigLintReport).locale).toBe('en');

    // Empty repo falls back to LC_ALL/LANG starting with zh when not deterministic
    const emptyProj = makeTempDir('riglint-empty-proj-');
    const emptyZh = await execCli([emptyProj, '--project-only', '--json'], {
      env: { LC_ALL: 'zh_CN.UTF-8' },
    });
    expect(emptyZh.code).toBe(0);
    expect((JSON.parse(emptyZh.stdout) as RigLintReport).locale).toBe('zh-CN');

    const emptyDet = await execCli([emptyProj, '--project-only', '--deterministic', '--json'], {
      env: { LC_ALL: 'zh_CN.UTF-8' },
    });
    expect(emptyDet.code).toBe(0);
    expect((JSON.parse(emptyDet.stdout) as RigLintReport).locale).toBe('en');

    // Help documents Traditional Chinese fallback
    const help = await execCli(['--help']);
    expect(help.stdout).toContain('--lang');
    expect(help.stdout).toContain('zh-TW/zh-HK');
  });
});

describe('MCP & Pi env isolation', () => {
  it('ignores RIGLINT_LANG/LC_ALL/LANG in MCP and Pi while supporting explicit lang', async () => {
    const proj = makeTempDir('riglint-mcp-i18n-');
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Project Guide\n\nKeep modules focused and tested.\n', 'utf8');
    const fakeHome = makeTempDir('riglint-mcp-home-');

    const runtime = createRiglintMcpRuntime({
      cwd: proj,
      homeDir: fakeHome,
      env: { RIGLINT_LANG: 'zh-CN', LC_ALL: 'zh_CN.UTF-8', LANG: 'zh_CN.UTF-8' },
    });

    // All tool schemas expose lang enum; the runtime trace tool uses the
    // Track-C protocol enum (en|zh-CN|auto) while static tools accept bare zh.
    for (const tool of runtime.tools) {
      const props = tool.inputSchema.properties as Record<string, { enum?: string[] }>;
      if (tool.name === 'riglint_runtime_trace') {
        expect(props.lang?.enum).toEqual(['en', 'zh-CN', 'auto']);
      } else {
        expect(props.lang?.enum).toEqual(['auto', 'en', 'zh-CN', 'zh']);
      }
    }

    const autoRes = runtime.callTool('riglint_audit', { targetDir: proj, projectOnly: true });
    expect(autoRes.isError).toBeFalsy();
    expect((JSON.parse(autoRes.content[0].text) as { locale: string }).locale).toBe('en');

    const zhRes = runtime.callTool('riglint_audit', { targetDir: proj, projectOnly: true, lang: 'zh-CN' });
    expect(zhRes.isError).toBeFalsy();
    expect((JSON.parse(zhRes.content[0].text) as { locale: string }).locale).toBe('zh-CN');

    const invalidRes = runtime.callTool('riglint_audit', { targetDir: proj, projectOnly: true, lang: 'ja' });
    expect(invalidRes.isError).toBe(true);

    // Pi extension ignores process.env.RIGLINT_LANG / LC_ALL / LANG
    process.env.RIGLINT_LANG = 'zh-CN';
    process.env.LC_ALL = 'zh_CN.UTF-8';
    process.env.LANG = 'zh_CN.UTF-8';
    const tools = new Map<string, PiToolDefinition>();
    const commands = new Map<string, PiCommandDefinition>();
    const api: PiExtensionAPI = {
      registerTool(t) { tools.set(t.name, t); },
      registerCommand(n, c) { commands.set(n, c); },
    };
    registerRiglintExtension(api);
    const piRes = await tools.get('riglint_audit')!.execute('c1', { targetDir: proj, projectOnly: true });
    expect(piRes.isError).toBeFalsy();
    expect((JSON.parse(piRes.content[0].text) as { locale: string }).locale).toBe('en');
  });
});

describe('SVG CJK display-width safety, #riglint-ui separation, and zh-CN renderers', () => {
  it('truncates CJK strings by East Asian display width', () => {
    expect(stringDisplayWidth('ab')).toBe(2);
    expect(stringDisplayWidth('中文')).toBe(4);
    const longCjk = '接口文档自动生成与规范审查助手工具'.repeat(3);
    const clamped = truncateDisplayWidth(longCjk, 56);
    expect(stringDisplayWidth(clamped)).toBeLessThanOrEqual(56);
    expect(clamped.endsWith('…')).toBe(true);
  });

  it('renders zh-CN SVGs cleanly with concise legends and tight letter-spacing', () => {
    const report = auditInventory(getPresetInventory('bloated-monorepo'), { lang: 'zh-CN', generatedAt: null });
    const scoreSvg = renderScoreGaugeSvg(report.score, 'zh-CN');
    expect(scoreSvg).toContain(`等级 ${report.score.grade}`);
    expect(scoreSvg).toContain('letter-spacing="0.4"');
    expect(scoreSvg).toContain('上下文预算');

    const taxSvg = renderContextTaxSvg(report.contextTax, 'zh-CN');
    expect(taxSvg).toContain('MCP Schema（估算');
    expect(taxSvg).toContain('启/');
    expect(taxSvg).toContain('禁）：');

    const cjkCollisionsSvg = renderCollisionsSvg(
      [
        {
          skillA: '接口文档自动生成与规范审查助手',
          skillB: '后端协议字段一致性检查工具技能',
          score: 0.82,
          sharedTerms: ['接口文档', '规范审查', '字段校验', '协议说明', '错误码', '示例生成'],
          sharedPhrases: ['后端接口文档自动生成'],
          severity: 'error',
          suggestion: '补充排除边界。',
        },
      ],
      'zh-CN',
    );
    expect(cjkCollisionsSvg).toContain('错误');
    expect(cjkCollisionsSvg).toContain('共享词：');
    expect(cjkCollisionsSvg).toContain('letter-spacing="0.4"');
  });

  it('keeps #riglint-data pure and moves UI labels to #riglint-ui with valid zh-CN formatters', () => {
    const raw = auditInventory(getPresetInventory('bloated-monorepo'), { lang: 'zh-CN', generatedAt: null });
    const redacted = redactReport(raw);
    expect(redacted.locale).toBe('zh-CN');

    const html = renderHtmlReport(redacted, { lang: 'zh-CN', generatedAt: null, redact: false });
    expect(html).toContain('<html lang="zh-CN" data-theme="light">');
    expect(html).toContain(`'sha256-${REPORT_SCRIPT_CSP_HASH}'`);
    expect(html).toContain(`<script>${REPORT_INLINE_SCRIPT}</script>`);
    expect(html).toContain('优先级瘦身计划');
    expect(html).toContain('跨 Agent 同步漂移矩阵');
    expect(html).toContain('问题清单');
    expect(html).toContain('复制修复计划');

    const dataMatch = /<script type="application\/json" id="riglint-data">([\s\S]*?)<\/script>/.exec(html);
    const uiMatch = /<script type="application\/json" id="riglint-ui">([\s\S]*?)<\/script>/.exec(html);
    expect(dataMatch).not.toBeNull();
    expect(uiMatch).not.toBeNull();

    const parsedData = JSON.parse(dataMatch![1]) as Record<string, unknown>;
    expect(parsedData.schemaVersion).toBe('1.0');
    expect(parsedData.locale).toBe('zh-CN');
    expect(parsedData.copyPlan).toBeUndefined();
    expect(parsedData.findingsCountTemplate).toBeUndefined();

    const parsedUi = JSON.parse(uiMatch![1]) as Record<string, string>;
    for (const key of [
      'copyPlan',
      'copiedPlan',
      'themeDark',
      'themeLight',
      'findingsCountTemplate',
      'planHeader',
      'startupTaxPrefix',
      'actionPrefix',
      'savingsPrefix',
      'targetsPrefix',
      'noFixesText',
      'startupLabel',
      'onDemandLabel',
      'tokensLabel',
    ]) {
      expect(typeof parsedUi[key], key).toBe('string');
      expect(parsedUi[key].length, key).toBeGreaterThan(0);
    }

    const term = formatTerminalReport(redacted, { lang: 'zh-CN', color: false, verbose: true, redact: false });
    expect(term).toContain('健康度总分');
    expect(term).toContain('四大维度');
    expect(term).toContain('Top 3 瘦身优化项');

    const md = formatMarkdownReport(redacted, { lang: 'zh-CN', redact: false });
    expect(md).toContain('## riglint 配置审计报告');
    expect(md).toContain('### 上下文税构成');
    expect(md).toContain('### 优先级瘦身计划');
  });
});
