# Real Adapters, Live Watch & Active Probes (Phases 2–3)

Reference for the runtime adapters added in phases 2–3. All examples use synthetic project, server, skill, and trace names under a placeholder home directory (`~/demo-project`). None of these commands print prompts, tool arguments/results, commands, environment variables, URLs, transcript paths, or raw external IDs.

The static audit and `riglint trace` remain strictly read-only. The adapter and probe commands described here spawn local commands **only when you explicitly run them** (see the individual disclosures).

---

## 1. `riglint manifest`

```bash
riglint manifest ~/demo-project --out ~/demo-project/.riglint/manifest.json
```

Prints the deterministic baseline manifest (pretty JSON + trailing newline) to stdout and, with `--out`, atomically writes the same bytes to a file. `--json` is accepted and is a no-op. `--project <dir>` is an alternative to the positional project directory.

`--out` safety: parent directories are created with mode `0700` (existing directory permissions are never changed); the final parent must be a real directory (symlinks and non-directories are rejected); the target must not be a symlink, directory, or non-regular file; a unique `0600` temp file is written, `fsync`ed, and renamed into place. Errors are fixed codes (`ADAPTER_INVALID_ARGUMENT`, `ADAPTER_IO_ERROR`, `ADAPTER_SCAN_FAILED`) with exit code `1`; stdout stays empty on failure.

---

## 2. `riglint mcp-proxy`

```bash
riglint mcp-proxy \
  --project ~/demo-project \
  --server example-server \
  --trace ~/demo-project/.riglint/trace.jsonl \
  -- node ./tools/example-server.mjs
```

Proxies a stdio MCP session byte-for-byte and appends redacted runtime trace events. Configuration is used only to resolve the named server's identity (`--server`, optional `--agent`/`--scope`); the proxied command and arguments come exclusively from the `--` passthrough and are spawned without a shell. `--startup-timeout-ms` defaults to `30000` (range `100..600000`).

**Wrap a server in an MCP client config** (example for a client that accepts `mcpServers`):

```json
{
  "mcpServers": {
    "example-server": {
      "command": "npx",
      "args": [
        "-y", "@your-scope/riglint", "mcp-proxy",
        "--project", "~/demo-project",
        "--server", "example-server",
        "--trace", "~/demo-project/.riglint/trace.jsonl",
        "--", "node", "./tools/example-server.mjs"
      ]
    }
  }
}
```

Expand `~` to your own project directory before use. Stdout is reserved for MCP traffic; proxy diagnostics go only to stderr as `riglint: <CODE>`.

**Disclosure — transparent stderr:** the child server's stderr is forwarded unchanged to the proxy's stderr. It is not parsed, recorded in the trace, or redacted. Whatever the server itself prints there reaches the terminal/log.

**Lifecycle:** the proxy records `session_start`, observes the JSON-RPC `initialize` and `tools/call` traffic, records `mcp_started`/`mcp_called`, and closes with `session_end` (`ok`, `error`, or `aborted`). A spawn failure still writes the failure events and then exits `1` with `MCP_PROXY_SPAWN_FAILED` and empty stdout. If the initialize request is pending when the child exits early, the proxy records `protocol_error` and exits `1`. `SIGINT`/`SIGTERM` terminate the child process group and close the session as `aborted`. Parameters, tool names, results, errors, commands, and environment are never written to the trace.

---

## 3. `riglint hook claude-code`

```bash
riglint hook claude-code --project ~/demo-project --trace ~/demo-project/.riglint/trace.jsonl
```

Reads a single hook JSON payload from stdin (bounded at 1 MiB) and appends trace events for supported Claude Code hook events. stdout is always empty; errors are `riglint: <CODE>` on stderr with exit `1`. Unsupported events exit `0` and create no trace file or state.

