// Pure browser-safe ES2022 i18n module for riglint (zero node:* imports, zero process.env, zero Intl)

import { RULE_METADATA } from '../types/index.js';
import type {
  LocaleOption,
  McpMeasurementCoverage,
  McpMeasurementSource,
  PillarId,
  ReportLocale,
  RigInventory,
  RuleId,
  Severity,
} from '../types/index.js';

export type NormalizedLocaleOption = 'auto' | ReportLocale;

export function normalizeLocaleOption(input?: string): NormalizedLocaleOption {
  if (input === undefined) return 'auto';
  const normalized = input.trim().toLowerCase();
  if (normalized === '' || normalized === 'auto') return 'auto';
  if (normalized === 'en' || normalized === 'en-us' || normalized === 'en-gb') return 'en';
  if (
    normalized === 'zh' ||
    normalized === 'zh-cn' ||
    normalized === 'zh-hans' ||
    normalized === 'zh-tw' ||
    normalized === 'zh-hk'
  ) {
    return 'zh-CN';
  }
  throw new Error(
    `Invalid locale "${input}". Expected one of: auto, en, en-US, en-GB, zh, zh-CN, zh-Hans, zh-TW, zh-HK (Traditional Chinese falls back to Simplified zh-CN).`,
  );
}

const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const MD_LINK_URL_RE = /\]\([^)]*\)/g;
const RAW_URL_RE = /https?:\/\/\S+/gi;
const FRONTMATTER_KEY_RE = /^[a-zA-Z0-9_-]+:/gm;
const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;
const LATIN_LETTER_RE = /[A-Za-z]/g;

export function stripNonProseForLocaleDetection(text: string): string {
  return text
    .replace(FENCED_CODE_RE, ' ')
    .replace(INLINE_CODE_RE, ' ')
    .replace(MD_LINK_URL_RE, ']')
    .replace(RAW_URL_RE, ' ')
    .replace(FRONTMATTER_KEY_RE, ' ');
}

export interface LocaleDetectionStats {
  cjkChars: number;
  latinLetters: number;
  ratio: number;
  locale: ReportLocale;
}

export function detectLocaleStatsFromTexts(texts: readonly string[]): LocaleDetectionStats {
  let cjkChars = 0;
  let latinLetters = 0;
  for (const raw of texts) {
    if (!raw) continue;
    const cleaned = stripNonProseForLocaleDetection(raw);
    const cjkMatches = cleaned.match(CJK_CHAR_RE);
    if (cjkMatches) cjkChars += cjkMatches.length;
    const latinMatches = cleaned.match(LATIN_LETTER_RE);
    if (latinMatches) latinLetters += latinMatches.length;
  }
  const ratio = cjkChars / Math.max(1, cjkChars + latinLetters);
  const locale: ReportLocale =
    (cjkChars >= 4 && ratio >= 0.15) || (cjkChars >= 12 && ratio >= 0.08) ? 'zh-CN' : 'en';
  return { cjkChars, latinLetters, ratio, locale };
}

export function detectLocaleFromTexts(texts: readonly string[]): ReportLocale {
  return detectLocaleStatsFromTexts(texts).locale;
}

export function collectInventoryLocaleTexts(inventory: RigInventory): string[] {
  const texts: string[] = [];
  const projectInst = inventory.instructions.filter((i) => i.scope === 'project');
  const instList =
    projectInst.length > 0
      ? projectInst
      : inventory.mode === 'global-only'
        ? inventory.instructions
        : [];
  for (const inst of instList) {
    if (inst.content) texts.push(inst.content);
  }

  const seenSkills = new Set<string>();
  for (const skill of inventory.skills) {
    const key = skill.canonicalRealpathHash || `${skill.scope}:${skill.agent}:${skill.skillDirPath}`;
    if (seenSkills.has(key)) continue;
    seenSkills.add(key);
    if (skill.name) texts.push(skill.name);
    if (skill.description) texts.push(skill.description);
  }
  return texts;
}

export function detectInventoryLocale(inventory: RigInventory): ReportLocale {
  return detectLocaleFromTexts(collectInventoryLocaleTexts(inventory));
}

export function resolveReportLocale(
  option: LocaleOption | string | undefined,
  fallback: ReportLocale = 'en',
): ReportLocale {
  const normalized = normalizeLocaleOption(option);
  return normalized === 'auto' ? fallback : normalized;
}

export function resolveAuditLocale(
  inventory: RigInventory,
  option?: LocaleOption | string,
): ReportLocale {
  const normalized = normalizeLocaleOption(option);
  if (normalized !== 'auto') return normalized;
  return detectInventoryLocale(inventory);
}

// ── Pillar labels ──────────────────────────────────────────────────────────

const PILLAR_LABELS_EN: Readonly<Record<PillarId, string>> = Object.freeze({
  'context-budget': 'Context Budget',
  'trigger-clarity': 'Trigger Clarity',
  'rule-hygiene': 'Rule Hygiene',
  'sync-structure': 'Sync & Structure',
});

const PILLAR_LABELS_ZH: Readonly<Record<PillarId, string>> = Object.freeze({
  'context-budget': '上下文预算',
  'trigger-clarity': '触发清晰度',
  'rule-hygiene': '规则卫生',
  'sync-structure': '同步与结构',
});

const PILLAR_SHORT_EN: Readonly<Record<PillarId, string>> = Object.freeze({
  'context-budget': 'Context',
  'trigger-clarity': 'Triggers',
  'rule-hygiene': 'Hygiene',
  'sync-structure': 'Sync',
});

const PILLAR_SHORT_ZH: Readonly<Record<PillarId, string>> = Object.freeze({
  'context-budget': '预算',
  'trigger-clarity': '触发',
  'rule-hygiene': '规则',
  'sync-structure': '同步',
});

export function getPillarLabel(pillar: PillarId, locale: ReportLocale = 'en'): string {
  return locale === 'zh-CN' ? PILLAR_LABELS_ZH[pillar] : PILLAR_LABELS_EN[pillar];
}

export function getPillarShortLabel(pillar: PillarId, locale: ReportLocale = 'en'): string {
  return locale === 'zh-CN' ? PILLAR_SHORT_ZH[pillar] : PILLAR_SHORT_EN[pillar];
}

// ── Rule metadata localization (18 rules) ──────────────────────────────────

export interface RuleI18n {
  readonly title: string;
  readonly shortDescription: string;
  readonly remediationSummary: string;
}

