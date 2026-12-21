export interface AuditOptions {
  maxStartupTokensWarn?: number;
  maxStartupTokensError?: number;
  mcpTokensPerServer?: number;
  collisionWarnThreshold?: number;
  collisionErrorThreshold?: number;
  generatedAt?: string | null;
  toolVersion?: string;
}

export interface RedactOptions {
  homeDirs?: string[];
  username?: string;
}

export interface RenderHtmlOptions {
  theme?: 'light' | 'dark';
  title?: string;
  generatedAt?: string | null;
  redact?: boolean;
  homeDirs?: string[];
  username?: string;
}

export interface FormatOptions {
  color?: boolean;
  redact?: boolean;
  homeDirs?: string[];
  username?: string;
  verbose?: boolean;
  showPlan?: boolean;
  maxFindings?: number;
}
