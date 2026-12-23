// Browser-safe UI labels for the dynamic runtime-trace surfaces.
//
// These labels cover the Track C output layers (terminal, Markdown, HTML
// panel). Dynamic finding titles/messages/suggestions are already localized by
// the analyzer (Track B); this module only provides fixed section/column text.
// The module must stay free of Node built-ins so it is included in the
// browser-safe `typecheck:core` surface.

import type { ReportLocale } from '../types/options.js';

export type TraceUiLocale = ReportLocale;

export interface TraceUiLabels {
  // Header / badges
  title: string;
  subtitle: string;
  redactedBadge: string;
  runtimeTag: string;

  // Section headings
  baselineHeading: string;
  runtimeHeading: string;
  overviewHeading: string;
  eventCountsHeading: string;
  coverageHeading: string;
  tokenHeading: string;
  skillsHeading: string;
  mcpHeading: string;
  unknownHeading: string;
  droppedHeading: string;
  findingsHeading: string;
  diagnosticsHeading: string;

  // Baseline summary
  score: string;
  grade: string;
  errors: string;
  warnings: string;
  infos: string;
  collisions: string;
  contextTax: string;
  instructions: string;
  skills: string;
  mcpServers: string;
  baselineStatus: string;
  fingerprint: string;
  estimatorVersion: string;
  traceTruncated: string;
  stopReason: string;
  incompleteScanLowerBound: string;

  // Runtime overview metrics
  totalSessions: string;
  completeSessions: string;
  incompleteSessions: string;
  matchedSessions: string;
  mismatchSessions: string;
  acceptedEvents: string;
  droppedEvents: string;
  linesProcessed: string;
  physicalLines: string;
  inputBytes: string;
  totalEvents: string;

  // Event kinds
  eventSessionStart: string;
  eventInstructionLoaded: string;
  eventSkillActivated: string;
  eventMcpStarted: string;
  eventMcpCalled: string;
  eventSessionEnd: string;

  // Coverage
  coverageComplete: string;
  coverageIncomplete: string;
  sessionsWithStartupTokens: string;
  incompleteTurnGroups: string;
  unmappedSkillActivations: string;
  rulesEvaluated: string;

  // Tables: sessions
  colSession: string;
  colAgent: string;
  colBaseline: string;
  colComplete: string;
  colEnd: string;
  colEvents: string;
  colInstructions: string;
  colSkillActs: string;
  colMcpStarts: string;
  colMcpCalls: string;
  colRuntimeTokens: string;
  colLoadedTokens: string;

  // Token comparison
  colStaticTokens: string;
  colRuntime: string;
  colDeltaAbs: string;
  colDeltaRel: string;
  colTokenStatus: string;

  // Skills
  colSkill: string;
  colActivations: string;
  colSessions: string;
  colTurns: string;
  colModes: string;
  colUnknown: string;
  modeStartup: string;
  modeTrigger: string;
  modeExplicit: string;

  // MCP
  colServer: string;
  colEnabled: string;
  colStarts: string;
  colStartFailures: string;
  colCalls: string;
  colCallFailures: string;
  colMaxStartMs: string;
  colMaxCallMs: string;

  // Unknown refs
  colKind: string;
  colRef: string;
  colCount: string;

  // Dropped reasons
  colReason: string;
  colReasonCount: string;
  droppedTotal: string;

  // Findings
  colSeverity: string;
  colLocation: string;
  colRule: string;
  colTitle: string;
  colMessage: string;
  colSuggestion: string;
  colEvidence: string;
  noFindings: string;
  findingIndex: string;

  // Diagnostics
  colCode: string;
  noDiagnostics: string;

  // Generic status / boolean
  yes: string;
  no: string;
  unknown: string;
  enabled: string;
  disabled: string;
  none: string;
  omittedRows: (count: number) => string;

  baselineStatusValues: Record<'matched' | 'mismatch' | 'mixed' | 'none', string>;
  endStatusValues: Record<'ok' | 'error' | 'aborted', string>;
  tokenStatusValues: Record<
    | 'compared'
    | 'skipped_baseline_mismatch'
    | 'skipped_incomplete_session'
    | 'skipped_version_mismatch'
    | 'skipped_missing_runtime_tokens',
    string
  >;
  severityValues: Record<'error' | 'warn' | 'info', string>;
  kindValues: Record<'instruction' | 'skill' | 'mcp', string>;
  dropReasonValues: Record<string, string>;
}

