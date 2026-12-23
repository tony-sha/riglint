import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashExternalId } from '../src/adapters/index.js';
import { auditInventory } from '../src/analyze/index.js';
import { runCli } from '../src/cli/commands.js';
import { formatSarifReport } from '../src/format/index.js';
import * as browserApi from '../src/index.js';
import { createRiglintMcpRuntime, MCP_TOOL_DEFINITIONS } from '../src/mcp/index.js';
import * as nodeApi from '../src/node.js';
import { registerRiglintExtension } from '../src/pi/index.js';
import type { PiCommandDefinition, PiExtensionAPI, PiToolDefinition } from '../src/pi/index.js';
import { REPORT_INLINE_SCRIPT, REPORT_SCRIPT_CSP_HASH, renderHtmlReport } from '../src/render/index.js';
import {
  RULE_METADATA,
  RULE_METADATA_RUNTIME,
  type McpServerRecord,
  type RigInventory,
  type RigLintReport,
  type RigLintTraceReport,
  type SkillRecord,
} from '../src/types/index.js';
import { shortHash } from '../src/utils/hash.js';
import { TOKEN_ESTIMATOR_VERSION } from '../src/utils/tokens.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIXTURE = path.resolve(REPO_ROOT, 'tests/fixtures/e2e-mcp-server.mjs');
const NODE = process.execPath;
const MAX_HOOK_INPUT = 1_048_576;
const MAX_CODEX_INPUT = 10_485_760;

const RAW_SESSION = (tag: string): string => `E2E_RAW_SESSION_SECRET_${tag}`;
const RAW_PROMPT = (tag: string): string => `E2E_RAW_PROMPT_SECRET_${tag}`;
const RAW_TOOL_OK = (tag: string): string => `E2E_RAW_TOOL_USE_OK_${tag}`;
const RAW_TOOL_FAIL = (tag: string): string => `E2E_RAW_TOOL_USE_FAIL_${tag}`;
const RAW_TOOL_SLOW = (tag: string): string => `E2E_RAW_TOOL_USE_SLOW_${tag}`;
const RAW_THREAD = (tag: string): string => `E2E_RAW_THREAD_SECRET_${tag}`;
const UNKNOWN_SKILL = (tag: string): string => `unknown-e2e-skill-${tag}`;

interface CliCapture {
  code: number;
  stdout: string;
  stderr: string;
  stdoutBytes: Buffer;
  stderrBytes: Buffer;
}

let tmpRoot: string;
let projectDir: string;
let homeDir: string;
let claudeConfigDir: string;
let codexHomeDir: string;
let tracesDir: string;
let ambiguousProjectDir: string;
let baseEnv: Record<string, string | undefined>;
let inventory: RigInventory;
let e2eServer: McpServerRecord;
let hookSkill: SkillRecord;
let baselineFingerprint: string;

function writeFileAt(absPath: string, content: string): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
}

function writeProjectFile(rel: string, content: string, base = projectDir): string {
  const abs = path.join(base, rel);
  writeFileAt(abs, content);
  return abs;
}

function makeDir(rel: string, base = tmpRoot): string {
  const abs = path.join(base, rel);
  fs.mkdirSync(abs, { recursive: true });
  return abs;
}

function writeTraceFile(name: string): string {
  return path.join(tracesDir, name);
}

function readTraceEvents(tracePath: string): Array<Record<string, unknown>> {
  const raw = fs.readFileSync(tracePath, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function assertNoLeak(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    expect(text, `unexpected leak of ${secret}`).not.toContain(secret);
  }
}

const PROBE_DIAGNOSTIC_TRACE_FIELDS = [
  'failureStage',
  'failureReason',
  'stdoutNonJson',
  'stdoutBytes',
  'stdoutClassification',
  'stdoutPreview',
  'stdoutPreviewTruncated',
  'stderrPresent',
  'stderrBytes',
  'stderrLines',
  'stderrClassification',
  'stderrSummary',
  'exitCode',
  'exitSignal',
] as const;

function assertNoProbeDiagnosticsInTrace(tracePath: string): void {
  const raw = fs.readFileSync(tracePath, 'utf8');
  const events = readTraceEvents(tracePath);
  for (const event of events) {
    for (const field of PROBE_DIAGNOSTIC_TRACE_FIELDS) {
      expect(event, `trace event must not contain diagnostic field ${field}`).not.toHaveProperty(field);
    }
  }
  for (const field of PROBE_DIAGNOSTIC_TRACE_FIELDS) {
    expect(raw, `trace JSON must not contain diagnostic field ${field}`).not.toContain(`"${field}"`);
  }
}

async function runCliCapture(
  argv: readonly string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string | Buffer }
): Promise<CliCapture> {
  let stdout = '';
  let stderr = '';
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const stdoutStream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      stdoutChunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const stderrStream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      stderrChunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const code = await runCli(argv, {
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
    isTty: false,
    env: opts?.env ?? baseEnv,
    cwd: opts?.cwd ?? projectDir,
    ...(opts?.stdin === undefined ? {} : { stdin: opts.stdin }),
    stdoutStream,
    stderrStream,
  });
  return {
    code,
    stdout,
    stderr,
    stdoutBytes: Buffer.concat(stdoutChunks),
    stderrBytes: Buffer.concat(stderrChunks),
  };
}

function expectFixed(result: CliCapture, code: string, secrets: readonly string[] = []): void {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe(`riglint: ${code}\n`);
  expect(result.stdoutBytes.length).toBe(0);
  expect(result.stderrBytes.length).toBe(0);
  assertNoLeak(result.stderr, secrets);
}

function scanSecrets(tag: string): string[] {
  return [
    tmpRoot,
    projectDir,
    homeDir,
    RAW_SESSION(tag),
    RAW_PROMPT(tag),
    RAW_TOOL_OK(tag),
    RAW_TOOL_FAIL(tag),
    RAW_TOOL_SLOW(tag),
    RAW_THREAD(tag),
    UNKNOWN_SKILL(tag),
    'E2E_PROMPT_SECRET',
    'E2E_COMMAND_SECRET',
    'E2E_TOOL_ARG_SECRET',
    'E2E_TOOL_RESULT_SECRET',
    'E2E_TOOL_ERROR_SECRET',
    'E2E_TURN_ERROR_SECRET',
    'E2E_SKILL_DESCRIPTION_SECRET',
    'E2E_SKILL_BODY_SECRET',
    'E2E_SKILL_REFERENCE_SECRET',
    'E2E_URL_SECRET',
    'E2E_ENV_SECRET',
  ];
}

