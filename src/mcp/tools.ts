// MCP tool definitions & in-process runtime for riglint (zero stdout side effects)

import * as os from 'node:os';
import * as path from 'node:path';
import { auditInventory } from '../analyze/index.js';
import { scanRig } from '../discover/index.js';
import { formatMarkdownReport, formatSarifReport } from '../format/index.js';
import { normalizeLocaleOption } from '../i18n/index.js';
import { renderHtmlReport } from '../render/index.js';
import type { RedactOptions, RigInventory, RigLintReport } from '../types/index.js';
import { redactReport } from '../utils/index.js';
import { WriteSandbox, WriteSandboxError } from './sandbox.js';

export const MAX_TOOL_RESPONSE_BYTES = 18 * 1024; // 18 KiB compact guard

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpToolResult {
  content: McpTextContent[];
  isError?: boolean;
}

export interface RiglintMcpRuntimeOptions {
  outputDir?: string | null;
  toolVersion?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  cwd?: string;
}

export interface RiglintMcpRuntime {
  readonly sandbox: WriteSandbox;
  readonly toolVersion: string;
  readonly tools: ReadonlyArray<McpToolDefinition>;
  callTool(name: string, args?: Record<string, unknown>): McpToolResult;
}

export const MCP_TOOL_DEFINITIONS: ReadonlyArray<McpToolDefinition> = Object.freeze([
  {
    name: 'riglint_audit',
    description:
      'Audit AI coding agent rigs (CLAUDE.md, AGENTS.md, Cursor, Gemini, MCP configs, SKILL.md) for Context Tax, trigger collisions, rule contradictions, dead references, and cross-agent drift. Strictly read-only and redacted.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        projectOnly: { type: 'boolean', description: 'Scan only project files, skipping global configs.' },
        globalOnly: { type: 'boolean', description: 'Scan only global agent configs.' },
        deterministic: { type: 'boolean', description: 'Omit wall-clock timestamp for reproducible output.' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'riglint_context_tax',
    description:
      'Measure cold-start Context Tax across global instructions, project instructions, skill metadata, and enabled MCP servers, plus ranked Diet Plan token savings.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        projectOnly: { type: 'boolean', description: 'Scan only project files.' },
        globalOnly: { type: 'boolean', description: 'Scan only global agent configs.' },
        mcpTokensPerServer: { type: 'number', description: 'Estimated tokens per enabled MCP server (default 1800).' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'riglint_skill_collisions',
    description:
      'Detect overlapping Skill trigger descriptions (EN + CJK), missing negative boundaries, and cross-agent skill drift matrix.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        projectOnly: { type: 'boolean', description: 'Scan only project skills.' },
        globalOnly: { type: 'boolean', description: 'Scan only global skills.' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'riglint_export_report',
    description:
      'Export a redacted audit report (html, json, md, sarif) into the configured output directory. Fail-closed (WRITE_DISABLED) unless --output-dir / RIGLINT_OUTPUT_DIR is set.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: { type: 'string', description: 'Project directory to scan (defaults to cwd).' },
        outputPath: { type: 'string', description: 'Relative or contained output file path (.html, .json, .md, .sarif).' },
        format: {
          type: 'string',
          enum: ['html', 'json', 'md', 'sarif'],
          description: 'Report format to export.',
        },
        overwrite: { type: 'boolean', description: 'Allow overwriting an existing regular file (default false).' },
        projectOnly: { type: 'boolean', description: 'Scan only project files.' },
        globalOnly: { type: 'boolean', description: 'Scan only global agent configs.' },
        deterministic: { type: 'boolean', description: 'Omit wall-clock timestamp for reproducible output.' },
        lang: {
          type: 'string',
          enum: ['auto', 'en', 'zh-CN', 'zh'],
          description: 'Report language (auto detects input content; zh-TW/zh-HK map to Simplified zh-CN).',
        },
      },
      required: ['outputPath', 'format'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
]);

function normalizePathForCheck(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function validateAuditTargetDir(rawDir: string, homeDir?: string): string {
  if (rawDir.includes('\0')) {
    throw new Error('Target directory must not contain null bytes.');
  }
  const resolved = path.resolve(rawDir);
  const norm = normalizePathForCheck(resolved);

  // Reject filesystem root
  if (norm === '' || norm === '/' || /^[a-z]:$/i.test(norm)) {
    throw new Error('Refusing to audit filesystem root directory.');
  }

  const effectiveHome = homeDir ?? os.homedir();
  if (effectiveHome) {
    const normHome = normalizePathForCheck(effectiveHome);
    const forbiddenSubdirs = ['.ssh', '.aws'];
    for (const sub of forbiddenSubdirs) {
      const forbidden = `${normHome}/${sub}`;
      if (norm === forbidden || norm.startsWith(`${forbidden}/`)) {
        throw new Error(`Refusing to audit sensitive directory: ~/${sub}`);
      }
    }
  }

  // Also reject any path ending in /.ssh or /.aws directly
  if (/(?:^|\/)\.(?:ssh|aws)(?:\/|$)/i.test(norm)) {
    throw new Error('Refusing to audit sensitive credential directory.');
  }

  return resolved;
}

function getRedactOpts(inventory: RigInventory): RedactOptions {
  const homeDirs: string[] = [];
  if (inventory.homeDir) homeDirs.push(inventory.homeDir);
  try {
    const osHome = os.homedir();
    if (osHome && !homeDirs.includes(osHome)) homeDirs.push(osHome);
  } catch {
    // ignore
  }
  let username: string | undefined;
  try {
    username = os.userInfo().username || undefined;
  } catch {
    username = undefined;
  }
  return { homeDirs, username };
}

function cloneCompactArray<T>(arr: readonly T[]): T[] {
  return [...arr];
}

export function compactToolPayload(
  payload: Record<string, unknown>,
  maxBytes: number = MAX_TOOL_RESPONSE_BYTES,
): string {
  const serializedInitial = JSON.stringify(payload);
  if (Buffer.byteLength(serializedInitial, 'utf8') <= maxBytes) {
    return serializedInitial;
  }

  const work: Record<string, unknown> = { ...payload };
  const arrayKeys: Array<{ key: string; totalKey: string }> = [
    { key: 'findings', totalKey: 'totalFindings' },
    { key: 'collisions', totalKey: 'totalCollisions' },
    { key: 'driftMatrix', totalKey: 'totalDriftRows' },
    { key: 'dietPlan', totalKey: 'totalDietItems' },
  ];

  for (const { key, totalKey } of arrayKeys) {
    if (Array.isArray(work[key])) {
      const original = work[key] as unknown[];
      if (work[totalKey] === undefined) {
        work[totalKey] = original.length;
      }
      work[key] = cloneCompactArray(original);
    }
  }

  work.truncated = true;

  // Iteratively shrink the largest array BEFORE JSON.stringify until under budget
  for (let guard = 0; guard < 200; guard++) {
    const candidate = JSON.stringify(work);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return candidate;
    }
    let largestKey: string | null = null;
    let largestLen = 0;
    for (const { key } of arrayKeys) {
      const val = work[key];
      if (Array.isArray(val) && val.length > largestLen) {
        largestLen = val.length;
        largestKey = key;
      }
    }
    if (!largestKey || largestLen === 0) {
      break;
    }
    const arr = work[largestKey] as unknown[];
    const nextLen = largestLen > 1 ? Math.floor(largestLen / 2) : 0;
    work[largestKey] = arr.slice(0, nextLen);
  }

  // Final guaranteed-valid JSON fallback if metadata alone was oversized
  const fallback: Record<string, unknown> = {
    truncated: true,
    note: 'Response compacted to stay under 18 KiB limit.',
  };
  if (work.totalFindings !== undefined) fallback.totalFindings = work.totalFindings;
  if (work.totalCollisions !== undefined) fallback.totalCollisions = work.totalCollisions;
  if (work.totalDriftRows !== undefined) fallback.totalDriftRows = work.totalDriftRows;
  if (work.score !== undefined) fallback.score = work.score;
  if (work.summary !== undefined) fallback.summary = work.summary;
  if (work.contextTax !== undefined) fallback.contextTax = work.contextTax;
  return JSON.stringify(fallback);
}

function errorResult(message: string): McpToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

function okJsonResult(payload: Record<string, unknown>): McpToolResult {
  return {
    content: [{ type: 'text', text: compactToolPayload(payload) }],
  };
}

export function createRiglintMcpRuntime(options?: RiglintMcpRuntimeOptions): RiglintMcpRuntime {
  const sandbox = new WriteSandbox(options?.outputDir ?? null);
  const toolVersion = options?.toolVersion ?? '0.1.1';
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();

  function runAudit(args: Record<string, unknown>): {
    inventory: RigInventory;
    report: RigLintReport;
  } {
    const projectOnly = args.projectOnly === true;
    const globalOnly = args.globalOnly === true;
    if (projectOnly && globalOnly) {
      throw new Error('Cannot combine projectOnly and globalOnly.');
    }
    const includeProject = !globalOnly;
    const includeGlobal = !projectOnly;
    const rawTarget = typeof args.targetDir === 'string' && args.targetDir.trim() !== ''
      ? path.resolve(cwd, args.targetDir)
      : cwd;
    const resolvedTarget = includeProject
      ? validateAuditTargetDir(rawTarget, options?.homeDir)
      : null;

    const inventory = scanRig({
      projectRoot: resolvedTarget,
      includeProject,
      includeGlobal,
      homeDir: options?.homeDir,
      env,
    });
    const mcpTokensPerServer =
      typeof args.mcpTokensPerServer === 'number' && Number.isFinite(args.mcpTokensPerServer) && args.mcpTokensPerServer >= 0
        ? args.mcpTokensPerServer
        : undefined;
    // MCP & Pi NEVER consult process.env.RIGLINT_LANG / LC_ALL / LANG (design-v2 §1.3).
    let langOption: 'auto' | 'en' | 'zh-CN' = 'auto';
    if (args.lang !== undefined) {
      if (typeof args.lang !== 'string') {
        throw new Error('Invalid lang parameter: expected string ("auto", "en", "zh-CN", or "zh").');
      }
      langOption = normalizeLocaleOption(args.lang);
    }
    const rawReport = auditInventory(inventory, {
      lang: langOption,
      generatedAt: args.deterministic === true ? null : new Date().toISOString(),
      toolVersion,
      mcpTokensPerServer,
    });
    const report = redactReport(rawReport, getRedactOpts(inventory));
    return { inventory, report };
  }

  return {
    sandbox,
    toolVersion,
    tools: MCP_TOOL_DEFINITIONS,
    callTool(name: string, rawArgs?: Record<string, unknown>): McpToolResult {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        switch (name) {
          case 'riglint_audit': {
            const { report } = runAudit(args);
            return okJsonResult({
              schemaVersion: report.schemaVersion,
              toolVersion: report.toolVersion,
              redacted: report.redacted,
              locale: report.locale,
              mode: report.mode,
              summary: report.summary,
              score: report.score,
              contextTax: report.contextTax,
              findings: report.findings,
              collisions: report.collisions,
              driftMatrix: report.driftMatrix,
              dietPlan: report.dietPlan,
              scanMeta: report.scanMeta,
            });
          }

          case 'riglint_context_tax': {
            const { report } = runAudit(args);
            const taxFindings = report.findings.filter((f) => f.pillar === 'context-budget');
            return okJsonResult({
              redacted: report.redacted,
              locale: report.locale,
              score: report.score.pillars['context-budget'],
              contextTax: report.contextTax,
              findings: taxFindings,
              dietPlan: report.dietPlan,
            });
          }

          case 'riglint_skill_collisions': {
            const { report } = runAudit(args);
            const triggerFindings = report.findings.filter(
              (f) => f.pillar === 'trigger-clarity' || f.ruleId.startsWith('RL-DRF-'),
            );
            return okJsonResult({
              redacted: report.redacted,
              locale: report.locale,
              skills: report.summary.skills,
              uniqueSkills: report.summary.uniqueSkills,
              collisions: report.collisions,
              driftMatrix: report.driftMatrix,
              findings: triggerFindings,
            });
          }

          case 'riglint_export_report': {
            const outputPath = typeof args.outputPath === 'string' ? args.outputPath : '';
            const format = typeof args.format === 'string' ? args.format.toLowerCase() : '';
            const overwrite = args.overwrite === true;

            if (!sandbox.enabled) {
              throw new WriteSandboxError(
                'WRITE_DISABLED',
                'WRITE_DISABLED: Disk writes are disabled. Configure --output-dir or RIGLINT_OUTPUT_DIR to enable exports.',
              );
            }
            if (!['html', 'json', 'md', 'sarif'].includes(format)) {
              throw new Error(`Invalid format "${format}". Expected one of: html, json, md, sarif.`);
            }
            const { report } = runAudit(args);
            let content: string;
            if (format === 'html') {
              content = renderHtmlReport(report, {
                lang: report.locale,
                generatedAt: report.generatedAt,
                redact: false,
              });
            } else if (format === 'json') {
              content = `${JSON.stringify(report, null, 2)}\n`;
            } else if (format === 'md') {
              content = `${formatMarkdownReport(report, { lang: report.locale, redact: false })}\n`;
            } else {
              content = `${formatSarifReport(report, { lang: report.locale, redact: false })}\n`;
            }
            const result = sandbox.write(outputPath, content, { overwrite });
            return okJsonResult({
              ok: true,
              format,
              path: result.path,
              bytesWritten: result.bytesWritten,
              overwritten: result.overwritten,
              redacted: true,
            });
          }

          default:
            return errorResult(`Unknown tool: ${name}`);
        }
      } catch (err) {
        if (err instanceof WriteSandboxError) {
          return errorResult(`${err.code}: ${err.message}`);
        }
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
