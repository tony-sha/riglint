# riglint

[![CI](https://github.com/tony-sha/riglint/actions/workflows/ci.yml/badge.svg)](https://github.com/tony-sha/riglint/actions/workflows/ci.yml)
[![skills.sh](https://img.shields.io/badge/skills.sh-riglint-111827)](https://skills.sh/tony-sha/riglint)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)

**零依赖、100% 本地、严格只读的 AI 编程 Agent 配置静态审计工具。**

量化隐藏的 **Context Tax（上下文税）**，检测中英文 **Skill 触发冲突**，发现**规则自相矛盾**，清理**失效引用**，并识别跨 Agent 的**配置漂移**。支持 `CLAUDE.md`、`AGENTS.md`、`.cursorrules`、`GEMINI.md`、Windsurf、Pi、OpenCode、Copilot、MCP 配置及多 Agent `SKILL.md` 目录。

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

## CLI 常用命令

```bash
riglint [dir]                           # 审计当前项目 + 全局 Agent 配置
riglint scan [dir]                      # 同上（别名：riglint audit [dir]）
riglint plan [dir]                      # 输出按收益排序的 Context 瘦身计划
riglint skill-check <skill-dir>         # 审计单个 SKILL.md 目录
riglint preset bloated-monorepo         # 运行内置合成演示预设
riglint mcp [--output-dir <dir>]        # 启动双帧协议 stdio MCP 服务
riglint trace <trace.jsonl> [dir]       # 将 Agent 运行轨迹与静态基线对照分析
```

常用参数：`--project-only` / `--no-global`、`--global-only`、`--strict`、`--min-score <0-100>`、`--max-startup-tokens <n>`、`--json`、`--markdown`、`--sarif`、`--html <path>`、`--json-out <path>`、`--sarif-out <path>`、`--plan`、`--deterministic`、`--no-color`。

安全不变量：`--no-redact` 仅允许本地终端查看；只要与 `--html`、`--markdown`、`--sarif`、`--json`、`--json-out`、`--sarif-out` 或 `mcp` 组合，CLI 会立即以退出码 `1` 硬拒绝。

退出码：`0` 通过 · `1` 参数/安全/运行错误 · `2` 严格模式失败（存在 `error` 或总分低于 `--min-score`）。

---

## 运行时轨迹分析（第一阶段）

`riglint trace` 将显式的 Agent 轨迹 JSONL 文件与 `riglint scan` 使用的同一份静态基线对照审计。静态 18 条规则保持不变；轨迹侧新增 6 条动态规则 `RL-RUN-01` .. `RL-RUN-06`（未知引用、启动 token 漂移、MCP 运行时失败、会话覆盖、已启用但未使用的 MCP 服务、会话结构）。轨迹输出始终脱敏，`--no-redact` 在所有形式下硬拒绝。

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

## 隐私与安全架构

- **严格只读**：绝不修改用户文件、不执行脚本、不启动外部 MCP 子进程、不发起任何网络请求。
- **白名单 MCP 解析**：原始 `env`、`headers`、`oauth`、`args`、`url`、`history`、`userID`、`email` 绝不进入内存数据结构或报告。
- **敏感路径黑名单**：跳过 `.env*`、私钥、`.npmrc`、`credentials.json`、`~/.ssh`、`~/.aws` 等敏感文件。
- **默认脱敏**：所有 HTML / Markdown / SARIF / JSON / MCP / Pi 输出默认脱敏家目录路径、URL 用户信息、Webhook、JWT、PEM 与各类 API Key 前缀。
- **Fail-Closed 导出沙箱**：MCP 与 Pi 仅在显式配置 `--output-dir` / `RIGLINT_OUTPUT_DIR` 后允许写盘，并在创建目录前完成扩展名白名单、10 MiB UTF-8 字节上限、符号链接（`O_NOFOLLOW`）、NTFS ADS 及路径逃逸校验。

---

## 相关开源工具

- **[PressPlot](https://github.com/tony-sha/pressplot)** — 零依赖出版级 SVG 图表、定制信息图与多图 HTML 报告引擎。

---

## 开源协议

MIT © 2026 [tony-sha](https://github.com/tony-sha)