async function runHookFlow(tracePath: string): Promise<string> {
  const tag = randomBytes(4).toString('hex');
  const session = RAW_SESSION(tag);
  const prompt = RAW_PROMPT(tag);
  const unknownSkill = UNKNOWN_SKILL(tag);
  const payloads: Array<Record<string, unknown>> = [
    {
      session_id: session,
      hook_event_name: 'SessionStart',
      source: 'startup',
    },
    {
      session_id: session,
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_use_id: `skill-known-${tag}`,
      prompt_id: prompt,
      tool_input: { skill: 'e2e-hook-skill', command: 'E2E_COMMAND_SECRET' },
      prompt: 'E2E_PROMPT_SECRET',
    },
    {
      session_id: session,
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_use_id: `skill-unknown-${tag}`,
      prompt_id: prompt,
      tool_input: { skill: unknownSkill },
    },
    {
      session_id: session,
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__e2e-server__echo_tool',
      tool_use_id: RAW_TOOL_OK(tag),
      mcp_server: 'e2e-server',
      prompt_id: prompt,
      tool_input: { input: 'E2E_TOOL_ARG_SECRET' },
    },
    {
      session_id: session,
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__e2e-server__echo_tool',
      tool_use_id: RAW_TOOL_OK(tag),
      mcp_server: 'e2e-server',
      prompt_id: prompt,
      duration_ms: 1500,
      tool_response: { text: 'E2E_TOOL_RESULT_SECRET' },
    },
    {
      session_id: session,
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__e2e-server__fail_tool',
      tool_use_id: RAW_TOOL_FAIL(tag),
      mcp_server: { name: 'e2e-server' },
      prompt_id: prompt,
    },
    {
      session_id: session,
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'mcp__e2e-server__fail_tool',
      tool_use_id: RAW_TOOL_FAIL(tag),
      mcp_server: { name: 'e2e-server' },
      prompt_id: prompt,
      duration_ms: 50,
      error: 'E2E_TOOL_ERROR_SECRET',
    },
    {
      session_id: session,
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__unknown-e2e-server__slow_tool',
      tool_use_id: RAW_TOOL_SLOW(tag),
      mcp_server: 'unknown-e2e-server',
      prompt_id: prompt,
    },
    {
      session_id: session,
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__unknown-e2e-server__slow_tool',
      tool_use_id: RAW_TOOL_SLOW(tag),
      mcp_server: 'unknown-e2e-server',
      prompt_id: prompt,
      duration_ms: 6000,
      tool_response: { text: 'E2E_TOOL_RESULT_SECRET' },
    },
    {
      session_id: session,
      hook_event_name: 'SessionEnd',
      reason: 'prompt_input_exit',
    },
  ];
  for (const payload of payloads) {
    const result = await runCliCapture(
      ['hook', 'claude-code', '--project', projectDir, '--trace', tracePath],
      { stdin: JSON.stringify(payload) }
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  }
  return tag;
}

async function runCodexFlow(tracePath: string): Promise<string> {
  const tag = randomBytes(4).toString('hex');
  const thread = RAW_THREAD(tag);
  const lines = [
    JSON.stringify({ type: 'thread.started', thread_id: thread }),
    JSON.stringify({
      type: 'item.started',
      item: { type: 'mcp_tool_call', id: 'call-1', server: 'e2e-server' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'mcp_tool_call',
        id: 'call-1',
        server: 'e2e-server',
        status: 'completed',
        duration_ms: 1500,
        arguments: { x: 'E2E_TOOL_ARG_SECRET' },
        result: { text: 'E2E_TOOL_RESULT_SECRET' },
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'mcp_tool_call',
        id: 'call-1',
        server: 'e2e-server',
        status: 'completed',
        duration_ms: 999,
      },
    }),
    JSON.stringify({
      type: 'item.started',
      item: { type: 'mcp_tool_call', id: 'call-2', server: 'e2e-server' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'mcp_tool_call',
        id: 'call-2',
        server: 'e2e-server',
        status: 'failed',
        duration_ms: 6000,
        error: { message: 'E2E_TOOL_ERROR_SECRET' },
      },
    }),
    JSON.stringify({
      type: 'item.started',
      item: { type: 'mcp_tool_call', id: 'call-3', server: 'unknown-e2e-server' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'mcp_tool_call',
        id: 'call-3',
        server: 'unknown-e2e-server',
        status: 'completed',
        duration_ms: 25,
      },
    }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'E2E_TURN_ERROR_SECRET' } }),
  ];
  const result = await runCliCapture(
    ['adapter', 'codex-exec', '--project', projectDir, '--trace', tracePath],
    { stdin: `${lines.join('\n')}\n` }
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
  return tag;
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'riglint-adapters-e2e-')));
  projectDir = makeDir('project');
  homeDir = makeDir('home');
  claudeConfigDir = makeDir('claude-config');
  codexHomeDir = makeDir('codex-home');
  tracesDir = makeDir('traces');
  ambiguousProjectDir = makeDir('ambiguous-project');
  baseEnv = {
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    CODEX_HOME: codexHomeDir,
    NO_COLOR: '1',
    RIGLINT_E2E_ENV_SECRET: 'E2E_ENV_SECRET',
  };

  writeProjectFile('CLAUDE.md', '# E2E project\n\nFollow E2E_INSTRUCTION_SECRET.\n');
  writeProjectFile(
    '.claude/skills/e2e-hook-skill/SKILL.md',
    [
      '---',
      'name: e2e-hook-skill',
      'description: E2E_SKILL_DESCRIPTION_SECRET',
      '---',
      '',
      '# E2E Hook Skill',
      '',
      'E2E_SKILL_BODY_SECRET',
      '',
    ].join('\n')
  );
  writeProjectFile(
    '.claude/skills/e2e-hook-skill/references/notes.md',
    'E2E_SKILL_REFERENCE_SECRET\n'
  );
  writeProjectFile(
    '.mcp.json',
    JSON.stringify(
      {
        mcpServers: {
          'e2e-server': {
            command: NODE,
            args: [FIXTURE],
            env: { E2E_CONFIG_ENV_SECRET: 'E2E_ENV_SECRET' },
          },
          'e2e-cl-server': {
            command: NODE,
            args: [FIXTURE, '--framing', 'content-length'],
          },
          'e2e-http': {
            type: 'http',
            url: 'https://example.invalid/E2E_URL_SECRET',
          },
          'e2e-missing-cmd': {
            command: path.join(tmpRoot, 'missing-e2e-bin'),
            args: ['E2E_COMMAND_ARG_SECRET'],
          },
          'e2e-init-error': {
            command: NODE,
            args: [FIXTURE, '--init-mode', 'error', '--stderr-notice'],
          },
          'e2e-init-exit': {
            command: NODE,
            args: [FIXTURE, '--init-mode', 'exit-before-response'],
          },
          'e2e-r2-keys': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'keys'],
          },
          'e2e-r2-readable': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'readable'],
          },
          'e2e-r2-edge': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'edge'],
          },
          'e2e-r2-env-space': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'env'],
            env: { DB_PASSWORD: 'alpha beta', MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta' },
          },
          'e2e-r2-env-comma': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'env'],
            env: { DB_PASSWORD: 'alpha,beta', MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta' },
          },
          'e2e-r2-env-semicolon': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'env'],
            env: { DB_PASSWORD: 'alpha;beta', MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta' },
          },
          'e2e-r2-env-brace': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'env'],
            env: { DB_PASSWORD: 'alpha}beta', MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta' },
          },
          'e2e-r2-env-bracket': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'env'],
            env: { DB_PASSWORD: 'alpha]beta', MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta' },
          },
          'e2e-r2-env-quote': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'env'],
            env: { DB_PASSWORD: 'alpha"beta', MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta' },
          },
          'e2e-r2-env-newline': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'env'],
            env: { DB_PASSWORD: 'alpha  beta\nline', MY_API_KEY: 'alpha beta', OPENAI_API_KEY: 'alpha beta' },
          },
          'e2e-r2-suffix': {
            command: NODE,
            args: [FIXTURE, '--stdout-r2', 'suffix'],
            env: { CUSTOM_VAR: 'secretvalue' },
          },
        },
      },
      null,
      2
    )
  );
  writeProjectFile(
    '.mcp.json',
    JSON.stringify({
      mcpServers: { 'e2e-dupe': { command: NODE, args: [FIXTURE] } },
    }),
    ambiguousProjectDir
  );
  writeProjectFile(
    '.claude/settings.json',
    JSON.stringify({
      mcpServers: { 'e2e-dupe': { command: NODE, args: [FIXTURE] } },
    }),
    ambiguousProjectDir
  );

  inventory = nodeApi.scanRig({
    projectRoot: projectDir,
    includeProject: true,
    includeGlobal: true,
    env: baseEnv,
  });
  const foundServer = inventory.mcpServers.find(
    (record) => record.name === 'e2e-server' && record.scope === 'project'
  );
  const foundSkill = inventory.skills.find(
    (record) => record.name === 'e2e-hook-skill' && record.scope === 'project'
  );
  if (!foundServer || !foundSkill) {
    throw new Error('E2E fixture inventory is missing expected server or skill');
  }
  e2eServer = foundServer;
  hookSkill = foundSkill;
  baselineFingerprint = nodeApi.computeBaselineFingerprint(inventory);
});

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
});

