import { describe, expect, it } from 'vitest';
import { formatSarifReport } from '../src/format/sarif.js';
import { formatTraceMarkdownReport } from '../src/format/trace-markdown.js';
import { formatTraceSarifReport } from '../src/format/trace-sarif.js';
import { formatTraceTerminalReport } from '../src/format/trace-terminal.js';
import { renderTraceHtmlReport } from '../src/render/trace-html.js';
import { REPORT_SCRIPT_CSP_HASH } from '../src/render/html-report.js';
import { getRuntimeRuleI18n } from '../src/i18n/runtime-rules.js';
import { RULE_METADATA } from '../src/types/findings.js';
import { RULE_METADATA_RUNTIME } from '../src/types/runtime.js';
import {
  makeBaseline,
  makeLargeTraceReport,
  makeRuntimeFinding,
  makeTraceReport,
} from './trace-fixtures.js';

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

describe('trace terminal formatter', () => {
  it('renders every section with fixed labels and redacted counts', () => {
    const report = makeTraceReport();
    const out = formatTraceTerminalReport(report, { color: false });
    expect(out).toContain('runtime trace');
    expect(out).toContain('Static baseline');
    expect(out).toContain('Runtime trace analysis');
    expect(out).toContain('Event counts');
    expect(out).toContain('Coverage');
    expect(out).toContain('Startup token comparison');
    expect(out).toContain('Skill activation statistics');
    expect(out).toContain('MCP server statistics');
    expect(out).toContain('Unknown references');
    expect(out).toContain('Dropped events');
    expect(out).toContain('Dynamic findings');
    // Synthetic refs are short hex placeholders rendered as-is (already redacted form).
    expect(out).toContain('sessaaaa');
    // Drop reasons render via fixed human-readable labels with counts.
    expect(out).toContain('invalid JSON: 2');
    expect(out).toContain('line too long: 1');
    expect(out).toContain('unknown field: 3');
  });

  it('omits zero-count drop reasons and caps findings with an omitted note', () => {
    const report = makeLargeTraceReport();
    const out = formatTraceTerminalReport(report, { color: false, maxFindings: 5 });
    // 200 findings, cap 5 -> omitted line mentions 195.
    expect(out).toMatch(/195/);
    // Default cap is 20.
    const defaultOut = formatTraceTerminalReport(report, { color: false });
    expect(defaultOut).toMatch(/180/);
  });

  it('adds ANSI color codes only when color is enabled', () => {
    const report = makeTraceReport();
    const plain = formatTraceTerminalReport(report, { color: false });
    const color = formatTraceTerminalReport(report, { color: true });
    expect(plain).not.toContain('\u001b[');
    expect(color).toContain('\u001b[');
  });

  it('renders Chinese labels for zh-CN', () => {
    const report = makeTraceReport();
    const out = formatTraceTerminalReport(report, { lang: 'zh-CN', color: false });
    expect(out).toContain('运行时');
  });
});

