import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FramingError,
  MAX_FRAME_BYTES,
  MAX_TOOL_RESPONSE_BYTES,
  StdioFrameDecoder,
  compactToolPayload,
  createRiglintMcpRuntime,
  encodeFrame,
  handleJsonRpcRequest,
  parseContentLengthHeader,
  validateAuditTargetDir,
} from '../src/mcp/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'riglint-mcp-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('MCP dual-framing stdio decoder', () => {
  it('decodes Content-Length with CRLFCRLF and LFLF and multi-byte UTF-8 split across chunks', () => {
    const decoder = new StdioFrameDecoder();
    const payload = { jsonrpc: '2.0', id: 1, method: 'ping', note: '中文技能触发检查🚀' };
    const encoded = encodeFrame(payload, 'content-length');

    // Split right in the middle of multi-byte UTF-8 characters
    const out: unknown[] = [];
    for (let i = 0; i < encoded.length; i += 3) {
      const frames = decoder.push(encoded.subarray(i, Math.min(encoded.length, i + 3)));
      for (const f of frames) {
        expect(f.mode).toBe('content-length');
        out.push(f.json);
      }
    }
    expect(out).toEqual([payload]);

    // Also test \n\n header terminator
    const body = Buffer.from(JSON.stringify({ id: 2, method: 'ping' }), 'utf8');
    const lfFrame = Buffer.concat([Buffer.from(`content-length: ${body.byteLength}\n\n`, 'ascii'), body]);
    const parsed = decoder.push(lfFrame);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].mode).toBe('content-length');
    expect(parsed[0].json).toEqual({ id: 2, method: 'ping' });
  });

  it('decodes NDJSON lines including multi-byte UTF-8', () => {
    const decoder = new StdioFrameDecoder();
    const msg = { jsonrpc: '2.0', id: 7, method: 'tools/list', label: '测试' };
    const buf = encodeFrame(msg, 'ndjson');
    const half = Math.floor(buf.length / 2);
    expect(decoder.push(buf.subarray(0, half))).toEqual([]);
    const frames = decoder.push(buf.subarray(half));
    expect(frames).toEqual([{ mode: 'ndjson', json: msg }]);
  });

  it('rejects negative, NaN, and oversized Content-Length headers', () => {
    expect(() => parseContentLengthHeader('Content-Length: -10')).toThrow(FramingError);
    expect(() => parseContentLengthHeader('Content-Length: abc')).toThrow(FramingError);
    expect(() => parseContentLengthHeader('Content-Length: NaN')).toThrow(FramingError);
    expect(() => parseContentLengthHeader(`Content-Length: ${MAX_FRAME_BYTES + 1}`)).toThrow(FramingError);
  });
});

