# riglint Rules Catalog & Reference

Complete v0.1 reference for all 18 static analysis rules, the 6 phase-1 runtime trace rules (`RL-RUN-01`..`RL-RUN-06`), scoring formula, CLI flags, CI workflows, and MCP usage. The 18 static rules and their scoring are unchanged by the trace feature; runtime findings do **not** change the 0–100 baseline score.

## Scoring Model (0–100)

Four independent pillars start at **25 points** each and floor at **0**. `info` findings incur **0 penalty**.

| Score Range | Grade |
| :--- | :--- |
| 90–100 | A |
| 75–89 | B |
| 60–74 | C |
| 40–59 | D |
| 0–39 | F |

---

## Rules Reference (18 Total)

### Context Budget (`context-budget`, 25 pts)

| Rule ID | Default Severity | Deduction & Cap | Description |
| :--- | :--- | :--- | :--- |
| `RL-TAX-01` | `warn` | `warn` -6, `error` -14 (max -14) | Cold-start context tax exceeds budget (default warn 8,000 / error 20,000 est. startup tokens, combining measured instructions/skill metadata and estimated enabled MCP schemas). |
| `RL-TAX-02` | `warn` | `warn` -4, `error` -8 per file (max -10) | Oversized always-loaded instruction file. Savings estimate is clamped to `max(0, tokens - 1500)`. |
| `RL-TAX-03` | `warn` | -3 per group (max -6) | Duplicate instruction paragraph across files. Evidence stores only line range, hash, and a short redacted preview. |
| `RL-TAX-04` | `warn` | `warn` -4, `error` -8 (max -8) | High enabled MCP tool schema overhead (default assumption: 1,800 tokens per enabled server; disabled servers excluded). Notes deferred/lazy loading caveats. |
| `RL-TAX-05` | `warn` | -1 per skill (max -5) | Oversized skill frontmatter description (`>350` chars or `>120` tokens, CJK-fair). |

### Trigger Clarity (`trigger-clarity`, 25 pts)

| Rule ID | Default Severity | Deduction & Cap | Description |
| :--- | :--- | :--- | :--- |
| `RL-COL-01` | `warn` | `warn` -5, `error` -9 per pair (max -18) | Skill trigger description collision (`0.5 * tfidfCosine + 0.3 * phraseJaccard + 0.2 * intentKeywordOverlap`, warn `>=0.45`, error `>=0.65`). Negative-boundary clauses are stripped before scoring; EN+CJK supported. |
| `RL-COL-02` | `warn` | -3 per skill (max -9) | Vague skill trigger description (`<8` tokens or generic catch-all boilerplate without domain nouns). |
| `RL-COL-03` | `info` | 0 (`info`) | Missing negative-boundary cues (e.g., `"Do not use for ..."` / `"不负责"`). |

### Rule Hygiene (`rule-hygiene`, 25 pts)

| Rule ID | Default Severity | Deduction & Cap | Description |
| :--- | :--- | :--- | :--- |
| `RL-CON-01` | `error` | -8 per conflict (max -20); `info` override 0 | Conflicting policy directives in overlapping active scope across 6 domains: `pkg-manager`, `js-test-runner`, `py-test-runner`, `commit-autonomy`, `response-language`, and `git-merge-strategy`. |
| `RL-REF-01` | `warn` | -2 per dead ref (max -12) | Dead relative file or directory reference in instruction or skill files (respects ignored build/dependency prefixes and skips bare checks when scan is truncated or file is global). |
| `RL-REF-02` | `warn` | -3 per missing script (max -9) | Missing `package.json` script referenced by `npm run` / `pnpm run` / `yarn run` inside shell blocks or inline code. |

### Sync & Structure (`sync-structure`, 25 pts)

| Rule ID | Default Severity | Deduction & Cap | Description |
| :--- | :--- | :--- | :--- |
| `RL-SKL-01` | `error` | -8 per skill (max -16) | Missing or invalid `SKILL.md` YAML frontmatter, or missing required `name`/`description` fields. |
| `RL-SKL-02` | `warn` | -3 per skill (max -9) | Monolithic `SKILL.md` body that inflates on-demand token usage. Split details into `references/`. |
| `RL-SKL-03` | `info` | 0 (`info`) | Unreferenced non-meta file bundled inside a skill directory. |
| `RL-SKL-04` | `info` | 0 (`info`) | Skill folder name does not match frontmatter `name`. |
| `RL-DRF-01` | `warn` | -4 per drifted skill (max -12) | Cross-agent skill content drift within the same scope (after deduplicating identical symlinked realpaths). |
| `RL-DRF-02` | `info` | 0 (`info`) | Multiple active global skill roots detected (one grouped summary finding per scope). |
| `RL-DRF-03` | `warn` | -3 per server (max -9) | Duplicate or divergent MCP server definition across overlapping config files (honest `0` startup token savings estimate). |

---

## Runtime Trace Rules (6 Additional · `RL-RUN-*`)