const RULE_I18N_ZH: Readonly<Record<RuleId, RuleI18n>> = Object.freeze({
  'RL-TAX-01': Object.freeze({
    title: '冷启动上下文税超出预算',
    shortDescription:
      '常驻加载的启动 token 总量（指令文件、去重技能元数据与已启用 MCP 工具 Schema 估算值）超出配置的预算阈值。',
    remediationSummary:
      '精简常驻指令文件，将详细流程拆分到按需加载的技能中，缩短过长的技能描述，或禁用未使用的 MCP 服务。',
  }),
  'RL-TAX-02': Object.freeze({
    title: '指令文件体积过大',
    shortDescription: '单个常驻加载的指令文件在每次会话启动时消耗过多 token。',
    remediationSummary:
      '将细分领域规范拆分到条件加载的子目录指令或按需加载的 SKILL.md 参考文档中，保持根文件精简。',
  }),
  'RL-TAX-03': Object.freeze({
    title: '存在重复指令段落',
    shortDescription: '多个指令文件中出现了高度相同的段落，既浪费启动上下文 token，又易产生规则漂移。',
    remediationSummary: '将共享规则保留在唯一的权威指令文件中，删除其他文件中的重复副本。',
  }),
  'RL-TAX-04': Object.freeze({
    title: '已启用的 MCP 工具开销过高',
    shortDescription:
      '过多的已启用 MCP 服务会在每次会话启动时带来可观的 Schema 估算开销（注：支持延迟/按需加载的客户端冷启动开销更低）。',
    remediationSummary:
      '禁用当前工作区极少使用的 MCP 服务，或在客户端支持时开启 MCP 工具延迟加载。',
  }),
  'RL-TAX-05': Object.freeze({
    title: '技能描述过长',
    shortDescription: '技能 frontmatter 的 description 超出推荐启动元数据长度（>350 字符或 >120 token）。',
    remediationSummary: '将描述精炼为清晰的触发关键词与适用边界，把步骤细节移至 SKILL.md 正文。',
  }),
  'RL-COL-01': Object.freeze({
    title: '技能触发描述冲突',
    shortDescription: '两个不同技能在触发描述上存在高度词汇、短语及意图重叠，易导致误路由。',
    remediationSummary:
      '为每个技能补充更具区分度的领域名词，并添加显式排除边界（如“不适用于 …”），指向相邻技能。',
  }),
  'RL-COL-02': Object.freeze({
    title: '技能触发描述过于模糊',
    shortDescription: '技能描述过短（<8 token）或使用了缺乏具体触发词的泛化套话。',
    remediationSummary: '补充具体的任务动词、文件或工具关键词以及应当触发该技能的典型场景。',
  }),
  'RL-COL-03': Object.freeze({
    title: '缺少负向边界说明',
    shortDescription: '技能描述未说明不适用的请求范围，随技能库扩充会增加误触发风险。',
    remediationSummary: '添加简短的排除子句（如“不适用于 …”或“Do not use for …”），明确由其他技能处理的邻近任务。',
  }),
  'RL-CON-01': Object.freeze({
    title: '策略指令存在冲突',
    shortDescription:
      '重叠生效作用域内的两条规则对同一策略领域给出了矛盾指令（如包管理器、测试框架、提交策略、回复语言或合并策略）。',
    remediationSummary: '统一冲突的指令，确保每个生效作用域内只存在唯一且无歧义的策略。',
  }),
  'RL-REF-01': Object.freeze({
    title: '失效的文件或目录引用',
    shortDescription: '指令或技能文件引用了扫描项目或技能目录中不存在的相对路径。',
    remediationSummary: '更新失效路径以匹配当前目录结构，或删除过期引用。',
  }),
  'RL-REF-02': Object.freeze({
    title: '缺失 package.json 脚本引用',
    shortDescription: '指令或技能命令调用了根 package.json 中未定义的 npm/pnpm/yarn 脚本。',
    remediationSummary: '修正脚本名称以匹配 package.json，或补齐对应的脚本定义。',
  }),
  'RL-SKL-01': Object.freeze({
    title: 'SKILL.md frontmatter 缺失或无效',
    shortDescription: 'SKILL.md 缺少合法的 YAML frontmatter，或缺失必填的 name / description 字段。',
    remediationSummary: '添加以 --- 分隔的合法 YAML frontmatter，并提供非空的 name 与 description 字段。',
  }),
  'RL-SKL-02': Object.freeze({
    title: 'SKILL.md 正文过于臃肿',
    shortDescription: 'SKILL.md 正文体积过大，每次激活该技能时都会消耗大量按需 token。',
    remediationSummary: '将详细表格、模板或边界指南移至 references/ 目录，按需读取。',
  }),
  'RL-SKL-03': Object.freeze({
    title: '未被引用的技能附属文件',
    shortDescription: '技能目录中的非元数据文件未在 SKILL.md 中引用，按需加载时难以被发现。',
    remediationSummary: '在 SKILL.md 中链接或提及该资源文件，或移除废弃的附属文件。',
  }),
  'RL-SKL-04': Object.freeze({
    title: '技能目录名与 frontmatter 不一致',
    shortDescription: '技能文件夹名称与 SKILL.md frontmatter 中声明的 name 不一致。',
    remediationSummary: '重命名目录或 frontmatter 中的 name，使两者保持同一规范标识。',
  }),
  'RL-DRF-01': Object.freeze({
    title: '跨 Agent 技能内容漂移',
    shortDescription: '同一作用域下多个 Agent 目录中的同名技能副本文件内容已发生分叉。',
    remediationSummary: '从单一权威源目录同步所有副本，或将重复副本替换为符号链接。',
  }),
  'RL-DRF-02': Object.freeze({
    title: '存在多个活跃的全局技能目录',
    shortDescription: '同时存在两个或以上包含技能的全局 Agent 目录，增加了后续内容漂移风险。',
    remediationSummary: '将全局技能收敛到单一权威目录，并通过符号链接挂载到其他 Agent 根目录。',
  }),
  'RL-DRF-03': Object.freeze({
    title: 'MCP 服务配置重复或不一致',
    shortDescription: '同一 MCP 服务名在多个配置文件中重复声明，定义存在重叠或差异。',
    remediationSummary: '将该服务定义合并到单一权威配置文件中，或在各 Agent 间保持配置一致。',
  }),
});

export function getRuleI18n(ruleId: RuleId, locale: ReportLocale = 'en'): RuleI18n {
  if (locale === 'zh-CN') return RULE_I18N_ZH[ruleId];
  const meta = RULE_METADATA[ruleId];
  return {
    title: meta.title,
    shortDescription: meta.shortDescription,
    remediationSummary: meta.remediationSummary,
  };
}

// ── Policy domain labels & finding message helpers ─────────────────────────

export type PolicyDomainKey =
  | 'pkg-manager'
  | 'js-test-runner'
  | 'py-test-runner'
  | 'commit-autonomy'
  | 'response-language'
  | 'git-merge-strategy';

const POLICY_DOMAIN_EN: Readonly<Record<PolicyDomainKey, string>> = Object.freeze({
  'pkg-manager': 'package manager',
  'js-test-runner': 'JS/TS test runner',
  'py-test-runner': 'Python test runner',
  'commit-autonomy': 'commit autonomy',
  'response-language': 'response language',
  'git-merge-strategy': 'git merge strategy',
});

const POLICY_DOMAIN_ZH: Readonly<Record<PolicyDomainKey, string>> = Object.freeze({
  'pkg-manager': '包管理器',
  'js-test-runner': 'JS/TS 测试框架',
  'py-test-runner': 'Python 测试框架',
  'commit-autonomy': '提交策略',
  'response-language': '回复语言',
  'git-merge-strategy': 'Git 合并策略',
});

export function getPolicyDomainLabel(domain: PolicyDomainKey, locale: ReportLocale = 'en'): string {
  return locale === 'zh-CN' ? POLICY_DOMAIN_ZH[domain] : POLICY_DOMAIN_EN[domain];
}

