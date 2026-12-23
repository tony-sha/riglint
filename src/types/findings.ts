import type { AgentId, AssetScope } from './inventory.js';

export type RuleId =
  | 'RL-TAX-01'
  | 'RL-TAX-02'
  | 'RL-TAX-03'
  | 'RL-TAX-04'
  | 'RL-TAX-05'
  | 'RL-COL-01'
  | 'RL-COL-02'
  | 'RL-COL-03'
  | 'RL-CON-01'
  | 'RL-REF-01'
  | 'RL-REF-02'
  | 'RL-SKL-01'
  | 'RL-SKL-02'
  | 'RL-SKL-03'
  | 'RL-SKL-04'
  | 'RL-DRF-01'
  | 'RL-DRF-02'
  | 'RL-DRF-03';

export type Severity = 'error' | 'warn' | 'info';
export type PillarId = 'context-budget' | 'trigger-clarity' | 'rule-hygiene' | 'sync-structure';

export interface RuleMeta {
  readonly id: RuleId;
  readonly pillar: PillarId;
  readonly title: string;
  readonly defaultSeverity: Severity;
  readonly shortDescription: string;
  readonly remediationSummary: string;
}

export const RULE_METADATA: Readonly<Record<RuleId, RuleMeta>> = Object.freeze({
  'RL-TAX-01': Object.freeze({
    id: 'RL-TAX-01',
    pillar: 'context-budget',
    title: 'Cold-start context tax exceeds budget',
    defaultSeverity: 'warn',
    shortDescription:
      'Total estimated always-loaded startup tokens (instructions, deduplicated skill metadata, and enabled MCP tool schemas) exceed the configured budget threshold.',
    remediationSummary:
      'Trim always-loaded instructions, move detailed workflows into on-demand skills, shorten verbose skill descriptions, or disable unused MCP servers.',
  }),
  'RL-TAX-02': Object.freeze({
    id: 'RL-TAX-02',
    pillar: 'context-budget',
    title: 'Oversized instruction file',
    defaultSeverity: 'warn',
    shortDescription:
      'A single always-loaded instruction file consumes excessive tokens on every session start.',
    remediationSummary:
      'Split deep domain guidelines into conditional subdirectory instructions or on-demand SKILL.md references, keeping the root file concise.',
  }),
  'RL-TAX-03': Object.freeze({
    id: 'RL-TAX-03',
    pillar: 'context-budget',
    title: 'Duplicate instruction paragraph',
    defaultSeverity: 'warn',
    shortDescription:
      'Substantially identical paragraphs appear across multiple instruction files, wasting startup context tokens and risking drift.',
    remediationSummary:
      'Keep shared rules in a single canonical instruction file and remove redundant copies from secondary files.',
  }),
  'RL-TAX-04': Object.freeze({
    id: 'RL-TAX-04',
    pillar: 'context-budget',
    title: 'High enabled MCP tool overhead',
    defaultSeverity: 'warn',
    shortDescription:
      'Many enabled MCP servers add substantial estimated schema overhead to every session startup (note: clients using deferred/lazy loading incur lower cold-start tax).',
    remediationSummary:
      'Disable MCP servers that are rarely used in this workspace, or rely on lazy/deferred MCP tool loading if supported by your client.',
  }),
  'RL-TAX-05': Object.freeze({
    id: 'RL-TAX-05',
    pillar: 'context-budget',
    title: 'Oversized skill description',
    defaultSeverity: 'warn',
    shortDescription:
      'A skill frontmatter description exceeds recommended startup metadata length (>350 chars or >120 tokens).',
    remediationSummary:
      'Condense the description to crisp trigger keywords and scope boundaries, moving procedural details into the SKILL.md body.',
  }),
  'RL-COL-01': Object.freeze({
    id: 'RL-COL-01',
    pillar: 'trigger-clarity',
    title: 'Skill trigger description collision',
    defaultSeverity: 'warn',
    shortDescription:
      'Two distinct skills share high lexical, phrase, and intent overlap in their trigger descriptions, risking mis-routing.',
    remediationSummary:
      'Sharpen each skill description with distinct domain nouns and add explicit negative boundary cues ("do not use for ...") pointing to the sibling skill.',
  }),
  'RL-COL-02': Object.freeze({
    id: 'RL-COL-02',
    pillar: 'trigger-clarity',
    title: 'Vague skill trigger description',
    defaultSeverity: 'warn',
    shortDescription:
      'A skill description is too brief (<8 tokens) or uses generic catch-all boilerplate without concrete trigger terms.',
    remediationSummary:
      'Specify concrete task verbs, file/tool keywords, and scenarios that should trigger this skill.',
  }),
  'RL-COL-03': Object.freeze({
    id: 'RL-COL-03',
    pillar: 'trigger-clarity',
    title: 'Missing negative boundary cues',
    defaultSeverity: 'info',
    shortDescription:
      'A skill description does not state what requests are out of scope, increasing overlap risk as the skill library grows.',
    remediationSummary:
      'Add a short exclusion clause (e.g., "Do not use for ...") specifying adjacent tasks handled elsewhere.',
  }),
  'RL-CON-01': Object.freeze({
    id: 'RL-CON-01',
    pillar: 'rule-hygiene',
    title: 'Conflicting policy instructions',
    defaultSeverity: 'error',
    shortDescription:
      'Two rules in overlapping active scope issue contradictory directives for the same policy domain (e.g., package manager, test runner, commit autonomy, response language, or merge strategy).',
    remediationSummary:
      'Reconcile the conflicting directives so a single unambiguous policy applies within each active scope.',
  }),
  'RL-REF-01': Object.freeze({
    id: 'RL-REF-01',
    pillar: 'rule-hygiene',
    title: 'Dead file or directory reference',
    defaultSeverity: 'warn',
    shortDescription:
      'An instruction or skill file references a relative path that does not exist in the scanned project or skill directory.',
    remediationSummary:
      'Update the broken path to match the current layout or remove the stale reference.',
  }),
  'RL-REF-02': Object.freeze({
    id: 'RL-REF-02',
    pillar: 'rule-hygiene',
    title: 'Missing package.json script reference',
    defaultSeverity: 'warn',
    shortDescription:
      'An instruction or skill command invokes an npm/pnpm/yarn script that is not defined in the root package.json.',
    remediationSummary:
      'Fix the script name to match package.json scripts or add the missing script entry.',
  }),
  'RL-SKL-01': Object.freeze({
    id: 'RL-SKL-01',
    pillar: 'sync-structure',
    title: 'Invalid or missing SKILL.md frontmatter',
    defaultSeverity: 'error',
    shortDescription:
      'A SKILL.md file lacks valid YAML frontmatter or is missing required name/description fields.',
    remediationSummary:
      'Add well-formed YAML frontmatter delimited by --- containing non-empty name and description fields.',
  }),
  'RL-SKL-02': Object.freeze({
    id: 'RL-SKL-02',
    pillar: 'sync-structure',
    title: 'Monolithic SKILL.md body',
    defaultSeverity: 'warn',
    shortDescription:
      'A SKILL.md body is excessively large, inflating on-demand token consumption whenever the skill activates.',
    remediationSummary:
      'Move detailed tables, templates, or edge-case guides into references/ files loaded only when needed.',
  }),
  'RL-SKL-03': Object.freeze({
    id: 'RL-SKL-03',
    pillar: 'sync-structure',
    title: 'Unreferenced bundled skill file',
    defaultSeverity: 'info',
    shortDescription:
      'A non-meta file inside the skill directory is not referenced from SKILL.md, making it unlikely to be discovered on demand.',
    remediationSummary:
      'Link or mention the resource file in SKILL.md, or remove obsolete bundled files.',
  }),
  'RL-SKL-04': Object.freeze({
    id: 'RL-SKL-04',
    pillar: 'sync-structure',
    title: 'Skill directory name mismatch',
    defaultSeverity: 'info',
    shortDescription:
      'The skill folder name does not match the name declared in SKILL.md frontmatter.',
    remediationSummary:
      'Rename the directory or frontmatter name so both use the same canonical identifier.',
  }),
  'RL-DRF-01': Object.freeze({
    id: 'RL-DRF-01',
    pillar: 'sync-structure',
    title: 'Cross-agent skill content drift',
    defaultSeverity: 'warn',
    shortDescription:
      'Copies of the same skill across multiple agent directories within the same scope have diverged in file content.',
    remediationSummary:
      'Sync all copies from one canonical source directory or replace duplicate copies with symlinks.',
  }),
  'RL-DRF-02': Object.freeze({
    id: 'RL-DRF-02',
    pillar: 'sync-structure',
    title: 'Multiple active global skill roots',
    defaultSeverity: 'info',
    shortDescription:
      'Two or more global agent skill directories are simultaneously populated, increasing the risk of future drift.',
    remediationSummary:
      'Consolidate global skills into a single canonical directory and symlink other agent roots to it.',
  }),
  'RL-DRF-03': Object.freeze({
    id: 'RL-DRF-03',
    pillar: 'sync-structure',
    title: 'Duplicate or divergent MCP server config',
    defaultSeverity: 'warn',
    shortDescription:
      'The same MCP server name is declared in multiple configuration files, with overlapping or differing definitions.',
    remediationSummary:
      'Consolidate the server definition into one canonical config file or align configurations across agents.',
  }),
});

