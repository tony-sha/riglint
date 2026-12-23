// Pure browser-safe public API for riglint (zero node:* imports)

export * from './types/index.js';
export * from './utils/index.js';
export * from './i18n/index.js';
export * from './analyze/index.js';
export * from './presets/index.js';
export * from './render/index.js';
export * from './format/index.js';

// Runtime trace analysis (browser-safe core; file reading stays in ./node.js)
export { parseTraceText } from './trace/parse.js';
export {
  computeBaselineFingerprint,
  getBaselineManifest,
  filterInventory,
} from './trace/fingerprint.js';
export { analyzeParsedTrace, analyzeRuntimeTrace } from './trace/analyze.js';
export { redactTraceReport } from './trace/redact.js';
export { getRuntimeRuleI18n } from './i18n/runtime-rules.js';
export type { RuntimeRuleI18n } from './i18n/runtime-rules.js';
export { formatTraceTerminalReport } from './format/trace-terminal.js';
export { formatTraceMarkdownReport } from './format/trace-markdown.js';
export { formatTraceSarifReport } from './format/trace-sarif.js';
export { renderTraceHtmlReport } from './render/trace-html.js';
