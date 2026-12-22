// JSON-RPC 2.0 stdio MCP server for riglint (zero external runtime deps)

import type { Readable, Writable } from 'node:stream';
import {
  attachStdioTransport,
  logStderr,
  writeFrame,
  type FramingMode,
} from './stdio.js';
import {
  createRiglintMcpRuntime,
  type RiglintMcpRuntime,
  type RiglintMcpRuntimeOptions,
} from './tools.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpServerOptions extends RiglintMcpRuntimeOptions {
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
}

export function handleJsonRpcRequest(
  runtime: RiglintMcpRuntime,
  raw: unknown,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const req = raw as JsonRpcRequest;
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  const id = hasId ? (req.id ?? null) : null;

  if (typeof req.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request: missing method' },
    };
  }

  // Notifications carry no id and expect no response
  if (!hasId || req.method.startsWith('notifications/')) {
    return null;
  }

  const params = req.params && typeof req.params === 'object' ? req.params : {};

  switch (req.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : '2025-03-26';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'riglint',
            version: runtime.toolVersion,
          },
        },
      };
    }

    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };

    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: runtime.tools,
        },
      };

    case 'tools/call': {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs = params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};
      if (!toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: missing tool name' },
        };
      }
      const result = runtime.callTool(toolName, toolArgs);
      return {
        jsonrpc: '2.0',
        id,
        result,
      };
    }

    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } };

    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };

    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
  }
}

export async function startMcpStdioServer(options?: McpServerOptions): Promise<void> {
  const input = options?.input ?? process.stdin;
  const output = options?.output ?? process.stdout;
  const stderr = options?.stderr ?? process.stderr;
  const runtime = createRiglintMcpRuntime(options);

  logStderr(
    `Server started (version=${runtime.toolVersion}, writeSandbox=${runtime.sandbox.enabled ? 'enabled' : 'WRITE_DISABLED'})`,
    stderr,
  );

  await attachStdioTransport({
    input,
    output,
    stderr,
    onMessage: (frame) => {
      const response = handleJsonRpcRequest(runtime, frame.json);
      if (response !== null) {
        writeFrame(output, response, frame.mode);
      }
    },
    onError: (err, mode: FramingMode) => {
      writeFrame(
        output,
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: err.code, message: err.message },
        },
        mode,
      );
    },
  });
}
