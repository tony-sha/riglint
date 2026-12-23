import { detectInventoryLocale, getPolicyDomainLabel, getRuleI18n } from '../i18n/index.js';
import { RULE_METADATA } from '../types/index.js';
import type { Finding, InstructionFile, ReportLocale, RigInventory } from '../types/index.js';
import { redactText, scanMarkdown, shortHash } from '../utils/index.js';

type PolicyDomain =
  | 'pkg-manager'
  | 'js-test-runner'
  | 'py-test-runner'
  | 'commit-autonomy'
  | 'response-language'
  | 'git-merge-strategy';

interface PolicyDirective {
  domain: PolicyDomain;
  polarity: 'require' | 'forbid';
  value: string;
  file: InstructionFile;
  line: number;
  snippet: string;
}

const MAX_MESSAGE_LEN = 320;
const MAX_EVIDENCE_LEN = 240;

const EN_FORBID_RE = /\b(?:never|do\s+not|don['’]t|avoid|forbid|forbidden|ban|banned|must\s+not|should\s+not|no\s+longer\s+use|stop\s+using|prohibit)\b/i;
const ZH_FORBID_RE = /(?:禁止|不要|严禁|切勿|避免|不允许|不得|勿用|不用)/;
const EN_REQUIRE_RE = /\b(?:always|must|strictly|only|prefer|use|run|default\s+to|stick\s+to|switch\s+to|standardize\s+on|choose|reply|respond|answer|communicate)\b/i;
const ZH_REQUIRE_RE = /(?:必须|始终|统一|请使用|使用|优先|默认|仅使用|只用|改用|采用|回复|回答|交流)/;

const PKG_EXCLUDE_CMDS_RE = /\b(?:npx|npm\s+(?:publish|view|pack|login|logout|whoami|audit|info|access|owner|tag|version|deprecate|token)|pnpm\s+dlx|bunx)\b/gi;
const COMMIT_OBJECT_EXCLUSION_RE =
  /\b(?:secrets?|credentials?|passwords?|api\s*keys?|keys?|tokens?|\.env(?:\.[a-z]+)?|directly\s+to|to\s+main|to\s+master|node_modules|build|dist|artifacts?|lockfiles?|generated\s+files?)\b|(?:敏感|密钥|密码|凭据|环境变量|直接提交到|推送到)/i;
const LANG_CLAUSE_EXCLUSION_RE =
  /\b(?:code|comments?|commits?|pr\b|prs\b|pull\s+requests?|docs?|documentation|readme|identifiers?|variables?|logs?|errors?|api\b|issues?|tickets?|branches?|filenames?)\b|(?:代码|注释|提交|文档|变量|日志|报错|接口|分支|文件名)/i;

const EN_REPLY_LANG_RE =
  /\b(?:(?:always|must|please|strictly|default\s+to)\s+)?(?:reply|respond|answer|communicate|talk)\s+(?:to\s+(?:the\s+)?user\s+)?(?:in|using)\s+(chinese|simplified\s+chinese|english|zh(?:-cn)?|en)\b|\bresponse\s+language\s*(?::|is|must\s+be|should\s+be)\s*(chinese|simplified\s+chinese|english|zh(?:-cn)?|en)\b/i;
const EN_FORBID_REPLY_LANG_RE =
  /\b(?:never|do\s+not|don['’]t|avoid)\s+(?:reply|respond|answer|communicate|talk)\s+(?:to\s+(?:the\s+)?user\s+)?(?:in|using)\s+(chinese|simplified\s+chinese|english|zh(?:-cn)?|en)\b/i;

const ZH_REPLY_LANG_RE =
  /(?:(?:始终|必须|统一|请|默认)\s*)?(?:用|使用)\s*(中文|简体中文|英文|英语)\s*(?:回复|回答|交流|向用户回复|输出给用户)|(?:回复|回答)(?:用户)?\s*(?:时)?(?:必须|始终|统一|请|默认)?\s*(?:用|使用)\s*(中文|简体中文|英文|英语)/;
const ZH_FORBID_REPLY_LANG_RE =
  /(?:禁止|不要|严禁|切勿|避免)\s*(?:用|使用)\s*(中文|简体中文|英文|英语)\s*(?:回复|回答|交流)/;

const DOMAIN_LABELS: Readonly<Record<PolicyDomain, string>> = Object.freeze({
  'pkg-manager': 'package manager',
  'js-test-runner': 'JS/TS test runner',
  'py-test-runner': 'Python test runner',
  'commit-autonomy': 'commit autonomy',
  'response-language': 'response language',
  'git-merge-strategy': 'git merge strategy',
});

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

function stripQuotedExamples(line: string): string {
  // Strip double-quoted prose examples and curly-quoted examples
  let out = line.replace(/"[^"\n]{1,200}"/g, ' ');
  out = out.replace(/“[^”\n]{1,200}”/g, ' ');
  out = out.replace(/‘[^’\n]{1,200}’/g, ' ');
  // Strip single-quoted examples ONLY when not inside contractions (e.g. don't)
  out = out.replace(/(^|[\s,;:(\[{])'[^'\n]{1,200}'(?=$|[\s,;:.!?)\]}])/g, '$1 ');
  return out;
}

function splitClauses(line: string): string[] {
  // Split sentence into independent policy clauses while preserving negation separation
  // e.g. "Always use pnpm, never use npm" -> ["Always use pnpm", "never use npm"]
  // e.g. "Reply in Chinese; write code comments in English" -> two separate clauses
  return line
    .split(/(?<=[。！？；])\s*|(?<=[.!?;])(?:\s+|$)|,(?!\s*(?:not|instead\s+of|rather\s+than)\b)\s*|[，；;]+|\s+\b(?:but|instead(?!\s+of\b)|whereas|however|and\s+never|and\s+do\s+not|and\s+don['’]t)\b\s+/i)
    .map((c) => c.trim().replace(/[.!?;。！？；]+$/g, '').trim())
    .filter((c) => c.length > 0);
}

function hasWordToken(text: string, token: string): boolean {
  const re = new RegExp(`(?<![A-Za-z0-9._-])${token}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'i');
  return re.test(text);
}

function normalizeLang(raw: string): 'zh' | 'en' {
  const low = raw.toLowerCase();
  if (low.includes('chinese') || low.startsWith('zh') || low.includes('中文')) return 'zh';
  return 'en';
}

function detectPolarity(clause: string): 'require' | 'forbid' | null {
  if (EN_FORBID_RE.test(clause) || ZH_FORBID_RE.test(clause)) return 'forbid';
  if (EN_REQUIRE_RE.test(clause) || ZH_REQUIRE_RE.test(clause)) return 'require';
  return null;
}

// --- Negation-scope-aware tool attribution (RL-CON-01 precision) ---
// A negation only governs the object it dominates. "Do not run bun run build"
// bans a *specific script* and must not generalize to forbid(bun); only a
// direct ban of the tool itself ("never use npm", "禁止使用 yarn") emits
// forbid(tool). When the governing scope is unclear we prefer not to report.

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface ToolHit {
  tool: string;
  end: number;
}

function findToolHits(text: string, tools: readonly string[]): ToolHit[] {
  const hits: ToolHit[] = [];
  for (const tool of tools) {
    const re = new RegExp(
      `(?<![A-Za-z0-9._-])${escapeRegExp(tool)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
      'gi',
    );
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      hits.push({ tool, end: m.index + m[0].length });
    }
  }
  return hits;
}

// A tool mention expanded into a concrete subcommand/script invocation, e.g.
// "bun run build", "npm exec vitest", "pnpm dlx tsc", "npm ci", "npm i".
// Such a mention names a command rather than the tool itself, so a negation
// over it is script-scoped. The short aliases "ci" and "i" are common npm
// install-style invocations and must be recognised too.
const SPECIFIC_COMMAND_TAIL_RE =
  /^\s+(?:run|exec|x|dlx|test|t|start|dev|build|add|install|i|ci|rebuild|dedupe|prune|restart|stop|rm|unlink|up|remove|uninstall|update|upgrade|publish|pack|create|init|link|why|list|ls|outdated|audit|cache|version|view|info|config|login|logout|whoami|search|doctor|fund|docs|edit|prefix|root|bin|explore)\b/i;

function hasSpecificCommandTail(text: string, toolEnd: number): boolean {
  return SPECIFIC_COMMAND_TAIL_RE.test(text.slice(toolEnd));
}

// Tools with at least one bare (non-command) occurrence in the span.
function bareToolsInSpan(span: string, tools: readonly string[]): string[] {
  const bare = new Set<string>();
  for (const hit of findToolHits(span, tools)) {
    if (!hasSpecificCommandTail(span, hit.end)) bare.add(hit.tool);
  }
  return [...bare];
}

// Tight English frame: a negation word immediately followed (modulo a short
// adverb) by a tool-use verb. The adjacency is deliberate: "Never edit or
// sync ... — run bun ..." must not bridge "Never" across other verbs to bun.
const EN_DIRECT_BAN_FRAME_RE =
  /\b(?:never|do\s+not|don['’]?t|must\s+not|should\s+not|would\s+not|will\s+not|cannot|can\s+not|avoid|prohibit(?:ed|s)?|forbid(?:s|den)?|banned?|no\s+longer|stop)\b(?:\s+(?:always|ever|directly|explicitly|locally|globally|also))?\s+(?:use|using|run|running|invoke|invoking|execute|executing|install|installing|rely\s+on|depend(?:ing)?\s+on|choose|choosing|pick|picking|adopt|adopting|switch\s+to|stick\s+with)\b/gi;

// Strong English ban verbs that may bind the tool directly with no use verb
// ("Ban npm.", "Forbid npm.", "Prohibit npm.", "Banned npm.",
// "Avoid npm at all costs.", "Ban using npm" is covered via the region after
// the verb). Deliberately excludes the broad negators "never" / "do not" /
// "don't": those stay frame-governed so "Never edit X" or "Do not apply Y"
// cannot bridge across unrelated verbs to a package manager.
const EN_DIRECT_BAN_NO_VERB_RE =
  /\b(?:avoid(?:s|ed)?|ban(?:s|ned)?|forbid(?:s|den)?|prohibit(?:s|ed)?)\b/gi;

// The object region after a ban verb ends at a subordinate/new predicate or
// punctuation, so a later positive clause cannot be pulled into the ban.
// "instead of"/"rather than" mark the preferred alternative: only the tool
// before the marker is banned ("Ban yarn instead of npm" bans yarn, not npm).
const BAN_OBJECT_REGION_STOP_RE =
  /\s+(?:unless|because|since|although|though|but|however|if|when|whenever|while|whereas|therefore|thus|after|before|instead\s+of|rather\s+than)\b|and\s+(?:always|must|prefer|strictly|only|use|using|run|running|install|choose|choosing|stick|switch|adopt)\b|[;:—–()[\]{}]/i;

// Chinese contrast boundary: "禁止使用 yarn 而不是 npm" bans only yarn; the
// tool after 而不是/而非 is the preferred alternative and must be excluded.
const ZH_CONTRAST_STOP_RE = /而不是|而非|而不用|而不要|而不是用/;

const ZH_DIRECT_BAN_FRAME_RE =
  /(?:禁止|严禁|不要|切勿|请勿|不得|不允许|不许|避免)\s*(?:使用|用|运行|跑|执行|安装|选择|采用|依赖)/g;

// Strong Chinese negators may also bind the tool directly with no use verb
// ("禁止 yarn"). We deliberately omit the weaker/ambiguous "避免/不要" here.
const ZH_DIRECT_BAN_NO_VERB_RE = /(?:禁止|严禁|切勿|请勿|不得|不允许|不许)\s*/g;

function directBannedTools(clause: string, tools: readonly string[]): string[] {
  const banned = new Set<string>();

  EN_DIRECT_BAN_FRAME_RE.lastIndex = 0;
  let frame: RegExpExecArray | null;
  while ((frame = EN_DIRECT_BAN_FRAME_RE.exec(clause)) !== null) {
    const regionStart = frame.index + frame[0].length;
    let regionEnd = clause.length;
    const stop = BAN_OBJECT_REGION_STOP_RE.exec(clause.slice(regionStart));
    if (stop) regionEnd = regionStart + stop.index;
    const region = clause.slice(regionStart, regionEnd);
    for (const hit of findToolHits(region, tools)) {
      if (hasSpecificCommandTail(region, hit.end)) continue;
      banned.add(hit.tool);
    }
  }

  EN_DIRECT_BAN_NO_VERB_RE.lastIndex = 0;
  let noVerb: RegExpExecArray | null;
  while ((noVerb = EN_DIRECT_BAN_NO_VERB_RE.exec(clause)) !== null) {
    const regionStart = noVerb.index + noVerb[0].length;
    let regionEnd = clause.length;
    const stop = BAN_OBJECT_REGION_STOP_RE.exec(clause.slice(regionStart));
    if (stop) regionEnd = regionStart + stop.index;
    const region = clause.slice(regionStart, regionEnd);
    for (const hit of findToolHits(region, tools)) {
      if (hasSpecificCommandTail(region, hit.end)) continue;
      banned.add(hit.tool);
    }
  }

  ZH_DIRECT_BAN_FRAME_RE.lastIndex = 0;
  let zhFrame: RegExpExecArray | null;
  while ((zhFrame = ZH_DIRECT_BAN_FRAME_RE.exec(clause)) !== null) {
    const regionStart = zhFrame.index + zhFrame[0].length;
    let regionEnd = clause.length;
    const contrast = ZH_CONTRAST_STOP_RE.exec(clause.slice(regionStart));
    if (contrast) regionEnd = regionStart + contrast.index;
    const region = clause.slice(regionStart, regionEnd);
    for (const hit of findToolHits(region, tools)) {
      if (hasSpecificCommandTail(region, hit.end)) continue;
      banned.add(hit.tool);
    }
  }

  // "禁止 yarn" style: negator directly adjacent to the tool token.
  for (const tool of tools) {
    ZH_DIRECT_BAN_NO_VERB_RE.lastIndex = 0;
    let neg: RegExpExecArray | null;
    while ((neg = ZH_DIRECT_BAN_NO_VERB_RE.exec(clause)) !== null) {
      const afterNeg = neg.index + neg[0].length;
      if (clause.slice(afterNeg).startsWith(tool)) {
        const toolEnd = afterNeg + tool.length;
        if (!hasSpecificCommandTail(clause, toolEnd)) banned.add(tool);
      }
    }
  }

  return [...banned];
}

function extractDirectivesFromClause(
  rawClause: string,
  file: InstructionFile,
  line: number,
  out: PolicyDirective[],
): void {
  const clause = rawClause.trim();
  if (clause.length < 4) return;
  const snippet = clip(redactText(clause), 100);

  // 1. pkg-manager (exclude npx / npm publish / npm view / filenames like pnpm-lock.yaml or .npmrc)
  const pkgClause = clause.replace(PKG_EXCLUDE_CMDS_RE, ' ');
  const pkgPolarity = detectPolarity(pkgClause);
  const pkgManagers: readonly string[] = ['pnpm', 'npm', 'yarn', 'bun'];
  if (pkgPolarity === 'forbid') {
    // Only direct tool bans qualify; a negated specific script command does not
    // generalize to the package manager itself.
    for (const pm of directBannedTools(pkgClause, pkgManagers)) {
      out.push({ domain: 'pkg-manager', polarity: 'forbid', value: pm, file, line, snippet });
    }
  } else if (pkgPolarity === 'require') {
    // Only split inline negation ("use pnpm not npm" / "use pnpm instead of npm").
    const negSplit = /\b(?:instead\s+of|rather\s+than|not)\b/i.exec(pkgClause);
    const posPart = negSplit ? pkgClause.slice(0, negSplit.index) : pkgClause;
    const negPart = negSplit ? pkgClause.slice(negSplit.index + negSplit[0].length) : '';
    for (const pm of pkgManagers) {
      if (hasWordToken(posPart, pm)) {
        out.push({ domain: 'pkg-manager', polarity: 'require', value: pm, file, line, snippet });
      }
    }
    // Inline-contrasted tools are banned only when the negated object is the
    // bare tool; "not bun run build" is a script-scoped negation, not forbid(bun).
    if (negPart) {
      for (const pm of bareToolsInSpan(negPart, pkgManagers)) {
        out.push({ domain: 'pkg-manager', polarity: 'forbid', value: pm, file, line, snippet });
      }
    }
  }

  // 2. js-test-runner (strictly separate from Python test runners)
  const jsRunners: readonly string[] = ['vitest', 'jest', 'mocha'];
  const jsPolarity = detectPolarity(clause);
  if (jsPolarity === 'forbid') {
    for (const runner of directBannedTools(clause, jsRunners)) {
      out.push({ domain: 'js-test-runner', polarity: 'forbid', value: runner, file, line, snippet });
    }
  } else if (jsPolarity === 'require') {
    const negSplit = /\b(?:instead\s+of|rather\s+than|not)\b/i.exec(clause);
    const posPart = negSplit ? clause.slice(0, negSplit.index) : clause;
    const negPart = negSplit ? clause.slice(negSplit.index + negSplit[0].length) : '';
    for (const runner of jsRunners) {
      if (hasWordToken(posPart, runner)) {
        out.push({ domain: 'js-test-runner', polarity: 'require', value: runner, file, line, snippet });
      }
    }
    if (negPart) {
      for (const runner of bareToolsInSpan(negPart, jsRunners)) {
        out.push({ domain: 'js-test-runner', polarity: 'forbid', value: runner, file, line, snippet });
      }
    }
  }

  // 3. py-test-runner
  const pyRunners: readonly string[] = ['pytest', 'unittest'];
  if (jsPolarity === 'forbid') {
    for (const runner of directBannedTools(clause, pyRunners)) {
      out.push({ domain: 'py-test-runner', polarity: 'forbid', value: runner, file, line, snippet });
    }
  } else if (jsPolarity === 'require') {
    const negSplit = /\b(?:instead\s+of|rather\s+than|not)\b/i.exec(clause);
    const posPart = negSplit ? clause.slice(0, negSplit.index) : clause;
    const negPart = negSplit ? clause.slice(negSplit.index + negSplit[0].length) : '';
    for (const runner of pyRunners) {
      if (hasWordToken(posPart, runner)) {
        out.push({ domain: 'py-test-runner', polarity: 'require', value: runner, file, line, snippet });
      }
    }
    if (negPart) {
      for (const runner of bareToolsInSpan(negPart, pyRunners)) {
        out.push({ domain: 'py-test-runner', polarity: 'forbid', value: runner, file, line, snippet });
      }
    }
  }

  // 4. commit-autonomy (exclude secrets, .env, keys, tokens, directly to main/master, build artifacts)
  if (!COMMIT_OBJECT_EXCLUSION_RE.test(clause)) {
    const forbidAutoCommit =
      /\b(?:never\s+(?:auto[-\s]?)?commit|do\s+not\s+(?:auto[-\s]?)?commit|don['’]t\s+(?:auto[-\s]?)?commit|ask\s+(?:the\s+user\s+)?before\s+committing|wait\s+for\s+(?:approval|confirmation)\s+before\s+committing|no\s+auto[-\s]?commit)\b|(?:不要自动提交|禁止自动提交|严禁自动提交|未经允许不要提交|未经确认不要提交|提交前(?:必须|请)?(?:确认|询问))/i;
    const requireAutoCommit =
      /\b(?:always\s+(?:auto[-\s]?)?commit|auto[-\s]?commit(?:\s+(?:changes|after|when))?|automatically\s+commit|commit\s+automatically|commit\s+after\s+(?:every|each)\s+(?:edit|change|task))\b|(?:自动提交|始终自动提交|每次修改后(?:自动)?提交|完成后自动提交)/i;

    if (forbidAutoCommit.test(clause)) {
      out.push({ domain: 'commit-autonomy', polarity: 'forbid', value: 'auto-commit', file, line, snippet });
    } else if (requireAutoCommit.test(clause) && !EN_FORBID_RE.test(clause) && !ZH_FORBID_RE.test(clause)) {
      out.push({ domain: 'commit-autonomy', polarity: 'require', value: 'auto-commit', file, line, snippet });
    }
  }

  // 5. response-language (strict user-reply framing; exclude code/comment/commit/PR/doc/README/log clauses)
  if (!LANG_CLAUSE_EXCLUSION_RE.test(clause)) {
    const enForbid = EN_FORBID_REPLY_LANG_RE.exec(clause);
    const zhForbid = ZH_FORBID_REPLY_LANG_RE.exec(clause);
    if (enForbid) {
      out.push({
        domain: 'response-language',
        polarity: 'forbid',
        value: normalizeLang(enForbid[1]),
        file,
        line,
        snippet,
      });
    } else if (zhForbid) {
      out.push({
        domain: 'response-language',
        polarity: 'forbid',
        value: normalizeLang(zhForbid[1]),
        file,
        line,
        snippet,
      });
    } else {
      const enReq = EN_REPLY_LANG_RE.exec(clause);
      const zhReq = ZH_REPLY_LANG_RE.exec(clause);
      if (enReq) {
        const lang = normalizeLang(enReq[1] || enReq[2]);
        out.push({ domain: 'response-language', polarity: 'require', value: lang, file, line, snippet });
      } else if (zhReq) {
        const lang = normalizeLang(zhReq[1] || zhReq[2]);
        out.push({ domain: 'response-language', polarity: 'require', value: lang, file, line, snippet });
      }
    }
  }

  // 6. git-merge-strategy (squash | rebase | merge-commit)
  const mergePolarity = detectPolarity(clause);
  if (mergePolarity) {
    const isSquash = /\bsquash(?:\s+and\s+merge|\s+merge|\s+all|\s+prs?|\s+pull\s+requests?)?\b|squash\s*合并/i.test(clause);
    const isRebase = /\brebase(?:\s+merge|\s+all|\s+prs?|\s+pull\s+requests?|\s+onto)?\b|变基|rebase\s*合并/i.test(clause);
    const isMergeCommit = /\b(?:merge\s+commit|--no-ff|no-ff\s+merge)\b|合并提交/i.test(clause);

    // Avoid matching casual non-policy mentions of "rebase" without merge/PR framing unless imperative
    const hasGitContext = /\b(?:merg(?:e|ing)|prs?|pull\s+requests?|branch(?:es)?|strateg(?:y|ies)|commits?|git|squash|rebase|no-ff)\b|合并|变基|提交|分支/i.test(clause);
    if (hasGitContext) {
      if (isSquash && !/\bmerge\s+squash\s+commit\b/i.test(clause)) {
        out.push({ domain: 'git-merge-strategy', polarity: mergePolarity, value: 'squash', file, line, snippet });
      }
      if (isRebase) {
        out.push({ domain: 'git-merge-strategy', polarity: mergePolarity, value: 'rebase', file, line, snippet });
      }
      if (isMergeCommit) {
        out.push({ domain: 'git-merge-strategy', polarity: mergePolarity, value: 'merge-commit', file, line, snippet });
      }
    }
  }
}

function normalizeDir(dir: string): string {
  const posix = dir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return posix === '.' ? '' : posix;
}

function isDirAncestorOrEqual(parent: string, child: string): boolean {
  const p = normalizeDir(parent);
  const c = normalizeDir(child);
  if (p === '') return true;
  if (p === c) return true;
  return c.startsWith(p + '/');
}

function classifyScopeRelation(a: InstructionFile, b: InstructionFile): 'error' | 'info' | 'skip' {
  if (a.path === b.path) return 'error';
  if (a.scope === 'global' && b.scope === 'global') {
    return a.tier === 'always-loaded' && b.tier === 'always-loaded' ? 'error' : 'info';
  }
  if (a.scope !== b.scope) {
    // Project intentionally overrides global -> downgrade to info (0 penalty)
    return 'info';
  }
  // Both project scope
  if (a.tier === 'always-loaded' && b.tier === 'always-loaded') return 'error';
  if (a.tier === 'conditional' && b.tier === 'conditional') {
    // Two disjoint conditional subdirs are NOT compared
    if (isDirAncestorOrEqual(a.relDir, b.relDir) || isDirAncestorOrEqual(b.relDir, a.relDir)) {
      return a.relDir === b.relDir ? 'error' : 'info';
    }
    return 'skip';
  }
  // One always-loaded project root file + one conditional subdir file -> intentional override info
  return 'info';
}

function isContradictory(a: PolicyDirective, b: PolicyDirective): boolean {
  if (a.domain !== b.domain) return false;
  if (a.polarity === 'require' && b.polarity === 'require' && a.value !== b.value) return true;
  if (a.polarity === 'require' && b.polarity === 'forbid' && a.value === b.value) return true;
  if (a.polarity === 'forbid' && b.polarity === 'require' && a.value === b.value) return true;
  return false;
}

function formatDirective(d: PolicyDirective): string {
  return `${d.polarity}(${d.value})`;
}

export function analyzeContradictions(inventory: RigInventory, localeArg?: ReportLocale): Finding[] {
  const locale: ReportLocale = localeArg ?? detectInventoryLocale(inventory);
  const isZh = locale === 'zh-CN';
  const directives: PolicyDirective[] = [];
  const sortedFiles = [...inventory.instructions].sort(
    (a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path),
  );

  for (const file of sortedFiles) {
    if (!file.content) continue;
    const scanned = scanMarkdown(file.content);
    const lines = scanned.policyText.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const cleaned = stripQuotedExamples(lines[i]).trim();
      if (!cleaned) continue;
      // Skip markdown table headers/separators
      if (/^\|[\s:-]+\|/.test(cleaned)) continue;
      const clauses = splitClauses(cleaned);
      for (const clause of clauses) {
        extractDirectivesFromClause(clause, file, i + 1, directives);
      }
    }
  }

  const seenConflicts = new Set<string>();
  const findings: Finding[] = [];
  const meta = RULE_METADATA['RL-CON-01'];
  const i18n = getRuleI18n('RL-CON-01', locale);

  for (let i = 0; i < directives.length; i++) {
    for (let j = i + 1; j < directives.length; j++) {
      const a = directives[i];
      const b = directives[j];
      if (!isContradictory(a, b)) continue;

      const severity = classifyScopeRelation(a.file, b.file);
      if (severity === 'skip') continue;

      const [first, second] =
        cmpStr(a.file.path, b.file.path) < 0 || (a.file.path === b.file.path && a.line <= b.line)
          ? [a, b]
          : [b, a];

      const dKey = [formatDirective(first), formatDirective(second)].sort(cmpStr).join(' vs ');
      const dedupeKey = `${first.domain}:${dKey}:${first.file.path}:${second.file.path}`;
      if (seenConflicts.has(dedupeKey)) continue;
      seenConflicts.add(dedupeKey);

      const overrideNote =
        severity === 'info'
          ? (isZh ? '（作用域覆盖：项目或子目录覆盖了更宽泛的规则）' : ' (scoped override: project/subdirectory overrides broader rule)')
          : '';
      const locations =
        first.file.path === second.file.path && first.line === second.line
          ? [{ path: first.file.path, line: first.line }]
          : [
              { path: first.file.path, line: first.line },
              { path: second.file.path, line: second.line },
            ];

      findings.push({
        id: shortHash(`RL-CON-01:${dedupeKey}`),
        ruleId: 'RL-CON-01',
        pillar: meta.pillar,
        severity,
        title: i18n.title,
        message: clip(
          isZh
            ? `${getPolicyDomainLabel(first.domain, locale)}策略指令冲突${overrideNote}：${first.file.path}:${first.line} 为 ${formatDirective(first)}，而 ${second.file.path}:${second.line} 为 ${formatDirective(second)}。`
            : `Conflicting ${DOMAIN_LABELS[first.domain]} directives${overrideNote}: ${formatDirective(first)} in ${first.file.path}:${first.line} vs ${formatDirective(second)} in ${second.file.path}:${second.line}.`,
          MAX_MESSAGE_LEN,
        ),
        locations,
        evidence: clip(`${first.snippet} | ${second.snippet}`, MAX_EVIDENCE_LEN),
        suggestion:
          severity === 'info'
            ? (isZh
                ? '请确认该作用域覆盖是否符合预期；如非有意覆盖，请统一两个文件中的策略。'
                : 'Verify the scoped override is intentional; if not, align both files on one policy.')
            : i18n.remediationSummary,
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      });
    }
  }

  return findings;
}
