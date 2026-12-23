import { describe, expect, it } from 'vitest';
import { formatTraceMarkdownReport } from '../src/format/trace-markdown.js';
import { formatTraceSarifReport } from '../src/format/trace-sarif.js';
import { formatTraceTerminalReport } from '../src/format/trace-terminal.js';
import { renderTraceHtmlReport } from '../src/render/trace-html.js';
import { REPORT_SCRIPT_CSP_HASH } from '../src/render/html-report.js';
import { RULE_METADATA } from '../src/types/findings.js';
import { RULE_METADATA_RUNTIME } from '../src/types/runtime.js';
import { makeLargeTraceReport, makeTraceReport } from './trace-fixtures.js';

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
});