export interface FindingLocation {
  path: string;
  line?: number;
  endLine?: number;
}

export interface FindingAggregation {
  /** Total number of underlying occurrences represented by this finding. */
  total: number;
  /** Bounded, deterministically ordered representative items. */
  samples: string[];
  /** Number of items omitted from samples (total - samples.length). */
  omitted: number;
}

export interface Finding {
  id: string;                       // deterministic 12-char hex
  ruleId: RuleId;
  pillar: PillarId;
  severity: Severity;
  title: string;
  message: string;                  // capped <= 320 chars
  locations: FindingLocation[];
  evidence?: string;                // capped <= 240 chars, redacted on export
  suggestion: string;
  estimatedStartupTokensSaved: number;   // always >= 0
  estimatedOnDemandTokensSaved: number;  // always >= 0
  /** Present when multiple per-file results are summarized into one finding. */
  aggregation?: FindingAggregation;
}

export interface CollisionPair {
  skillA: string;
  skillB: string;
  score: number;
  sharedTerms: string[];
  sharedPhrases: string[];
  severity: 'warn' | 'error';
  suggestion: string;
}

export interface DriftMatrixRow {
  skillName: string;
  scope: AssetScope;
  status: 'synced' | 'drifted' | 'single-agent';
  agents: Partial<
    Record<
      AgentId,
      {
        status: 'synced' | 'drifted' | 'symlink';
        hashShort: string;
        bytes: number;
        path: string;
      }
    >
  >;
  differingFiles: string[];
}
