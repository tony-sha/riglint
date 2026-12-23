# Runtime Trace Protocol (Phases 1–3)

Reference for the explicit agent trace input accepted by `riglint trace`, the `riglint_runtime_trace` MCP tool, and the Pi `riglint-trace` command / `riglint_runtime_trace` tool. Everything in this document is a **synthetic protocol** — traces contain no prompts, file paths, tool arguments, commands, or raw error text.

- CLI: `riglint trace <trace.jsonl> [project-dir]`
- MCP tool: `riglint_runtime_trace({ traceText, targetDir, ... })`
- Pi command: `riglint-trace <trace.jsonl> [project-dir]`; Pi tool: `riglint_runtime_trace({ tracePath, targetDir? })`

The static 18 rules and their score are unchanged. Traces add six dynamic rules (`RL-RUN-01`..`RL-RUN-06`); see [rules-catalog.md](rules-catalog.md) for their semantics and thresholds.

Phases 2–3 add producers for this same format: `riglint hook claude-code`, `riglint adapter codex-exec`, `riglint adapter claude-transcript`, `riglint mcp-proxy`, `riglint probe mcp`, and `riglint probe skill`, plus `riglint manifest` and `riglint trace-watch` consumers. See [adapters.md](adapters.md) for usage and §8 below for how each producer fills IDs, references, failure codes, and storage budgets.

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

Events deliberately carry **no** paths, prompts, tool names, tool arguments, commands, scripts, URLs, environment variables, raw error text, or nested objects. IDs are the scanner's 12-character lowercase hex hashes (see §5). Probe diagnostics (failure stage/reason, exit status, stdout/stderr classification and any sanitized stdout preview) are returned only in the `probe mcp` result/CLI output and are never added to trace events; the trace keeps only the coarse `failureCode` field below.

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

- Every exported trace report passes through `redactTraceReport` before serialization; output contains counts, enums, numbers, fixed labels, and 12-character short hashes only. Raw events, paths, prompts, and IDs beyond the short hashes are never emitted. Redaction is a best-effort heuristic and cannot guarantee that every secret is removed; avoid emitting secrets to stdout/stderr and do not treat redacted reports or previews as a complete sanitizer.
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

---

## 8. Real adapter mapping (Phases 2–3)

Every producer writes the same allowlisted wire format above through `TraceWriter`. They supply `schemaVersion`, `kind`, `sessionId`, `sequence`, `eventId`, and the per-kind fields only; no producer writes prompts, tool inputs/results, commands, URLs, environment variables, cwd, transcript paths, script contents, or raw external IDs. `TraceWriter` emits `eventId = shortHash("event:" + sessionId + ":" + sequence)` and `sequence` starting at `0` per session; `turnId` appears only where noted.

| Producer | `sessionId` | `turnId` | `agent` | Entity IDs written |
| :--- | :--- | :--- | :--- | :--- |
| `hook claude-code` | `hashExternalId("claude-session", raw session_id)` = `shortHash("claude-session:" + raw)` | `hashExternalId("claude-turn", raw prompt_id)` when `prompt_id` is a non-empty string | `claude` | `skillId = resolveSkillByName(...).id` (or `shortHash("skill:" + name)` when unknown); `mcpServerId = resolveMcpServerByName(...).id` (or `shortHash("mcp:" + name)`); MCP state key `shortHash("hook-state:" + sessionId + ":" + tool_use_id)` |
| `adapter codex-exec` | `hashExternalId("codex-thread", thread_id)` = `shortHash("codex-thread:" + thread_id)`; without a valid `thread.started`, `shortHash("codex-stream:" + sha256Hex(inputText))` | none | `codex` | `mcpServerId = resolveMcpServerByName(...).id` (or `shortHash("mcp:" + serverName)`) |
| `adapter claude-transcript` | `hashExternalId("claude-transcript-session", sessionId)` = `shortHash("claude-transcript-session:" + raw)` (first valid `sessionId` fixes the session) | `hashExternalId("claude-transcript-turn", key)` = `shortHash("claude-transcript-turn:" + key)` where `key` is a non-empty `promptId` on non-sidechain lines, or the `uuid` of the next main-chain user input; omitted for sidechain lines and when no reliable key exists | `claude` | `skillId = resolveSkillByName(context.fullInventory, skillName, "claude").id` (or `shortHash("skill:" + normalizedName)` when unknown); `mcpServerId = resolveMcpServerByName(context.fullInventory, extractClaudeMcpServerName(...), "claude").id` (or `shortHash("mcp:" + serverName)`); tool-use dedup/pending key `shortHash("claude-transcript-tool-use:" + rawToolUseId)` |
| `mcp-proxy` | `shortHash("mcp-proxy:" + randomBytes(16).toString("hex"))` (fresh 12-hex session per proxy run) | none | resolved `server.agent` | `mcpServerId = server.id` (`record.id`) for every `mcp_started` / `mcp_called` |
| `probe mcp` | `shortHash("probe-mcp:" + randomBytes(16).toString("hex"))` | none | resolved `server.agent` | `mcpServerId = server.id`; never writes `mcp_called` |
| `probe skill` | `shortHash("probe-skill:" + randomBytes(16).toString("hex"))` | none | resolved `record.agent` | `skillId = record.id`; `activationMode:"explicit"` |

