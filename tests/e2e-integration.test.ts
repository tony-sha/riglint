import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPORT_SCRIPT_CSP_HASH } from '../src/index.js';
import { auditInventory } from '../src/analyze/index.js';
import { runCli } from '../src/cli/commands.js';
import { PRESET_NAMES, getPresetInventory } from '../src/presets/index.js';
import { analyzeParsedTrace } from '../src/trace/analyze.js';
import { computeBaselineFingerprint } from '../src/trace/fingerprint.js';
import { parseTraceText } from '../src/trace/parse.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';
import { buildTraceSample } from '../site/trace-samples.js';

const REPO_ROOT = path.resolve(import.meta.url.startsWith('file:') ? new URL('..', import.meta.url).pathname : process.cwd());

describe('E2E integration, security boundaries & dogfooding', () => {
  it('site/index.html CSP hash matches REPORT_SCRIPT_CSP_HASH with zero unsafe-inline in script-src', () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'site', 'index.html'), 'utf8');
    const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
    expect(cspMatch).not.toBeNull();
    const scriptSrc = cspMatch![1].match(/script-src\s+([^;]+)/i)?.[1] ?? '';
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).toContain(`'sha256-${REPORT_SCRIPT_CSP_HASH}'`);
  });

  it('site/app.ts contains zero innerHTML usages and iframe uses opaque sandbox', () => {
    const appTs = fs.readFileSync(path.join(REPO_ROOT, 'site', 'app.ts'), 'utf8');
    expect(appTs).not.toMatch(/\.innerHTML\s*=/);
    expect(appTs).not.toMatch(/outerHTML|insertAdjacentHTML|document\.write/);

    const html = fs.readFileSync(path.join(REPO_ROOT, 'site', 'index.html'), 'utf8');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).toContain('data-mode="trace"');
    expect(html).toContain('id="pg-trace-editor"');
    expect(html).toContain('id="trace-report-frame"');
    expect(appTs).toContain('analyzeParsedTrace');
    expect(appTs).toContain('renderTraceHtmlReport');
  });

  describe('site runtime trace samples', () => {
    for (const preset of PRESET_NAMES) {
      it(`parses and analyzes all synthetic trace presets for ${preset}`, () => {
        const inventory = getPresetInventory(preset);
        const baseline = auditInventory(inventory, {
          lang: 'en',
          generatedAt: null,
          toolVersion: '0.2.1',
        });
        const fingerprint = computeBaselineFingerprint(inventory);
        const build = (tracePreset: 'clean-matched' | 'mcp-incident' | 'mismatch-dropped') =>
          buildTraceSample({
            preset: tracePreset,
            inventory,
            baseline,
            fingerprint,
            tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
          });
        const analyze = (text: string) =>
          analyzeParsedTrace(parseTraceText(text), {
            baseline,
            baselineInventory: inventory,
            fullInventory: inventory,
            locale: 'en',
          });

        const clean = analyze(build('clean-matched'));
        expect(clean.runtime.traceMeta.baselineStatus).toBe('matched');
        expect(clean.runtime.droppedEvents.total).toBe(0);
        expect(clean.runtime.coverage.completeSessions).toBe(1);
        expect(clean.runtime.findings).toEqual([]);

        const incident = analyze(build('mcp-incident'));
        const ruleIds = new Set(incident.runtime.findings.map((finding) => finding.ruleId));
        expect(incident.runtime.traceMeta.baselineStatus).toBe('matched');
        expect(ruleIds.has('RL-RUN-01')).toBe(true);
        expect(ruleIds.has('RL-RUN-03')).toBe(true);
        expect(ruleIds.has('RL-RUN-04')).toBe(true);
        expect(ruleIds.has('RL-RUN-06')).toBe(true);
        if (baseline.collisions.length > 0) {
          expect(ruleIds.has('RL-RUN-02')).toBe(true);
        }
        const primaryAgent = inventory.instructions[0]?.agent ?? 'claude';
        const enabledMcps = inventory.mcpServers.filter(
          (server) => server.agent === primaryAgent && server.enabled,
        );
        // The incident sample leaves one enabled stdio MCP unused. URL
        // transports (http/sse) are not observable and must not trigger it.
        if (enabledMcps.some((server) => server.transport === 'stdio')) {
          expect(ruleIds.has('RL-RUN-05')).toBe(true);
        }

        const mismatch = analyze(build('mismatch-dropped'));
        expect(mismatch.runtime.traceMeta.baselineStatus).toBe('mismatch');
        expect(mismatch.runtime.droppedEvents.total).toBe(2);
        expect(mismatch.runtime.findings).toEqual([]);
        expect(
          mismatch.runtime.diagnostics.some((diagnostic) => diagnostic.code === 'baseline_mismatch'),
        ).toBe(true);
      });
    }
  });

  it('src/index.ts and browser-safe modules have zero node:* imports', () => {
    const checkDirs = ['src/types', 'src/utils', 'src/i18n', 'src/analyze', 'src/presets', 'src/render', 'src/format'];
    const files: string[] = [path.join(REPO_ROOT, 'src/index.ts')];
    for (const d of checkDirs) {
      const full = path.join(REPO_ROOT, d);
      for (const entry of fs.readdirSync(full)) {
        if (entry.endsWith('.ts')) files.push(path.join(full, entry));
      }
    }
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/from\s+['"]node:/);
    }
  });

  it('passes self-audit dogfooding on repo root (--project-only --strict --min-score 95)', async () => {
    let stdout = '';
    let stderr = '';
    const code = await runCli(
      ['--project-only', '--strict', '--min-score', '95', '--json', '--deterministic', REPO_ROOT],
      {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
        isTty: false,
        env: { NO_COLOR: '1' },
        cwd: REPO_ROOT,
      },
    );
    expect(stderr).toBe('');
    const report = JSON.parse(stdout) as {
      score: { total: number; grade: string };
      summary: { errors: number; warnings: number };
      findings: Array<{ ruleId: string; severity: string; message: string; locations: Array<{ path: string }> }>;
    };
    expect(code, JSON.stringify(report.findings, null, 2)).toBe(0);
    expect(report.score.total).toBeGreaterThanOrEqual(95);
    expect(report.summary.errors).toBe(0);
  });
});