describe('trace markdown formatter', () => {
  it('emits GFM tables and all major sections', () => {
    const report = makeTraceReport();
    const out = formatTraceMarkdownReport(report, { lang: 'en' });
    expect(out).toContain('# ');
    expect(out).toContain('## Static baseline summary');
    expect(out).toContain('## Runtime trace analysis');
    expect(out).toContain('### Session');
    expect(out).toContain('### Startup token comparison');
    expect(out).toContain('### Skill activation statistics');
    expect(out).toContain('### MCP server statistics');
    expect(out).toContain('### Unknown references');
    expect(out).toContain('### Dropped events');
    expect(out).toContain('## Dynamic findings');
    expect(out).toContain('|');
    // Rule id rendered in code span.
    expect(out).toContain('`RL-RUN-03`');
  });

  it('renders _none_ for empty arrays and escapes markup/newlines in text', () => {
    const report = makeTraceReport({
      runtime: {
        sessions: [
          {
            // Agent is an enum in the type; inject a pipe-bearing value to
            // prove table-cell escaping is applied to every cell.
            agent: 'a|b' as unknown as 'claude',
          },
        ],
        tokenComparison: [],
        findings: [
          {
            id: 'dddddddddddd',
            ruleId: 'RL-RUN-01',
            pillar: 'sync-structure',
            severity: 'warn',
            title: 'Bad | pipe\nnewline title',
            message: 'a | b\nc <script>',
            locations: [],
            suggestion: 'fix',
            estimatedStartupTokensSaved: 0,
            estimatedOnDemandTokensSaved: 0,
          },
        ],
      },
    });
    const out = formatTraceMarkdownReport(report);
    expect(out).toContain('_none_');
    expect(out).not.toContain('<script>');
    expect(out).toContain('&lt;script&gt;');
    // Newlines are flattened so a finding cannot break the document layout.
    expect(out).toContain('a | b c &lt;script&gt;');
    // Pipe inside a table cell is escaped so columns stay intact.
    expect(out).toContain('a\\|b');
  });

  it('is byte-stable across repeated renders', () => {
    const report = makeTraceReport();
    expect(formatTraceMarkdownReport(report, { deterministic: true })).toBe(
      formatTraceMarkdownReport(report, { deterministic: true }),
    );
  });

  it('labels finding locations with localized Locations / 位置 text', () => {
    const report = makeTraceReport({
      runtime: {
        findings: [
          makeRuntimeFinding({
            locations: [{ path: 'CLAUDE.md', line: 3 }],
          }),
        ],
      },
    });
    const en = formatTraceMarkdownReport(report, { lang: 'en' });
    const zh = formatTraceMarkdownReport(report, { lang: 'zh-CN' });
    expect(en).toContain('- **Locations:** `CLAUDE.md:3`');
    expect(en).not.toContain('- **Session:** `CLAUDE.md:3`');
    expect(zh).toContain('- **位置:** `CLAUDE.md:3`');
    expect(zh).not.toContain('- **会话:** `CLAUDE.md:3`');
  });
});

