import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRiglintExtension } from '../src/pi/extension.js';
import type { PiCommandContext, PiExtensionAPI, PiToolDefinition } from '../src/pi/index.js';
import { TraceInputError } from '../src/types/runtime.js';
import { makeTraceReport } from './trace-fixtures.js';

// Track A/B modules are stubs in this worktree; inject fakes so the Pi entry
// layer can be tested without the real parser/analyzer.
const mocks = vi.hoisted(() => ({
  readTraceFile: vi.fn(),
  filterInventory: vi.fn((inventory: unknown) => inventory),
  analyzeRuntimeTrace: vi.fn(),
  redactTraceReport: vi.fn((report: unknown) => report),
}));

vi.mock('../src/trace/file.js', () => ({ readTraceFile: mocks.readTraceFile }));
vi.mock('../src/trace/fingerprint.js', () => ({
  filterInventory: mocks.filterInventory,
  computeBaselineFingerprint: vi.fn(() => '0123456789ab'),
}));
vi.mock('../src/trace/analyze.js', () => ({ analyzeRuntimeTrace: mocks.analyzeRuntimeTrace }));
vi.mock('../src/trace/redact.js', () => ({ redactTraceReport: mocks.redactTraceReport }));

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-trace-pi-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockPiApi() {
  const tools = new Map<string, PiToolDefinition>();
  const commands = new Map<string, { handler: (args: string, ctx?: PiCommandContext) => Promise<void> | void }>();
  const messages: Array<{ customType: string; content: string }> = [];
  const notifications: Array<{ message: string; level?: string }> = [];

  const api: PiExtensionAPI = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, cmd) {
      commands.set(name, cmd as never);
    },
    sendMessage(msg) {
      messages.push({ customType: msg.customType, content: msg.content });
    },
  };

  return { api, tools, commands, messages, notifications };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

beforeEach(() => {
  mocks.readTraceFile.mockReturnValue({ text: '{"event":"session_start"}\n', bytes: 25, physicalLines: 1 });
  mocks.filterInventory.mockImplementation((inventory: unknown) => inventory);
  mocks.analyzeRuntimeTrace.mockReturnValue(makeTraceReport());
  mocks.redactTraceReport.mockImplementation((report: unknown) => report);
});

function makeProject(): string {
  const proj = makeTempDir('riglint-trace-pi-proj-');
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Pi Trace Project\n\nKeep it small.\n', 'utf8');
  return proj;
}

describe('Pi riglint_runtime_trace tool registration', () => {
  it('registers exactly one trace tool with a file-path schema and valid snippet', () => {
    const { api, tools } = createMockPiApi();
    registerRiglintExtension(api);

    const traceTools = [...tools.values()].filter((t) => t.name === 'riglint_runtime_trace');
    expect(traceTools).toHaveLength(1);
    const tool = traceTools[0];
    expect(tool.promptSnippet.length).toBeGreaterThanOrEqual(10);
    expect(tool.promptSnippet.length).toBeLessThanOrEqual(120);
    const schema = tool.parameters as {
      additionalProperties: boolean;
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['tracePath']);
    expect(Object.keys(schema.properties).sort()).toEqual(['targetDir', 'tracePath']);
    // The Pi schema must NOT expose inline traceText.
    expect(schema.properties.traceText).toBeUndefined();
  });

  it('rejects empty and stdin "-" trace paths with fixed INVALID_ARGUMENTS', async () => {
    const { api, tools } = createMockPiApi();
    registerRiglintExtension(api);
    const tool = tools.get('riglint_runtime_trace')!;

    for (const tracePath of ['', '   ', '-']) {
      const res = await tool.execute('c1', { tracePath }, undefined, undefined, { cwd: process.cwd() });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('INVALID_ARGUMENTS');
    }
    expect(mocks.readTraceFile).not.toHaveBeenCalled();
  });

  it('maps TraceInputError codes and generic read failures to fixed error text', async () => {
    const { api, tools } = createMockPiApi();
    registerRiglintExtension(api);
    const tool = tools.get('riglint_runtime_trace')!;

    mocks.readTraceFile.mockImplementationOnce(() => {
      throw new TraceInputError('TRACE_TOO_LARGE');
    });
    const tooLarge = await tool.execute('c2', { tracePath: 'big.jsonl' }, undefined, undefined, {
      cwd: process.cwd(),
    });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.content[0].text).toMatch(/^TRACE_TOO_LARGE: /);

    mocks.readTraceFile.mockImplementationOnce(() => {
      throw new Error('permission denied');
    });
    const generic = await tool.execute('c3', { tracePath: 'x.jsonl' }, undefined, undefined, {
      cwd: process.cwd(),
    });
    expect(generic.isError).toBe(true);
    expect(generic.content[0].text).toMatch(/^TRACE_UNREADABLE: /);
  });

  it('reads a relative path against ctx.cwd and returns compacted redacted JSON', async () => {
    const proj = makeProject();
    const { api, tools } = createMockPiApi();
    registerRiglintExtension(api);
    const tool = tools.get('riglint_runtime_trace')!;

    const res = await tool.execute(
      'c4',
      { tracePath: 'traces/run.jsonl' },
      undefined,
      undefined,
      { cwd: proj },
    );
    expect(res.isError).toBeFalsy();
    expect(mocks.readTraceFile).toHaveBeenCalledWith(path.join(proj, 'traces', 'run.jsonl'));
    const body = JSON.parse(res.content[0].text) as {
      runtime: { totals: Record<string, number>; compacted: boolean };
    };
    expect(body.runtime.totals.totalSessions).toBe(2);
    expect(body.runtime.compacted).toBe(true);
    expect((res as { details?: { redacted?: boolean } }).details?.redacted).toBe(true);
  }, 15000);

  it('passes absolute tracePath and explicit targetDir through unchanged', async () => {
    const proj = makeProject();
    const { api, tools } = createMockPiApi();
    registerRiglintExtension(api);
    const tool = tools.get('riglint_runtime_trace')!;

    await tool.execute(
      'c5',
      { tracePath: '/tmp/absolute-trace.jsonl', targetDir: proj },
      undefined,
      undefined,
      { cwd: '/some/other/cwd' },
    );
    expect(mocks.readTraceFile).toHaveBeenCalledWith('/tmp/absolute-trace.jsonl');
    // The MCP pipeline received the explicit targetDir (scan succeeded via mock chain).
    expect(mocks.analyzeRuntimeTrace).toHaveBeenCalledTimes(1);
  });
});

