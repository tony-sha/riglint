# Runtime Trace Protocol (Phase 1)

Reference for the explicit agent trace input accepted by `riglint trace`, the `riglint_runtime_trace` MCP tool, and the Pi `riglint-trace` command / `riglint_runtime_trace` tool. Everything in this document is a **synthetic protocol** — traces contain no prompts, file paths, tool arguments, commands, or raw error text.

- CLI: `riglint trace <trace.jsonl> [project-dir]`
- MCP tool: `riglint_runtime_trace({ traceText, targetDir, ... })`
- Pi command: `riglint-trace <trace.jsonl> [project-dir]`; Pi tool: `riglint_runtime_trace({ tracePath, targetDir? })`

The static 18 rules and their score are unchanged. Traces add six dynamic rules (`RL-RUN-01`..`RL-RUN-06`); see [rules-catalog.md](rules-catalog.md) for their semantics and thresholds.

---

## 1. Encoding and common envelope

- UTF-8 JSONL: **one flat JSON object per line**. A leading UTF-8 BOM (`EF BB BF`) is stripped once. Lines are split on `0x0A`; at most one trailing `0x0D` is removed per line.
- Lines containing only ASCII whitespace (space, tab, CR) are skipped: they count toward the physical-line budget but not toward events or dropped events.
- Every event shares these fields (the field-count cap of 16 includes the common fields and `kind`):

| Field | Required | Constraint |
| :--- | :--- | :--- |
| `schemaVersion` | yes | JSON integer, must be `1` |
| `kind` | yes | one of the six event kinds below |
| `eventId` | yes | `^[A-Za-z0-9._-]{1,64}$`, unique across the whole trace (compared only against accepted events) |
| `sessionId` | yes | `^[A-Za-z0-9._-]{1,64}$` |
| `turnId` | no | `^[A-Za-z0-9._-]{1,64}$`; may appear on any event but only `skill_activated` participates in turn grouping |
| `sequence` | yes | non-negative safe integer, strictly increasing within a session, starting at `0` |
| `timestampMs` | no | non-negative safe integer; validated only, never exported |

Strict JSON rules: no duplicate keys (last-wins is not accepted), no trailing content, no invalid escapes or invalid UTF-8. Numeric fields must use canonical decimal integer literals (`0` or `[1-9][0-9]*`) that are `Number.isSafeInteger` — `1.0`, `1e0`, `-0`, leading zeros, and decimals are rejected. Booleans must be JSON `true`/`false`; `null` is not a valid value. The root must be a plain object whose values are all scalars (depth ≤ 2). Any string value is at most **256 Unicode code points**.

---

## 2. Event allowlist

