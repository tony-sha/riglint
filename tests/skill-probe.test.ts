// Track C explicit skill probe tests.
//
// Exercises runSkillProbe against real on-disk skill fixtures discovered by the
// production scanner/context/index/redaction pipeline. Covers the design v3
// §4.2 / §6.4 mandate: known/unknown/multi-match priority, token aggregation,
// skillRef parity with buildSkillGroupIndex, redacted paths, the three-event
// trace success path, mid-write TraceWriterError prefix semantics, no trace on
// argument/selection failure, zero script execution, and zero content leakage.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSkillProbe } from '../src/adapters/skill-probe.js';
import {
  AdapterError,
  TraceWriter,
  TraceWriterError,
  createAdapterContext,
} from '../src/adapters/index.js';
import { buildSkillGroupIndex } from '../src/trace/rules.js';
import { parseTraceText } from '../src/trace/parse.js';
import { shortHash } from '../src/utils/hash.js';
import { estimateTokens } from '../src/utils/tokens.js';
import type { AgentId, RigInventory, SkillRecord } from '../src/types/inventory.js';
import type { SkillProbeOptions } from '../src/adapters/types.js';

const MAX_TEXT_FILE_BYTES = 1024 * 1024;

const DESC_SECRET = 'SKILLDESCSECRET_9f3a7c21d8e4';
const BODY_SECRET = 'SKILLBODYSECRET_41bd90e7a2c6';
const SCRIPT_SECRET = 'SKILLSCRIPTSECRET_77e1b3d09f52';

let workRoot: string;
let isoHome: string;
let isoClaude: string;
let isoCodex: string;
let counter = 0;

function ensureDir(p: string): string {
  mkdirSync(p, { recursive: true });
  return realpathSync(p);
}

function freshProject(label: string): string {
  counter += 1;
  const dir = join(workRoot, `${label}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function isoEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    HOME: isoHome,
    USERPROFILE: isoHome,
    CLAUDE_CONFIG_DIR: isoClaude,
    CODEX_HOME: isoCodex,
  };
}

function uniqueName(label: string): string {
  counter += 1;
  return `${label} ${counter}`;
}

beforeAll(() => {
  workRoot = ensureDir(mkdtempSync(join(tmpdir(), 'riglint-skill-probe-')));
  isoHome = ensureDir(join(workRoot, 'home'));
  isoClaude = ensureDir(join(workRoot, 'claude-config'));
  isoCodex = ensureDir(join(workRoot, 'codex-home'));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(workRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

const PROJECT_AGENT_DIR: Record<AgentId, string> = {
  agents: '.agents',
  claude: '.claude',
  codex: '.codex',
  copilot: '.github',
  cursor: '.cursor',
  gemini: '.gemini',
  opencode: '.opencode',
  pi: '.pi',
  windsurf: '.windsurf',
};

function projectSkillDir(projectDir: string, agent: AgentId, dirName: string): string {
  return join(projectDir, PROJECT_AGENT_DIR[agent], 'skills', dirName);
}

function globalSkillDir(agent: AgentId, dirName: string): string {
  if (agent === 'agents') return join(isoHome, '.agents', 'skills', dirName);
  if (agent === 'claude') return join(isoClaude, 'skills', dirName);
  if (agent === 'codex') return join(isoCodex, 'skills', dirName);
  throw new Error(`global fixture helper does not map agent ${agent}`);
}

interface SkillMdOptions {
  name: string;
  description?: string;
  body?: string;
  malformedFrontmatterLine?: string;
  padBodyBytes?: number;
}

function buildSkillMarkdown(opts: SkillMdOptions): string {
  const fm = ['---', `name: ${opts.name}`];
  if (opts.description !== undefined) fm.push(`description: ${opts.description}`);
  if (opts.malformedFrontmatterLine !== undefined) fm.push(opts.malformedFrontmatterLine);
  fm.push('---');

  let body = opts.body;
  if (body === undefined) body = `# ${opts.name}\n\nBody content for ${opts.name}.\n`;
  if (opts.padBodyBytes !== undefined && body.length < opts.padBodyBytes) {
    const unit = 'abcdefghijklmnopqrstuvwxyz0123456789 ';
    body = unit.repeat(Math.ceil(opts.padBodyBytes / unit.length)).slice(0, opts.padBodyBytes);
  }
  return `${fm.join('\n')}\n${body}`;
}

interface ExtraFile {
  relPath: string;
  content: string;
}

function writeSkill(skillDir: string, opts: SkillMdOptions, files: ExtraFile[] = []): string {
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), buildSkillMarkdown(opts), 'utf8');
  for (const file of files) {
    const abs = join(skillDir, file.relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.content, 'utf8');
  }
  return join(skillDir, 'SKILL.md');
}

