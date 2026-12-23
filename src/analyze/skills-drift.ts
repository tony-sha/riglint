import { detectInventoryLocale, getRuleI18n, getScopeLabel } from '../i18n/index.js';
import { RULE_METADATA } from '../types/index.js';
import type { AgentId, AssetScope, DriftMatrixRow, Finding, McpServerRecord, ReportLocale, RigInventory, SkillRecord } from '../types/index.js';
import { shortHash } from '../utils/index.js';
import { isIgnoredArtifactPath } from '../utils/ignore.js';

const MAX_MESSAGE_LEN = 320;
const MAX_EVIDENCE_LEN = 240;
const MAX_AGGREGATE_SAMPLES = 5;

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IGNORED_META_FILES = new Set<string>(['readme.md', 'license', '.gitkeep', '__init__.py', '.ds_store']);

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

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

function basename(posixPath: string): string {
  const idx = posixPath.lastIndexOf('/');
  return idx >= 0 ? posixPath.slice(idx + 1) : posixPath;
}

function skillRealpathKey(skill: SkillRecord): string {
  return skill.canonicalRealpathHash || `${skill.scope}:${skill.agent}:${skill.skillDirPath}`;
}

function totalBundleBytes(skill: SkillRecord): number {
  let total = 0;
  for (const f of skill.bundleFiles) {
    total += f.bytes;
  }
  return total;
}

function computeDifferingFiles(copies: readonly SkillRecord[]): string[] {
  const allPaths = new Set<string>();
  const fileMaps = copies.map((skill) => {
    const map = new Map<string, string>();
    for (const bf of skill.bundleFiles) {
      allPaths.add(bf.relPath);
      map.set(bf.relPath, bf.hash);
    }
    return map;
  });

  const differing: string[] = [];
  for (const relPath of Array.from(allPaths).sort(cmpStr)) {
    const firstHash = fileMaps[0].get(relPath);
    let same = true;
    for (let i = 1; i < fileMaps.length; i++) {
      if (fileMaps[i].get(relPath) !== firstHash) {
        same = false;
        break;
      }
    }
    if (!same) differing.push(relPath);
  }
  return differing;
}

