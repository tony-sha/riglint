import { describe, expect, it } from 'vitest';
import { RULE_METADATA } from '../src/types/index.js';
import type { RigLintReport, RuleId } from '../src/types/index.js';
import {
  formatMarkdownReport,
  formatSarifReport,
  formatTerminalReport,
} from '../src/format/index.js';

function makeSampleReport(): RigLintReport {
  return {
    schemaVersion: '1.0',
    toolVersion: '0.1.0',
    generatedAt: '2026-12-22T00:00:00.000Z',
    redacted: false,
    mode: 'full',
    summary: {
      instructionFiles: 2,
      skills: 3,
      uniqueSkills: 2,
      mcpServers: 2,
      enabledMcpServers: 1,
      errors: 1,
      warnings: 1,
      infos: 1,
    },
    score: {
      total: 81,
      grade: 'B',
      pillars: {
        'context-budget': { score: 21, max: 25, deductions: 4 },
        'trigger-clarity': { score: 25, max: 25, deductions: 0 },
        'rule-hygiene': { score: 17, max: 25, deductions: 8 },
        'sync-structure': { score: 18, max: 25, deductions: 7 },
      },
    },
    contextTax: {
      globalInstructionsTokens: 800,
      projectInstructionsTokens: 1600,
      skillMetadataTokens: 320,
      measuredStartupTokens: 2720,
      estimatedMcpTokens: 1800,
      enabledMcpCount: 1,
      disabledMcpCount: 1,
      totalEstimatedStartupTokens: 4520,
      conditionalTokens: 400,
      onDemandSkillBodyTokens: 2100,
      pctOf128k: 3.5,
      pctOf200k: 2.3,
      estCostPer1000TurnsUncachedUsd: 13.56,
      estCostPer1000TurnsCachedUsd: 1.36,
      mcpTokensPerServerAssumption: 1800,
    },
    findings: [
      {
        id: '111111111111',
        ruleId: 'RL-CON-01',
        pillar: 'rule-hygiene',
        severity: 'error',
        title: 'Conflict | <script>alert(1)</script> \x1b[31mSPOOF\x1b[0m',
        message: 'Token sk-ant-api03-secretvalue123456 at /Users/bob/repo/CLAUDE.md',
        locations: [{ path: './src\\rules/CLAUDE.md', line: 4, endLine: 6 }],
        evidence: '\x1b]0;pwned-title\x07always use npm | never use npm',
        suggestion: 'Keep one rule\nwithout breaking tables.',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      },
      {
        id: '222222222222',
        ruleId: 'RL-TAX-04',
        pillar: 'context-budget',
        severity: 'warn',
        title: 'MCP schema overhead',
        message: '1 enabled MCP server adds 1,800 estimated tokens.',
        locations: [{ path: '.mcp.json' }],
        suggestion: 'Disable unused MCP servers.',
        estimatedStartupTokensSaved: 1800,
        estimatedOnDemandTokensSaved: 0,
      },
      {
        id: '333333333333',
        ruleId: 'RL-SKL-04',
        pillar: 'sync-structure',
        severity: 'info',
        title: 'Skill dir mismatch',
        message: 'Folder name differs from frontmatter name.',
        locations: [{ path: '/Users/bob/.claude/skills/foo/SKILL.md', line: 2 }],
        suggestion: 'Align folder and frontmatter names.',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      },
    ],
    collisions: [],
    driftMatrix: [],
    dietPlan: [
      {
        rank: 1,
        ruleId: 'RL-TAX-04',
        title: 'Disable unused MCP server',
        action: 'Set disabled: true on /Users/bob/repo/.mcp.json',
        startupTokensSaved: 1800,
        onDemandTokensSaved: 0,
        severity: 'warn',
        targetPaths: ['/Users/bob/repo/.mcp.json'],
      },
    ],
    scanMeta: {
      scanTruncated: false,
      skippedSymlinkEscapes: 0,
      skippedTooLarge: [],
    },
  };
}

