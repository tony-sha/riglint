// Zero-dependency CLI argument parser for riglint

import { ALL_AGENT_IDS } from '../discover/index.js';
import { normalizeLocaleOption, type NormalizedLocaleOption } from '../i18n/index.js';
import { PRESET_NAMES, type PresetName } from '../presets/index.js';
import type { AgentId } from '../types/inventory.js';

export type CliCommand =
  | 'scan'
  | 'plan'
  | 'skill-check'
  | 'mcp'
  | 'preset'
  | 'trace'
  | 'manifest'
  | 'mcp-proxy'
  | 'hook'
  | 'adapter'
  | 'trace-watch'
  | 'probe'
  | 'help'
  | 'version';

export interface ParsedCliArgs {
  command: CliCommand;
  targetDir: string | null;
  tracePath: string | null;
  presetName: PresetName | null;
  projectOnly: boolean;
  globalOnly: boolean;
  strict: boolean;
  failOn: 'error' | 'warn' | null;
  minScore: number | null;
  maxStartupTokens: number | null;
  json: boolean;
  markdown: boolean;
  sarif: boolean;
  htmlPath: string | null;
  jsonOutPath: string | null;
  sarifOutPath: string | null;
  measurementsPath: string | null;
  measurementsOutPath: string | null;
  plan: boolean;
  redact: boolean;
  deterministic: boolean;
  noColor: boolean;
  outputDir: string | null;
  lang: NormalizedLocaleOption | null;
  help: boolean;
  version: boolean;
  passthrough: string[];
  subcommand: string | null;
  outPath: string | null;
  traceOutPath: string | null;
  inputPath: string | null;
  serverName: string | null;
  skillName: string | null;
  agent: AgentId | null;
  scope: 'project' | 'global' | null;
  startupTimeoutMs: number | null;
  timeoutMs: number | null;
  intervalMs: number | null;
  maxUpdates: number | null;
  once: boolean;
  framing: 'ndjson' | 'content-length' | null;
}

export class CliArgError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'CliArgError';
    if (code !== undefined) this.code = code;
  }
}

const NEW_COMMAND_TOKENS = [
  'manifest',
  'mcp-proxy',
  'hook',
  'adapter',
  'trace-watch',
  'probe',
] as const;

const NEW_COMMAND_SET = new Set<string>(NEW_COMMAND_TOKENS);

const KNOWN_COMMANDS = new Set([
  'scan',
  'audit',
  'plan',
  'skill-check',
  'mcp',
  'preset',
  'trace',
  'manifest',
  'mcp-proxy',
  'hook',
  'adapter',
  'trace-watch',
  'probe',
  'help',
  'version',
]);

const VALUE_FLAGS = new Set([
  '--project',
  '--trace',
  '--out',
  '--trace-out',
  '--input',
  '--server',
  '--agent',
  '--scope',
  '--startup-timeout-ms',
  '--timeout-ms',
  '--interval-ms',
  '--max-updates',
  '--framing',
  '--fail-on',
  '--min-score',
  '--max-startup-tokens',
  '--html',
  '--json-out',
  '--sarif-out',
  '--output-dir',
  '--lang',
  '--measurements',
  '--measurements-out',
]);

const BOOLEAN_FLAGS = new Set([
  '-h',
  '--help',
  '-v',
  '--version',
  '--project-only',
  '--no-global',
  '--global-only',
  '--strict',
  '--json',
  '--markdown',
  '--sarif',
  '--plan',
  '--no-redact',
  '--deterministic',
  '--no-color',
  '--once',
]);

const ALLOWED_NEW_FLAGS: Record<string, Set<string>> = {
  manifest: new Set(['--project', '--out', '--json']),
  'mcp-proxy': new Set([
    '--project',
    '--server',
    '--trace',
    '--agent',
    '--scope',
    '--startup-timeout-ms',
  ]),
  hook: new Set(['--project', '--trace']),
  adapter: new Set(['--project', '--trace', '--input']),
  'trace-watch': new Set([
    '--project',
    '--json',
    '--interval-ms',
    '--once',
    '--max-updates',
    '--project-only',
    '--global-only',
    '--lang',
  ]),
  probe: new Set([
    '--project',
    '--agent',
    '--scope',
    '--framing',
    '--timeout-ms',
    '--trace-out',
    '--json',
    '--measurements-out',
  ]),
};