export function getSeverityLabel(severity: Severity, locale: ReportLocale = 'en'): string {
  if (locale === 'zh-CN') {
    if (severity === 'error') return '错误';
    if (severity === 'warn') return '警告';
    return '提示';
  }
  return severity;
}

export function getScopeLabel(scope: 'global' | 'project', locale: ReportLocale = 'en'): string {
  if (locale === 'zh-CN') {
    return scope === 'global' ? '全局' : '项目';
  }
  return scope;
}

export function getDriftStatusLabel(
  status: 'synced' | 'drifted' | 'single-agent' | 'symlink',
  locale: ReportLocale = 'en',
): string {
  if (locale === 'zh-CN') {
    if (status === 'synced') return '已同步';
    if (status === 'drifted') return '已漂移';
    if (status === 'symlink') return '软链';
    return '单端';
  }
  return status;
}

// ── SVG chart labels ───────────────────────────────────────────────────────

const MCP_SOURCE_LABELS_EN: Readonly<Record<McpMeasurementSource, string>> = Object.freeze({
  measured: 'measured',
  static_no_measurement: 'no measurement',
  static_probe_failed: 'probe failed',
  static_unsupported_transport: 'unsupported transport',
  static_stale_config: 'stale config',
  static_stale_estimator: 'stale estimator',
  static_ambiguous_duplicate: 'ambiguous duplicate',
});

const MCP_SOURCE_LABELS_ZH: Readonly<Record<McpMeasurementSource, string>> = Object.freeze({
  measured: '已实测',
  static_no_measurement: '无实测',
  static_probe_failed: '探测失败',
  static_unsupported_transport: '不支持传输',
  static_stale_config: '配置已变更',
  static_stale_estimator: '估算器版本已变更',
  static_ambiguous_duplicate: '重复记录冲突',
});

export function getMcpSourceLabel(source: McpMeasurementSource, locale: ReportLocale = 'en'): string {
  return locale === 'zh-CN' ? MCP_SOURCE_LABELS_ZH[source] : MCP_SOURCE_LABELS_EN[source];
}

const MCP_COVERAGE_LABELS_EN: Readonly<Record<McpMeasurementCoverage, string>> = Object.freeze({
  complete: 'complete',
  partial: 'partial',
  none: 'none',
});

const MCP_COVERAGE_LABELS_ZH: Readonly<Record<McpMeasurementCoverage, string>> = Object.freeze({
  complete: '完整',
  partial: '部分',
  none: '无',
});

export function getMcpCoverageLabel(coverage: McpMeasurementCoverage, locale: ReportLocale = 'en'): string {
  return locale === 'zh-CN' ? MCP_COVERAGE_LABELS_ZH[coverage] : MCP_COVERAGE_LABELS_EN[coverage];
}

export interface ChartLabels {
  scoreHeading: string;
  pillarBreakdownHeading: string;
  scoreTitle: (total: number, grade: string) => string;
  gradePill: (grade: string) => string;
  scoreTitleIncomplete: (total: number, grade: string) => string;
  gradePillIncomplete: (grade: string) => string;
  taxHeading: string;
  taxTitle: (totalStr: string, pct128Str: string, pct200Str: string) => string;
  taxEffectiveTitle: (totalStr: string, pct128Str: string, pct200Str: string) => string;
  taxTotalSummary: (totalStr: string, measuredStr: string) => string;
  taxEffectiveTotalSummary: (totalStr: string, measuredMcpStr: string, staticStr: string) => string;
  taxEmpty: string;
  taxZoomedSuffix: (compact: string) => string;
  taxGlobalLegend: (tokStr: string) => string;
  taxProjectLegend: (tokStr: string) => string;
  taxSkillLegend: (tokStr: string) => string;
  taxMcpLegend: (enabled: number, disabled: number, tokStr: string) => string;
  taxMcpMeasuredLegend: (tokStr: string) => string;
  taxMcpEstimatedLegend: (estimatedServers: number, tokStr: string) => string;
  collisionsHeading: string;
  collisionsZeroTitle: string;
  collisionsZeroSub: string;
  collisionsTitle: (count: number) => string;
  collisionsSubtitle: (shown: number, total: number) => string;
  collisionsSharedPrefix: (terms: string) => string;
  collisionsSharedFallback: string;
  collisionsMoreFooter: (total: number) => string;
  sevError: string;
  sevWarn: string;
}

const CHART_LABELS_EN: ChartLabels = Object.freeze<ChartLabels>({
  scoreHeading: 'RIG HEALTH SCORE',
  pillarBreakdownHeading: 'PILLAR BREAKDOWN (25 PTS EACH)',
  scoreTitle: (total, grade) => `Rig Health Score: ${total} out of 100 (Grade ${grade})`,
  gradePill: (grade) => `GRADE ${grade}`,
  scoreTitleIncomplete: (total, grade) =>
    `Rig Health Score: ${total} out of 100 (Grade ${grade}, incomplete scan — lower bound)`,
  gradePillIncomplete: (grade) => `GRADE ${grade} · INCOMPLETE`,
  taxHeading: 'COLD-START CONTEXT TAX BREAKDOWN',
  taxTitle: (totalStr, pct128Str, pct200Str) =>
    `Cold-Start Context Tax: ${totalStr} estimated startup tokens (${pct128Str} of 128k, ${pct200Str} of 200k)`,
  taxEffectiveTitle: (totalStr, pct128Str, pct200Str) =>
    `Cold-Start Context Tax: ${totalStr} effective startup tokens (${pct128Str} of 128k, ${pct200Str} of 200k)`,
  taxTotalSummary: (totalStr, measuredStr) => `${totalStr} tok total (${measuredStr} measured)`,
  taxEffectiveTotalSummary: (totalStr, measuredMcpStr, staticStr) =>
    `${totalStr} tok effective (MCP measured ${measuredMcpStr}; static ${staticStr})`,
  taxEmpty: '0 startup tokens detected',
  taxZoomedSuffix: (compact) => `${compact} (zoomed scale)`,
  taxGlobalLegend: (tokStr) => `Global Instructions (measured): ${tokStr} tok`,
  taxProjectLegend: (tokStr) => `Project Instructions (measured): ${tokStr} tok`,
  taxSkillLegend: (tokStr) => `Skill Metadata (measured): ${tokStr} tok`,
  taxMcpLegend: (enabled, disabled, tokStr) =>
    `MCP Schemas (est., ${enabled} on / ${disabled} off): ${tokStr} tok`,
  taxMcpMeasuredLegend: (tokStr) => `MCP Schemas (measured): ${tokStr} tok`,
  taxMcpEstimatedLegend: (estimatedServers, tokStr) =>
    `MCP Schemas (est. unmeasured, ${estimatedServers}): ${tokStr} tok`,
  collisionsHeading: 'TOP SKILL TRIGGER COLLISIONS',
  collisionsZeroTitle: 'Zero Trigger Collisions Detected',
  collisionsZeroSub: 'All analyzed skill trigger descriptions maintain clear routing separation.',
  collisionsTitle: (count) => `Top Skill Trigger Collisions (${count} pair${count === 1 ? '' : 's'})`,
  collisionsSubtitle: (shown, total) => `${shown} shown of ${total} pair${total === 1 ? '' : 's'}`,
  collisionsSharedPrefix: (terms) => `Shared: ${terms}`,
  collisionsSharedFallback: 'Shared trigger overlap detected',
  collisionsMoreFooter: (total) =>
    `Showing top 10 highest-overlap pairs of ${total} total detected collisions.`,
  sevError: 'ERROR',
  sevWarn: 'WARN',
});

