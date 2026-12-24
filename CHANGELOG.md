# Changelog

All notable changes to `riglint` are documented in this file.

## [0.2.1] - 2026-12-24

### Fixed
- **RL-SKL-01: legal YAML multi-line plain scalars in frontmatter (`src/utils/frontmatter.ts`)**: Parses folded multi-line plain-scalar values (an empty key line with deeper-indented continuations, or inline text followed by continuations) by folding adjacent non-empty lines with one space and blank lines as newlines per YAML semantics, so valid folded `name`/`description` values participate in required/length/collision checks instead of being rejected; malformed continuations still fail validation.
- **RL-CON-01: negation scope is decided by the dominated object (`src/analyze/contradictions.ts`)**: Negated specific scripts or subcommands (e.g. "do not run `bun run build`", "don't run `npm test`") no longer generalize into a blanket ban of the whole package manager or test runner. Direct bare-tool prohibitions ("never use npm", "do not use pnpm", "禁止使用 yarn") and the strong-ban verb path (avoid/ban/forbid/prohibit and inflections, including "Ban npm.") still attribute `forbid`; true contradictions and scoped-override findings are unchanged, and uncertain scope stays silent.
- **RL-REF-02: resolve scripts from the nearest `package.json` (`src/discover/scanner.ts`, `src/types/inventory.ts`, `src/analyze/references.ts`)**: Script keys are collected per walked `package.json` and resolution starts at the referencing file's directory and walks up to the nearest confirmed manifest; when the scan is truncated and a nearer manifest cannot be confirmed, the check fails closed and reports no RL-REF-02. Legacy inventories without the per-directory map retain root-only behavior.
- **RL-REF-01: truncation-honest dead-link detection (`src/analyze/references.ts`)**: Truncated scans no longer report dead links that depend on a complete project index; non-path tokens are filtered out, and under a complete index bare inline-code file names resolve via a basename fallback.

## [0.2.0] - 2026-12-23

### Added
- **MCP measurement probe & static/effective backfill (`probe mcp`, `--measurements`, `src/analyze/measurements.ts`, `src/types/measurements.ts`, `src/mcp/tools.ts`)**: Probes stdio MCP servers for tool schemas, writes schema-versioned measurement records, and backfills per-server effective Context Tax and scores while preserving `staticMcpTokens`, `staticTotalStartupTokens`, `staticTotal`, and `staticGrade` baselines across terminal, Markdown, HTML, SVG, JSON, SARIF, Playground, i18n, and MCP tools.
- **Claude Code transcript adapter (`adapter claude-transcript`)**: Parses Claude Code JSONL session transcripts into the runtime trace protocol with strict input caps, safe synthetic fixtures, and documented privacy caveats.
- **Report scan-truncation signal (`incompleteScan`, `scoreLowerBound`, `scoreIncomplete`, `uniqueSkillsLowerBound`, `uniqueSkillsIncomplete`)**: Surfaces lower-bound semantics consistently across CLI, formatters, HTML, SARIF, MCP compaction (including the 300 B tiny fallback), and i18n so truncated scans are never presented as complete.
- **MCP probe diagnostics (`probe mcp`)**: Adds bounded, redacted failure diagnostics (`failureCode` enum, `failureStage`, `exitCode`, `exitSignal`, `stdoutNonJson`, `stdoutPreview`, `stderrSummary`) while keeping measurement output free of raw command/args/env/URL/path text.
- **Nested YAML metadata hardening (`src/utils/frontmatter.ts`)**: Correctly parses nested mappings and lists in skill/frontmatter metadata and rejects malformed or oversized structures.

### Changed
- **Symlink-aware discovery dedupe (`src/discover/scanner.ts`)**: Deduplicates skills and instructions by canonical real path, preserves ignore rules and documented project exceptions, and reports skipped symlink escapes and oversized files as scan metadata.
- **MCP response compaction**: Normal 18 KiB compaction trims only top-level arrays and preserves full `mcpMeasurement.servers`; full and tiny fallbacks retain scan lower-bound markers ahead of lower-priority measurement fields.
- **Hardened redaction (`src/utils/redact.ts`)**: Expanded secret, credential, home-directory, URL, and path redaction while preserving numeric/enum measurement fields and deep-copy isolation.

## [0.1.1] - 2026-12-22

