// Zero-dependency CLI argument parser for riglint

import { normalizeLocaleOption, type NormalizedLocaleOption } from '../i18n/index.js';
import { PRESET_NAMES, type PresetName } from '../presets/index.js';

export type CliCommand =
  | 'scan'
  | 'plan'
  | 'skill-check'
  | 'mcp'
  | 'preset'
  | 'trace'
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
  plan: boolean;
  redact: boolean;
  deterministic: boolean;
  noColor: boolean;
  outputDir: string | null;
  lang: NormalizedLocaleOption | null;
  help: boolean;
  version: boolean;
}

export class CliArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliArgError';
  }
}

const KNOWN_COMMANDS = new Set(['scan', 'audit', 'plan', 'skill-check', 'mcp', 'preset', 'trace', 'help', 'version']);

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
    plan: false,
    redact: true,
    deterministic: false,
    noColor: false,
    outputDir: null,
    lang: null,
    help: false,
    version: false,
  };

  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const rawToken = argv[i];
    if (afterDoubleDash) {
      positionals.push(rawToken);
      continue;
    }
    if (rawToken === '--') {
      afterDoubleDash = true;
      continue;
    }

    const { flag, inlineValue } = splitInlineOption(rawToken);
    const getVal = (): string => {
      if (inlineValue !== null) {
        if (inlineValue === '') {
          throw new CliArgError(`Missing value for ${flag}`);
        }
        return inlineValue;
      }
      const val = requireValue(argv, i, flag);
      i += 1;
      return val;
    };

    switch (flag) {
      case '-h':
      case '--help':
        result.help = true;
        break;
      case '-v':
      case '--version':
        result.version = true;
        break;
      case '--project-only':
      case '--no-global':
        result.projectOnly = true;
        break;
      case '--global-only':
        result.globalOnly = true;
        break;
      case '--strict':
        result.strict = true;
        break;
      case '--fail-on': {
        const val = getVal();
        if (val !== 'error' && val !== 'warn') {
          throw new CliArgError(`Invalid value for --fail-on: expected "error" or "warn", got "${val}"`);
        }
        result.failOn = val;
        result.strict = true;
        break;
      }
      case '--min-score':
        result.minScore = parseScore(getVal(), '--min-score');
        break;
      case '--max-startup-tokens':
        result.maxStartupTokens = parseNonNegativeInt(getVal(), '--max-startup-tokens');
        break;
      case '--json':
        result.json = true;
        break;
      case '--markdown':
        result.markdown = true;
        break;
      case '--sarif':
        result.sarif = true;
        break;
      case '--html':
        result.htmlPath = getVal();
        break;
      case '--json-out':
        result.jsonOutPath = getVal();
        break;
      case '--sarif-out':
        result.sarifOutPath = getVal();
        break;
      case '--plan':
        result.plan = true;
        break;
      case '--no-redact':
        result.redact = false;
        break;
      case '--deterministic':
        result.deterministic = true;
        break;
      case '--no-color':
        result.noColor = true;
        break;
      case '--output-dir':
        result.outputDir = getVal();
        break;
      case '--lang': {
        const rawLang = getVal();
        try {
          result.lang = normalizeLocaleOption(rawLang);
        } catch (err) {
          throw new CliArgError(err instanceof Error ? err.message : String(err));
        }
        break;
      }
      default:
        if (flag.startsWith('-') && flag !== '-') {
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

  if (positionals.length > 0 && KNOWN_COMMANDS.has(positionals[0])) {
    const cmd = positionals.shift()!;
    if (cmd === 'audit') {
      result.command = 'scan';
    } else {
      result.command = cmd as CliCommand;
    }
  }

  if (result.command === 'plan') {
    result.plan = true;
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
