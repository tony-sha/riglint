import type { RigInventory } from './inventory.js';
import type { CollisionPair, DriftMatrixRow, Finding, PillarId, RuleId, Severity } from './findings.js';
import type { ReportLocale } from './options.js';
import type { McpMeasurementSummary } from './measurements.js';

export interface ContextTaxBreakdown {
  globalInstructionsTokens: number;
  projectInstructionsTokens: number;
  skillMetadataTokens: number;       // deduplicated across identical symlinked skill dirs
  measuredStartupTokens: number;     // global + project + skillMetadata
  estimatedMcpTokens: number;        // enabled MCP servers * mcpTokensPerServer (tagged estimated)
  enabledMcpCount: number;
  disabledMcpCount: number;
  totalEstimatedStartupTokens: number; // measuredStartupTokens + estimatedMcpTokens
  conditionalTokens: number;
  onDemandSkillBodyTokens: number;
  pctOf128k: number;                 // rounded to 1 decimal
  pctOf200k: number;                 // rounded to 1 decimal
  estCostPer1000TurnsUncachedUsd: number; // at $3/MTok reference rate
  estCostPer1000TurnsCachedUsd: number;   // at $0.30/MTok reference rate
  mcpTokensPerServerAssumption: number;   // default 1800
  effectiveMcpTokens?: number;
  effectiveTotalStartupTokens?: number;
  mcpMeasurement?: McpMeasurementSummary;
}

export interface ScoreBreakdown {
  total: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  /** True when the scan hit a safety cap and the score is only a lower bound. */
  lowerBound?: boolean;
  /** Alias for lowerBound, indicating an incomplete scan. */
  incomplete?: boolean;
  pillars: Record<
    PillarId,
    {
      score: number;
      max: 25;
      deductions: number;
    }
  >;
  staticTotal?: number;
  staticGrade?: 'A' | 'B' | 'C' | 'D' | 'F';
}

export interface DietPlanItem {
  rank: number;
  ruleId: RuleId;
  title: string;
  action: string;
  startupTokensSaved: number;
  onDemandTokensSaved: number;
  severity: Severity;
  targetPaths: string[];
}

export interface RigLintReport {
  schemaVersion: '1.0';
  toolVersion: string;
  generatedAt: string | null;
  redacted: boolean;
  locale?: ReportLocale;
  mode: RigInventory['mode'];
  summary: {
    instructionFiles: number;
    skills: number;
    uniqueSkills: number;
    /** True when the scan hit a safety cap and uniqueSkills is only a lower bound. */
    uniqueSkillsLowerBound?: boolean;
    /** Alias for uniqueSkillsLowerBound, indicating an incomplete scan. */
    uniqueSkillsIncomplete?: boolean;
    mcpServers: number;
    enabledMcpServers: number;
    errors: number;
    warnings: number;
    infos: number;
  };
  score: ScoreBreakdown;
  contextTax: ContextTaxBreakdown;
  findings: Finding[];
  collisions: CollisionPair[];
  driftMatrix: DriftMatrixRow[];
  dietPlan: DietPlanItem[];
  scanMeta: {
    scanTruncated: boolean;
    skippedSymlinkEscapes: number;
    skippedTooLarge: string[];
  };
}