const CHART_LABELS_ZH: ChartLabels = Object.freeze<ChartLabels>({
  scoreHeading: '健康度总分',
  pillarBreakdownHeading: '四大维度得分（每项 25 分）',
  scoreTitle: (total, grade) => `配置健康度：${total} / 100（等级 ${grade}）`,
  gradePill: (grade) => `等级 ${grade}`,
  scoreTitleIncomplete: (total, grade) =>
    `配置健康度：${total} / 100（等级 ${grade}，不完整扫描 · 下界）`,
  gradePillIncomplete: (grade) => `等级 ${grade} · 不完整`,
  taxHeading: '冷启动上下文税构成',
  taxTitle: (totalStr, pct128Str, pct200Str) =>
    `冷启动上下文税：${totalStr} 估算启动 tokens（占 128k 的 ${pct128Str}，占 200k 的 ${pct200Str}）`,
  taxEffectiveTitle: (totalStr, pct128Str, pct200Str) =>
    `冷启动上下文税：${totalStr} 生效启动 tokens（占 128k 的 ${pct128Str}，占 200k 的 ${pct200Str}）`,
  taxTotalSummary: (totalStr, measuredStr) => `共 ${totalStr} tok（实测 ${measuredStr}）`,
  taxEffectiveTotalSummary: (totalStr, measuredMcpStr, staticStr) =>
    `生效共 ${totalStr} tok（MCP 实测 ${measuredMcpStr}；静态 ${staticStr}）`,
  taxEmpty: '未检测到启动 token',
  taxZoomedSuffix: (compact) => `${compact}（放大刻度）`,
  taxGlobalLegend: (tokStr) => `全局指令（实测）：${tokStr} tok`,
  taxProjectLegend: (tokStr) => `项目指令（实测）：${tokStr} tok`,
  taxSkillLegend: (tokStr) => `技能元数据（实测）：${tokStr} tok`,
  taxMcpLegend: (enabled, disabled, tokStr) => `MCP Schema（估算 ${enabled}启/${disabled}禁）：${tokStr} tok`,
  taxMcpMeasuredLegend: (tokStr) => `MCP Schema（实测）：${tokStr} tok`,
  taxMcpEstimatedLegend: (estimatedServers, tokStr) => `MCP Schema（未测估算 ${estimatedServers} 个）：${tokStr} tok`,
  collisionsHeading: '技能触发冲突排行',
  collisionsZeroTitle: '未检测到技能触发冲突',
  collisionsZeroSub: '所有已分析技能的触发描述均保持清晰的路由边界。',
  collisionsTitle: (count) => `技能触发冲突（共 ${count} 对）`,
  collisionsSubtitle: (shown, total) => `展示前 ${shown} / 共 ${total} 对`,
  collisionsSharedPrefix: (terms) => `共享词：${terms}`,
  collisionsSharedFallback: '检测到触发词重叠',
  collisionsMoreFooter: (total) => `仅展示重叠度最高的前 10 对（共 ${total} 对冲突）。`,
  sevError: '错误',
  sevWarn: '警告',
});

export function getChartLabels(locale: ReportLocale = 'en'): ChartLabels {
  return locale === 'zh-CN' ? CHART_LABELS_ZH : CHART_LABELS_EN;
}

// ── HTML report SSR & JS UI labels ─────────────────────────────────────────

export interface HtmlUiLabels {
  copyPlan: string;
  copiedPlan: string;
  themeDark: string;
  themeLight: string;
  findingsCountTemplate: string;
  planHeader: string;
  startupTaxPrefix: string;
  actionPrefix: string;
  savingsPrefix: string;
  targetsPrefix: string;
  noFixesText: string;
  startupLabel: string;
  onDemandLabel: string;
  tokensLabel: string;
  gradeWord: string;
}

export interface HtmlReportLabels {
  defaultTitle: string;
  brand: string;
  modePrefix: string;
  privacyRedacted: string;
  privacyRedactedTitle: string;
  privacyUnredacted: string;
  privacyUnredactedTitle: string;
  copyPanelTitle: string;
  close: string;
  copyTextareaAria: string;
  kpiAria: string;
  kpiScoreLabel: string;
  kpiScoreSub: (grade: string, e: number, w: number, i: number) => string;
  kpiScoreSubIncomplete: (grade: string, e: number, w: number, i: number) => string;
  kpiScoreStatic: (staticTotal: number, staticGrade: string) => string;
  kpiTaxLabel: string;
  kpiTaxSub: (pct200: string, cost: string) => string;
  kpiTaxSubMeasured: (
    pct200: string,
    cost: string,
    coverage: string,
    measured: number,
    enabled: number,
    staticTotal: string,
  ) => string;
  kpiCollisionsLabel: string;
  kpiCollisionsSub: (errs: number, warns: number, uniqueSkills: number) => string;
  kpiCollisionsSubIncomplete: (errs: number, warns: number, uniqueSkills: number) => string;
  aggregateDetailsSummary: (total: number, shown: number) => string;
  aggregateOmitted: (n: number) => string;
  kpiReclaimLabel: string;
  kpiReclaimSub: (onDemandStr: string) => string;
  chartsAria: string;
  driftHeading: string;
  driftEmptyChip: string;
  driftEmptyNote: string;
  driftSummaryChip: (rows: number, drifted: number) => string;
  driftColSkill: string;
  driftColScope: string;
  driftColStatus: string;
  driftColDiff: string;
  planHeading: string;
  planEmptyChip: string;
  planEmptyNote: string;
  planSummaryChip: (count: number) => string;
  planSavingsStartup: (tok: string) => string;
  planSavingsOnDemand: (tok: string) => string;
  planTokUnit: string;
  findingsHeading: string;
  findingsFilterAria: string;
  severityFilterAria: string;
  pillarFilterAria: string;
  filterAll: string;
  filterError: (n: number) => string;
  filterWarn: (n: number) => string;
  filterInfo: (n: number) => string;
  filterAllPillars: string;
  searchPlaceholder: string;
  searchAria: string;
  findingsClean: string;
  findingsNoMatch: string;
  fixPrefix: string;
  findingSavingsStartup: (tok: string) => string;
  findingSavingsOnDemand: (tok: string) => string;
  footerLeft: (version: string) => string;
  footerSummary: (inst: number, skills: number, mcp: number) => string;
  scanTruncated: string;
  scanSymlinks: (n: number) => string;
  scanTooLarge: (n: number) => string;
  ui: HtmlUiLabels;
}