describe('manifest CLI', () => {
  it('emits a redacted baseline manifest with deterministic entities', async () => {
    const result = await runCliCapture(['manifest', projectDir]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.endsWith('\n')).toBe(true);

    const manifest = JSON.parse(result.stdout) as {
      schemaVersion: string;
      fingerprint: string;
      tokenEstimatorVersion: string;
      entities: Array<{ kind: string; id: string; displayPath: string; hash: string }>;
    };
    expect(manifest.schemaVersion).toBe('1.0');
    expect(manifest.fingerprint).toBe(baselineFingerprint);
    expect(manifest.tokenEstimatorVersion).toBe(TOKEN_ESTIMATOR_VERSION);
    expect(manifest.entities.length).toBeGreaterThan(0);
    expect(new Set(manifest.entities.map((e) => e.kind))).toEqual(
      new Set(['instruction', 'skill', 'mcp'])
    );

    const sorted = [...manifest.entities].sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) ||
        a.id.localeCompare(b.id) ||
        a.displayPath.localeCompare(b.displayPath)
    );
    expect(manifest.entities).toEqual(sorted);
    expect(
      manifest.entities.some(
        (e) => e.kind === 'skill' && e.displayPath === '.claude/skills/e2e-hook-skill/SKILL.md'
      )
    ).toBe(true);
    expect(
      manifest.entities.some((e) => e.kind === 'instruction' && e.displayPath === 'CLAUDE.md')
    ).toBe(true);
    expect(manifest.entities.some((e) => e.kind === 'mcp' && e.displayPath === '.mcp.json')).toBe(
      true
    );
    for (const entity of manifest.entities) {
      expect(entity.displayPath.startsWith('/')).toBe(false);
    }

    assertNoLeak(result.stdout, scanSecrets('none'));

    const jsonFlag = await runCliCapture(['manifest', '--project', projectDir, '--json']);
    expect(jsonFlag.code).toBe(0);
    expect(jsonFlag.stderr).toBe('');
    expect((JSON.parse(jsonFlag.stdout) as { fingerprint: string }).fingerprint).toBe(
      manifest.fingerprint
    );

    const cwdDefault = await runCliCapture(['manifest'], { cwd: projectDir });
    expect(cwdDefault.code).toBe(0);
    expect((JSON.parse(cwdDefault.stdout) as { fingerprint: string }).fingerprint).toBe(
      manifest.fingerprint
    );

    const conflict = await runCliCapture(['manifest', '--project', projectDir, projectDir]);
    expectFixed(conflict, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot]);
  });

  it('writes --out atomically, creating missing parents with private modes', async () => {
    const outPath = path.join(tmpRoot, 'created-parent', 'nested', 'manifest.json');
    const result = await runCliCapture(['manifest', projectDir, '--out', outPath]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(fs.readFileSync(outPath, 'utf8')).toBe(result.stdout);
    expect(fs.statSync(path.dirname(outPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(outPath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(outPath))).toEqual(['manifest.json']);

    const existingParent = path.join(tmpRoot, 'existing-parent');
    fs.mkdirSync(existingParent, { mode: 0o755 });
    fs.chmodSync(existingParent, 0o755);
    const childDir = path.join(existingParent, 'child');
    const existingResult = await runCliCapture([
      'manifest',
      projectDir,
      '--out',
      path.join(childDir, 'm.json'),
    ]);
    expect(existingResult.code).toBe(0);
    expect(fs.statSync(existingParent).mode & 0o777).toBe(0o755);
    expect(fs.statSync(childDir).mode & 0o777).toBe(0o700);

    const beforeOverwrite = fs.readFileSync(path.join(childDir, 'm.json'), 'utf8');
    fs.writeFileSync(path.join(childDir, 'm.json'), 'stale\n', 'utf8');
    const overwrite = await runCliCapture([
      'manifest',
      projectDir,
      '--out',
      path.join(childDir, 'm.json'),
    ]);
    expect(overwrite.code).toBe(0);
    expect(fs.readFileSync(path.join(childDir, 'm.json'), 'utf8')).toBe(beforeOverwrite);
    expect(fs.statSync(path.join(childDir, 'm.json')).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(childDir)).toEqual(['m.json']);
  });

  it('rejects symlinked parents, non-directory parents, and unsafe targets', async () => {
    const realOutDir = makeDir('real-out');
    const linkDir = path.join(tmpRoot, 'link-out');
    fs.symlinkSync(realOutDir, linkDir, 'dir');
    const linkParentOut = path.join(linkDir, 'manifest.json');
    const linkParent = await runCliCapture(['manifest', projectDir, '--out', linkParentOut]);
    expectFixed(linkParent, 'ADAPTER_INVALID_ARGUMENT', [tmpRoot, realOutDir, linkDir]);
    expect(fs.existsSync(path.join(realOutDir, 'manifest.json'))).toBe(false);

    const blocker = path.join(tmpRoot, 'out-blocker');
    fs.writeFileSync(blocker, 'not a directory\n', 'utf8');
    const nonDir = await runCliCapture([
      'manifest',
      projectDir,
      '--out',
      path.join(blocker, 'manifest.json'),
    ]);
    expectFixed(nonDir, 'ADAPTER_INVALID_ARGUMENT', [tmpRoot, blocker]);

    const realTarget = path.join(tmpRoot, 'real-target.json');
    fs.writeFileSync(realTarget, 'original\n', 'utf8');
    const targetLink = path.join(tmpRoot, 'target-link.json');
    fs.symlinkSync(realTarget, targetLink, 'file');
    const symlinkTarget = await runCliCapture(['manifest', projectDir, '--out', targetLink]);
    expectFixed(symlinkTarget, 'ADAPTER_INVALID_ARGUMENT', [tmpRoot, realTarget, targetLink]);
    expect(fs.readFileSync(realTarget, 'utf8')).toBe('original\n');

    const targetDir = await runCliCapture(['manifest', projectDir, '--out', realOutDir]);
    expectFixed(targetDir, 'ADAPTER_INVALID_ARGUMENT', [tmpRoot, realOutDir]);

    const projectTarget = await runCliCapture(['manifest', projectDir, '--out', projectDir]);
    expectFixed(projectTarget, 'ADAPTER_INVALID_ARGUMENT', [tmpRoot, projectDir]);
  });

  it('reports fixed errors for missing project and rejected flags', async () => {
    const missing = path.join(tmpRoot, 'missing-project');
    const missingResult = await runCliCapture(['manifest', '--project', missing]);
    expectFixed(missingResult, 'ADAPTER_INVALID_ARGUMENT', [tmpRoot, missing]);

    const noRedact = await runCliCapture(['manifest', projectDir, '--no-redact']);
    expectFixed(noRedact, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot]);
  });
});

describe('hook claude-code CLI', () => {
  it('records hashed session, skill, and MCP events without raw payload leaks', async () => {
    const tracePath = writeTraceFile('hook-flow.jsonl');
    const tag = await runHookFlow(tracePath);
    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(7);

    const sessionId = hashExternalId('claude-session', RAW_SESSION(tag));
    const turnId = hashExternalId('claude-turn', RAW_PROMPT(tag));

    expect(events[0]).toMatchObject({
      kind: 'session_start',
      agent: 'claude',
      sessionId,
      baselineFingerprint,
      tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    });
    expect(events[1]).toMatchObject({
      kind: 'skill_activated',
      sessionId,
      skillId: hookSkill.id,
      activationMode: 'trigger',
      turnId,
    });
    expect(events[2]).toMatchObject({
      kind: 'skill_activated',
      sessionId,
      skillId: shortHash(`skill:${UNKNOWN_SKILL(tag)}`),
      activationMode: 'trigger',
      turnId,
    });
    expect(events[3]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: e2eServer.id,
      ok: true,
      durationMs: 1500,
    });
    expect(events[3].failureCode).toBeUndefined();
    expect(events[4]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: e2eServer.id,
      ok: false,
      failureCode: 'tool_error',
      durationMs: 50,
    });
    expect(events[5]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: shortHash('mcp:unknown-e2e-server'),
      ok: true,
      durationMs: 6000,
    });
    expect(events[6]).toMatchObject({ kind: 'session_end', sessionId, status: 'ok' });

    const rawTrace = fs.readFileSync(tracePath, 'utf8');
    assertNoLeak(rawTrace, [
      ...scanSecrets(tag),
      'e2e-hook-skill',
      'e2e-server',
      'unknown-e2e-server',
    ]);

    const skillStateDir = path.join(os.tmpdir(), 'riglint-hook-state');
    if (fs.existsSync(skillStateDir)) {
      const leftovers = fs.readdirSync(skillStateDir);
      for (const leftover of leftovers) {
        expect(leftover).not.toContain(RAW_SESSION(tag));
      }
    }
  });

  it('ignores unsupported events cleanly and reports fixed input errors', async () => {
    const unsupportedTrace = writeTraceFile('hook-unsupported.jsonl');
    const unsupported = await runCliCapture(
      ['hook', 'claude-code', '--project', projectDir, '--trace', unsupportedTrace],
      {
        stdin: JSON.stringify({
          session_id: 'E2E_UNSUPPORTED_SESSION_SECRET',
          hook_event_name: 'Notification',
        }),
      }
    );
    expect(unsupported.code).toBe(0);
    expect(unsupported.stdout).toBe('');
    expect(unsupported.stderr).toBe('');
    expect(fs.existsSync(unsupportedTrace)).toBe(false);

    const badTrace = writeTraceFile('hook-errors.jsonl');
    const malformed = await runCliCapture(
      ['hook', 'claude-code', '--project', projectDir, '--trace', badTrace],
      { stdin: '{' }
    );
    expectFixed(malformed, 'HOOK_INVALID_INPUT', [projectDir, tmpRoot, badTrace]);

    const empty = await runCliCapture(
      ['hook', 'claude-code', '--project', projectDir, '--trace', badTrace],
      { stdin: '' }
    );
    expectFixed(empty, 'HOOK_INVALID_INPUT', [badTrace]);

    const nonObject = await runCliCapture(
      ['hook', 'claude-code', '--project', projectDir, '--trace', badTrace],
      { stdin: '[]' }
    );
    expectFixed(nonObject, 'HOOK_INVALID_INPUT', [badTrace]);

    const invalidUtf8 = await runCliCapture(
      ['hook', 'claude-code', '--project', projectDir, '--trace', badTrace],
      { stdin: Buffer.from([0xff, 0xfe]) }
    );
    expectFixed(invalidUtf8, 'HOOK_INVALID_INPUT', [badTrace]);

    const oversized = await runCliCapture(
      ['hook', 'claude-code', '--project', projectDir, '--trace', badTrace],
      { stdin: `{"pad":"${'x'.repeat(MAX_HOOK_INPUT)}"}` }
    );
    expectFixed(oversized, 'HOOK_INPUT_TOO_LARGE', [projectDir, tmpRoot, badTrace]);

    const noRedact = await runCliCapture([
      'hook',
      'claude-code',
      '--project',
      projectDir,
      '--trace',
      badTrace,
      '--no-redact',
    ]);
    expectFixed(noRedact, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot, badTrace]);
    expect(fs.existsSync(badTrace)).toBe(false);
  });
});

