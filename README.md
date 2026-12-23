# riglint

[![CI](https://github.com/tony-sha/riglint/actions/workflows/ci.yml/badge.svg)](https://github.com/tony-sha/riglint/actions/workflows/ci.yml)
[![skills.sh](https://img.shields.io/badge/skills.sh-riglint-111827)](https://skills.sh/tony-sha/riglint)
[![Glama MCP server](https://glama.ai/mcp/servers/tony-sha/riglint/badges/score.svg)](https://glama.ai/mcp/servers/tony-sha/riglint)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)

**Zero-dependency, 100% local static and runtime auditor for AI coding agent rigs.**

Measure hidden **Context Tax**, catch EN+CJK **Skill trigger collisions**, surface **rule contradictions**, eliminate **dead references**, and detect **cross-agent drift** across `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `GEMINI.md`, Windsurf, Pi, OpenCode, Copilot, MCP configs, and multi-agent `SKILL.md` directories.

Audit real agent sessions with `riglint trace`, `riglint mcp-proxy`, Claude Code hooks, and Codex exec streams, watch growing traces with `riglint trace-watch`, and run explicit MCP handshake or Skill metadata probes. Runtime evidence stays allowlisted, hashed, and redacted.

**[Try the Live Browser Playground →](https://tony-sha.github.io/riglint/)** *(100% client-side, zero backend, zero uploads)* · **[中文文档](./README.zh-CN.md)**

---

## Quick Install

```bash
# Run immediately (no install)
npx @tony-sha/riglint

# Install as an agent skill (skills.sh)
npx skills add tony-sha/riglint

# Install as a Claude Code plugin
/plugin marketplace add tony-sha/riglint
/plugin install riglint@riglint

# Install as a native Pi 1.10.0 extension + skill
pi install npm:@tony-sha/riglint

# Run as a stdio MCP server (read-only by default)
npx -y @tony-sha/riglint mcp
```

---

## Visual Audit Report

riglint generates a single-file, CSP-locked HTML report with three pure-SVG charts, Light/Dark mode, severity/pillar filters, and instant search:

![riglint Health Score Gauge](./docs/assets/hero-score.svg)

![riglint Cold-Start Context Tax Breakdown](./docs/assets/hero-tax.svg)

![riglint Skill Trigger Collisions](./docs/assets/hero-collisions.svg)

---

## 18 Static Rules (4 Pillars · 100-Point Score)

Each pillar starts at **25 points** (floored at `0`). `info` findings incur `0` penalty.

| Pillar | Rules | What It Catches |
| --- | --- | --- |
| **Context Budget (25)** | `RL-TAX-01` .. `RL-TAX-05` | Bloated total startup token budget (default warn `8k`, error `20k`), oversized instruction files, duplicated rule blocks, high enabled MCP count (tagged *estimated*), verbose skill descriptions (`>350` chars / `>120` tok). |
| **Trigger Clarity (25)** | `RL-COL-01` .. `RL-COL-03` | EN + CJK Skill trigger collisions (negative-boundary stripped TF-IDF + phrase Jaccard + intent overlap), vague catch-all descriptions, and missing negative boundary cues (`info`). |
| **Rule Hygiene (25)** | `RL-CON-01`, `RL-REF-01`, `RL-REF-02` | Contradictory policies across 6 high-signal domains (package manager, JS test runner, Python test runner, commit autonomy, response language, git merge strategy), broken relative file/link references, and nonexistent `package.json` scripts. |
| **Sync & Structure (25)** | `RL-SKL-01` .. `RL-SKL-04`, `RL-DRF-01` .. `RL-DRF-03` | Broken or missing `SKILL.md` frontmatter, monolithic skill bodies, unreferenced bundle files, missing references layout, drifted multi-agent skills, duplicate global skill roots, and divergent/duplicated MCP configs. |

---

## 6 Runtime Rules (Trace Analysis)

Runtime trace analysis compares observed agent events with the same static baseline and adds six rules alongside the 18 static rules. SARIF reports include all 24.

| Rule | What It Catches |
| --- | --- |
| `RL-RUN-01` | Runtime events referencing instructions, skills, or MCP servers absent from the static baseline. |
| `RL-RUN-02` | Two distinct canonical skill groups with a static collision pair activated in the same turn. |
| `RL-RUN-03` | MCP server startup failure or tool-call failure. |
| `RL-RUN-04` | MCP startup or tool-call latency reaching the configured warning or error threshold. |
| `RL-RUN-05` | Enabled launchable stdio MCP servers (non-empty command) with no start or call events across complete matched sessions (HTTP/SSE/unknown transports and non-launchable or blank-command stdio records excluded). |
| `RL-RUN-06` | Runtime startup tokens deviating from the static context-tax estimate beyond configured thresholds. |

---

## CLI Usage

```bash
riglint [dir]                           # Audit project + global agent rigs
riglint scan [dir]                      # Alias: riglint audit [dir]
riglint plan [dir]                      # Show full ranked token-saving Diet Plan
riglint skill-check <skill-dir>         # Audit a single SKILL.md directory
riglint preset bloated-monorepo         # Run built-in synthetic presets
riglint mcp [--output-dir <dir>]        # Start dual-framing stdio MCP server
riglint trace <trace.jsonl> [dir]       # Analyze an agent runtime trace vs the baseline
riglint manifest [dir] [--out <path>]   # Print or atomically write the deterministic baseline manifest
riglint mcp-proxy --server <name> --trace <file> -- <cmd> [args...]  # Transparent stdio MCP proxy recorder
riglint hook claude-code --trace <file> # Claude Code hook adapter (JSON on stdin)
riglint adapter codex-exec --trace <file> [--input <file>]           # Codex exec JSONL adapter
riglint adapter claude-transcript --trace <file> [--input <file|->]  # Claude Code transcript JSONL adapter
riglint trace-watch <trace.jsonl> [dir] # Re-analyze a growing trace file
riglint probe mcp <server-name> [dir]   # Explicit MCP startup + tools/list probe
riglint probe skill <skill-name> [dir]  # Explicit skill metadata probe (no script execution)
```

Common flags:

- `--project-only` / `--no-global` — scan only the project directory
- `--global-only` — scan only global agent configs
- `--strict` — exit `2` on any `error` finding or score below `--min-score`
- `--min-score <0-100>` — enforce minimum score threshold (exits `2` below threshold)
- `--max-startup-tokens <n>` — override `RL-TAX-01` startup token warn threshold
- `--json` / `--markdown` / `--sarif` — emit redacted output to stdout
- `--html <path>` / `--json-out <path>` / `--sarif-out <path>` — write redacted report files
- `--deterministic` — omit wall-clock timestamps for byte-identical artifacts
- `--no-redact` — disable redaction for **local terminal display only** (hard-rejected with exit code `1` on `--html`, `--markdown`, `--sarif`, `--json`, `--json-out`, `--sarif-out`, `mcp`, and every runtime trace, adapter, watch, or probe command)

Exit codes: `0` pass · `1` usage/security/runtime error · `2` strict gate failure.

---

## Runtime Trace Analysis

`riglint trace` audits an explicit agent trace JSONL file against the same static baseline used by `riglint scan`. The static 18 rules are unchanged; the trace adds the six runtime rules above. Trace output is always redacted — `--no-redact` is hard-rejected.

The [browser Playground](https://tony-sha.github.io/riglint/) includes editable synthetic runtime trace presets with live HTML report previews.

```bash
riglint trace run.jsonl                 # Terminal report (redacted)
riglint trace run.jsonl --markdown      # Markdown to stdout
riglint trace run.jsonl --sarif         # 24-rule SARIF 2.1.0 (18 static + 6 runtime)
riglint trace run.jsonl --html trace.html --json-out trace.json
riglint trace run.jsonl --strict --fail-on warn --min-score 80
riglint trace run.jsonl /path/to/project --project-only --lang zh-CN
```

The trace protocol is a flat, allowlisted JSONL event format (six event kinds, ≤16 fields per line, ≤4 KiB/line, ≤10 MiB / 100,000 lines per file). Malformed lines are counted as `droppedEvents` and never abort the scan; file-level input errors exit `1` with fixed messages that never echo the path or line content. Gates for `trace` use the dedicated `evaluateTraceExitCode`: `--strict`/`--fail-on error` gate static + dynamic `error`s, `--fail-on warn` also gates `warn`s (and implies `--strict`), and `--min-score` applies only to `baseline.score.total`. Baseline mismatch is a diagnostic, not a gate.

See [`skills/riglint/references/runtime-trace-protocol.md`](skills/riglint/references/runtime-trace-protocol.md) for the full event allowlist, budgets, the `baselineFingerprint` algorithm, and a synthetic example.

---

## Real Adapters, Live Watch & Active Probes

Capture traces directly from real agent sessions without changing the 18 static rules or the six runtime rules:

```bash
# Capture a deterministic baseline manifest (or atomically write it with --out)
riglint manifest . --out .riglint/manifest.json

# Wrap an MCP server so the client's traffic is recorded transparently
riglint mcp-proxy --project . --server example-server --trace .riglint/trace.jsonl -- node ./tools/example-server.mjs

# Record Claude Code hook events (SessionStart/SessionEnd/PreToolUse/PostToolUse/PostToolUseFailure)
riglint hook claude-code --project . --trace .riglint/trace.jsonl < hook.json

# Record a Codex exec JSONL stream from stdin or a file
codex exec --json "task" | riglint adapter codex-exec --project . --trace .riglint/trace.jsonl

# Record an explicitly supplied Claude Code transcript JSONL (file or stdin; never scans ~/.claude)
riglint adapter claude-transcript --project . --trace .riglint/trace.jsonl --input session.jsonl

# Watch a growing trace file (snapshot once with --once)
riglint trace-watch .riglint/trace.jsonl . --once --json

# Explicitly probe a configured local MCP server or a skill
riglint probe mcp example-server . --trace-out .riglint/probe.jsonl --json
riglint probe skill demo-skill . --json
```

- **Exit codes**: `0` success; `1` fixed-code failure with stderr `riglint: <CODE>` and no paths, raw tokens, commands, URLs, or tool content. `trace-watch` exits `0` on `--once`, `--max-updates`, or signal cancellation.
- **Privacy**: traces and probe summaries contain only hashed 12-hex IDs, counts, fixed enums, and clamped durations. `probe mcp` failure output adds fixed stage/reason/exit diagnostics, counts/classifications, a bounded sanitized stdout preview (total length at most 160 Unicode code points including the trailing `...` when truncated, with fixed redaction placeholders; never written to the trace), and a fixed stderr summary; raw stderr is never emitted. Redaction is a best-effort heuristic and cannot guarantee every secret is removed; avoid emitting secrets to server stdout/stderr and do not treat the preview as a complete sanitizer. All runtime trace, adapter, watch, and probe commands reject `--no-redact`. The trace writer refuses to append to corrupt or half-written traces.
- **Safety & disclosures**: `mcp-proxy` forwards the child server's stderr byte-for-byte (not recorded in the trace). `probe mcp` launches the configured local MCP server and only skips `tools/call`; the server process itself may access the network. `probe mcp` negotiates the strict MCP protocol version `2025-03-26` (a mismatched returned version fails as `version_mismatch`; an omitted returned version field is tolerated), accepts the JSON/TOML transport aliases `stdio`/`local`, `http`/`streamable-http`/`streamable_http`/`remote`, and `sse` case-insensitively with whitespace trimmed and a recognized explicit transport overriding `command`/`url`, and preserves the fixed CLI error-code/exit-code contract (runtime probe failures exit `1` and report `ok: false` on stdout/JSON; fixed configuration/usage errors exit `1` and print only `riglint: <CODE>` on stderr). The probe's `configHash` binds `command`/`args`/URL origin+path but not `env`/`cwd`, so post-scan edits to only `env`/`cwd` are not detected. `trace-watch` scans the static baseline once and does not refresh it until restarted. Codex JSONL replay without duration fields yields near-zero durations. `adapter claude-transcript` maps only the documented Claude Code JSONL `tool_use`/`tool_result` structures, ignores unknown line schemas (which can leave a session incomplete), does not infer startup tokens (RL-RUN-06 stays skipped), does not merge sidechain turns into the main turn, and does not deduplicate repeated imports in v1. `probe skill` reads only in-memory metadata and never executes scripts.

See [`skills/riglint/references/adapters.md`](skills/riglint/references/adapters.md) for hook configuration, proxy wrappers, pipeline examples, error codes, and the full privacy disclosures.

---

## CI & SARIF 2.1.0 Integration

```yaml
- name: Audit AI coding agent rig
  run: |
    npx @tony-sha/riglint --project-only --strict --min-score 80 \
      --sarif-out riglint.sarif \
      --deterministic

- name: Upload SARIF to GitHub Code Scanning
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: riglint.sarif
```

`riglint trace <trace.jsonl> --sarif` emits the same SARIF 2.1.0 schema for all 24 static and runtime rules.

---

## MCP Server Configuration

`riglint mcp` speaks both `Content-Length` and NDJSON stdio framing with zero external dependencies and exposes 5 read-only/export tools:

- `riglint_audit` (read-only)
- `riglint_context_tax` (read-only)
- `riglint_skill_collisions` (read-only)
- `riglint_runtime_trace` (read-only) — audit an explicit trace JSONL `traceText` against the static baseline; returns redacted, size-compacted JSON with `runtime.totals`
- `riglint_export_report` (fail-closed `WRITE_DISABLED` unless `--output-dir <dir>` or `RIGLINT_OUTPUT_DIR` is set)

```json
{
  "mcpServers": {
    "riglint": {
      "command": "npx",
      "args": ["-y", "@tony-sha/riglint", "mcp"]
    }
  }
}
```

---

## Privacy & Secret-Stripping Architecture

- **Read-only by default**: Static audit, `manifest`, `trace`, `trace-watch`, `hook`, `adapter codex-exec`, `adapter claude-transcript`, and `probe skill` never modify user files, execute scripts, or make network requests. Subprocesses run only for commands you invoke explicitly: `mcp-proxy` runs the command after `--`, and `probe mcp` launches the configured local MCP server (performing only `initialize` + `tools/list`; the server process itself may use the network). riglint itself makes no network requests. `probe skill` never executes skill scripts.
- **Allowlist-only MCP parsing**: Raw `env`, `headers`, `oauth`, `args`, `url`, `history`, `userID`, and `email` fields never enter `RigInventory`.
- **Sensitive path denylist**: Never reads `.env*`, private keys, `.npmrc`, `credentials.json`, `~/.ssh`, or `~/.aws`.
- **Symlink escape & FIFO guards**: Project containment checked via `realpath` + `path.relative`; non-regular files skipped via `stat.isFile()`.
- **Default-on redaction (best-effort)**: Home paths, userinfo URLs, query tokens, webhooks, JWTs, PEM blocks, and API key prefixes are scrubbed across HTML, Markdown, SARIF, JSON, MCP, and Pi outputs. Pattern-based redaction is heuristic and cannot guarantee removal of every secret; do not put secrets in prompts/configs and do not treat outputs or previews as a complete sanitizer.
- **Fail-closed export sandbox**: MCP/Pi writes reject path traversal, symlinks (`O_NOFOLLOW`), NTFS ADS, Windows drive-relative paths, disallowed extensions, and payloads over 10 MiB UTF-8 before creating any directory.

---

## Related Open-Source Tools

- **[PressPlot](https://github.com/tony-sha/pressplot)** — Zero-dependency publication-grade SVG chart, bespoke infographic & multi-chart HTML report engine.

---

## License

MIT © 2026 [tony-sha](https://github.com/tony-sha)