const KNOWN_AGENTS = new Set<string>(ALL_AGENT_IDS);

function detectNewCommand(argv: readonly string[]): (typeof NEW_COMMAND_TOKENS)[number] | null {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') return null;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const flag = eq >= 0 ? token.slice(0, eq) : token;
      if (eq < 0 && VALUE_FLAGS.has(flag)) i += 1;
      continue;
    }
    if (token.startsWith('-') && token !== '-') continue;
    return NEW_COMMAND_SET.has(token)
      ? (token as (typeof NEW_COMMAND_TOKENS)[number])
      : null;
  }
  return null;
}

function newErrorCode(command: string | null): string {
  if (command === 'mcp-proxy') return 'MCP_PROXY_INVALID_ARGS';
  if (command === 'trace-watch') return 'WATCH_INVALID_ARGUMENT';
  return 'ADAPTER_INVALID_ARGUMENT';
}

function requireValue(argv: readonly string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next === '') {
    throw new CliArgError(`Missing value for ${flag}`);
  }
  return next;
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliArgError(`Invalid value for ${flag}: expected a positive integer, got "${raw}"`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CliArgError(`Invalid value for ${flag}: expected a positive integer, got "${raw}"`);
  }
  return value;
}

function parseScore(raw: string, flag: string): number {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new CliArgError(`Invalid value for ${flag}: expected a number in 0-100, got "${raw}"`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new CliArgError(`Invalid value for ${flag}: expected a number in 0-100, got "${raw}"`);
  }
  return value;
}