function contextFor(projectDir: string) {
  return createAdapterContext({ projectDir, env: isoEnv() });
}

function inventoryFor(projectDir: string): RigInventory {
  return contextFor(projectDir).fullInventory;
}

function probe(
  projectDir: string,
  skillName: string,
  extra: Partial<SkillProbeOptions> = {}
): ReturnType<typeof runSkillProbe> {
  return runSkillProbe({ projectDir, skillName, env: isoEnv(), ...extra });
}

/** Independent oracle of selectSkill's documented ordering. */
function documentedPick(
  skills: readonly SkillRecord[],
  name: string,
  agent?: AgentId,
  scope?: 'project' | 'global'
): SkillRecord | undefined {
  const normalized = name.trim().toLowerCase();
  const matches = skills.filter((r) => r.name.trim().toLowerCase() === normalized);
  const filtered = matches.filter(
    (r) => (agent === undefined || r.agent === agent) && (scope === undefined || r.scope === scope)
  );
  filtered.sort((a, b) => {
    const ap = a.scope === 'project' ? 0 : 1;
    const bp = b.scope === 'project' ? 0 : 1;
    if (ap !== bp) return ap - bp;
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
  return filtered[0];
}

interface TraceLine {
  schemaVersion?: number;
  eventId?: string;
  sessionId?: string;
  sequence?: number;
  kind?: string;
  status?: string;
  agent?: AgentId;
  baselineFingerprint?: string;
  tokenEstimatorVersion?: string;
  skillId?: string;
  activationMode?: string;
  [key: string]: unknown;
}

function readTraceLines(tracePath: string): TraceLine[] {
  const text = readFileSync(tracePath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as TraceLine);
}

function expectAdapterCode(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(AdapterError);
  expect((thrown as AdapterError).code).toBe(code);
}

function expectWriterCode(fn: () => unknown, code?: string): TraceWriterError {
  let thrown: unknown;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(TraceWriterError);
  if (code !== undefined) expect((thrown as TraceWriterError).code).toBe(code);
  return thrown as TraceWriterError;
}

// ---------------------------------------------------------------------------
// Argument validation
// ---------------------------------------------------------------------------

describe('runSkillProbe argument validation', () => {
  it('rejects empty, whitespace-only, and non-string skillName with ADAPTER_INVALID_ARGUMENT', () => {
    const project = freshProject('val');
    const base = { projectDir: project, env: isoEnv() };
    for (const bad of ['', '   ', '\t\n  ']) {
      expectAdapterCode(
        () => runSkillProbe({ ...base, skillName: bad } as SkillProbeOptions),
        'ADAPTER_INVALID_ARGUMENT'
      );
    }
    expectAdapterCode(
      () => runSkillProbe({ ...base, skillName: 123 } as unknown as SkillProbeOptions),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expectAdapterCode(
      () => runSkillProbe({ ...base, skillName: null } as unknown as SkillProbeOptions),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expectAdapterCode(
      () => runSkillProbe(undefined as unknown as SkillProbeOptions),
      'ADAPTER_INVALID_ARGUMENT'
    );
  });

  it('does not create a trace file when skillName is invalid', () => {
    const project = freshProject('val-trace');
    const tracePath = join(project, 'trace.jsonl');
    expectAdapterCode(
      () =>
        runSkillProbe({
          projectDir: project,
          skillName: '   ',
          env: isoEnv(),
          traceOutPath: tracePath,
        }),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expect(existsSync(tracePath)).toBe(false);
  });

  it('rejects a missing/non-directory projectDir with ADAPTER_INVALID_ARGUMENT', () => {
    const missing = join(workRoot, `does-not-exist-${counter}`);
    const tracePath = join(workRoot, `missing-trace-${counter}.jsonl`);
    expectAdapterCode(
      () =>
        runSkillProbe({
          projectDir: missing,
          skillName: 'anything',
          env: isoEnv(),
          traceOutPath: tracePath,
        }),
      'ADAPTER_INVALID_ARGUMENT'
    );
    expect(existsSync(tracePath)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Selection and matching
// ---------------------------------------------------------------------------

describe('runSkillProbe selection', () => {
  it('finds a known skill by exact name and returns ok', () => {
    const project = freshProject('known');
    const name = uniqueName('Known Skill');
    writeSkill(projectSkillDir(project, 'claude', 'known-skill'), {
      name,
      description: 'A known skill',
    });

    const result = probe(project, name);
    expect(result.ok).toBe(true);
    expect(result.skillRef).toMatch(/^[0-9a-f]{12}$/);
  });

  it('matches case- and surrounding-whitespace-normalized names', () => {
    const project = freshProject('norm');
    const name = uniqueName('Normalized Name');
    writeSkill(projectSkillDir(project, 'claude', 'norm-skill'), { name });

    const result = probe(project, `  ${name.toUpperCase()}  `);
    const record = inventoryFor(project).skills.find((r) => r.name === name);
    expect(record).toBeDefined();
    expect(result.displayPath).toBe(record!.path);
  });

  it('throws SKILL_NOT_FOUND for an unknown name and writes no trace', () => {
    const project = freshProject('unknown');
    writeSkill(projectSkillDir(project, 'claude', 'some-skill'), {
      name: uniqueName('Some Skill'),
    });
    const tracePath = join(project, 'trace.jsonl');
    expectAdapterCode(
      () => probe(project, `no such skill ${counter}`, { traceOutPath: tracePath }),
      'SKILL_NOT_FOUND'
    );
    expect(existsSync(tracePath)).toBe(false);
  });

  it('applies the optional agent filter (match and no-match)', () => {
    const project = freshProject('agent-filter');
    const name = uniqueName('Agent Filter');
    writeSkill(projectSkillDir(project, 'claude', 'af-claude'), { name });
    writeSkill(projectSkillDir(project, 'codex', 'af-codex'), { name });

    const claude = probe(project, name, { agent: 'claude' });
    expect(claude.displayPath).toContain('.claude/skills/af-claude/SKILL.md');

    const codex = probe(project, name, { agent: 'codex' });
    expect(codex.displayPath).toContain('.codex/skills/af-codex/SKILL.md');

    expectAdapterCode(() => probe(project, name, { agent: 'gemini' }), 'SKILL_NOT_FOUND');
  });

  it('applies the optional scope filter', () => {
    const project = freshProject('scope-filter');
    const name = uniqueName('Scope Filter');
    writeSkill(projectSkillDir(project, 'codex', 'sf-project'), { name });
    writeSkill(globalSkillDir('agents', 'sf-global'), { name });

    const projectOnly = probe(project, name, { scope: 'project' });
    expect(projectOnly.displayPath).toContain('.codex/skills/sf-project/SKILL.md');
    expect(projectOnly.displayPath).not.toContain('~/.agents');

    const globalOnly = probe(project, name, { scope: 'global' });
    expect(globalOnly.displayPath).toContain('~/.agents/skills/sf-global/SKILL.md');

    expectAdapterCode(
      () => probe(project, name, { scope: 'project', agent: 'claude' }),
      'SKILL_NOT_FOUND'
    );
  });

  it('prefers project scope over global even when the global agent sorts earlier', () => {
    const project = freshProject('scope-priority');
    const name = uniqueName('Priority Match');
    // Global agent "agents" ASCII-sorts before project agent "codex".
    writeSkill(globalSkillDir('agents', 'pm-global'), { name });
    writeSkill(projectSkillDir(project, 'codex', 'pm-project'), { name });

    const result = probe(project, name);
    expect(result.displayPath).toBe('.codex/skills/pm-project/SKILL.md');
    expect(result.displayPath).not.toContain('~/.agents');

    const picked = documentedPick(inventoryFor(project).skills, name);
    expect(picked).toBeDefined();
    expect(picked!.scope).toBe('project');
    expect(result.skillRef).toBe(
      buildSkillGroupIndex(inventoryFor(project).skills).resolve(picked!.id).skillRef
    );
  });

  it('orders same-scope matches by ASCII agent (agents before claude)', () => {
    const project = freshProject('agent-order-1');
    const name = uniqueName('Agent Order One');
    writeSkill(projectSkillDir(project, 'claude', 'ao1-claude'), { name });
    writeSkill(projectSkillDir(project, 'agents', 'ao1-agents'), { name });

    const result = probe(project, name);
    expect(result.displayPath).toBe('.agents/skills/ao1-agents/SKILL.md');
  });

  it('orders same-scope matches by ASCII agent (claude before codex)', () => {
    const project = freshProject('agent-order-2');
    const name = uniqueName('Agent Order Two');
    writeSkill(projectSkillDir(project, 'codex', 'ao2-codex'), { name });
    writeSkill(projectSkillDir(project, 'claude', 'ao2-claude'), { name });

    const result = probe(project, name);
    expect(result.displayPath).toBe('.claude/skills/ao2-claude/SKILL.md');
  });

  it('breaks same scope and agent ties by ASCII id', () => {
    const project = freshProject('id-tie');
    const name = uniqueName('Id Tie');
    writeSkill(projectSkillDir(project, 'claude', 'zzz-id'), { name });
    writeSkill(projectSkillDir(project, 'claude', 'aaa-id'), { name });

    const skills = inventoryFor(project).skills;
    const candidates = skills.filter((r) => r.name.trim().toLowerCase() === name.toLowerCase());
    expect(candidates).toHaveLength(2);
    expect(candidates[0].agent).toBe(candidates[1].agent);
    expect(candidates[0].scope).toBe(candidates[1].scope);
    expect(candidates[0].id).not.toBe(candidates[1].id);

    const winner = documentedPick(skills, name)!;
    const minId = candidates.map((r) => r.id).sort()[0];
    expect(winner.id).toBe(minId);

    const result = probe(project, name);
    expect(result.displayPath).toBe(winner.path);
    expect(result.skillRef).toBe(buildSkillGroupIndex(skills).resolve(winner.id).skillRef);
  });
});

// ---------------------------------------------------------------------------
// Metadata mapping
// ---------------------------------------------------------------------------

describe('runSkillProbe metadata mapping', () => {
  it('maps token/bundle/reference/frontmatter/truncation fields with record parity', () => {
    const project = freshProject('meta');
    const name = uniqueName('Meta Skill');
    const description = 'A descriptive meta skill';
    writeSkill(
      projectSkillDir(project, 'claude', 'meta-skill'),
      {
        name,
        description,
        body: 'First paragraph.\n\nSecond paragraph with more tokens.\n',
      },
      [
        { relPath: 'references/guide.md', content: '# Guide\n\nReference material.\n' },
        { relPath: 'scripts/helper.sh', content: '#!/bin/sh\necho hi\n' },
      ]
    );

    const ctx = contextFor(project);
    const record = ctx.fullInventory.skills.find((r) => r.name === name)!;
    expect(record).toBeDefined();

    const result = probe(project, name);

    expect(result.metaTokens).toBe(record.metaTokens);
    expect(result.bodyTokens).toBe(record.bodyTokens);
    expect(result.totalTokens).toBe(record.metaTokens + record.bodyTokens);
    expect(result.totalTokens).toBe(result.metaTokens + result.bodyTokens);
    expect(result.totalTokens).toBeGreaterThan(0);

    expect(result.bundleFiles).toBe(record.bundleFiles.length);
    expect(record.bundleFiles).toHaveLength(3);
    expect(result.hasReferences).toBe(true);
    expect(record.hasReferences).toBe(true);
    expect(result.frontmatterValid).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('computes metaTokens from the name + description text exactly', () => {
    const project = freshProject('meta-tokens');
    const name = 'Exact Token Name';
    const description = 'Exact token description';
    writeSkill(projectSkillDir(project, 'claude', 'exact-tokens'), { name, description });

    const record = inventoryFor(project).skills.find((r) => r.name === name)!;
    const expectedMeta = estimateTokens(`${name} ${description}`);
    expect(record.metaTokens).toBe(expectedMeta);
    expect(probe(project, name).metaTokens).toBe(expectedMeta);
  });

  it('reports frontmatterValid false for a closed but malformed frontmatter block', () => {
    const project = freshProject('bad-fm');
    const name = uniqueName('Broken Frontmatter');
    writeSkill(projectSkillDir(project, 'claude', 'bad-fm'), {
      name,
      description: 'Name still parsed',
      malformedFrontmatterLine: 'this line has no colon separator',
    });

    const record = inventoryFor(project).skills.find((r) => r.name === name)!;
    expect(record.frontmatterValid).toBe(false);

    const result = probe(project, name);
    expect(result.ok).toBe(true);
    expect(result.frontmatterValid).toBe(false);
  });

  it('marks a skill whose SKILL.md exceeds the read cap as truncated', () => {
    const project = freshProject('truncated');
    const name = uniqueName('Big Truncated Skill');
    writeSkill(projectSkillDir(project, 'claude', 'big-skill'), {
      name,
      body: 'z'.repeat(MAX_TEXT_FILE_BYTES + 8192),
    });

    const record = inventoryFor(project).skills.find((r) => r.name === name)!;
    expect(record.truncated).toBe(true);

    const result = probe(project, name);
    expect(result.truncated).toBe(true);
    expect(result.metaTokens).toBe(record.metaTokens);
    expect(result.bodyTokens).toBe(record.bodyTokens);
    expect(result.totalTokens).toBe(record.metaTokens + record.bodyTokens);
  });
});

// ---------------------------------------------------------------------------
// skillRef and path redaction
// ---------------------------------------------------------------------------

describe('runSkillProbe skillRef and display path', () => {
  it('matches buildSkillGroupIndex resolution and the concrete group-name hash', () => {
    const project = freshProject('ref');
    const name = 'Ref Hash Unique Name';
    writeSkill(projectSkillDir(project, 'claude', 'ref-skill'), { name });

    const ctx = contextFor(project);
    const record = ctx.fullInventory.skills.find((r) => r.name === name)!;
    const result = probe(project, name);

    const expectedRef = buildSkillGroupIndex(ctx.fullInventory.skills).resolve(record.id).skillRef;
    expect(result.skillRef).toBe(expectedRef);
    expect(result.skillRef).toBe(shortHash(`skillgroup:${name.trim().toLowerCase()}`));
  });

  it('renders a project skill as a clean relative POSIX path', () => {
    const project = freshProject('redact-project');
    const name = uniqueName('Project Path Skill');
    writeSkill(projectSkillDir(project, 'claude', 'proj-path'), { name });

    const result = probe(project, name);
    expect(result.displayPath).toBe('.claude/skills/proj-path/SKILL.md');
    expect(result.displayPath.startsWith('/')).toBe(false);
    expect(result.displayPath).not.toContain(workRoot);
    expect(result.displayPath).not.toContain('/Users/');
  });

  it('renders a global skill under ~/ and never leaks the isolated home absolute path', () => {
    const project = freshProject('redact-global');
    const name = uniqueName('Global Path Skill');
    writeSkill(globalSkillDir('agents', 'global-path'), { name });

    const result = probe(project, name);
    expect(result.displayPath).toBe('~/.agents/skills/global-path/SKILL.md');
    expect(result.displayPath.startsWith('~/')).toBe(true);
    expect(result.displayPath).not.toContain(isoHome);
    expect(result.displayPath).not.toContain(workRoot);
    expect(result.displayPath).not.toContain('/Users/bytedance');
  });
});

// ---------------------------------------------------------------------------
// Trace lifecycle
// ---------------------------------------------------------------------------

describe('runSkillProbe trace-out', () => {
  it('writes exactly session_start, skill_activated, session_end with a valid envelope', () => {
    const project = freshProject('trace-ok');
    const name = uniqueName('Traced Skill');
    writeSkill(projectSkillDir(project, 'claude', 'traced-skill'), { name });
    const tracePath = join(project, 'trace.jsonl');

    const ctx = contextFor(project);
    const record = ctx.fullInventory.skills.find((r) => r.name === name)!;

    const result = probe(project, name, { traceOutPath: tracePath });
    expect(result.ok).toBe(true);

    const lines = readTraceLines(tracePath);
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.kind)).toEqual([
      'session_start',
      'skill_activated',
      'session_end',
    ]);
    expect(lines.map((l) => l.sequence)).toEqual([0, 1, 2]);

    const sessionId = lines[0].sessionId as string;
    expect(sessionId).toMatch(/^[0-9a-f]{12}$/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      expect(line.schemaVersion).toBe(1);
      expect(line.sessionId).toBe(sessionId);
      expect(line.sequence).toBe(i);
      expect(line.eventId).toBe(shortHash(`event:${sessionId}:${i}`));
    }

    expect(lines[0].agent).toBe(record.agent);
    expect(lines[0].baselineFingerprint).toBe(ctx.baselineFingerprint);
    expect(lines[0].baselineFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[0].tokenEstimatorVersion).toBe(ctx.tokenEstimatorVersion);

    expect(lines[1].skillId).toBe(record.id);
    expect(lines[1].activationMode).toBe('explicit');

    expect(lines[2].status).toBe('ok');

    const parsed = parseTraceText(readFileSync(tracePath, 'utf8'));
    expect(parsed.droppedEvents.total).toBe(0);
    expect(parsed.events).toHaveLength(3);
  });

  it('does not create any trace file when traceOutPath is omitted or empty', () => {
    const project = freshProject('trace-none');
    const name = uniqueName('No Trace Skill');
    writeSkill(projectSkillDir(project, 'claude', 'no-trace'), { name });

    expect(() => probe(project, name)).not.toThrow();
    expect(() => probe(project, name, { traceOutPath: '' })).not.toThrow();
    const jsonl = readdirSync(project);
    expect(jsonl.some((f) => f.endsWith('.jsonl'))).toBe(false);
  });

  it('propagates TraceWriterError from ensureSessionStart and leaves no trace file', () => {
    const project = freshProject('trace-start-fail');
    const name = uniqueName('Start Fail Skill');
    writeSkill(projectSkillDir(project, 'claude', 'start-fail'), { name });
    const tracePath = join(project, 'trace.jsonl');

    vi.spyOn(TraceWriter.prototype, 'ensureSessionStart').mockImplementationOnce(() => {
      throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
    });

    expectWriterCode(
      () => probe(project, name, { traceOutPath: tracePath }),
      'TRACE_WRITER_IO_ERROR'
    );
    expect(existsSync(tracePath)).toBe(false);
  });

  it('propagates append failure and retains only the legal session_start prefix', () => {
    const project = freshProject('trace-append-fail');
    const name = uniqueName('Append Fail Skill');
    writeSkill(projectSkillDir(project, 'claude', 'append-fail'), { name });
    const tracePath = join(project, 'trace.jsonl');

    vi.spyOn(TraceWriter.prototype, 'append').mockImplementationOnce(() => {
      throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
    });

    expectWriterCode(
      () => probe(project, name, { traceOutPath: tracePath }),
      'TRACE_WRITER_IO_ERROR'
    );
    const lines = readTraceLines(tracePath);
    expect(lines.map((l) => l.kind)).toEqual(['session_start']);
  });

  it('propagates close failure and retains the session_start + skill_activated prefix', () => {
    const project = freshProject('trace-close-fail');
    const name = uniqueName('Close Fail Skill');
    writeSkill(projectSkillDir(project, 'claude', 'close-fail'), { name });
    const tracePath = join(project, 'trace.jsonl');

    vi.spyOn(TraceWriter.prototype, 'close').mockImplementationOnce(() => {
      throw new TraceWriterError('TRACE_WRITER_IO_ERROR');
    });

    expectWriterCode(
      () => probe(project, name, { traceOutPath: tracePath }),
      'TRACE_WRITER_IO_ERROR'
    );
    const lines = readTraceLines(tracePath);
    expect(lines.map((l) => l.kind)).toEqual(['session_start', 'skill_activated']);
  });

  it('throws TraceWriterError for a trace path nested under a regular file', () => {
    const project = freshProject('trace-bad-path');
    const name = uniqueName('Bad Path Skill');
    writeSkill(projectSkillDir(project, 'claude', 'bad-path'), { name });
    const blocker = join(project, 'blocker-file');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const badTrace = join(blocker, 'nested', 'trace.jsonl');

    expectWriterCode(
      () => probe(project, name, { traceOutPath: badTrace }),
      'TRACE_WRITER_INVALID_ARGUMENT'
    );
  });
});

// ---------------------------------------------------------------------------
// Security: no execution, no content leakage
// ---------------------------------------------------------------------------

describe('runSkillProbe safety', () => {
  it('never executes bundle scripts and never leaks body/description/script content', () => {
    const project = freshProject('safety');
    const name = uniqueName('Safety Skill');
    const markerPath = join(project, 'script-ran.marker');
    const scriptContent = [
      '#!/bin/sh',
      `# ${SCRIPT_SECRET}`,
      `touch '${markerPath}'`,
      'echo done',
      '',
    ].join('\n');

    writeSkill(
      projectSkillDir(project, 'claude', 'safety-skill'),
      {
        name,
        description: `Description containing ${DESC_SECRET}`,
        body: `Body paragraph with ${BODY_SECRET} and more text.\n`,
      },
      [
        { relPath: 'references/guide.md', content: `Reference secret ${BODY_SECRET}\n` },
        { relPath: 'scripts/activate.sh', content: scriptContent },
      ]
    );

    const tracePath = join(project, 'trace.jsonl');
    const result = probe(project, name, { traceOutPath: tracePath });

    // Zero script execution.
    expect(existsSync(markerPath)).toBe(false);

    // Result carries no raw content fields.
    for (const forbidden of ['bodyContent', 'description', 'body', 'scripts', 'content']) {
      expect(Object.prototype.hasOwnProperty.call(result, forbidden)).toBe(false);
    }

    const resultBlob = JSON.stringify(result);
    const traceBlob = readFileSync(tracePath, 'utf8');
    for (const secret of [DESC_SECRET, BODY_SECRET, SCRIPT_SECRET]) {
      expect(resultBlob).not.toContain(secret);
      expect(traceBlob).not.toContain(secret);
    }
  });
});
