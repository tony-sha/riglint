import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CollisionPair, RigLintReport } from '../src/types/index.js';
import {
  REPORT_INLINE_SCRIPT,
  REPORT_SCRIPT_CSP_HASH,
  renderCollisionsSvg,
  renderContextTaxSvg,
  renderHtmlReport,
  renderScoreGaugeSvg,
} from '../src/render/index.js';

const ROOT = resolve(import.meta.url.replace(/^file:\/\//, ''), '..', '..');

function makeReport(overrides?: Partial<RigLintReport>): RigLintReport {
  return {
    schemaVersion: '1.0',
    toolVersion: '0.1.0',
    generatedAt: '2026-12-22T00:00:00.000Z',
    redacted: false,
    mode: 'full',
    summary: {
      instructionFiles: 3,
      skills: 4,
      uniqueSkills: 3,
      mcpServers: 3,
      enabledMcpServers: 2,
      errors: 1,
      warnings: 2,
      infos: 1,
    },
    score: {
      total: 74,
      grade: 'C',
      pillars: {
        'context-budget': { score: 17, max: 25, deductions: 8 },
        'trigger-clarity': { score: 16, max: 25, deductions: 9 },
        'rule-hygiene': { score: 20, max: 25, deductions: 5 },
        'sync-structure': { score: 21, max: 25, deductions: 4 },
      },
    },
    contextTax: {
      globalInstructionsTokens: 1200,
      projectInstructionsTokens: 3400,
      skillMetadataTokens: 640,
      measuredStartupTokens: 5240,
      estimatedMcpTokens: 3600,
      enabledMcpCount: 2,
      disabledMcpCount: 1,
      totalEstimatedStartupTokens: 8840,
      conditionalTokens: 900,
      onDemandSkillBodyTokens: 4200,
      pctOf128k: 6.9,
      pctOf200k: 4.4,
      estCostPer1000TurnsUncachedUsd: 26.52,
      estCostPer1000TurnsCachedUsd: 2.65,
      mcpTokensPerServerAssumption: 1800,
    },
    findings: [
      {
        id: 'a1b2c3d4e5f6',
        ruleId: 'RL-CON-01',
        pillar: 'rule-hygiene',
        severity: 'error',
        title: 'Conflicting package manager policy',
        message: 'CLAUDE.md requires pnpm while AGENTS.md requires npm.',
        locations: [
          { path: 'CLAUDE.md', line: 12, endLine: 14 },
          { path: 'AGENTS.md', line: 8 },
        ],
        evidence: 'Always use pnpm | Use npm install',
        suggestion: 'Standardize on one package manager across root files.',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      },
      {
        id: 'b2c3d4e5f6a1',
        ruleId: 'RL-TAX-02',
        pillar: 'context-budget',
        severity: 'warn',
        title: 'Oversized CLAUDE.md',
        message: 'Project CLAUDE.md consumes 3,400 startup tokens.',
        locations: [{ path: 'CLAUDE.md', line: 1 }],
        suggestion: 'Split deep procedures into SKILL.md references.',
        estimatedStartupTokensSaved: 1900,
        estimatedOnDemandTokensSaved: 0,
      },
      {
        id: 'c3d4e5f6a1b2',
        ruleId: 'RL-DRF-01',
        pillar: 'sync-structure',
        severity: 'warn',
        title: 'Cross-agent drift for deploy-skill',
        message: 'SKILL.md differs between claude and codex.',
        locations: [{ path: '.claude/skills/deploy-skill/SKILL.md' }],
        suggestion: 'Sync copies or symlink to a single source.',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      },
      {
        id: 'd4e5f6a1b2c3',
        ruleId: 'RL-COL-03',
        pillar: 'trigger-clarity',
        severity: 'info',
        title: 'Missing negative boundary cues',
        message: 'deploy-skill lacks explicit exclusions.',
        locations: [{ path: '.claude/skills/deploy-skill/SKILL.md', line: 3 }],
        suggestion: 'Add a "Do not use for ..." sentence.',
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      },
    ],
    collisions: [
      {
        skillA: 'deploy-service',
        skillB: 'release-pipeline',
        score: 0.72,
        sharedTerms: ['deploy', 'release', 'service', 'pipeline'],
        sharedPhrases: ['deploy service'],
        severity: 'error',
        suggestion: 'Add explicit boundary cues separating deploys from release approvals.',
      },
    ],
    driftMatrix: [
      {
        skillName: 'deploy-skill',
        scope: 'project',
        status: 'drifted',
        agents: {
          claude: {
            status: 'synced',
            hashShort: '112233445566',
            bytes: 1200,
            path: '.claude/skills/deploy-skill/SKILL.md',
          },
          codex: {
            status: 'drifted',
            hashShort: 'ffeeddccbbaa',
            bytes: 1380,
            path: '.codex/skills/deploy-skill/SKILL.md',
          },
        },
        differingFiles: ['SKILL.md'],
      },
    ],
    dietPlan: [
      {
        rank: 1,
        ruleId: 'RL-TAX-02',
        title: 'Trim CLAUDE.md',
        action: 'Move walkthroughs to references/.',
        startupTokensSaved: 1900,
        onDemandTokensSaved: 0,
        severity: 'warn',
        targetPaths: ['CLAUDE.md'],
      },
    ],
    scanMeta: {
      scanTruncated: false,
      skippedSymlinkEscapes: 0,
      skippedTooLarge: [],
    },
    ...overrides,
  };
}

function assertValidSvg(svg: string, expectedWidth: number, expectedHeight?: number): void {
  expect(svg.startsWith('<svg ')).toBe(true);
  expect(svg.trimEnd().endsWith('</svg>')).toBe(true);
  expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  expect(svg).not.toMatch(/\bNaN\b/);
  expect(svg).not.toMatch(/\bundefined\b/);
  const vbMatch = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  expect(vbMatch).not.toBeNull();
  expect(Number(vbMatch![1])).toBe(expectedWidth);
  if (expectedHeight !== undefined) {
    expect(Number(vbMatch![2])).toBe(expectedHeight);
  }
  // Balanced core tags check
  const openGroups = (svg.match(/<g[\s>]/g) ?? []).length;
  const closeGroups = (svg.match(/<\/g>/g) ?? []).length;
  expect(openGroups).toBe(closeGroups);
  // Pure hex-based IDs check
  const idMatches = svg.matchAll(/\bid="([^"]+)"/g);
  for (const m of idMatches) {
    expect(m[1]).toMatch(/^rl-[a-z-]+-[0-9a-f]{12}$/);
  }
}

describe('SVG chart renderers', () => {
  it('renders crisp score gauge SVG with viewBox 0 0 640 200 and CSS var fallbacks', () => {
    const report = makeReport();
    const svg = renderScoreGaugeSvg(report.score);
    assertValidSvg(svg, 640, 200);
    expect(svg).toContain('GRADE C');
    expect(svg).toContain('Context Budget');
    expect(svg).toContain('Trigger Clarity');
    expect(svg).toContain('Rule Hygiene');
    expect(svg).toContain('Sync &amp; Structure');
    expect(svg).toContain('var(--rl-ink,');
    expect(svg).toContain('var(--rl-surface,');
  });

  it('renders context tax SVG for both small zoomed scale and >128k/200k scale', () => {
    const smallSvg = renderContextTaxSvg(makeReport().contextTax);
    assertValidSvg(smallSvg, 760, 200);
    expect(smallSvg).toContain('128k: 6.9%');
    expect(smallSvg).toContain('200k: 4.4%');
    expect(smallSvg).toContain('MCP Schemas (est.');
    expect(smallSvg).toContain('<pattern ');

    const largeTax = {
      ...makeReport().contextTax,
      projectInstructionsTokens: 110_000,
      measuredStartupTokens: 111_840,
      estimatedMcpTokens: 36_000,
      totalEstimatedStartupTokens: 147_840,
      pctOf128k: 115.5,
      pctOf200k: 73.9,
    };
    const largeSvg = renderContextTaxSvg(largeTax);
    assertValidSvg(largeSvg, 760, 200);
    expect(largeSvg).toContain('>128k</text>');
    expect(largeSvg).toContain('>200k</text>');
  });

  it('renders zero-collision state card and caps >10 collisions cleanly', () => {
    const emptySvg = renderCollisionsSvg([]);
    assertValidSvg(emptySvg, 760);
    expect(emptySvg).toContain('Zero Trigger Collisions Detected');

    const many: CollisionPair[] = Array.from({ length: 14 }, (_, i) => ({
      skillA: `skill-a-${i}`,
      skillB: `skill-b-${i}`,
      score: Math.min(0.99, 0.46 + i * 0.03),
      sharedTerms: ['term1', 'term2'],
      sharedPhrases: [],
      severity: i > 8 ? 'error' : 'warn',
      suggestion: 'Separate trigger descriptions.',
    }));
    const manySvg = renderCollisionsSvg(many);
    assertValidSvg(manySvg, 760);
    expect(manySvg).toContain('Showing top 10 highest-overlap pairs of 14');
    expect(manySvg).toContain('skill-a-13');
    expect(manySvg).not.toContain('skill-a-0 ');
  });
});

describe('HTML report renderer & CSP integrity', () => {
  it('computes REPORT_SCRIPT_CSP_HASH matching node:crypto sha256 base64 exactly', () => {
    const nodeHash = createHash('sha256')
      .update(Buffer.from(REPORT_INLINE_SCRIPT, 'utf8'))
      .digest('base64');
    expect(REPORT_SCRIPT_CSP_HASH).toBe(nodeHash);
    expect(REPORT_INLINE_SCRIPT).not.toContain('\r');
    expect(REPORT_INLINE_SCRIPT).not.toContain('</script>');
  });

  it('embeds exact inline script, valid JSON payload, all 3 SVGs, and respects theme option', () => {
    const lightHtml = renderHtmlReport(makeReport());
    expect(lightHtml).toContain('<html lang="en" data-theme="light">');
    expect(lightHtml).toContain(
      `content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${REPORT_SCRIPT_CSP_HASH}'; img-src data:; base-uri 'none'; form-action 'none';"`
    );
    expect(lightHtml).toContain(`<script>${REPORT_INLINE_SCRIPT}</script>`);
    expect(lightHtml).toContain('Privacy: Redacted');
    expect(lightHtml).toContain('Cross-Agent Sync Drift Matrix');
    expect(lightHtml).toContain('Ranked Diet Plan');
    expect(lightHtml).toContain('Findings Ledger');
    expect(lightHtml).toContain('viewBox="0 0 640 200"');
    expect(lightHtml).toContain('viewBox="0 0 760 200"');

    // Parse embedded JSON payload cleanly
    const jsonMatch = /<script type="application\/json" id="riglint-data">([\s\S]*?)<\/script>/.exec(
      lightHtml,
    );
    expect(jsonMatch).not.toBeNull();
    const parsed = JSON.parse(jsonMatch![1]) as RigLintReport;
    expect(parsed.redacted).toBe(true);
    expect(parsed.score.total).toBe(74);

    const darkHtml = renderHtmlReport(makeReport(), { theme: 'dark', title: 'Custom Title' });
    expect(darkHtml).toContain('<html lang="en" data-theme="dark">');
    expect(darkHtml).toContain('<title>Custom Title</title>');
  });

  it('keeps skills/riglint/SKILL.md compliant with riglint self-audit rules', () => {
    const skillMd = readFileSync(resolve(ROOT, 'skills/riglint/SKILL.md'), 'utf8');
    const catalogMd = readFileSync(
      resolve(ROOT, 'skills/riglint/references/rules-catalog.md'),
      'utf8',
    );
    const lines = skillMd.split('\n');
    expect(lines.length).toBeLessThan(120);
    expect(skillMd).toContain('name: riglint');
    const descMatch = /^description:\s*(.+)$/m.exec(skillMd);
    expect(descMatch).not.toBeNull();
    expect(descMatch![1].length).toBeLessThanOrEqual(280);
    expect(descMatch![1]).toContain(
      'Do NOT use for runtime malware or secret scanning — use SkillSpector instead.',
    );
    expect(skillMd).toContain('references/rules-catalog.md');
    expect(catalogMd).toContain('RL-TAX-01');
    expect(catalogMd).toContain('RL-DRF-03');
  });
});