describe('trace SARIF formatter', () => {
  const sarif = JSON.parse(formatTraceSarifReport(makeTraceReport())) as {
    version: string;
    runs: Array<{
      tool: { driver: { rules: Array<{ id: string }> } };
      results: Array<{ ruleId: string; ruleIndex: number }>;
    }>;
  };
  const driver = sarif.runs[0].tool.driver;
  const rules = driver.rules;
  const results = sarif.runs[0].results;

  it('emits SARIF 2.1.0 with exactly 24 rules in the fixed order', () => {
    expect(sarif.version).toBe('2.1.0');
    expect(rules).toHaveLength(24);
    const staticIds = Object.keys(RULE_METADATA).sort(cmpCodeUnit);
    const runtimeIds = Object.keys(RULE_METADATA_RUNTIME).sort(cmpCodeUnit);
    expect(staticIds).toHaveLength(18);
    expect(runtimeIds).toEqual(['RL-RUN-01', 'RL-RUN-02', 'RL-RUN-03', 'RL-RUN-04', 'RL-RUN-05', 'RL-RUN-06']);
    expect(rules.map((r) => r.id)).toEqual([...staticIds, ...runtimeIds]);
  });

  it('maps ruleIndex ranges and orders static before dynamic results', () => {
    // The clean-reference preset has no static findings; inject one so the
    // static-before-dynamic ordering is exercised.
    const report = makeTraceReport();
    report.baseline.findings.push({
      id: '0123456789ab',
      ruleId: 'RL-TAX-01',
      pillar: 'context-budget',
      severity: 'warn',
      title: 'Static finding',
      message: 'A synthetic static finding.',
      locations: [{ path: 'synthetic/instructions.md', line: 1 }],
      suggestion: 'Trim it.',
      estimatedStartupTokensSaved: 10,
      estimatedOnDemandTokensSaved: 0,
    });
    const ordered = JSON.parse(formatTraceSarifReport(report)) as typeof sarif;
    const orderedRules = ordered.runs[0].tool.driver.rules;
    const orderedResults = ordered.runs[0].results;
    const staticCount = orderedResults.filter((r) => !r.ruleId.startsWith('RL-RUN-')).length;
    const dynamic = orderedResults.filter((r) => r.ruleId.startsWith('RL-RUN-'));
    expect(staticCount).toBeGreaterThan(0);
    for (const r of orderedResults) {
      const idx = orderedRules.findIndex((rule) => rule.id === r.ruleId);
      expect(r.ruleIndex).toBe(idx);
    }
    // Every static result precedes every dynamic result.
    const firstDynamic = orderedResults.findIndex((r) => r.ruleId.startsWith('RL-RUN-'));
    const lastStatic = orderedResults.reduce(
      (acc, r, i) => (!r.ruleId.startsWith('RL-RUN-') ? i : acc),
      -1,
    );
    expect(lastStatic).toBeLessThan(firstDynamic);
    // Dynamic indices are 18..23.
    for (const r of dynamic) expect(r.ruleIndex).toBeGreaterThanOrEqual(18);
  });

  it('serializes as parseable JSON with trailing newline', () => {
    const text = formatTraceSarifReport(makeTraceReport());
    expect(text.endsWith('\n')).toBe(true);
    expect(() => JSON.parse(text)).not.toThrow();
  });

  it('localizes all six runtime rules for zh-CN', () => {
    const report = makeTraceReport({
      baseline: { ...makeBaseline(), locale: 'zh-CN' },
    });
    const parsed = JSON.parse(formatTraceSarifReport(report)) as {
      runs: Array<{
        tool: {
          driver: {
            rules: Array<{
              id: string;
              shortDescription: { text: string };
              fullDescription: { text: string };
              help: { text: string };
            }>;
          };
        };
      }>;
    };
    const parsedRules = parsed.runs[0].tool.driver.rules;
    const runtimeIds: Array<keyof typeof RULE_METADATA_RUNTIME> = [
      'RL-RUN-01',
      'RL-RUN-02',
      'RL-RUN-03',
      'RL-RUN-04',
      'RL-RUN-05',
      'RL-RUN-06',
    ];
    for (const ruleId of runtimeIds) {
      const rule = parsedRules.find((candidate) => candidate.id === ruleId);
      expect(rule, ruleId).toBeDefined();
      const zh = getRuntimeRuleI18n(ruleId, 'zh-CN');
      const enMeta = RULE_METADATA_RUNTIME[ruleId];
      expect(rule!.shortDescription.text).toBe(zh.title);
      expect(rule!.fullDescription.text).toBe(zh.shortDescription);
      expect(rule!.help.text).toBe(zh.suggestion);
      expect(rule!.shortDescription.text).not.toBe(enMeta.title);
      expect(rule!.fullDescription.text).not.toBe(enMeta.shortDescription);
      expect(rule!.help.text).not.toBe(enMeta.remediationSummary);
    }
  });

  it('preserves structured aggregation properties like static SARIF', () => {
    const baseline = makeBaseline();
    const aggregated = {
      id: '0123456789ab',
      ruleId: 'RL-SKL-03',
      pillar: 'sync-structure' as const,
      severity: 'info' as const,
      title: 'Unreferenced bundled skill file',
      message: 'Skill "demo" has 8 unreferenced bundled files (5 representative paths listed, +3 more).',
      locations: [{ path: 'references/a.md' }],
      evidence: 'unreferenced (8); +3 more',
      suggestion: 'Remove or reference them.',
      estimatedStartupTokensSaved: 0,
      estimatedOnDemandTokensSaved: 0,
      aggregation: {
        total: 8,
        samples: ['references/a\u0007.md', 'references/b.md'],
        omitted: 6,
      },
    };
    baseline.findings = [aggregated];
    const staticParsed = JSON.parse(formatSarifReport(baseline)) as {
      runs: Array<{
        results: Array<{ ruleId: string; properties?: { aggregation?: unknown } }>;
      }>;
    };
    const traceParsed = JSON.parse(formatTraceSarifReport(makeTraceReport({ baseline }))) as {
      runs: Array<{
        results: Array<{ ruleId: string; properties?: { aggregation?: unknown } }>;
      }>;
    };
    const staticAgg = staticParsed.runs[0].results.find((r) => r.ruleId === 'RL-SKL-03')!
      .properties!.aggregation;
    const traceAgg = traceParsed.runs[0].results.find((r) => r.ruleId === 'RL-SKL-03')!
      .properties!.aggregation;
    expect(traceAgg).toEqual(staticAgg);
    expect(traceAgg).toEqual({
      total: 8,
      samples: ['references/a.md', 'references/b.md'],
      omitted: 6,
    });
  });

  it('keeps English runtime rule metadata canonical', () => {
    const parsed = JSON.parse(formatTraceSarifReport(makeTraceReport())) as {
      runs: Array<{
        tool: {
          driver: {
            rules: Array<{
              id: string;
              shortDescription: { text: string };
              fullDescription: { text: string };
              help: { text: string };
            }>;
          };
        };
      }>;
    };
    const parsedRules = parsed.runs[0].tool.driver.rules;
    for (const [ruleId, meta] of Object.entries(RULE_METADATA_RUNTIME)) {
      const rule = parsedRules.find((candidate) => candidate.id === ruleId);
      expect(rule, ruleId).toBeDefined();
      expect(rule!.shortDescription.text).toBe(meta.title);
      expect(rule!.fullDescription.text).toBe(meta.shortDescription);
      expect(rule!.help.text).toBe(meta.remediationSummary);
    }
  });
});

