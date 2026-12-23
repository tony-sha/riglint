import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanRig } from '../src/discover/index.js';
import { AdapterError, readMcpServerLaunchSpec } from '../src/adapters/index.js';
import { parseTomlMcpServers } from '../src/utils/toml-mcp.js';
import { resolveMcpTransport } from '../src/utils/mcp-transport.js';
import type { McpServerRecord, RigInventory } from '../src/types/inventory.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function writeFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function serverByName(inv: RigInventory, name: string): McpServerRecord {
  const server = inv.mcpServers.find((entry) => entry.name === name);
  if (!server) throw new Error(`missing server ${name}`);
  return server;
}

function expectNoCommand(inv: RigInventory, name: string): void {
  try {
    readMcpServerLaunchSpec(inv, serverByName(inv, name), { env: {} });
    throw new Error(`expected MCP_PROBE_NO_COMMAND for ${name}`);
  } catch (err) {
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('MCP_PROBE_NO_COMMAND');
  }
}

describe('resolveMcpTransport shared transport resolver', () => {
  it.each([
    [null, 'node', null, 'stdio'],
    [null, '  node  ', null, 'stdio'],
    [null, '', null, 'unknown'],
    [null, '   \t\n ', null, 'unknown'],
    [null, null, '   ', 'unknown'],
    [null, '   ', 'https://example.invalid/mcp', 'http'],
    [null, null, 'https://example.invalid/mcp', 'http'],
    [null, null, 'https://example.invalid/sse', 'sse'],
    [null, null, 'https://example.invalid/sse/', 'sse'],
    [null, null, 'https://example.invalid/sse?x=1', 'sse'],
    ['stdio', 'node', 'https://example.invalid/sse', 'stdio'],
    [' LOCAL ', 'node', null, 'stdio'],
    ['Remote', 'node', null, 'http'],
    ['  HTTP  ', 'node', null, 'http'],
    ['streamable-http', null, null, 'http'],
    ['streamable_http', null, null, 'http'],
    [' SSE ', 'node', 'https://example.invalid/mcp', 'sse'],
    ['unknown-mode', null, 'https://example.invalid/mcp', 'http'],
    ['unknown-mode', '   ', 'https://example.invalid/mcp', 'http'],
  ])(
    'explicit=%j command=%j url=%j -> %s',
    (explicit, command, url, expected) => {
      expect(resolveMcpTransport(explicit, command, url)).toBe(expected);
    },
  );
});

