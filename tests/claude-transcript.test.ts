import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdapterError,
  createAdapterContext,
  hashExternalId,
  runClaudeTranscriptAdapter,
  type ClaudeTranscriptOptions,
  type ClaudeTranscriptResult,
} from '../src/adapters/index.js';
import { auditInventory } from '../src/analyze/index.js';
import { runCli } from '../src/cli/commands.js';
import { analyzeRuntimeTrace } from '../src/trace/analyze.js';
import { parseTraceText } from '../src/trace/parse.js';
import type { AdapterErrorCode } from '../src/types/adapters.js';
import type { RigLintTraceReport } from '../src/types/runtime.js';
import { shortHash } from '../src/utils/hash.js';

const MAX_INPUT_BYTES = 33_554_432;
const MAX_LINE_BYTES = 4_194_304;
const MAX_LINES = 100_000;

let workRoot: string;
let projectDir: string;
let fakeHome: string;
let env: Record<string, string | undefined>;
let tracePath: string;
let ctx: ReturnType<typeof createAdapterContext>;
let reviewAId: string;
let reviewBId: string;
let otherSkillId: string;
let alphaId: string;
let betaId: string;
let dirCounter = 0;

function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(workRoot, `${label}-${dirCounter}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function newTrace(): string {
  return join(freshDir('trace'), 'trace.jsonl');
}

function writeProjectFixture(root: string): void {
  mkdirSync(join(root, '.claude', 'skills', 'review-a'), { recursive: true });
  mkdirSync(join(root, '.claude', 'skills', 'review-b'), { recursive: true });
  mkdirSync(join(root, '.claude', 'skills', 'other-skill'), { recursive: true });
  writeFileSync(join(root, '.claude', 'CLAUDE.md'), '# Instructions\n');
  writeFileSync(
    join(root, '.claude', 'skills', 'review-a', 'SKILL.md'),
    '---\nname: review-a\ndescription: Review pull request code changes for bugs, security issues, and maintainability defects.\n---\n# Review A\n'
  );
  writeFileSync(
    join(root, '.claude', 'skills', 'review-b', 'SKILL.md'),
    '---\nname: review-b\ndescription: Review pull request code changes for security issues, bugs, and maintainability defects.\n---\n# Review B\n'
  );
  writeFileSync(
    join(root, '.claude', 'skills', 'other-skill', 'SKILL.md'),
    '---\nname: other-skill\ndescription: Render a diagram from structured data.\n---\n# Other\n'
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

function fixtureText(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function fixturePath(name: string): string {
  return new URL(`./fixtures/${name}`, import.meta.url).pathname;
}

function run(
  inputText: string,
  overrides: Partial<ClaudeTranscriptOptions> = {}
): ClaudeTranscriptResult {
  const base = {
    projectDir,
    tracePath,
    env,
    ...overrides,
  };
  if (overrides.inputPath !== undefined) {
    return runClaudeTranscriptAdapter(base);
  }
  return runClaudeTranscriptAdapter({ ...base, inputText });
}

function traceEvents(path = tracePath): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function jsonl(lines: unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

function userLine(
  sessionId: string,
  uuid: string,
  content: unknown,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    type: 'user',
    sessionId,
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content },
    ...overrides,
  };
}

function assistantLine(
  sessionId: string,
  uuid: string,
  content: unknown,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    type: 'assistant',
    sessionId,
    uuid,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'assistant', content },
    ...overrides,
  };
}

function skillUse(name: string, id: string, skill: string): Record<string, unknown> {
  return { type: 'tool_use', id, name, input: { skill } };
}

function mcpUse(toolName: string, id: string): Record<string, unknown> {
  return { type: 'tool_use', id, name: toolName, input: { arg: 'SECRET_ARG' } };
}

function toolResult(
  toolUseId: string,
  isError = false,
  timestamp = '2026-01-01T00:00:03.000Z'
): Record<string, unknown> {
  return {
    type: 'user',
    sessionId: SESSION,
    uuid: `result-${toolUseId}`,
    timestamp,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          is_error: isError,
          content: 'SECRET_RESULT',
        },
      ],
    },
  };
}

const SESSION = 'RAW_TRANSCRIPT_SESSION_SECRET';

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

function analyze(path = tracePath): RigLintTraceReport {
  const baseline = auditInventory(ctx.fullInventory, {
    lang: 'en',
    generatedAt: null,
    toolVersion: '0.1.1',
  });
  return analyzeRuntimeTrace({
    traceText: readFileSync(path, 'utf8'),
    baseline,
    baselineInventory: ctx.fullInventory,
    fullInventory: ctx.fullInventory,
    locale: 'en',
  });
}

interface CliCapture {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCliCapture(
  argv: readonly string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string | Buffer }
): Promise<CliCapture> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
    isTty: false,
    env: opts?.env ?? env,
    cwd: opts?.cwd ?? projectDir,
    ...(opts?.stdin === undefined ? {} : { stdin: opts.stdin }),
  });
  return { code, stdout, stderr };
}

function expectFixed(result: CliCapture, code: string): void {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe(`riglint: ${code}\n`);
}

beforeAll(() => {
  workRoot = realpathSync(mkdtempSync(join(tmpdir(), 'riglint-claude-transcript-test-')));
  projectDir = freshDir('project');
  fakeHome = freshDir('home');
  env = { HOME: fakeHome };
  writeProjectFixture(projectDir);
  ctx = createAdapterContext({ projectDir, homeDir: fakeHome, env });
  reviewAId = ctx.fullInventory.skills.find((s) => s.name === 'review-a')!.id;
  reviewBId = ctx.fullInventory.skills.find((s) => s.name === 'review-b')!.id;
  otherSkillId = ctx.fullInventory.skills.find((s) => s.name === 'other-skill')!.id;
  alphaId = ctx.fullInventory.mcpServers.find((s) => s.name === 'alpha')!.id;
  betaId = ctx.fullInventory.mcpServers.find((s) => s.name === 'beta')!.id;
});

beforeEach(() => {
  tracePath = newTrace();
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

describe('claude-transcript mapping', () => {
  it('maps main-chain user prompt, Skill, MCP tool_use/result and clean EOF', () => {
    const result = runClaudeTranscriptAdapter({
      projectDir,
      tracePath,
      env,
      inputPath: fixturePath('claude-transcript-main.jsonl'),
    });
    expect(result).toEqual({
      handled: true,
      eventsWritten: 4,
      invalidLines: 0,
      ignoredLines: 0,
      complete: true,
      truncated: false,
      mappedSkillActivations: 1,
      mappedMcpCalls: 1,
    });

    const events = traceEvents();
    expect(events).toHaveLength(4);
    const sessionId = hashExternalId('claude-transcript-session', 'RAW_SESSION_MAIN_FIXTURE');
    const turnId = hashExternalId('claude-transcript-turn', 'user-1');
    expect(events[0]).toMatchObject({
      schemaVersion: 1,
      kind: 'session_start',
      sequence: 0,
      sessionId,
      agent: 'claude',
      baselineFingerprint: ctx.baselineFingerprint,
      tokenEstimatorVersion: ctx.tokenEstimatorVersion,
    });
    expect(Object.prototype.hasOwnProperty.call(events[0], 'runtimeStartupTokens')).toBe(false);
    expect(events[1]).toMatchObject({
      kind: 'skill_activated',
      sequence: 1,
      sessionId,
      skillId: reviewAId,
      activationMode: 'trigger',
      turnId,
    });
    expect(events[2]).toMatchObject({
      kind: 'mcp_called',
      sequence: 2,
      sessionId,
      mcpServerId: alphaId,
      ok: true,
      durationMs: 1500,
      turnId,
    });
    expect(events[2].failureCode).toBeUndefined();
    expect(events[3]).toMatchObject({
      kind: 'session_end',
      sequence: 3,
      sessionId,
      status: 'ok',
    });
    expect(Object.keys(events[1]).sort()).toEqual([
      'activationMode',
      'eventId',
      'kind',
      'schemaVersion',
      'sequence',
      'sessionId',
      'skillId',
      'turnId',
    ]);
    expect(Object.keys(events[2]).sort()).toEqual([
      'durationMs',
      'eventId',
      'kind',
      'mcpServerId',
      'ok',
      'schemaVersion',
      'sequence',
      'sessionId',
      'turnId',
    ]);

    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.completeSessions).toBe(1);
    expect(parsed.meta.incompleteSessions).toBe(0);

    const raw = readFileSync(tracePath, 'utf8');
    expect(raw).not.toContain('SECRET_');
    expect(raw).not.toContain('RAW_SESSION_MAIN_FIXTURE');
    expect(raw).not.toContain('user-1');
    expect(raw).not.toContain('review-a');
    expect(raw).not.toContain('mcp__alpha__echo_tool');
  });

  it('accepts inputText and inputPath with equivalent output', () => {
    const textPath = newTrace();
    const filePath = newTrace();
    const input = fixtureText('claude-transcript-main.jsonl');
    const fromText = run(input, { tracePath: textPath });
    const fromFile = runClaudeTranscriptAdapter({
      projectDir,
      tracePath: filePath,
      env,
      inputPath: fixturePath('claude-transcript-main.jsonl'),
    });
    expect(fromText).toEqual(fromFile);
    expect(readFileSync(textPath, 'utf8')).toBe(readFileSync(filePath, 'utf8'));
  });

  it('uses promptId as turn key when present and never guesses missing turn keys', () => {
    const lines = [
      userLine(SESSION, 'user-uuid-ignored', 'hello', { promptId: 'prompt-1' }),
      assistantLine(SESSION, 'asst-1', [skillUse('Skill', 's1', 'review-a')]),
      assistantLine(SESSION, 'asst-2', [mcpUse('mcp__alpha__x', 'm1')]),
      toolResult('m1'),
      {
        type: 'assistant',
        sessionId: SESSION,
        uuid: 'asst-no-turn',
        message: { role: 'assistant', content: [skillUse('Skill', 's2', 'other-skill')] },
      },
    ];
    // Last assistant line has no timestamp, no promptId and no current-turn reset, so it
    // still inherits the active main-chain turn key.
    const result = run(jsonl(lines));
    expect(result.complete).toBe(true);
    const events = traceEvents();
    const turnId = hashExternalId('claude-transcript-turn', 'prompt-1');
    expect(events[1].turnId).toBe(turnId);
    expect(events[2].kind).toBe('mcp_called');
    expect(events[2].turnId).toBe(turnId);
    expect(events[3].skillId).toBe(otherSkillId);
    expect(events[3].turnId).toBe(turnId);

    const noTurnPath = newTrace();
    const noTurn = run(
      jsonl([
        assistantLine(SESSION, 'asst-early', [skillUse('Skill', 's0', 'review-a')]),
        {
          type: 'user',
          sessionId: SESSION,
          message: { role: 'user', content: 'hello without uuid' },
        },
        assistantLine(SESSION, 'asst-after', [skillUse('Skill', 's3', 'other-skill')]),
      ]),
      { tracePath: noTurnPath }
    );
    expect(noTurn.complete).toBe(true);
    const noTurnEvents = traceEvents(noTurnPath);
    expect(noTurnEvents[1].turnId).toBeUndefined();
    expect(noTurnEvents[2].turnId).toBeUndefined();
  });
});

describe('claude-transcript deduplication and ordering', () => {
  it('deduplicates repeated tool_use ids and ignores duplicate results as orphans', () => {
    const lines = [
      userLine(SESSION, 'u1', 'start'),
      assistantLine(SESSION, 'a1', [skillUse('Skill', 'skill-1', 'review-a')]),
      assistantLine(SESSION, 'a2', [skillUse('Skill', 'skill-1', 'review-a')]),
      assistantLine(SESSION, 'a3', [mcpUse('mcp__alpha__echo', 'mcp-1')]),
      assistantLine(SESSION, 'a4', [mcpUse('mcp__alpha__echo', 'mcp-1')]),
      toolResult('mcp-1'),
    ];
    const result = run(jsonl(lines));
    expect(result.mappedSkillActivations).toBe(1);
    expect(result.mappedMcpCalls).toBe(1);
    expect(result.complete).toBe(true);
    const events = traceEvents();
    expect(events.map((e) => e.kind)).toEqual([
      'session_start',
      'skill_activated',
      'mcp_called',
      'session_end',
    ]);

    const dupResultPath = newTrace();
    const dupResult = run(
      jsonl([
        userLine(SESSION, 'u1', 'start'),
        assistantLine(SESSION, 'a1', [mcpUse('mcp__alpha__echo', 'mcp-1')]),
        toolResult('mcp-1'),
        toolResult('mcp-1'),
      ]),
      { tracePath: dupResultPath }
    );
    expect(dupResult.complete).toBe(false);
    expect(dupResult.mappedMcpCalls).toBe(1);
    expect(traceEvents(dupResultPath).map((e) => e.kind)).toEqual([
      'session_start',
      'mcp_called',
    ]);
  });

  it('handles early, missing, and unknown results without fabricating failures', () => {
    const earlyPath = newTrace();
    const early = run(
      jsonl([
        userLine(SESSION, 'u1', 'start'),
        toolResult('mcp-early'),
        assistantLine(SESSION, 'a1', [mcpUse('mcp__alpha__echo', 'mcp-early')]),
      ]),
      { tracePath: earlyPath }
    );
    expect(early.complete).toBe(false);
    expect(early.mappedMcpCalls).toBe(0);
    expect(traceEvents(earlyPath).map((e) => e.kind)).toEqual(['session_start']);

    const missingPath = newTrace();
    const missing = run(
      jsonl([
        userLine(SESSION, 'u1', 'start'),
        assistantLine(SESSION, 'a1', [mcpUse('mcp__alpha__echo', 'mcp-missing')]),
      ]),
      { tracePath: missingPath }
    );
    expect(missing.complete).toBe(false);
    expect(missing.mappedMcpCalls).toBe(0);
    expect(traceEvents(missingPath).map((e) => e.kind)).toEqual(['session_start']);

    const unknownResultPath = newTrace();
    const unknownResult = run(
      jsonl([userLine(SESSION, 'u1', 'start'), toolResult('never-seen')]),
      { tracePath: unknownResultPath }
    );
    expect(unknownResult.complete).toBe(false);
    expect(unknownResult.eventsWritten).toBe(1);
    expect(traceEvents(unknownResultPath).map((e) => e.kind)).toEqual(['session_start']);
  });

  it('ignores tool_result blocks for untracked built-in tools and skills', () => {
    const result = run(
      jsonl([
        userLine(SESSION, 'u1', 'start'),
        assistantLine(SESSION, 'a1', [
          { type: 'tool_use', id: 'builtin-1', name: 'Read', input: { file_path: 'SECRET' } },
          skillUse('Skill', 'skill-1', 'review-a'),
        ]),
        toolResult('builtin-1'),
        toolResult('skill-1'),
      ])
    );
    expect(result.complete).toBe(true);
    expect(traceEvents().map((e) => e.kind)).toEqual([
      'session_start',
      'skill_activated',
      'session_end',
    ]);
  });
});

describe('claude-transcript turn semantics and runtime rules', () => {
  it('reports RL-RUN-02 for colliding skills in one user turn but not across turns', () => {
    const sameTurn = run(
      jsonl([
        userLine(SESSION, 'u1', 'please review'),
        assistantLine(SESSION, 'a1', [
          skillUse('Skill', 'skill-a', 'review-a'),
          skillUse('Skill', 'skill-b', 'review-b'),
        ]),
      ])
    );
    expect(sameTurn.complete).toBe(true);
    const sameReport = analyze();
    expect(sameReport.runtime.findings.some((f) => f.ruleId === 'RL-RUN-02')).toBe(true);

    const acrossPath = newTrace();
    const across = run(
      jsonl([
        userLine(SESSION, 'u1', 'first'),
        assistantLine(SESSION, 'a1', [skillUse('Skill', 'skill-a', 'review-a')]),
        userLine(SESSION, 'u2', 'second'),
        assistantLine(SESSION, 'a2', [skillUse('Skill', 'skill-b', 'review-b')]),
      ]),
      { tracePath: acrossPath }
    );
    expect(across.complete).toBe(true);
    const acrossReport = analyze(acrossPath);
    expect(acrossReport.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-02')).toEqual([]);
  });

  it('omits turnId for sidechain events and does not update the main-chain turn', () => {
    const result = run(
      jsonl([
        userLine(SESSION, 'u1', 'main prompt'),
        assistantLine(SESSION, 'a1', [skillUse('Skill', 'skill-a', 'review-a')]),
        assistantLine(SESSION, 'a2', [skillUse('Skill', 'skill-b', 'review-b')], {
          isSidechain: true,
          promptId: 'sidechain-prompt',
        }),
        assistantLine(SESSION, 'a3', [skillUse('Skill', 'skill-c', 'other-skill')]),
      ])
    );
    expect(result.complete).toBe(true);
    const events = traceEvents();
    expect(events[1].turnId).toBe(hashExternalId('claude-transcript-turn', 'u1'));
    expect(events[2].turnId).toBeUndefined();
    expect(events[3].turnId).toBe(hashExternalId('claude-transcript-turn', 'u1'));

    const report = analyze();
    expect(report.runtime.coverage.incompleteTurnGroups).toBe(1);
    expect(report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-02')).toEqual([]);
  });

  it('reports RL-RUN-01 for unknown skills/servers and RL-RUN-03 for tool errors', () => {
    const result = run(
      jsonl([
        userLine(SESSION, 'u1', 'start'),
        assistantLine(SESSION, 'a1', [
          skillUse('Skill', 'skill-unknown', 'unknown-skill-SECRET'),
          mcpUse('mcp__unknown-server-SECRET__tool', 'mcp-unknown'),
        ]),
        toolResult('mcp-unknown', true, '2026-01-01T00:00:04.000Z'),
      ])
    );
    expect(result.complete).toBe(true);
    const events = traceEvents();
    expect(events[1]).toMatchObject({
      kind: 'skill_activated',
      skillId: shortHash('skill:unknown-skill-secret'),
      activationMode: 'trigger',
    });
    expect(events[2]).toMatchObject({
      kind: 'mcp_called',
      ok: false,
      failureCode: 'tool_error',
      durationMs: 3000,
    });
    expect(events[3]).toMatchObject({ kind: 'session_end', status: 'ok' });

    const report = analyze();
    expect(report.runtime.findings.some((f) => f.ruleId === 'RL-RUN-01')).toBe(true);
    expect(report.runtime.findings.some((f) => f.ruleId === 'RL-RUN-03')).toBe(true);
    const raw = readFileSync(tracePath, 'utf8');
    expect(raw).not.toContain('unknown-skill-SECRET');
    expect(raw).not.toContain('unknown-server-SECRET');
  });

  it('does not emit a failure mcp_called for calls still pending at EOF', () => {
    const result = run(
      jsonl([
        userLine(SESSION, 'u1', 'start'),
        assistantLine(SESSION, 'a1', [mcpUse('mcp__alpha__echo', 'mcp-pending')]),
      ])
    );
    expect(result.complete).toBe(false);
    expect(result.mappedMcpCalls).toBe(0);
    expect(traceEvents().map((e) => e.kind)).toEqual(['session_start']);
    const report = analyze();
    expect(report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-03')).toEqual([]);
    expect(report.runtime.coverage.rulesEvaluated).not.toContain('RL-RUN-05');
  });
});

describe('claude-transcript completeness', () => {
  it('omits session_end and skips RL-RUN-05/06 on invalid JSON lines', () => {
    const result = run(
      jsonl([userLine(SESSION, 'u1', 'start')]) + 'not-json\n'
    );
    expect(result.invalidLines).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.eventsWritten).toBe(1);
    expect(traceEvents().map((e) => e.kind)).toEqual(['session_start']);
    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.meta.incompleteSessions).toBe(1);
    const report = analyze();
    expect(report.runtime.coverage.rulesEvaluated).not.toContain('RL-RUN-05');
    expect(report.runtime.coverage.rulesEvaluated).not.toContain('RL-RUN-06');
    expect(report.runtime.findings.filter((f) => f.ruleId === 'RL-RUN-05')).toEqual([]);
  });

  it('drops oversized lines, marks truncated, and continues parsing later lines', () => {
    const huge = 'x'.repeat(MAX_LINE_BYTES + 16);
    const result = run(
      [
        JSON.stringify(userLine(SESSION, 'u1', 'start')),
        JSON.stringify({ type: 'assistant', sessionId: SESSION, pad: huge }),
        JSON.stringify(assistantLine(SESSION, 'a1', [skillUse('Skill', 's1', 'review-a')])),
      ].join('\n') + '\n'
    );
    expect(result.invalidLines).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.mappedSkillActivations).toBe(1);
    expect(traceEvents().map((e) => e.kind)).toEqual(['session_start', 'skill_activated']);
  });

  it('marks mixed sessionId lines as ignored and incomplete', () => {
    const result = run(
      jsonl([
        userLine(SESSION, 'u1', 'start'),
        userLine('OTHER_SESSION', 'u2', 'other'),
        assistantLine(SESSION, 'a1', [skillUse('Skill', 's1', 'review-a')]),
      ])
    );
    expect(result.ignoredLines).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.eventsWritten).toBe(2);
    expect(traceEvents().map((e) => e.kind)).toEqual(['session_start', 'skill_activated']);
  });

  it('writes start+end(ok) for a clean session with no events and evaluates RL-RUN-05', () => {
    const result = run(jsonl([userLine(SESSION, 'u1', 'hello')]));
    expect(result).toEqual({
      handled: true,
      eventsWritten: 2,
      invalidLines: 0,
      ignoredLines: 0,
      complete: true,
      truncated: false,
      mappedSkillActivations: 0,
      mappedMcpCalls: 0,
    });
    const events = traceEvents();
    expect(events.map((e) => e.kind)).toEqual(['session_start', 'session_end']);
    expect(events[1].status).toBe('ok');
    const report = analyze();
    expect(report.runtime.coverage.rulesEvaluated).toContain('RL-RUN-05');
    expect(report.runtime.findings.some((f) => f.ruleId === 'RL-RUN-05')).toBe(true);
    expect(report.runtime.tokenComparison[0].status).toBe('skipped_missing_runtime_tokens');
  });

  it('writes session_end status error when isApiErrorMessage is present', () => {
    const result = run(
      jsonl([
        userLine(SESSION, 'u1', 'hello'),
        {
          type: 'system',
          sessionId: SESSION,
          isApiErrorMessage: true,
          content: 'SECRET_API_ERROR',
        },
      ])
    );
    expect(result.complete).toBe(true);
    const events = traceEvents();
    expect(events.map((e) => e.kind)).toEqual(['session_start', 'session_end']);
    expect(events[1].status).toBe('error');
    expect(readFileSync(tracePath, 'utf8')).not.toContain('SECRET_API_ERROR');
  });
});

describe('claude-transcript input boundaries', () => {
  it('rejects invalid UTF-8 in input files and inputText', () => {
    const badPath = join(freshDir('bad-utf8'), 'input.jsonl');
    writeFileSync(badPath, Buffer.concat([Buffer.from('{"type":"user","sessionId":"S"}\n'), Buffer.from([0xff, 0xfe])]));
    expectAdapterError(() => run('', { inputPath: badPath }), 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    expect(existsSync(tracePath)).toBe(false);
    expectAdapterError(() => run('{"x":"\uD800"}'), 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    expect(existsSync(tracePath)).toBe(false);
  });

  it('strips BOM, handles CRLF, and decodes multibyte characters across chunk boundaries', () => {
    const input = '\uFEFF' + jsonl([userLine(SESSION, 'u1', 'hello')]).replace(/\n/g, '\r\n');
    const result = run(input);
    expect(result.complete).toBe(true);
    expect(result.eventsWritten).toBe(2);

    const fileTrace = newTrace();
    const filePath = join(freshDir('bom-file'), 'input.jsonl');
    writeFileSync(filePath, input, 'utf8');
    const fromFile = run('', { tracePath: fileTrace, inputPath: filePath });
    expect(fromFile.complete).toBe(true);
    expect(readFileSync(fileTrace, 'utf8')).toBe(readFileSync(tracePath, 'utf8'));

    const chunkTrace = newTrace();
    const chunkPath = join(freshDir('chunks'), 'input.jsonl');
    const line = JSON.stringify({
      ...userLine(SESSION, 'u1', 'hello'),
      pad: 'é'.repeat(40_000),
    });
    writeFileSync(chunkPath, line + '\n', 'utf8');
    const chunkResult = run('', { tracePath: chunkTrace, inputPath: chunkPath });
    expect(chunkResult.complete).toBe(true);
    expect(chunkResult.invalidLines).toBe(0);
  });

  it('treats empty input and input without sessionId as unhandled and writes no trace', () => {
    expect(run('')).toEqual({
      handled: false,
      eventsWritten: 0,
      invalidLines: 0,
      ignoredLines: 0,
      complete: false,
      truncated: false,
      mappedSkillActivations: 0,
      mappedMcpCalls: 0,
    });
    expect(existsSync(tracePath)).toBe(false);

    const blank = run('\n\n  \n');
    expect(blank.handled).toBe(false);
    expect(blank.invalidLines).toBe(0);
    expect(blank.ignoredLines).toBe(0);
    expect(existsSync(tracePath)).toBe(false);

    const noSession = run(jsonl([{ type: 'user', message: { role: 'user', content: 'hi' } }]));
    expect(noSession.handled).toBe(false);
    expect(noSession.eventsWritten).toBe(0);
    expect(noSession.ignoredLines).toBe(1);
    expect(existsSync(tracePath)).toBe(false);

    const invalidOnly = run('not-json\n[]\n42\n');
    expect(invalidOnly.handled).toBe(false);
    expect(invalidOnly.invalidLines).toBe(3);
    expect(existsSync(tracePath)).toBe(false);
  });

  it('enforces byte, line, and event limits', () => {
    const hugePath = join(freshDir('huge'), 'input.jsonl');
    writeFileSync(hugePath, '{}\n', 'utf8');
    truncateSync(hugePath, MAX_INPUT_BYTES + 1);
    expectAdapterError(() => run('', { inputPath: hugePath }), 'CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE');
    expect(existsSync(tracePath)).toBe(false);
    expectAdapterError(() => run('x'.repeat(MAX_INPUT_BYTES + 1)), 'CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE');
    expect(existsSync(tracePath)).toBe(false);

    const exactLines = '\n'.repeat(MAX_LINES);
    const exactResult = run(exactLines);
    expect(exactResult.handled).toBe(false);
    expect(existsSync(tracePath)).toBe(false);
    expectAdapterError(() => run('\n'.repeat(MAX_LINES + 1)), 'CLAUDE_TRANSCRIPT_LINE_LIMIT');
    expect(existsSync(tracePath)).toBe(false);

    const skillLines: Record<string, unknown>[] = [
      userLine(SESSION, 'u1', 'start'),
    ];
    for (let i = 0; i < 10_000; i++) {
      skillLines.push(
        assistantLine(SESSION, `a-${i}`, [skillUse('Skill', `skill-${i}`, 'review-a')])
      );
    }
    expectAdapterError(() => run(jsonl(skillLines)), 'CLAUDE_TRANSCRIPT_EVENT_LIMIT');
    expect(existsSync(tracePath)).toBe(false);

    const pendingLines: Record<string, unknown>[] = [userLine(SESSION, 'u1', 'start')];
    for (let i = 0; i < 10_001; i++) {
      pendingLines.push(
        assistantLine(SESSION, `m-${i}`, [mcpUse('mcp__alpha__echo', `mcp-${i}`)])
      );
    }
    expectAdapterError(() => run(jsonl(pendingLines)), 'CLAUDE_TRANSCRIPT_EVENT_LIMIT');
    expect(existsSync(tracePath)).toBe(false);
  });

  it('rejects symlinks, directories, missing files, and invalid options', () => {
    const real = join(freshDir('real'), 'input.jsonl');
    writeFileSync(real, jsonl([userLine(SESSION, 'u1', 'hello')]), 'utf8');
    const link = join(freshDir('link'), 'input.jsonl');
    symlinkSync(real, link, 'file');
    expectAdapterError(() => run('', { inputPath: link }), 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    expect(existsSync(tracePath)).toBe(false);

    const dir = freshDir('dir-input');
    expectAdapterError(() => run('', { inputPath: dir }), 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    expect(existsSync(tracePath)).toBe(false);

    const missing = join(workRoot, 'missing-input.jsonl');
    expectAdapterError(() => run('', { inputPath: missing }), 'CLAUDE_TRANSCRIPT_IO_ERROR');
    expect(existsSync(tracePath)).toBe(false);

    expectAdapterError(
      () => runClaudeTranscriptAdapter(null as unknown as ClaudeTranscriptOptions),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expectAdapterError(
      () =>
        runClaudeTranscriptAdapter({
          projectDir,
          tracePath,
          env,
        } as ClaudeTranscriptOptions),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expectAdapterError(
      () =>
        runClaudeTranscriptAdapter({
          projectDir,
          tracePath,
          env,
          inputText: 'x',
          inputPath: real,
        }),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expectAdapterError(
      () =>
        runClaudeTranscriptAdapter({
          projectDir,
          tracePath,
          env,
          inputText: 123 as unknown as string,
        }),
      'CLAUDE_TRANSCRIPT_INVALID_INPUT'
    );
  });
});

describe('claude-transcript privacy regression', () => {
  it('keeps secrets, raw IDs, paths, and tool names out of trace and CLI output', async () => {
    const privacyInput = fixtureText('claude-transcript-privacy.jsonl');
    const secrets = [
      'SECRET_',
      'RAW_SESSION',
      'SECRET_RAW_SESSION',
      'SECRET_RAW_TURN_ID',
      'SECRET_RAW_TOOL_USE_ID',
      'SECRET_RAW_MCP_TOOL_ID',
      'SECRET_RAW_ERROR_MESSAGE',
      'unknown-SECRET_SKILL_NAME',
      'unknown-SECRET_MCP_SERVER',
      'mcp__unknown-SECRET_MCP_SERVER__tool',
      'https://SECRET_URL',
      workRoot,
      projectDir,
      fakeHome,
    ];

    const apiTrace = newTrace();
    const result = run(privacyInput, { tracePath: apiTrace });
    expect(result.handled).toBe(true);
    expect(result.complete).toBe(true);
    expect(result.mappedSkillActivations).toBe(1);
    expect(result.mappedMcpCalls).toBe(1);
    const rawTrace = readFileSync(apiTrace, 'utf8');
    for (const secret of secrets) {
      expect(rawTrace).not.toContain(secret);
    }
    expect(traceEvents(apiTrace).map((e) => e.kind)).toEqual([
      'session_start',
      'skill_activated',
      'mcp_called',
      'session_end',
    ]);
    expect(traceEvents(apiTrace)[3].status).toBe('error');

    const fileInput = join(freshDir('privacy-input'), 'input.jsonl');
    writeFileSync(fileInput, privacyInput, 'utf8');

    const cliFileTrace = newTrace();
    const fileRun = await runCliCapture([
      'adapter',
      'claude-transcript',
      '--project',
      projectDir,
      '--trace',
      cliFileTrace,
      '--input',
      fileInput,
    ]);
    expect(fileRun.code).toBe(0);
    expect(fileRun.stdout).toBe('');
    expect(fileRun.stderr).toBe('');
    for (const secret of [...secrets, fileInput]) {
      expect(readFileSync(cliFileTrace, 'utf8')).not.toContain(secret);
      expect(fileRun.stdout).not.toContain(secret);
      expect(fileRun.stderr).not.toContain(secret);
    }

    const cliStdinTrace = newTrace();
    const stdinRun = await runCliCapture(
      ['adapter', 'claude-transcript', '--project', projectDir, '--trace', cliStdinTrace],
      { stdin: privacyInput }
    );
    expect(stdinRun.code).toBe(0);
    expect(stdinRun.stdout).toBe('');
    expect(stdinRun.stderr).toBe('');
    expect(readFileSync(cliStdinTrace, 'utf8')).toBe(readFileSync(cliFileTrace, 'utf8'));

    const badPath = join(freshDir('privacy-bad'), 'input.jsonl');
    writeFileSync(
      badPath,
      Buffer.concat([Buffer.from(privacyInput), Buffer.from([0xff, 0xfe])])
    );
    const badTrace = newTrace();
    const error = expectAdapterError(
      () => run('', { tracePath: badTrace, inputPath: badPath }),
      'CLAUDE_TRANSCRIPT_INVALID_INPUT'
    );
    expect(error.message).not.toContain('SECRET_');
    expect(error.message).not.toContain(workRoot);
    expect(existsSync(badTrace)).toBe(false);

    const cliBad = await runCliCapture(
      ['adapter', 'claude-transcript', '--project', projectDir, '--trace', badTrace, '--input', badPath],
      { stdin: privacyInput }
    );
    expectFixed(cliBad, 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    for (const secret of [...secrets, badPath]) {
      expect(cliBad.stderr).not.toContain(secret);
      expect(cliBad.stdout).not.toContain(secret);
    }
    expect(existsSync(badTrace)).toBe(false);
  });
});

describe('claude-transcript CLI end to end', () => {
  it('imports --input file and stdin, and the trace is analyzable with riglint trace --json', async () => {
    const inputPath = fixturePath('claude-transcript-main.jsonl');
    const fileTrace = newTrace();
    const fileRun = await runCliCapture([
      'adapter',
      'claude-transcript',
      '--project',
      projectDir,
      '--trace',
      fileTrace,
      '--input',
      inputPath,
    ]);
    expect(fileRun.code).toBe(0);
    expect(fileRun.stdout).toBe('');
    expect(fileRun.stderr).toBe('');

    const stdinTrace = newTrace();
    const stdinRun = await runCliCapture(
      ['adapter', 'claude-transcript', '--project', projectDir, '--trace', stdinTrace, '--input', '-'],
      { stdin: fixtureText('claude-transcript-main.jsonl') }
    );
    expect(stdinRun.code).toBe(0);
    expect(stdinRun.stdout).toBe('');
    expect(stdinRun.stderr).toBe('');
    expect(readFileSync(stdinTrace, 'utf8')).toBe(readFileSync(fileTrace, 'utf8'));

    const traceRun = await runCliCapture(['trace', fileTrace, projectDir, '--json']);
    expect(traceRun.code).toBe(0);
    expect(traceRun.stderr).toBe('');
    const report = JSON.parse(traceRun.stdout) as RigLintTraceReport;
    expect(report.redacted).toBe(true);
    expect(report.runtime.sessions).toHaveLength(1);
    expect(report.runtime.sessions[0].complete).toBe(true);
    expect(report.runtime.sessions[0].agent).toBe('claude');
    expect(report.runtime.coverage.rulesEvaluated).toContain('RL-RUN-05');
    expect(report.runtime.findings.some((f) => f.ruleId === 'RL-RUN-05')).toBe(true);
    expect(traceRun.stdout).not.toContain('SECRET_');
  });

  it('returns fixed error codes with exit 1 and never scans home implicitly', async () => {
    const base = ['adapter', 'claude-transcript', '--project', projectDir, '--trace', tracePath];

    const invalidUtf8 = await runCliCapture(base, { stdin: Buffer.from([0xff, 0xfe]) });
    expectFixed(invalidUtf8, 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    expect(existsSync(tracePath)).toBe(false);

    const realInput = join(freshDir('cli-real'), 'input.jsonl');
    writeFileSync(realInput, fixtureText('claude-transcript-main.jsonl'), 'utf8');
    const linkInput = join(freshDir('cli-link'), 'input.jsonl');
    symlinkSync(realInput, linkInput, 'file');
    const symlinkRun = await runCliCapture([...base, '--input', linkInput]);
    expectFixed(symlinkRun, 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    expect(existsSync(tracePath)).toBe(false);

    const dirInput = freshDir('cli-dir');
    const dirRun = await runCliCapture([...base, '--input', dirInput]);
    expectFixed(dirRun, 'CLAUDE_TRANSCRIPT_INVALID_INPUT');
    expect(existsSync(tracePath)).toBe(false);

    const missingInput = join(workRoot, 'cli-missing.jsonl');
    const missingRun = await runCliCapture([...base, '--input', missingInput]);
    expectFixed(missingRun, 'CLAUDE_TRANSCRIPT_IO_ERROR');
    expect(existsSync(tracePath)).toBe(false);

    const hugeInput = join(freshDir('cli-huge'), 'input.jsonl');
    writeFileSync(hugeInput, '{}\n', 'utf8');
    truncateSync(hugeInput, MAX_INPUT_BYTES + 1);
    const hugeRun = await runCliCapture([...base, '--input', hugeInput]);
    expectFixed(hugeRun, 'CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE');
    expect(existsSync(tracePath)).toBe(false);

    const oversizedStdin = await runCliCapture(base, {
      stdin: Buffer.alloc(MAX_INPUT_BYTES + 1, 0x78),
    });
    expectFixed(oversizedStdin, 'CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE');
    expect(existsSync(tracePath)).toBe(false);

    const noRedact = await runCliCapture([...base, '--no-redact']);
    expectFixed(noRedact, 'ADAPTER_INVALID_ARGUMENT');
    expect(existsSync(tracePath)).toBe(false);

    const homeProjects = join(fakeHome, '.claude', 'projects');
    mkdirSync(homeProjects, { recursive: true });
    writeFileSync(
      join(homeProjects, 'home-session.jsonl'),
      fixtureText('claude-transcript-main.jsonl'),
      'utf8'
    );
    const emptyStdin = await runCliCapture(base, { cwd: fakeHome, stdin: '' });
    expect(emptyStdin.code).toBe(0);
    expect(emptyStdin.stdout).toBe('');
    expect(emptyStdin.stderr).toBe('');
    expect(existsSync(tracePath)).toBe(false);
  });

  it('keeps existing adapter codex-exec behavior intact and updates help', async () => {
    const help = await runCliCapture(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('riglint adapter codex-exec');
    expect(help.stdout).toContain('riglint adapter claude-transcript');
  });
});
