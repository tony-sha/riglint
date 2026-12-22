// Structural types for Pi 1.10.0 ExtensionAPI (zero external runtime dependencies)

export interface PiToolTextContent {
  type: 'text';
  text: string;
}

export interface PiToolExecutionResult {
  content: PiToolTextContent[];
  details?: Record<string, unknown>;
  isError?: boolean;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: PiCommandContext,
  ): Promise<PiToolExecutionResult>;
}

export interface PiCommandUi {
  notify?(message: string, level?: 'info' | 'warning' | 'error'): void;
}

export interface PiCommandContext {
  cwd?: string;
  ui?: PiCommandUi;
}

export interface PiCommandDefinition {
  description: string;
  handler(args: string, ctx?: PiCommandContext): Promise<void> | void;
}

export interface PiExtensionAPI {
  registerTool(tool: PiToolDefinition): void;
  registerCommand(name: string, command: PiCommandDefinition): void;
  sendMessage?(message: { customType: string; content: string; display?: boolean }): void;
}