These rules are evaluated only by `riglint trace` / the `riglint_runtime_trace` MCP and Pi surfaces from an explicit JSONL event trace. They are reported alongside the static baseline but never alter `baseline.score.total`; gate them with `--strict`, `--fail-on error|warn`, or the MCP/Pi equivalents. SARIF for a trace report contains 24 rules: the 18 static rules (indices 0–17, ASCII-sorted IDs) followed by these six (indices 18–23).

| Rule ID | Pillar | Default Severity | Description |
| :--- | :--- | :--- | :--- |
| `RL-RUN-01` | `sync-structure` | `warn` | A runtime event references an instruction, skill, or MCP server ID absent from the static baseline manifest (unknown reference). |
| `RL-RUN-02` | `trigger-clarity` | `warn` | Two distinct canonical skill groups activated in the same session and turn form a static collision pair. |
| `RL-RUN-03` | `sync-structure` | `warn` | An MCP server failed to start or failed a tool call in a traced session (`ok=false`). |
| `RL-RUN-04` | `context-budget` | `warn` | MCP start/call duration crossed latency thresholds (defaults: start warn 2,000 ms / error 10,000 ms; call warn 1,000 ms / error 5,000 ms). |
| `RL-RUN-05` | `rule-hygiene` | `info` | An enabled launchable stdio MCP server (non-empty command) had no start/call event across all complete matched sessions; non-stdio transports and blank/non-launchable stdio records are excluded. |
| `RL-RUN-06` | `context-budget` | `warn` | Runtime startup tokens deviate from the static estimate beyond thresholds (defaults: abs 1,000 / rel 0.2 warn; abs 5,000 / rel 0.5 error). |

Full event protocol, budgets, and the fingerprint algorithm live in [runtime-trace-protocol.md](runtime-trace-protocol.md).

---

## CLI Usage & Flags

```bash
riglint audit [options]
riglint skill-check <skill-dir> [options]
riglint mcp [--output-dir <dir>]
riglint trace <trace.jsonl> [project-dir] [trace options]
```

| Flag | Purpose |
| :--- | :--- |
| `--project-only` / `--no-global` | Scan only the current repository (skip global agent roots). |
| `--global-only` | Scan only global user-level configs and skills. |
| `--html <path>` | Write self-contained, CSP-locked editorial HTML report (always redacted). |
| `--markdown` | Emit GitHub-ready Markdown summary to stdout (always redacted). |
| `--sarif` / `--sarif-out <path>` | Emit SARIF 2.1.0 report with all 18 rules to stdout or file (always redacted). |
| `--json` / `--json-out <path>` | Emit redacted JSON report to stdout or file. |
| `--strict` / `--fail-on <error\|warn>` | Exit `2` in CI when matching findings exist. |
| `--min-score <0-100>` | Exit `2` when total score is below threshold. |
| `--max-startup-tokens <n>` | Override `RL-TAX-01` startup token warn threshold. |
| `--lang <auto\|en\|zh-CN>` | Report language (`auto` detects input content; `zh-TW`/`zh-HK` map to Simplified `zh-CN`). |
| `--deterministic` | Omit wall-clock timestamp (and ignore `RIGLINT_LANG`/`LC_ALL`/`LANG`) for byte-identical output. |
| `--no-color` | Disable ANSI colors in terminal output. |
| `--no-redact` | Permitted only for local terminal display; hard-rejected on exports and MCP. **Always rejected for `riglint trace`** (trace output is permanently redacted). |

### `riglint trace` flags

`riglint trace <trace.jsonl> [project-dir]` accepts the view/gate/format flags above plus `--lang <en|zh-CN|auto>` (the trace protocol enum does not accept bare `zh` on the MCP tool), `--deterministic`, `--json` / `--markdown` / `--sarif` (mutually exclusive stdout formats), and independent `--html <path>` / `--json-out <path>` / `--sarif-out <path>` file outputs. Trace exit codes: `0` complete, `1` argument/file-level input error (missing path, `-`, non-regular/unreadable file, >10 MiB, >100,000 lines, `--no-redact`, mutex), `2` gate failure. Per-line malformed rows only increment `droppedEvents` and never cause exit `1`. `--min-score` gates only `baseline.score.total`; baseline mismatch is diagnostic-only.

## GitHub Actions SARIF Recipe

```yaml
- name: Audit agent rig with riglint
  run: npx @tony-sha/riglint --project-only --sarif-out riglint.sarif --strict --deterministic
- name: Upload SARIF
  if: always()
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: riglint.sarif
```

## MCP Server Configuration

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

- Dual-framing stdio transport (`Content-Length` and NDJSON).
- Five read-only tools: `riglint_audit`, `riglint_context_tax`, `riglint_skill_collisions`, `riglint_runtime_trace` (inline `traceText` + `targetDir`), and `riglint_export_report`.
- Reports exceeding 18 KiB are cleanly truncated at array boundaries (`truncated: true`); trace payloads additionally inject `runtime.totals` and set `runtime.compacted`.
- Writes are disabled unless `--output-dir` or `RIGLINT_OUTPUT_DIR` is explicitly configured.