const HTML_LABELS_EN: HtmlReportLabels = Object.freeze<HtmlReportLabels>({
  defaultTitle: 'riglint Audit Report',
  brand: 'riglint · static agent rig auditor',
  modePrefix: 'mode:',
  privacyRedacted: 'Privacy: Redacted',
  privacyRedactedTitle: 'Home paths and credential patterns redacted',
  privacyUnredacted: 'Privacy: Unredacted',
  privacyUnredactedTitle: 'Redaction disabled',
  copyPanelTitle: 'Fix Plan (select and copy)',
  close: 'Close',
  copyTextareaAria: 'Fix plan text',
  kpiAria: 'Key metrics',
  kpiScoreLabel: 'Health Score',
  kpiScoreSub: (grade, e, w, i) => `Grade ${grade} · ${e}E / ${w}W / ${i}I`,
  kpiScoreSubIncomplete: (grade, e, w, i) =>
    `Grade ${grade} · incomplete scan · lower bound · ${e}E / ${w}W / ${i}I`,
  kpiScoreStatic: (staticTotal, staticGrade) => `static ${staticTotal}/${staticGrade}`,
  kpiTaxLabel: 'Startup Context Tax',
  kpiTaxSub: (pct200, cost) => `${pct200}% of 200k · ${cost}/1k turns uncached`,
  kpiTaxSubMeasured: (pct200, cost, coverage, measured, enabled, staticTotal) =>
    `${pct200}% of 200k · ${cost}/1k turns uncached · coverage ${coverage} (${measured}/${enabled} measured) · static ${staticTotal} tok`,
  kpiCollisionsLabel: 'Trigger Collisions',
  kpiCollisionsSub: (errs, warns, uniqueSkills) =>
    `${errs} error · ${warns} warn · ${uniqueSkills} unique skills`,
  kpiCollisionsSubIncomplete: (errs, warns, uniqueSkills) =>
    `${errs} error · ${warns} warn · ${uniqueSkills} unique skills (lower bound; incomplete scan)`,
  aggregateDetailsSummary: (total, shown) =>
    `Show ${shown} of ${total} representative files`,
  aggregateOmitted: (n) => `+${n} more omitted`,
  kpiReclaimLabel: 'Reclaimable Tokens / Turn',
  kpiReclaimSub: (onDemandStr) => `+${onDemandStr} on-demand skill tokens`,
  chartsAria: 'Diagnostic charts',
  driftHeading: 'Cross-Agent Sync Drift Matrix',
  driftEmptyChip: '0 skills tracked',
  driftEmptyNote: 'No multi-agent or single-agent skill records were present in this audit.',
  driftSummaryChip: (rows, drifted) => `${rows} skills · ${drifted} drifted`,
  driftColSkill: 'Skill',
  driftColScope: 'Scope',
  driftColStatus: 'Status',
  driftColDiff: 'Differing Files',
  planHeading: 'Ranked Diet Plan',
  planEmptyChip: '0 actions',
  planEmptyNote: 'No prioritized optimization actions needed for this rig.',
  planSummaryChip: (count) => `${count} prioritized action${count === 1 ? '' : 's'}`,
  planSavingsStartup: (tok) => `-${tok} startup`,
  planSavingsOnDemand: (tok) => `-${tok} on-demand`,
  planTokUnit: 'tok',
  findingsHeading: 'Findings Ledger',
  findingsFilterAria: 'Filter findings',
  severityFilterAria: 'Severity filter',
  pillarFilterAria: 'Pillar filter',
  filterAll: 'All',
  filterError: (n) => `Error (${n})`,
  filterWarn: (n) => `Warn (${n})`,
  filterInfo: (n) => `Info (${n})`,
  filterAllPillars: 'All Pillars',
  searchPlaceholder: 'Search rules, paths, evidence...',
  searchAria: 'Search findings',
  findingsClean: 'No findings detected. Clean rig!',
  findingsNoMatch: 'No findings match the active filters.',
  fixPrefix: 'Fix:',
  findingSavingsStartup: (tok) => `-${tok} startup tok`,
  findingSavingsOnDemand: (tok) => `-${tok} on-demand tok`,
  footerLeft: (version) =>
    `Generated by riglint v${version} (100% local, zero-dependency static analysis)`,
  footerSummary: (inst, skills, mcp) =>
    `${inst} instructions · ${skills} skills · ${mcp} MCP servers`,
  scanTruncated: 'incomplete scan: scan truncated at cap — score and unique skills are lower bounds',
  scanSymlinks: (n) => `${n} symlink escape(s) skipped`,
  scanTooLarge: (n) => `${n} oversized file(s) skipped`,
  ui: Object.freeze({
    copyPlan: 'Copy Fix Plan',
    copiedPlan: 'Copied Fix Plan',
    themeDark: 'Obsidian Dark',
    themeLight: 'Paper Light',
    findingsCountTemplate: '{visible} of {total} findings',
    planHeader: 'riglint Fix Plan',
    startupTaxPrefix: 'Startup Context Tax: ',
    actionPrefix: 'Action: ',
    savingsPrefix: 'Savings: ',
    targetsPrefix: 'Targets: ',
    noFixesText: 'No prioritized fixes required.',
    startupLabel: 'startup',
    onDemandLabel: 'on-demand',
    tokensLabel: 'tokens',
    gradeWord: 'Grade',
  }),
});