### Added
- **Input-language-adaptive `en` & `zh-CN` reports (`src/i18n/`)**: Pure browser-safe ES2022 locale normalization (`auto`, `en`/`en-US`/`en-GB`, `zh`/`zh-CN`/`zh-Hans`/`zh-TW`/`zh-HK` -> `zh-CN`), prose-only content auto-detection (stripping code fences, inline code, URLs, and YAML keys), and full `en` + `zh-CN` dictionaries across all 4 pillars, 18 rules, Diet Plan, 3 SVG charts, HTML report, terminal, Markdown, and SARIF 2.1.0.
- **Language-independent fingerprints**: `Finding.id` and SARIF `partialFingerprints` remain byte-identical between `en` and `zh-CN` (including `RL-SKL-01`).
- **CJK SVG display-width safety (`src/render/svg-charts.ts`)**: East Asian width-aware truncation (`truncateDisplayWidth`) for collision pairs (`56` units) and shared terms (`76` units), concise `zh-CN` MCP legend and grade pill, and tightened CJK `letter-spacing`.
- **Separate `#riglint-ui` JSON & CSP sync (`src/render/html-report.ts`, `site/index.html`)**: Keeps `#riglint-data` pure `RigLintReport` JSON and moves dynamic JS UI labels into `#riglint-ui`, with updated static `REPORT_SCRIPT_CSP_HASH` (`'sha256-1xQSWlS4ZeEVj50NS7HbQtHCi3lcHNmX6AOIMxIMXYY='`).
- **CLI, MCP, Pi, Playground & Skill language controls**: Added `--lang <auto|en|zh-CN>` on CLI (exact precedence with env ignored under `--deterministic`), optional `lang` enum on all 4 MCP/Pi tools (zero env reading), `Auto / EN / 中文` Playground selector with live sandboxed iframe switching, and Language Matching Rule in `skills/riglint/SKILL.md` body.

## [0.1.0] - 2026-12-22

### Added
- **Zero-dependency core (`dependencies: {}`)**: Browser-safe TypeScript library (`src/index.ts`) and Node.js API (`src/node.ts`), strict `tsconfig.core.json` isolation, Node >= 20 compatible.
- **Hardened read-only scanner (`src/discover/`)**: Discovers instructions, skills, and MCP configs across 9 agents with `CLAUDE_CONFIG_DIR` / `CODEX_HOME` overrides, symlink escape protection, FIFO/device guard, sensitive file denylist, and strict allowlist MCP parsing.
- **18-rule diagnostic engine (`src/analyze/`)**: Context Tax (`RL-TAX-01..05`), EN+CJK Skill trigger collisions (`RL-COL-01..03`), 6-domain rule contradictions (`RL-CON-01`), dead references & missing scripts (`RL-REF-01..02`), skill structure & cross-agent drift (`RL-SKL-01..04`, `RL-DRF-01..03`), frozen 100-point scoring formula, and ranked Diet Plan.
- **Pure-SVG visuals & CSP-locked HTML report (`src/render/`)**: Score gauge, Context Tax stacked bar, and Collision chart SVGs plus single-file interactive HTML report with static SHA-256 CSP script hash, zero `innerHTML`, Light/Dark mode, filters, and search.
- **Formatters (`src/format/`)**: ANSI-safe terminal report, GitHub Markdown summary, and valid SARIF 2.1.0 export.
- **CLI (`riglint`)**: `scan`/`audit`, `plan`, `skill-check`, `preset`, and `mcp` subcommands, strict CI exit codes (`0`/`1`/`2`), and hard rejection of `--no-redact` on all export formats and MCP.
- **Dual-framing MCP Server (`src/mcp/`)**: Buffer-based `Content-Length` + NDJSON stdio transport (4 MiB hard cap), 4 annotated tools, 18 KiB pre-stringify response compaction, sensitive root rejection, and fail-closed `WriteSandbox`.
- **Native Pi 1.10.0 Extension (`src/pi/`, `extensions/riglint.ts`)**: Dual-path loader registering 4 `promptSnippet` tools and `/riglint` + `/riglint-plan` commands with zero external runtime imports.
- **Zero-backend Browser Playground (`site/`)**: 3 synthetic presets, tabbed virtual file editor with 150ms debounce, and sandboxed opaque-origin `<iframe sandbox="allow-scripts" srcdoc="...">` preview.
- **Bilingual documentation & Claude/skills.sh packaging**: `README.md`, `README.zh-CN.md`, `skills/riglint/`, `.claude-plugin/`, `server.json`, and CI/Pages/Release workflows.