Beyond the common fields, only the listed fields are allowed per kind. Any other key (including another event kind's fields) is dropped as `unknown_field`.

| `kind` | Required extra fields | Optional extra fields | Constraints |
| :--- | :--- | :--- | :--- |
| `session_start` | `agent`, `baselineFingerprint`, `tokenEstimatorVersion` | `runtimeStartupTokens` | `agent` is one of the existing `AgentId` values (no new agents); `baselineFingerprint` is `^[0-9a-f]{64}$`; `tokenEstimatorVersion` is `^[A-Za-z0-9._-]{1,32}$`; `runtimeStartupTokens` is 0–1,000,000 safe integer tokens |
| `instruction_loaded` | `instructionId`, `tier`, `tokens` | — | `instructionId` is `^[0-9a-f]{12}$`; `tier` ∈ `always-loaded` \| `conditional` \| `on-demand`; `tokens` 0–1,000,000 |
| `skill_activated` | `skillId`, `activationMode` | — | `skillId` is `^[0-9a-f]{12}$`; `activationMode` ∈ `startup` \| `trigger` \| `explicit` |
| `mcp_started` | `mcpServerId`, `ok`, `durationMs` | `failureCode` | `mcpServerId` is `^[0-9a-f]{12}$`; `ok` boolean; `durationMs` 0–600,000; `ok=false` requires `failureCode`, `ok=true` forbids it; `failureCode` ∈ `timeout` \| `spawn_error` \| `protocol_error` \| `tool_error` \| `unknown` |
| `mcp_called` | `mcpServerId`, `ok`, `durationMs` | `failureCode` | same semantics as `mcp_started` |
| `session_end` | `status` | — | `status` ∈ `ok` \| `error` \| `aborted` |

Events deliberately carry **no** paths, prompts, tool names, tool arguments, commands, scripts, URLs, environment variables, raw error text, or nested objects. IDs are the scanner's 12-character lowercase hex hashes (see §5).

---

## 3. Budgets and input errors

### File-level errors (whole input, exit `1` / fixed `isError` code)

| Condition | CLI | Pi tool / error code |
| :--- | :--- | :--- |
| Path is `-` / empty | fixed usage error | `INVALID_ARGUMENTS` |
| Not a regular file | fixed message | `TRACE_NOT_REGULAR_FILE` |
| Unreadable | fixed message | `TRACE_UNREADABLE` |
| UTF-8 bytes > 10,485,760 (10 MiB, inclusive boundary allowed) | fixed message | `TRACE_TOO_LARGE` |
| Physical lines > 100,000 (inclusive boundary allowed) | fixed message | `TRACE_LINE_LIMIT` |

The MCP tool accepts inline `traceText` only, so it reports `INVALID_ARGUMENTS`, `TRACE_TOO_LARGE`, or `TRACE_LINE_LIMIT` (plus `TARGET_INVALID` / `SCAN_FAILED`); it never touches a trace path.

Line counting splits on `0x0A` and removes the single empty trailing segment produced by a final newline; empty lines count. The error text never echoes the absolute path, line content, or raw IDs.

### Line-level budgets (drop the row, continue parsing)

| Budget | Boundary | Drop reason |
| :--- | :--- | :--- |
| Line UTF-8 bytes (after CR/LF removal) | ≤ 4,096 | `line_too_long` |
| String value length | ≤ 256 code points | `string_too_long` |
| Root object keys (incl. common fields) | ≤ 16 | `too_many_fields` |
| JSON depth (scalar values only) | depth ≤ 2 | `too_deep` |
| Accepted events per session (incl. start/end) | ≤ 10,000 | `session_event_limit` |
| Accepted events globally | ≤ 50,000 | next non-blank line stops parsing: `truncated=true`, `stopReason='event_limit'` |

There are **17 closed drop reasons**, and `droppedEvents.byReason` always contains every key (zeros included):

```
invalid_json, unsupported_schema, unknown_kind, unknown_field, invalid_field,
too_many_fields, too_deep, line_too_long, string_too_long, duplicate_event_id,
orphan_event, duplicate_session_start, duplicate_session_end, post_end_event,
sequence_gap, sequence_regression, session_event_limit
```

Line-level problems never produce exit code `1`; they are counted and surfaced in the report.

### Session / sequence state machine

- One accepted `session_start` per `sessionId`; the first accepted event of a session must be `session_start` with `sequence: 0`. Other events without a prior accepted start are `orphan_event`.
- A second `session_start` on an active session is `duplicate_session_start`; a second `session_end` is `duplicate_session_end`; other events after end are `post_end_event`.
- Expected sequence is `lastSequence + 1`. A smaller sequence is `sequence_regression` (dropped, anchor unchanged); a larger one is `sequence_gap` (dropped, anchor advances to the gap value); an exact match is accepted.
- A legal `session_end` closes the session. If `session_end` is dropped (e.g. session event limit), the session stays `complete=false`.

---

## 4. Processing order per line

The first matching condition is the row's unique drop reason:

1. Strip one trailing CR; blank/whitespace-only lines are skipped (counted in `linesProcessed`). If 50,000 events are already accepted, stop before parsing the next non-blank line (`event_limit`).
2. UTF-8 byte length ≤ 4,096 (`line_too_long`).
3. Strict UTF-8 decode + strict JSON parse (`invalid_json`).
4. No object/array values (`too_deep`).
5. Key count ≤ 16 (`too_many_fields`).
6. `schemaVersion` present/integer (`invalid_field`) and equals `1` (`unsupported_schema`).
7. `kind` present/string (`invalid_field`) and known (`unknown_kind`).
8. Per-kind field allowlist (`unknown_field`).
9. String code-point length ≤ 256 (`string_too_long`).
10. Common + per-event required/optional/type/range/mutex/canonical-literal checks (`invalid_field`).
11. Global `eventId` uniqueness against accepted events (`duplicate_event_id`).
12. Session existence / duplicate start-end / post-end checks.
13. Session event cap 10,000 (`session_event_limit`; before sequence anchor updates).
14. Sequence regression/gap/normal checks.
15. Accept, register `eventId`, advance state.

---

## 5. Baseline IDs and `baselineFingerprint`

Runtime IDs reference the same scanner-generated 12-character lowercase hex IDs used by the static baseline:

- instruction: `shortHash("${scope}:${agent}:${displayPath}")`
- skill: `shortHash("${scope}:${agent}:${skillMdDisplayPath}")`
- MCP server: `shortHash("${scope}:${agent}:${sourceFile}:${name}")`

The fingerprint is computed from the **full unfiltered inventory** (before `--project-only`/`--global-only`), so it is identical regardless of view, language, theme, or sort options. Each entity contributes one line:

```text
instruction:<id>:<contentHash>
skill:<id>:<contentHash>
mcp:<id>:<configHash>
```

All lines are sorted by ASCII code-unit order and joined with `\n`. The canonical string and fingerprint are:

```ts
const lines = [
  ...inventory.instructions.map((x) => `instruction:${x.id}:${x.contentHash}`),
  ...inventory.skills.map((x) => `skill:${x.id}:${x.contentHash}`),
  ...inventory.mcpServers.map((x) => `mcp:${x.id}:${x.configHash}`),
].sort();
const canonical = `riglint-baseline-v1\n${TOKEN_ESTIMATOR_VERSION}\n${lines.join('\n')}`;
const baselineFingerprint = sha256Hex(canonical); // 64 lowercase hex chars
```

`TOKEN_ESTIMATOR_VERSION` is currently `heuristic-v1`. With zero entities the canonical string is `riglint-baseline-v1\nheuristic-v1\n` (trailing LF retained), whose SHA-256 is `b23a4098f1197697233960097e465ad58ba05ee34fb7a5540adde19df085add1`. A trace's `session_start.baselineFingerprint` is compared with this value: `matched` when equal, otherwise `mismatch` (a diagnostic, never a finding or a gate by itself).

View filtering (`filterInventory`) happens after the full scan: `--project-only` keeps `scope === 'project'`, `--global-only` keeps `scope === 'global'`, and both together are rejected. The static baseline report is audited from the filtered inventory; the fingerprint always comes from the full inventory.

---

## 6. Redaction and transport limits

- Every exported trace report passes through `redactTraceReport` before serialization; output contains counts, enums, numbers, fixed labels, and 12-character short hashes only. Raw events, paths, prompts, and IDs beyond the short hashes are never emitted.
- The CLI writes full reports to stdout and explicit `--html`/`--json-out`/`--sarif-out` paths.
- MCP/Pi tool responses are compacted to ≤ 18 KiB: `runtime.totals` is injected first (`totalSessions`, `totalEvents`, `totalSkillActivations`, `totalMcpServers`, `totalUnknownRefs`, `totalDroppedEvents`), arrays are halved from the head in fixed order (`baseline.findings`, `baseline.collisions`, `baseline.driftMatrix`, `baseline.dietPlan`, `runtime.findings`, `runtime.sessions`, `runtime.mcpStats`, `runtime.skillActivations`, `runtime.tokenComparison`, `runtime.unknownReferences`), and `runtime.compacted=true` is set. If everything is drained and the payload still exceeds the limit, a fixed fallback envelope is returned with `truncated:true`.

---

## 7. Synthetic trace example

The following is fully synthetic: IDs are placeholder hashes, agents are real enum values, and no path or prompt appears. It opens a matched session, loads one instruction and one skill, starts/calls an MCP server, and closes normally.

```jsonl
{"schemaVersion":1,"kind":"session_start","eventId":"evt-000000000001","sessionId":"sess-example-01","sequence":0,"timestampMs":1760000000000,"agent":"claude","baselineFingerprint":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","tokenEstimatorVersion":"heuristic-v1","runtimeStartupTokens":12000}
{"schemaVersion":1,"kind":"instruction_loaded","eventId":"evt-000000000002","sessionId":"sess-example-01","sequence":1,"instructionId":"0123456789ab","tier":"always-loaded","tokens":4200}
{"schemaVersion":1,"kind":"skill_activated","eventId":"evt-000000000003","sessionId":"sess-example-01","turnId":"turn-1","sequence":2,"skillId":"abcdef012345","activationMode":"startup"}
{"schemaVersion":1,"kind":"mcp_started","eventId":"evt-000000000004","sessionId":"sess-example-01","sequence":3,"mcpServerId":"cafebabe0001","ok":true,"durationMs":320}
{"schemaVersion":1,"kind":"mcp_called","eventId":"evt-000000000005","sessionId":"sess-example-01","turnId":"turn-2","sequence":4,"mcpServerId":"cafebabe0001","ok":false,"durationMs":4800,"failureCode":"timeout"}
{"schemaVersion":1,"kind":"session_end","eventId":"evt-000000000006","sessionId":"sess-example-01","sequence":5,"status":"ok"}
```

A couple of deliberately bad rows demonstrate drop accounting (they are counted, not fatal):

```jsonl
{"schemaVersion":1,"kind":"unknown_kind","eventId":"evt-bad-0001","sessionId":"sess-example-01","sequence":6}
{not valid json
```

Run it against a project whose baseline contains the matching `0123456789ab` instruction / `abcdef012345` skill / `cafebabe0001` MCP IDs and whose fingerprint matches the `session_start` value; otherwise `RL-RUN-01` unknown-reference findings and a `baseline_mismatch` diagnostic are expected.

```bash
riglint trace synthetic.jsonl --project-only --lang en
riglint trace synthetic.jsonl --sarif-out synthetic.sarif --strict
```
