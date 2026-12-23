import type {
  AgentId,
  InstructionFile,
  McpServerRecord,
  RigInventory,
  RigLintReport,
  RigRuntimeEvent,
  SkillRecord,
} from './riglint.bundle.js';

export const TRACE_PRESET_NAMES = ['clean-matched', 'mcp-incident', 'mismatch-dropped'] as const;
export type TracePresetName = (typeof TRACE_PRESET_NAMES)[number];

export interface TraceSampleInput {
  preset: TracePresetName;
  inventory: RigInventory;
  baseline: RigLintReport;
  fingerprint: string;
  tokenEstimatorVersion: string;
}

type FailureCode = 'timeout' | 'spawn_error' | 'protocol_error' | 'tool_error' | 'unknown';
type ActivationMode = 'startup' | 'trigger' | 'explicit';
type EndStatus = 'ok' | 'error' | 'aborted';

interface SessionEmitter {
  instruction(instructionId: string, tier: InstructionFile['tier'], tokens: number): void;
  skill(skillId: string, activationMode: ActivationMode, turnId?: string): void;
  mcpStart(mcpServerId: string, ok: boolean, durationMs: number, failureCode?: FailureCode): void;
  mcpCall(mcpServerId: string, ok: boolean, durationMs: number, failureCode?: FailureCode): void;
  end(status?: EndStatus): void;
}

interface SessionSpec {
  sessionId: string;
  eventPrefix: string;
  agent: AgentId;
  fingerprint: string;
  tokenEstimatorVersion: string;
  runtimeStartupTokens: number;
}

function clampTokens(value: number): number {
  return Math.max(0, Math.min(1_000_000, Math.round(value)));
}

function driftedTokens(staticTokens: number, ratio: number): number {
  const delta = Math.max(5000, Math.ceil(staticTokens * ratio));
  return clampTokens(staticTokens + delta);
}

function buildSessionEvents(spec: SessionSpec, body: (emit: SessionEmitter) => void): RigRuntimeEvent[] {
  const events: RigRuntimeEvent[] = [];
  let sequence = 0;

  const base = () => ({
    schemaVersion: 1 as const,
    eventId: `${spec.eventPrefix}-${String(sequence).padStart(3, '0')}`,
    sessionId: spec.sessionId,
    sequence: sequence++,
  });

  events.push({
    ...base(),
    kind: 'session_start',
    agent: spec.agent,
    baselineFingerprint: spec.fingerprint,
    tokenEstimatorVersion: spec.tokenEstimatorVersion,
    runtimeStartupTokens: spec.runtimeStartupTokens,
  });

  body({
    instruction(instructionId, tier, tokens) {
      events.push({
        ...base(),
        kind: 'instruction_loaded',
        instructionId,
        tier,
        tokens,
      });
    },
    skill(skillId, activationMode, turnId) {
      events.push({
        ...base(),
        kind: 'skill_activated',
        skillId,
        activationMode,
        ...(turnId !== undefined ? { turnId } : {}),
      });
    },
    mcpStart(mcpServerId, ok, durationMs, failureCode) {
      events.push({
        ...base(),
        kind: 'mcp_started',
        mcpServerId,
        ok,
        durationMs,
        ...(failureCode !== undefined ? { failureCode } : {}),
      });
    },
    mcpCall(mcpServerId, ok, durationMs, failureCode) {
      events.push({
        ...base(),
        kind: 'mcp_called',
        mcpServerId,
        ok,
        durationMs,
        ...(failureCode !== undefined ? { failureCode } : {}),
      });
    },
    end(status = 'ok') {
      events.push({
        ...base(),
        kind: 'session_end',
        status,
      });
    },
  });

  return events;
}

function toJsonl(events: readonly RigRuntimeEvent[], trailingLines: readonly string[] = []): string {
  return `${[...events.map((event) => JSON.stringify(event)), ...trailingLines].join('\n')}\n`;
}

