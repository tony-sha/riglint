import { getRuleI18n, resolveAuditLocale } from '../i18n/index.js';
import { RULE_METADATA } from '../types/index.js';
import type { AgentId, AuditOptions, CollisionPair, Finding, ReportLocale, RigInventory, SkillRecord } from '../types/index.js';
import { estimateTokens, redactText, shortHash } from '../utils/index.js';

export const DEFAULT_COLLISION_WARN_THRESHOLD = 0.45;
export const DEFAULT_COLLISION_ERROR_THRESHOLD = 0.65;
const NEGATIVE_BOUNDARY_PAIR_THRESHOLD = 0.35;

const MAX_MESSAGE_LEN = 320;
const MAX_EVIDENCE_LEN = 240;

const AGENT_PRIORITY: Readonly<Record<AgentId, number>> = Object.freeze({
  claude: 0,
  codex: 1,
  agents: 2,
  cursor: 3,
  gemini: 4,
  pi: 5,
  windsurf: 6,
  opencode: 7,
  copilot: 8,
});

const EN_STOPWORDS = new Set<string>([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'whenever', 'while',
  'for', 'of', 'to', 'in', 'on', 'at', 'by', 'with', 'from', 'as', 'into', 'over', 'after',
  'before', 'about', 'against', 'between', 'through', 'during', 'without', 'under', 'within',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does',
  'did', 'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must', 'that',
  'this', 'these', 'those', 'it', 'its', 'you', 'your', 'we', 'our', 'they', 'their', 'me',
  'my', 'user', 'users', 'use', 'used', 'using', 'trigger', 'triggered', 'skill', 'skills',
  'need', 'needs', 'needed', 'want', 'wants', 'ask', 'asks', 'asked', 'help', 'helps', 'task',
  'tasks', 'also', 'any', 'all', 'each', 'every', 'more', 'most', 'other', 'such', 'only',
  'very', 'just', 'like', 'how', 'what', 'which', 'who', 'where', 'mention', 'mentions',
  'mentioned', 'include', 'includes', 'including', 'support', 'supports', 'via', 'per', 'etc',
]);

// Ordered longest-first for greedy replacement before CJK n-gram extraction
const ZH_MULTI_STOPWORDS: readonly string[] = [
  '不要', '用于', '用户', '需要', '使用', '触发', '技能', '支持', '通过', '进行',
  '包含', '包括', '相关', '以及', '负责', '如果', '提到',
];
const ZH_SINGLE_STOPWORDS = new Set<string>(['的', '了', '和', '与', '或', '当', '请', '帮']);