const HTML_LABELS_ZH: HtmlReportLabels = Object.freeze<HtmlReportLabels>({
  defaultTitle: 'riglint 配置审计报告',
  brand: 'riglint · 静态 Agent 配置审计工具',
  modePrefix: '模式：',
  privacyRedacted: '隐私：已脱敏',
  privacyRedactedTitle: '已对主目录路径与敏感凭据进行脱敏处理',
  privacyUnredacted: '隐私：未脱敏',
  privacyUnredactedTitle: '脱敏已禁用',
  copyPanelTitle: '修复计划（选择并复制）',
  close: '关闭',
  copyTextareaAria: '修复计划文本',
  kpiAria: '核心指标',
  kpiScoreLabel: '健康度总分',
  kpiScoreSub: (grade, e, w, i) => `等级 ${grade} · ${e} 错误 / ${w} 警告 / ${i} 提示`,
  kpiScoreSubIncomplete: (grade, e, w, i) =>
    `等级 ${grade} · 不完整扫描 · 下界 · ${e} 错误 / ${w} 警告 / ${i} 提示`,
  kpiScoreStatic: (staticTotal, staticGrade) => `静态 ${staticTotal}/${staticGrade}`,
  kpiTaxLabel: '冷启动上下文税',
  kpiTaxSub: (pct200, cost) => `占 200k 的 ${pct200}% · 每千轮未缓存约 ${cost}`,
  kpiTaxSubMeasured: (pct200, cost, coverage, measured, enabled, staticTotal) =>
    `占 200k 的 ${pct200}% · 每千轮未缓存约 ${cost} · 覆盖率 ${coverage}（${measured}/${enabled} 已实测）· 静态 ${staticTotal} tok`,
  kpiCollisionsLabel: '触发冲突数',
  kpiCollisionsSub: (errs, warns, uniqueSkills) =>
    `${errs} 错误 · ${warns} 警告 · ${uniqueSkills} 个独立技能`,
  kpiCollisionsSubIncomplete: (errs, warns, uniqueSkills) =>
    `${errs} 错误 · ${warns} 警告 · ${uniqueSkills} 个独立技能（下界；不完整扫描）`,
  aggregateDetailsSummary: (total, shown) =>
    `查看 ${total} 个文件中的 ${shown} 个代表项`,
  aggregateOmitted: (n) => `另有 ${n} 个未展示`,
  kpiReclaimLabel: '每轮可回收 Token',
  kpiReclaimSub: (onDemandStr) => `+${onDemandStr} 按需技能 token`,
  chartsAria: '诊断图表',
  driftHeading: '跨 Agent 同步漂移矩阵',
  driftEmptyChip: '0 个技能',
  driftEmptyNote: '本次审计未包含多 Agent 或单 Agent 技能记录。',
  driftSummaryChip: (rows, drifted) => `${rows} 个技能 · ${drifted} 个已漂移`,
  driftColSkill: '技能',
  driftColScope: '作用域',
  driftColStatus: '状态',
  driftColDiff: '差异文件',
  planHeading: '优先级瘦身计划',
  planEmptyChip: '0 项操作',
  planEmptyNote: '当前配置无需高优先级优化。',
  planSummaryChip: (count) => `共 ${count} 项优先优化`,
  planSavingsStartup: (tok) => `-${tok} 启动`,
  planSavingsOnDemand: (tok) => `-${tok} 按需`,
  planTokUnit: 'tok',
  findingsHeading: '问题清单',
  findingsFilterAria: '筛选问题',
  severityFilterAria: '按严重程度筛选',
  pillarFilterAria: '按维度筛选',
  filterAll: '全部',
  filterError: (n) => `错误 (${n})`,
  filterWarn: (n) => `警告 (${n})`,
  filterInfo: (n) => `提示 (${n})`,
  filterAllPillars: '全部维度',
  searchPlaceholder: '搜索规则、路径或证据…',
  searchAria: '搜索问题',
  findingsClean: '未发现问题，配置很干净！',
  findingsNoMatch: '没有符合当前筛选条件的问题。',
  fixPrefix: '修复建议：',
  findingSavingsStartup: (tok) => `-${tok} 启动 tok`,
  findingSavingsOnDemand: (tok) => `-${tok} 按需 tok`,
  footerLeft: (version) => `由 riglint v${version} 生成（100% 本地、零依赖静态分析）`,
  footerSummary: (inst, skills, mcp) => `${inst} 个指令文件 · ${skills} 个技能 · ${mcp} 个 MCP 服务`,
  scanTruncated: '不完整扫描：扫描达到上限已截断——评分与独立技能数为下界',
  scanSymlinks: (n) => `跳过 ${n} 个越界符号链接`,
  scanTooLarge: (n) => `跳过 ${n} 个超大文件`,
  ui: Object.freeze({
    copyPlan: '复制修复计划',
    copiedPlan: '已复制修复计划',
    themeDark: '深色模式',
    themeLight: '浅色模式',
    findingsCountTemplate: '{visible} / {total} 项发现',
    planHeader: 'riglint 修复计划',
    startupTaxPrefix: '启动上下文税：',
    actionPrefix: '操作：',
    savingsPrefix: '预计节省：',
    targetsPrefix: '目标文件：',
    noFixesText: '无需高优先级修复。',
    startupLabel: '启动',
    onDemandLabel: '按需',
    tokensLabel: 'tokens',
    gradeWord: '等级',
  }),
});

export function getHtmlLabels(locale: ReportLocale = 'en'): HtmlReportLabels {
  return locale === 'zh-CN' ? HTML_LABELS_ZH : HTML_LABELS_EN;
}

// ── Terminal formatter labels ──────────────────────────────────────────────

export interface TerminalLabels {
  mode: string;
  privacy: string;
  redacted: string;
  unredacted: string;
  healthScore: string;
  pillars: string;
  contextTax: string;
  staticBaseline: (total: number, grade: string) => string;
  mcpSourceSummary: (
    measured: number,
    enabled: number,
    estimated: number,
    failed: number,
    unsupported: number,
    staticMcp: string,
    delta: string,
  ) => string;
  mcpSourcesHeading: string;
  mcpServerLine: (serverRef: string, path: string, sourceLabel: string, detail: string) => string;
  mcpServerDetail: (measuredStr: string, staticStr: string, effectiveStr: string) => string;
  estLabel: (on: number, off: number) => string;
  turnsSuffix: string;
  inventory: string;
  inventoryLine: (
    inst: number,
    skills: number,
    unique: number,
    mcp: number,
    enabled: number,
    uniqueLowerBound?: boolean,
  ) => string;
  incompleteScanLowerBound: string;
  summary: string;
  summaryLine: (e: number, w: number, i: number, col: number) => string;
  topPlanTitle: string;
  savingsStartup: (tok: string) => string;
  savingsOnDemand: (tok: string) => string;
  findingsTitle: (n: number) => string;
  cleanRig: string;
  evidencePrefix: string;
  fixPrefix: string;
  omittedLine: (n: number) => string;
  notesPrefix: string;
  noteTruncated: string;
  noteSymlinks: (n: number) => string;
  noteTooLarge: (n: number) => string;
}

const TERMINAL_LABELS_EN: TerminalLabels = Object.freeze<TerminalLabels>({
  mode: 'mode',
  privacy: 'privacy',
  redacted: 'redacted',
  unredacted: 'unredacted',
  healthScore: 'Health Score ',
  pillars: 'Pillars      ',
  contextTax: 'Context Tax  ',
  staticBaseline: (total, grade) => `static ${total}/${grade}`,
  mcpSourceSummary: (measured, enabled, estimated, failed, unsupported, staticMcp, delta) =>
    `MCP sources: ${measured}/${enabled} measured · ${estimated} estimated · ${failed} failed · ${unsupported} unsupported · static MCP ${staticMcp} · delta ${delta}`,
  mcpSourcesHeading: 'MCP measurement sources',
  mcpServerLine: (serverRef, path, sourceLabel, detail) =>
    `  ${serverRef}  ${sourceLabel}  ${path}  ${detail}`,
  mcpServerDetail: (measuredStr, staticStr, effectiveStr) =>
    `measured=${measuredStr} static=${staticStr} effective=${effectiveStr}`,
  estLabel: (on, off) => `est., ${on} on / ${off} off`,
  turnsSuffix: '/1k turns',
  inventory: 'Inventory    ',
  inventoryLine: (inst, skills, unique, mcp, enabled, uniqueLowerBound) =>
    `${inst} instructions · ${skills} skills (${unique} unique${uniqueLowerBound ? ', lower bound; incomplete scan' : ''}) · ${mcp} MCP (${enabled} enabled)`,
  incompleteScanLowerBound: 'incomplete scan · lower bound',
  summary: 'Summary      ',
  summaryLine: (e, w, i, col) =>
    `${e} error(s) · ${w} warn(s) · ${i} info(s) · ${col} collision(s)`,
  topPlanTitle: 'Top 3 Diet Plan Wins',
  savingsStartup: (tok) => `-${tok} startup`,
  savingsOnDemand: (tok) => `-${tok} on-demand`,
  findingsTitle: (n) => `Findings (${n})`,
  cleanRig: 'No findings detected. Clean rig!',
  evidencePrefix: 'evidence:',
  fixPrefix: 'fix:',
  omittedLine: (n) =>
    `  … ${n} more finding(s) omitted (use --verbose or --html for full ledger).`,
  notesPrefix: 'Notes:',
  noteTruncated: 'incomplete scan: scan truncated at safety cap — score and unique skill count are lower bounds',
  noteSymlinks: (n) => `${n} symlink escape(s) skipped`,
  noteTooLarge: (n) => `${n} oversized file(s) skipped`,
});