function primaryAgent(inventory: RigInventory): AgentId {
  return (
    inventory.instructions[0]?.agent ??
    inventory.skills[0]?.agent ??
    inventory.mcpServers[0]?.agent ??
    'claude'
  );
}

function instructionsFor(inventory: RigInventory, agent: AgentId): InstructionFile[] {
  const matching = inventory.instructions.filter((item) => item.agent === agent);
  return (matching.length > 0 ? matching : inventory.instructions).slice(0, 2);
}

function skillsFor(inventory: RigInventory, agent: AgentId): SkillRecord[] {
  const matching = inventory.skills.filter((item) => item.agent === agent);
  return matching.length > 0 ? matching : inventory.skills;
}

function enabledMcpsFor(inventory: RigInventory, agent: AgentId): McpServerRecord[] {
  return inventory.mcpServers.filter((item) => item.agent === agent && item.enabled);
}

function findCollisionSkills(
  inventory: RigInventory,
  baseline: RigLintReport,
): [SkillRecord, SkillRecord] | null {
  for (const pair of baseline.collisions) {
    const skillA = inventory.skills.find((skill) => skill.name === pair.skillA);
    const skillB = inventory.skills.find((skill) => skill.name === pair.skillB);
    if (skillA && skillB && skillA.id !== skillB.id) {
      return [skillA, skillB];
    }
  }
  return null;
}

function pickUnknownId(usedIds: ReadonlySet<string>): string {
  for (let index = 1; index <= 0xff; index += 1) {
    const candidate = `deadbeef${index.toString(16).padStart(4, '0')}`;
    if (!usedIds.has(candidate)) {
      return candidate;
    }
  }
  return 'ffffffffffff';
}

function buildCleanMatched(input: TraceSampleInput): string {
  const agent = primaryAgent(input.inventory);
  const instructions = instructionsFor(input.inventory, agent).slice(0, 1);
  const skill = skillsFor(input.inventory, agent)[0];
  const mcps = enabledMcpsFor(input.inventory, agent);
  const staticTokens = input.baseline.contextTax.totalEstimatedStartupTokens;

  const events = buildSessionEvents(
    {
      sessionId: 'sess-clean-01',
      eventPrefix: 'evt-clean',
      agent,
      fingerprint: input.fingerprint,
      tokenEstimatorVersion: input.tokenEstimatorVersion,
      runtimeStartupTokens: clampTokens(staticTokens),
    },
    (emit) => {
      for (const instruction of instructions) {
        emit.instruction(instruction.id, instruction.tier, clampTokens(instruction.tokens));
      }
      if (skill) {
        emit.skill(skill.id, 'startup', 'turn-clean-01');
      }
      for (const mcp of mcps) {
        emit.mcpStart(mcp.id, true, 180);
        emit.mcpCall(mcp.id, true, 240);
      }
      emit.end('ok');
    },
  );

  return toJsonl(events);
}

