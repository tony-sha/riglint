// Native Pi 1.10.0 extension for riglint (zero external runtime dependencies)

import * as path from 'node:path';
import { auditInventory } from '../analyze/index.js';
import { scanRig } from '../discover/index.js';
import { formatTerminalReport } from '../format/index.js';
import { createRiglintMcpRuntime } from '../mcp/index.js';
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
});

export function registerRiglintExtension(api: PiExtensionAPI): void {
  const runtime = createRiglintMcpRuntime({
    outputDir: getOutputDirFromEnv(),
  });

  for (const def of runtime.tools) {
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
}

export default registerRiglintExtension;