const TERMINAL_LABELS_ZH: TerminalLabels = Object.freeze<TerminalLabels>({
  mode: '模式',
  privacy: '隐私',
  redacted: '已脱敏',
  unredacted: '未脱敏',
  healthScore: '健康度总分   ',
  pillars: '四大维度     ',
  contextTax: '上下文税     ',
  staticBaseline: (total, grade) => `静态 ${total}/${grade}`,
  mcpSourceSummary: (measured, enabled, estimated, failed, unsupported, staticMcp, delta) =>
    `MCP 来源：${measured}/${enabled} 已实测 · ${estimated} 估算 · ${failed} 失败 · ${unsupported} 不支持传输 · 静态 MCP ${staticMcp} · 差值 ${delta}`,
  mcpSourcesHeading: 'MCP 实测来源',
  mcpServerLine: (serverRef, path, sourceLabel, detail) =>
    `  ${serverRef}  ${sourceLabel}  ${path}  ${detail}`,
  mcpServerDetail: (measuredStr, staticStr, effectiveStr) =>
    `实测=${measuredStr} 静态=${staticStr} 生效=${effectiveStr}`,
  estLabel: (on, off) => `估算 ${on}启/${off}禁`,
  turnsSuffix: '/千轮',
  inventory: '资产概览     ',
  inventoryLine: (inst, skills, unique, mcp, enabled, uniqueLowerBound) =>
    `${inst} 个指令文件 · ${skills} 个技能（${unique} 个独立${uniqueLowerBound ? '，下界；不完整扫描' : ''}） · ${mcp} 个 MCP（${enabled} 个启用）`,
  incompleteScanLowerBound: '不完整扫描 · 下界',
  summary: '问题汇总     ',
  summaryLine: (e, w, i, col) =>
    `${e} 错误 · ${w} 警告 · ${i} 提示 · ${col} 冲突`,
  topPlanTitle: 'Top 3 瘦身优化项',
  savingsStartup: (tok) => `-${tok} 启动`,
  savingsOnDemand: (tok) => `-${tok} 按需`,
  findingsTitle: (n) => `问题清单 (${n})`,
  cleanRig: '未发现问题，配置很干净！',
  evidencePrefix: '证据：',
  fixPrefix: '修复：',
  omittedLine: (n) => `  … 其余 ${n} 项已省略（使用 --verbose 或 --html 查看完整清单）。`,
  notesPrefix: '备注：',
  noteTruncated: '不完整扫描：扫描达到安全上限已截断——评分与独立技能数为下界',
  noteSymlinks: (n) => `跳过 ${n} 个越界符号链接`,
  noteTooLarge: (n) => `跳过 ${n} 个超大文件`,
});

export function getTerminalLabels(locale: ReportLocale = 'en'): TerminalLabels {
  return locale === 'zh-CN' ? TERMINAL_LABELS_ZH : TERMINAL_LABELS_EN;
}

// ── Markdown formatter labels ──────────────────────────────────────────────

export interface MarkdownLabels {
  heading: string;
  quoteLine: (score: number, grade: string, mode: string, privacy: string, version: string) => string;
  quoteLineIncomplete: (score: number, grade: string, mode: string, privacy: string, version: string) => string;
  redacted: string;
  unredacted: string;
  kpiHeader: string;
  kpiScoreRow: (score: number, grade: string, e: number, w: number, i: number) => string;
  kpiScoreRowIncomplete: (score: number, grade: string, e: number, w: number, i: number) => string;
  kpiTaxRow: (tok: string, pct128: string, pct200: string) => string;
  kpiCostRow: (uncached: string, cached: string) => string;
  kpiCollisionsRow: (col: number, unique: number, total: number) => string;
  kpiCollisionsRowIncomplete: (col: number, unique: number, total: number) => string;
  scanTruncatedNote: string;
  aggregateLocation: (total: number, samples: string[], omitted: number) => string;
  kpiReclaimRow: (tok: string) => string;
  taxHeading: string;
  taxHeader: string;
  taxGlobalRow: (tok: string) => string;
  taxProjectRow: (tok: string) => string;
  taxSkillRow: (tok: string) => string;
  taxMcpRow: (on: number, off: number, tok: string) => string;
  taxTotalRow: (tok: string) => string;
  taxEffectiveMcpRow: (measured: number, enabled: number, estimated: number, tok: string) => string;
  taxCoverageRow: (
    coverage: string,
    measured: number,
    enabled: number,
    failed: number,
    unsupported: number,
  ) => string;
  taxStaticBaselineRow: (
    staticMcp: string,
    staticTotal: string,
    deltaMcp: string,
    deltaTotal: string,
  ) => string;
  collisionsHeading: string;
  collisionsHeader: string;
  planHeading: string;
  planHeader: string;
  findingsSummary: (total: number, e: number, w: number, i: number) => string;
  findingsClean: string;
  findingsHeader: string;
  findingsShowing: (visible: number, total: number) => string;
}

