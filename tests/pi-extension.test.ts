import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import loadRiglintExtension from '../extensions/riglint.js';
import { registerRiglintExtension, type PiCommandDefinition, type PiExtensionAPI, type PiToolDefinition } from '../src/pi/index.js';
import { sha256Hex, shortHash } from '../src/utils/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-pi-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.RIGLINT_OUTPUT_DIR;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockPiApi() {
  const tools = new Map<string, PiToolDefinition>();
  const commands = new Map<string, PiCommandDefinition>();
  const messages: Array<{ customType: string; content: string }> = [];

  const api: PiExtensionAPI = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, cmd) {
      commands.set(name, cmd);
    },
    sendMessage(msg) {
      messages.push({ customType: msg.customType, content: msg.content });
    },
  };

  return { api, tools, commands, messages };
}

describe('Native Pi 1.10.0 extension', () => {
  it('registers 5 concise promptSnippet tools and /riglint + /riglint-plan + /riglint-trace commands', async () => {
    const { api, tools, commands, messages } = createMockPiApi();
    registerRiglintExtension(api);

    expect([...tools.keys()]).toEqual([
      'riglint_audit',
      'riglint_context_tax',
      'riglint_skill_collisions',
      'riglint_export_report',
      'riglint_runtime_trace',
    ]);
    for (const tool of tools.values()) {
      expect(tool.promptSnippet.length).toBeGreaterThan(10);
      expect(tool.promptSnippet.length).toBeLessThanOrEqual(120);
    }

    expect([...commands.keys()]).toEqual(['riglint', 'riglint-plan', 'riglint-trace']);

    // Default fail-closed write sandbox when RIGLINT_OUTPUT_DIR is unset
    const exportTool = tools.get('riglint_export_report')!;
    const res = await exportTool.execute('call-1', { outputPath: 'out.html', format: 'html' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('WRITE_DISABLED');

    // Run /riglint slash command on a temp repo with isolated HOME
    const proj = makeTempDir();
    const fakeHome = makeTempDir('riglint-pi-home-');
    const prevHome = process.env.HOME;
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.HOME = fakeHome;
    process.env.CLAUDE_CONFIG_DIR = path.join(fakeHome, '.claude');
    process.env.CODEX_HOME = path.join(fakeHome, '.codex');
    try {
      fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Test\n\nKeep code simple.\n', 'utf8');
      await commands.get('riglint')!.handler('', { cwd: proj });
      expect(messages.length).toBe(1);
      expect(messages[0].content).toContain('riglint');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it('passes measurements through audit and context_tax with effective values and fixed invalid errors', async () => {
    const { api, tools } = createMockPiApi();
    registerRiglintExtension(api);
    const proj = makeTempDir();
    const fakeHome = makeTempDir('riglint-pi-home-');
    const prevHome = process.env.HOME;
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.HOME = fakeHome;
    process.env.CLAUDE_CONFIG_DIR = path.join(fakeHome, '.claude');
    process.env.CODEX_HOME = path.join(fakeHome, '.codex');
    try {
      fs.writeFileSync(
        path.join(proj, '.mcp.json'),
        JSON.stringify({ mcpServers: { demo: { command: '/usr/bin/node', args: ['server.js'] } } }),
        'utf8',
      );
      const id = shortHash('project:claude:.mcp.json:demo');
      const measurement = {
        serverRef: shortHash(`mcp:${id}`),
        configHash: sha256Hex(JSON.stringify({ cmd: '/usr/bin/node', args: ['server.js'], urlOriginPath: null })),
        transport: 'stdio',
        ok: true,
        toolCount: 3,
        schemaTokenEstimate: 8047,
        tokenEstimatorVersion: 'heuristic-v1',
        probedAt: '2026-01-02T03:04:05.000Z',
      };
      for (const name of ['riglint_audit', 'riglint_context_tax']) {
        const tool = tools.get(name)!;
        const res = await tool.execute('call-m', {
          targetDir: proj,
          projectOnly: true,
          deterministic: true,
          measurements: [measurement],
        });
        expect(res.isError).not.toBe(true);
        const payload = JSON.parse(res.content[0].text) as {
          contextTax: {
            effectiveMcpTokens: number;
            effectiveTotalStartupTokens: number;
            mcpMeasurement: { staticTotalStartupTokens: number; staticMcpTokens: number };
          };
        };
        expect(payload.contextTax.effectiveMcpTokens).toBe(8047);
        expect(payload.contextTax.effectiveTotalStartupTokens).toBe(8047);
        expect(payload.contextTax.mcpMeasurement.staticTotalStartupTokens).toBe(1800);
        expect(payload.contextTax.mcpMeasurement.staticMcpTokens).toBe(1800);
        const invalid = await tool.execute('call-bad', {
          targetDir: proj,
          projectOnly: true,
          measurements: [{ serverRef: 'bad', secret: 'PI_SECRET_VALUE' }],
        });
        expect(invalid.isError).toBe(true);
        expect(invalid.content[0].text).toContain('MEASUREMENTS_INVALID');
        expect(invalid.content[0].text).not.toContain('PI_SECRET_VALUE');
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it('dual-path extensions/riglint.ts loader registers the extension cleanly', async () => {
    const { api, tools, commands } = createMockPiApi();
    await loadRiglintExtension(api);
    expect(tools.size).toBe(5);
    expect(commands.size).toBe(3);
  });
});