describe('Pi riglint-trace command', () => {
  it('rejects --no-redact with a fixed error and never reads a file', async () => {
    const { api, commands, messages } = createMockPiApi();
    registerRiglintExtension(api);
    const cmd = commands.get('riglint-trace')!;

    await cmd.handler('trace.jsonl --no-redact', { cwd: process.cwd() });
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toContain('--no-redact');
    expect(messages[0].content).toContain('always redacted');
    expect(mocks.readTraceFile).not.toHaveBeenCalled();
  });

  it('prints usage for a missing path and rejects stdin "-"', async () => {
    const { api, commands, messages } = createMockPiApi();
    registerRiglintExtension(api);
    const cmd = commands.get('riglint-trace')!;

    await cmd.handler('', { cwd: process.cwd() });
    expect(messages[0].content).toContain('Usage: riglint-trace');

    await cmd.handler('-', { cwd: process.cwd() });
    expect(messages[1].content).toContain('stdin');
    expect(mocks.readTraceFile).not.toHaveBeenCalled();
  });

  it('runs the full pipeline and emits redacted Markdown', async () => {
    const proj = makeProject();
    const { api, commands, messages } = createMockPiApi();
    registerRiglintExtension(api);
    const cmd = commands.get('riglint-trace')!;

    await cmd.handler('run.jsonl', { cwd: proj });
    expect(messages).toHaveLength(1);
    const md = messages[0].content;
    expect(md).toContain('# Runtime trace report');
    expect(md).toContain('RL-RUN-03');
    expect(md).toContain('Static baseline summary');
    expect(mocks.readTraceFile).toHaveBeenCalledWith(path.join(proj, 'run.jsonl'));
    expect(mocks.analyzeRuntimeTrace).toHaveBeenCalledTimes(1);
    expect(mocks.redactTraceReport).toHaveBeenCalledTimes(1);
  });

  it('reports TraceInputError codes through the command output', async () => {
    const proj = makeProject();
    const { api, commands, messages } = createMockPiApi();
    registerRiglintExtension(api);
    const cmd = commands.get('riglint-trace')!;

    mocks.readTraceFile.mockImplementationOnce(() => {
      throw new TraceInputError('TRACE_LINE_LIMIT');
    });
    await cmd.handler('huge.jsonl', { cwd: proj });
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toContain('riglint-trace error: TRACE_LINE_LIMIT:');
  });

  it('uses ctx.ui.notify for errors when the API has no sendMessage sink', async () => {
    const proj = makeProject();
    const notifyCalls: Array<{ message: string; level: string }> = [];
    const tools = new Map<string, PiToolDefinition>();
    const commands = new Map<string, { handler: (args: string, ctx?: PiCommandContext) => Promise<void> | void }>();
    const api = {
      registerTool: (t: PiToolDefinition) => tools.set(t.name, t),
      registerCommand: (n: string, c: never) => commands.set(n, c),
    } as unknown as PiExtensionAPI;
    registerRiglintExtension(api);

    const ctx: PiCommandContext = {
      cwd: proj,
      ui: { notify: (message: string, level?: string) => notifyCalls.push({ message, level: level ?? 'info' }) },
    } as unknown as PiCommandContext;

    await commands.get('riglint-trace')!.handler('--no-redact', ctx);
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].level).toBe('error');
    expect(notifyCalls[0].message).toContain('--no-redact');
  });
});
