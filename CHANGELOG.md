# Changelog

All notable changes to `riglint` are documented in this file.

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