describe('codex-exec adapter CLI', () => {
  it('parses JSONL call lifecycle, deduplicates completions, and redacts raw input', async () => {
    const tracePath = writeTraceFile('codex-flow.jsonl');
    const tag = await runCodexFlow(tracePath);
    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(5);

    const sessionId = hashExternalId('codex-thread', RAW_THREAD(tag));
    expect(events[0]).toMatchObject({
      kind: 'session_start',
      agent: 'codex',
      sessionId,
      baselineFingerprint,
    });
    expect(events[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: e2eServer.id,
      ok: true,
      durationMs: 1500,
    });
    expect(events[1].failureCode).toBeUndefined();
    expect(events[2]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: e2eServer.id,
      ok: false,
      failureCode: 'tool_error',
      durationMs: 6000,
    });
    expect(events[3]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: shortHash('mcp:unknown-e2e-server'),
      ok: true,
      durationMs: 25,
    });
    expect(events[4]).toMatchObject({ kind: 'session_end', sessionId, status: 'error' });

    const rawTrace = fs.readFileSync(tracePath, 'utf8');
    assertNoLeak(rawTrace, [...scanSecrets(tag), 'e2e-server', 'unknown-e2e-server']);
  });

  it('reads --input files and records pending calls as protocol failures', async () => {
    const tag = randomBytes(4).toString('hex');
    const inputPath = path.join(tmpRoot, `codex-input-${tag}.jsonl`);
    fs.writeFileSync(
      inputPath,
      [
        JSON.stringify({ type: 'thread.started', thread_id: RAW_THREAD(tag) }),
        JSON.stringify({
          type: 'item.started',
          item: { type: 'mcp_tool_call', id: 'pending-1', server: 'e2e-server' },
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const tracePath = writeTraceFile('codex-pending.jsonl');
    const result = await runCliCapture([
      'adapter',
      'codex-exec',
      '--project',
      projectDir,
      '--trace',
      tracePath,
      '--input',
      inputPath,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');

    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      kind: 'session_start',
      sessionId: hashExternalId('codex-thread', RAW_THREAD(tag)),
    });
    expect(events[1]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: e2eServer.id,
      ok: false,
      failureCode: 'protocol_error',
    });
    expect(typeof events[1].durationMs).toBe('number');
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'error' });
    assertNoLeak(fs.readFileSync(tracePath, 'utf8'), scanSecrets(tag));
  });

  it('rejects invalid UTF-8, unsafe input files, oversized input, and --no-redact', async () => {
    const tracePath = writeTraceFile('codex-errors.jsonl');
    const baseArgs = ['adapter', 'codex-exec', '--project', projectDir, '--trace', tracePath];

    const invalidUtf8 = await runCliCapture(baseArgs, {
      stdin: Buffer.from([0xff, 0xfe]),
    });
    expectFixed(invalidUtf8, 'CODEX_INVALID_INPUT', [projectDir, tmpRoot, tracePath]);

    const realInput = path.join(tmpRoot, 'codex-real-input.jsonl');
    fs.writeFileSync(realInput, '{}\n', 'utf8');
    const linkInput = path.join(tmpRoot, 'codex-link-input.jsonl');
    fs.symlinkSync(realInput, linkInput, 'file');
    const symlinkInput = await runCliCapture([...baseArgs, '--input', linkInput]);
    expectFixed(symlinkInput, 'CODEX_INVALID_INPUT', [tmpRoot, linkInput, realInput]);

    const dirInput = makeDir('codex-input-dir');
    const directoryInput = await runCliCapture([...baseArgs, '--input', dirInput]);
    expectFixed(directoryInput, 'CODEX_INVALID_INPUT', [tmpRoot, dirInput]);

    const missingInput = path.join(tmpRoot, 'codex-missing-input.jsonl');
    const missing = await runCliCapture([...baseArgs, '--input', missingInput]);
    expectFixed(missing, 'ADAPTER_IO_ERROR', [tmpRoot, missingInput]);

    const hugeInput = path.join(tmpRoot, 'codex-huge-input.jsonl');
    fs.writeFileSync(hugeInput, '{}\n', 'utf8');
    fs.truncateSync(hugeInput, MAX_CODEX_INPUT + 1);
    const oversizedFile = await runCliCapture([...baseArgs, '--input', hugeInput]);
    expectFixed(oversizedFile, 'CODEX_INPUT_TOO_LARGE', [tmpRoot, hugeInput]);

    const oversizedStdin = await runCliCapture(baseArgs, {
      stdin: Buffer.alloc(MAX_CODEX_INPUT + 1, 0x78),
    });
    expectFixed(oversizedStdin, 'CODEX_INPUT_TOO_LARGE', [projectDir, tmpRoot, tracePath]);

    const noRedact = await runCliCapture([...baseArgs, '--no-redact']);
    expectFixed(noRedact, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot, tracePath]);
    expect(fs.existsSync(tracePath)).toBe(false);
  });
});

describe('mcp-proxy CLI', () => {
  const initializeLine = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'riglint-e2e', version: '1.0.0' },
    },
  });
  const sessionMessages = [
    initializeLine,
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'echo_tool', arguments: { input: 'E2E_TOOL_ARG_SECRET' } },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'fail_tool', arguments: {} },
    }),
  ].join('\n') + '\n';

  it('transparently proxies stdio frames and records trace events', async () => {
    const tracePath = writeTraceFile('mcp-proxy-ok.jsonl');
    const result = await runCliCapture(
      [
        'mcp-proxy',
        '--project',
        projectDir,
        '--server',
        'e2e-server',
        '--trace',
        tracePath,
        '--',
        NODE,
        FIXTURE,
        '--framing',
        'auto',
        '--stderr-notice',
      ],
      { stdin: sessionMessages }
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');

    const proxied = result.stdoutBytes.toString('utf8');
    for (const id of ['"id":1', '"id":2', '"id":3', '"id":4']) {
      expect(proxied).toContain(id);
    }
    expect(proxied).toContain('E2E_TOOL_DESCRIPTION_SECRET');
    expect(proxied).toContain('E2E_TOOL_RESULT_SECRET');
    expect(proxied).toContain('E2E_TOOL_ERROR_SECRET');
    expect(result.stderrBytes.toString('utf8')).toContain('E2E_STDERR_NOTICE\n');

    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({ kind: 'session_start', agent: 'claude' });
    expect(events[1]).toMatchObject({
      kind: 'mcp_started',
      mcpServerId: e2eServer.id,
      ok: true,
    });
    expect(events[2]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: e2eServer.id,
      ok: true,
    });
    expect(events[3]).toMatchObject({
      kind: 'mcp_called',
      mcpServerId: e2eServer.id,
      ok: false,
      failureCode: 'tool_error',
    });
    expect(events[4]).toMatchObject({ kind: 'session_end', status: 'ok' });

    const rawTrace = fs.readFileSync(tracePath, 'utf8');
    assertNoLeak(rawTrace, [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
      'e2e-server',
      'echo_tool',
      'fail_tool',
      'E2E_TOOL_ARG_SECRET',
      'E2E_TOOL_RESULT_SECRET',
      'E2E_TOOL_ERROR_SECRET',
      'E2E_TOOL_DESCRIPTION_SECRET',
    ]);
  });

  it('records spawn failure with a fixed error and no passthrough bytes', async () => {
    const tracePath = writeTraceFile('mcp-proxy-spawn.jsonl');
    const missingBin = path.join(tmpRoot, 'missing-e2e-bin');
    const result = await runCliCapture(
      [
        'mcp-proxy',
        '--project',
        projectDir,
        '--server',
        'e2e-server',
        '--trace',
        tracePath,
        '--',
        missingBin,
        'E2E_COMMAND_ARG_SECRET',
      ],
      { stdin: `${initializeLine}\n` }
    );
    expectFixed(result, 'MCP_PROXY_SPAWN_FAILED', [
      tmpRoot,
      projectDir,
      missingBin,
      'E2E_COMMAND_ARG_SECRET',
    ]);
    expect(result.stdoutBytes.length).toBe(0);
    expect(result.stderrBytes.length).toBe(0);

    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ kind: 'session_start' });
    expect(events[1]).toMatchObject({
      kind: 'mcp_started',
      mcpServerId: e2eServer.id,
      ok: false,
      failureCode: 'spawn_error',
      durationMs: 0,
    });
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'error' });
    assertNoLeak(fs.readFileSync(tracePath, 'utf8'), [
      ...scanSecrets('none'),
      missingBin,
      'E2E_COMMAND_ARG_SECRET',
    ]);
  });

  it('records initialize early exit as protocol_error with exit 1 and no output', async () => {
    const tracePath = writeTraceFile('mcp-proxy-early-exit.jsonl');
    const result = await runCliCapture(
      [
        'mcp-proxy',
        '--project',
        projectDir,
        '--server',
        'e2e-server',
        '--trace',
        tracePath,
        '--',
        NODE,
        FIXTURE,
        '--framing',
        'ndjson',
        '--init-mode',
        'exit-before-response',
      ],
      { stdin: `${initializeLine}\n` }
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stdoutBytes.length).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stderrBytes.length).toBe(0);

    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(3);
    expect(events[1]).toMatchObject({
      kind: 'mcp_started',
      mcpServerId: e2eServer.id,
      ok: false,
      failureCode: 'protocol_error',
    });
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'error' });
    assertNoLeak(fs.readFileSync(tracePath, 'utf8'), [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
    ]);
  });

  it('records JSON-RPC initialize errors while preserving proxied output', async () => {
    const tracePath = writeTraceFile('mcp-proxy-init-error.jsonl');
    const result = await runCliCapture(
      [
        'mcp-proxy',
        '--project',
        projectDir,
        '--server',
        'e2e-server',
        '--trace',
        tracePath,
        '--',
        NODE,
        FIXTURE,
        '--framing',
        'ndjson',
        '--init-mode',
        'error',
      ],
      { stdin: `${initializeLine}\n` }
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stderrBytes.length).toBe(0);
    expect(result.stdoutBytes.toString('utf8')).toContain('E2E_INIT_ERROR_SECRET');

    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(3);
    expect(events[1]).toMatchObject({
      kind: 'mcp_started',
      mcpServerId: e2eServer.id,
      ok: false,
      failureCode: 'protocol_error',
    });
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'error' });
    assertNoLeak(fs.readFileSync(tracePath, 'utf8'), [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
      'E2E_INIT_ERROR_SECRET',
    ]);
  });

  it('reports fixed validation errors without leaking arguments or paths', async () => {
    const tracePath = writeTraceFile('mcp-proxy-errors.jsonl');
    const missingServer = await runCliCapture(
      [
        'mcp-proxy',
        '--project',
        projectDir,
        '--server',
        'missing-e2e-server',
        '--trace',
        tracePath,
        '--',
        NODE,
        FIXTURE,
        'E2E_COMMAND_ARG_SECRET',
      ],
      { stdin: `${initializeLine}\n` }
    );
    expectFixed(missingServer, 'MCP_SERVER_NOT_FOUND', [
      projectDir,
      tmpRoot,
      FIXTURE,
      NODE,
      'E2E_COMMAND_ARG_SECRET',
    ]);
    expect(fs.existsSync(tracePath)).toBe(false);

    const missingPassthrough = await runCliCapture([
      'mcp-proxy',
      '--project',
      projectDir,
      '--server',
      'e2e-server',
      '--trace',
      tracePath,
    ]);
    expectFixed(missingPassthrough, 'MCP_PROXY_INVALID_ARGS', [projectDir, tmpRoot, tracePath]);

    const missingServerFlag = await runCliCapture([
      'mcp-proxy',
      '--project',
      projectDir,
      '--trace',
      tracePath,
      '--',
      NODE,
      FIXTURE,
    ]);
    expectFixed(missingServerFlag, 'MCP_PROXY_INVALID_ARGS', [projectDir, tmpRoot]);

    const missingTrace = await runCliCapture([
      'mcp-proxy',
      '--project',
      projectDir,
      '--server',
      'e2e-server',
      '--',
      NODE,
      FIXTURE,
    ]);
    expectFixed(missingTrace, 'MCP_PROXY_INVALID_ARGS', [projectDir, tmpRoot]);

    const noRedact = await runCliCapture([
      'mcp-proxy',
      '--project',
      projectDir,
      '--server',
      'e2e-server',
      '--trace',
      tracePath,
      '--no-redact',
      '--',
      NODE,
      FIXTURE,
    ]);
    expectFixed(noRedact, 'MCP_PROXY_INVALID_ARGS', [projectDir, tmpRoot, tracePath]);
  });
});

