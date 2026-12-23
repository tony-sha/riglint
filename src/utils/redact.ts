// Default-on redaction for paths, secrets, tokens, URLs, and RigLintReport objects (browser-safe ES2022)

import type { RedactOptions, RigLintReport } from '../types/index.js';

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PEM_CLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s:@"'<>]+(?::[^/\s@"'<>]*)?@/g;
// Sensitive key names, including prefixed/suffixed snake_case forms,
// camelCase boundaries (openaiApiKey, myAccessToken), dot/numeric suffixes
// (password.raw, secret123), and short values. Candidate keys are validated
// in JS so ordinary words such as "monkey" are not misclassified.
const SENSITIVE_KEY_TOKENS = new Set([
  'password',
  'passwd',
  'pwd',
  'token',
  'secret',
  'credential',
  'credentials',
  'authorization',
  'signature',
  'sig',
  'key',
]);
const SENSITIVE_KEY_JOINED = new Set([
  'apikey',
  'accesstoken',
  'authtoken',
  'refreshtoken',
  'sessiontoken',
  'idtoken',
  'clientsecret',
  'jwtsecret',
  'secretkey',
  'privatekey',
]);
const SENSITIVE_KEY_SUFFIXES = [
  'password',
  'passwd',
  'credential',
  'credentials',
  'secret',
  'token',
  'authorization',
  'signature',
];

function splitKeyNameTokens(rawKey: string): string[] {
  const cleaned = rawKey.replace(/^\\?["']|\\?["']$/g, '');
  if (!cleaned) return [];
  const tokens: string[] = [];
  const parts = cleaned.split(/[_.-]+/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const split = part
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([A-Za-z])(\d)/g, '$1 $2')
      .replace(/(\d)([A-Za-z])/g, '$1 $2')
      .split(/\s+/);
    for (let j = 0; j < split.length; j++) {
      if (split[j]) tokens.push(split[j].toLowerCase());
    }
  }
  return tokens;
}

export function isSensitiveKeyName(rawKey: string): boolean {
  const tokens = splitKeyNameTokens(rawKey);
  if (tokens.length === 0) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (SENSITIVE_KEY_TOKENS.has(tokens[i])) return true;
  }
  const joined = tokens.join('');
  if (SENSITIVE_KEY_JOINED.has(joined)) return true;
  for (let i = 0; i < SENSITIVE_KEY_SUFFIXES.length; i++) {
    if (joined.endsWith(SENSITIVE_KEY_SUFFIXES[i])) return true;
  }
  return false;
}
const SLACK_WEBHOOK_RE = /\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]+/g;
const TELEGRAM_BOT_RE = /\/bot\d+:[A-Za-z0-9_-]{8,}(?=\/|$|\?|#|\s|["'<>])/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

const TOKEN_PREFIX_RES: readonly RegExp[] = [
  /(?<![A-Za-z0-9_])sk-ant-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_])sk-proj-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_])(?:sk_live_|pk_live_)[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9_])whsec_[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_])AIza[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{12,}/g,
  /(?<![A-Za-z0-9_])gh[posru]_[A-Za-z0-9]{12,}/g,
  /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9_])xox[bpas]-[A-Za-z0-9-]{8,}/g,
  /(?<![A-Za-z0-9_])xapp-[A-Za-z0-9-]{8,}/g,
  /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{12,}/g,
  /(?<![A-Za-z0-9_])pypi-[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{12,}/g,
  /(?<![A-Za-z0-9_])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])dop_v1_[A-Za-z0-9]{12,}/g,
  /(?<![A-Za-z0-9_])SG\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