describe('trace HTML renderer', () => {
  it('reuses the static skeleton, embeds baseline data, and appends the runtime panel', () => {
    const report = makeTraceReport();
    const html = renderTraceHtmlReport(report);
    expect(html).toContain('id="riglint-data"');
    expect(html).toContain('rl-trace-heading');
    expect(html).toContain('Runtime trace analysis');
    expect(html).toContain('RL-RUN-03');
    // CSP hash identical to the static report.
    expect(html).toContain(`script-src 'sha256-${REPORT_SCRIPT_CSP_HASH}'`);
    // The static skeleton already carries two JSON <script> blocks and one
    // executable inline script; the trace panel adds none of its own.
    expect((html.match(/<script/g) ?? []).length).toBe(3);
    expect((html.match(/<script>/g) ?? []).length).toBe(1);
  });

  it('escapes dynamic HTML and never injects raw markup', () => {
    const report = makeTraceReport({
      runtime: {
        findings: [
          {
            id: 'eeeeeeeeeeee',
            ruleId: 'RL-RUN-01',
            pillar: 'sync-structure',
            severity: 'error',
            title: '<img src=x onerror=alert(1)>',
            message: '<script>alert(2)</script>',
            locations: [],
            suggestion: 'ok',
            estimatedStartupTokensSaved: 0,
            estimatedOnDemandTokensSaved: 0,
          },
        ],
      },
    });
    const html = renderTraceHtmlReport(report);
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script>alert(2)</script>');
    expect(html).toContain('&lt;img');
    expect(html).toContain('&lt;script&gt;');
  });

  it('renders zh-CN panel labels', () => {
    const html = renderTraceHtmlReport(makeTraceReport(), { lang: 'zh-CN' });
    expect(html).toContain('运行时');
  });

  it('redacts both baseline and runtime when given an unredacted report directly', () => {
    const rawBaseline = makeBaseline();
    rawBaseline.redacted = false;
    rawBaseline.findings = [
      {
        id: '0123456789ab',
        ruleId: 'RL-TAX-01',
        pillar: 'context-budget',
        severity: 'warn',
        title: 'Raw title /opt/customhome/title',
        message: 'Raw message /srv/alice/message',
        locations: [
          { path: '/opt/customhome/project/CLAUDE.md', line: 1 },
          { path: '/srv/alice/baseline/AGENTS.md', line: 2 },
        ],
        evidence: 'Raw evidence /opt/customhome/evidence',
        suggestion: 'Raw suggestion /srv/alice/suggestion',
        estimatedStartupTokensSaved: 10,
        estimatedOnDemandTokensSaved: 0,
      },
    ];
    const rawReport = makeTraceReport({
      redacted: false,
      baseline: rawBaseline,
      runtime: {
        findings: [
          makeRuntimeFinding({
            id: 'dddddddddddd',
            ruleId: 'RL-RUN-03',
            severity: 'error',
            title: 'MCP server failed at runtime',
            message: 'An MCP server failed to start or failed during a tool call in a traced session.',
            locations: [
              { path: '/opt/customhome/project/.mcp.json', line: 4 },
              { path: '/srv/alice/secret/.mcp.json', line: 6 },
            ],
            suggestion: 'Inspect the MCP server configuration and logs locally.',
          }),
        ],
      },
    });

    const html = renderTraceHtmlReport(rawReport, {
      lang: 'en',
      generatedAt: null,
      homeDirs: ['/opt/customhome'],
      username: 'alice',
    });

    expect(html).not.toContain('/opt/customhome');
    expect(html).not.toContain('/srv/alice');
    expect(html).toContain('~/project/CLAUDE.md');
    expect(html).toContain('~/project/.mcp.json:4');
    expect(html).toContain('/srv/&lt;user&gt;/secret/.mcp.json:6');
    expect(html).toContain(`script-src 'sha256-${REPORT_SCRIPT_CSP_HASH}'`);
    expect((html.match(/<script/g) ?? []).length).toBe(3);
    expect((html.match(/<script>/g) ?? []).length).toBe(1);

    const dataMatch = /<script type="application\/json" id="riglint-data">([\s\S]*?)<\/script>/.exec(
      html,
    );
    expect(dataMatch).not.toBeNull();
    const embedded = JSON.parse(dataMatch![1]) as {
      redacted: boolean;
      findings: Array<{ title: string; locations: Array<{ path: string }> }>;
    };
    expect(embedded.redacted).toBe(true);
    expect(embedded.findings[0].title).toBe('Raw title ~/title');
    expect(embedded.findings[0].locations.map((loc) => loc.path)).toEqual([
      '~/project/CLAUDE.md',
      '/srv/<user>/baseline/AGENTS.md',
    ]);

    // Rendering must not mutate the caller's report.
    expect(rawReport.redacted).toBe(false);
    expect(rawReport.baseline.redacted).toBe(false);
    expect(rawReport.runtime.findings[0].locations[0].path).toBe(
      '/opt/customhome/project/.mcp.json',
    );
  });
});