function splitInlineOption(token: string): { flag: string; inlineValue: string | null } {
  if (!token.startsWith('--')) {
    return { flag: token, inlineValue: null };
  }
  const eq = token.indexOf('=');
  if (eq === -1) {
    return { flag: token, inlineValue: null };
  }
  return {
    flag: token.slice(0, eq),
    inlineValue: token.slice(eq + 1),
  };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const detectedNewCommand = detectNewCommand(argv);
  const newMode = detectedNewCommand !== null;
  const newCode = newMode ? newErrorCode(detectedNewCommand) : undefined;
  const fail = (message: string): never => {
    throw new CliArgError(message, newCode);
  };

  const result: ParsedCliArgs = {
    command: 'scan',
    targetDir: null,
    tracePath: null,
    presetName: null,
    projectOnly: false,
    globalOnly: false,
    strict: false,
    failOn: null,
    minScore: null,
    maxStartupTokens: null,
    json: false,
    markdown: false,
    sarif: false,
    htmlPath: null,
    jsonOutPath: null,
    sarifOutPath: null,
    measurementsPath: null,
    measurementsOutPath: null,
    plan: false,
    redact: true,
    deterministic: false,
    noColor: false,
    outputDir: null,
    lang: null,
    help: false,
    version: false,
    passthrough: [],
    subcommand: null,
    outPath: null,
    traceOutPath: null,
    inputPath: null,
    serverName: null,
    skillName: null,
    agent: null,
    scope: null,
    startupTimeoutMs: null,
    timeoutMs: null,
    intervalMs: null,
    maxUpdates: null,
    once: false,
    framing: null,
  };

  const positionals: string[] = [];
  const afterDoubleDash: string[] = [];
  const seenFlags = new Set<string>();
  let afterDashDash = false;
  let projectFlag: string | null = null;
  let traceFlag: string | null = null;
  let traceFlagSeen = false;
  let projectFlagSeen = false;

  const validateFlagString = (value: string, allowDash = false): string => {
    if (value === '' || value.includes('\0') || (!allowDash && value === '-')) {
      fail('Invalid value for flag.');
    }
    return value;
  };

  const parseBoundedInt = (raw: string, min: number, max?: number): number => {
    if (!/^\d+$/.test(raw)) fail('Invalid value for flag.');
    const value = Number.parseInt(raw, 10);
    if (
      !Number.isSafeInteger(value) ||
      value < min ||
      (max !== undefined && value > max)
    ) {
      fail('Invalid value for flag.');
    }
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const rawToken = argv[i];
    if (afterDashDash) {
      afterDoubleDash.push(rawToken);
      continue;
    }
    if (rawToken === '--') {
      afterDashDash = true;
      continue;
    }

    const { flag, inlineValue } = splitInlineOption(rawToken);

    if (newMode && inlineValue !== null && BOOLEAN_FLAGS.has(flag)) {
      fail('Invalid value for flag.');
    }

    const getVal = (): string => {
      if (inlineValue !== null) {
        if (inlineValue === '') {
          if (newMode) fail('Missing value for flag.');
          throw new CliArgError(`Missing value for ${flag}`);
        }
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined || next === '') {
        if (newMode) fail('Missing value for flag.');
        throw new CliArgError(`Missing value for ${flag}`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case '-h':
      case '--help':
        result.help = true;
        seenFlags.add(flag);
        break;
      case '-v':
      case '--version':
        result.version = true;
        seenFlags.add(flag);
        break;
      case '--project-only':
      case '--no-global':
        result.projectOnly = true;
        seenFlags.add(flag);
        break;
      case '--global-only':
        result.globalOnly = true;
        seenFlags.add(flag);
        break;
      case '--strict':
        result.strict = true;
        seenFlags.add(flag);
        break;
      case '--fail-on': {
        const val = getVal();
        if (val !== 'error' && val !== 'warn') {
          if (newMode) fail('Invalid value for flag.');
          throw new CliArgError(`Invalid value for --fail-on: expected "error" or "warn", got "${val}"`);
        }
        result.failOn = val;
        result.strict = true;
        seenFlags.add(flag);
        break;
      }
      case '--min-score': {
        const val = getVal();
        try {
          result.minScore = parseScore(val, '--min-score');
        } catch (err) {
          if (newMode) fail('Invalid value for flag.');
          throw err;
        }
        seenFlags.add(flag);
        break;
      }
      case '--max-startup-tokens': {
        const val = getVal();
        try {
          result.maxStartupTokens = parseNonNegativeInt(val, '--max-startup-tokens');
        } catch (err) {
          if (newMode) fail('Invalid value for flag.');
          throw err;
        }
        seenFlags.add(flag);
        break;
      }
      case '--json':
        result.json = true;
        seenFlags.add(flag);
        break;
      case '--markdown':
        result.markdown = true;
        seenFlags.add(flag);
        break;
      case '--sarif':
        result.sarif = true;
        seenFlags.add(flag);
        break;
      case '--html':
        result.htmlPath = getVal();
        seenFlags.add(flag);
        break;
      case '--json-out':
        result.jsonOutPath = getVal();
        seenFlags.add(flag);
        break;
      case '--sarif-out':
        result.sarifOutPath = getVal();
        seenFlags.add(flag);
        break;
      case '--measurements': {
        if (newMode) {
          result.measurementsPath = validateFlagString(getVal());
        } else {
          const value = getVal();
          if (value === '' || value.includes('\0') || value === '-') {
            throw new CliArgError('Invalid value for --measurements.');
          }
          result.measurementsPath = value;
        }
        seenFlags.add(flag);
        break;
      }
      case '--measurements-out': {
        if (newMode) {
          result.measurementsOutPath = validateFlagString(getVal());
        } else {
          const value = getVal();
          if (value === '' || value.includes('\0') || value === '-') {
            throw new CliArgError('Invalid value for --measurements-out.');
          }
          result.measurementsOutPath = value;
        }
        seenFlags.add(flag);
        break;
      }
      case '--plan':
        result.plan = true;
        seenFlags.add(flag);
        break;
      case '--no-redact':
        result.redact = false;
        seenFlags.add(flag);
        break;
      case '--deterministic':
        result.deterministic = true;
        seenFlags.add(flag);
        break;
      case '--no-color':
        result.noColor = true;
        seenFlags.add(flag);
        break;
      case '--output-dir':
        result.outputDir = getVal();
        seenFlags.add(flag);
        break;
      case '--lang': {
        const rawLang = getVal();
        try {
          result.lang = normalizeLocaleOption(rawLang);
        } catch (err) {
          if (newMode) fail('Invalid value for flag.');
          throw new CliArgError(err instanceof Error ? err.message : String(err));
        }
        seenFlags.add(flag);
        break;
      }
      case '--project': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        const value = getVal();
        projectFlag = validateFlagString(value);
        projectFlagSeen = true;
        seenFlags.add(flag);
        break;
      }
      case '--trace': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        const value = getVal();
        traceFlag = validateFlagString(value);
        traceFlagSeen = true;
        seenFlags.add(flag);
        break;
      }
      case '--out': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.outPath = validateFlagString(getVal());
        seenFlags.add(flag);
        break;
      }
      case '--trace-out': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.traceOutPath = validateFlagString(getVal());
        seenFlags.add(flag);
        break;
      }
      case '--input': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.inputPath = validateFlagString(getVal(), true);
        seenFlags.add(flag);
        break;
      }
      case '--server': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        const value = getVal();
        if (value.trim() === '' || value.includes('\0')) fail('Invalid value for flag.');
        result.serverName = value;
        seenFlags.add(flag);
        break;
      }
      case '--agent': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        const value = getVal();
        if (!KNOWN_AGENTS.has(value)) fail('Invalid value for flag.');
        result.agent = value as AgentId;
        seenFlags.add(flag);
        break;
      }
      case '--scope': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        const value = getVal();
        if (value !== 'project' && value !== 'global') fail('Invalid value for flag.');
        result.scope = value as 'project' | 'global';
        seenFlags.add(flag);
        break;
      }
      case '--startup-timeout-ms': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.startupTimeoutMs = parseBoundedInt(getVal(), 100, 600_000);
        seenFlags.add(flag);
        break;
      }
      case '--timeout-ms': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.timeoutMs = parseBoundedInt(getVal(), 100, 60_000);
        seenFlags.add(flag);
        break;
      }
      case '--interval-ms': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.intervalMs = parseBoundedInt(getVal(), 20, 60_000);
        seenFlags.add(flag);
        break;
      }
      case '--max-updates': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.maxUpdates = parseBoundedInt(getVal(), 1);
        seenFlags.add(flag);
        break;
      }
      case '--once':
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        result.once = true;
        seenFlags.add(flag);
        break;
      case '--framing': {
        if (!newMode) throw new CliArgError(`Unknown flag: ${flag}`);
        const value = getVal();
        if (value !== 'ndjson' && value !== 'content-length') fail('Invalid value for flag.');
        result.framing = value as 'ndjson' | 'content-length';
        seenFlags.add(flag);
        break;
      }
      default:
        if (flag.startsWith('-') && flag !== '-') {
          if (newMode) fail('Unknown flag.');
          throw new CliArgError(`Unknown flag: ${flag}`);
        }
        positionals.push(rawToken);
        break;
    }
  }

  if (result.help) {
    result.command = 'help';
    return result;
  }
  if (result.version) {
    result.command = 'version';
    return result;
  }

  let recognizedCommand: string | null = null;
  if (positionals.length > 0 && KNOWN_COMMANDS.has(positionals[0])) {
    const cmd = positionals.shift()!;
    recognizedCommand = cmd;
    if (cmd === 'audit') {
      result.command = 'scan';
    } else {
      result.command = cmd as CliCommand;
    }
  }

  if (result.command !== 'mcp-proxy') {
    positionals.push(...afterDoubleDash);
  }

  if (result.command === 'plan') {
    result.plan = true;
  }

  if (newMode) {
    if (!result.redact) fail('--no-redact is not supported for this command.');

    if (result.projectOnly && result.globalOnly) fail('Conflicting arguments.');

    const commandKey = recognizedCommand ?? result.command;
    const allowed = ALLOWED_NEW_FLAGS[commandKey];
    if (allowed) {
      for (const seen of seenFlags) {
        if (seen === '-h' || seen === '--help' || seen === '-v' || seen === '--version') continue;
        if (!allowed.has(seen)) fail('Unsupported flag for this command.');
      }
    }

    const validateProjectPositional = (value: string): string => {
      if (value === '' || value.includes('\0')) fail('Invalid positional argument.');
      return value;
    };

    if (result.command === 'manifest') {
      if (projectFlagSeen && positionals.length > 0) fail('Conflicting arguments.');
      if (positionals.length > 1) fail('Unexpected positional argument.');
      if (positionals.length === 1) validateProjectPositional(positionals[0]);
      result.targetDir = projectFlag ?? positionals[0] ?? null;
      return result;
    }

    if (result.command === 'mcp-proxy') {
      if (positionals.length > 0) fail('Unexpected positional argument.');
      result.targetDir = projectFlag;
      const passthrough = afterDoubleDash;
      if (passthrough.length === 0) fail('Missing required argument.');
      for (const token of passthrough) {
        if (token === '' || token.includes('\0')) fail('Invalid positional argument.');
      }
      if (result.serverName === null) fail('Missing required argument.');
      if (!traceFlagSeen || traceFlag === null) fail('Missing required argument.');
      result.tracePath = traceFlag;
      result.passthrough = [...passthrough];
      return result;
    }

    if (result.command === 'hook') {
      if (positionals.length === 0) fail('Missing required argument.');
      if (positionals[0] !== 'claude-code') fail('Invalid command or subcommand.');
      if (positionals.length > 1) fail('Unexpected positional argument.');
      result.subcommand = 'claude-code';
      if (projectFlagSeen) result.targetDir = projectFlag;
      if (!traceFlagSeen || traceFlag === null) fail('Missing required argument.');
      result.tracePath = traceFlag;
      return result;
    }

    if (result.command === 'adapter') {
      if (positionals.length === 0) fail('Missing required argument.');
      if (positionals[0] !== 'codex-exec' && positionals[0] !== 'claude-transcript') {
        fail('Invalid command or subcommand.');
      }
      if (positionals.length > 1) fail('Unexpected positional argument.');
      result.subcommand = positionals[0];
      if (projectFlagSeen) result.targetDir = projectFlag;
      if (!traceFlagSeen || traceFlag === null) fail('Missing required argument.');
      result.tracePath = traceFlag;
      return result;
    }

    if (result.command === 'trace-watch') {
      if (positionals.length > 2) fail('Unexpected positional argument.');
      const posTrace = positionals[0] ?? null;
      const posProject = positionals[1] ?? null;
      if (traceFlagSeen && posTrace !== null) fail('Conflicting arguments.');
      if (projectFlagSeen && posProject !== null) fail('Conflicting arguments.');
      const trace = traceFlag ?? posTrace;
      if (trace === null) fail('Missing required argument.');
      if (trace === '' || trace === '-' || trace.includes('\0')) fail('Invalid positional argument.');
      if (posProject !== null) validateProjectPositional(posProject);
      result.tracePath = trace;
      result.targetDir = projectFlag ?? posProject ?? null;
      if (result.once && result.maxUpdates !== null && result.maxUpdates !== 1) {
        fail('Conflicting arguments.');
      }
      return result;
    }

    if (result.command === 'probe') {
      if (positionals.length === 0) fail('Missing required argument.');
      const sub = positionals[0];
      if (sub !== 'mcp' && sub !== 'skill') fail('Invalid command or subcommand.');
      result.subcommand = sub;
      if (positionals.length > 3) fail('Unexpected positional argument.');
      const name = positionals[1];
      if (name === undefined || name.trim() === '' || name.includes('\0')) {
        fail('Missing required argument.');
      }
      const posProject = positionals[2] ?? null;
      if (projectFlagSeen && posProject !== null) fail('Conflicting arguments.');
      if (posProject !== null) validateProjectPositional(posProject);
      result.targetDir = projectFlag ?? posProject ?? null;
      if (sub === 'mcp') {
        result.serverName = name;
      } else {
        if (
          seenFlags.has('--framing') ||
          seenFlags.has('--timeout-ms') ||
          seenFlags.has('--measurements-out')
        ) {
          fail('Unsupported flag for this command.');
        }
        result.skillName = name;
      }
      return result;
    }
  }

  if (
    result.measurementsPath !== null &&
    result.command !== 'scan' &&
    result.command !== 'plan'
  ) {
    throw new CliArgError('--measurements is only supported with scan, plan, or audit.');
  }
  if (
    result.measurementsOutPath !== null &&
    !(result.command === 'probe' && result.subcommand === 'mcp')
  ) {
    throw new CliArgError('--measurements-out is only supported with probe mcp.');
  }

  if (result.command === 'preset') {
    if (positionals.length === 0) {
      throw new CliArgError(`Missing preset name. Valid presets: ${PRESET_NAMES.join(', ')}`);
    }
    const candidate = positionals[0];
    if (!(PRESET_NAMES as readonly string[]).includes(candidate)) {
      throw new CliArgError(`Unknown preset "${candidate}". Valid presets: ${PRESET_NAMES.join(', ')}`);
    }
    if (positionals.length > 1) {
      throw new CliArgError(`Unexpected extra argument: ${positionals[1]}`);
    }
    result.presetName = candidate as PresetName;
  } else if (result.command === 'skill-check') {
    if (positionals.length === 0) {
      throw new CliArgError('Missing <skill-dir> argument for skill-check command.');
    }
    if (positionals.length > 1) {
      throw new CliArgError(`Unexpected extra argument: ${positionals[1]}`);
    }
    result.targetDir = positionals[0];
  } else if (result.command === 'mcp') {
    if (positionals.length > 0) {
      throw new CliArgError(`Unexpected argument for mcp command: ${positionals[0]}`);
    }
  } else if (result.command === 'trace') {
    if (positionals.length === 0) {
      throw new CliArgError('Missing <trace.jsonl> argument for trace command.');
    }
    if (positionals[0] === '-') {
      throw new CliArgError(
        "Trace path must be a JSONL file path; reading the trace from stdin ('-') is not supported.",
      );
    }
    if (positionals.length > 2) {
      throw new CliArgError(`Unexpected extra argument: ${positionals[2]}`);
    }
    result.tracePath = positionals[0];
    result.targetDir = positionals[1] ?? null;
  } else if (result.command === 'scan' || result.command === 'plan') {
    if (positionals.length > 1) {
      throw new CliArgError(`Unexpected extra argument: ${positionals[1]}`);
    }
    result.targetDir = positionals[0] ?? null;
  }

  if (result.projectOnly && result.globalOnly) {
    throw new CliArgError('Cannot combine --project-only / --no-global with --global-only.');
  }

  // Trace reports are always redacted; hard-reject --no-redact in every form,
  // including plain terminal output (unlike static scan terminal display).
  if (result.command === 'trace' && !result.redact) {
    throw new CliArgError(
      '--no-redact is not supported for trace reports; trace output is always redacted.',
    );
  }

  if (result.outputDir !== null && result.command !== 'mcp') {
    throw new CliArgError('--output-dir is only supported with the mcp command.');
  }

  // SECURITY INVARIANT: hard-reject --no-redact on all export formats and MCP
  if (!result.redact) {
    const blockedReasons: string[] = [];
    if (result.command === 'mcp') blockedReasons.push('mcp');
    if (result.htmlPath !== null) blockedReasons.push('--html');
    if (result.markdown) blockedReasons.push('--markdown');
    if (result.sarif) blockedReasons.push('--sarif');
    if (result.json) blockedReasons.push('--json');
    if (result.jsonOutPath !== null) blockedReasons.push('--json-out');
    if (result.sarifOutPath !== null) blockedReasons.push('--sarif-out');
    if (blockedReasons.length > 0) {
      throw new CliArgError(
        `Refusing --no-redact with ${blockedReasons.join(', ')}. Redaction can only be disabled for local terminal display.`,
      );
    }
  }

  const stdoutFormats = [result.json, result.markdown, result.sarif].filter(Boolean).length;
  if (stdoutFormats > 1) {
    throw new CliArgError('Choose at most one stdout format among --json, --markdown, and --sarif.');
  }

  return result;
}