const EN: TraceUiLabels = {
  title: 'Runtime trace report',
  subtitle: 'Dynamic runtime behavior analyzed against the static baseline',
  redactedBadge: 'Redacted',
  runtimeTag: 'runtime trace',

  baselineHeading: 'Static baseline summary',
  runtimeHeading: 'Runtime trace analysis',
  overviewHeading: 'Overview',
  eventCountsHeading: 'Event counts',
  coverageHeading: 'Coverage',
  tokenHeading: 'Startup token comparison',
  skillsHeading: 'Skill activation statistics',
  mcpHeading: 'MCP server statistics',
  unknownHeading: 'Unknown references',
  droppedHeading: 'Dropped events',
  findingsHeading: 'Dynamic findings',
  diagnosticsHeading: 'Diagnostics',

  score: 'Score',
  grade: 'Grade',
  errors: 'Errors',
  warnings: 'Warnings',
  infos: 'Info',
  collisions: 'Collisions',
  contextTax: 'Context tax',
  instructions: 'Instructions',
  skills: 'Skills',
  mcpServers: 'MCP servers',
  baselineStatus: 'Baseline status',
  fingerprint: 'Baseline fingerprint',
  estimatorVersion: 'Token estimator',
  traceTruncated: 'Trace truncated',
  stopReason: 'Stop reason',
  incompleteScanLowerBound: 'incomplete scan · lower bound',

  totalSessions: 'Sessions',
  completeSessions: 'Complete',
  incompleteSessions: 'Incomplete',
  matchedSessions: 'Matched',
  mismatchSessions: 'Mismatch',
  acceptedEvents: 'Accepted events',
  droppedEvents: 'Dropped events',
  linesProcessed: 'Lines processed',
  physicalLines: 'Physical lines',
  inputBytes: 'Input bytes',
  totalEvents: 'Total events',

  eventSessionStart: 'session_start',
  eventInstructionLoaded: 'instruction_loaded',
  eventSkillActivated: 'skill_activated',
  eventMcpStarted: 'mcp_started',
  eventMcpCalled: 'mcp_called',
  eventSessionEnd: 'session_end',

  coverageComplete: 'Coverage complete',
  coverageIncomplete: 'Coverage incomplete',
  sessionsWithStartupTokens: 'Sessions with startup tokens',
  incompleteTurnGroups: 'Incomplete turn groups',
  unmappedSkillActivations: 'Unmapped skill activations',
  rulesEvaluated: 'Rules evaluated',

  colSession: 'Session',
  colAgent: 'Agent',
  colBaseline: 'Baseline',
  colComplete: 'Complete',
  colEnd: 'End',
  colEvents: 'Events',
  colInstructions: 'Instructions',
  colSkillActs: 'Skill acts',
  colMcpStarts: 'MCP starts',
  colMcpCalls: 'MCP calls',
  colRuntimeTokens: 'Runtime tokens',
  colLoadedTokens: 'Loaded tokens',

  colStaticTokens: 'Static tokens',
  colRuntime: 'Runtime',
  colDeltaAbs: 'Δ abs',
  colDeltaRel: 'Δ rel',
  colTokenStatus: 'Status',

  colSkill: 'Skill',
  colActivations: 'Activations',
  colSessions: 'Sessions',
  colTurns: 'Turns',
  colModes: 'Modes (start/trig/explicit)',
  colUnknown: 'Unknown',
  modeStartup: 'startup',
  modeTrigger: 'trigger',
  modeExplicit: 'explicit',

  colServer: 'MCP server',
  colEnabled: 'Enabled',
  colStarts: 'Starts',
  colStartFailures: 'Start failures',
  colCalls: 'Calls',
  colCallFailures: 'Call failures',
  colMaxStartMs: 'Max start ms',
  colMaxCallMs: 'Max call ms',

  colKind: 'Kind',
  colRef: 'Reference',
  colCount: 'Count',

  colReason: 'Reason',
  colReasonCount: 'Count',
  droppedTotal: 'Total dropped',

  colSeverity: 'Severity',
  colLocation: 'Locations',
  colRule: 'Rule',
  colTitle: 'Title',
  colMessage: 'Message',
  colSuggestion: 'Suggestion',
  colEvidence: 'Evidence',
  noFindings: 'No dynamic findings.',
  findingIndex: '#',

  colCode: 'Code',
  noDiagnostics: 'No diagnostics.',

  yes: 'yes',
  no: 'no',
  unknown: 'unknown',
  enabled: 'enabled',
  disabled: 'disabled',
  none: 'none',
  omittedRows: (count: number) => `… ${count} more row(s) omitted`,

  baselineStatusValues: {
    matched: 'matched',
    mismatch: 'mismatch',
    mixed: 'mixed',
    none: 'none',
  },
  endStatusValues: {
    ok: 'ok',
    error: 'error',
    aborted: 'aborted',
  },
  tokenStatusValues: {
    compared: 'compared',
    skipped_baseline_mismatch: 'skipped (baseline mismatch)',
    skipped_incomplete_session: 'skipped (incomplete session)',
    skipped_version_mismatch: 'skipped (version mismatch)',
    skipped_missing_runtime_tokens: 'skipped (missing runtime tokens)',
  },
  severityValues: {
    error: 'error',
    warn: 'warning',
    info: 'info',
  },
  kindValues: {
    instruction: 'instruction',
    skill: 'skill',
    mcp: 'mcp',
  },
  dropReasonValues: {
    invalid_json: 'invalid JSON',
    unsupported_schema: 'unsupported schema',
    unknown_kind: 'unknown kind',
    unknown_field: 'unknown field',
    invalid_field: 'invalid field',
    too_many_fields: 'too many fields',
    too_deep: 'too deep',
    line_too_long: 'line too long',
    string_too_long: 'string too long',
    duplicate_event_id: 'duplicate event id',
    orphan_event: 'orphan event',
    duplicate_session_start: 'duplicate session start',
    duplicate_session_end: 'duplicate session end',
    post_end_event: 'event after session end',
    sequence_gap: 'sequence gap',
    sequence_regression: 'sequence regression',
    session_event_limit: 'session event limit',
  },
};