// Key-value secrets are matched case-insensitively, including JSON/quoted keys
// (plus backslash-escaped JSON quotes), camelCase/dot/numeric key names, and
// short values. Placeholder keys (including bare [REDACTED]) are also handled
// so earlier literal replacement cannot expose "=<secret>" text.
const KV_SECRET_RE =
  /(?<![A-Za-z0-9_])((?:\\?["'])?([A-Za-z0-9_.-]+)(?:\\?["'])?[ \t]*[:=][ \t]*)(?:"((?!\[REDACTED)[^"\r\n]*)"|'((?!\[REDACTED)[^'\r\n]*)'|\\"((?!\[REDACTED)[^"\\\r\n]*)\\"|((?!\\?\[REDACTED)(?!\\")(?!\\')[^\s"',;}&#\]]+))/gi;
const PLACEHOLDER_KV_RE =
  /((?:\\?["'])?\[REDACTED(?:_[A-Z0-9_]+)?\](?:\\?["'])?[ \t]*[:=][ \t]*)(?:"((?!\[REDACTED)[^"\r\n]*)"|'((?!\[REDACTED)[^'\r\n]*)'|\\"((?!\[REDACTED)[^"\\\r\n]*)\\"|((?!\\?\[REDACTED)(?!\\")(?!\\')[^\s"',;}&#\]]+))/g;

function formatKvReplacement(
  prefix: string,
  dqVal: string | undefined,
  sqVal: string | undefined,
  escDqVal: string | undefined,
  rawVal: string | undefined,
): string {
  if (dqVal !== undefined) return `${prefix}"[REDACTED]"`;
  if (sqVal !== undefined) return `${prefix}'[REDACTED]'`;
  if (escDqVal !== undefined) return `${prefix}\\"[REDACTED]\\"`;
  return `${prefix}[REDACTED]`;
}

function replaceSensitiveKvText(text: string): string {
  const re = KV_SECRET_RE;
  re.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const prefix = match[1];
    const key = match[2];
    if (!isSensitiveKeyName(key)) {
      // Do not consume a non-sensitive key's value: a nested sensitive
      // key=value (for example after "Note: token=...") must still match.
      re.lastIndex = match.index + prefix.length;
      continue;
    }
    out += text.slice(cursor, match.index);
    out += formatKvReplacement(prefix, match[3], match[4], match[5], match[6]);
    cursor = match.index + match[0].length;
  }
  re.lastIndex = 0;
  return out + text.slice(cursor);
}

function replacePlaceholderKv(
  match: string,
  prefix: string,
  dqVal: string | undefined,
  sqVal: string | undefined,
  escDqVal: string | undefined,
  rawVal: string | undefined,
): string {
  if (!/\[REDACTED(?:_[A-Z0-9_]+)?\]/i.test(prefix)) return match;
  return formatKvReplacement(prefix, dqVal, sqVal, escDqVal, rawVal);
}

// URL-encoded home paths: %2FUsers%2F<user>, %2Fhome%2F<user>, C%3A%5CUsers%5C<user>, C%3A%2FUsers%2F<user>
const URL_ENCODED_POSIX_HOME_RE = /%2[fF](?:Users|home)%2[fF](?:(?!%2[fF]|%20)[^/\s"'<>?,;&#)])+/g;
const URL_ENCODED_WIN_HOME_RE =
  /[A-Za-z]%3[aA](?:%5[cC]|%2[fF])[Uu]sers(?:%5[cC]|%2[fF])(?:(?!%5[cC]|%2[fF]|%20)[^/\s"'<>?,;&#)])+/g;

// WSL & MSYS paths
const WSL_HOME_RE = /(^|[\s"'`(=:,;])\/mnt\/[a-zA-Z]\/[Uu]sers\/[^/\s"'<>?,;:)]+/g;
const MSYS_HOME_RE = /(^|[\s"'`(=:,;])\/[a-zA-Z]\/[Uu]sers\/[^/\s"'<>?,;:)]+/g;

// Windows paths (double backslash, single backslash, forward slash) — case-insensitive
const WIN_DBL_HOME_RE = /(^|[\s"'`(=:,;])[A-Za-z]:\\\\[Uu]sers\\\\[^\\\s"'<>?,;:)]+/g;
const WIN_SGL_HOME_RE = /(^|[\s"'`(=:,;])[A-Za-z]:\\[Uu]sers\\[^\\\s"'<>?,;:)]+/g;
const WIN_FWD_HOME_RE = /(^|[\s"'`(=:,;])[A-Za-z]:\/[Uu]sers\/[^/\s"'<>?,;:)]+/g;

// UNC paths (escaped \\\\server\\share\\... and standard \\server\share\...)
const UNC_DBL_RE = /(^|[\s"'`(=:,;])\\\\\\\\[A-Za-z0-9._-]+\\\\[A-Za-z0-9.$_-]+(?:\\\\[^\s"'<>?,;:)]*)?/g;
const UNC_SGL_RE = /(^|[\s"'`(=:,;])\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9.$_-]+(?:\\[^\s"'<>?,;:)]*)?/g;

// POSIX home paths (/Users/<user> or /home/<user>, including end-of-string without trailing slash)
const POSIX_HOME_RE = /(^|[\s"'`(=:,;])\/(?:Users|home)\/[^/\s"'<>?,;:)]+/g;

function normalizeHomeVariants(homeDir: string): string[] {
  const trimmed = homeDir.replace(/[\\/]+$/, '');
  if (!trimmed) return [];
  const posix = trimmed.replace(/\\/g, '/');
  const winSingle = trimmed.replace(/\//g, '\\');
  const winDouble = winSingle.replace(/\\/g, '\\\\');
  const set = new Set<string>([trimmed, posix, winSingle, winDouble]);
  return Array.from(set).filter((v) => v.length >= 2);
}

export function redactText(text: string, opts?: RedactOptions): string {
  if (!text) return text;
  let out = text;

  // 1) PEM private keys
  out = out.replace(PEM_CLOSED_RE, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(PEM_UNCLOSED_RE, '[REDACTED_PRIVATE_KEY]');

  // 2) Bare JWTs
  out = out.replace(JWT_RE, '[REDACTED_JWT]');

  // 3) URL userinfo (sensitive query params are covered by key-value matching)
  out = out.replace(URL_USERINFO_RE, '$1***@');

  // 4) Webhook / bot secret paths
  out = out.replace(SLACK_WEBHOOK_RE, '/services/***');
  out = out.replace(TELEGRAM_BOT_RE, '/bot***');

  // 5) Authorization schemes (Bearer / Basic)
  out = out.replace(AUTH_SCHEME_RE, '$1 [REDACTED]');

  // 6) Known secret/token prefixes
  for (let i = 0; i < TOKEN_PREFIX_RES.length; i++) {
    out = out.replace(TOKEN_PREFIX_RES[i], '[REDACTED_TOKEN]');
  }

  // 7) Key-value secrets (case-insensitive, camelCase/dot/numeric keys, short
  //    and quoted/escaped-JSON values), including values following an
  //    already-redacted key.
  out = replaceSensitiveKvText(out);
  out = out.replace(PLACEHOLDER_KV_RE, replacePlaceholderKv);

  // 8) Explicit custom homeDirs (longest-first to avoid partial prefix shadowing)
  if (opts?.homeDirs && opts.homeDirs.length > 0) {
    const variants: string[] = [];
    for (let i = 0; i < opts.homeDirs.length; i++) {
      variants.push(...normalizeHomeVariants(opts.homeDirs[i]));
    }
    variants.sort((a, b) => b.length - a.length);
    for (let i = 0; i < variants.length; i++) {
      const v = variants[i];
      const escaped = escapeRegexLiteral(v);
      const re = new RegExp(`${escaped}(?=[\\\\/"'\\s),;:]|$)`, 'gi');
      out = out.replace(re, '~');
    }
  }

  // 9) URL-encoded home paths
  out = out.replace(URL_ENCODED_POSIX_HOME_RE, '~');
  out = out.replace(URL_ENCODED_WIN_HOME_RE, '~');

  // 10) WSL & MSYS paths
  out = out.replace(WSL_HOME_RE, '$1~');
  out = out.replace(MSYS_HOME_RE, '$1~');

  // 11) Windows user profile paths (double-escaped, single-escaped, forward slash)
  out = out.replace(WIN_DBL_HOME_RE, '$1~');
  out = out.replace(WIN_SGL_HOME_RE, '$1~');
  out = out.replace(WIN_FWD_HOME_RE, '$1~');

  // 12) UNC network paths
  out = out.replace(UNC_DBL_RE, '$1[REDACTED_UNC_PATH]');
  out = out.replace(UNC_SGL_RE, '$1[REDACTED_UNC_PATH]');

  // 13) POSIX home paths
  out = out.replace(POSIX_HOME_RE, '$1~');

  // 14) Explicit username inside remaining path segments
  if (opts?.username && opts.username.length >= 2) {
    const escapedUser = escapeRegexLiteral(opts.username);
    const userPathRe = new RegExp(`([\\\\/])${escapedUser}(?=[\\\\/"'\\s),;:]|$)`, 'g');
    out = out.replace(userPathRe, '$1<user>');
  }

  return out;
}

// Pure-JS URL origin + scrubbed path extractor (safe in ES2022 without DOM/Node URL global)
export function scrubUrlOriginPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(trimmed);
  if (!match) return null;

  const scheme = match[1].toLowerCase();
  const rawAuthority = match[2];
  const rawPath = match[3] || '';

  // Strip any userinfo@
  const atIdx = rawAuthority.lastIndexOf('@');
  const hostPort = atIdx >= 0 ? rawAuthority.slice(atIdx + 1) : rawAuthority;
  if (!hostPort) return null;

  // Scrub webhook/bot tokens and any embedded secrets from path; drop query and fragment completely
  let scrubbedPath = rawPath.replace(SLACK_WEBHOOK_RE, '/services/***');
  scrubbedPath = scrubbedPath.replace(TELEGRAM_BOT_RE, '/bot***');
  scrubbedPath = redactText(scrubbedPath);

  return `${scheme}://${hostPort.toLowerCase()}${scrubbedPath}`;
}

export function redactReport(report: RigLintReport, opts?: RedactOptions): RigLintReport {
  const redact = (s: string): string => redactText(s, opts);

  const redactedScore: RigLintReport['score'] = {
    total: report.score.total,
    grade: report.score.grade,
    ...(report.score.lowerBound !== undefined ? { lowerBound: report.score.lowerBound } : {}),
    ...(report.score.incomplete !== undefined ? { incomplete: report.score.incomplete } : {}),
    pillars: {
      'context-budget': { ...report.score.pillars['context-budget'] },
      'trigger-clarity': { ...report.score.pillars['trigger-clarity'] },
      'rule-hygiene': { ...report.score.pillars['rule-hygiene'] },
      'sync-structure': { ...report.score.pillars['sync-structure'] },
    },
  };
  if (report.score.staticTotal !== undefined) redactedScore.staticTotal = report.score.staticTotal;
  if (report.score.staticGrade !== undefined) redactedScore.staticGrade = report.score.staticGrade;

  const redactedTax: RigLintReport['contextTax'] = { ...report.contextTax };
  if (report.contextTax.mcpMeasurement !== undefined) {
    const m = report.contextTax.mcpMeasurement;
    const servers = m.servers.map((srv) => {
      const detail: typeof srv = {
        serverRef: srv.serverRef,
        displayPath: redact(srv.displayPath),
        transport: srv.transport,
        source: srv.source,
        staticTokens: srv.staticTokens,
        effectiveTokens: srv.effectiveTokens,
      };
      if (srv.measuredTokens !== undefined) detail.measuredTokens = srv.measuredTokens;
      if (srv.toolCount !== undefined) detail.toolCount = srv.toolCount;
      if (srv.probedAt !== undefined) detail.probedAt = redact(srv.probedAt);
      return detail;
    });
    redactedTax.mcpMeasurement = {
      schemaVersion: m.schemaVersion,
      coverage: m.coverage,
      enabledServers: m.enabledServers,
      measuredServers: m.measuredServers,
      estimatedServers: m.estimatedServers,
      probeFailedServers: m.probeFailedServers,
      unsupportedTransportServers: m.unsupportedTransportServers,
      staticMcpTokens: m.staticMcpTokens,
      staticTotalStartupTokens: m.staticTotalStartupTokens,
      measuredMcpTokens: m.measuredMcpTokens,
      estimatedUnmeasuredMcpTokens: m.estimatedUnmeasuredMcpTokens,
      effectiveMcpTokens: m.effectiveMcpTokens,
      effectiveTotalStartupTokens: m.effectiveTotalStartupTokens,
      deltaMcpTokens: m.deltaMcpTokens,
      deltaTotalStartupTokens: m.deltaTotalStartupTokens,
      effectivePctOf128k: m.effectivePctOf128k,
      effectivePctOf200k: m.effectivePctOf200k,
      effectiveCostPer1000TurnsUncachedUsd: m.effectiveCostPer1000TurnsUncachedUsd,
      effectiveCostPer1000TurnsCachedUsd: m.effectiveCostPer1000TurnsCachedUsd,
      unmatchedRecords: m.unmatchedRecords,
      staleRecords: m.staleRecords,
      ambiguousRecords: m.ambiguousRecords,
      ignoredDisabledRecords: m.ignoredDisabledRecords,
      servers,
    };
  }

  return {
    schemaVersion: report.schemaVersion,
    toolVersion: report.toolVersion,
    generatedAt: report.generatedAt,
    redacted: true,
    ...(report.locale !== undefined ? { locale: report.locale } : {}),
    mode: report.mode,
    summary: { ...report.summary },
    score: redactedScore,
    contextTax: redactedTax,
    findings: report.findings.map((f) => ({
      id: f.id,
      ruleId: f.ruleId,
      pillar: f.pillar,
      severity: f.severity,
      title: redact(f.title),
      message: redact(f.message),
      locations: f.locations.map((loc) => {
        const cloned = { path: redact(loc.path) } as { path: string; line?: number; endLine?: number };
        if (loc.line !== undefined) cloned.line = loc.line;
        if (loc.endLine !== undefined) cloned.endLine = loc.endLine;
        return cloned;
      }),
      ...(f.evidence !== undefined ? { evidence: redact(f.evidence) } : {}),
      suggestion: redact(f.suggestion),
      estimatedStartupTokensSaved: f.estimatedStartupTokensSaved,
      estimatedOnDemandTokensSaved: f.estimatedOnDemandTokensSaved,
      ...(f.aggregation !== undefined
        ? {
            aggregation: {
              total: f.aggregation.total,
              samples: f.aggregation.samples.map(redact),
              omitted: f.aggregation.omitted,
            },
          }
        : {}),
    })),
    collisions: report.collisions.map((c) => ({
      skillA: redact(c.skillA),
      skillB: redact(c.skillB),
      score: c.score,
      sharedTerms: c.sharedTerms.map(redact),
      sharedPhrases: c.sharedPhrases.map(redact),
      severity: c.severity,
      suggestion: redact(c.suggestion),
    })),
    driftMatrix: report.driftMatrix.map((row) => {
      const agents: typeof row.agents = {};
      for (const key of Object.keys(row.agents) as (keyof typeof row.agents)[]) {
        const entry = row.agents[key];
        if (entry) {
          agents[key] = {
            status: entry.status,
            hashShort: entry.hashShort,
            bytes: entry.bytes,
            path: redact(entry.path),
          };
        }
      }
      return {
        skillName: redact(row.skillName),
        scope: row.scope,
        status: row.status,
        agents,
        differingFiles: row.differingFiles.map(redact),
      };
    }),
    dietPlan: report.dietPlan.map((item) => ({
      rank: item.rank,
      ruleId: item.ruleId,
      title: redact(item.title),
      action: redact(item.action),
      startupTokensSaved: item.startupTokensSaved,
      onDemandTokensSaved: item.onDemandTokensSaved,
      severity: item.severity,
      targetPaths: item.targetPaths.map(redact),
    })),
    scanMeta: {
      scanTruncated: report.scanMeta.scanTruncated,
      skippedSymlinkEscapes: report.scanMeta.skippedSymlinkEscapes,
      skippedTooLarge: report.scanMeta.skippedTooLarge.map(redact),
    },
  };
}