describe('probe mcp CLI', () => {
  it('probes a stdio server over auto framing and writes redacted trace events', async () => {
    const tracePath = writeTraceFile('probe-mcp-ok.jsonl');
    const result = await runCliCapture([
      'probe',
      'mcp',
      'e2e-server',
      '--project',
      projectDir,
      '--trace-out',
      tracePath,
      '--json',
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const probe = JSON.parse(result.stdout) as {
      ok: boolean;
      serverRef: string;
      displayPath: string;
      transport: string;
      startupMs: number;
      toolsListMs: number;
      toolCount: number;
      schemaTokenEstimate: number;
      failureCode?: string;
    };
    expect(probe.ok).toBe(true);
    expect(probe.serverRef).toBe(shortHash('mcp:' + e2eServer.id));
    expect(probe.displayPath).toBe('.mcp.json');
    expect(probe.transport).toBe('stdio');
    expect(Number.isFinite(probe.startupMs)).toBe(true);
    expect(probe.startupMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(probe.toolsListMs)).toBe(true);
    expect(probe.toolsListMs).toBeGreaterThanOrEqual(0);
    expect(probe.toolCount).toBe(3);
    expect(probe.schemaTokenEstimate).toBeGreaterThan(0);
    expect(probe.failureCode).toBeUndefined();

    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ kind: 'session_start', agent: 'claude' });
    expect(events[1]).toMatchObject({
      kind: 'mcp_started',
      mcpServerId: e2eServer.id,
      ok: true,
      durationMs: probe.startupMs,
    });
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'ok' });
    expect(events.some((event) => event.kind === 'mcp_called')).toBe(false);
    assertNoProbeDiagnosticsInTrace(tracePath);

    const combined = result.stdout + fs.readFileSync(tracePath, 'utf8');
    assertNoLeak(combined, [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
      'e2e-server',
      'echo_tool',
      'fail_tool',
      'slow_tool',
      'E2E_TOOL_DESCRIPTION_SECRET',
      'E2E_FAIL_DESCRIPTION_SECRET',
      'E2E_SLOW_DESCRIPTION_SECRET',
      'E2E_TOOL_RESULT_SECRET',
      'E2E_TOOL_ERROR_SECRET',
      'E2E_INIT_ERROR_SECRET',
    ]);
  });

  it('supports content-length framing and human-readable summaries', async () => {
    const tracePath = writeTraceFile('probe-mcp-content-length.jsonl');
    const result = await runCliCapture([
      'probe',
      'mcp',
      'e2e-cl-server',
      '--project',
      projectDir,
      '--framing',
      'content-length',
      '--trace-out',
      tracePath,
      '--json',
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const probe = JSON.parse(result.stdout) as { ok: boolean; toolCount: number; serverRef: string };
    expect(probe.ok).toBe(true);
    expect(probe.toolCount).toBe(3);
    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(3);
    expect(events[1]).toMatchObject({ kind: 'mcp_started', ok: true });
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'ok' });
    assertNoProbeDiagnosticsInTrace(tracePath);
    assertNoLeak(result.stdout + fs.readFileSync(tracePath, 'utf8'), [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
      'e2e-cl-server',
      'echo_tool',
      'fail_tool',
      'slow_tool',
      'E2E_TOOL_DESCRIPTION_SECRET',
    ]);

    const summary = await runCliCapture([
      'probe',
      'mcp',
      'e2e-server',
      '--project',
      projectDir,
    ]);
    expect(summary.code).toBe(0);
    expect(summary.stderr).toBe('');
    expect(summary.stdout.endsWith('\n')).toBe(true);
    expect(summary.stdout).toContain('ok: true');
    expect(summary.stdout).toContain(`serverRef: ${shortHash('mcp:' + e2eServer.id)}`);
    expect(summary.stdout).toContain('displayPath: .mcp.json');
    expect(summary.stdout).toContain('transport: stdio');
    expect(summary.stdout).toContain('startupMs: ');
    expect(summary.stdout).toContain('toolsListMs: ');
    expect(summary.stdout).toContain('toolCount: 3');
    expect(summary.stdout).toContain('schemaTokenEstimate: ');
    assertNoLeak(summary.stdout, [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
      'e2e-server',
      'echo_tool',
      'E2E_TOOL_DESCRIPTION_SECRET',
    ]);
  });

  it('redacts R2 sensitive keys, env values, escaped JSON, and placeholder keys in CLI diagnostics', async () => {
    const runProbeCli = async (
      serverName: string,
      traceName: string,
    ): Promise<{ preview: string; combined: string; rawStdout: string }> => {
      const tracePath = writeTraceFile(traceName);
      const result = await runCliCapture([
        'probe',
        'mcp',
        serverName,
        '--project',
        projectDir,
        '--trace-out',
        tracePath,
        '--json',
      ]);
      expect(result.code, serverName).toBe(1);
      expect(result.stderr, serverName).toBe('');
      const probe = JSON.parse(result.stdout) as {
        ok: boolean;
        failureCode?: string;
        failureStage?: string;
        failureReason?: string;
        stdoutNonJson?: boolean;
        stdoutPreview?: string;
      };
      expect(probe.ok, serverName).toBe(false);
      expect(probe.failureCode, serverName).toBe('protocol_error');
      expect(probe.failureStage, serverName).toBe('initialize');
      expect(probe.failureReason, serverName).toBe('stdout_not_json');
      expect(probe.stdoutNonJson, serverName).toBe(true);
      const combined = result.stdout + fs.readFileSync(tracePath, 'utf8');
      assertNoProbeDiagnosticsInTrace(tracePath);
      assertNoLeak(combined, [FIXTURE, NODE]);
      return { preview: probe.stdoutPreview ?? '', combined, rawStdout: result.stdout };
    };

    const keys = await runProbeCli('e2e-r2-keys', 'probe-mcp-r2-keys.jsonl');
    for (const leaked of ['openai_camel_secret', 'access_camel_secret', 'db_camel_secret', 'hunter2']) {
      assertNoLeak(keys.combined, [leaked]);
    }
    expect(keys.preview).toContain('openaiApiKey=[REDACTED]');
    expect(keys.preview).toContain('myAccessToken=[REDACTED]');
    expect(keys.preview).toContain('dbPassword=[REDACTED]');
    expect(keys.preview).toContain('password.raw=[REDACTED]');
    expect(keys.preview).toContain('secret123=[REDACTED]');

    for (const variant of ['space', 'comma', 'semicolon', 'brace', 'bracket', 'quote', 'newline']) {
      const env = await runProbeCli(`e2e-r2-env-${variant}`, `probe-mcp-r2-env-${variant}.jsonl`);
      assertNoLeak(env.combined, ['alpha', 'beta']);
      expect(env.preview, variant).not.toContain('line');
      expect(env.preview, variant).toContain('DB_PASSWORD=[REDACTED_ENV]');
      if (variant === 'newline') {
        expect(env.preview, variant).toBe('DB_PASSWORD=[REDACTED_ENV]');
      } else {
        expect(env.preview, variant).toContain('[REDACTED_IDENTIFIER]=[REDACTED_ENV]');
      }
    }

    const suffix = await runProbeCli('e2e-r2-suffix', 'probe-mcp-r2-suffix.jsonl');
    assertNoLeak(suffix.combined, ['secretvalue', 'more', 'tail']);
    expect(suffix.preview).toContain('CUSTOM_VAR=[REDACTED_ENV]');

    const readable = await runProbeCli('e2e-r2-readable', 'probe-mcp-r2-readable.jsonl');
    expect(readable.preview).toBe(
      'package.json server.js index.html processRequestHandler mcp_server_diagnostics supercalifragilisticexpialidocious token=[REDACTED]&foo=bar'
    );

    const edge = await runProbeCli('e2e-r2-edge', 'probe-mcp-r2-edge.jsonl');
    assertNoLeak(edge.combined, ['escaped_secret', 'bare_placeholder_secret', 'quoted_placeholder_secret']);
    expect(edge.preview).toContain('{\\"token\\":\\"[REDACTED]\\"}');
    expect(edge.preview).toContain('[REDACTED]=[REDACTED]');
    expect(edge.preview).toContain('"[REDACTED]": "[REDACTED]"');
  }, 120000);

  it('records spawn and protocol failures as JSON with exit 1', async () => {
    const spawnTrace = writeTraceFile('probe-mcp-spawn.jsonl');
    const spawnResult = await runCliCapture([
      'probe',
      'mcp',
      'e2e-missing-cmd',
      '--project',
      projectDir,
      '--trace-out',
      spawnTrace,
      '--json',
      '--timeout-ms',
      '5000',
    ]);
    expect(spawnResult.code).toBe(1);
    expect(spawnResult.stderr).toBe('');
    const spawnProbe = JSON.parse(spawnResult.stdout) as {
      ok: boolean;
      failureCode?: string;
    };
    expect(spawnProbe.ok).toBe(false);
    expect(spawnProbe.failureCode).toBe('spawn_error');
    const spawnEvents = readTraceEvents(spawnTrace);
    expect(spawnEvents).toHaveLength(3);
    const missingServerRecord = inventory.mcpServers.find(
      (record) => record.name === 'e2e-missing-cmd' && record.scope === 'project'
    );
    expect(missingServerRecord).toBeDefined();
    expect(spawnEvents[1]).toMatchObject({
      kind: 'mcp_started',
      mcpServerId: missingServerRecord?.id,
      ok: false,
      failureCode: 'spawn_error',
    });
    expect(typeof spawnEvents[1].durationMs).toBe('number');
    expect(spawnEvents[2]).toMatchObject({ kind: 'session_end', status: 'error' });
    assertNoProbeDiagnosticsInTrace(spawnTrace);
    assertNoLeak(spawnResult.stdout + fs.readFileSync(spawnTrace, 'utf8'), [
      ...scanSecrets('none'),
      path.join(tmpRoot, 'missing-e2e-bin'),
      'E2E_COMMAND_ARG_SECRET',
    ]);

    const protocolTrace = writeTraceFile('probe-mcp-protocol.jsonl');
    const protocolResult = await runCliCapture([
      'probe',
      'mcp',
      'e2e-init-error',
      '--project',
      projectDir,
      '--trace-out',
      protocolTrace,
      '--json',
    ]);
    expect(protocolResult.code).toBe(1);
    expect(protocolResult.stderr).toBe('');
    const protocolProbe = JSON.parse(protocolResult.stdout) as {
      ok: boolean;
      failureCode?: string;
      failureStage?: string;
      failureReason?: string;
      stdoutNonJson?: boolean;
      stdoutClassification?: string;
      stderrPresent?: boolean;
      stderrBytes?: number;
      stderrLines?: number;
      stderrClassification?: string;
      stderrSummary?: string;
      exitCode?: number;
    };
    expect(protocolProbe.ok).toBe(false);
    expect(protocolProbe.failureCode).toBe('protocol_error');
    expect(protocolProbe.failureStage).toBe('initialize');
    expect(protocolProbe.failureReason).toBe('handshake_error');
    expect(protocolProbe.stdoutNonJson).toBe(false);
    expect(protocolProbe.stdoutClassification).toBe('unknown');
    expect(protocolProbe.exitCode).toBeUndefined();
    expect(protocolProbe.stderrPresent).toBe(true);
    expect(protocolProbe.stderrBytes).toBeGreaterThan(0);
    expect(protocolProbe.stderrLines).toBe(1);
    expect(protocolProbe.stderrClassification).toBe('unknown');
    expect(protocolProbe.stderrSummary).toContain(
      'stderr non-empty: classification=unknown lines=1 bytes='
    );
    expect(protocolProbe.stderrSummary).toContain('raw content omitted for privacy');
    const protocolEvents = readTraceEvents(protocolTrace);
    expect(protocolEvents).toHaveLength(3);
    expect(protocolEvents[1]).toMatchObject({
      kind: 'mcp_started',
      ok: false,
      failureCode: 'protocol_error',
    });
    expect(protocolEvents[2]).toMatchObject({ kind: 'session_end', status: 'error' });
    assertNoProbeDiagnosticsInTrace(protocolTrace);
    assertNoLeak(protocolResult.stdout + fs.readFileSync(protocolTrace, 'utf8'), [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
      'E2E_INIT_ERROR_SECRET',
      'E2E_STDERR_NOTICE',
    ]);

    const protocolSummary = await runCliCapture([
      'probe',
      'mcp',
      'e2e-init-error',
      '--project',
      projectDir,
    ]);
    expect(protocolSummary.code).toBe(1);
    expect(protocolSummary.stderr).toBe('');
    expect(protocolSummary.stdout).toContain('ok: false');
    expect(protocolSummary.stdout).toContain('failureCode: protocol_error');
    expect(protocolSummary.stdout).toContain('failureStage: initialize');
    expect(protocolSummary.stdout).toContain('failureReason: handshake_error');
    expect(protocolSummary.stdout).toContain('stdoutNonJson: false');
    expect(protocolSummary.stdout).toContain('stderrPresent: true');
    expect(protocolSummary.stdout).toContain('stderrLines: 1');
    expect(protocolSummary.stdout).toContain('stderrClassification: unknown');
    expect(protocolSummary.stdout).toContain('raw content omitted for privacy');
    assertNoLeak(protocolSummary.stdout, [
      ...scanSecrets('none'),
      FIXTURE,
      NODE,
      'E2E_INIT_ERROR_SECRET',
      'E2E_STDERR_NOTICE',
    ]);
  });

  it('reports launch errors and invalid flags with fixed codes', async () => {
    const tracePath = writeTraceFile('probe-mcp-errors.jsonl');

    const unsupported = await runCliCapture([
      'probe',
      'mcp',
      'e2e-http',
      '--project',
      projectDir,
      '--trace-out',
      tracePath,
      '--json',
    ]);
    expectFixed(unsupported, 'MCP_PROBE_UNSUPPORTED_TRANSPORT', [
      projectDir,
      tmpRoot,
      'E2E_URL_SECRET',
    ]);
    expect(fs.existsSync(tracePath)).toBe(false);

    const notFound = await runCliCapture([
      'probe',
      'mcp',
      'missing-e2e-server',
      '--project',
      projectDir,
      '--json',
    ]);
    expectFixed(notFound, 'MCP_SERVER_NOT_FOUND', [projectDir, tmpRoot]);

    const ambiguous = await runCliCapture([
      'probe',
      'mcp',
      'e2e-dupe',
      '--project',
      ambiguousProjectDir,
      '--json',
    ]);
    expectFixed(ambiguous, 'MCP_SERVER_AMBIGUOUS', [ambiguousProjectDir, tmpRoot]);

    const noRedact = await runCliCapture([
      'probe',
      'mcp',
      'e2e-server',
      '--project',
      projectDir,
      '--json',
      '--no-redact',
    ]);
    expectFixed(noRedact, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot]);

    const badFraming = await runCliCapture([
      'probe',
      'mcp',
      'e2e-server',
      '--project',
      projectDir,
      '--framing',
      'bogus',
      '--json',
    ]);
    expectFixed(badFraming, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot]);
  });
});

