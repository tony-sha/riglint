import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RULE_METADATA } from '../src/types/index.js';
import type { PillarId, RuleId } from '../src/types/index.js';

const ROOT = resolve(import.meta.url.replace(/^file:\/\//, ''), '..', '..');

const EXPECTED_RULE_IDS: readonly RuleId[] = [
  'RL-TAX-01',
  'RL-TAX-02',
  'RL-TAX-03',
  'RL-TAX-04',
  'RL-TAX-05',
  'RL-COL-01',
  'RL-COL-02',
  'RL-COL-03',
  'RL-CON-01',
  'RL-REF-01',
  'RL-REF-02',
  'RL-SKL-01',
  'RL-SKL-02',
  'RL-SKL-03',
  'RL-SKL-04',
  'RL-DRF-01',
  'RL-DRF-02',
  'RL-DRF-03',
];

function readJson(relPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(ROOT, relPath), 'utf8')) as Record<string, unknown>;
}

describe('Frozen Wave-0 rule metadata & manifests', () => {
  it('defines exact 18 frozen RULE_METADATA entries with complete fields', () => {
    const keys = Object.keys(RULE_METADATA).sort();
    expect(keys).toEqual([...EXPECTED_RULE_IDS].sort());
    expect(keys).toHaveLength(18);

    const pillarCounts: Record<PillarId, number> = {
      'context-budget': 0,
      'trigger-clarity': 0,
      'rule-hygiene': 0,
      'sync-structure': 0,
    };

    for (const id of EXPECTED_RULE_IDS) {
      const meta = RULE_METADATA[id];
      expect(meta.id).toBe(id);
      expect(['error', 'warn', 'info']).toContain(meta.defaultSeverity);
      expect(meta.title.length).toBeGreaterThan(5);
      expect(meta.shortDescription.length).toBeGreaterThan(15);
      expect(meta.remediationSummary.length).toBeGreaterThan(15);
      expect(Object.isFrozen(meta)).toBe(true);
      pillarCounts[meta.pillar] += 1;
    }

    expect(pillarCounts).toEqual({
      'context-budget': 5,
      'trigger-clarity': 3,
      'rule-hygiene': 3,
      'sync-structure': 7,
    });
    expect(Object.isFrozen(RULE_METADATA)).toBe(true);
  });

  it('keeps package.json zero-dep, Node >=20, and synced with server.json', () => {
    const pkg = readJson('package.json') as {
      name: string;
      version: string;
      type: string;
      mcpName: string;
      dependencies: Record<string, string>;
      engines: { node: string };
      bin: Record<string, string>;
      files: string[];
      pi: { extensions: string[]; skills: string[] };
    };
    const srv = readJson('server.json') as {
      $schema: string;
      name: string;
      version: string;
      packages: Array<{
        registryType: string;
        identifier: string;
        version: string;
        transport: { type: string };
        packageArguments: Array<{ type: string; value: string }>;
      }>;
    };

    expect(pkg.type).toBe('module');
    expect(pkg.dependencies).toEqual({});
    expect(pkg.engines.node).toBe('>=20.0.0');
    expect(pkg.mcpName).toBe('io.github.tony-sha/riglint');
    expect(pkg.bin.riglint).toBe('dist/cli/index.js');
    expect(pkg.files).toEqual([
      'dist',
      'extensions',
      'skills',
      '.claude-plugin',
      'server.json',
      'README.md',
      'LICENSE',
    ]);
    expect(pkg.pi.extensions).toContain('./extensions/riglint.ts');
    expect(pkg.pi.skills).toContain('./skills/riglint');

    expect(srv.$schema).toContain('2025-12-11');
    expect(srv.name).toBe(pkg.mcpName);
    expect(srv.version).toBe(pkg.version);
    expect(srv.packages[0]).toMatchObject({
      registryType: 'npm',
      identifier: pkg.name,
      version: pkg.version,
      transport: { type: 'stdio' },
      packageArguments: [{ type: 'positional', value: 'mcp' }],
    });
  });

  it('validates glama.json and .claude-plugin manifests', () => {
    const glama = readJson('glama.json') as { $schema: string; maintainers: string[] };
    expect(glama.$schema).toContain('glama.ai');
    expect(glama.maintainers).toEqual(['tony-sha']);

    const plugin = readJson('.claude-plugin/plugin.json') as {
      name: string;
      version: string;
      skills: string;
    };
    const marketplace = readJson('.claude-plugin/marketplace.json') as {
      name: string;
      plugins: Array<{ name: string; version: string; skills: string[] }>;
    };
    const pkg = readJson('package.json') as { version: string };

    expect(plugin.name).toBe('riglint');
    expect(plugin.version).toBe(pkg.version);
    expect(plugin.skills).toBe('./skills/riglint');

    expect(marketplace.name).toBe('riglint');
    expect(marketplace.plugins[0].name).toBe('riglint');
    expect(marketplace.plugins[0].version).toBe(pkg.version);
    expect(marketplace.plugins[0].skills).toContain('./skills/riglint');
  });

  it('enforces browser-safe core boundary in tsconfig.core.json', () => {
    const coreTsconfig = readJson('tsconfig.core.json') as {
      compilerOptions: { types: string[]; lib: string[] };
      include: string[];
    };
    expect(coreTsconfig.compilerOptions.types).toEqual([]);
    expect(coreTsconfig.compilerOptions.lib).toEqual(['ES2022']);
    expect(coreTsconfig.include).toEqual([
      'src/types/**/*.ts',
      'src/utils/**/*.ts',
      'src/i18n/**/*.ts',
      'src/analyze/**/*.ts',
      'src/presets/**/*.ts',
      'src/render/**/*.ts',
      'src/format/**/*.ts',
      'src/index.ts',
    ]);
  });
});
