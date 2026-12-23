// Browser-safe runtime rule copy for en and zh-CN (zero node:* imports).

import type { RuntimeRuleId } from '../types/runtime.js';
import { RULE_METADATA_RUNTIME } from '../types/runtime.js';

export interface RuntimeRuleI18n {
  title: string;
  shortDescription: string;
  message: string;
  suggestion: string;
}

type RuntimeLocale = 'en' | 'zh-CN';

const EN_MESSAGES: Record<RuntimeRuleId, string> = {
  'RL-RUN-01':
    'Runtime trace referenced unknown {kind} entity {refHash} {count} time(s) across {sessions} session(s).',
  'RL-RUN-02':
    'Skill pair {pairRef} activated in the same turn {turnRef} of session {sessionRef} with collision score {score}.',
  'RL-RUN-03':
    'MCP server {serverRef} failed during {kind} with {failureCode} (durationMs={durationMs}).',
  'RL-RUN-04':
    'MCP server {serverRef} {kind} durationMs={durationMs} reached threshold {threshold}.',
  'RL-RUN-05':
    'Enabled MCP server {serverRef} had no start or call events across {eligibleSessions} complete matched session(s).',
  'RL-RUN-06':
    'Session {sessionRef} reported runtime startup tokens {runtime}, deviating from static estimate {static} (abs={abs}, rel={rel}, estimator={estimator}).',
};

const ZH_CN_RULES: Record<RuntimeRuleId, RuntimeRuleI18n> = {
  'RL-RUN-01': {
    title: '运行时事件引用了未知的基线实体',
    shortDescription: '运行时事件引用了静态基线中不存在的指令、技能或 MCP 服务 ID。',
    message: '运行轨迹引用了未知的 {kind} 实体 {refHash}，共 {count} 次，涉及 {sessions} 个会话。',
    suggestion: '请针对当前项目重新生成基线清单，并确保适配器输出当前扫描生成的实体 ID。',
  },
  'RL-RUN-02': {
    title: '同一轮次内激活的技能发生冲突',
    shortDescription: '同一会话和轮次中激活的两个不同规范技能组存在静态冲突对。',
    message: '技能对 {pairRef} 在会话 {sessionRef} 的轮次 {turnRef} 中同时激活，冲突得分为 {score}。',
    suggestion: '在技能描述中补充更具区分度的领域或交付物名词，并添加显式的排除边界说明。',
  },
  'RL-RUN-03': {
    title: 'MCP 服务在运行时失败',
    shortDescription: 'MCP 服务在已追踪会话中启动失败或在工具调用期间失败。',
    message: 'MCP 服务 {serverRef} 在 {kind} 阶段因 {failureCode} 失败（durationMs={durationMs}）。',
    suggestion: '请在本地检查 MCP 服务配置与日志，然后修复失败的启动或调用。',
  },
  'RL-RUN-04': {
    title: 'MCP 启动或调用耗时超过阈值',
    shortDescription: 'MCP 服务启动或工具调用耗时达到配置的警告或错误阈值。',
    message: 'MCP 服务 {serverRef} 的 {kind} 耗时 durationMs={durationMs} 达到阈值 {threshold}。',
    suggestion: '请分析并降低 MCP 服务的启动与工具调用延迟，或禁用未使用的服务。',
  },
  'RL-RUN-05': {
    title: '已启用的 MCP 服务在完整会话中从未被使用',
    shortDescription:
      '已启用的 stdio MCP 服务在所有完整匹配会话中均无启动或调用事件；HTTP/SSE 等不可观测 transport 不参与该规则。',
    message: '已启用的 MCP 服务 {serverRef} 在 {eligibleSessions} 个完整匹配会话中没有任何启动或调用事件。',
    suggestion: '请禁用该 Agent 未使用的 MCP 服务，以降低启动上下文开销。',
  },
  'RL-RUN-06': {
    title: '运行时启动 token 偏离静态估算',
    shortDescription: '会话报告的运行时启动 token 数超出配置阈值，偏离静态上下文税估算。',
    message:
      '会话 {sessionRef} 的运行时启动 tokens 为 {runtime}，偏离静态估算 {static}（abs={abs}，rel={rel}，estimator={estimator}）。',
    suggestion: '请检查已加载的指令、技能与 MCP 服务，或重新校准 token 估算器。',
  },
};

export function getRuntimeRuleI18n(
  ruleId: RuntimeRuleId,
  locale: RuntimeLocale
): RuntimeRuleI18n {
  if (locale === 'zh-CN') {
    const zh = ZH_CN_RULES[ruleId];
    return {
      title: zh.title,
      shortDescription: zh.shortDescription,
      message: zh.message,
      suggestion: zh.suggestion,
    };
  }
  const meta = RULE_METADATA_RUNTIME[ruleId];
  return {
    title: meta.title,
    shortDescription: meta.shortDescription,
    message: EN_MESSAGES[ruleId],
    suggestion: meta.remediationSummary,
  };
}
