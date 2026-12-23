// Native Pi 1.10.0 extension for riglint (zero external runtime dependencies)

import * as path from 'node:path';
import { auditInventory } from '../analyze/index.js';
import { scanRig } from '../discover/index.js';
import { formatTerminalReport } from '../format/index.js';
import { formatTraceMarkdownReport } from '../format/trace-markdown.js';
import { createRiglintMcpRuntime } from '../mcp/index.js';
import { analyzeRuntimeTrace } from '../trace/analyze.js';
import { filterInventory } from '../trace/fingerprint.js';
import { readTraceFile } from '../trace/file.js';
import { redactTraceReport } from '../trace/redact.js';
import { TraceInputError } from '../types/runtime.js';
import { redactReport } from '../utils/index.js';
import type { PiCommandContext, PiExtensionAPI } from './types.js';

function emitCommandOutput(api: PiExtensionAPI, ctx: PiCommandContext | undefined, text: string): void {
  if (api.sendMessage) {
    api.sendMessage({ customType: 'riglint-report', content: text, display: true });
    return;
  }
  if (ctx?.ui?.notify) {
    ctx.ui.notify(text, 'info');
  }
}

function getOutputDirFromEnv(): string | null {
  const raw = process.env.RIGLINT_OUTPUT_DIR;
  if (!raw || raw.trim() === '') return null;
  return path.resolve(raw);
}

const TOOL_LABELS: Readonly<Record<string, { label: string; snippet: string }>> = Object.freeze({
  riglint_audit: {
    label: 'riglint Audit',
    snippet: 'Audit agent rig for Context Tax, collisions, contradictions, dead refs, and drift.',
  },
  riglint_context_tax: {
    label: 'riglint Context Tax',
    snippet: 'Measure cold-start instruction, skill metadata, and MCP token overhead.',
  },
  riglint_skill_collisions: {
    label: 'riglint Skill Collisions',
    snippet: 'Find overlapping EN/CJK skill trigger descriptions and cross-agent drift.',
  },
  riglint_export_report: {
    label: 'riglint Export Report',
    snippet: 'Export redacted HTML/JSON/MD/SARIF report into RIGLINT_OUTPUT_DIR.',
  },
  riglint_runtime_trace: {
    label: 'riglint Runtime Trace',
    snippet:
      'Audit an explicit Agent trace JSONL against the static baseline (read-only, redacted).',
  },
});

const TRACE_TOOL_NAME = 'riglint_runtime_trace';

function resolveTracePath(tracePath: string, ctx: PiCommandContext | undefined): string {
  if (path.isAbsolute(tracePath)) return tracePath;
  return path.resolve(ctx?.cwd ?? process.cwd(), tracePath);
}

function traceFileErrorResult(err: unknown): { isError: true; text: string } {
  if (err instanceof TraceInputError) {
    return { isError: true, text: `${err.code}: ${err.message}` };
  }
  return { isError: true, text: 'TRACE_UNREADABLE: Failed to read the trace file.' };
}

