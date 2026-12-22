// CLI command execution for riglint (Node >= 20, zero runtime deps)

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditInventory } from '../analyze/index.js';
import { scanRig, scanSkillDir } from '../discover/index.js';
import { formatMarkdownReport, formatSarifReport, formatTerminalReport } from '../format/index.js';
import { startMcpStdioServer } from '../mcp/index.js';
import {
  collectInventoryLocaleTexts,
  detectLocaleStatsFromTexts,
  normalizeLocaleOption,
} from '../i18n/index.js';
import { getPresetInventory } from '../presets/index.js';
import { renderHtmlReport } from '../render/index.js';
import type { AuditOptions, RedactOptions, ReportLocale, RigInventory, RigLintReport } from '../types/index.js';
import { redactReport } from '../utils/index.js';
import { CliArgError, formatHelpText, parseCliArgs, type ParsedCliArgs } from './args.js';

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  isTty: boolean;
  env: Record<string, string | undefined>;
  cwd: string;
}

const DEFAULT_VERSION = '0.1.0';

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
