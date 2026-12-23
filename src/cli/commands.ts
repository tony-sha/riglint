// CLI command execution for riglint (Node >= 20, zero runtime deps)

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditInventory } from '../analyze/index.js';
import { scanRig, scanSkillDir } from '../discover/index.js';
import { formatMarkdownReport, formatSarifReport, formatTerminalReport } from '../format/index.js';
import { formatTraceMarkdownReport } from '../format/trace-markdown.js';
import { formatTraceSarifReport } from '../format/trace-sarif.js';
import { formatTraceTerminalReport } from '../format/trace-terminal.js';
import { startMcpStdioServer } from '../mcp/index.js';
import {
  collectInventoryLocaleTexts,
  detectLocaleStatsFromTexts,
  normalizeLocaleOption,
} from '../i18n/index.js';
import { getPresetInventory } from '../presets/index.js';
import { renderHtmlReport } from '../render/index.js';
import { renderTraceHtmlReport } from '../render/trace-html.js';
import { analyzeRuntimeTrace } from '../trace/analyze.js';
import { filterInventory } from '../trace/fingerprint.js';
import { readTraceFile } from '../trace/file.js';
import { redactTraceReport } from '../trace/redact.js';
import type { AuditOptions, RedactOptions, ReportLocale, RigInventory, RigLintReport } from '../types/index.js';
import { TraceInputError, type RigLintTraceReport } from '../types/runtime.js';
import { redactReport } from '../utils/index.js';
import { CliArgError, formatHelpText, parseCliArgs, type ParsedCliArgs } from './args.js';

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  isTty: boolean;
  env: Record<string, string | undefined>;
  cwd: string;
}

const DEFAULT_VERSION = '0.1.1';

export function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Supports running from both dist/cli/commands.js and src/cli/commands.ts
    const pkgPath = path.resolve(here, '..', '..', 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.length > 0
      ? parsed.version
      : DEFAULT_VERSION;
  } catch {
    return DEFAULT_VERSION;
  }
}

function getLocalRedactOptions(inventory: RigInventory): RedactOptions {
  const homeDirs: string[] = [];
  if (inventory.homeDir) {
    homeDirs.push(inventory.homeDir);
  }
  try {
    const osHome = os.homedir();
    if (osHome && !homeDirs.includes(osHome)) {
      homeDirs.push(osHome);
    }
  } catch {
    // ignore
  }
  let username: string | undefined;
  try {
    const info = os.userInfo();
    if (info.username) username = info.username;
  } catch {
    username = undefined;
  }
  return { homeDirs, username };
}

