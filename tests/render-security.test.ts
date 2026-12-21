import { describe, expect, it } from 'vitest';
import type { RigLintReport } from '../src/types/index.js';
import {
  REPORT_INLINE_SCRIPT,
  renderCollisionsSvg,
  renderHtmlReport,
} from '../src/render/index.js';

function makeHostileReport(): RigLintReport {
  return {
    schemaVersion: '1.0',
    toolVersion: '0.1.0',
    generatedAt: '2026-12-22T00:00:00.000Z',
    redacted: false,
    mode: 'full',
    summary: {
      instructionFiles: 1,
      skills: 2,
      uniqueSkills: 2,
      mcpServers: 1,
      enabledMcpServers: 1,
      errors: 1,
      warnings: 1,
      infos: 0,
    },
    score: {
      total: 52,
      grade: 'D',
      pillars: {
        'context-budget': { score: 15, max: 25, deductions: 10 },
        'trigger-clarity': { score: 12, max: 25, deductions: 13 },
        'rule-hygiene': { score: 10, max: 25, deductions: 15 },
        'sync-structure': { score: 15, max: 25, deductions: 10 },
      },
    },
    contextTax: {
      globalInstructionsTokens: 500,
      projectInstructionsTokens: 1200,
      skillMetadataTokens: 300,
      measuredStartupTokens: 2000,
      estimatedMcpTokens: 1800,
      enabledMcpCount: 1,
      disabledMcpCount: 0,
      totalEstimatedStartupTokens: 3800,
      conditionalTokens: 0,
      onDemandSkillBodyTokens: 500,
      pctOf128k: 3.0,
      pctOf200k: 1.9,
      estCostPer1000TurnsUncachedUsd: 11.4,
      estCostPer1000TurnsCachedUsd: 1.14,
      mcpTokensPerServerAssumption: 1800,
    },
    findings: [
      {
        id: 'deadbeef0001',
        ruleId: 'RL-CON-01',
        pillar: 'rule-hygiene',
        severity: 'error',
        title: '</script><img src=x onerror=alert(1)> \x1b[31mFAKE\x1b[0m',
        message: '"><svg onload=alert(1)> leaked token sk-ant-api03-1234567890abcdef',
        locations: [
          { path: '/Users/alice/secret-repo/javascript:alert(1)/\x1b]52;c;evil\x07SKILL.md', line: 5 },
        ],
        evidence: 'ghp_1234567890abcdefghijklmnop </script><script>alert(2)</script>',
        suggestion: 'Fix "><img src=x onerror=alert(3)>',
        estimatedStartupTokensSaved: 100,
        estimatedOnDemandTokensSaved: 0,
      },
    ],
    collisions: [
      {
        skillA: '</script><img src=x onerror=alert(1)>',
        skillB: '"><svg onload=alert(1)>',
        score: 0.88,
        sharedTerms: ['<script>alert(1)</script>', '\x1b[33mansi\x1b[0m'],
        sharedPhrases: ['javascript:alert(1)'],
        severity: 'error',
        suggestion: 'Rename skill.',
      },
    ],
    driftMatrix: [
      {
        skillName: '"><svg onload=alert(9)>',
        scope: 'global',
        status: 'drifted',
        agents: {
          claude: {
            status: 'drifted',
            hashShort: '001122334455',
            bytes: 42,
            path: '/Users/alice/.claude/skills/evil/SKILL.md',
          },
        },
        differingFiles: ['<img src=x onerror=alert(4)>'],
      },
    ],
    dietPlan: [
      {
        rank: 1,
        ruleId: 'RL-TAX-02',
        title: '</script><script>alert(5)</script>',
        action: 'Clean /Users/alice/project/CLAUDE.md',
        startupTokensSaved: 500,
        onDemandTokensSaved: 0,
        severity: 'warn',
        targetPaths: ['javascript:alert(1)'],
      },
    ],
    scanMeta: {
      scanTruncated: false,
      skippedSymlinkEscapes: 0,
      skippedTooLarge: ['/Users/alice/huge.json'],
    },
  };
}

describe('HTML & SVG security hardening', () => {
  it('blocks raw XSS payloads, ANSI escape sequences, and unsafe DOM sinks', () => {
    const html = renderHtmlReport(makeHostileReport(), {
      title: '</script><img src=x onerror=alert(1)>',
    });

    // Zero raw XSS tags or unescaped breakout strings
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<svg onload=alert(1)>');
    expect(html).not.toContain('<svg onload=alert(9)>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<script>alert(2)</script>');
    expect(html).not.toContain('<script>alert(5)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(4)>');
    expect(html).not.toContain('<img src=x onerror=alert(3)>');

    // Zero ANSI control characters
    expect(html).not.toContain('\x1b');
    expect(html).not.toContain('\x07');

    // Zero unsafe DOM sinks anywhere in output or inline script
    for (const forbidden of ['innerHTML', 'outerHTML', 'document.write', 'insertAdjacentHTML', 'eval(', 'new Function']) {
      expect(html).not.toContain(forbidden);
      expect(REPORT_INLINE_SCRIPT).not.toContain(forbidden);
    }

    // Zero links rendered from scanned content
    expect(html).not.toMatch(/<a\s+href=/i);
    expect(html).not.toContain('href="javascript:');

    // Strict CSP meta without frame-ancestors
    expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(html).not.toContain('frame-ancestors');
    expect(html).toContain("base-uri 'none'");
    expect(html).toContain("form-action 'none'");
  });

  it('redacts home directories and secrets by default in HTML report', () => {
    const html = renderHtmlReport(makeHostileReport());
    expect(html).not.toContain('/Users/alice');
    expect(html).not.toContain('sk-ant-api03-1234567890abcdef');
    expect(html).not.toContain('ghp_1234567890abcdefghijklmnop');
    expect(html).toContain('[REDACTED_TOKEN]');
    expect(html).toContain('Privacy: Redacted');
  });

  it('escapes XML and strips control chars in SVG charts', () => {
    const svg = renderCollisionsSvg(makeHostileReport().collisions);
    expect(svg).not.toContain('<img src=x');
    expect(svg).not.toContain('<svg onload=');
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('\x1b');
    expect(svg).toContain('&lt;/script&gt;');
  });
});