### 8.1 Report reference formulas

The analyzer derives display references only from accepted events and the static baseline (never from raw external IDs):

- `sessionRef = shortHash("session:" + sessionId)`; `turnRef = shortHash("turn:" + sessionId + ":" + turnId)`.
- `serverRef = shortHash("mcp:" + mcpServerId)` — so for `mcp-proxy` and `probe mcp`, `serverRef = shortHash("mcp:" + server.id)`; unknown servers use their 12-hex `mcpServerId` the same way.
- Known skill `skillRef = buildSkillGroupIndex(fullInventory.skills).resolve(record.id).skillRef`, i.e. `shortHash("skillgroup:" + groupName)` (when the skill has a group name, otherwise `shortHash("skillgroup:id:" + record.id)`). Unknown skill IDs use `shortHash("skill:" + skillId)`. `probe skill` reports this exact known-skill `skillRef`.
- Instruction IDs, MCP IDs, and skill IDs written by any adapter must match the baseline ID formulas in §5 or the report raises `RL-RUN-01` unknown-reference findings.

### 8.2 Failure-code mapping by producer

| Producer | Event | `failureCode` |
| :--- | :--- | :--- |
| `hook claude-code` | `mcp_called` from `PostToolUseFailure` | `is_interrupt === true` → `unknown`; otherwise `tool_error`. `PostToolUse` is `ok:true`. Duration uses `duration_ms` when valid, else hook-state elapsed time, else `0`. |
| `adapter codex-exec` | `mcp_called` | `completed` → `ok:true`; `failed`/`error`, or empty status with non-null `error` → `tool_error`; `interrupted` and any other non-empty status (including `in_progress`) → `unknown`; started items still pending at EOF → `protocol_error`. |
| `adapter claude-transcript` | `mcp_called` | `tool_result.is_error === true` → `ok:false`, `failureCode:"tool_error"`; otherwise `ok:true`. `durationMs` uses result-start timestamp delta clamped to `0..600000` when both parse and result ≥ start, else `0`. Pending tool_use calls at EOF emit no event and mark the session incomplete; results without a pending call are ignored as orphan results. |
| `mcp-proxy` | `mcp_started` | spawn failure → `spawn_error`; initialize JSON-RPC error / invalid result / decoder failure / early child exit while initialize pending → `protocol_error`; initialize deadline exceeded → `timeout`. |
| `mcp-proxy` | `mcp_called` | JSON-RPC error response → `tool_error`; response with non-object/absent result or pending call ended by child exit/abort/startup timeout → `protocol_error`; `notifications/cancelled` match → `unknown`. |
| `probe mcp` | `mcp_started` | spawn failure → `spawn_error`; initialize/tools-list error, invalid result, version mismatch, stdout framing/JSON failure, early exit, write failure, pagination/tool limit, or other protocol failure → `protocol_error`; total deadline → `timeout`. Finer-grained stage/reason and stdout/stderr diagnostics stay in the probe result/CLI output, not in the trace. |
| `probe skill` | — | Always `session_end` status `ok`; no failure events. |

`session_end` status rules per producer:

- `hook claude-code`: `SessionEnd` reason/status matching `/error|fail/i` → `error`, matching `/abort|interrupt|cancel/i` → `aborted`, otherwise `ok` (e.g. `prompt_input_exit`, `clear`, `logout`, `user_interrupt`). Repeated `SessionEnd` is ignored (`session_end` written once).
- `adapter codex-exec`: any sticky `turn.failed`/`error` or incomplete MCP call at EOF → `error`, otherwise `ok`.
- `adapter claude-transcript`: `session_end` is written only for complete sessions (`invalidLines`, `oversizedLines`, `orphanResults`, pending MCP calls at EOF, and mixed `sessionId` lines all zero); `isApiErrorMessage === true` or an explicit API error system record → `error`, otherwise `ok`. Incomplete sessions omit `session_end`, so RL-RUN-02/05/06 do not fire while RL-RUN-01/03/04 remain evaluable.
- `mcp-proxy`: abort/signal → `aborted`; otherwise any protocol failure (decoder failure, initialize failure/timeout/early exit, nonzero child exit, spawn failure, observed protocol-error responses/pending calls) → `error`, otherwise `ok`.
- `probe mcp`: spawn/initialize/tools-list failure → `error`, success → `ok`.

### 8.3 Locks, permissions, and budgets

