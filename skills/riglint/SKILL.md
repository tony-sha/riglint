---
name: riglint
description: Audit AI coding agent rigs (CLAUDE.md, AGENTS.md, Cursor, Gemini, MCP configs, SKILL.md) for Context Tax, trigger collisions, rule contradictions, dead refs, and cross-agent drift. Do NOT use for runtime malware or secret scanning — use SkillSpector instead.
---

# riglint

Zero-dependency, read-only static auditor for AI coding agent instruction files, MCP server definitions, and multi-agent `SKILL.md` directories.

## When to Run

- Before adding or editing `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `GEMINI.md`, `.mcp.json`, or `SKILL.md` files.
- When agent sessions feel bloated, ignore project conventions, or mis-route between overlapping skills.
- In pull request checks using SARIF 2.1.0 or Markdown summaries.

## Core Workflow

1. **Full Rig Audit** (project + global configs, read-only, redacted by default):
   ```bash
   npx @tony-sha/riglint audit
   ```
2. **Scoped Scans** when targeting one surface:
   ```bash
   npx @tony-sha/riglint audit --project-only
   npx @tony-sha/riglint audit --global-only
   npx @tony-sha/riglint skill-check ./path/to/skill
   ```
3. **Export Formats** for review, sharing, or CI gates:
   ```bash
   npx @tony-sha/riglint --html report.html
   npx @tony-sha/riglint --markdown > summary.md
   npx @tony-sha/riglint --sarif-out riglint.sarif --strict
   npx @tony-sha/riglint --json
   ```
4. **Act on the Ranked Diet Plan**:
   - Fix `error` findings first: broken frontmatter (`RL-SKL-01`), contradictory policies (`RL-CON-01`), and severe trigger collisions (`RL-COL-01`).
   - Reclaim startup tokens next: oversized instruction files (`RL-TAX-02`), duplicate paragraphs (`RL-TAX-03`), unused enabled MCP servers (`RL-TAX-04`), and verbose skill descriptions (`RL-TAX-05`).
   - Resolve dead references (`RL-REF-01`, `RL-REF-02`) and cross-agent drift (`RL-DRF-01`, `RL-DRF-03`).
5. **Re-run** to confirm score improvement and zero unintended regressions.
6. **Audit runtime traces** when you have an explicit agent JSONL trace (e.g. exported session events):
   ```bash
   npx @tony-sha/riglint trace run.jsonl
   npx @tony-sha/riglint trace run.jsonl --sarif --strict --fail-on warn
   ```
   The trace is checked against the same static baseline and adds six dynamic `RL-RUN-01`..`RL-RUN-06` rules. Trace output is always redacted; `--no-redact` is rejected. Malformed trace rows count as `droppedEvents` instead of failing the run. See [references/runtime-trace-protocol.md](references/runtime-trace-protocol.md) for the accepted event format.
7. **Produce and watch traces with the real adapters and probes** when you need live coverage rather than a hand-written JSONL file:
   ```bash
   riglint manifest . --out .riglint/manifest.json
   riglint hook claude-code --project . --trace .riglint/trace.jsonl
   riglint adapter codex-exec --project . --trace .riglint/trace.jsonl --input events.jsonl
   riglint adapter claude-transcript --project . --trace .riglint/trace.jsonl --input transcript.jsonl
   riglint mcp-proxy --project . --server example-server --trace .riglint/trace.jsonl -- node ./tools/example-server.mjs
   riglint trace-watch .riglint/trace.jsonl . --once --json
   riglint probe mcp example-server . --trace-out .riglint/probe.jsonl --json
   riglint probe skill demo-skill . --json
   ```
   New commands preserve the fixed CLI error-code/exit-code contract: failures exit `1`; fixed configuration/usage errors print only `riglint: <CODE>` on stderr, while `probe mcp` runtime failures report `ok: false` on stdout/JSON; raw paths/IDs/tool content are never echoed and `--no-redact` is rejected. `probe mcp` executes the configured local MCP command (only `initialize` + `tools/list`, never `tools/call`), negotiates the strict MCP protocol version `2025-03-26`, and may include optional best-effort-sanitized failure diagnostics in its result/CLI output (preview total length at most 160 Unicode code points including `...`; never in the trace; raw stderr is never emitted). Redaction is heuristic and cannot guarantee every secret is removed, so avoid emitting secrets to server stdout/stderr. `mcp-proxy` forwards server stderr unchanged; `trace-watch` does not refresh its static baseline until restarted. See [references/adapters.md](references/adapters.md) for configuration examples and disclosures.

## Privacy & Safety Guarantees

- Read-only by default: static audit, manifest generation, trace analysis/watch, hook/codex input adapters, and skill probes never modify your files or run skill scripts. Subprocesses start only for commands you invoke explicitly: `mcp-proxy` runs the command after `--`, and `probe mcp` launches the configured local MCP server (which may itself use the network). riglint itself makes no network requests.
- Allowlist-only MCP parsing: raw `env`, `headers`, `oauth`, `args`, `url`, and account metadata are never stored in reports.
- Default-on redaction (best-effort heuristic): home paths and secret-like tokens are scrubbed across HTML, Markdown, SARIF, JSON, and MCP outputs; it cannot guarantee that every secret is removed, so do not provide secrets in prompts/configs or treat outputs/previews as a complete sanitizer.
- `--no-redact` is rejected on all export formats, MCP, and every Phase 2–3 command; it is only allowed for local terminal inspection.

## MCP & Pi Integration

- Run as a stdio MCP server:
  ```bash
  npx @tony-sha/riglint mcp
  ```
- Optional fail-closed write directory for exported reports: pass `--output-dir <dir>` (or set `RIGLINT_OUTPUT_DIR`). Without it, disk writes remain disabled.
- The fifth read-only MCP tool `riglint_runtime_trace` accepts inline `traceText` + `targetDir` and returns redacted, size-compacted trace JSON (fixed error codes `INVALID_ARGUMENTS`, `TRACE_TOO_LARGE`, `TRACE_LINE_LIMIT`, `TARGET_INVALID`, `SCAN_FAILED`).
- In Pi, the bundled extension exposes riglint commands directly alongside this skill, including `riglint-trace <trace.jsonl> [project-dir]` (redacted Markdown; `--no-redact` rejected) and the dedicated `riglint_runtime_trace` tool taking `{ tracePath, targetDir? }`.

## Language Matching Rule

- Match the user's conversation language when reporting or summarizing audit results, and pass `--lang zh-CN` or `--lang en` (or `lang` in MCP/Pi) when overriding auto-detection.
- Under default `--lang auto`, `riglint` adapts report chrome, rule titles, charts, and remediation guidance to the scanned input content (Traditional Chinese tags `zh-TW`/`zh-HK` fall back to Simplified `zh-CN`).

## Reference Catalog

For the full list of all 18 static rules (`RL-TAX-01` through `RL-DRF-03`), scoring weights and caps, CLI flags, and CI setup recipes, read [references/rules-catalog.md](references/rules-catalog.md).

For the six dynamic `RL-RUN-01`..`RL-RUN-06` rules, the trace JSONL event allowlist and budgets, the `baselineFingerprint` algorithm, and a synthetic trace example, read [references/runtime-trace-protocol.md](references/runtime-trace-protocol.md).

For the real adapters (`manifest`, `mcp-proxy`, `hook claude-code`, `adapter codex-exec`, `adapter claude-transcript`, `trace-watch`) and active probes (`probe mcp`, `probe skill`), including hook config, wrapper examples, fixed error codes, and privacy/safety disclosures, read [references/adapters.md](references/adapters.md). The adapter ID/failure-code mapping table is in §8 of [references/runtime-trace-protocol.md](references/runtime-trace-protocol.md).