describe('probe skill CLI', () => {
  it('probes a skill and records an explicit activation without content leaks', async () => {
    const tracePath = writeTraceFile('probe-skill-ok.jsonl');
    const result = await runCliCapture([
      'probe',
      'skill',
      'e2e-hook-skill',
      '--project',
      projectDir,
      '--agent',
      'claude',
      '--scope',
      'project',
      '--trace-out',
      tracePath,
      '--json',
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const probe = JSON.parse(result.stdout) as {
      ok: boolean;
      skillRef: string;
      displayPath: string;
      metaTokens: number;
      bodyTokens: number;
      totalTokens: number;
      bundleFiles: number;
      hasReferences: boolean;
      frontmatterValid: boolean;
      truncated: boolean;
    };
    expect(probe.ok).toBe(true);
    expect(probe.skillRef).toBe(shortHash('skillgroup:e2e-hook-skill'));
    expect(probe.displayPath).toBe('.claude/skills/e2e-hook-skill/SKILL.md');
    expect(probe.metaTokens).toBeGreaterThan(0);
    expect(probe.bodyTokens).toBeGreaterThan(0);
    expect(probe.totalTokens).toBe(probe.metaTokens + probe.bodyTokens);
    expect(probe.bundleFiles).toBe(hookSkill.bundleFiles.length);
    expect(probe.bundleFiles).toBeGreaterThanOrEqual(2);
    expect(probe.hasReferences).toBe(true);
    expect(probe.frontmatterValid).toBe(true);
    expect(probe.truncated).toBe(false);

    const events = readTraceEvents(tracePath);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ kind: 'session_start' });
    expect(events[1]).toMatchObject({
      kind: 'skill_activated',
      skillId: hookSkill.id,
      activationMode: 'explicit',
    });
    expect(events[2]).toMatchObject({ kind: 'session_end', status: 'ok' });

    assertNoLeak(result.stdout + fs.readFileSync(tracePath, 'utf8'), [
      ...scanSecrets('none'),
      'E2E_SKILL_DESCRIPTION_SECRET',
      'E2E_SKILL_BODY_SECRET',
      'E2E_SKILL_REFERENCE_SECRET',
    ]);

    const summary = await runCliCapture([
      'probe',
      'skill',
      'e2e-hook-skill',
      '--project',
      projectDir,
      '--agent',
      'claude',
      '--scope',
      'project',
    ]);
    expect(summary.code).toBe(0);
    expect(summary.stderr).toBe('');
    expect(summary.stdout).toContain('ok: true');
    expect(summary.stdout).toContain(`skillRef: ${shortHash('skillgroup:e2e-hook-skill')}`);
    expect(summary.stdout).toContain('displayPath: .claude/skills/e2e-hook-skill/SKILL.md');
    expect(summary.stdout).toContain('metaTokens: ');
    expect(summary.stdout).toContain('bodyTokens: ');
    expect(summary.stdout).toContain('totalTokens: ');
    expect(summary.stdout).toContain('bundleFiles: ');
    expect(summary.stdout).toContain('hasReferences: true');
    expect(summary.stdout).toContain('frontmatterValid: true');
    expect(summary.stdout).toContain('truncated: false');
    assertNoLeak(summary.stdout, [
      ...scanSecrets('none'),
      'E2E_SKILL_DESCRIPTION_SECRET',
      'E2E_SKILL_BODY_SECRET',
      'E2E_SKILL_REFERENCE_SECRET',
    ]);
  });

  it('reports fixed errors for missing skills and unsupported flags', async () => {
    const tracePath = writeTraceFile('probe-skill-errors.jsonl');
    const missing = await runCliCapture([
      'probe',
      'skill',
      'missing-e2e-skill',
      '--project',
      projectDir,
      '--trace-out',
      tracePath,
      '--json',
    ]);
    expectFixed(missing, 'SKILL_NOT_FOUND', [projectDir, tmpRoot, tracePath]);
    expect(fs.existsSync(tracePath)).toBe(false);

    const noRedact = await runCliCapture([
      'probe',
      'skill',
      'e2e-hook-skill',
      '--project',
      projectDir,
      '--json',
      '--no-redact',
    ]);
    expectFixed(noRedact, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot]);

    const withFraming = await runCliCapture([
      'probe',
      'skill',
      'e2e-hook-skill',
      '--project',
      projectDir,
      '--framing',
      'ndjson',
    ]);
    expectFixed(withFraming, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot]);

    const withTimeout = await runCliCapture([
      'probe',
      'skill',
      'e2e-hook-skill',
      '--project',
      projectDir,
      '--timeout-ms',
      '100',
    ]);
    expectFixed(withTimeout, 'ADAPTER_INVALID_ARGUMENT', [projectDir, tmpRoot]);
  });
});

