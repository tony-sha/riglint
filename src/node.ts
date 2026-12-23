// Node.js public API for riglint (Node >= 20, zero runtime dependencies)

export * from './index.js';
export * from './adapters/index.js';
export { readTraceFile } from './trace/file.js';
export {
  scanRig,
  scanSkillDir,
  ALL_AGENT_IDS,
  IGNORED_DIR_PREFIXES,
  IGNORED_PROJECT_DIRS,
  PROJECT_MCP_CONFIGS,
  PROJECT_SKILL_ROOTS,
  MAX_MCP_JSON_BYTES,
  MAX_MCP_TOML_BYTES,
  MAX_PACKAGE_JSON_BYTES,
  MAX_PROJECT_DEPTH,
  MAX_PROJECT_FILES,
  MAX_SKILL_DEPTH,
  MAX_TEXT_FILE_BYTES,
  applyClaudeMcpjsonFlags,
  parseMcpConfigFile,
} from './discover/index.js';
export type {
  ScanRigOptions,
  ScanSkillDirOptions,
  McpParseResult,
  ParseMcpConfigFileParams,
} from './discover/index.js';
export {
  WriteSandbox,
  WriteSandboxError,
  DEFAULT_MAX_WRITE_BYTES,
  ALLOWED_WRITE_EXTENSIONS,
  createRiglintMcpRuntime,
  startMcpStdioServer,
  validateAuditTargetDir,
  compactToolPayload,
  MCP_TOOL_DEFINITIONS,
  MAX_TOOL_RESPONSE_BYTES,
} from './mcp/index.js';
export type {
  RiglintMcpRuntime,
  RiglintMcpRuntimeOptions,
  McpServerOptions,
  McpToolDefinition,
  McpToolResult,
  WriteResult,
} from './mcp/index.js';

import { auditInventory } from './analyze/index.js';
import { scanRig, type ScanRigOptions } from './discover/index.js';
import type { AuditOptions, RigInventory, RigLintReport } from './types/index.js';

export interface AuditRigOptions extends ScanRigOptions {
  audit?: AuditOptions;
}

export interface AuditRigResult {
  inventory: RigInventory;
  report: RigLintReport;
}

export function auditRig(options?: AuditRigOptions): AuditRigResult {
  const inventory = scanRig({
    projectRoot: options?.projectRoot,
    includeProject: options?.includeProject,
    includeGlobal: options?.includeGlobal,
    homeDir: options?.homeDir,
    env: options?.env,
  });
  const report = auditInventory(inventory, options?.audit);
  return { inventory, report };
}