const ZH_CN: TraceUiLabels = {
  title: '运行时轨迹报告',
  subtitle: '针对静态基线分析的动态运行时行为',
  redactedBadge: '已脱敏',
  runtimeTag: '运行时轨迹',

  baselineHeading: '静态基线摘要',
  runtimeHeading: '运行时轨迹分析',
  overviewHeading: '总览',
  eventCountsHeading: '事件计数',
  coverageHeading: '覆盖情况',
  tokenHeading: '启动 Token 对比',
  skillsHeading: 'Skill 激活统计',
  mcpHeading: 'MCP 服务器统计',
  unknownHeading: '未知引用',
  droppedHeading: '丢弃事件',
  findingsHeading: '动态发现',
  diagnosticsHeading: '诊断信息',

  score: '评分',
  grade: '等级',
  errors: '错误',
  warnings: '警告',
  infos: '提示',
  collisions: '碰撞',
  contextTax: '上下文税',
  instructions: '指令文件',
  skills: '技能',
  mcpServers: 'MCP 服务器',
  baselineStatus: '基线状态',
  fingerprint: '基线指纹',
  estimatorVersion: 'Token 估算器',
  traceTruncated: '轨迹已截断',
  stopReason: '停止原因',
  incompleteScanLowerBound: '不完整扫描 · 下界',

  totalSessions: '会话数',
  completeSessions: '完整',
  incompleteSessions: '不完整',
  matchedSessions: '匹配',
  mismatchSessions: '不匹配',
  acceptedEvents: '已接受事件',
  droppedEvents: '丢弃事件',
  linesProcessed: '已处理行数',
  physicalLines: '物理行数',
  inputBytes: '输入字节数',
  totalEvents: '事件总数',

  eventSessionStart: 'session_start',
  eventInstructionLoaded: 'instruction_loaded',
  eventSkillActivated: 'skill_activated',
  eventMcpStarted: 'mcp_started',
  eventMcpCalled: 'mcp_called',
  eventSessionEnd: 'session_end',

  coverageComplete: '覆盖完整',
  coverageIncomplete: '覆盖不完整',
  sessionsWithStartupTokens: '含启动 Token 的会话',
  incompleteTurnGroups: '不完整轮次分组',
  unmappedSkillActivations: '未映射的 Skill 激活',
  rulesEvaluated: '已评估规则',

  colSession: '会话',
  colAgent: 'Agent',
  colBaseline: '基线',
  colComplete: '完整',
  colEnd: '结束',
  colEvents: '事件',
  colInstructions: '指令',
  colSkillActs: 'Skill 激活',
  colMcpStarts: 'MCP 启动',
  colMcpCalls: 'MCP 调用',
  colRuntimeTokens: '运行时 Token',
  colLoadedTokens: '加载 Token',

  colStaticTokens: '静态 Token',
  colRuntime: '运行时',
  colDeltaAbs: 'Δ 绝对值',
  colDeltaRel: 'Δ 相对',
  colTokenStatus: '状态',

  colSkill: 'Skill',
  colActivations: '激活次数',
  colSessions: '会话数',
  colTurns: '轮次数',
  colModes: '模式(启动/触发/显式)',
  colUnknown: '未知',
  modeStartup: '启动',
  modeTrigger: '触发',
  modeExplicit: '显式',

  colServer: 'MCP 服务器',
  colEnabled: '已启用',
  colStarts: '启动',
  colStartFailures: '启动失败',
  colCalls: '调用',
  colCallFailures: '调用失败',
  colMaxStartMs: '最大启动 ms',
  colMaxCallMs: '最大调用 ms',

  colKind: '类型',
  colRef: '引用',
  colCount: '数量',

  colReason: '原因',
  colReasonCount: '数量',
  droppedTotal: '丢弃总数',

  colSeverity: '严重度',
  colLocation: '位置',
  colRule: '规则',
  colTitle: '标题',
  colMessage: '消息',
  colSuggestion: '建议',
  colEvidence: '证据',
  noFindings: '无动态发现。',
  findingIndex: '#',

  colCode: '代码',
  noDiagnostics: '无诊断信息。',

  yes: '是',
  no: '否',
  unknown: '未知',
  enabled: '已启用',
  disabled: '已禁用',
  none: '无',
  omittedRows: (count: number) => `… 另有 ${count} 行已省略`,

  baselineStatusValues: {
    matched: '匹配',
    mismatch: '不匹配',
    mixed: '混合',
    none: '无',
  },
  endStatusValues: {
    ok: '正常',
    error: '错误',
    aborted: '已中止',
  },
  tokenStatusValues: {
    compared: '已对比',
    skipped_baseline_mismatch: '跳过（基线不匹配）',
    skipped_incomplete_session: '跳过（会话不完整）',
    skipped_version_mismatch: '跳过（版本不一致）',
    skipped_missing_runtime_tokens: '跳过（缺少运行时 Token）',
  },
  severityValues: {
    error: '错误',
    warn: '警告',
    info: '提示',
  },
  kindValues: {
    instruction: '指令',
    skill: '技能',
    mcp: 'MCP',
  },
  dropReasonValues: {
    invalid_json: '无效 JSON',
    unsupported_schema: '不支持的 schema',
    unknown_kind: '未知事件类型',
    unknown_field: '未知字段',
    invalid_field: '字段无效',
    too_many_fields: '字段过多',
    too_deep: '嵌套过深',
    line_too_long: '行过长',
    string_too_long: '字符串过长',
    duplicate_event_id: '重复事件 ID',
    orphan_event: '孤立事件',
    duplicate_session_start: '重复会话开始',
    duplicate_session_end: '重复会话结束',
    post_end_event: '会话结束后的事件',
    sequence_gap: '序号缺口',
    sequence_regression: '序号倒退',
    session_event_limit: '单会话事件上限',
  },
};

export function getTraceUiLabels(locale: TraceUiLocale): TraceUiLabels {
  return locale === 'zh-CN' ? ZH_CN : EN;
}