export function registerRiglintExtension(api: PiExtensionAPI): void {
  const runtime = createRiglintMcpRuntime({
    outputDir: getOutputDirFromEnv(),
  });

  for (const def of runtime.tools) {
    // The trace tool uses a Pi-specific { tracePath, targetDir? } schema (file
    // path, not inline traceText), so it is registered separately below.
    if (def.name === TRACE_TOOL_NAME) continue;
    const meta = TOOL_LABELS[def.name] ?? { label: def.name, snippet: def.description };
    api.registerTool({
      name: def.name,
      label: meta.label,
      description: def.description,
      promptSnippet: meta.snippet,
      parameters: def.inputSchema,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const effectiveParams =
          params && typeof params === 'object' ? { ...params } : {};
        if (effectiveParams.targetDir === undefined && ctx?.cwd) {
          effectiveParams.targetDir = ctx.cwd;
        }
        const res = runtime.callTool(def.name, effectiveParams);
        return {
          content: res.content,
          isError: res.isError,
          details: { tool: def.name, redacted: true },
        };
      },
    });
  }

  // Dedicated Pi trace tool: file-path based, bounded Node reads, then the same
  // MCP analysis/redaction/compaction pipeline (18 KiB, totals + compacted).
  const traceMeta = TOOL_LABELS[TRACE_TOOL_NAME];
  api.registerTool({
    name: TRACE_TOOL_NAME,
    label: traceMeta.label,
    description:
      'Read a local Agent runtime trace JSONL and analyze it against the static rig baseline. Read-only and redacted.',
    promptSnippet: traceMeta.snippet,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tracePath'],
      properties: {
        tracePath: { type: 'string', description: 'Path to the trace JSONL file.' },
        targetDir: { type: 'string', description: 'Project directory for the static baseline (defaults to cwd).' },
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const tracePathRaw =
        params && typeof params === 'object' && typeof (params as Record<string, unknown>).tracePath === 'string'
          ? ((params as Record<string, unknown>).tracePath as string)
          : '';
      if (tracePathRaw.trim() === '' || tracePathRaw === '-') {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'INVALID_ARGUMENTS: tracePath must be a JSONL file path; stdin ("-") is not supported.' }],
          details: { tool: TRACE_TOOL_NAME, redacted: true },
        };
      }
      const resolvedTracePath = resolveTracePath(tracePathRaw, ctx);

      let traceText: string;
      try {
        traceText = readTraceFile(resolvedTracePath).text;
      } catch (err) {
        const failure = traceFileErrorResult(err);
        return {
          isError: true,
          content: [{ type: 'text' as const, text: failure.text }],
          details: { tool: TRACE_TOOL_NAME, redacted: true },
        };
      }

      const targetDirRaw =
        params && typeof params === 'object' && typeof (params as Record<string, unknown>).targetDir === 'string'
          ? ((params as Record<string, unknown>).targetDir as string)
          : '';
      const targetDir =
        targetDirRaw !== ''
          ? resolveTracePath(targetDirRaw, ctx)
          : (ctx?.cwd ?? process.cwd());

      const res = runtime.callTool(TRACE_TOOL_NAME, { traceText, targetDir });
      return {
        content: res.content,
        isError: res.isError,
        details: { tool: TRACE_TOOL_NAME, redacted: true },
      };
    },
  });

  api.registerCommand('riglint', {
    description: 'Audit the current AI coding agent rig (score, Context Tax, top findings).',
    async handler(args, ctx) {
      const trimmed = args.trim();
      const targetDir = trimmed !== '' ? path.resolve(ctx?.cwd ?? process.cwd(), trimmed) : (ctx?.cwd ?? process.cwd());
      try {
        const inventory = scanRig({ projectRoot: targetDir, includeProject: true, includeGlobal: true });
        const report = redactReport(auditInventory(inventory), {
          homeDirs: inventory.homeDir ? [inventory.homeDir] : undefined,
        });
        const text = formatTerminalReport(report, { color: false, redact: false, showPlan: false });
        emitCommandOutput(api, ctx, text);
      } catch (err) {
        const msg = `riglint error: ${err instanceof Error ? err.message : String(err)}`;
        if (ctx?.ui?.notify) {
          ctx.ui.notify(msg, 'error');
        } else {
          emitCommandOutput(api, ctx, msg);
        }
      }
    },
  });

  api.registerCommand('riglint-plan', {
    description: 'Audit the current agent rig and print the ranked token-saving Diet Plan.',
    async handler(args, ctx) {
      const trimmed = args.trim();
      const targetDir = trimmed !== '' ? path.resolve(ctx?.cwd ?? process.cwd(), trimmed) : (ctx?.cwd ?? process.cwd());
      try {
        const inventory = scanRig({ projectRoot: targetDir, includeProject: true, includeGlobal: true });
        const report = redactReport(auditInventory(inventory), {
          homeDirs: inventory.homeDir ? [inventory.homeDir] : undefined,
        });
        const text = formatTerminalReport(report, { color: false, redact: false, showPlan: true });
        emitCommandOutput(api, ctx, text);
      } catch (err) {
        const msg = `riglint-plan error: ${err instanceof Error ? err.message : String(err)}`;
        if (ctx?.ui?.notify) {
          ctx.ui.notify(msg, 'error');
        } else {
          emitCommandOutput(api, ctx, msg);
        }
      }
    },
  });

  api.registerCommand('riglint-trace', {
    description: 'Analyze a runtime trace JSONL against the static baseline and print redacted Markdown.',
    async handler(args, ctx) {
      const raw = typeof args === 'string' ? args : '';
      if (/(?:^|\s)--no-redact(?:\s|$)/.test(raw)) {
        const msg = 'riglint-trace error: --no-redact is not supported; trace output is always redacted.';
        if (ctx?.ui?.notify) ctx.ui.notify(msg, 'error');
        else emitCommandOutput(api, ctx, msg);
        return;
      }
      const parts = raw.trim().split(/\s+/).filter((token) => token.length > 0);
      const tracePathArg = parts[0];
      if (!tracePathArg) {
        const msg = 'riglint-trace error: Usage: riglint-trace <trace.jsonl> [project-dir]';
        if (ctx?.ui?.notify) ctx.ui.notify(msg, 'error');
        else emitCommandOutput(api, ctx, msg);
        return;
      }
      if (tracePathArg === '-') {
        const msg = 'riglint-trace error: Trace path must be a JSONL file path; stdin ("-") is not supported.';
        if (ctx?.ui?.notify) ctx.ui.notify(msg, 'error');
        else emitCommandOutput(api, ctx, msg);
        return;
      }
      const tracePath = resolveTracePath(tracePathArg, ctx);
      const projectDir = parts[1]
        ? resolveTracePath(parts[1], ctx)
        : (ctx?.cwd ?? process.cwd());

      try {
        const { text: traceText } = readTraceFile(tracePath);
        const fullInventory = scanRig({
          projectRoot: projectDir,
          includeProject: true,
          includeGlobal: true,
        });
        const baselineInventory = filterInventory(fullInventory, {});
        const baseline = auditInventory(baselineInventory);
        const rawReport = analyzeRuntimeTrace({
          traceText,
          baseline,
          baselineInventory,
          fullInventory,
          locale: baseline.locale === 'zh-CN' ? 'zh-CN' : 'en',
        });
        const report = redactTraceReport(rawReport, {
          homeDirs: baselineInventory.homeDir ? [baselineInventory.homeDir] : undefined,
        });
        const markdown = formatTraceMarkdownReport(report);
        emitCommandOutput(api, ctx, markdown);
      } catch (err) {
        let msg: string;
        if (err instanceof TraceInputError) {
          msg = `riglint-trace error: ${err.code}: ${err.message}`;
        } else {
          msg = `riglint-trace error: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (ctx?.ui?.notify) {
          ctx.ui.notify(msg, 'error');
        } else {
          emitCommandOutput(api, ctx, msg);
        }
      }
    },
  });
}

export default registerRiglintExtension;
