// Track C explicit skill probe.
//
// Selects one read-only SkillRecord from a full scan, reports token/bundle
// metadata, and optionally records an explicit skill_activated trace. It never
// reads or returns body/description/script contents and never executes anything.

import { randomBytes } from 'node:crypto';
import type { SkillProbeOptions, SkillProbeResult } from './types.js';
import { createAdapterContext } from './context.js';
import { AdapterError } from './errors.js';
import { compareAscii, redactedDisplayPath } from './resolve.js';
import { TraceWriter } from './trace-writer.js';
import { buildSkillGroupIndex } from '../trace/rules.js';
import { shortHash } from '../utils/hash.js';
import type { SkillRecord } from '../types/inventory.js';

function selectSkill(
  skills: readonly SkillRecord[],
  normalizedName: string,
  agent?: SkillProbeOptions['agent'],
  scope?: SkillProbeOptions['scope']
): SkillRecord {
  let matches = skills.filter((record) => record.name.trim().toLowerCase() === normalizedName);
  if (agent !== undefined) matches = matches.filter((record) => record.agent === agent);
  if (scope !== undefined) matches = matches.filter((record) => record.scope === scope);

  if (matches.length === 0) throw new AdapterError('SKILL_NOT_FOUND');

  // Same ordering as resolveSkillByName without a preferred agent:
  // project scope first, then ASCII agent, then ASCII id.
  matches.sort((a, b) => {
    const aProject = a.scope === 'project' ? 0 : 1;
    const bProject = b.scope === 'project' ? 0 : 1;
    return aProject - bProject || compareAscii(a.agent, b.agent) || compareAscii(a.id, b.id);
  });
  return matches[0];
}

export function runSkillProbe(options: SkillProbeOptions): SkillProbeResult {
  const skillName = options?.skillName;
  if (typeof skillName !== 'string' || skillName.trim() === '') {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  const normalizedName = skillName.trim().toLowerCase();

  const context = createAdapterContext({ projectDir: options.projectDir, env: options.env });
  const record = selectSkill(
    context.fullInventory.skills,
    normalizedName,
    options.agent,
    options.scope
  );

  const skillRef = buildSkillGroupIndex(context.fullInventory.skills).resolve(record.id).skillRef;
  const displayPath = redactedDisplayPath(record.path, context.redactOptions);

  // Trace is written only after a successful selection. Any TraceWriterError
  // propagates directly; committed prefix events may remain (non-atomic).
  if (typeof options.traceOutPath === 'string' && options.traceOutPath.length > 0) {
    const sessionId = shortHash('probe-skill:' + randomBytes(16).toString('hex'));
    const writer = TraceWriter.open({
      tracePath: options.traceOutPath,
      sessionId,
      agent: record.agent,
      baselineFingerprint: context.baselineFingerprint,
      tokenEstimatorVersion: context.tokenEstimatorVersion,
    });
    writer.ensureSessionStart();
    writer.append({
      kind: 'skill_activated',
      skillId: record.id,
      activationMode: 'explicit',
    });
    writer.close('ok');
  }

  return {
    ok: true,
    skillRef,
    displayPath,
    metaTokens: record.metaTokens,
    bodyTokens: record.bodyTokens,
    totalTokens: record.metaTokens + record.bodyTokens,
    bundleFiles: record.bundleFiles.length,
    hasReferences: record.hasReferences,
    frontmatterValid: record.frontmatterValid,
    truncated: record.truncated,
  };
}