function writeFileSafe(filePath: string, content: string): void {
  if (filePath.includes('\0')) {
    throw new Error('Output path must not contain null bytes.');
  }
  const resolved = path.resolve(filePath);
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true });
  try {
    const st = fs.lstatSync(resolved);
    if (st.isDirectory()) {
      throw new Error(`Output path is a directory: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  fs.writeFileSync(resolved, content, { encoding: 'utf8' });
}

function resolveCliLocale(
  args: ParsedCliArgs,
  inventory: RigInventory,
  env: Record<string, string | undefined>,
): ReportLocale {
  // Exact CLI precedence (design-v2 §1.3):
  // explicit --lang > RIGLINT_LANG (ignored when --deterministic) > content detection > LC_ALL/LANG starting with zh (ignored when --deterministic) > "en"
  if (args.lang !== null && args.lang !== 'auto') {
    return args.lang;
  }
  if (!args.deterministic && env.RIGLINT_LANG && env.RIGLINT_LANG.trim() !== '') {
    const envLang = normalizeLocaleOption(env.RIGLINT_LANG);
    if (envLang !== 'auto') {
      return envLang;
    }
  }
  const stats = detectLocaleStatsFromTexts(collectInventoryLocaleTexts(inventory));
  if (stats.cjkChars > 0 || stats.latinLetters > 0) {
    return stats.locale;
  }
  if (!args.deterministic) {
    const sysLocale = (env.LC_ALL || env.LANG || '').trim().toLowerCase();
    if (sysLocale.startsWith('zh')) {
      return 'zh-CN';
    }
  }
  return 'en';
}

function buildAuditOptions(args: ParsedCliArgs, version: string, locale: ReportLocale): AuditOptions {
  const opts: AuditOptions = {
    lang: locale,
    generatedAt: args.deterministic ? null : new Date().toISOString(),
    toolVersion: version,
  };
  if (args.maxStartupTokens !== null) {
    opts.maxStartupTokensWarn = args.maxStartupTokens;
    opts.maxStartupTokensError = Math.max(
      args.maxStartupTokens,
      Math.round(args.maxStartupTokens * 2.5),
    );
  }
  return opts;
}

function evaluateExitCode(report: RigLintReport, args: ParsedCliArgs): number {
  const belowMinScore = args.minScore !== null && report.score.total < args.minScore;
  if (belowMinScore) {
    return 2;
  }
  if (args.strict) {
    if (report.summary.errors > 0) {
      return 2;
    }
    if (args.failOn === 'warn' && report.summary.warnings > 0) {
      return 2;
    }
  }
  return 0;
}

export interface TraceExitCodeOptions {
  strict?: boolean;
  failOn?: 'error' | 'warn' | null;
  minScore?: number | null;
}

/**
 * Trace-specific gate evaluation (design v4 §7.2). Independent of the static
 * evaluateExitCode so the existing static behaviour is byte-for-byte unchanged.
 * Every enabled gate is evaluated; any failure yields 2. Baseline mismatch is
 * a diagnostic only and never gates.
 */
export function evaluateTraceExitCode(
  report: RigLintTraceReport,
  options: TraceExitCodeOptions,
): number {
  let exitCode = 0;

  if (options.minScore !== null && options.minScore !== undefined) {
    if (report.baseline.score.total < options.minScore) {
      exitCode = 2;
    }
  }

  const staticErrors = report.baseline.summary.errors;
  const staticWarnings = report.baseline.summary.warnings;
  let dynamicErrors = 0;
  let dynamicWarnings = 0;
  for (const finding of report.runtime.findings) {
    if (finding.severity === 'error') {
      dynamicErrors += 1;
    } else if (finding.severity === 'warn') {
      dynamicWarnings += 1;
    }
  }

  // --strict and --fail-on error both gate errors; --fail-on warn implies
  // strict and additionally gates warnings.
  const gateErrors = options.strict === true || options.failOn === 'error' || options.failOn === 'warn';
  const gateWarnings = options.failOn === 'warn';

  if (gateErrors && (staticErrors > 0 || dynamicErrors > 0)) {
    exitCode = 2;
  }
  if (gateWarnings && (staticWarnings > 0 || dynamicWarnings > 0)) {
    exitCode = 2;
  }

  return exitCode;
}

function fixedTraceInputError(err: unknown): string {
  if (err instanceof TraceInputError) {
    return err.message; // fixed code map; never contains path or trace content
  }
  return 'Failed to read or analyze the trace file.';
}

async function runTraceCli(args: ParsedCliArgs, io: CliIo, version: string): Promise<number> {
  if (args.tracePath === null) {
    io.stderr('riglint error: Missing <trace.jsonl> argument for trace command.\n');
    return 1;
  }

  // One full scan across project + global roots; the view filter is applied
  // afterwards via filterInventory (design §4.3 / §7.2).
  const includeProject = !args.globalOnly;
  const includeGlobal = !args.projectOnly;
  let fullInventory: RigInventory;
  try {
    const resolvedRoot = includeProject ? path.resolve(io.cwd, args.targetDir ?? '.') : null;
    if (resolvedRoot !== null) {
      if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
        throw new Error('Target directory not found or is not a directory.');
      }
    }
    fullInventory = scanRig({
      projectRoot: resolvedRoot,
      includeProject,
      includeGlobal,
      env: io.env,
    });
  } catch {
    io.stderr('riglint error: Target directory not found or is not a directory.\n');
    return 1;
  }

  let baselineInventory: RigInventory;
  try {
    baselineInventory = filterInventory(fullInventory, {
      projectOnly: args.projectOnly,
      globalOnly: args.globalOnly,
    });
  } catch {
    io.stderr('riglint error: Failed to build the baseline inventory.\n');
    return 1;
  }

  let resolvedLocale: ReportLocale;
  try {
    resolvedLocale = resolveCliLocale(args, baselineInventory, io.env);
  } catch {
    resolvedLocale = 'en';
  }

  const auditOptions = buildAuditOptions(args, version, resolvedLocale);
  const baseline = auditInventory(baselineInventory, auditOptions);

  const resolvedTracePath = path.resolve(io.cwd, args.tracePath);
  let traceText: string;
  try {
    const fileResult = readTraceFile(resolvedTracePath);
    traceText = fileResult.text;
  } catch (err) {
    io.stderr(`riglint error: ${fixedTraceInputError(err)}\n`);
    return 1;
  }

  let report: RigLintTraceReport;
  try {
    const rawTraceReport = analyzeRuntimeTrace({
      traceText,
      baseline,
      baselineInventory,
      fullInventory,
      locale: resolvedLocale,
    });
    const redactOpts = getLocalRedactOptions(baselineInventory);
    report = redactTraceReport(rawTraceReport, redactOpts);
  } catch (err) {
    if (err instanceof TraceInputError) {
      io.stderr(`riglint error: ${err.message}\n`);
    } else {
      io.stderr('riglint error: Failed to analyze the runtime trace.\n');
    }
    return 1;
  }

  // Independent file outputs via the shared safe writer.
  try {
    if (args.htmlPath !== null) {
      const html = renderTraceHtmlReport(report, {
        lang: resolvedLocale,
        generatedAt: auditOptions.generatedAt ?? null,
      });
      writeFileSafe(path.resolve(io.cwd, args.htmlPath), html);
    }
    if (args.jsonOutPath !== null) {
      writeFileSafe(
        path.resolve(io.cwd, args.jsonOutPath),
        `${JSON.stringify(report, null, 2)}\n`,
      );
    }
    if (args.sarifOutPath !== null) {
      writeFileSafe(
        path.resolve(io.cwd, args.sarifOutPath),
        `${formatTraceSarifReport(report)}\n`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint write error: ${message}\n`);
    return 1;
  }

  if (args.json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else if (args.markdown) {
    io.stdout(
      `${formatTraceMarkdownReport(report, { lang: resolvedLocale })}\n`,
    );
  } else if (args.sarif) {
    io.stdout(`${formatTraceSarifReport(report)}\n`);
  } else {
    const colorDisabled = args.noColor || !io.isTty || Boolean(io.env.NO_COLOR);
    io.stdout(
      `${formatTraceTerminalReport(report, {
        lang: resolvedLocale,
        color: !colorDisabled,
      })}\n`,
    );
  }

  return evaluateTraceExitCode(report, {
    strict: args.strict,
    failOn: args.failOn,
    minScore: args.minScore,
  });
}

export async function runCli(argv: readonly string[], customIo?: Partial<CliIo>): Promise<number> {
  const io: CliIo = {
    stdout: customIo?.stdout ?? ((chunk: string) => { process.stdout.write(chunk); }),
    stderr: customIo?.stderr ?? ((chunk: string) => { process.stderr.write(chunk); }),
    isTty: customIo?.isTty ?? Boolean(process.stdout.isTTY),
    env: customIo?.env ?? process.env,
    cwd: customIo?.cwd ?? process.cwd(),
  };

  const version = readPackageVersion();
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint error: ${message}\n`);
    return 1;
  }

  if (args.help) {
    io.stdout(formatHelpText(version));
    return 0;
  }
  if (args.version) {
    io.stdout(`${version}\n`);
    return 0;
  }

  if (args.command === 'mcp') {
    const outputDir = args.outputDir ?? io.env.RIGLINT_OUTPUT_DIR ?? null;
    try {
      await startMcpStdioServer({
        outputDir: outputDir ? path.resolve(io.cwd, outputDir) : null,
        toolVersion: version,
      });
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      io.stderr(`riglint mcp error: ${message}\n`);
      return 1;
    }
  }

  if (args.command === 'trace') {
    return runTraceCli(args, io, version);
  }

  let inventory: RigInventory;
  try {
    if (args.command === 'preset') {
      if (!args.presetName) {
        throw new CliArgError('Missing preset name.');
      }
      inventory = getPresetInventory(args.presetName);
    } else if (args.command === 'skill-check') {
      if (!args.targetDir) {
        throw new CliArgError('Missing <skill-dir> argument.');
      }
      const resolvedSkillDir = path.resolve(io.cwd, args.targetDir);
      if (!fs.existsSync(resolvedSkillDir) || !fs.statSync(resolvedSkillDir).isDirectory()) {
        throw new Error(`Skill directory not found: ${args.targetDir}`);
      }
      inventory = scanSkillDir(resolvedSkillDir);
    } else {
      const includeProject = !args.globalOnly;
      const includeGlobal = !args.projectOnly;
      const resolvedRoot = includeProject
        ? path.resolve(io.cwd, args.targetDir ?? '.')
        : null;
      if (resolvedRoot !== null) {
        if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
          throw new Error(`Target directory not found: ${args.targetDir ?? '.'}`);
        }
      }
      inventory = scanRig({
        projectRoot: resolvedRoot,
        includeProject,
        includeGlobal,
        env: io.env,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint error: ${message}\n`);
    return 1;
  }

  let resolvedLocale: ReportLocale;
  try {
    resolvedLocale = resolveCliLocale(args, inventory, io.env);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint error: ${message}\n`);
    return 1;
  }

  const auditOptions = buildAuditOptions(args, version, resolvedLocale);
  const rawReport = auditInventory(inventory, auditOptions);
  const redactOpts = getLocalRedactOptions(inventory);
  const redactedReport = redactReport(rawReport, redactOpts);

  try {
    if (args.htmlPath !== null) {
      const defaultTitle =
        resolvedLocale === 'zh-CN' ? 'riglint 配置审计报告' : 'riglint Audit Report';
      const html = renderHtmlReport(redactedReport, {
        lang: resolvedLocale,
        title: args.presetName
          ? (resolvedLocale === 'zh-CN'
              ? `riglint 报告 — ${args.presetName}`
              : `riglint Report — ${args.presetName}`)
          : defaultTitle,
        generatedAt: auditOptions.generatedAt ?? null,
        redact: false, // already redacted above
      });
      writeFileSafe(path.resolve(io.cwd, args.htmlPath), html);
    }
    if (args.jsonOutPath !== null) {
      writeFileSafe(
        path.resolve(io.cwd, args.jsonOutPath),
        `${JSON.stringify(redactedReport, null, 2)}\n`,
      );
    }
    if (args.sarifOutPath !== null) {
      const sarif = formatSarifReport(redactedReport, { lang: resolvedLocale, redact: false });
      writeFileSafe(path.resolve(io.cwd, args.sarifOutPath), `${sarif}\n`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`riglint write error: ${message}\n`);
    return 1;
  }

  if (args.json) {
    io.stdout(`${JSON.stringify(redactedReport, null, 2)}\n`);
  } else if (args.markdown) {
    io.stdout(`${formatMarkdownReport(redactedReport, { lang: resolvedLocale, redact: false, showPlan: args.plan })}\n`);
  } else if (args.sarif) {
    io.stdout(`${formatSarifReport(redactedReport, { lang: resolvedLocale, redact: false })}\n`);
  } else {
    const colorDisabled = args.noColor || !io.isTty || Boolean(io.env.NO_COLOR);
    const displayReport = args.redact ? redactedReport : rawReport;
    io.stdout(
      `${formatTerminalReport(displayReport, {
        lang: resolvedLocale,
        color: !colorDisabled,
        redact: false,
        showPlan: args.plan,
      })}\n`,
    );
  }

  return evaluateExitCode(redactedReport, args);
}