function buildMcpIncident(input: TraceSampleInput): string {
  const agent = primaryAgent(input.inventory);
  const instruction = instructionsFor(input.inventory, agent)[0];
  const collisionSkills = findCollisionSkills(input.inventory, input.baseline);
  const fallbackSkill = skillsFor(input.inventory, agent)[0];
  const enabledMcps = enabledMcpsFor(input.inventory, agent);
  // Leave one enabled stdio MCP unused so the sample can exercise RL-RUN-05.
  // URL transports are not observable by the probe and cannot trigger it.
  const stdioMcps = enabledMcps.filter((item) => item.transport === 'stdio');
  const unusedMcp =
    stdioMcps.length > 0
      ? stdioMcps[stdioMcps.length - 1]
      : enabledMcps.length > 1
        ? enabledMcps[enabledMcps.length - 1]
        : undefined;
  const usedMcps = enabledMcps.filter((item) => item !== unusedMcp);
  const staticTokens = input.baseline.contextTax.totalEstimatedStartupTokens;

  const usedIds = new Set<string>([
    ...input.inventory.instructions.map((item) => item.id),
    ...input.inventory.skills.map((item) => item.id),
    ...input.inventory.mcpServers.map((item) => item.id),
  ]);
  const unknownInstructionId = pickUnknownId(usedIds);
  usedIds.add(unknownInstructionId);
  const unknownMcpId = pickUnknownId(usedIds);

  const events = buildSessionEvents(
    {
      sessionId: 'sess-incident-01',
      eventPrefix: 'evt-incident',
      agent,
      fingerprint: input.fingerprint,
      tokenEstimatorVersion: input.tokenEstimatorVersion,
      runtimeStartupTokens: driftedTokens(staticTokens, 0.55),
    },
    (emit) => {
      if (instruction) {
        emit.instruction(instruction.id, instruction.tier, clampTokens(instruction.tokens));
      }
      emit.instruction(unknownInstructionId, 'conditional', 512);

      if (collisionSkills) {
        emit.skill(collisionSkills[0].id, 'trigger', 'turn-collision');
        emit.skill(collisionSkills[1].id, 'trigger', 'turn-collision');
      } else if (fallbackSkill) {
        emit.skill(fallbackSkill.id, 'trigger', 'turn-demo');
      }

      if (usedMcps.length > 0) {
        usedMcps.forEach((mcp, index) => {
          if (index === 0) {
            emit.mcpStart(mcp.id, true, 2600);
            emit.mcpCall(mcp.id, false, 5200, 'timeout');
          } else {
            emit.mcpStart(mcp.id, true, 180);
            emit.mcpCall(mcp.id, true, 240);
          }
        });
        emit.mcpStart(unknownMcpId, true, 120);
      } else {
        emit.mcpStart(unknownMcpId, false, 2600, 'spawn_error');
        emit.mcpCall(unknownMcpId, false, 5200, 'timeout');
      }

      emit.end('ok');
    },
  );

  return toJsonl(events);
}

function buildMismatchDropped(input: TraceSampleInput): string {
  const agent = primaryAgent(input.inventory);
  const instruction = instructionsFor(input.inventory, agent)[0];
  const skill = skillsFor(input.inventory, agent)[0];
  const mcp = enabledMcpsFor(input.inventory, agent)[0];
  const staticTokens = input.baseline.contextTax.totalEstimatedStartupTokens;
  const mismatchFingerprint = input.fingerprint === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64);

  const events = buildSessionEvents(
    {
      sessionId: 'sess-mismatch-01',
      eventPrefix: 'evt-mismatch',
      agent,
      fingerprint: mismatchFingerprint,
      tokenEstimatorVersion: input.tokenEstimatorVersion,
      runtimeStartupTokens: driftedTokens(staticTokens, 0.6),
    },
    (emit) => {
      if (instruction) {
        emit.instruction(instruction.id, instruction.tier, clampTokens(instruction.tokens));
      }
      if (skill) {
        emit.skill(skill.id, 'trigger', 'turn-mismatch');
      }
      if (mcp) {
        emit.mcpStart(mcp.id, true, 180);
        emit.mcpCall(mcp.id, true, 240);
      }
      emit.end('ok');
    },
  );

  return toJsonl(events, [
    '{not valid json',
    JSON.stringify({
      schemaVersion: 1,
      kind: 'unknown_kind',
      eventId: 'evt-mismatch-bad-01',
      sessionId: 'sess-mismatch-01',
      sequence: 99,
    }),
  ]);
}

export function buildTraceSample(input: TraceSampleInput): string {
  switch (input.preset) {
    case 'clean-matched':
      return buildCleanMatched(input);
    case 'mcp-incident':
      return buildMcpIncident(input);
    case 'mismatch-dropped':
      return buildMismatchDropped(input);
  }
}