Synthetic `.claude/settings.json` hooks example:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "riglint hook claude-code --project . --trace .riglint/trace.jsonl" } ] }
    ],
    "SessionEnd": [
      { "hooks": [ { "type": "command", "command": "riglint hook claude-code --project . --trace .riglint/trace.jsonl" } ] }
    ],
    "PreToolUse": [
      { "matcher": "*", "hooks": [ { "type": "command", "command": "riglint hook claude-code --project . --trace .riglint/trace.jsonl" } ] }
    ],
    "PostToolUse": [
      { "matcher": "*", "hooks": [ { "type": "command", "command": "riglint hook claude-code --project . --trace .riglint/trace.jsonl" } ] }
    ],
    "PostToolUseFailure": [
      { "matcher": "*", "hooks": [ { "type": "command", "command": "riglint hook claude-code --project . --trace .riglint/trace.jsonl" } ] }
    ]
  }
}
```

Example synthetic payloads:

```json
{"session_id":"demo-session-001","hook_event_name":"SessionStart"}
{"session_id":"demo-session-001","hook_event_name":"PreToolUse","tool_name":"Skill","tool_input":{"skill":"demo-skill"},"prompt_id":"demo-prompt-1"}
{"session_id":"demo-session-001","hook_event_name":"PreToolUse","tool_name":"mcp__example_server__lookup","tool_use_id":"demo-tool-use-1","mcp_server":"example-server","prompt_id":"demo-prompt-1"}
{"session_id":"demo-session-001","hook_event_name":"PostToolUse","tool_use_id":"demo-tool-use-1","duration_ms":42}
{"session_id":"demo-session-001","hook_event_name":"SessionEnd","reason":"prompt_input_exit"}
```

- Session and turn IDs are hashed (`claude-session:<raw>` / `claude-turn:<raw>`); raw IDs are never stored. MCP pre/post timing uses a short-lived `0600` state file under the OS temp directory keyed by a hash of session + tool-use ID. State files older than 24 hours are cleaned best-effort.
- Only allowlisted fields are read (`session_id`, `hook_event_name`, `tool_name`, `tool_use_id`, `duration_ms`, `prompt_id`, `reason`, `status`, `is_interrupt`, `mcp_server`, and `tool_input.skill` for `Skill`). Everything else — prompts, other tool inputs, tool responses, transcripts, cwd, errors — is discarded.
- `SessionEnd` maps `error`/`fail` reasons or statuses to `error`, `abort`/`interrupt`/`cancel` to `aborted`, otherwise `ok`.
- If the trace session is already closed, late events are ignored without error. Invalid UTF-8/JSON or oversized input gives fixed codes (`HOOK_INVALID_INPUT`, `HOOK_INPUT_TOO_LARGE`) and never echoes content.

---

## 4. `riglint adapter codex-exec`

```bash
codex exec --json "Summarize the repository status" | riglint adapter codex-exec \
  --project ~/demo-project \
  --trace ~/demo-project/.riglint/trace.jsonl

# Or from a saved JSONL file:
riglint adapter codex-exec --project ~/demo-project --trace ~/demo-project/.riglint/trace.jsonl --input events.jsonl
```

Reads Codex exec JSONL from stdin (when `--input` is omitted or `-`) or from a regular file, bounded at 10 MiB. stdout is always empty; errors use fixed codes (`CODEX_INPUT_TOO_LARGE`, `CODEX_INVALID_INPUT`, `ADAPTER_IO_ERROR`). A leading BOM is stripped and CRLF is normalized; blank lines are ignored; non-empty invalid JSON lines are counted as `invalidLines` without failing.

The adapter records `session_start` from `thread.started.thread_id` (hashed `codex-thread:<id>`) and `mcp_called` from `mcp_tool_call` items. If MCP items appear without a valid thread ID, it derives `codex-stream:<sha256-of-input>` so the stream is still representable. It never outputs item arguments, results, error text, agent messages, or reasoning.

**Replay timing caveat:** when replaying a saved JSONL file whose items have no `duration_ms`/`durationMs`/`duration` field, the adapter uses wall-clock time between reading the lines, so durations are approximately `0`. RL-RUN-04 latency findings from such a replay do not reflect the original execution time. Use a live pipe (or records with explicit durations) for meaningful latency measurement.

---

## 5. `riglint adapter claude-transcript`

```bash
riglint adapter claude-transcript --project ~/demo-project \
  --trace ~/demo-project/.riglint/trace.jsonl \
  --input ~/demo-project/.riglint/transcript.jsonl

# Or stream an explicitly supplied transcript JSONL from stdin (the default when --input is omitted or -):
cat transcript.jsonl | riglint adapter claude-transcript \
  --project ~/demo-project --trace ~/demo-project/.riglint/trace.jsonl
