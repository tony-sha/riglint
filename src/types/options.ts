import type { McpMeasurementRecord } from './measurements.js';

export type ReportLocale = 'en' | 'zh-CN';
export type LocaleOption = 'auto' | 'en' | 'zh-CN' | 'zh';

export interface AuditOptions {
  lang?: LocaleOption;
  maxStartupTokensWarn?: number;
  maxStartupTokensError?: number;
  mcpTokensPerServer?: number;
  collisionWarnThreshold?: number;
  collisionErrorThreshold?: number;
  generatedAt?: string | null;
  toolVersion?: string;
  mcpMeasurements?: McpMeasurementRecord[];
}

export interface RedactOptions {
  homeDirs?: string[];
  username?: string;
}

export interface RenderHtmlOptions {
  lang?: LocaleOption;
  theme?: 'light' | 'dark';
  title?: string;
  generatedAt?: string | null;
  redact?: boolean;
  homeDirs?: string[];
  username?: string;
}

export interface FormatOptions {
  lang?: LocaleOption;
  color?: boolean;
  redact?: boolean;
  homeDirs?: string[];
  username?: string;
  verbose?: boolean;
  showPlan?: boolean;
  maxFindings?: number;
}
