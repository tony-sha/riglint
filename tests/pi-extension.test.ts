import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import loadRiglintExtension from '../extensions/riglint.js';
import { registerRiglintExtension, type PiCommandDefinition, type PiExtensionAPI, type PiToolDefinition } from '../src/pi/index.js';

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

  it('dual-path extensions/riglint.ts loader registers the extension cleanly', async () => {
    const { api, tools, commands } = createMockPiApi();
    await loadRiglintExtension(api);
    expect(tools.size).toBe(5);
    expect(commands.size).toBe(3);
  });
});