const MARKDOWN_LABELS_EN: MarkdownLabels = Object.freeze<MarkdownLabels>({
  heading: '## riglint Audit Report',
  quoteLine: (score, grade, mode, privacy, version) =>
    `> **Score:** **${score}/100 (Grade ${grade})** · **Mode:** ${mode} · **Privacy:** ${privacy} · **Tool:** ${version}`,
  quoteLineIncomplete: (score, grade, mode, privacy, version) =>
    `> **Score:** **${score}/100 (Grade ${grade})** · **Incomplete scan — lower bound** · **Mode:** ${mode} · **Privacy:** ${privacy} · **Tool:** ${version}`,
  redacted: 'Redacted',
  unredacted: 'Unredacted',
  kpiHeader: '| Metric | Value | Notes |',
  kpiScoreRow: (score, grade, e, w, i) =>
    `| Health Score | **${score}/100** | Grade ${grade} (${e}E / ${w}W / ${i}I) |`,
  kpiScoreRowIncomplete: (score, grade, e, w, i) =>
    `| Health Score | **${score}/100** | Grade ${grade} · incomplete scan · lower bound (${e}E / ${w}W / ${i}I) |`,
  kpiTaxRow: (tok, pct128, pct200) =>
    `| Startup Context Tax | **${tok} tok** | ${pct128}% of 128k · ${pct200}% of 200k |`,
  kpiCostRow: (uncached, cached) =>
    `| Est. Cost / 1,000 Turns | **${uncached}** | ${cached} cached ($3 / $0.30 per MTok ref) |`,
  kpiCollisionsRow: (col, unique, total) =>
    `| Trigger Collisions | **${col}** | ${unique} unique skills (${total} total records) |`,
  kpiCollisionsRowIncomplete: (col, unique, total) =>
    `| Trigger Collisions | **${col}** | ${unique} unique skills (lower bound; incomplete scan) (${total} total records) |`,
  scanTruncatedNote:
    '> **Incomplete scan:** scan truncated at safety cap — score and unique skill count are lower bounds.',
  aggregateLocation: (total, samples, omitted) =>
    `${total} files: ${samples.join(', ')}${omitted > 0 ? ` (+${omitted} more)` : ''}`,
  kpiReclaimRow: (tok) =>
    `| Reclaimable Tokens / Turn | **${tok} tok** | Always-loaded startup tokens across findings |`,
  taxHeading: '### Context Tax Breakdown',
  taxHeader: '| Component | Basis | Tokens |',
  taxGlobalRow: (tok) => `| Global Instructions | measured | ${tok} |`,
  taxProjectRow: (tok) => `| Project Instructions | measured | ${tok} |`,
  taxSkillRow: (tok) => `| Skill Metadata (deduped) | measured | ${tok} |`,
  taxMcpRow: (on, off, tok) => `| MCP Tool Schemas (${on} on / ${off} off) | estimated | ${tok} |`,
  taxTotalRow: (tok) => `| **Total Startup Tax** | **combined** | **${tok}** |`,
  taxEffectiveMcpRow: (measured, enabled, estimated, tok) =>
    `| Effective MCP | measured ${measured}/${enabled}, ${estimated} est. | ${tok} |`,
  taxCoverageRow: (coverage, measured, enabled, failed, unsupported) =>
    `| Coverage | ${coverage} (${measured}/${enabled} measured) | ${failed} failed · ${unsupported} unsupported |`,
  taxStaticBaselineRow: (staticMcp, staticTotal, deltaMcp, deltaTotal) =>
    `| Static Baseline | MCP ${staticMcp} · total ${staticTotal} | Δ MCP ${deltaMcp} · Δ total ${deltaTotal} |`,
  collisionsHeading: '### Skill Trigger Collisions',
  collisionsHeader: '| Skill A | Skill B | Score | Severity | Shared Terms |',
  planHeading: '### Ranked Diet Plan',
  planHeader: '| Rank | Rule | Action | Startup Saved | On-Demand Saved |',
  findingsSummary: (total, e, w, i) =>
    `Findings (${total}: ${e} errors, ${w} warnings, ${i} info)`,
  findingsClean: 'No findings detected.',
  findingsHeader: '| Severity | Rule | Title | Location | Suggestion |',
  findingsShowing: (visible, total) => `_Showing ${visible} of ${total} findings._`,
});

const MARKDOWN_LABELS_ZH: MarkdownLabels = Object.freeze<MarkdownLabels>({
  heading: '## riglint 配置审计报告',
  quoteLine: (score, grade, mode, privacy, version) =>
    `> **评分：** **${score}/100（等级 ${grade}）** · **模式：** ${mode} · **隐私：** ${privacy} · **版本：** ${version}`,
  quoteLineIncomplete: (score, grade, mode, privacy, version) =>
    `> **评分：** **${score}/100（等级 ${grade}）** · **不完整扫描 · 下界** · **模式：** ${mode} · **隐私：** ${privacy} · **版本：** ${version}`,
  redacted: '已脱敏',
  unredacted: '未脱敏',
  kpiHeader: '| 指标 | 数值 | 说明 |',
  kpiScoreRow: (score, grade, e, w, i) =>
    `| 健康度总分 | **${score}/100** | 等级 ${grade}（${e} 错误 / ${w} 警告 / ${i} 提示） |`,
  kpiScoreRowIncomplete: (score, grade, e, w, i) =>
    `| 健康度总分 | **${score}/100** | 等级 ${grade} · 不完整扫描 · 下界（${e} 错误 / ${w} 警告 / ${i} 提示） |`,
  kpiTaxRow: (tok, pct128, pct200) =>
    `| 冷启动上下文税 | **${tok} tok** | 占 128k 的 ${pct128}% · 占 200k 的 ${pct200}% |`,
  kpiCostRow: (uncached, cached) =>
    `| 估算成本 / 千轮 | **${uncached}** | 缓存命中 ${cached}（按 $3 / $0.30 每 MTok 参考） |`,
  kpiCollisionsRow: (col, unique, total) =>
    `| 触发冲突数 | **${col}** | ${unique} 个独立技能（共 ${total} 条记录） |`,
  kpiCollisionsRowIncomplete: (col, unique, total) =>
    `| 触发冲突数 | **${col}** | ${unique} 个独立技能（下界；不完整扫描）（共 ${total} 条记录） |`,
  scanTruncatedNote:
    '> **不完整扫描：** 扫描达到安全上限已截断——评分与独立技能数为下界。',
  aggregateLocation: (total, samples, omitted) =>
    `${total} 个文件：${samples.join('、')}${omitted > 0 ? `（另有 ${omitted} 个）` : ''}`,
  kpiReclaimRow: (tok) =>
    `| 每轮可回收 Token | **${tok} tok** | 各发现项累计可节省的常驻启动 token |`,
  taxHeading: '### 上下文税构成',
  taxHeader: '| 组成部分 | 口径 | Tokens |',
  taxGlobalRow: (tok) => `| 全局指令 | 实测 | ${tok} |`,
  taxProjectRow: (tok) => `| 项目指令 | 实测 | ${tok} |`,
  taxSkillRow: (tok) => `| 技能元数据（已去重） | 实测 | ${tok} |`,
  taxMcpRow: (on, off, tok) => `| MCP 工具 Schema（${on} 启 / ${off} 禁） | 估算 | ${tok} |`,
  taxTotalRow: (tok) => `| **启动总税负** | **合计** | **${tok}** |`,
  taxEffectiveMcpRow: (measured, enabled, estimated, tok) =>
    `| 生效 MCP | 实测 ${measured}/${enabled}，${estimated} 个估算 | ${tok} |`,
  taxCoverageRow: (coverage, measured, enabled, failed, unsupported) =>
    `| 覆盖率 | ${coverage}（${measured}/${enabled} 已实测） | ${failed} 失败 · ${unsupported} 不支持传输 |`,
  taxStaticBaselineRow: (staticMcp, staticTotal, deltaMcp, deltaTotal) =>
    `| 静态基线 | MCP ${staticMcp} · 总计 ${staticTotal} | Δ MCP ${deltaMcp} · Δ 总计 ${deltaTotal} |`,
  collisionsHeading: '### 技能触发冲突',
  collisionsHeader: '| 技能 A | 技能 B | 相似度 | 严重度 | 共享词 |',
  planHeading: '### 优先级瘦身计划',
  planHeader: '| 排名 | 规则 | 优化动作 | 节省启动 Token | 节省按需 Token |',
  findingsSummary: (total, e, w, i) =>
    `问题清单（共 ${total} 项：${e} 错误，${w} 警告，${i} 提示）`,
  findingsClean: '未发现问题。',
  findingsHeader: '| 严重度 | 规则 | 标题 | 位置 | 修复建议 |',
  findingsShowing: (visible, total) => `_当前展示前 ${visible} / 共 ${total} 项。_`,
});

export function getMarkdownLabels(locale: ReportLocale = 'en'): MarkdownLabels {
  return locale === 'zh-CN' ? MARKDOWN_LABELS_ZH : MARKDOWN_LABELS_EN;
}
