# riglint

[![CI](https://github.com/tony-sha/riglint/actions/workflows/ci.yml/badge.svg)](https://github.com/tony-sha/riglint/actions/workflows/ci.yml)
[![skills.sh](https://img.shields.io/badge/skills.sh-riglint-111827)](https://skills.sh/tony-sha/riglint)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)

**Zero-dependency, 100% local, strictly read-only static auditor for AI coding agent rigs.**

Measure hidden **Context Tax**, catch EN+CJK **Skill trigger collisions**, surface **rule contradictions**, eliminate **dead references**, and detect **cross-agent drift** across `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `GEMINI.md`, Windsurf, Pi, OpenCode, Copilot, MCP configs, and multi-agent `SKILL.md` directories.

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

## CLI Usage

```bash
riglint [dir]                           # Audit project + global agent rigs
riglint scan [dir]                      # Alias: riglint audit [dir]
riglint plan [dir]                      # Show full ranked token-saving Diet Plan
riglint skill-check <skill-dir>         # Audit a single SKILL.md directory
riglint preset bloated-monorepo         # Run built-in synthetic presets
riglint mcp [--output-dir <dir>]        # Start dual-framing stdio MCP server
riglint trace <trace.jsonl> [dir]       # Analyze an agent runtime trace vs the baseline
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
- `--no-redact` — disable redaction for **local terminal display only** (hard-rejected with exit code `1` on `--html`, `--markdown`, `--sarif`, `--json`, `--json-out`, `--sarif-out`, and `mcp`)

Exit codes: `0` pass · `1` usage/security/runtime error · `2` strict gate failure.

---

## Runtime Trace Analysis (Phase 1)

`riglint trace` audits an explicit agent trace JSONL file against the same static baseline used by `riglint scan`. The static 18 rules are unchanged; the trace adds six dynamic rules `RL-RUN-01` .. `RL-RUN-06` (unknown references, startup token drift, MCP runtime failures, session coverage, unused enabled MCP servers, and session structure). Trace output is always redacted — `--no-redact` is hard-rejected.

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

- **Strictly read-only**: Never modifies user files, executes scripts, spawns MCP servers, or makes network requests.
- **Allowlist-only MCP parsing**: Raw `env`, `headers`, `oauth`, `args`, `url`, `history`, `userID`, and `email` fields never enter `RigInventory`.
- **Sensitive path denylist**: Never reads `.env*`, private keys, `.npmrc`, `credentials.json`, `~/.ssh`, or `~/.aws`.
- **Symlink escape & FIFO guards**: Project containment checked via `realpath` + `path.relative`; non-regular files skipped via `stat.isFile()`.
- **Default-on redaction**: Home paths, userinfo URLs, query tokens, webhooks, JWTs, PEM blocks, and API key prefixes are scrubbed across HTML, Markdown, SARIF, JSON, MCP, and Pi outputs.
- **Fail-closed export sandbox**: MCP/Pi writes reject path traversal, symlinks (`O_NOFOLLOW`), NTFS ADS, Windows drive-relative paths, disallowed extensions, and payloads over 10 MiB UTF-8 before creating any directory.

---

## Related Open-Source Tools

- **[PressPlot](https://github.com/tony-sha/pressplot)** — Zero-dependency publication-grade SVG chart, bespoke infographic & multi-chart HTML report engine.

---

## License

MIT © 2026 [tony-sha](https://github.com/tony-sha)