describe('Terminal formatter', () => {
  it('omits ANSI sequences when color is false/default and strips untrusted ESC sequences', () => {
    const plain = formatTerminalReport(makeSampleReport(), { color: false, verbose: true });
    expect(plain).not.toContain('\x1b');
    expect(plain).not.toContain('\x07');
    expect(plain).not.toContain('/Users/bob');
    expect(plain).not.toContain('sk-ant-api03-secretvalue123456');
    expect(plain).toContain('Health Score');
    expect(plain).toContain('81/100 (B)');
    expect(plain).toContain('Top 3 Diet Plan Wins');
    expect(plain).toContain('SPOOF');
    expect(plain).not.toContain('pwned-title');
    expect(plain).toContain('always use npm | never use npm');
  });

  it('emits ANSI color codes only when options.color === true while still stripping untrusted OSC', () => {
    const colored = formatTerminalReport(makeSampleReport(), { color: true, verbose: true });
    expect(colored).toContain('\x1b[1;31mERR \x1b[0m');
    expect(colored).not.toContain('\x1b]0;');
    expect(colored).not.toContain('\x1b[31mSPOOF');
  });
});

describe('Markdown formatter', () => {
  it('escapes pipes, HTML tags, and newlines cleanly and wraps findings in <details>', () => {
    const md = formatMarkdownReport(makeSampleReport());
    expect(md).toContain('## riglint Audit Report');
    expect(md).toContain('<details>');
    expect(md).toContain('</details>');
    expect(md).not.toContain('<script>alert(1)</script>');
    expect(md).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(md).toContain('\\|');
    expect(md).not.toContain('/Users/bob');
    expect(md).not.toContain('sk-ant-api03-secretvalue123456');
    expect(md).not.toContain('\x1b');
  });
});

describe('SARIF 2.1.0 formatter', () => {
  it('produces valid SARIF 2.1.0 with all 18 rules, mapped levels, and POSIX redacted URIs', () => {
    const raw = formatSarifReport(makeSampleReport());
    const sarif = JSON.parse(raw) as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: {
          driver: {
            name: string;
            version: string;
            rules: Array<{ id: string; defaultConfiguration: { level: string } }>;
          };
        };
        results: Array<{
          ruleId: string;
          ruleIndex: number;
          level: string;
          locations: Array<{
            physicalLocation: {
              artifactLocation: { uri: string };
              region?: { startLine: number; endLine?: number };
            };
          }>;
        }>;
        properties: { redacted: boolean };
      }>;
    };

    expect(sarif.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);

    const run = sarif.runs[0];
    expect(run.properties.redacted).toBe(true);
    expect(run.tool.driver.name).toBe('riglint');
    expect(run.tool.driver.rules).toHaveLength(18);

    const expectedIds = (Object.keys(RULE_METADATA) as RuleId[]).sort();
    expect(run.tool.driver.rules.map((r) => r.id)).toEqual(expectedIds);

    expect(run.results).toHaveLength(3);
    const byRule = new Map(run.results.map((r) => [r.ruleId, r]));

    expect(byRule.get('RL-CON-01')?.level).toBe('error');
    expect(byRule.get('RL-TAX-04')?.level).toBe('warning');
    expect(byRule.get('RL-SKL-04')?.level).toBe('note');

    // Normalized POSIX relative path
    expect(byRule.get('RL-CON-01')?.locations[0].physicalLocation.artifactLocation.uri).toBe(
      'src/rules/CLAUDE.md',
    );
    expect(byRule.get('RL-CON-01')?.locations[0].physicalLocation.region).toEqual({
      startLine: 4,
      endLine: 6,
    });

    // Redacted home dir & secret
    expect(raw).not.toContain('/Users/bob');
    expect(raw).not.toContain('sk-ant-api03-secretvalue123456');
    expect(raw).not.toContain('\x1b');
    expect(byRule.get('RL-SKL-04')?.locations[0].physicalLocation.artifactLocation.uri).toBe(
      '~/.claude/skills/foo/SKILL.md',
    );

    // Every result ruleIndex points to its matching rule
    for (const res of run.results) {
      expect(run.tool.driver.rules[res.ruleIndex].id).toBe(res.ruleId);
    }
  });
});