- `TraceWriter` appends under a sibling lock directory (`<trace>.lock`) created `0700` with owner metadata and guarded against stale-lock races; default lock wait is `15s` and stale threshold is `10s` (configurable in the Node API). Newly created trace files are `0600`; newly created parent directories are `0700`; existing directory permissions are not modified.
- Existing traces are validated before every append. Corrupt JSON, orphan events, duplicate sequences/event IDs, a half-written trailing line, or a trace already at the event cap is rejected (`TRACE_WRITER_CORRUPT_TRACE` / `TRACE_WRITER_TOO_LARGE` / related fixed `TRACE_WRITER_*` codes) and left byte-for-byte unchanged. Never append to a damaged trace; rotate it.
- Shared writer caps: 10 MiB total trace bytes, 100,000 physical lines, 50,000 accepted events globally, 10,000 accepted events per session, 4 KiB per line, 16 fields per line. A live adapter that reaches a cap fails with a fixed writer error rather than truncating existing history.
- Per-producer input caps: Claude hook payload ≤ 1 MiB (`HOOK_INPUT_TOO_LARGE`); Codex exec input ≤ 10 MiB (`CODEX_INPUT_TOO_LARGE`); Claude Code transcript input ≤ 32 MiB (`CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE`), ≤ 100,000 physical lines (`CLAUDE_TRANSCRIPT_LINE_LIMIT`), ≤ 4 MiB per line (oversized lines are dropped and make the session incomplete), and ≤ 10,000 mapped events / pending MCP calls (`CLAUDE_TRANSCRIPT_EVENT_LIMIT`), with invalid UTF-8 rejected (`CLAUDE_TRANSCRIPT_INVALID_INPUT`) and all input validated before the trace is touched; hook state files ≤ 4 KiB; MCP probe JSON config ≤ 16 MiB and TOML config ≤ 1 MiB; MCP proxy/probe JSON-RPC frames follow their protocol limits (probe caps cumulative tool JSON at 16 MiB and 10,000 tools).

### 8.4 `timestampMs` semantics

- **Wire format:** `timestampMs` is an optional non-negative safe integer on every event (see §1), validated during parsing but never exported in the report and not required to be monotonic.
- **Parser:** accepted lines may carry `timestampMs`; the parser validates it and strips it from the returned event object. Adapters and `TraceWriter` do **not** synthesize or write `timestampMs` lines.
- **Producer timing:** durations (`mcp_started.durationMs`, `mcp_called.durationMs`) are measured directly by each producer with a monotonic/wall-clock delta clamped to `0..600000` (or provided by hook `duration_ms` / Codex item duration fields). `adapter codex-exec` replaying static JSONL without duration fields measures near-zero elapsed time; see the replay caveat in [adapters.md](adapters.md). `adapter claude-transcript` derives `mcp_called.durationMs` from the paired tool_use/tool_result timestamps when both parse and the result is not earlier than the start (otherwise `0`); it never writes `runtimeStartupTokens`, so RL-RUN-06 stays `skipped_missing_runtime_tokens`. `trace-watch` output is derived from the trace bytes and contains no wall-clock timestamps.

### 8.5 Never-written sensitive fields

No adapter, probe, manifest, watch report, or exported trace report writes any of the following to the trace or stdout/stderr diagnostics (fixed error codes only):

- prompts, messages, reasoning, agent text, tool names, tool arguments/parameters, tool results, raw JSON-RPC params/results/errors;
- absolute or relative filesystem paths, transcript paths, cwd, config paths, raw source file contents;
- commands, argv, child stdout/stderr (except the disclosed transparent `mcp-proxy` passthrough: child stdout as MCP protocol traffic to the proxy's stdout and child stderr to the proxy's stderr, and the bounded, sanitized `probe mcp` stdout preview described in [adapters.md](adapters.md) — never written to the trace), environment variables, headers, URLs, credentials, or raw external session/turn/tool IDs;
- skill body content, descriptions, or script contents.

Only hashed 12-hex IDs, coarse metrics, counts, fixed enums, booleans, and validated durations reach the trace. The one deliberate raw-passthrough exception is `mcp-proxy`: the child server's stdout is transparently forwarded byte-for-byte to the proxy's own stdout as MCP protocol traffic, and the child server's stderr is transparently forwarded byte-for-byte to the proxy's own stderr. Neither stream is written to the trace: the proxy observes parsed stdout JSON-RPC only for coarse lifecycle events, and stderr is not parsed. `probe mcp` failure results/CLI JSON may additionally carry fixed diagnostic enums/counts and a bounded sanitized stdout preview (total length at most 160 Unicode code points including the trailing `...` when truncated, with launch metadata/URLs/paths/secrets redacted to fixed placeholders; redaction is best-effort and cannot guarantee every secret is removed, so avoid emitting secrets to server stdout/stderr); raw stderr is never emitted, only a fixed count/classification summary. None of these probe diagnostic fields are written to the trace. `probe mcp` negotiates the strict MCP protocol version `2025-03-26` (a mismatched returned version fails as `version_mismatch`; an omitted returned version is tolerated) and preserves the fixed CLI error-code/exit-code contract (`riglint: <CODE>` on stderr for fixed configuration/usage errors; runtime probe failures exit `1` with `ok: false` on stdout/JSON). See [adapters.md](adapters.md).
