import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdapterError,
  TraceWriterError,
  createAdapterContext,
  hashExternalId,
  runClaudeHook,
  type ClaudeHookOptions,
  type ClaudeHookResult,
} from '../src/adapters/index.js';
import { shortHash } from '../src/utils/hash.js';
import type { AdapterErrorCode, TraceWriterErrorCode } from '../src/types/adapters.js';

let workRoot: string;
let projectDir: string;
let fakeHome: string;
let env: Record<string, string | undefined>;
let tracePath: string;
let stateDir: string;
let ctx: ReturnType<typeof createAdapterContext>;
let skillId: string;
let alphaId: string;
let betaId: string;
let dirCounter = 0;

function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(workRoot, `${label}-${dirCounter}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function writeProjectFixture(root: string): void {
  mkdirSync(join(root, '.claude', 'skills', 'demo-skill'), { recursive: true });
  writeFileSync(join(root, '.claude', 'CLAUDE.md'), '# Instructions\n');
  writeFileSync(
    join(root, '.claude', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n'
  );
  writeFileSync(
    join(root, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: 'npx', args: ['-y', 'alpha'] },
        beta: { command: 'npx', args: ['-y', 'beta'] },
      },
    })
  );
}

function newTrace(): string {
  return join(freshDir('trace'), 'trace.jsonl');
}

function hook(
  input: unknown,
  overrides: Partial<ClaudeHookOptions> = {}
): ClaudeHookResult {
  const inputText = typeof input === 'string' ? input : JSON.stringify(input);
  return runClaudeHook({
    projectDir,
    tracePath,
    stateDir,
    env,
    inputText,
    ...overrides,
  });
}

function traceJson(path = tracePath): Record<string, unknown>[] {
  const text = readFileSync(path, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function stateKeyFor(rawSessionId: string, toolUseId: string): string {
  return shortHash(
    'hook-state:' +
      hashExternalId('claude-session', rawSessionId) +
      ':' +
      toolUseId
  );
}

function expectAdapterError(fn: () => unknown, code: AdapterErrorCode): AdapterError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AdapterError);
  const error = caught as AdapterError;
  expect(error.code).toBe(code);
  return error;
}

function expectWriterError(fn: () => unknown, code: TraceWriterErrorCode): TraceWriterError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TraceWriterError);
  const error = caught as TraceWriterError;
  expect(error.code).toBe(code);
  return error;
}

beforeAll(() => {
  workRoot = realpathSync(mkdtempSync(join(tmpdir(), 'riglint-hook-test-')));
  projectDir = freshDir('project');
  fakeHome = freshDir('home');
  env = { HOME: fakeHome };
  writeProjectFixture(projectDir);
  ctx = createAdapterContext({ projectDir, homeDir: fakeHome, env });
  skillId = ctx.fullInventory.skills.find((s) => s.name === 'demo-skill')!.id;
  alphaId = ctx.fullInventory.mcpServers.find((s) => s.name === 'alpha')!.id;
  betaId = ctx.fullInventory.mcpServers.find((s) => s.name === 'beta')!.id;
});

beforeEach(() => {
  tracePath = newTrace();
  stateDir = join(freshDir('state-parent'), 'state');
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

describe('runClaudeHook input validation', () => {
  it('rejects empty, malformed, non-object and unpaired-surrogate input', () => {
    expectAdapterError(() => hook(''), 'HOOK_INVALID_INPUT');
    expectAdapterError(() => hook('{not-json'), 'HOOK_INVALID_INPUT');
    expectAdapterError(() => hook('[]'), 'HOOK_INVALID_INPUT');
    expectAdapterError(() => hook('null'), 'HOOK_INVALID_INPUT');
    expectAdapterError(() => hook('"text"'), 'HOOK_INVALID_INPUT');
    expectAdapterError(() => hook('42'), 'HOOK_INVALID_INPUT');
    expectAdapterError(() => hook('{"x":"\uD800"}'), 'HOOK_INVALID_INPUT');
  });

  it('enforces the exact 1,048,576 byte hook input limit', () => {
    const prefix = '{"session_id":"s","hook_event_name":"Stop","pad":"';
    const suffix = '"}';
    const padLen = 1_048_576 - Buffer.byteLength(prefix + suffix, 'utf8');
    const exact = prefix + 'x'.repeat(padLen) + suffix;
    expect(Buffer.byteLength(exact, 'utf8')).toBe(1_048_576);
    expect(hook(exact).handled).toBe(false);
    expectAdapterError(
      () => hook(prefix + 'x'.repeat(padLen + 1) + suffix),
      'HOOK_INPUT_TOO_LARGE'
    );
  });

  it('ignores unsupported or incomplete events without scanning or creating files', () => {
    const badProject = join(workRoot, 'does-not-exist');
    const result = hook(
      { session_id: 's1', hook_event_name: 'Stop', prompt: 'SECRET_PROMPT' },
      { projectDir: badProject }
    );
    expect(result).toEqual({ handled: false, eventsWritten: 0 });
    expect(existsSync(tracePath)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);

    const bash = hook(
      {
        session_id: 's1',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'u1',
        tool_input: { command: 'SECRET_COMMAND' },
      },
      { projectDir: badProject }
    );
    expect(bash).toEqual({ handled: false, eventsWritten: 0 });
    expect(existsSync(tracePath)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);

    expect(
      hook({ hook_event_name: 'SessionStart' }, { projectDir: badProject })
    ).toEqual({ handled: false, eventsWritten: 0 });
  });

  it('propagates writer argument errors with fixed writer codes', () => {
    const traceDir = freshDir('trace-is-dir');
    expectWriterError(
      () =>
        hook(
          {
            session_id: 's1',
            hook_event_name: 'SessionStart',
          },
          { tracePath: traceDir }
        ),
      'TRACE_WRITER_INVALID_ARGUMENT'
    );
  });
});

describe('runClaudeHook session events', () => {
  it('writes hashed session_start with context metadata and ignores duplicates', () => {
    const input = {
      session_id: 'raw-session-secret-123',
      hook_event_name: 'SessionStart',
      source: 'startup',
      transcript_path: '/secret/transcript.jsonl',
    };
    const first = hook(input);
    expect(first).toEqual({
      handled: true,
      eventKind: 'SessionStart',
      eventsWritten: 1,
    });
    const events = traceJson();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'session_start',
      agent: 'claude',
      baselineFingerprint: ctx.baselineFingerprint,
      tokenEstimatorVersion: ctx.tokenEstimatorVersion,
    });
    expect(events[0].sessionId).toBe(
      hashExternalId('claude-session', 'raw-session-secret-123')
    );
    expect(readFileSync(tracePath, 'utf8')).not.toContain('raw-session-secret-123');

    const duplicate = hook(input);
    expect(duplicate).toEqual({
      handled: true,
      eventKind: 'SessionStart',
      eventsWritten: 0,
    });
    expect(traceJson()).toHaveLength(1);
  });

  it('maps SessionEnd reason/status values and reports start+end counts', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ reason: 'prompt_input_exit' }, 'ok'],
      [{ reason: 'clear' }, 'ok'],
      [{ reason: 'logout' }, 'ok'],
      [{ reason: 'user_interrupt' }, 'aborted'],
      [{ status: 'cancelled' }, 'aborted'],
      [{ status: 'error_during_execution' }, 'error'],
      [{ reason: 'error_max_turns' }, 'error'],
      [{ status: 'failed' }, 'error'],
      [{ reason: 'user_interrupt', status: 'error' }, 'error'],
    ];
    for (const [extra, expectedStatus] of cases) {
      const trace = newTrace();
      const result = hook(
        {
          session_id: 'sess-end',
          hook_event_name: 'SessionEnd',
          ...extra,
        },
        { tracePath: trace }
      );
      expect(result).toEqual({
        handled: true,
        eventKind: 'SessionEnd',
        eventsWritten: 2,
      });
      const events = traceJson(trace);
      expect(events.map((e) => e.kind)).toEqual(['session_start', 'session_end']);
      expect(events[1].status).toBe(expectedStatus);
      expect(events[1].sequence).toBe(1);
    }
  });

  it('does not ensure start before closing an existing session and ignores duplicate closes', () => {
    hook({ session_id: 'sess-1', hook_event_name: 'SessionStart' });
    const closed = hook({
      session_id: 'sess-1',
      hook_event_name: 'SessionEnd',
      reason: 'user_interrupt',
    });
    expect(closed).toEqual({
      handled: true,
      eventKind: 'SessionEnd',
      eventsWritten: 1,
    });
    expect(traceJson()).toHaveLength(2);

    const duplicate = hook({
      session_id: 'sess-1',
      hook_event_name: 'SessionEnd',
      reason: 'error',
    });
    expect(duplicate).toEqual({
      handled: true,
      eventKind: 'SessionEnd',
      eventsWritten: 0,
    });
    const events = traceJson();
    expect(events).toHaveLength(2);
    expect(events[1].status).toBe('aborted');
  });
});

describe('runClaudeHook skill and MCP events', () => {
  it('writes skill_activated with resolved ID and hashed turn ID', () => {
    const result = hook({
      session_id: 'sess-skill',
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_use_id: 'use-skill',
      prompt_id: 'raw-prompt-id',
      tool_input: {
        skill: 'Demo-Skill',
        command: 'SECRET_TOOL_INPUT',
      },
      prompt: 'SECRET_PROMPT',
    });
    expect(result).toEqual({
      handled: true,
      eventKind: 'PreToolUse',
      eventsWritten: 2,
    });
    const events = traceJson();
    expect(events[0].kind).toBe('session_start');
    expect(events[1]).toMatchObject({
      kind: 'skill_activated',
      skillId,
      activationMode: 'trigger',
      turnId: hashExternalId('claude-turn', 'raw-prompt-id'),
    });
    const raw = readFileSync(tracePath, 'utf8');
    expect(raw).not.toContain('raw-prompt-id');
    expect(raw).not.toContain('SECRET_TOOL_INPUT');
    expect(raw).not.toContain('SECRET_PROMPT');
  });

  it('is case-sensitive for Skill tool and requires non-empty tool_input.skill', () => {
    const badProject = join(workRoot, 'does-not-exist-2');
    expect(
      hook(
        {
          session_id: 's',
          hook_event_name: 'PreToolUse',
          tool_name: 'skill',
          tool_input: { skill: 'demo-skill' },
        },
        { projectDir: badProject }
      )
    ).toEqual({ handled: false, eventsWritten: 0 });
    expect(
      hook(
        {
          session_id: 's',
          hook_event_name: 'PreToolUse',
          tool_name: 'Skill',
          tool_input: { skill: '   ' },
        },
        { projectDir: badProject }
      )
    ).toEqual({ handled: false, eventsWritten: 0 });
    expect(existsSync(tracePath)).toBe(false);
  });

  it('writes unknown skill and MCP hashes without raw names', () => {
    const r1 = hook({
      session_id: 'sess-unknown',
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_input: { skill: 'MissingSkill' },
    });
    expect(r1.eventsWritten).toBe(2);
    let events = traceJson();
    expect(events[1]).toMatchObject({
      kind: 'skill_activated',
      skillId: shortHash('skill:missingskill'),
      activationMode: 'trigger',
    });
    expect(readFileSync(tracePath, 'utf8')).not.toContain('MissingSkill');

    const trace2 = newTrace();
    hook({
      session_id: 'sess-unknown-mcp',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__missing-server__do_thing',
      tool_use_id: 'use-missing',
      mcp_server: { name: 'missing-server' },
      duration_ms: 0,
    }, { tracePath: trace2 });
    const stateFiles = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    expect(stateFiles).toHaveLength(1);
    const state = JSON.parse(readFileSync(join(stateDir, stateFiles[0]), 'utf8')) as Record<string, unknown>;
    expect(state.mcpServerId).toBe(shortHash('mcp:missing-server'));
    expect(JSON.stringify(state)).not.toContain('missing-server');

    hook({
      session_id: 'sess-unknown-mcp',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__missing-server__do_thing',
      mcp_server: { name: 'missing-server' },
      tool_use_id: 'use-missing',
      duration_ms: 12,
    }, { tracePath: trace2 });
    events = traceJson(trace2);
    expect(events[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: shortHash('mcp:missing-server'),
      ok: true,
      durationMs: 12,
    });
    expect(readFileSync(trace2, 'utf8')).not.toContain('missing-server');
  });

  it('stores MCP pre-state and completes from state with turn fallback and duration', () => {
    const pre = hook(
      {
        session_id: 'raw-session-mcp',
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__alpha__run',
        tool_use_id: 'raw-tool-use-id',
        prompt_id: 'raw-prompt-mcp',
        mcp_server: 'alpha',
        tool_input: { command: 'SECRET_PRE_INPUT' },
      },
      { nowMs: 1_000 }
    );
    expect(pre).toEqual({
      handled: true,
      eventKind: 'PreToolUse',
      eventsWritten: 0,
    });
    expect(existsSync(tracePath)).toBe(false);
    const files = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    expect(files).toEqual([`${stateKeyFor('raw-session-mcp', 'raw-tool-use-id')}.json`]);
    const statePath = join(stateDir, files[0]);
    const stateText = readFileSync(statePath, 'utf8');
    expect(JSON.parse(stateText)).toEqual({
      startedAt: 1_000,
      mcpServerId: alphaId,
      turnId: hashExternalId('claude-turn', 'raw-prompt-mcp'),
    });
    for (const secret of ['raw-session-mcp', 'raw-tool-use-id', 'raw-prompt-mcp', 'SECRET_PRE_INPUT']) {
      expect(stateText).not.toContain(secret);
    }

    const post = hook(
      {
        session_id: 'raw-session-mcp',
        hook_event_name: 'PostToolUse',
        tool_name: 'mcp__alpha__run',
        mcp_server: 'alpha',
        tool_use_id: 'raw-tool-use-id',
        tool_response: { text: 'SECRET_POST_RESPONSE' },
      },
      { nowMs: 1_450 }
    );
    expect(post).toEqual({
      handled: true,
      eventKind: 'PostToolUse',
      eventsWritten: 2,
    });
    const events = traceJson();
    expect(events[0].kind).toBe('session_start');
    expect(events[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: alphaId,
      ok: true,
      durationMs: 450,
      turnId: hashExternalId('claude-turn', 'raw-prompt-mcp'),
    });
    expect(existsSync(statePath)).toBe(false);
  });

  it('prefers duration_ms, clamps it, and falls back to state time or zero', () => {
    const traceA = newTrace();
    hook({
      session_id: 's',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__alpha__x',
      tool_use_id: 'u-dur',
      mcp_server: 'alpha',
    }, { tracePath: traceA, nowMs: 100 });
    hook({
      session_id: 's',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__alpha__x',
      tool_use_id: 'u-dur',
      duration_ms: 0.9,
    }, { tracePath: traceA, nowMs: 5000 });
    let events = traceJson(traceA);
    expect(events[1].durationMs).toBe(0);

    const traceB = newTrace();
    hook({
      session_id: 's',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__alpha__x',
      tool_use_id: 'u-clamp',
      mcp_server: 'alpha',
    }, { tracePath: traceB, nowMs: 100 });
    hook({
      session_id: 's',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__alpha__x',
      tool_use_id: 'u-clamp',
      duration_ms: 700_000,
    }, { tracePath: traceB, nowMs: 5000 });
    events = traceJson(traceB);
    expect(events[1].durationMs).toBe(600_000);

    const traceC = newTrace();
    hook({
      session_id: 's',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__alpha__x',
      tool_use_id: 'u-neg',
      mcp_server: 'alpha',
    }, { tracePath: traceC, nowMs: 1000 });
    hook({
      session_id: 's',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__alpha__x',
      tool_use_id: 'u-neg',
      duration_ms: -10,
    }, { tracePath: traceC, nowMs: 50 });
    events = traceJson(traceC);
    expect(events[1].durationMs).toBe(0);

    const traceD = newTrace();
    hook({
      session_id: 's',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__beta__y',
      tool_use_id: 'u-no-state',
      mcp_server: { name: 'beta' },
      prompt_id: 'now-turn',
    }, { tracePath: traceD, nowMs: 9999 });
    events = traceJson(traceD);
    expect(events[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: betaId,
      ok: true,
      durationMs: 0,
      turnId: hashExternalId('claude-turn', 'now-turn'),
    });
  });

  it('maps PostToolUseFailure to fixed failure codes', () => {
    const traceA = newTrace();
    hook({
      session_id: 's',
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'u-fail',
      duration_ms: 7,
    }, { tracePath: traceA });
    expect(traceJson(traceA)[1]).toMatchObject({
      kind: 'mcp_called',
      ok: false,
      failureCode: 'tool_error',
      durationMs: 7,
    });

    const traceB = newTrace();
    hook({
      session_id: 's',
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'u-int',
      duration_ms: 7,
      is_interrupt: true,
    }, { tracePath: traceB });
    expect(traceJson(traceB)[1]).toMatchObject({
      kind: 'mcp_called',
      ok: false,
      failureCode: 'unknown',
    });
  });

  it('ignores PostWithout payload/state and accepts payload-only without state', () => {
    const badProject = join(workRoot, 'does-not-exist-3');
    expect(
      hook(
        {
          session_id: 's',
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_use_id: 'u-none',
        },
        { projectDir: badProject }
      )
    ).toEqual({ handled: false, eventsWritten: 0 });
    expect(existsSync(stateDir)).toBe(false);
    expect(existsSync(tracePath)).toBe(false);

    const result = hook({
      session_id: 's',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__alpha__tool',
      mcp_server: 'alpha',
      tool_use_id: 'u-payload',
      duration_ms: 3,
    });
    expect(result.eventsWritten).toBe(2);
    expect(traceJson()[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: alphaId,
      ok: true,
      durationMs: 3,
    });
    expect(existsSync(stateDir)).toBe(false);
  });

  it('silently ignores late skill/MCP events after a closed session and cleans state', () => {
    hook({ session_id: 's-late', hook_event_name: 'SessionStart' });
    hook({ session_id: 's-late', hook_event_name: 'SessionEnd' });
    expect(traceJson()).toHaveLength(2);

    const lateStart = hook({ session_id: 's-late', hook_event_name: 'SessionStart' });
    expect(lateStart).toEqual({
      handled: true,
      eventKind: 'SessionStart',
      eventsWritten: 0,
    });
    const lateSkill = hook({
      session_id: 's-late',
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_input: { skill: 'demo-skill' },
    });
    expect(lateSkill).toEqual({
      handled: true,
      eventKind: 'PreToolUse',
      eventsWritten: 0,
    });

    hook({
      session_id: 's-late',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'u-late',
    });
    expect(readdirSync(stateDir).filter((f) => f.endsWith('.json'))).toHaveLength(1);
    const latePost = hook({
      session_id: 's-late',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'u-late',
      duration_ms: 1,
    });
    expect(latePost).toEqual({
      handled: true,
      eventKind: 'PostToolUse',
      eventsWritten: 0,
    });
    expect(readdirSync(stateDir).filter((f) => f.endsWith('.json'))).toHaveLength(0);
    expect(traceJson()).toHaveLength(2);
  });
});

describe('runClaudeHook state defenses and privacy', () => {
  it('rejects a symlinked state directory', () => {
    const realTarget = freshDir('state-target');
    const link = join(freshDir('state-link-parent'), 'state-link');
    symlinkSync(realTarget, link);
    expectAdapterError(
      () =>
        hook(
          {
            session_id: 's',
            hook_event_name: 'PreToolUse',
            tool_name: 'mcp__alpha__x',
            mcp_server: 'alpha',
            tool_use_id: 'u-symlink-dir',
          },
          { stateDir: link }
        ),
      'ADAPTER_IO_ERROR'
    );
  });

  it('rejects a symlinked state target on both write and read', () => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const key = stateKeyFor('s-sym', 'u-sym');
    const target = join(stateDir, `${key}.json`);
    const decoy = join(freshDir('decoy'), 'decoy.json');
    writeFileSync(decoy, '{"startedAt":1,"mcpServerId":"0123456789ab"}');
    symlinkSync(decoy, target);

    const writeInput = {
      session_id: 's-sym',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'u-sym',
    };
    expectAdapterError(() => hook(writeInput), 'ADAPTER_IO_ERROR');
    expect(readFileSync(decoy, 'utf8')).toBe('{"startedAt":1,"mcpServerId":"0123456789ab"}');

    // For read, use a fresh key/symlink.
    const key2 = stateKeyFor('s-sym', 'u-sym-read');
    symlinkSync(decoy, join(stateDir, `${key2}.json`));
    expectAdapterError(
      () =>
        hook({
          session_id: 's-sym',
          hook_event_name: 'PostToolUse',
          tool_name: 'mcp__alpha__x',
          mcp_server: 'alpha',
          tool_use_id: 'u-sym-read',
          duration_ms: 1,
        }),
      'ADAPTER_IO_ERROR'
    );
  });

  it('deletes malformed state files and treats them as no state', () => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const key = stateKeyFor('s-bad', 'u-bad');
    const target = join(stateDir, `${key}.json`);
    writeFileSync(target, '{"startedAt":1,"mcpServerId":"not-hex","extra":true}');
    const result = hook({
      session_id: 's-bad',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'u-bad',
      duration_ms: 5,
    });
    expect(result.eventsWritten).toBe(2);
    expect(traceJson()[1].durationMs).toBe(5);
    expect(existsSync(target)).toBe(false);
  });

  it('best-effort cleans stale regular .json files without following symlinks', () => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const stale = join(stateDir, 'stale.json');
    writeFileSync(stale, '{}');
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(stale, twoDaysAgo, twoDaysAgo);
    const staleLink = join(stateDir, 'stale-link.json');
    symlinkSync(join(workRoot, 'missing-target.json'), staleLink);
    const freshOther = join(stateDir, 'fresh.json');
    writeFileSync(freshOther, '{}');

    hook({
      session_id: 's-clean',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'u-clean',
    });
    expect(existsSync(stale)).toBe(false);
    expect(lstatSync(staleLink).isSymbolicLink()).toBe(true);
    expect(existsSync(freshOther)).toBe(true);
  });

  it('never persists non-allowlisted hook fields in trace or state', () => {
    const secrets = [
      'TOP_SECRET_PROMPT',
      'TOP_SECRET_TOOL_INPUT',
      'TOP_SECRET_TOOL_RESPONSE',
      'TOP_SECRET_TRANSCRIPT',
      'TOP_SECRET_CWD',
      'TOP_SECRET_ERROR',
      'TOP_SECRET_SESSION',
      'TOP_SECRET_TOOL_USE',
      'TOP_SECRET_PROMPT_ID',
    ];
    hook({
      session_id: 'TOP_SECRET_SESSION',
      hook_event_name: 'SessionStart',
      prompt: 'TOP_SECRET_PROMPT',
      transcript_path: 'TOP_SECRET_TRANSCRIPT',
      cwd: 'TOP_SECRET_CWD',
      error: 'TOP_SECRET_ERROR',
      hook_event_name_extra: 'ignored',
    });
    hook({
      session_id: 'TOP_SECRET_SESSION',
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_input: { skill: 'demo-skill', command: 'TOP_SECRET_TOOL_INPUT' },
      prompt_id: 'TOP_SECRET_PROMPT_ID',
      prompt: 'TOP_SECRET_PROMPT',
    });
    hook({
      session_id: 'TOP_SECRET_SESSION',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'TOP_SECRET_TOOL_USE',
      tool_input: { secret: 'TOP_SECRET_TOOL_INPUT' },
      transcript_path: 'TOP_SECRET_TRANSCRIPT',
      cwd: 'TOP_SECRET_CWD',
    });
    const files = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(1);
    const stateText = readFileSync(join(stateDir, files[0]), 'utf8');
    hook({
      session_id: 'TOP_SECRET_SESSION',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__alpha__x',
      mcp_server: 'alpha',
      tool_use_id: 'TOP_SECRET_TOOL_USE',
      tool_response: { secret: 'TOP_SECRET_TOOL_RESPONSE' },
      error: 'TOP_SECRET_ERROR',
      duration_ms: 10,
    });
    const traceText = readFileSync(tracePath, 'utf8');
    for (const secret of secrets) {
      expect(traceText).not.toContain(secret);
      expect(stateText).not.toContain(secret);
    }
    expect(stateText).not.toContain('TOP_SECRET');
    expect(traceText).not.toContain('TOP_SECRET');
  });
});