describe('trace baseline incomplete scan markers', () => {
  function makeIncompleteTraceReport() {
    const baseline = makeBaseline();
    baseline.scanMeta = { ...baseline.scanMeta, scanTruncated: true };
    baseline.score = { ...baseline.score, lowerBound: true, incomplete: true };
    baseline.summary = {
      ...baseline.summary,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
    };
    return makeTraceReport({ baseline });
  }

  it('propagates lower-bound markers across trace terminal, Markdown, HTML, JSON and SARIF (en + zh-CN)', () => {
    const report = makeIncompleteTraceReport();
    for (const lang of ['en', 'zh-CN'] as const) {
      const marker = lang === 'en' ? 'incomplete scan · lower bound' : '不完整扫描 · 下界';
      const grade = report.baseline.score.grade;

      const terminal = formatTraceTerminalReport(report, { lang, color: false });
      expect(terminal).toContain(`(${grade}) · ${marker}`);
      expect(terminal).toContain(` (${marker})`);

      const markdown = formatTraceMarkdownReport(report, { lang });
      expect(markdown).toContain(`(${grade}) · ${marker}`);
      expect(markdown).toContain(` (${marker})`);

      const html = renderTraceHtmlReport(report, { lang });
      if (lang === 'en') {
        expect(html).toContain(`GRADE ${grade} · INCOMPLETE`);
        expect(html).toContain('incomplete scan — lower bound');
      } else {
        expect(html).toContain(`等级 ${grade} · 不完整`);
        expect(html).toContain('不完整扫描 · 下界');
      }

      const sarif = JSON.parse(formatTraceSarifReport(report, { lang })) as {
        runs: Array<{ properties: Record<string, unknown> }>;
      };
      expect(sarif.runs[0].properties.incompleteScan).toBe(true);
      expect(sarif.runs[0].properties.scoreLowerBound).toBe(true);
      expect(sarif.runs[0].properties.scoreIncomplete).toBe(true);
      expect(sarif.runs[0].properties.uniqueSkillsLowerBound).toBe(true);
      expect(sarif.runs[0].properties.uniqueSkillsIncomplete).toBe(true);
    }

    const json = JSON.parse(JSON.stringify(report)) as typeof report;
    expect(json.baseline.scanMeta.scanTruncated).toBe(true);
    expect(json.baseline.score.lowerBound).toBe(true);
    expect(json.baseline.score.incomplete).toBe(true);
    expect(json.baseline.summary.uniqueSkillsLowerBound).toBe(true);
    expect(json.baseline.summary.uniqueSkillsIncomplete).toBe(true);
  });

  it('does not add trace lower-bound markers to complete baselines', () => {
    const report = makeTraceReport();
    const grade = report.baseline.score.grade;
    expect(formatTraceTerminalReport(report, { color: false })).not.toContain('incomplete scan · lower bound');
    expect(formatTraceMarkdownReport(report)).not.toContain('incomplete scan · lower bound');
    const html = renderTraceHtmlReport(report);
    expect(html).not.toContain('incomplete scan — lower bound');
    expect(html).not.toContain(`GRADE ${grade} · INCOMPLETE`);
    const sarif = JSON.parse(formatTraceSarifReport(report)) as {
      runs: Array<{ properties: Record<string, unknown> }>;
    };
    expect(sarif.runs[0].properties.incompleteScan).toBeUndefined();
    expect(sarif.runs[0].properties.scoreLowerBound).toBeUndefined();
  });
});