export function formatHelpText(version: string): string {
  return [
    `riglint v${version} — Zero-dependency static auditor for AI coding agent rigs`,
    '',
    'Usage:',
    '  riglint [dir] [options]                 Audit project + global agent rigs',
    '  riglint scan [dir] [options]            Same as above (alias: audit)',
    '  riglint plan [dir] [options]            Audit and emphasize the ranked Diet Plan',
    '  riglint skill-check <skill-dir>         Audit a single skill directory',
    '  riglint trace <trace.jsonl> [dir]       Analyze a runtime trace against the static baseline',
    '  riglint preset <name> [options]         Run a built-in synthetic preset',
    '  riglint mcp [--output-dir <dir>]        Run stdio MCP server (read-only by default)',
    '  riglint manifest [dir] [--out <path>]   Emit deterministic redacted rig manifest JSON',
    '  riglint mcp-proxy --server <name> --trace <file> -- <cmd> [args...]',
    '                                          Transparently proxy a stdio MCP server and trace it',
    '  riglint hook claude-code --trace <file> Record Claude Code hook events from stdin',
    '  riglint adapter codex-exec --trace <file> [--input <file>]',
    '                                          Import Codex exec JSONL from stdin or a file',
    '  riglint adapter claude-transcript --trace <file> [--input <file|->]',
    '                                          Import Claude Code transcript JSONL from stdin or a file',
    '  riglint trace-watch <trace.jsonl> [dir] Watch a trace file and print redacted reports',
    '  riglint probe mcp <server> [dir] [--measurements-out <file>]',
    '                                          Run an explicit MCP startup/tools probe',
    '  riglint probe skill <skill> [dir]       Inspect a skill bundle without executing it',
    '',
    `Presets: ${PRESET_NAMES.join(', ')}`,
    '',
    'Options:',
    '  --project-only, --no-global   Scan only the project directory',
    '  --global-only                 Scan only global agent configs',
    '  --strict                      Exit 2 on any error finding or score < --min-score',
    '  --fail-on <error|warn>        Strict CI gate severity threshold (implies --strict)',
    '  --min-score <0-100>           Exit 2 when total score is below threshold',
    '  --max-startup-tokens <n>      Override RL-TAX-01 startup token warn threshold',
    '  --measurements <file>         Apply probe MCP measurement records (scan/plan only)',
    '  --json                        Emit redacted JSON report to stdout',
    '  --markdown                    Emit redacted Markdown report to stdout',
    '  --sarif                       Emit redacted SARIF 2.1.0 report to stdout',
    '  --html <path>                 Write self-contained HTML report to <path>',
    '  --json-out <path>             Write redacted JSON report to <path>',
    '  --sarif-out <path>            Write redacted SARIF 2.1.0 report to <path>',
    '  --plan                        Include full ranked Diet Plan in terminal output',
    '  --no-redact                   Disable redaction (terminal display ONLY)',
    '  --deterministic               Omit wall-clock timestamp for byte-identical output',
    '  --no-color                    Disable ANSI colors in terminal output',
    '  --output-dir <dir>            Allowlist write directory for MCP export tool',
    '  --lang <auto|en|zh-CN>        Report language (auto detects input; zh-TW/zh-HK map to zh-CN)',
    '  Trace: riglint trace <trace.jsonl> [project-dir]',
    '    [--project-only|--global-only] [--deterministic] [--lang <en|zh-CN|auto>]',
    '    [--strict] [--fail-on <error|warn>] [--min-score <0-100>]',
    '    [--json|--markdown|--sarif] [--html <path>] [--json-out <path>] [--sarif-out <path>] [--no-color]',
    '    Trace output is always redacted; --no-redact is rejected.',
    '  Adapters: new commands reject --no-redact and unrelated flags; errors use riglint: <CODE>.',
    '  -v, --version                 Print version and exit',
    '  -h, --help                    Print this help text and exit',
    '',
    'Exit codes:',
    '  0  Audit completed cleanly (within thresholds)',
    '  1  Usage, security policy, or runtime error',
    '  2  Strict gate failed (error finding, warn with --fail-on warn, or score < --min-score)',
    '',
  ].join('\n');
}