// Strip negative-boundary clauses BEFORE vectorizing RL-COL-01.
// NOTE: Intentionally do NOT strip positive scope words (仅用于/仅限/仅处理) here —
// keep those for RL-COL-03 cue detection.
const EN_NEG_CLAUSE_RE =
  /\b(?:do\s+not\s+use|don['’]t\s+use|never\s+use\s+for|not\s+for|not\s+responsible\s+for|instead\s+use|out\s+of\s+scope|excludes?|does\s+not\s+cover)\b[^.!?;。\n]*/gi;
const ZH_NEG_CLAUSE_RE =
  /(?:不负责|不要用于|不适用于|不含|不包括|除外|请改用)[^.!?;。\n]*/g;

// Expanded negative-boundary cue detection for RL-COL-03 (includes 仅用于/仅限/仅处理)
const NEGATIVE_BOUNDARY_CUE_RE =
  /\b(?:do\s+not\s+use|don['’]t\s+use|never\s+use\s+for|not\s+for|not\s+meant\s+for|not\s+responsible\s+for|instead\s+use|excludes?|out\s+of\s+scope|only\s+for|does\s+not\s+cover|don['’]t\s+trigger)\b|(?:不负责|不要用于|不适用于|不含|不包括|除外|请改用|仅用于|仅限|仅处理)/i;

// Compact frozen EN+ZH intent lexicon mapping canonical intent IDs to lowercase surface terms/substrings
const INTENT_LEXICON: readonly { id: string; en: readonly string[]; zh: readonly string[] }[] = [
  { id: 'review', en: ['review', 'audit', 'inspect', 'critique', 'check'], zh: ['审查', '评审', '检视', '检查', '审计'] },
  { id: 'debug', en: ['debug', 'diagnose', 'troubleshoot', 'fix', 'bug', 'error', 'crash'], zh: ['调试', '排查', '排错', '修复', '诊断', '报错'] },
  { id: 'test', en: ['test', 'unit', 'e2e', 'integration', 'vitest', 'jest', 'pytest', 'qa', 'spec'], zh: ['测试', '单测', '用例', '断言', '验证'] },
  { id: 'deploy', en: ['deploy', 'release', 'publish', 'ship', 'rollout', 'ci', 'cd', 'pipeline'], zh: ['部署', '发布', '上线', '发版', '流水线'] },
  { id: 'refactor', en: ['refactor', 'cleanup', 'restructure', 'simplify', 'modernize'], zh: ['重构', '整理', '优化代码', '简化'] },
  { id: 'lint', en: ['lint', 'format', 'prettier', 'eslint', 'style', 'biome'], zh: ['规范', '格式化', '静态检查'] },
  { id: 'docs', en: ['doc', 'docs', 'readme', 'changelog', 'documentation', 'guide', 'spec', 'write'], zh: ['文档', '说明', '注释', '指南'] },
  { id: 'design', en: ['design', 'architect', 'architecture', 'plan', 'roadmap', 'diagram', 'schema'], zh: ['设计', '架构', '规划', '计划', '方案'] },
  { id: 'visual', en: ['chart', 'diagram', 'svg', 'plot', 'graph', 'dashboard', 'visualize', 'report'], zh: ['图表', '可视化', '画图', '流程图', '架构图', '报告', '汇报'] },
  { id: 'data', en: ['sql', 'query', 'database', 'db', 'analytics', 'metric', 'dataset', 'csv', 'table'], zh: ['查询', '检索', '数据库', '数据', '指标', '报表', '表格'] },
  { id: 'security', en: ['security', 'vuln', 'vulnerability', 'secret', 'auth', 'permission', 'redact'], zh: ['安全', '漏洞', '权限', '鉴权', '密钥', '脱敏'] },
  { id: 'perf', en: ['perf', 'performance', 'profile', 'latency', 'benchmark', 'memory', 'cpu'], zh: ['性能', '耗时', '延迟', '压测', '内存', '慢查询'] },
  { id: 'git', en: ['git', 'commit', 'branch', 'merge', 'rebase', 'pr', 'diff', 'changelog'], zh: ['提交', '分支', '合并', '变基', '差异'] },
  { id: 'api', en: ['api', 'http', 'rpc', 'rest', 'graphql', 'endpoint', 'webhook', 'schema'], zh: ['接口', '请求', '协议', '服务端'] },
  { id: 'frontend', en: ['ui', 'ux', 'css', 'html', 'react', 'vue', 'component', 'layout', 'theme'], zh: ['前端', '界面', '样式', '组件', '页面', '布局'] },
  { id: 'summarize', en: ['summary', 'summarize', 'digest', 'recap', 'translate', 'meeting', 'note'], zh: ['总结', '摘要', '汇总', '翻译', '纪要', '复盘'] },
  { id: 'scaffold', en: ['scaffold', 'generate', 'create', 'init', 'template', 'boilerplate'], zh: ['生成', '创建', '脚手架', '模板', '初始化'] },
  { id: 'monitor', en: ['monitor', 'alert', 'alarm', 'log', 'trace', 'metric', 'observe', 'slo'], zh: ['监控', '告警', '报警', '日志', '链路', '追踪'] },
  { id: 'migrate', en: ['migrate', 'migration', 'upgrade', 'bump', 'convert', 'port'], zh: ['迁移', '升级', '转换', '兼容'] },
  { id: 'search', en: ['search', 'find', 'lookup', 'discover', 'explore', 'scan'], zh: ['搜索', '查找', '扫描', '发现', '定位'] },
];

const GENERIC_CATCHALL_RE =
  /^(?:helps?\s+(?:you\s+)?(?:with\s+)?(?:(?:various|all|any|general|daily|common|coding|software|code|dev|development|work|project)\s+)*(?:coding|code|tasks?|everything|anything|development|work|projects?)|general[\s-](?:purpose|assistant|helper|utility)(?:\s+(?:coding|code|dev|software|skill|helper|assistant|tool))*(?:\s+(?:for|with)\s+(?:(?:various|all|any|general|daily|common|coding|dev)\s+)*(?:tasks?|work|projects?|everything|anything))?|useful\s+skill(?:\s+for\s+(?:coding|tasks?|development))?|do\s+everything|assist(?:s)?\s+(?:you\s+)?with\s+(?:(?:various|all|any|general|coding)\s+)*(?:tasks?|work|projects?)|use\s+for\s+(?:any|all|general|various)\s+(?:tasks?|work|projects?)|通用助手|通用技能|辅助开发|处理各种任务|帮助完成任务|帮我写代码|通用工具)[.!\s。]*$/i;

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

function isCjkChar(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3040 && code <= 0x309f) ||
    (code >= 0x30a0 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

function normalizeEnToken(raw: string): string {
  let w = raw.toLowerCase();
  if (w.length > 4 && w.endsWith('ies')) {
    w = w.slice(0, -3) + 'y';
  } else if (w.length > 5 && w.endsWith('ing')) {
    w = w.slice(0, -3);
  } else if (w.length > 4 && w.endsWith('ed')) {
    w = w.slice(0, -2);
  } else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) {
    w = w.slice(0, -1);
  }
  return w;
}

export function stripNegativeBoundaryClauses(text: string): string {
  return text.replace(EN_NEG_CLAUSE_RE, ' ').replace(ZH_NEG_CLAUSE_RE, ' ');
}

interface VectorizedSkill {
  name: string;
  canonical: SkillRecord;
  members: SkillRecord[];
  strippedDesc: string;
  tokens: string[];
  termCounts: Map<string, number>;
  phrases: Set<string>;
  intents: Set<string>;
  hasNegativeBoundaryCue: boolean;
}

function extractCjkRuns(text: string): string[] {
  const runs: string[] = [];
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (isCjkChar(ch.charCodeAt(0))) {
      cur += ch;
    } else if (cur.length > 0) {
      runs.push(cur);
      cur = '';
    }
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

function stripZhStopwords(run: string): string[] {
  let text = run;
  for (const sw of ZH_MULTI_STOPWORDS) {
    text = text.split(sw).join(' ');
  }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    out += ZH_SINGLE_STOPWORDS.has(ch) ? ' ' : ch;
  }
  return out.split(' ').filter((s) => s.length > 0);
}

function tokenizeDescription(text: string): {
  tokens: string[];
  phrases: Set<string>;
  intents: Set<string>;
} {
  const tokens: string[] = [];
  const phrases = new Set<string>();
  const intents = new Set<string>();
  const lower = text.toLowerCase();

  // EN tokens (split on non-ASCII-alnum, splitting '-' and '_' as well)
  const rawEnTokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  const filteredEn: string[] = [];
  for (const raw of rawEnTokens) {
    if (EN_STOPWORDS.has(raw)) continue;
    const norm = normalizeEnToken(raw);
    if (norm.length < 2 || EN_STOPWORDS.has(norm)) continue;
    filteredEn.push(norm);
    tokens.push(norm);
  }
  for (let i = 0; i + 1 < filteredEn.length; i++) {
    phrases.add(`${filteredEn[i]} ${filteredEn[i + 1]}`);
  }

  // CJK tokens (bigrams over contiguous runs, unigram if len === 1) + 3/4-grams for phrase Jaccard
  const cjkRuns = extractCjkRuns(text);
  for (const rawRun of cjkRuns) {
    const segments = stripZhStopwords(rawRun);
    for (const seg of segments) {
      if (seg.length === 1) {
        tokens.push(seg);
      } else {
        for (let i = 0; i + 1 < seg.length; i++) {
          tokens.push(seg.slice(i, i + 2));
        }
        for (let i = 0; i + 3 <= seg.length; i++) {
          phrases.add(seg.slice(i, i + 3));
        }
        for (let i = 0; i + 4 <= seg.length; i++) {
          phrases.add(seg.slice(i, i + 4));
        }
      }
    }
  }

  // Intent keyword matching (uses normalized EN tokens + raw lowercase text for ZH substrings)
  const enSet = new Set(filteredEn);
  const rawEnSet = new Set(rawEnTokens);
  for (const entry of INTENT_LEXICON) {
    let matched = false;
    for (const kw of entry.en) {
      if (rawEnSet.has(kw) || enSet.has(normalizeEnToken(kw))) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (const kw of entry.zh) {
        if (lower.includes(kw)) {
          matched = true;
          break;
        }
      }
    }
    if (matched) intents.add(entry.id);
  }

  return { tokens, phrases, intents };
}

function skillPriorityCompare(a: SkillRecord, b: SkillRecord): number {
  const scopeA = a.scope === 'project' ? 0 : 1;
  const scopeB = b.scope === 'project' ? 0 : 1;
  if (scopeA !== scopeB) return scopeA - scopeB;
  const agentA = AGENT_PRIORITY[a.agent] ?? 99;
  const agentB = AGENT_PRIORITY[b.agent] ?? 99;
  if (agentA !== agentB) return agentA - agentB;
  return cmpStr(a.path, b.path);
}

function setJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function isGenericCatchAll(desc: string): boolean {
  const trimmed = desc.trim();
  if (!trimmed) return true;
  return GENERIC_CATCHALL_RE.test(trimmed);
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function analyzeCollisions(
  inventory: RigInventory,
  options?: AuditOptions,
  localeArg?: ReportLocale,
): { collisions: CollisionPair[]; findings: Finding[] } {
  const locale: ReportLocale = localeArg ?? resolveAuditLocale(inventory, options?.lang);
  const isZh = locale === 'zh-CN';
  const warnThreshold = options?.collisionWarnThreshold ?? DEFAULT_COLLISION_WARN_THRESHOLD;
  const errorThreshold = options?.collisionErrorThreshold ?? DEFAULT_COLLISION_ERROR_THRESHOLD;

  // Group same-name skills across agents into logical SkillGroups
  const groupsMap = new Map<string, SkillRecord[]>();
  for (const skill of inventory.skills) {
    const key = (skill.name || '').trim().toLowerCase();
    if (!key) continue;
    let list = groupsMap.get(key);
    if (!list) {
      list = [];
      groupsMap.set(key, list);
    }
    list.push(skill);
  }

  const groupKeys = Array.from(groupsMap.keys()).sort(cmpStr);
  const vectorized: VectorizedSkill[] = [];
  const docFreq = new Map<string, number>();

  for (const key of groupKeys) {
    const members = [...groupsMap.get(key)!].sort(skillPriorityCompare);
    const canonical = members[0];
    const strippedDesc = stripNegativeBoundaryClauses(canonical.description);
    const { tokens, phrases, intents } = tokenizeDescription(strippedDesc);
    const termCounts = new Map<string, number>();
    for (const tok of tokens) {
      termCounts.set(tok, (termCounts.get(tok) ?? 0) + 1);
    }
    for (const tok of termCounts.keys()) {
      docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
    }
    vectorized.push({
      name: canonical.name,
      canonical,
      members,
      strippedDesc,
      tokens,
      termCounts,
      phrases,
      intents,
      hasNegativeBoundaryCue: NEGATIVE_BOUNDARY_CUE_RE.test(canonical.description),
    });
  }

  // Smoothed IDF: Math.log((N + 1) / (df + 1)) + 1
  const N = vectorized.length;
  const idf = new Map<string, number>();
  for (const [term, df] of docFreq.entries()) {
    idf.set(term, Math.log((N + 1) / (df + 1)) + 1);
  }

  // Precompute TF-IDF vectors and norms
  const tfidfVecs = vectorized.map((v) => {
    const weights = new Map<string, number>();
    let normSq = 0;
    for (const [term, count] of v.termCounts.entries()) {
      const w = count * (idf.get(term) ?? 1);
      weights.set(term, w);
      normSq += w * w;
    }
    return { weights, norm: Math.sqrt(normSq) };
  });

  const collisions: CollisionPair[] = [];
  const findings: Finding[] = [];
  const nearCollisionSkills = new Map<string, { skill: VectorizedSkill; partners: string[]; maxScore: number }>();

  for (let i = 0; i < vectorized.length; i++) {
    for (let j = i + 1; j < vectorized.length; j++) {
      const a = vectorized[i];
      const b = vectorized[j];
      const va = tfidfVecs[i];
      const vb = tfidfVecs[j];

      // 1. TF-IDF cosine similarity
      let dot = 0;
      const sharedTermWeights: Array<{ term: string; contrib: number }> = [];
      if (va.norm > 0 && vb.norm > 0) {
        const [smaller, larger] = va.weights.size <= vb.weights.size ? [va.weights, vb.weights] : [vb.weights, va.weights];
        for (const [term, wSmall] of smaller.entries()) {
          const wLarge = larger.get(term);
          if (wLarge !== undefined) {
            const contrib = wSmall * wLarge;
            dot += contrib;
            sharedTermWeights.push({ term, contrib });
          }
        }
      }
      const tfidfCosine = va.norm > 0 && vb.norm > 0 ? dot / (va.norm * vb.norm) : 0;

      // 2. Phrase Jaccard (EN word bigrams + CJK 3/4-grams)
      const phraseJaccard = setJaccard(a.phrases, b.phrases);

      // 3. Intent keyword overlap
      const intentOverlap = setJaccard(a.intents, b.intents);

      const rawScore = 0.5 * tfidfCosine + 0.3 * phraseJaccard + 0.2 * intentOverlap;
      const score = round3(rawScore);

      if (score >= NEGATIVE_BOUNDARY_PAIR_THRESHOLD) {
        for (const [self, partner] of [
          [a, b],
          [b, a],
        ] as const) {
          let rec = nearCollisionSkills.get(self.name);
          if (!rec) {
            rec = { skill: self, partners: [], maxScore: score };
            nearCollisionSkills.set(self.name, rec);
          }
          rec.partners.push(partner.name);
          if (score > rec.maxScore) rec.maxScore = score;
        }
      }

      if (score < warnThreshold) continue;

      const severity: 'warn' | 'error' = score >= errorThreshold ? 'error' : 'warn';
      sharedTermWeights.sort((x, y) => y.contrib - x.contrib || cmpStr(x.term, y.term));
      const sharedTerms = sharedTermWeights.slice(0, 6).map((x) => x.term);

      const sharedPhrases: string[] = [];
      for (const p of a.phrases) {
        if (b.phrases.has(p)) sharedPhrases.push(p);
      }
      sharedPhrases.sort(cmpStr);
      const topPhrases = sharedPhrases.slice(0, 4);

      const [firstName, secondName] = cmpStr(a.name, b.name) <= 0 ? [a.name, b.name] : [b.name, a.name];
      const suggestion = isZh
        ? `在 "${firstName}" 中补充更具区分度的领域名词与显式排除边界（例如：“不适用于 ${secondName} 任务”），并在 "${secondName}" 中做双向说明。`
        : `Add distinct domain nouns and explicit exclusion clauses in "${firstName}" (e.g., "Do not use for ${secondName} tasks") and vice versa.`;

      collisions.push({
        skillA: firstName,
        skillB: secondName,
        score,
        sharedTerms,
        sharedPhrases: topPhrases,
        severity,
        suggestion,
      });

      const meta = RULE_METADATA['RL-COL-01'];
      const i18n = getRuleI18n('RL-COL-01', locale);
      const pct = Math.round(score * 100);
      const locations = [
        { path: a.canonical.path, line: 1 },
        { path: b.canonical.path, line: 1 },
      ].sort((x, y) => cmpStr(x.path, y.path));

      const evParts: string[] = [`score=${score}`];
      if (sharedTerms.length > 0) evParts.push(`terms=[${sharedTerms.join(', ')}]`);
      if (topPhrases.length > 0) evParts.push(`phrases=[${topPhrases.join(', ')}]`);

      findings.push({
        id: shortHash(`RL-COL-01:${firstName}:${secondName}`),
        ruleId: 'RL-COL-01',
        pillar: meta.pillar,
        severity,
        title: i18n.title,
        message: clip(
          isZh
            ? `技能 "${firstName}" 与 "${secondName}" 的触发重叠度达 ${pct}%（cosine=${round3(tfidfCosine)}, phrase=${round3(phraseJaccard)}, intent=${round3(intentOverlap)}）。`
            : `Skills "${firstName}" and "${secondName}" have ${pct}% trigger overlap (cosine=${round3(tfidfCosine)}, phrase=${round3(phraseJaccard)}, intent=${round3(intentOverlap)}).`,
          MAX_MESSAGE_LEN,
        ),
        locations,
        evidence: clip(evParts.join(' '), MAX_EVIDENCE_LEN),
        suggestion: clip(suggestion, MAX_MESSAGE_LEN),
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      });
    }
  }

  collisions.sort((x, y) => y.score - x.score || cmpStr(x.skillA, y.skillA) || cmpStr(x.skillB, y.skillB));

  // RL-COL-02: Vague trigger (<8 tokens or generic catch-all boilerplate without domain nouns)
  for (const v of vectorized) {
    const desc = v.canonical.description.trim();
    if (!v.canonical.hasFrontmatter || !v.canonical.frontmatterValid) continue;
    if (desc === '') continue; // handled as missing description by RL-SKL-01

    const descTokens = estimateTokens(desc);
    const catchAll = isGenericCatchAll(desc);
    if (descTokens < 8 || catchAll) {
      const meta = RULE_METADATA['RL-COL-02'];
      const i18n = getRuleI18n('RL-COL-02', locale);
      const reason = isZh
        ? (catchAll ? '使用了泛化的兜底套话' : `过短（${descTokens} tokens < 8）`)
        : (catchAll ? 'uses generic catch-all phrasing' : `is too short (${descTokens} tokens < 8)`);
      findings.push({
        id: shortHash(`RL-COL-02:${v.name}:${v.canonical.path}`),
        ruleId: 'RL-COL-02',
        pillar: meta.pillar,
        severity: 'warn',
        title: i18n.title,
        message: clip(
          isZh
            ? `技能 "${v.name}" 的触发描述${reason}，会降低路由准确度。`
            : `Skill "${v.name}" trigger description ${reason}, reducing routing accuracy.`,
          MAX_MESSAGE_LEN,
        ),
        locations: [{ path: v.canonical.path, line: 1 }],
        evidence: clip(redactText(desc), MAX_EVIDENCE_LEN),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      });
    }
  }

  // RL-COL-03: info — skill in a near-collision pair (>=0.35) missing explicit negative-boundary cues
  const nearKeys = Array.from(nearCollisionSkills.keys()).sort(cmpStr);
  for (const name of nearKeys) {
    const entry = nearCollisionSkills.get(name)!;
    if (entry.skill.hasNegativeBoundaryCue) continue;
    const meta = RULE_METADATA['RL-COL-03'];
    const i18n = getRuleI18n('RL-COL-03', locale);
    const partners = Array.from(new Set(entry.partners)).sort(cmpStr).slice(0, 3);
    findings.push({
      id: shortHash(`RL-COL-03:${name}:${entry.skill.canonical.path}`),
      ruleId: 'RL-COL-03',
      pillar: meta.pillar,
      severity: 'info',
      title: i18n.title,
      message: clip(
        isZh
          ? `技能 "${name}" 与 ${partners.join(', ')} 存在重叠（最高 ${Math.round(entry.maxScore * 100)}%），且缺少显式负向边界说明（如“仅用于/不适用于”或 "do not use for..."）。`
          : `Skill "${name}" overlaps with ${partners.join(', ')} (max ${Math.round(entry.maxScore * 100)}%) and lacks explicit negative-boundary cues (e.g., "do not use for..." or "仅用于/不适用于").`,
        MAX_MESSAGE_LEN,
      ),
      locations: [{ path: entry.skill.canonical.path, line: 1 }],
      evidence: clip(`partners=[${partners.join(', ')}], maxScore=${round3(entry.maxScore)}`, MAX_EVIDENCE_LEN),
      suggestion: i18n.remediationSummary,
      estimatedStartupTokensSaved: 0,
      estimatedOnDemandTokensSaved: 0,
    });
  }

  return { collisions, findings };
}