describe('MCP compaction & security guards', () => {
  it('compacts oversized payloads under 18 KiB BEFORE JSON.stringify with valid JSON and truncated metadata', () => {
    const hugeFindings = Array.from({ length: 120 }, (_, i) => ({
      id: `id-${i}`,
      ruleId: 'RL-TAX-03',
      message: 'x'.repeat(280),
      suggestion: 'Trim duplicate instructions from always-loaded files.',
      ...(i === 0
        ? {
            aggregation: {
              total: 8,
              samples: ['references/a.md', 'references/b.md'],
              omitted: 6,
            },
          }
        : {}),
    }));
    const raw = {
      score: { total: 40, grade: 'D', lowerBound: true, incomplete: true },
      summary: {
        uniqueSkills: 2,
        uniqueSkillsLowerBound: true,
        uniqueSkillsIncomplete: true,
      },
      scanMeta: { scanTruncated: true },
      incompleteScan: true,
      scoreLowerBound: true,
      scoreIncomplete: true,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
      findings: hugeFindings,
      collisions: [],
      driftMatrix: [],
    };
    const compacted = compactToolPayload(raw, MAX_TOOL_RESPONSE_BYTES);
    expect(Buffer.byteLength(compacted, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);
    const parsed = JSON.parse(compacted) as {
      truncated: boolean;
      totalFindings: number;
      findings: Array<{ aggregation?: unknown }>;
      score: { lowerBound?: boolean; incomplete?: boolean };
      summary: { uniqueSkillsLowerBound?: boolean; uniqueSkillsIncomplete?: boolean };
      scanMeta: { scanTruncated: boolean };
      incompleteScan?: boolean;
      scoreLowerBound?: boolean;
      scoreIncomplete?: boolean;
      uniqueSkillsLowerBound?: boolean;
      uniqueSkillsIncomplete?: boolean;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.totalFindings).toBe(120);
    expect(parsed.findings.length).toBeLessThan(120);
    expect(parsed.incompleteScan).toBe(true);
    expect(parsed.scoreLowerBound).toBe(true);
    expect(parsed.scoreIncomplete).toBe(true);
    expect(parsed.uniqueSkillsLowerBound).toBe(true);
    expect(parsed.uniqueSkillsIncomplete).toBe(true);
    expect(parsed.score.lowerBound).toBe(true);
    expect(parsed.score.incomplete).toBe(true);
    expect(parsed.summary.uniqueSkillsLowerBound).toBe(true);
    expect(parsed.summary.uniqueSkillsIncomplete).toBe(true);
    expect(parsed.scanMeta.scanTruncated).toBe(true);
    expect(parsed.findings[0].aggregation).toEqual({
      total: 8,
      samples: ['references/a.md', 'references/b.md'],
      omitted: 6,
    });
  });

  it('preserves five flags and nested baseline flags in the final 18 KiB fallback', () => {
    const raw = {
      score: { total: 40, grade: 'D', lowerBound: true, incomplete: true },
      summary: {
        uniqueSkills: 2,
        uniqueSkillsLowerBound: true,
        uniqueSkillsIncomplete: true,
      },
      scanMeta: { scanTruncated: true },
      incompleteScan: true,
      scoreLowerBound: true,
      scoreIncomplete: true,
      uniqueSkillsLowerBound: true,
      uniqueSkillsIncomplete: true,
      findings: Array.from({ length: 20 }, (_, i) => ({
        id: `id-${i}`,
        message: 'x'.repeat(280),
      })),
      collisions: [],
      driftMatrix: [],
      unpreservedOversize: 'z'.repeat(20000),
    };
    const compacted = compactToolPayload(raw, MAX_TOOL_RESPONSE_BYTES);
    expect(Buffer.byteLength(compacted, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);
    const parsed = JSON.parse(compacted) as {
      truncated: boolean;
      note?: string;
      findings?: unknown;
      unpreservedOversize?: unknown;
      score: { lowerBound?: boolean; incomplete?: boolean };
      summary: { uniqueSkillsLowerBound?: boolean; uniqueSkillsIncomplete?: boolean };
      scanMeta: { scanTruncated: boolean };
      incompleteScan?: boolean;
      scoreLowerBound?: boolean;
      scoreIncomplete?: boolean;
      uniqueSkillsLowerBound?: boolean;
      uniqueSkillsIncomplete?: boolean;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.note).toContain('18 KiB');
    expect(parsed.findings).toBeUndefined();
    expect(parsed.unpreservedOversize).toBeUndefined();
    expect(parsed.incompleteScan).toBe(true);
    expect(parsed.scoreLowerBound).toBe(true);
    expect(parsed.scoreIncomplete).toBe(true);
    expect(parsed.uniqueSkillsLowerBound).toBe(true);
    expect(parsed.uniqueSkillsIncomplete).toBe(true);
    expect(parsed.score.lowerBound).toBe(true);
    expect(parsed.score.incomplete).toBe(true);
    expect(parsed.summary.uniqueSkillsLowerBound).toBe(true);
    expect(parsed.summary.uniqueSkillsIncomplete).toBe(true);
    expect(parsed.scanMeta.scanTruncated).toBe(true);
  });

  it('rejects sensitive root directories (/, ~/.ssh, ~/.aws)', () => {
    const fakeHome = '/tmp/fake-home-user';
    expect(() => validateAuditTargetDir('/', fakeHome)).toThrow();
    expect(() => validateAuditTargetDir(path.join(fakeHome, '.ssh'), fakeHome)).toThrow();
    expect(() => validateAuditTargetDir(path.join(fakeHome, '.ssh', 'config'), fakeHome)).toThrow();
    expect(() => validateAuditTargetDir(path.join(fakeHome, '.aws'), fakeHome)).toThrow();
  });

  it('exposes 5 annotated tools, fails closed on export without outputDir, and emits zero stdout', () => {
    const proj = makeTempDir('riglint-mcp-proj-');
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Clean Project\n\nUse `npm test`.\n', 'utf8');
    fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }), 'utf8');

    const runtime = createRiglintMcpRuntime({ outputDir: null, cwd: proj, homeDir: makeTempDir('riglint-home-') });
    expect(runtime.tools).toHaveLength(5);
    expect(runtime.tools.map((t) => t.name)).toEqual([
      'riglint_audit',
      'riglint_context_tax',
      'riglint_skill_collisions',
      'riglint_export_report',
      'riglint_runtime_trace',
    ]);
    for (const tool of runtime.tools) {
      expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
      expect(typeof tool.annotations.openWorldHint).toBe('boolean');
    }

    const disabledExport = runtime.callTool('riglint_export_report', {
      targetDir: proj,
      outputPath: 'report.html',
      format: 'html',
    });
    expect(disabledExport.isError).toBe(true);
    expect(disabledExport.content[0].text).toContain('WRITE_DISABLED');

    // Audit call via JSON-RPC handler
    const listResp = handleJsonRpcRequest(runtime, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((listResp?.result as { tools: unknown[] }).tools).toHaveLength(5);

    const auditResp = handleJsonRpcRequest(runtime, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'riglint_audit', arguments: { targetDir: proj, projectOnly: true, deterministic: true } },
    });
    const toolRes = auditResp?.result as { content: Array<{ text: string }>; isError?: boolean };
    expect(toolRes.isError).toBeFalsy();
    const body = JSON.parse(toolRes.content[0].text) as { redacted: boolean; score: { total: number } };
    expect(body.redacted).toBe(true);
    expect(body.score.total).toBe(100);
  });

  it('exports redacted report when outputDir is configured', () => {
    const proj = makeTempDir('riglint-mcp-proj2-');
    const outDir = makeTempDir('riglint-mcp-out-');
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Project\n\nKeep PRs focused.\n', 'utf8');

    const runtime = createRiglintMcpRuntime({ outputDir: outDir, cwd: proj, homeDir: makeTempDir('riglint-home2-') });
    const res = runtime.callTool('riglint_export_report', {
      targetDir: proj,
      projectOnly: true,
      outputPath: 'audit.html',
      format: 'html',
    });
    expect(res.isError).toBeFalsy();
    const written = path.join(outDir, 'audit.html');
    expect(fs.existsSync(written)).toBe(true);
    expect(fs.readFileSync(written, 'utf8')).toContain('Content-Security-Policy');
  });
});