describe('JSON and TOML transport parity and launchability', () => {
  it('aligns JSON parser, launch reader, and shared resolver', () => {
    const home = makeTempDir('riglint-transport-json-home-');
    const project = makeTempDir('riglint-transport-json-proj-');
    const node = process.execPath;
    writeFile(
      project,
      '.mcp.json',
      `${JSON.stringify(
        {
          mcpServers: {
            localAlias: {
              type: '  LOCAL ',
              command: node,
              args: ['ok'],
            },
            remoteAlias: {
              type: ' Remote ',
              command: node,
            },
            transportSse: {
              transport: '  SSE  ',
              command: node,
            },
            blankCommand: {
              command: '   \t ',
              url: 'https://example.invalid/mcp',
            },
            blankBoth: {
              command: '  ',
              url: '   ',
            },
            urlSse: {
              url: 'https://example.invalid/sse/',
            },
            urlHttp: {
              serverUrl: 'https://example.invalid/mcp',
            },
            explicitStdioWithUrl: {
              type: ' stdio ',
              command: node,
              args: ['ok2'],
              url: 'https://example.invalid/mcp',
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const inv = scanRig({ projectRoot: project, homeDir: home, env: {} });
    const cases: Array<[string, string]> = [
      ['localAlias', 'stdio'],
      ['remoteAlias', 'http'],
      ['transportSse', 'sse'],
      ['blankCommand', 'http'],
      ['blankBoth', 'unknown'],
      ['urlSse', 'sse'],
      ['urlHttp', 'http'],
      ['explicitStdioWithUrl', 'stdio'],
    ];
    for (const [name, expected] of cases) {
      const server = serverByName(inv, name);
      expect(server.transport, name).toBe(expected);
      const raw = JSON.parse(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8')).mcpServers[name];
      expect(
        server.transport,
        `${name} parser matches shared resolver`,
      ).toBe(resolveMcpTransport(raw.type ?? raw.transport ?? null, raw.command ?? null, raw.url ?? raw.serverUrl ?? null));
    }

    expect(serverByName(inv, 'blankCommand').commandDisplay).toBeNull();
    expect(serverByName(inv, 'blankBoth').commandDisplay).toBeNull();
    expect(serverByName(inv, 'localAlias').commandDisplay).toBe(path.basename(node));

    expect(readMcpServerLaunchSpec(inv, serverByName(inv, 'localAlias'), { env: {} }).args).toEqual(['ok']);
    expect(
      readMcpServerLaunchSpec(inv, serverByName(inv, 'explicitStdioWithUrl'), { env: {} }).args,
    ).toEqual(['ok2']);
    for (const name of [
      'remoteAlias',
      'transportSse',
      'blankCommand',
      'blankBoth',
      'urlSse',
      'urlHttp',
    ]) {
      expectNoCommand(inv, name);
    }
  });

  it('aligns TOML parser, launch reader, and shared resolver', () => {
    const home = makeTempDir('riglint-transport-toml-home-');
    const project = makeTempDir('riglint-transport-toml-proj-');
    const node = process.execPath;
    const quote = (value: string) => JSON.stringify(value);
    const toml = [
      '[mcp_servers.local_alias]',
      'type = "  LOCAL "',
      `command = ${quote(node)}`,
      'args = ["ok"]',
      '',
      '[mcp_servers.remote_alias]',
      'transport = " Remote "',
      `command = ${quote(node)}`,
      '',
      '[mcp_servers.blank_cmd]',
      'command = "   "',
      'url = "https://example.invalid/mcp"',
      '',
      '[mcp_servers.blank_both]',
      'command = " "',
      'url = " "',
      '',
      '[mcp_servers.url_sse]',
      'url = "https://example.invalid/sse"',
      '',
      '[mcp_servers.explicit_sse]',
      'type = "SSE"',
      `command = ${quote(node)}`,
      '',
      '[mcp_servers.explicit_stdio]',
      'type = " StdIo "',
      `command = ${quote(node)}`,
      'args = ["ok2"]',
      'url = "https://example.invalid/mcp"',
      '',
    ].join('\n');
    writeFile(home, '.codex/config.toml', toml);

    const parsed = parseTomlMcpServers(toml);
    const byName = new Map(parsed.entries.map((entry) => [entry.name, entry]));
    const rawByName: Record<string, [string | null, string | null, string | null]> = {
      local_alias: ['  LOCAL ', node, null],
      remote_alias: [' Remote ', node, null],
      blank_cmd: [null, '   ', 'https://example.invalid/mcp'],
      blank_both: [null, ' ', ' '],
      url_sse: [null, null, 'https://example.invalid/sse'],
      explicit_sse: ['SSE', node, null],
      explicit_stdio: [' StdIo ', node, 'https://example.invalid/mcp'],
    };
    const cases: Array<[string, string]> = [
      ['local_alias', 'stdio'],
      ['remote_alias', 'http'],
      ['blank_cmd', 'http'],
      ['blank_both', 'unknown'],
      ['url_sse', 'sse'],
      ['explicit_sse', 'sse'],
      ['explicit_stdio', 'stdio'],
    ];
    for (const [name, expected] of cases) {
      const entry = byName.get(name);
      expect(entry, name).toBeDefined();
      expect(entry!.transport, name).toBe(expected);
      const [explicit, command, url] = rawByName[name];
      expect(
        entry!.transport,
        `${name} parser matches shared resolver`,
      ).toBe(resolveMcpTransport(explicit, command, url));
    }
    expect(byName.get('blank_cmd')?.commandDisplay).toBeNull();
    expect(byName.get('blank_both')?.commandDisplay).toBeNull();

    const inv = scanRig({ projectRoot: project, homeDir: home, env: {} });
    const launchLocal = readMcpServerLaunchSpec(inv, serverByName(inv, 'local_alias'), { env: {} });
    expect(launchLocal.command).toBe(node);
    expect(launchLocal.args).toEqual(['ok']);
    const launchStdio = readMcpServerLaunchSpec(inv, serverByName(inv, 'explicit_stdio'), { env: {} });
    expect(launchStdio.args).toEqual(['ok2']);
    for (const name of ['remote_alias', 'blank_cmd', 'blank_both', 'url_sse', 'explicit_sse']) {
      expectNoCommand(inv, name);
    }
  });
});
