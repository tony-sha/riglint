import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdapterError,
  createAdapterContext,
  watchTrace,
  type TraceWatchOptions,
  type TraceWatchResult,
} from '../src/adapters/index.js';
import { formatTraceTerminalReport } from '../src/format/trace-terminal.js';
import type { AdapterErrorCode } from '../src/types/adapters.js';
import type { RigLintTraceReport, TraceInputError as TraceInputErrorType } from '../src/types/runtime.js';
import { TraceInputError } from '../src/types/runtime.js';
import { shortHash } from '../src/utils/hash.js';

const MAX_BYTES = 10 * 1024 * 1024;

let workRoot: string;
let projectDir: string;
let fakeHome: string;
let env: Record<string, string | undefined>;
let tracePath: string;
let ctx: ReturnType<typeof createAdapterContext>;
let dirCounter = 0;

function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(workRoot, `${label}-${dirCounter}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function makeProject(label: string, instruction = '# Instructions\n'): string {
  const root = freshDir(label);
  mkdirSync(join(root, '.claude', 'skills', 'demo-skill'), { recursive: true });
  writeFileSync(join(root, '.claude', 'CLAUDE.md'), instruction);
  writeFileSync(
    join(root, '.claude', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n'
  );
  writeFileSync(
    join(root, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: 'npx', args: ['-y', 'alpha'] },
      },
    })
  );
  return root;
}

function newTrace(): string {
  const dir = freshDir('trace');
  return join(dir, 'trace.jsonl');
}

function eventLine(
  kind: string,
  sessionId: string,
  sequence: number,
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    schemaVersion: 1,
    eventId: shortHash(`event:${sessionId}:${sequence}`),
    sessionId,
    sequence,
    kind,
    ...extra,
  });
}

function startLine(
  sessionId = 'sess-1',
  fingerprint = ctx.baselineFingerprint,
  extra: Record<string, unknown> = {}
): string {
  return eventLine('session_start', sessionId, 0, {
    agent: 'claude',
    baselineFingerprint: fingerprint,
    tokenEstimatorVersion: ctx.tokenEstimatorVersion,
    ...extra,
  });
}

function endLine(sessionId = 'sess-1', sequence = 1, status = 'ok'): string {
  return eventLine('session_end', sessionId, sequence, { status });
}

function completeSession(
  sessionId = 'sess-1',
  fingerprint = ctx.baselineFingerprint
): string {
  return `${startLine(sessionId, fingerprint)}\n${endLine(sessionId, 1)}\n`;
}

function skillLine(
  sessionId: string,
  sequence: number,
  extra: Record<string, unknown> = {}
): string {
  return eventLine('skill_activated', sessionId, sequence, {
    skillId: ctx.fullInventory.skills.find((s) => s.name === 'demo-skill')!.id,
    activationMode: 'trigger',
    ...extra,
  });
}

function mcpCalledLine(
  sessionId: string,
  sequence: number,
  extra: Record<string, unknown> = {}
): string {
  return eventLine('mcp_called', sessionId, sequence, {
    mcpServerId: ctx.fullInventory.mcpServers.find((s) => s.name === 'alpha')!.id,
    ok: true,
    durationMs: 10,
    ...extra,
  });
}

async function expectWatchError(
  promise: Promise<TraceWatchResult>,
  code: AdapterErrorCode
): Promise<AdapterError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AdapterError);
  expect(caught).not.toBeInstanceOf(TraceInputError);
  const error = caught as AdapterError;
  expect(error.code).toBe(code);
  expect(error.name).toBe('AdapterError');
  expect(error.message.length).toBeGreaterThan(0);
  expect(error.message.length).toBeLessThan(120);
  expect(error.message).not.toMatch(/[\r\n]/);
  return error;
}

function baseOptions(overrides: Partial<TraceWatchOptions> = {}): TraceWatchOptions {
  return {
    tracePath,
    projectDir,
    env,
    ...overrides,
  };
}

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

beforeAll(() => {
  workRoot = realpathSync(mkdtempSync(join(tmpdir(), 'riglint-watch-test-')));
  fakeHome = freshDir('home');
  env = { HOME: fakeHome };
  projectDir = makeProject('project');
  ctx = createAdapterContext({ projectDir, homeDir: fakeHome, env });
});

beforeEach(() => {
  tracePath = newTrace();
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

describe('watchTrace validation', () => {
  it('rejects invalid arguments before creating context or reading files', async () => {
    const badProject = join(workRoot, 'missing-project');
    const invalidOverrides: Array<Partial<TraceWatchOptions>> = [
      { tracePath: '' },
      { tracePath: '-' },
      { tracePath: 'a\0b' },
      { tracePath: 123 as unknown as string },
      { projectOnly: true, globalOnly: true },
      { projectOnly: 'yes' as unknown as boolean },
      { globalOnly: 1 as unknown as boolean },
      { intervalMs: 19 },
      { intervalMs: 60001 },
      { intervalMs: 20.5 },
      { intervalMs: '20' as unknown as number },
      { intervalMs: Number.NaN },
      { maxUpdates: 0 },
      { maxUpdates: -1 },
      { maxUpdates: 1.5 },
      { maxUpdates: '1' as unknown as number },
      { once: true, maxUpdates: 2 },
      { once: 'true' as unknown as boolean },
      { json: 'true' as unknown as boolean },
      { locale: 'fr' as unknown as 'en' },
      { onUpdate: 'nope' as unknown as () => void },
      { sleep: 'nope' as unknown as () => Promise<void> },
    ];
    for (const override of invalidOverrides) {
      await expectWatchError(
        watchTrace({
          ...baseOptions({ projectDir: badProject }),
          ...override,
        }),
        'WATCH_INVALID_ARGUMENT'
      );
    }
    await expectWatchError(
      watchTrace(null as unknown as TraceWatchOptions),
      'WATCH_INVALID_ARGUMENT'
    );
  });

  it('maps invalid projectDir to ADAPTER_INVALID_ARGUMENT and pre-aborted signals to zero updates', async () => {
    writeFileSync(tracePath, completeSession('sess-invalid-project'));
    await expectWatchError(
      watchTrace(
        baseOptions({
          projectDir: join(workRoot, 'missing-project-2'),
          once: true,
          json: true,
        })
      ),
      'ADAPTER_INVALID_ARGUMENT'
    );

    const controller = new AbortController();
    controller.abort();
    const result = await watchTrace(
      baseOptions({
        projectDir: join(workRoot, 'missing-project-3'),
        tracePath: join(workRoot, 'missing-trace'),
        once: true,
        signal: controller.signal,
        onUpdate: () => {
          throw new Error('onUpdate should not run');
        },
      })
    );
    expect(result).toEqual({ updates: 0 });
  });
});

describe('watchTrace once mode', () => {
  it('emits one empty report for an empty file', async () => {
    writeFileSync(tracePath, '');
    const outputs: Array<{ text: string; report: RigLintTraceReport }> = [];
    const result = await watchTrace(
      baseOptions({
        once: true,
        json: true,
        onUpdate: (text, report) => outputs.push({ text, report }),
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(outputs).toHaveLength(1);
    const { text, report } = outputs[0];
    expect(text).toBe(JSON.stringify(report));
    expect(text.endsWith('\n')).toBe(false);
    expect(report.redacted).toBe(true);
    expect(report.runtime.traceMeta.acceptedEvents).toBe(0);
    expect(report.runtime.traceMeta.totalSessions).toBe(0);
    expect(report.runtime.traceMeta.baselineStatus).toBe('none');
  });

  it('analyzes a complete trace in JSON and terminal mode without leaking raw values', async () => {
    const secretSession = 'session-RAW-SECRET-123';
    const lines = [
      startLine(secretSession),
      skillLine(secretSession, 1),
      mcpCalledLine(secretSession, 2, {
        ok: false,
        failureCode: 'tool_error',
        durationMs: 600_000,
      }),
      endLine(secretSession, 3),
    ];
    writeFileSync(tracePath, `${lines.join('\n')}\n`);

    let jsonText = '';
    let jsonReport: RigLintTraceReport | null = null;
    const jsonResult = await watchTrace(
      baseOptions({
        once: true,
        json: true,
        onUpdate: (text, report) => {
          jsonText = text;
          jsonReport = report;
        },
      })
    );
    expect(jsonResult).toEqual({ updates: 1 });
    expect(jsonReport).not.toBeNull();
    const report = jsonReport as unknown as RigLintTraceReport;
    expect(jsonText).toBe(JSON.stringify(report));
    expect(jsonText.endsWith('\n')).toBe(false);
    expect(report.redacted).toBe(true);
    expect(report.runtime.traceMeta).toMatchObject({
      acceptedEvents: 4,
      totalSessions: 1,
      completeSessions: 1,
      incompleteSessions: 0,
      baselineStatus: 'matched',
    });
    expect(report.runtime.eventCounts).toMatchObject({
      session_start: 1,
      skill_activated: 1,
      mcp_called: 1,
      session_end: 1,
      total: 4,
    });
    expect(report.runtime.skillActivations).toHaveLength(1);
    expect(report.runtime.skillActivations[0].activations).toBe(1);
    expect(report.runtime.mcpStats).toHaveLength(1);
    expect(report.runtime.mcpStats[0]).toMatchObject({
      calls: 1,
      callFailures: 1,
      unknown: false,
    });
    expect(report.runtime.sessions).toHaveLength(1);
    expect(report.runtime.sessions[0].sessionRef).not.toContain('RAW-SECRET');
    for (const forbidden of [secretSession, tracePath, projectDir, 'RAW-SECRET']) {
      expect(jsonText).not.toContain(forbidden);
    }

    let terminalText = '';
    let terminalReport: RigLintTraceReport | null = null;
    const terminalResult = await watchTrace(
      baseOptions({
        once: true,
        json: false,
        onUpdate: (text, value) => {
          terminalText = text;
          terminalReport = value;
        },
      })
    );
    expect(terminalResult).toEqual({ updates: 1 });
    expect(terminalText).toBe(
      formatTraceTerminalReport(terminalReport as unknown as RigLintTraceReport, {
        lang: 'en',
        color: false,
      })
    );
    expect(terminalText).not.toContain('\u001b[');
    expect(terminalText).toContain(report.runtime.sessions[0].sessionRef);
    for (const forbidden of [secretSession, tracePath, projectDir, 'RAW-SECRET']) {
      expect(terminalText).not.toContain(forbidden);
    }

    let repeatText = '';
    await watchTrace(
      baseOptions({
        once: true,
        onUpdate: (text) => {
          repeatText = text;
        },
      })
    );
    expect(repeatText).toBe(terminalText);
  });

  it('supports zh-CN terminal output', async () => {
    writeFileSync(tracePath, completeSession('sess-zh'));
    let enText = '';
    let zhText = '';
    let zhReport: RigLintTraceReport | null = null;
    await watchTrace(
      baseOptions({
        once: true,
        locale: 'en',
        onUpdate: (text) => {
          enText = text;
        },
      })
    );
    const result = await watchTrace(
      baseOptions({
        once: true,
        locale: 'zh-CN',
        onUpdate: (text, report) => {
          zhText = text;
          zhReport = report;
        },
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(zhText).not.toBe(enText);
    expect(/[\u4e00-\u9fff]/.test(zhText)).toBe(true);
    expect(zhText).toBe(
      formatTraceTerminalReport(zhReport as unknown as RigLintTraceReport, {
        lang: 'zh-CN',
        color: false,
      })
    );
  });

  it('allows once with maxUpdates=1 and returns one update', async () => {
    writeFileSync(tracePath, completeSession('sess-once-max'));
    let updates = 0;
    const result = await watchTrace(
      baseOptions({
        once: true,
        maxUpdates: 1,
        json: true,
        onUpdate: () => {
          updates += 1;
        },
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(updates).toBe(1);
  });

  it('handles invalid UTF-8 lines consistently with the phase-1 decoder', async () => {
    const valid = Buffer.from(completeSession('sess-utf8'), 'utf8');
    const invalid = Buffer.from([0xff, 0xfe, 0x0a]);
    writeFileSync(tracePath, Buffer.concat([invalid, valid]));
    let report: RigLintTraceReport | null = null;
    const result = await watchTrace(
      baseOptions({
        once: true,
        json: true,
        onUpdate: (_text, value) => {
          report = value;
        },
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(report).not.toBeNull();
    expect((report as unknown as RigLintTraceReport).runtime.traceMeta.acceptedEvents).toBe(2);
    expect(
      (report as unknown as RigLintTraceReport).runtime.traceMeta.completeSessions
    ).toBe(1);
  });

  it('maps missing, directory, non-directory parent and unreadable files to fixed codes', async () => {
    const missing = await expectWatchError(
      watchTrace(baseOptions({ tracePath: join(freshDir('missing-parent'), 'nope.jsonl'), once: true })),
      'TRACE_UNREADABLE'
    );
    expect(missing.message).not.toContain('nope.jsonl');

    const directory = freshDir('trace-directory');
    await expectWatchError(
      watchTrace(baseOptions({ tracePath: directory, once: true })),
      'TRACE_NOT_REGULAR_FILE'
    );

    const blocker = join(freshDir('blocker'), 'file');
    writeFileSync(blocker, 'x');
    await expectWatchError(
      watchTrace(baseOptions({ tracePath: join(blocker, 'trace.jsonl'), once: true })),
      'WATCH_FILE_ERROR'
    );
  });

  it.skipIf(isRoot)('maps EACCES to TRACE_UNREADABLE in once mode', async () => {
    writeFileSync(tracePath, completeSession('sess-perm'));
    chmodSync(tracePath, 0o000);
    try {
      await expectWatchError(
        watchTrace(baseOptions({ once: true })),
        'TRACE_UNREADABLE'
      );
    } finally {
      chmodSync(tracePath, 0o600);
    }
  });

  it('enforces the 10 MiB size limit and 100,000 physical line limit', async () => {
    writeFileSync(tracePath, '');
    truncateSync(tracePath, MAX_BYTES + 1);
    const tooLarge = await expectWatchError(
      watchTrace(baseOptions({ once: true })),
      'TRACE_TOO_LARGE'
    );
    expect(tooLarge.message).not.toContain(tracePath);

    const linesPath = newTrace();
    writeFileSync(linesPath, '\n'.repeat(100_001));
    await expectWatchError(
      watchTrace(baseOptions({ tracePath: linesPath, once: true })),
      'TRACE_LINE_LIMIT'
    );

    const allowedPath = newTrace();
    writeFileSync(allowedPath, '\n'.repeat(100_000));
    let count = 0;
    const allowed = await watchTrace(
      baseOptions({
        tracePath: allowedPath,
        once: true,
        json: true,
        onUpdate: () => {
          count += 1;
        },
      })
    );
    expect(allowed).toEqual({ updates: 1 });
    expect(count).toBe(1);
  });
});

describe('watchTrace continuous mode', () => {
  it('emits only complete prefixes and ignores partial tail changes', async () => {
    const end = endLine('sess-partial', 1);
    const firstCut = Math.floor(end.length / 2);
    const secondCut = Math.floor((firstCut + end.length) / 2);
    writeFileSync(tracePath, `${startLine('sess-partial')}\n${end.slice(0, firstCut)}`);
    const actions: Array<() => void> = [
      () => appendFileSync(tracePath, end.slice(firstCut, secondCut)),
      () => appendFileSync(tracePath, `${end.slice(secondCut)}\n`),
    ];
    let actionIndex = 0;
    const sleepCalls: Array<{ ms: number; signal?: AbortSignal }> = [];
    const outputs: Array<{ text: string; report: RigLintTraceReport }> = [];
    const result = await watchTrace(
      baseOptions({
        intervalMs: 37,
        maxUpdates: 2,
        json: true,
        onUpdate: (text, report) => outputs.push({ text, report }),
        sleep: async (ms, signal) => {
          sleepCalls.push({ ms, signal });
          const action = actions[actionIndex];
          actionIndex += 1;
          if (action) action();
        },
      })
    );
    expect(result).toEqual({ updates: 2 });
    expect(sleepCalls).toHaveLength(2);
    expect(sleepCalls.every((call) => call.ms === 37)).toBe(true);
    expect(sleepCalls.every((call) => call.signal === undefined)).toBe(true);
    expect(outputs).toHaveLength(2);
    expect(outputs[0].report.runtime.traceMeta).toMatchObject({
      acceptedEvents: 1,
      totalSessions: 1,
      completeSessions: 0,
      incompleteSessions: 1,
    });
    expect(outputs[1].report.runtime.traceMeta).toMatchObject({
      acceptedEvents: 2,
      totalSessions: 1,
      completeSessions: 1,
      incompleteSessions: 0,
    });
    for (const output of outputs) {
      expect(output.text).toBe(JSON.stringify(output.report));
    }
  });

  it('waits for a missing file to appear and uses the default 500ms interval', async () => {
    expect(existsSync(tracePath)).toBe(false);
    let slept = 0;
    let outputs = 0;
    const result = await watchTrace(
      baseOptions({
        maxUpdates: 1,
        json: true,
        onUpdate: () => {
          outputs += 1;
        },
        sleep: async (ms) => {
          slept += 1;
          expect(ms).toBe(500);
          writeFileSync(tracePath, completeSession('sess-appear'));
        },
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(slept).toBe(1);
    expect(outputs).toBe(1);
    expect(existsSync(tracePath)).toBe(true);
  });

  it('waits through deletion and re-emits when a changed prefix reappears', async () => {
    writeFileSync(tracePath, completeSession('sess-delete-a'));
    const actions: Array<() => void> = [
      () => unlinkSync(tracePath),
      () => writeFileSync(tracePath, completeSession('sess-delete-b')),
    ];
    let actionIndex = 0;
    const reports: RigLintTraceReport[] = [];
    const result = await watchTrace(
      baseOptions({
        maxUpdates: 2,
        json: true,
        onUpdate: (_text, report) => reports.push(report),
        sleep: async () => {
          const action = actions[actionIndex];
          actionIndex += 1;
          if (action) action();
        },
      })
    );
    expect(result).toEqual({ updates: 2 });
    expect(actionIndex).toBe(2);
    expect(reports).toHaveLength(2);
    expect(reports[0].runtime.sessions).toHaveLength(1);
    expect(reports[1].runtime.sessions).toHaveLength(1);
    expect(reports[0].runtime.sessions[0].sessionRef).not.toBe(
      reports[1].runtime.sessions[0].sessionRef
    );
  });

  it('re-emits after truncation via atomic replacement', async () => {
    writeFileSync(tracePath, completeSession('sess-atomic-a'));
    let sleepCalls = 0;
    const reports: RigLintTraceReport[] = [];
    const result = await watchTrace(
      baseOptions({
        maxUpdates: 2,
        json: true,
        onUpdate: (_text, report) => reports.push(report),
        sleep: async () => {
          sleepCalls += 1;
          const temp = join(freshDir('atomic-temp'), 'replacement.jsonl');
          writeFileSync(temp, `${startLine('sess-atomic-b')}\n`);
          renameSync(temp, tracePath);
        },
      })
    );
    expect(result).toEqual({ updates: 2 });
    expect(sleepCalls).toBe(1);
    expect(reports[0].runtime.traceMeta).toMatchObject({
      acceptedEvents: 2,
      completeSessions: 1,
    });
    expect(reports[1].runtime.traceMeta).toMatchObject({
      acceptedEvents: 1,
      totalSessions: 1,
      completeSessions: 0,
      incompleteSessions: 1,
    });
  });

  it('handles invalid UTF-8 lines in the complete prefix', async () => {
    const invalid = Buffer.from([0xc3, 0x28, 0x0a]);
    const valid = Buffer.from(completeSession('sess-invalid-prefix'), 'utf8');
    writeFileSync(tracePath, Buffer.concat([invalid, valid]));
    let report: RigLintTraceReport | null = null;
    const result = await watchTrace(
      baseOptions({
        maxUpdates: 1,
        json: true,
        onUpdate: (_text, value) => {
          report = value;
        },
        sleep: async () => {
          throw new Error('should not sleep after maxUpdates');
        },
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(report).not.toBeNull();
    expect((report as unknown as RigLintTraceReport).runtime.traceMeta.acceptedEvents).toBe(2);
  });

  it('returns immediately at maxUpdates without sleeping again', async () => {
    writeFileSync(tracePath, completeSession('sess-max'));
    let slept = 0;
    const result = await watchTrace(
      baseOptions({
        maxUpdates: 1,
        json: true,
        sleep: async () => {
          slept += 1;
        },
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(slept).toBe(0);
  });

  it('stops when onUpdate aborts the signal', async () => {
    writeFileSync(tracePath, completeSession('sess-abort-callback'));
    const controller = new AbortController();
    let slept = 0;
    const result = await watchTrace(
      baseOptions({
        signal: controller.signal,
        json: true,
        onUpdate: () => {
          controller.abort();
        },
        sleep: async () => {
          slept += 1;
        },
      })
    );
    expect(result).toEqual({ updates: 1 });
    expect(slept).toBe(0);
  });

  it('cancels a never-resolving custom sleep when aborted', async () => {
    const controller = new AbortController();
    let sleepCalled = false;
    const timer = setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const result = await watchTrace(
      baseOptions({
        signal: controller.signal,
        intervalMs: 60000,
        json: true,
        sleep: () => {
          sleepCalled = true;
          return new Promise<void>(() => {});
        },
      })
    );
    clearTimeout(timer);
    expect(result).toEqual({ updates: 0 });
    expect(sleepCalled).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('cancels the default sleep timer immediately on abort', async () => {
    writeFileSync(tracePath, 'partial-without-newline');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const result = await watchTrace(
      baseOptions({
        signal: controller.signal,
        intervalMs: 5000,
        json: true,
      })
    );
    clearTimeout(timer);
    expect(result).toEqual({ updates: 0 });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('wraps sleep failures as fixed WATCH_FILE_ERROR values', async () => {
    const error = await expectWatchError(
      watchTrace(
        baseOptions({
          sleep: async () => {
            throw new Error('SLEEP_SECRET_DETAIL');
          },
        })
      ),
      'WATCH_FILE_ERROR'
    );
    expect(error.message).not.toContain('SLEEP_SECRET_DETAIL');
  });

  it('keeps the static baseline context across updates', async () => {
    const mutableProject = makeProject('mutable-project');
    const initialCtx = createAdapterContext({
      projectDir: mutableProject,
      homeDir: fakeHome,
      env,
    });
    const initialFingerprint = initialCtx.baselineFingerprint;
    const firstSession = 'sess-static-a';
    const secondSession = 'sess-static-b';
    writeFileSync(
      tracePath,
      completeSession(firstSession, initialFingerprint)
    );
    let actionDone = false;
    const reports: RigLintTraceReport[] = [];
    const result = await watchTrace(
      baseOptions({
        projectDir: mutableProject,
        maxUpdates: 2,
        json: true,
        onUpdate: (_text, report) => reports.push(report),
        sleep: async () => {
          actionDone = true;
          writeFileSync(
            join(mutableProject, '.claude', 'CLAUDE.md'),
            '# Changed instructions after watch started\n'
          );
          appendFileSync(
            tracePath,
            completeSession(secondSession, initialFingerprint)
          );
        },
      })
    );
    expect(result).toEqual({ updates: 2 });
    expect(actionDone).toBe(true);
    expect(reports).toHaveLength(2);
    for (const report of reports) {
      expect(report.runtime.traceMeta.baselineFingerprint).toBe(initialFingerprint);
      expect(report.runtime.traceMeta.baselineStatus).toBe('matched');
    }
    expect(reports[1].runtime.traceMeta.totalSessions).toBe(2);
    expect(reports[1].runtime.traceMeta.acceptedEvents).toBe(4);
    const refreshedCtx = createAdapterContext({
      projectDir: mutableProject,
      homeDir: fakeHome,
      env,
    });
    expect(refreshedCtx.baselineFingerprint).not.toBe(initialFingerprint);
  });

  it('reports only AdapterError instances for every failure mode', async () => {
    const directory = freshDir('only-adapter-error');
    const error = await expectWatchError(
      watchTrace(baseOptions({ tracePath: directory, sleep: async () => {} })),
      'TRACE_NOT_REGULAR_FILE'
    );
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).not.toBeInstanceOf(TraceInputError);
  });
});