```

Reads an explicitly supplied Claude Code session transcript JSONL file or stdin. It never scans `~/.claude` or any hidden directory, never recurses directories, and never merges multiple sessions. `--project` is optional and defaults to the current directory; `--trace` is required. The input must be a regular file (symlinks, directories, FIFOs, and devices are rejected) and is opened read-only with `O_NOFOLLOW` on non-Windows platforms.

Input bounds: ≤32 MiB total (`CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE`), ≤100,000 physical lines (`CLAUDE_TRANSCRIPT_LINE_LIMIT`), ≤4 MiB per line (oversized lines are dropped, counted in `oversizedLines`, and make the session incomplete), and ≤10,000 mapped trace events (`CLAUDE_TRANSCRIPT_EVENT_LIMIT`). Invalid UTF-8 is rejected (`CLAUDE_TRANSCRIPT_INVALID_INPUT`) before anything is written. All input is validated before the trace is touched; structure, I/O, and limit errors leave no partial trace. stdout is always silent on success; failures exit `1` with `riglint: <CODE>` only.

Mapping: the first valid `sessionId` fixes the session (`hashExternalId("claude-transcript-session", raw)` = `shortHash("claude-transcript-session:" + raw)`). Main-chain turns use a non-empty `promptId` (hashed `claude-transcript-turn:<raw>`) or the `uuid` of the next main-chain user input; sidechain lines are never merged into the main turn and omit `turnId`. `Skill` tool_use blocks map to `skill_activated` (`activationMode: "trigger"`), and `mcp__<server>__<tool>` tool_use/tool_result pairs map to `mcp_called` only (never `mcp_started`), with `durationMs` derived from the pair's timestamps when both parse and `result >= start` (otherwise `0`). Duplicate tool-use IDs are deduplicated by a hashed key; results without a pending call are ignored and counted as orphan results. Pending MCP calls at EOF produce no failure event and mark the session incomplete.

Completeness: a session is complete only when there are no invalid lines, oversized lines, orphan results, pending MCP calls at EOF, or lines from another `sessionId`. Complete sessions emit `session_end` (`error` when `isApiErrorMessage === true` or an API error system record is present, otherwise `ok`); incomplete sessions omit `session_end`. No valid `sessionId` yields `handled: false`, `eventsWritten: 0`, and no trace file.

Allowlisted fields only: `type`, `sessionId`, `uuid`, `parentUuid`, `timestamp`, `isSidechain`, `promptId`, `isApiErrorMessage`, `message.role`, `message.content`, `message.stop_reason`, `tool_use.id`/`name`/`input.skill` (or `input.name` for `Skill` only), and `tool_result.tool_use_id`/`is_error`. Prompt text, assistant text, thinking/reasoning, tool inputs and results, `cwd`, paths, URLs, environment variables, API keys, model names, git branches, raw error messages, and raw IDs are never read into output. Unknown fields and non-allowlisted content blocks are ignored.

**Known limits:** only the documented Claude Code JSONL `tool_use`/`tool_result` structures are mapped; newer/unknown line schemas are ignored and can make a session incomplete. Startup token counts are not inferred (`runtimeStartupTokens` is never written, so RL-RUN-06 stays skipped). Sidechain turns are not merged into the main turn. Re-importing the same transcript is not idempotently deduplicated across runs in v1.

---

## 6. `riglint trace-watch`

```bash
riglint trace-watch ~/demo-project/.riglint/trace.jsonl ~/demo-project --once
riglint trace-watch ~/demo-project/.riglint/trace.jsonl ~/demo-project --interval-ms 500 --max-updates 10 --json
```

Re-analyzes a trace file as it grows and emits a redacted report on each change (terminal report by default, one-line JSON with `--json`). `--once` emits a single snapshot and exits `0`; `--max-updates <n>` exits `0` after `n` updates; `SIGINT`/`SIGTERM` cancel the wait and exit `0`. `--interval-ms` defaults to `500` (range `20..60000`). `--project-only` and `--global-only` are mutually exclusive. `--lang auto` follows the same precedence as the other commands (`RIGLINT_LANG`, project content detection, `LC_ALL`/`LANG`, then `en`).

**Static baseline is not refreshed:** the project/global static baseline is scanned once at startup. Editing `CLAUDE.md`, skills, or MCP configs while the watcher runs is not picked up — restart the watcher to refresh the baseline. Trace-file content is re-read on each update.

In continuous mode only bytes before the last complete newline are analyzed, so a half-written trailing line does not trigger an update. Truncation or atomic replacement of the file is detected by comparing the complete-prefix bytes. File errors are fixed codes (`WATCH_INVALID_ARGUMENT`, `WATCH_FILE_ERROR`, `TRACE_UNREADABLE`, `TRACE_NOT_REGULAR_FILE`, `TRACE_TOO_LARGE`, `TRACE_LINE_LIMIT`).

---

## 7. `riglint probe mcp`

```bash
riglint probe mcp example-server ~/demo-project --timeout-ms 10000 --trace-out ~/demo-project/.riglint/probe.jsonl --json
```

Resolves a configured stdio MCP server from the scanned inventory, re-reads its launch specification safely from the config file, spawns it locally, performs `initialize` + `tools/list` (including pagination), and reports coarse metrics (`ok`, `serverRef`, `displayPath`, `transport`, `startupMs`, `toolsListMs`, `toolCount`, `schemaTokenEstimate`, optional `failureCode`). It exits `0` when `ok: true` and `1` on runtime failure or configuration error. The MCP handshake negotiates a strict protocol version: `initialize` sends `protocolVersion: "2025-03-26"`; if the server's initialize result contains a different `protocolVersion`, the probe fails with `failureReason: "version_mismatch"`. An initialize result that omits `protocolVersion` is tolerated.

On failure, the probe result (and `--json` output) may also include optional diagnostic fields: `failureStage` (`spawn` / `initialize` / `tools/list`), `failureReason` (a fixed enum such as `stdout_not_json`, `framing_error`, `handshake_error`, `version_mismatch`, `early_exit`, `write_error`, `pagination_error`, `tool_limit`, or `timeout`), `exitCode` / `exitSignal` when the child exited on its own, stdout counters and classification (`stdoutNonJson`, `stdoutBytes`, `stdoutClassification`), an optional sanitized `stdoutPreview` with `stdoutPreviewTruncated`, and a fixed stderr summary (`stderrPresent`, `stderrBytes`, `stderrLines`, `stderrClassification`, `stderrSummary`). Success results and trace events do not carry these fields.

**Disclosure — executes a local command:** `probe mcp` runs the configured server command on your machine. It only performs the MCP handshake and `tools/list`; it never calls `tools/call`, so no tools are executed through the protocol. The server process itself is ordinary local code and may access the network or local resources during startup and listing. stderr from the server is drained into bounded counters and a bounded sample used only for a fixed classification; raw stderr is never retained for output. Only run probes on servers you trust to launch.

The probe never prints the command, arguments, environment, working directory, URL, tool names, tool descriptions, raw config paths, or raw child errors. When raw stdout text is observed (including undecoded pending stdout on early exit or timeout), `stdoutPreview` is produced after control/ANSI/OSC/C1/bidi/BOM stripping and the standard redactor plus probe-specific scrubbing of the configured command, args, env values, project/cwd paths, URLs, hosts, key/value secrets, paths, long tokens, and uppercase identifiers into fixed `[REDACTED_*]` placeholders. The preview's total length is at most 160 Unicode code points including the trailing `...` when truncated (157 code points plus `...`). Binary or empty stdout has no preview; output without captured raw text is classified `unknown` or `empty` rather than `json_like`. Redaction is a best-effort heuristic and cannot guarantee that every secret is removed; avoid writing secrets to server stdout/stderr and do not treat the preview as a complete sanitizer for untrusted output. `stderrSummary` is a fixed string with counts/classification and `raw content omitted for privacy`; raw stderr text is never emitted, and if raw text cannot be safely shown the structured classification and summary remain available. `--trace-out` writes `session_start`, `mcp_started` (with the coarse `failureCode` only), and `session_end` (never `mcp_called`); diagnostic fields are not written to the trace. If trace writing fails, the child is cleaned up first and a fixed `TRACE_WRITER_*` code is reported.

**Transport support:** `probe mcp` supports launchable stdio servers only. JSON (`type` or `transport`) and TOML (`type` or `transport`) accept `stdio`/`local`, `http`/`streamable-http`/`streamable_http`/`remote`, and `sse`, case-insensitively with surrounding whitespace ignored. A recognized explicit transport overrides `command`/`url`; without one, a non-empty command implies stdio, while a URL-only entry is `sse` when its path ends in `/sse` and `http` otherwise. Blank or whitespace-only commands are not treated as stdio and are not launchable. HTTP/SSE (or unknown) transports are skipped before launch/spawn with the fixed `MCP_PROBE_UNSUPPORTED_TRANSPORT` error; the adapter error also carries `diagnosticCode: "unsupported_transport"` and `details: { transport }` so callers can distinguish it from a protocol failure. No trace file is created in that case.

**Disclosure — `configHash` boundary:** the static scanner's `configHash` binds only `command`, `args`, and the URL origin+path. It does not cover `env` or `cwd`. The probe re-reads `env`/`cwd` and uses them for the launch, so changes to only `env` or `cwd` after the scan are not detected by the `configHash` check (a narrow TOCTOU window). Keep config files writable only by trusted users.

---

## 8. `riglint probe skill`

```bash
riglint probe skill demo-skill ~/demo-project --json --trace-out ~/demo-project/.riglint/skill-probe.jsonl
```

Selects a skill from the scanned inventory and reports its metadata token counts, bundle file count, and frontmatter/reference flags. It reads only the already-discovered in-memory record: no script is executed, no subprocess or network access occurs, and body/description/script contents are never printed. `--agent` and `--scope` narrow ambiguous names; multiple matches use deterministic ordering (project scope first, then agent, then ID). Missing skills return `SKILL_NOT_FOUND` with exit `1`.

`--trace-out` writes `session_start`, `skill_activated` (mode `explicit`), and `session_end('ok')`; a trace-write failure returns the fixed `TRACE_WRITER_*` code and may leave an already-committed valid prefix.

---

## 9. Errors, exit codes & trace-file safety

- Success: exit `0`. New-command failures: exit `1`, preserving the existing fixed CLI contract: configuration/usage errors print exactly `riglint: <CODE>` on stderr (no paths, raw tokens, commands, URLs, or JSON snippets), while `probe mcp` runtime failures exit `1` and emit the fixed result with `ok: false` and optional diagnostics on stdout/JSON, never raw stderr.
- All new commands reject `--no-redact` and unrelated flags with fixed codes (`ADAPTER_INVALID_ARGUMENT`, `MCP_PROXY_INVALID_ARGS`, `WATCH_INVALID_ARGUMENT`).
- Supported codes include `ADAPTER_INVALID_ARGUMENT`, `ADAPTER_SCAN_FAILED`, `ADAPTER_IO_ERROR`, `MCP_PROXY_INVALID_ARGS`, `MCP_PROXY_SPAWN_FAILED`, `MCP_SERVER_NOT_FOUND`, `MCP_SERVER_AMBIGUOUS`, `MCP_PROBE_UNSUPPORTED_TRANSPORT`, `MCP_PROBE_CONFIG_UNREADABLE`, `MCP_PROBE_NO_COMMAND`, `SKILL_NOT_FOUND`, `WATCH_INVALID_ARGUMENT`, `WATCH_FILE_ERROR`, `TRACE_UNREADABLE`, `TRACE_NOT_REGULAR_FILE`, `TRACE_TOO_LARGE`, `TRACE_LINE_LIMIT`, `HOOK_INVALID_INPUT`, `HOOK_INPUT_TOO_LARGE`, `CODEX_INVALID_INPUT`, `CODEX_INPUT_TOO_LARGE`, `CLAUDE_TRANSCRIPT_INVALID_INPUT`, `CLAUDE_TRANSCRIPT_INPUT_TOO_LARGE`, `CLAUDE_TRANSCRIPT_LINE_LIMIT`, `CLAUDE_TRANSCRIPT_EVENT_LIMIT`, `CLAUDE_TRANSCRIPT_IO_ERROR`, and `TRACE_WRITER_*`.
- **Trace writer refuses unsafe appends:** an existing trace that is corrupt, contains a half-written trailing line, duplicate sequences/event IDs, or events after session end is rejected with a fixed `TRACE_WRITER_CORRUPT_TRACE` (or related) error and left byte-for-byte unchanged. Delete or rotate a damaged trace rather than appending to it. Locks use a sibling directory with stale-lock recovery; new trace files and parent directories use owner-only permissions.
- Trace files are bounded (10 MiB / 100,000 physical lines, 50,000 accepted events globally, 10,000 per session, 4 KiB per line). See [runtime-trace-protocol.md](runtime-trace-protocol.md) for the full protocol and adapter mapping table.