describe('trace-watch CLI', () => {
  let hookTrace: string;
  let hookTag: string;
  let codexTrace: string;
  let codexTag: string;

  it('emits a single-line redacted JSON report and honours locale precedence', async () => {
    hookTrace = writeTraceFile('watch-hook.jsonl');
    hookTag = await runHookFlow(hookTrace);

    const explicitEnglish = await runCliCapture(
      [
        'trace-watch',
        hookTrace,
        projectDir,
        '--once',
        '--json',
        '--lang',
        'en',
      ],
      { env: { ...baseEnv, RIGLINT_LANG: 'zh-CN' } }
    );
    expect(explicitEnglish.code).toBe(0);
    expect(explicitEnglish.stderr).toBe('');
    expect(explicitEnglish.stdout.endsWith('\n')).toBe(true);
    expect(explicitEnglish.stdout.trim().split('\n')).toHaveLength(1);
    const report = JSON.parse(explicitEnglish.stdout) as RigLintTraceReport;
    expect(report.redacted).toBe(true);
    expect(report.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(report.runtime.coverage.rulesEvaluated).toEqual(
      expect.arrayContaining(['RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04'])
    );
    const runtimeRuleIds = report.runtime.findings.map((finding) => finding.ruleId);
    expect(runtimeRuleIds).toEqual(
      expect.arrayContaining(['RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04'])
    );
    const unknownFinding = report.runtime.findings.find(
      (finding) => finding.ruleId === 'RL-RUN-01'
    );
    expect(unknownFinding?.message).toContain('Runtime trace referenced unknown');
    assertNoLeak(explicitEnglish.stdout, scanSecrets(hookTag));
    assertNoLeak(JSON.stringify(report.runtime), ['e2e-server', 'unknown-e2e-server']);

    const envChinese = await runCliCapture(
      ['trace-watch', hookTrace, projectDir, '--once', '--json'],
      { env: { ...baseEnv, RIGLINT_LANG: 'zh-CN' } }
    );
    expect(envChinese.code).toBe(0);
    expect((JSON.parse(envChinese.stdout) as RigLintTraceReport).runtime.findings
      .find((finding) => finding.ruleId === 'RL-RUN-01')?.message).toContain(
      '运行轨迹引用了未知的'
    );

    const autoChinese = await runCliCapture(
      ['trace-watch', hookTrace, projectDir, '--once', '--json', '--lang', 'auto'],
      { env: { ...baseEnv, RIGLINT_LANG: 'zh-CN' } }
    );
    expect(autoChinese.code).toBe(0);
    expect((JSON.parse(autoChinese.stdout) as RigLintTraceReport).runtime.findings
      .find((finding) => finding.ruleId === 'RL-RUN-01')?.message).toContain(
      '运行轨迹引用了未知的'
    );

    const autoDetect = await runCliCapture(
      ['trace-watch', hookTrace, projectDir, '--once', '--json', '--lang', 'auto'],
      { env: { ...baseEnv, RIGLINT_LANG: 'auto' } }
    );
    expect(autoDetect.code).toBe(0);
    expect((JSON.parse(autoDetect.stdout) as RigLintTraceReport).runtime.findings
      .find((finding) => finding.ruleId === 'RL-RUN-01')?.message).toContain(
      'Runtime trace referenced unknown'
    );
  });

  it('reports codex traces and fixed watch/file errors', async () => {
    codexTrace = writeTraceFile('watch-codex.jsonl');
    codexTag = await runCodexFlow(codexTrace);
    const codexResult = await runCliCapture(
      ['trace-watch', codexTrace, '--project', projectDir, '--once', '--json', '--lang', 'en']
    );
    expect(codexResult.code).toBe(0);
    expect(codexResult.stderr).toBe('');
    const codexReport = JSON.parse(codexResult.stdout) as RigLintTraceReport;
    expect(codexReport.redacted).toBe(true);
    expect(codexReport.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(codexReport.runtime.coverage.rulesEvaluated).toEqual(
      expect.arrayContaining(['RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04'])
    );
    expect(codexReport.runtime.findings.map((finding) => finding.ruleId)).toEqual(
      expect.arrayContaining(['RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04'])
    );
    assertNoLeak(codexResult.stdout, scanSecrets(codexTag));
    assertNoLeak(JSON.stringify(codexReport.runtime), ['e2e-server', 'unknown-e2e-server']);

    const missingPath = path.join(tmpRoot, 'missing-watch-trace.jsonl');
    const missing = await runCliCapture([
      'trace-watch',
      missingPath,
      projectDir,
      '--once',
      '--json',
    ]);
    expectFixed(missing, 'TRACE_UNREADABLE', [tmpRoot, projectDir, missingPath]);

    const directoryTrace = makeDir('watch-dir');
    const notRegular = await runCliCapture([
      'trace-watch',
      directoryTrace,
      projectDir,
      '--once',
      '--json',
    ]);
    expectFixed(notRegular, 'TRACE_NOT_REGULAR_FILE', [tmpRoot, projectDir, directoryTrace]);

    const conflictingUpdates = await runCliCapture([
      'trace-watch',
      hookTrace,
      projectDir,
      '--once',
      '--max-updates',
      '2',
    ]);
    expectFixed(conflictingUpdates, 'WATCH_INVALID_ARGUMENT', [tmpRoot, projectDir, hookTrace]);

    const noRedact = await runCliCapture([
      'trace-watch',
      hookTrace,
      projectDir,
      '--once',
      '--no-redact',
    ]);
    expectFixed(noRedact, 'WATCH_INVALID_ARGUMENT', [tmpRoot, projectDir, hookTrace]);

    const scopeConflict = await runCliCapture([
      'trace-watch',
      hookTrace,
      projectDir,
      '--once',
      '--project-only',
      '--global-only',
    ]);
    expectFixed(scopeConflict, 'WATCH_INVALID_ARGUMENT', [tmpRoot, projectDir, hookTrace]);

    const stdinDash = await runCliCapture([
      'trace-watch',
      '-',
      projectDir,
      '--once',
    ]);
    expectFixed(stdinDash, 'WATCH_INVALID_ARGUMENT', [tmpRoot, projectDir]);

    const noTraceArg = await runCliCapture(['trace-watch', '--once', '--project', projectDir]);
    expectFixed(noTraceArg, 'WATCH_INVALID_ARGUMENT', [tmpRoot, projectDir]);
  });
});

describe('real riglint trace on generated traces', () => {
  it('analyzes hook and codex traces with matched baseline and RL-RUN rules', async () => {
    const hookTrace = writeTraceFile('real-trace-hook.jsonl');
    const hookTag = await runHookFlow(hookTrace);
    const hookResult = await runCliCapture([
      'trace',
      hookTrace,
      projectDir,
      '--json',
      '--lang',
      'en',
    ]);
    expect(hookResult.code).toBe(0);
    expect(hookResult.stderr).toBe('');
    const hookReport = JSON.parse(hookResult.stdout) as RigLintTraceReport;
    expect(hookReport.redacted).toBe(true);
    expect(hookReport.baseline.redacted).toBe(true);
    expect(hookReport.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(hookReport.runtime.coverage.rulesEvaluated).toEqual(
      expect.arrayContaining(['RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04'])
    );
    expect(hookReport.runtime.findings.map((finding) => finding.ruleId)).toEqual(
      expect.arrayContaining(['RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04'])
    );
    expect(hookReport.runtime.findings.every((finding) => finding.ruleId.startsWith('RL-RUN-'))).toBe(
      true
    );
    assertNoLeak(hookResult.stdout, scanSecrets(hookTag));
    assertNoLeak(JSON.stringify(hookReport.runtime), ['e2e-server', 'unknown-e2e-server']);

    const codexTrace = writeTraceFile('real-trace-codex.jsonl');
    const codexTag = await runCodexFlow(codexTrace);
    const codexResult = await runCliCapture([
      'trace',
      codexTrace,
      projectDir,
      '--json',
      '--lang',
      'en',
    ]);
    expect(codexResult.code).toBe(0);
    expect(codexResult.stderr).toBe('');
    const codexReport = JSON.parse(codexResult.stdout) as RigLintTraceReport;
    expect(codexReport.redacted).toBe(true);
    expect(codexReport.runtime.traceMeta.baselineStatus).toBe('matched');
    expect(codexReport.runtime.findings.map((finding) => finding.ruleId)).toEqual(
      expect.arrayContaining(['RL-RUN-01', 'RL-RUN-03', 'RL-RUN-04'])
    );
    assertNoLeak(codexResult.stdout, scanSecrets(codexTag));
    assertNoLeak(JSON.stringify(codexReport.runtime), ['e2e-server', 'unknown-e2e-server']);
  });

  it('rejects --no-redact on trace with legacy errors and no leaks', async () => {
    const tracePath = writeTraceFile('real-trace-no-redact.jsonl');
    const tag = await runHookFlow(tracePath);
    const result = await runCliCapture([
      'trace',
      tracePath,
      projectDir,
      '--no-redact',
    ]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--no-redact');
    assertNoLeak(result.stderr, scanSecrets(tag));
  });
});

describe('static, SARIF/HTML, MCP, Pi, and browser-boundary regression', () => {
  it('keeps the 18 static rules and 6 runtime rules intact', () => {
    expect(Object.keys(RULE_METADATA)).toHaveLength(18);
    expect(Object.keys(RULE_METADATA_RUNTIME)).toHaveLength(6);

    const baseline = auditInventory(inventory, {
      lang: 'en',
      generatedAt: null,
      toolVersion: '0.1.1',
    });
    expect(baseline.findings.every((finding) => finding.ruleId in RULE_METADATA)).toBe(true);
    expect(baseline.findings.some((finding) => finding.ruleId.startsWith('RL-RUN-'))).toBe(false);
  });

  it('keeps SARIF and HTML rendering with CSP hash and no path leaks', () => {
    const baseline = auditInventory(inventory, {
      lang: 'en',
      generatedAt: null,
      toolVersion: '0.1.1',
    });
    const redacted = browserApi.redactReport(baseline, { homeDirs: [homeDir] });
    expect(redacted.redacted).toBe(true);

    const sarifText = formatSarifReport(redacted);
    const sarif = JSON.parse(sarifText) as {
      runs: Array<{
        tool: { driver: { rules: Array<{ id: string }> } };
        results: Array<{ ruleId: string }>;
      }>;
    };
    const ruleIds = sarif.runs[0].tool.driver.rules.map((rule) => rule.id);
    expect(ruleIds).toHaveLength(18);
    expect(ruleIds).toEqual(Object.keys(RULE_METADATA).sort());
    expect(
      sarif.runs[0].results.every((result) => result.ruleId in RULE_METADATA)
    ).toBe(true);
    assertNoLeak(sarifText, [...scanSecrets('none'), REPO_ROOT]);

    const html = renderHtmlReport(baseline, {
      lang: 'en',
      generatedAt: null,
      homeDirs: [homeDir],
    });
    expect(html).toContain(`script-src 'sha256-${REPORT_SCRIPT_CSP_HASH}'`);
    expect(html).toContain(`<script>${REPORT_INLINE_SCRIPT}</script>`);
    expect(html).toContain('id="riglint-data"');
    expect(
      createHash('sha256').update(REPORT_INLINE_SCRIPT, 'utf8').digest('base64')
    ).toBe(REPORT_SCRIPT_CSP_HASH);
    assertNoLeak(html, [...scanSecrets('none'), REPO_ROOT]);
  });

  it('keeps the five MCP tools and the Pi extension registration working', async () => {
    const expectedTools = [
      'riglint_audit',
      'riglint_context_tax',
      'riglint_skill_collisions',
      'riglint_export_report',
      'riglint_runtime_trace',
    ];
    expect(MCP_TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual(expectedTools);

    const runtime = createRiglintMcpRuntime({
      outputDir: null,
      cwd: projectDir,
      homeDir,
      env: baseEnv,
      toolVersion: '0.1.1',
    });
    expect(runtime.tools.map((tool) => tool.name)).toEqual(expectedTools);
    const auditResult = runtime.callTool('riglint_audit', {
      projectOnly: true,
      deterministic: true,
      lang: 'en',
    });
    expect(auditResult.isError).not.toBe(true);
    expect(auditResult.content).toHaveLength(1);
    const auditJson = auditResult.content[0].text;
    const parsedAudit = JSON.parse(auditJson) as { redacted: boolean };
    expect(parsedAudit.redacted).toBe(true);
    assertNoLeak(auditJson, [...scanSecrets('none'), REPO_ROOT]);

    const tools = new Map<string, PiToolDefinition>();
    const commands = new Map<string, PiCommandDefinition>();
    const sentMessages: string[] = [];
    const api: PiExtensionAPI = {
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      registerCommand(name, command) {
        commands.set(name, command);
      },
      sendMessage(message) {
        sentMessages.push(message.content);
      },
    };
    registerRiglintExtension(api);
    expect(Array.from(tools.keys())).toEqual(expectedTools);
    expect(Array.from(commands.keys())).toEqual(['riglint', 'riglint-plan', 'riglint-trace']);

    const piAudit = tools.get('riglint_audit');
    expect(piAudit).toBeDefined();
    const piResult = await piAudit!.execute(
      'e2e-call',
      { targetDir: projectDir, projectOnly: true, deterministic: true, lang: 'en' },
      undefined,
      undefined,
      { cwd: projectDir }
    );
    expect(piResult.isError).not.toBe(true);
    expect(piResult.content).toHaveLength(1);
    const piText = piResult.content[0].text;
    expect((JSON.parse(piText) as { redacted: boolean }).redacted).toBe(true);
    assertNoLeak(piText, [...scanSecrets('none'), REPO_ROOT]);
    expect(sentMessages).toEqual([]);
  });

  it('keeps Node adapter APIs out of the browser-safe entrypoint', () => {
    const browserExports = browserApi as Record<string, unknown>;
    const nodeExports = nodeApi as Record<string, unknown>;
    for (const name of [
      'createAdapterContext',
      'hashExternalId',
      'runMcpProxy',
      'scanRig',
      'readTraceFile',
      'writeAdapterOutputFile',
    ]) {
      expect(browserExports[name]).toBeUndefined();
    }
    expect(typeof nodeExports.createAdapterContext).toBe('function');
    expect(typeof nodeExports.hashExternalId).toBe('function');
    expect(typeof nodeExports.runMcpProxy).toBe('function');
    expect(typeof nodeExports.scanRig).toBe('function');
    expect(typeof nodeExports.readTraceFile).toBe('function');
    expect(typeof browserExports.getBaselineManifest).toBe('function');
    expect(typeof browserExports.computeBaselineFingerprint).toBe('function');
  });
});

// __APPEND_SECTIONS__