export function analyzeSkillsAndDrift(inventory: RigInventory, localeArg?: ReportLocale): {
  driftMatrix: DriftMatrixRow[];
  findings: Finding[];
} {
  const locale: ReportLocale = localeArg ?? detectInventoryLocale(inventory);
  const isZh = locale === 'zh-CN';
  const findings: Finding[] = [];
  const driftMatrix: DriftMatrixRow[] = [];

  const sortedSkills = [...inventory.skills].sort(
    (a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.path, b.path),
  );

  // Deduplicate by canonicalRealpathHash for single-skill structural rules (RL-SKL-01..03)
  const seenRealpath = new Set<string>();
  const seenDirMismatch = new Set<string>();

  for (const skill of sortedSkills) {
    const rpKey = skillRealpathKey(skill);
    const label = skill.name || skill.dirName;

    // RL-SKL-04: dirName !== frontmatter name (check per unique skillDirPath + name)
    if (skill.name && skill.dirName && skill.dirName !== skill.name) {
      const dmKey = `${rpKey}:${skill.dirName}:${skill.name}`;
      if (!seenDirMismatch.has(dmKey)) {
        seenDirMismatch.add(dmKey);
        const meta = RULE_METADATA['RL-SKL-04'];
        const i18n = getRuleI18n('RL-SKL-04', locale);
        findings.push({
          id: shortHash(`RL-SKL-04:${skill.path}:${skill.dirName}:${skill.name}`),
          ruleId: 'RL-SKL-04',
          pillar: meta.pillar,
          severity: 'info',
          title: i18n.title,
          message: clip(
            isZh
              ? `技能目录名 "${skill.dirName}" 与 frontmatter 中的 name "${skill.name}" 不一致。`
              : `Skill directory "${skill.dirName}" does not match frontmatter name "${skill.name}".`,
            MAX_MESSAGE_LEN,
          ),
          locations: [{ path: skill.path, line: 1 }],
          evidence: clip(`dirName=${skill.dirName}, name=${skill.name}`, MAX_EVIDENCE_LEN),
          suggestion: i18n.remediationSummary,
          estimatedStartupTokensSaved: 0,
          estimatedOnDemandTokensSaved: 0,
        });
      }
    }

    if (seenRealpath.has(rpKey)) continue;
    seenRealpath.add(rpKey);

    // RL-SKL-01: frontmatter missing / invalid / empty name or description / slug check
    // Keep language-independent canonical keys for deterministic Finding.id across locales.
    const fmIssueKeys: string[] = [];
    const fmIssuesDisplay: string[] = [];
    if (!skill.hasFrontmatter) {
      fmIssueKeys.push('missing YAML frontmatter');
      fmIssuesDisplay.push(isZh ? '缺少 YAML frontmatter' : 'missing YAML frontmatter');
    } else if (!skill.frontmatterValid) {
      fmIssueKeys.push('invalid YAML frontmatter');
      fmIssuesDisplay.push(isZh ? 'YAML frontmatter 格式无效' : 'invalid YAML frontmatter');
    } else {
      if (!skill.name || !skill.name.trim()) {
        fmIssueKeys.push('missing required "name" field');
        fmIssuesDisplay.push(isZh ? '缺少必填字段 "name"' : 'missing required "name" field');
      } else if (!SLUG_RE.test(skill.name.trim())) {
        fmIssueKeys.push(`invalid name slug "${skill.name}" (expected lowercase kebab-case)`);
        fmIssuesDisplay.push(
          isZh
            ? `name 格式无效 "${skill.name}"（应为小写 kebab-case）`
            : `invalid name slug "${skill.name}" (expected lowercase kebab-case)`,
        );
      }
      if (!skill.description || !skill.description.trim()) {
        fmIssueKeys.push('missing required "description" field');
        fmIssuesDisplay.push(isZh ? '缺少必填字段 "description"' : 'missing required "description" field');
      }
    }
    if (fmIssueKeys.length > 0) {
      const meta = RULE_METADATA['RL-SKL-01'];
      const i18n = getRuleI18n('RL-SKL-01', locale);
      const joinSep = isZh ? '；' : '; ';
      findings.push({
        id: shortHash(`RL-SKL-01:${skill.path}:${fmIssueKeys.join('|')}`),
        ruleId: 'RL-SKL-01',
        pillar: meta.pillar,
        severity: 'error',
        title: i18n.title,
        message: clip(
          isZh
            ? `技能 "${label}" 的 SKILL.md frontmatter 无效：${fmIssuesDisplay.join(joinSep)}。`
            : `Skill "${label}" has invalid SKILL.md frontmatter: ${fmIssuesDisplay.join(joinSep)}.`,
          MAX_MESSAGE_LEN,
        ),
        locations: [{ path: skill.path, line: 1 }],
        evidence: clip(fmIssuesDisplay.join(joinSep), MAX_EVIDENCE_LEN),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      });
    }

    // RL-SKL-02: monolithic SKILL.md (>300 lines or >3500 tokens without references/)
    if (!skill.hasReferences && (skill.bodyLineCount > 300 || skill.bodyTokens > 3500)) {
      const meta = RULE_METADATA['RL-SKL-02'];
      const i18n = getRuleI18n('RL-SKL-02', locale);
      findings.push({
        id: shortHash(`RL-SKL-02:${skill.path}`),
        ruleId: 'RL-SKL-02',
        pillar: meta.pillar,
        severity: 'warn',
        title: i18n.title,
        message: clip(
          isZh
            ? `技能 "${label}" 正文过于臃肿（${skill.bodyLineCount} 行，约 ${skill.bodyTokens} tokens），且未拆分到 references/ 目录以支持渐进式加载。`
            : `Skill "${label}" body is monolithic (${skill.bodyLineCount} lines, ~${skill.bodyTokens} tokens) with no references/ directory for progressive disclosure.`,
          MAX_MESSAGE_LEN,
        ),
        locations: [{ path: skill.path, line: 1, endLine: Math.max(1, skill.bodyLineCount) }],
        evidence: clip(`${skill.bodyLineCount} lines, ${skill.bodyTokens} tokens, hasReferences=false`, MAX_EVIDENCE_LEN),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: Math.max(0, skill.bodyTokens - 1500),
      });
    }

    // RL-SKL-03: orphan files in references/ or scripts/
    // Aggregate per skill so large bundles produce one summary finding instead
    // of flooding the report with per-file entries.
    const body = skill.bodyContent || '';
    const unreferenced: string[] = [];
    for (const bf of skill.bundleFiles) {
      if (isIgnoredArtifactPath(bf.relPath)) continue;
      const isRefOrScript =
        bf.kind === 'reference' ||
        bf.kind === 'script' ||
        bf.relPath.startsWith('references/') ||
        bf.relPath.startsWith('scripts/');
      if (!isRefOrScript) continue;
      const base = basename(bf.relPath);
      if (IGNORED_META_FILES.has(base.toLowerCase())) continue;

      const referenced = body.includes(bf.relPath) || (base.length > 0 && body.includes(base));
      if (!referenced) unreferenced.push(bf.relPath);
    }
    if (unreferenced.length > 0) {
      unreferenced.sort(cmpStr);
      const meta = RULE_METADATA['RL-SKL-03'];
      const i18n = getRuleI18n('RL-SKL-03', locale);
      const locationPath = (relPath: string): string =>
        skill.skillDirPath ? `${skill.skillDirPath}/${relPath}` : relPath;
      if (unreferenced.length === 1) {
        const relPath = unreferenced[0];
        findings.push({
          id: shortHash(`RL-SKL-03:${skill.path}:${relPath}`),
          ruleId: 'RL-SKL-03',
          pillar: meta.pillar,
          severity: 'info',
          title: i18n.title,
          // Full path lives in locations only; message/evidence stay short so
          // long paths are never clipped mid-segment in structured reports.
          message: clip(
            isZh
              ? `技能 "${label}" 有 1 个未在 SKILL.md 中引用的附属文件。`
              : `Skill "${label}" has 1 unreferenced bundled file not referenced in SKILL.md.`,
            MAX_MESSAGE_LEN,
          ),
          locations: [{ path: locationPath(relPath) }],
          evidence: 'unreferenced (1)',
          suggestion: i18n.remediationSummary,
          estimatedStartupTokensSaved: 0,
          estimatedOnDemandTokensSaved: 0,
        });
      } else {
        const total = unreferenced.length;
        const sampleRelPaths = unreferenced.slice(0, MAX_AGGREGATE_SAMPLES);
        // Structured samples and locations share the same full paths; display
        // layers truncate them by width without mutating report data.
        const samples = sampleRelPaths.map(locationPath);
        const omitted = total - samples.length;
        // Keep representative paths in structured fields only; message and
        // evidence carry counts so long paths are never cut mid-segment.
        const message = isZh
          ? `技能 "${label}" 有 ${total} 个未在 SKILL.md 中引用的附属文件（列出 ${samples.length} 个代表路径${omitted > 0 ? `，另有 ${omitted} 个未展示` : ''}）。`
          : `Skill "${label}" has ${total} unreferenced bundled files (${samples.length} representative paths listed${omitted > 0 ? `, +${omitted} more` : ''}).`;
        const evidence = `unreferenced (${total})${omitted > 0 ? `; +${omitted} more` : ''}`;
        findings.push({
          id: shortHash(
            `RL-SKL-03:${skill.path}:aggregated:${total}:${sampleRelPaths.join('|')}`,
          ),
          ruleId: 'RL-SKL-03',
          pillar: meta.pillar,
          severity: 'info',
          title: i18n.title,
          message: clip(message, MAX_MESSAGE_LEN),
          locations: samples.map((path) => ({ path })),
          evidence: clip(evidence, MAX_EVIDENCE_LEN),
          suggestion: i18n.remediationSummary,
          estimatedStartupTokensSaved: 0,
          estimatedOnDemandTokensSaved: 0,
          aggregation: { total, samples, omitted },
        });
      }
    }
  }

  // DriftMatrix + RL-DRF-01: group skills by (scope, name)
  const driftGroups = new Map<string, { scope: AssetScope; skillName: string; records: SkillRecord[] }>();
  for (const skill of sortedSkills) {
    const skillName = (skill.name || '').trim();
    if (!skillName) continue;
    const key = `${skill.scope}\0${skillName}`;
    let group = driftGroups.get(key);
    if (!group) {
      group = { scope: skill.scope, skillName, records: [] };
      driftGroups.set(key, group);
    }
    group.records.push(skill);
  }

  const sortedDriftKeys = Array.from(driftGroups.keys()).sort((a, b) => {
    const ga = driftGroups.get(a)!;
    const gb = driftGroups.get(b)!;
    return cmpStr(ga.scope, gb.scope) || cmpStr(ga.skillName, gb.skillName);
  });

  for (const key of sortedDriftKeys) {
    const { scope, skillName, records } = driftGroups.get(key)!;
    // Choose deterministic representative per agent
    const byAgent = new Map<AgentId, SkillRecord>();
    for (const rec of records) {
      if (!byAgent.has(rec.agent)) {
        byAgent.set(rec.agent, rec);
      }
    }
    const agentList = Array.from(byAgent.keys()).sort(
      (a, b) => (AGENT_PRIORITY[a] ?? 99) - (AGENT_PRIORITY[b] ?? 99) || cmpStr(a, b),
    );
    const agentRecords = agentList.map((a) => byAgent.get(a)!);

    // Deduplicate identical canonicalRealpathHash symlinks before drift comparison
    const uniqueRealpathRecords: SkillRecord[] = [];
    const seenGroupRp = new Set<string>();
    for (const rec of agentRecords) {
      const rp = skillRealpathKey(rec);
      if (seenGroupRp.has(rp)) continue;
      seenGroupRp.add(rp);
      uniqueRealpathRecords.push(rec);
    }

    const hashCounts = new Map<string, number>();
    for (const rec of uniqueRealpathRecords) {
      hashCounts.set(rec.contentHash, (hashCounts.get(rec.contentHash) ?? 0) + 1);
    }
    const uniqueHashes = Array.from(hashCounts.keys());

    let status: DriftMatrixRow['status'];
    let differingFiles: string[] = [];
    if (agentRecords.length <= 1) {
      status = 'single-agent';
    } else if (uniqueHashes.length <= 1) {
      status = 'synced';
    } else {
      status = 'drifted';
      differingFiles = computeDifferingFiles(uniqueRealpathRecords);
    }

    // Majority hash (only unambiguous when a hash has strictly more copies than every other)
    let majorityHash: string | null = null;
    if (status === 'drifted') {
      const sortedCounts = Array.from(hashCounts.entries()).sort((a, b) => b[1] - a[1]);
      if (sortedCounts.length >= 2 && sortedCounts[0][1] > sortedCounts[1][1]) {
        majorityHash = sortedCounts[0][0];
      }
    }

    const agents: DriftMatrixRow['agents'] = {};
    for (const rec of agentRecords) {
      let agentStatus: 'synced' | 'drifted' | 'symlink';
      if (rec.viaSymlink && status !== 'drifted') {
        agentStatus = 'symlink';
      } else if (status === 'drifted') {
        if (rec.viaSymlink && majorityHash !== null && rec.contentHash === majorityHash) {
          agentStatus = 'symlink';
        } else if (majorityHash !== null && rec.contentHash === majorityHash) {
          agentStatus = 'synced';
        } else {
          agentStatus = 'drifted';
        }
      } else {
        agentStatus = 'synced';
      }

      agents[rec.agent] = {
        status: agentStatus,
        hashShort: rec.contentHash.slice(0, 8),
        bytes: totalBundleBytes(rec),
        path: rec.path,
      };
    }

    driftMatrix.push({
      skillName,
      scope,
      status,
      agents,
      differingFiles,
    });

    if (status === 'drifted') {
      const meta = RULE_METADATA['RL-DRF-01'];
      const i18n = getRuleI18n('RL-DRF-01', locale);
      const agentSummary = agentRecords
        .map((r) => `${r.agent}(${r.contentHash.slice(0, 8)})`)
        .join(', ');
      const diffNote =
        differingFiles.length > 0
          ? (isZh ? ` 差异文件：${differingFiles.slice(0, 4).join(', ')}。` : ` Differing files: ${differingFiles.slice(0, 4).join(', ')}.`)
          : '';
      findings.push({
        id: shortHash(`RL-DRF-01:${scope}:${skillName}`),
        ruleId: 'RL-DRF-01',
        pillar: meta.pillar,
        severity: 'warn',
        title: i18n.title,
        message: clip(
          isZh
            ? `技能 "${skillName}"（${getScopeLabel(scope, locale)}）在 ${uniqueRealpathRecords.length} 个独立副本间发生漂移：${agentSummary}。${diffNote}`
            : `Skill "${skillName}" (${scope}) has drifted across ${uniqueRealpathRecords.length} distinct copies: ${agentSummary}.${diffNote}`,
          MAX_MESSAGE_LEN,
        ),
        locations: agentRecords.map((r) => ({ path: r.path, line: 1 })),
        evidence: clip(
          differingFiles.length > 0 ? `diff=[${differingFiles.join(', ')}]` : agentSummary,
          MAX_EVIDENCE_LEN,
        ),
        suggestion: i18n.remediationSummary,
        estimatedStartupTokensSaved: 0,
        estimatedOnDemandTokensSaved: 0,
      });
    }
  }

  // RL-DRF-02: 1 grouped info summary finding when activeGlobalSkillRoots.length >= 2
  const activeGlobalRoots = [...new Set(inventory.activeGlobalSkillRoots)].sort(cmpStr);
  if (activeGlobalRoots.length >= 2) {
    const meta = RULE_METADATA['RL-DRF-02'];
    const i18n = getRuleI18n('RL-DRF-02', locale);
    const globalRootPaths = Array.from(
      new Set(inventory.skills.filter((s) => s.scope === 'global').map((s) => {
        const idx = s.skillDirPath.lastIndexOf('/');
        return idx > 0 ? s.skillDirPath.slice(0, idx) : s.skillDirPath;
      })),
    ).sort(cmpStr);
    const locations =
      globalRootPaths.length > 0
        ? globalRootPaths.map((p) => ({ path: p }))
        : activeGlobalRoots.map((a) => ({ path: `(${a} global skills)` }));

    findings.push({
      id: shortHash(`RL-DRF-02:global:${activeGlobalRoots.join(',')}`),
      ruleId: 'RL-DRF-02',
      pillar: meta.pillar,
      severity: 'info',
      title: i18n.title,
      message: clip(
        isZh
          ? `同时存在 ${activeGlobalRoots.length} 个活跃的全局技能目录（${activeGlobalRoots.join(', ')}）。建议收敛到单一权威目录并软链到其他 Agent 根目录以防漂移。`
          : `${activeGlobalRoots.length} global skill roots are active simultaneously (${activeGlobalRoots.join(', ')}). Consolidate into one canonical directory and symlink other agent roots to prevent drift.`,
        MAX_MESSAGE_LEN,
      ),
      locations,
      evidence: clip(`activeGlobalSkillRoots=[${activeGlobalRoots.join(', ')}]`, MAX_EVIDENCE_LEN),
      suggestion: i18n.remediationSummary,
      estimatedStartupTokensSaved: 0,
      estimatedOnDemandTokensSaved: 0,
    });
  }

  // RL-DRF-03: duplicate / divergent MCP server name across config files (honest savings = 0)
  const mcpGroups = new Map<string, McpServerRecord[]>();
  for (const mcp of inventory.mcpServers) {
    let list = mcpGroups.get(mcp.name);
    if (!list) {
      list = [];
      mcpGroups.set(mcp.name, list);
    }
    list.push(mcp);
  }

  for (const name of Array.from(mcpGroups.keys()).sort(cmpStr)) {
    const entries = [...mcpGroups.get(name)!].sort(
      (a, b) => cmpStr(a.scope, b.scope) || cmpStr(a.agent, b.agent) || cmpStr(a.sourceFile, b.sourceFile),
    );
    const distinctFiles = Array.from(new Set(entries.map((e) => e.sourceFile))).sort(cmpStr);
    const distinctHashes = new Set(entries.map((e) => e.configHash));
    if (distinctFiles.length < 2 && distinctHashes.size < 2) continue;

    const meta = RULE_METADATA['RL-DRF-03'];
    const i18n = getRuleI18n('RL-DRF-03', locale);
    const kind = isZh
      ? (distinctHashes.size > 1 ? '存在不一致定义' : '存在重复声明')
      : (distinctHashes.size > 1 ? 'divergent definitions' : 'duplicate declarations');
    findings.push({
      id: shortHash(`RL-DRF-03:${name}:${distinctFiles.join('|')}`),
      ruleId: 'RL-DRF-03',
      pillar: meta.pillar,
      severity: 'warn',
      title: i18n.title,
      message: clip(
        isZh
          ? `MCP 服务 "${name}" 在 ${distinctFiles.length} 个配置文件中${kind}：${distinctFiles.join(', ')}。`
          : `MCP server "${name}" has ${kind} across ${distinctFiles.length} config file(s): ${distinctFiles.join(', ')}.`,
        MAX_MESSAGE_LEN,
      ),
      locations: distinctFiles.map((p) => ({ path: p })),
      evidence: clip(
        entries.map((e) => `${e.agent}:${e.scope}(${e.configHash.slice(0, 8)})`).join(', '),
        MAX_EVIDENCE_LEN,
      ),
      suggestion: i18n.remediationSummary,
      estimatedStartupTokensSaved: 0,
      estimatedOnDemandTokensSaved: 0,
    });
  }

  return { driftMatrix, findings };
}
