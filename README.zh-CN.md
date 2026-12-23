# riglint

[![CI](https://github.com/tony-sha/riglint/actions/workflows/ci.yml/badge.svg)](https://github.com/tony-sha/riglint/actions/workflows/ci.yml)
[![skills.sh](https://img.shields.io/badge/skills.sh-riglint-111827)](https://skills.sh/tony-sha/riglint)
[![Glama MCP server](https://glama.ai/mcp/servers/tony-sha/riglint/badges/score.svg)](https://glama.ai/mcp/servers/tony-sha/riglint)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-tony-sha-riglint-1fb9c2ec/badge.svg)](https://www.tensorblock.co/mcp/servers/github-tony-sha-riglint-1fb9c2ec)


**零依赖、100% 本地运行的 AI 编程 Agent 配置与运行时轨迹审计工具。**

量化隐藏的 **Context Tax（上下文税）**，检测中英文 **Skill 触发冲突**，发现**规则自相矛盾**，清理**失效引用**，并识别跨 Agent 的**配置漂移**。支持 `CLAUDE.md`、`AGENTS.md`、`.cursorrules`、`GEMINI.md`、Windsurf、Pi、OpenCode、Copilot、MCP 配置及多 Agent `SKILL.md` 目录。

通过 `riglint trace`、`riglint mcp-proxy`、Claude Code hooks 与 Codex exec 流审计真实 Agent 会话，使用 `riglint trace-watch` 持续监听增长中的轨迹，并可显式执行 MCP 握手与 Skill 元数据探针。所有运行证据均保持白名单、哈希与脱敏。

**[在线浏览器 Playground →](https://tony-sha.github.io/riglint/)** *（纯前端运行，零后端，零数据上传）* · **[English README](./README.md)**

---

## 快速安装

```bash
# 免安装直接运行
npx @tony-sha/riglint

# 安装为 Agent Skill (skills.sh)
npx skills add tony-sha/riglint

# 安装为 Claude Code 插件
/plugin marketplace add tony-sha/riglint
/plugin install riglint@riglint

# 安装为原生 Pi 1.10.0 扩展 + Skill
pi install npm:@tony-sha/riglint

# 作为 stdio MCP 服务运行（默认禁用写盘）
npx -y @tony-sha/riglint mcp
```

---

## 可视化审计报告

riglint 生成单文件、严格 CSP 锁定的 HTML 报告，内置 3 张纯 SVG 图表、亮暗主题切换、严重度/维度筛选与实时搜索：

![riglint 健康评分仪表盘](./docs/assets/hero-score.svg)

![riglint 冷启动上下文税拆分](./docs/assets/hero-tax.svg)

![riglint Skill 触发冲突排行](./docs/assets/hero-collisions.svg)

---

## 18 条静态审计规则（4 大维度 · 100 分制）

每个维度满分 **25 分**（下限 `0`）。`info` 级别提示**不扣分**。

| 维度 | 规则编号 | 检测内容 |
| --- | --- | --- |
| **Context Budget (25)** | `RL-TAX-01` .. `RL-TAX-05` | 冷启动总 Token 预算（默认 warn `8k` / error `20k`）、超大指令文件、重复规则段落、过多已启用 MCP 服务（标注 *estimated*）、冗长 Skill 描述（`>350` 字符或 `>120` tok）。 |
| **Trigger Clarity (25)** | `RL-COL-01` .. `RL-COL-03` | 中英文 Skill 触发描述冲突（剥离负向边界后计算 TF-IDF + 短语 Jaccard + 意图词重叠）、过于宽泛的描述、缺少负向边界说明（`info`）。 |
| **Rule Hygiene (25)** | `RL-CON-01`, `RL-REF-01`, `RL-REF-02` | 6 类高信号策略域的规则冲突（包管理器、JS/Python 测试框架、自动提交策略、回复语言、Git 合并策略）、失效相对路径/链接、不存在的 `package.json` 脚本。 |
| **Sync & Structure (25)** | `RL-SKL-01` .. `RL-SKL-04`, `RL-DRF-01` .. `RL-DRF-03` | 缺失或损坏的 `SKILL.md` Frontmatter、巨型单体 Skill、未引用附属文件、缺少 `references/` 分层、多 Agent Skill 漂移、多个全局 Skill 目录并存、重复或参数不一致的 MCP 配置。 |

---

## 6 条运行时规则（轨迹分析）

运行时轨迹分析将观测到的 Agent 事件与同一份静态基线对照，在 18 条静态规则之外增加 6 条规则。SARIF 报告包含全部 24 条规则。

| 规则 | 检测内容 |
| --- | --- |
| `RL-RUN-01` | 运行时事件引用了静态基线中不存在的指令、技能或 MCP 服务。 |
| `RL-RUN-02` | 两个具有静态冲突关系的不同规范技能组在同一轮次内同时激活。 |
| `RL-RUN-03` | MCP 服务启动失败或工具调用失败。 |
| `RL-RUN-04` | MCP 启动或工具调用耗时达到配置的警告或错误阈值。 |
| `RL-RUN-05` | 已启用且可启动（command 非空）的 stdio MCP 服务在所有完整匹配会话中均无启动或调用事件（HTTP/SSE/unknown 等不可观测 transport 与不可启动或 command 为空白的 stdio 记录不参与）。 |
| `RL-RUN-06` | 运行时启动 token 偏离静态上下文税估算，超过配置阈值。 |

---

## CLI 常用命令

```bash
riglint [dir]                           # 审计当前项目 + 全局 Agent 配置
riglint scan [dir]                      # 同上（别名：riglint audit [dir]）
riglint plan [dir]                      # 输出按收益排序的 Context 瘦身计划
riglint skill-check <skill-dir>         # 审计单个 SKILL.md 目录
riglint preset bloated-monorepo         # 运行内置合成演示预设
riglint mcp [--output-dir <dir>]        # 启动双帧协议 stdio MCP 服务
riglint trace <trace.jsonl> [dir]       # 将 Agent 运行轨迹与静态基线对照分析
riglint manifest [dir] [--out <path>]   # 输出或原子写入确定性基线 manifest
riglint mcp-proxy --server <name> --trace <file> -- <cmd> [args...]  # 透明转发并记录 stdio MCP 会话
riglint hook claude-code --trace <file> # Claude Code hook 适配器（stdin 读取 JSON）
riglint adapter codex-exec --trace <file> [--input <file>]           # Codex exec JSONL 适配器
riglint adapter claude-transcript --trace <file> [--input <file|->]  # Claude Code transcript JSONL 适配器
riglint trace-watch <trace.jsonl> [dir] # 持续监听并重新分析增长的轨迹文件
riglint probe mcp <server-name> [dir] [--measurements-out <file>]  # 显式执行 MCP 初始化与 tools/list 探针
riglint probe skill <skill-name> [dir]  # 显式读取 Skill 元数据探针（不执行脚本）
```

常用参数：`--project-only` / `--no-global`、`--global-only`、`--strict`、`--min-score <0-100>`、`--max-startup-tokens <n>`、`--measurements <file>`、`--json`、`--markdown`、`--sarif`、`--html <path>`、`--json-out <path>`、`--sarif-out <path>`、`--plan`、`--deterministic`、`--no-color`。`--measurements <file>` 仅用于静态审计命令，用显式 `probe mcp` 实测结果回填估算。

安全不变量：`--no-redact` 仅允许本地终端查看；只要与 `--html`、`--markdown`、`--sarif`、`--json`、`--json-out`、`--sarif-out`、`mcp` 或任一轨迹、适配器、watch 或探针命令组合，CLI 会立即以退出码 `1` 硬拒绝。

退出码：`0` 通过 · `1` 参数/安全/运行错误 · `2` 严格模式失败（存在 `error` 或总分低于 `--min-score`）。

---

## 运行时轨迹分析

`riglint trace` 将显式的 Agent 轨迹 JSONL 文件与 `riglint scan` 使用的同一份静态基线对照审计。静态 18 条规则保持不变；轨迹侧增加上表 6 条运行时规则。轨迹输出始终脱敏，`--no-redact` 在所有形式下硬拒绝。

[在线浏览器 Playground](https://tony-sha.github.io/riglint/) 提供可编辑的合成运行时轨迹示例与实时 HTML 报告预览。

```bash
riglint trace run.jsonl                 # 终端报告（已脱敏）
riglint trace run.jsonl --markdown      # Markdown 输出到 stdout
riglint trace run.jsonl --sarif         # 24 条规则的 SARIF 2.1.0（18 静态 + 6 运行时）
riglint trace run.jsonl --html trace.html --json-out trace.json
riglint trace run.jsonl --strict --fail-on warn --min-score 80
riglint trace run.jsonl /path/to/project --project-only --lang zh-CN
```

轨迹协议为扁平、字段白名单的 JSONL 事件格式（6 类事件、每行 ≤16 字段、≤4 KiB/行、单文件 ≤10 MiB / 100,000 行）。非法行只计入 `droppedEvents`，不会中断扫描；文件级输入错误以固定信息返回退出码 `1`，不回显路径或行内容。`trace` 使用独立的 `evaluateTraceExitCode`：`--strict` / `--fail-on error` 门禁静态与动态 `error`；`--fail-on warn` 额外门禁 `warn`（并隐含 `--strict`）；`--min-score` 只作用于 `baseline.score.total`。基线不匹配仅产生诊断，不作为门禁。

完整事件白名单、预算、`baselineFingerprint` 算法与合成示例见 [`skills/riglint/references/runtime-trace-protocol.md`](skills/riglint/references/runtime-trace-protocol.md)。

---

## 真实适配器、实时 Watch 与主动探针

直接从真实 Agent 会话采集轨迹，同时保持 18 条静态规则与 6 条运行时规则不变：

```bash
# 输出确定性基线 manifest（使用 --out 时原子写入）
riglint manifest . --out .riglint/manifest.json

# 包装 MCP 服务，透明记录客户端流量
riglint mcp-proxy --project . --server example-server --trace .riglint/trace.jsonl -- node ./tools/example-server.mjs

# 记录 Claude Code hook 事件（SessionStart/SessionEnd/PreToolUse/PostToolUse/PostToolUseFailure）
riglint hook claude-code --project . --trace .riglint/trace.jsonl < hook.json

# 从 stdin 或文件读取 Codex exec JSONL 流
codex exec --json "task" | riglint adapter codex-exec --project . --trace .riglint/trace.jsonl

# 记录显式指定的 Claude Code transcript JSONL（文件或 stdin；绝不自动扫描 ~/.claude）
riglint adapter claude-transcript --project . --trace .riglint/trace.jsonl --input session.jsonl

# 监听持续增长的轨迹文件（--once 仅输出一次快照）
riglint trace-watch .riglint/trace.jsonl . --once --json

# 显式探测已配置的本地 MCP 服务或 Skill
riglint probe mcp example-server . --trace-out .riglint/probe.jsonl --json
riglint probe skill demo-skill . --json
```

- **退出码**：成功为 `0`；固定错误码失败为 `1`，stderr 仅输出 `riglint: <CODE>`，不包含路径、原始参数、命令、URL 或工具内容。`trace-watch` 在 `--once`、达到 `--max-updates` 或被信号中断时退出 `0`。
- **隐私**：轨迹与探针摘要只包含哈希后的 12 位十六进制 ID、计数、固定枚举与限幅耗时。`probe mcp` 失败输出会附带固定的阶段/原因/退出诊断、计数与分类、总长度最多 160 个 Unicode 码点（截断含尾部 `...`）且经固定占位符脱敏的有界 stdout 预览（绝不写入轨迹），以及固定的 stderr 摘要；绝不输出原始 stderr。脱敏属于尽力而为的启发式规则，无法保证移除所有密钥；请避免向服务端 stdout/stderr 输出密钥，不要将预览视为完整净化器。所有轨迹、适配器、watch 与探针命令均拒绝 `--no-redact`。轨迹写入器拒绝对损坏或半行轨迹追加。
- **安全披露**：`mcp-proxy` 将子进程 stderr 原样转发（不写入轨迹）。`probe mcp` 会启动配置的本地 MCP 命令并仅跳过 `tools/call`，服务端进程自身可能访问网络。`probe mcp` 严格按 MCP 协议版本 `2025-03-26` 协商（服务端返回其他版本会以 `version_mismatch` 失败，返回中省略版本字段则可接受），并在 JSON/TOML 中接受大小写不敏感、去除首尾空白后的 transport 别名 `stdio`/`local`、`http`/`streamable-http`/`streamable_http`/`remote` 与 `sse`（显式 transport 优先于 `command`/`url`），同时保持既有固定 CLI 错误码/退出码契约（探针运行失败退出 `1` 并在 stdout/JSON 输出 `ok: false`；配置/用法错误退出 `1` 且 stderr 仅输出 `riglint: <CODE>`）。探针的 `configHash` 只绑定 `command`/`args`/URL 的 origin+path，不覆盖 `env`/`cwd`，因此扫描后仅修改这两项不会被发现。`trace-watch` 的静态基线只在启动时扫描一次，运行期间不刷新，需重启刷新。无 duration 字段的 Codex JSONL 回放耗时近似为 0。`adapter claude-transcript` 仅映射已知 Claude Code JSONL `tool_use`/`tool_result` 结构，未知新结构行会被忽略并可能导致会话不完整；不推断启动 token（RL-RUN-06 保持跳过）；不将 sidechain 轮次并入主轮次；v1 不对重复导入做幂等去重。`probe skill` 只读取内存中的元数据，绝不执行脚本。

Claude Code hooks 配置、代理包装、管道示例、错误码与完整隐私披露见 [`skills/riglint/references/adapters.md`](skills/riglint/references/adapters.md)。

---

## MCP Schema 实测回填

默认情况下，每个已启用的 MCP 服务按 1,800 个启动 token 估算。若希望使用真实的 `tools/list` schema token 数，可显式探测本地 stdio 服务并生成 measurement 文件，再传给静态审计：

```bash
riglint probe mcp example-server . --measurements-out .riglint/mcp-measurements.json
riglint scan . --measurements .riglint/mcp-measurements.json --html report.html
```

- **Measurement 文件**：有界本地 JSON，最大 1 MiB / 1,000 条记录，严格 UTF-8。每条记录仅包含 `serverRef`（12 位小写十六进制）、`configHash`（64 位小写十六进制）、`transport`（`stdio` · `http` · `sse` · `unknown`）、`ok`、`toolCount`（0..10,000）、`schemaTokenEstimate`（0..5,000,000）、`tokenEstimatorVersion`、可选 `probedAt`（ISO 8601），失败记录附带固定 `failureCode`（`timeout` · `spawn_error` · `protocol_error` · `tool_error` · `unsupported_transport` · `unknown`）。绝不保存原始服务名、命令、参数、env、URL、路径、工具名或错误消息；未知字段一律忽略。非法 JSON、超大文件、符号链接与非常规文件返回固定 `MEASUREMENTS_*` 错误码，不回显路径或内容。
- **Probe 工作流**：`probe mcp <server> --measurements-out <file>` 仅在用户显式执行时启动配置的 stdio 服务，执行 `initialize` + `tools/list`（不执行 `tools/call`），并原子写入或合并记录（同一 `serverRef` 替换、按 `serverRef` 排序、权限 `0600`）。失败探针也会写入 0 token 记录与固定 `failureCode`。已存在的目标文件会在启动任何子进程前完成校验。未提供 `--measurements-out` 时不写文件。HTTP/SSE 服务不会被探测，始终使用静态估算。
- **Static 与 effective 语义**：仅当 `serverRef`、`configHash`、`transport: stdio` 与当前 `tokenEstimatorVersion` 全部匹配且 `ok` 为 `true` 时才回填；重复冲突记录取最新 `probedAt`，时间缺失或相同冲突则标记为 ambiguous。其余服务继续使用静态估算（`1,800` 或自定义假设）。报告展示 effective MCP tokens（实测 + 未测估算）与 effective 启动总量（实测指令/技能 + effective MCP），同时保留静态字段（`estimatedMcpTokens`、`totalEstimatedStartupTokens`）与静态评分基线（`staticTotal` / `staticGrade`）。覆盖率（coverage）为 `complete`、`partial` 或 `none`。`RL-TAX-01` 按 effective 总量判定，`RL-TAX-04` 触发条件仍按启用数量计算。
- **与 Trace 的关系**：measurements 只作用于静态审计、评分与报告。`riglint trace` 拒绝 `--measurements`，轨迹基线指纹保持纯静态，`RL-RUN-06` 仍将运行时启动 token 与静态估算比较。默认审计绝不探测 MCP、读取隐式缓存或访问网络。

---

## 隐私与安全架构

- **默认只读**：静态审计、`manifest`、`trace`、`trace-watch`、`hook`、`adapter codex-exec`、`adapter claude-transcript` 与 `probe skill` 绝不修改用户文件、执行脚本或发起网络请求。只有在显式调用相应命令时才会启动子进程：`mcp-proxy` 运行 `--` 后的命令，`probe mcp` 启动配置的本地 MCP 服务（仅执行 `initialize` + `tools/list`；服务端进程自身可能使用网络）。riglint 自身不发起任何网络请求。`probe skill` 绝不执行 Skill 脚本。
- **白名单 MCP 解析**：原始 `env`、`headers`、`oauth`、`args`、`url`、`history`、`userID`、`email` 绝不进入内存数据结构或报告。
- **敏感路径黑名单**：跳过 `.env*`、私钥、`.npmrc`、`credentials.json`、`~/.ssh`、`~/.aws` 等敏感文件。
- **默认脱敏（尽力而为）**：所有 HTML / Markdown / SARIF / JSON / MCP / Pi 输出默认脱敏家目录路径、URL 用户信息、Webhook、JWT、PEM 与各类 API Key 前缀。基于规则的脱敏属于启发式手段，无法保证移除所有密钥；请勿在提示词/配置中放置密钥，也不要将输出或预览视为完整净化器。
- **Fail-Closed 导出沙箱**：MCP 与 Pi 仅在显式配置 `--output-dir` / `RIGLINT_OUTPUT_DIR` 后允许写盘，并在创建目录前完成扩展名白名单、10 MiB UTF-8 字节上限、符号链接（`O_NOFOLLOW`）、NTFS ADS 及路径逃逸校验。

---

## 相关开源工具

- **[PressPlot](https://github.com/tony-sha/pressplot)** — 零依赖出版级 SVG 图表、定制信息图与多图 HTML 报告引擎。

---

## 开源协议

MIT © 2026 [tony-sha](https://github.com/tony-sha)
