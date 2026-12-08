# Agent Learning Gate

> Control what coding agents write to long-term rules, keep track of ruled-out approaches, and sync vetted preferences across local agents.  
> 控制 Coding Agent 往长期规则里写什么、记录已经试过不可行的方案，并把审核过的个人偏好同步到本机多个 Agent 工具。

[简体中文](#简体中文) · [English](#english)

---

<a id="简体中文"></a>

## 简体中文

### 解决什么问题

同时、长期使用 Claude Code、Codex、Cursor、pi 等 Coding Agent 时，通常会出现三个实际问题：

1. **临时指令被误写成长期规则**：单次对话里的随口反馈或局部权宜做法，容易被 Agent 直接写进 `CLAUDE.md`、`AGENTS.md` 或全局配置，影响后续不相关的任务。
2. **试过不可行的方案反复重来**：开发过程中被否决的思路或实测失败的方案，换一个新会话就会丢失，Agent 容易再次尝试同一条死路。
3. **多工具之间的偏好割裂**：在一个工具里反复纠正过的习惯（例如 Git 推送方式、排版风格、本机环境限制），切到另一个工具还得重新说明。

Agent Learning Gate 通过三块能力对应解决这三件事：
* **写入前审查**：Agent 试图修改规则、记忆或 Skill 文件时先拦截，检查是否有明确依据、适用范围是否合理；
* **项目决策记录（`DECISIONS.md`）**：在项目根目录维护一份简单的决策与失败记录，新会话启动时自动带入上下文；
* **跨工具历史整理与本地同步（`memory`，v0.3+）**：读取本机多个 Agent 的历史对话，整理出偏好、失败记录和常用流程，经人工确认后同步到各工具的配置文件。

### 整体结构

```text
宿主接入层 (Host Adapters)
  Claude Code Hook · Codex Plugin · Cursor Agent · Pi Extension · CLI
                     │
                     ▼
本地核心模块 (Core)
  ├─ 写入前审查：依据检查 + 适用范围 + 目标路径 + 冲突检测 → [PASS / BLOCK / ABSTAIN]
  ├─ 项目决策记录：DECISIONS.md + 新会话自动注入 + 会话结束前检查
  └─ 跨工具整理与同步：prepare (降噪投影) → 本机 Agent 提炼 → check / approve → commit (本地 Git) → sync
```

### 核心能力

#### 1. 规则写入前审查
当 Agent 试图调用工具修改受保护的规则或记忆文件时触发拦截：
* **依据检查**：过滤模糊表扬（例如“干得漂亮”）或一次性临时处理，避免被当成长久规则写入；
* **范围检查**：识别仅适用于当前子模块的约定，避免直接写入全局配置；
* **精确改动绑定**：通过 diff 与哈希绑定本次修改；Claude Code / Pi 触发原生确认弹窗，Codex / Cursor 拦截直接写入并输出待审 diff 回执。

#### 2. 项目决策与失败记录（`DECISIONS.md`）
* **保留排除项**：把确认不可行的技术方案、淘汰的依赖和项目约束追加记录到 `DECISIONS.md`；
* **新会话自动带入**：通过启动 Hook 将当前有效的历史记录加载到上下文中，提前告知 Agent 哪些路已经试过不行；
* **结束前提醒**：如果本次会话改了代码但没有登记结论，在结束前提醒补充记录（或显式标记本次无需记录）。

#### 3. 跨工具历史整理与本地同步（`memory`，v0.3+）
纯本地运行，不依赖云端服务，流程为 **`prepare → 本机 Agent 提炼 → check/review → commit → sync`**：
* **多工具日志整理**：读取本机 **Claude Code / Codex / pi / Antigravity** 的 JSONL 会话日志，去掉冗长的工具输出和系统模板，保留人类发言、精简后的模型回复和连续工具报错片段，按行为特征（长回复后的短追问、多轮交互、连续报错）排序，生成 `jobs/sessions_digest.jsonl` 和 `jobs/EXTRACT_JOB.md`（支持 `--exclude` 排除指定项目或关键词）；
* **三类结构化条目**：
  * **正反对比偏好**：同时写清倾向的做法（`prefer`）和要避免的做法（`avoid`），并标注适用范围；
  * **已排除路径**：记录失败方案与原因，支持结合 Git 历史检查关联文件是否已有变动；
  * **可复用流程（Workflow）**：记录触发场景、步骤和验收标准；
* **本地存储与配置同步**：所有提案先过依据校验、重复与极性冲突检测及人工确认，再 `commit` 写入 `~/.agent-learning-gate/memory/`（Markdown + 本地 Git 历史）并推进游标；`sync --write` 通过受控区块（`<!-- agent-learning-gate:start -->`）同步到 `CLAUDE.md`、`AGENTS.md` 及 pi / Antigravity 的 `SKILL.md`，不改动原有手写内容。

```bash
# 1. 初始化本地存储 (~/.agent-learning-gate/memory)
agent-learning-gate memory init

# 2. 增量读取多工具历史对话，生成 jobs/EXTRACT_JOB.md
agent-learning-gate memory prepare --hosts claude,codex,pi,antigravity --limit 30

# 3. 让任意本机 Agent 执行 EXTRACT_JOB.md 生成 proposals/*.json，然后校验并审核
agent-learning-gate memory check
agent-learning-gate memory review
agent-learning-gate memory approve <proposal-id>

# 4. 提交到本地 Markdown + Git 并预览/写入各工具配置
agent-learning-gate memory commit --sync
agent-learning-gate memory sync --write
```

### 宿主支持情况

| 宿主 | 写入前拦截 | 确认方式 | 决策记录新会话带入 | 结束前检查 |
| :--- | :---: | :--- | :---: | :---: |
| **Claude Code** | 支持 | 原生 `ask` 确认弹窗 | 支持 | 支持 |
| **Codex** | 支持 | 拦截受保护 patch，输出待审 diff | 支持 | 支持 |
| **Cursor** | 支持 | 拦截受保护写入，输出待审 diff | 支持 | 否（CLI 无 stop hook） |
| **Pi** | 支持 | TUI 选择菜单 | 否 | 否 |
| **通用 CLI / CI** | 手动调用 | 命令行 `agent-learning-gate` | 手动 `ledger render` | 否 |

### 快速开始

#### 安装全局 CLI

环境要求：Node.js 18+

```bash
cd /path/to/agent-learning-gate
npm install -g .
agent-learning-gate capabilities
```

#### 接入主流宿主

##### Claude Code

```bash
claude plugin marketplace add /path/to/agent-learning-gate
claude plugin install agent-learning-gate@agent-learning-gate --scope user
```
*重启 Claude Code 后运行 `/hooks` 确认生效。*

##### Codex

```bash
codex plugin marketplace add /path/to/agent-learning-gate
codex plugin add agent-learning-gate@agent-learning-gate
```
*在 `/hooks` 中审查并信任对应 Hook。*

### 常用命令

```bash
# 审查一条规则提案（返回 PASS / BLOCK / ABSTAIN）
agent-learning-gate check proposal.json --format json

# 绑定项目目录与宿主，生成待审回执
agent-learning-gate review proposal.json --project-dir "$PWD" --host codex

# 核对外部手动修改是否与回执一致
agent-learning-gate verify review-receipt.json

# 初始化项目 DECISIONS.md
agent-learning-gate ledger init

# 记录一条已排除的方案
agent-learning-gate ledger add \
  --kind rejected \
  --title "使用全量重构替代增量修补" \
  --why "破坏既有公共 API 兼容性，已被单元测试证伪" \
  --source tool

# 查看当前有效的决策记录
agent-learning-gate ledger list --format json
```

### 受保护的目标路径

* `CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/`
* `AGENTS.md`, `AGENT.md`, `.agents/skills/`
* `.cursorrules`, `.cursor/rules/`

### 参考与致谢

离线整理与同步模块的部分架构思路参考了 [NevaMind-AI/memU](https://github.com/NevaMind-AI/memU)（Apache-2.0），包括 `prepare -> 本机 Agent 提炼 -> commit` 的三段式流程、提交成功后再推进会话游标、跳过自身提炼会话，以及 `No-op` / `Patch in place` 的提炼原则，感谢他们的开源贡献。

### License

[Apache-2.0](LICENSE)

---

<a id="english"></a>

## English

### What Problem This Solves

When working with Claude Code, Codex, Cursor, and pi over time, three recurring issues show up:

1. **One-off feedback turning into global rules**: Casual turn-level remarks or local workarounds get written directly into `CLAUDE.md`, `AGENTS.md`, or global rules and affect unrelated tasks later.
2. **Retrying ruled-out approaches**: Solutions already rejected by the user or disproven by tests are forgotten in fresh sessions, so agents repeat the same dead ends.
3. **Fragmented preferences across tools**: Working habits corrected in one coding agent have to be repeated from scratch when switching to another.

Agent Learning Gate addresses these with three local-first capabilities:
* **Pre-write review**: Intercepts edits to rule, memory, and skill files and checks evidence, scope, and conflicts before changes land.
* **Project decision log (`DECISIONS.md`)**: Keeps an append-only record of rejected approaches and constraints, injected automatically at session start.
* **Cross-agent history distillation & local sync (`memory`, v0.3+)**: Compacts local JSONL transcripts across Claude Code, Codex, pi, and Antigravity, distills contrastive preferences, ruled-out paths, and reusable workflows, and syncs approved items back to each tool's native config files.

### Architecture

```text
Host Adapters
  Claude Code Hook · Codex Plugin · Cursor Agent · Pi Extension · Generic CLI
                     │
                     ▼
Local Core
  ├─ Pre-Write Review: Evidence + Scope + Target Path + Conflict Check → [PASS / BLOCK / ABSTAIN]
  ├─ Project Decision Log: DECISIONS.md + Session Start Injection + Pre-Exit Check
  └─ Cross-Agent Memory Sync: prepare (compacted digests) → local agent extraction → check / approve → commit (local Git) → sync
```

### Core Capabilities

#### 1. Pre-Write Review
Intercepts tool calls targeting protected instruction files:
* **Evidence check**: Blocks vague praise (e.g., "great job") or one-off workarounds from becoming permanent rules.
* **Scope check**: Prevents module-specific instructions from leaking into global configuration.
* **Exact diff binding**: Binds target path, diff, and content hash; prompts native confirmation where supported (Claude Code, Pi) or blocks direct writes and outputs a review receipt (Codex, Cursor).

#### 2. Project Decision Log (`DECISIONS.md`)
* **Record ruled-out approaches**: Logs rejected technical routes, discarded dependencies, and project constraints in `DECISIONS.md`.
* **Automatic session injection**: Loads active entries at session start so fresh sessions see what was already tried and ruled out.
* **Pre-exit check**: Prompts for a decision record (or an explicit `ledger none` marker) before wrapping up a session that modified code.

#### 3. Cross-Agent History Distillation & Local Sync (`memory`, v0.3+)
Runs completely locally without a cloud backend (`prepare → local agent extraction → check/review → commit → sync`):
* **Language-agnostic transcript compaction**: Reads JSONL sessions from **Claude Code, Codex, pi, and Antigravity**, strips verbose tool dumps and system boilerplate, keeps human turns, compact assistant replies, and tool error streaks, ranks sessions by behavioral cues, and emits `jobs/sessions_digest.jsonl` + `jobs/EXTRACT_JOB.md` (with `--exclude` filtering).
* **Three structured tracks**:
  * **Contrastive preferences**: Pairs `prefer` and `avoid` with explicit scope and optional `beforeAfter` examples.
  * **Ruled-out paths**: Tracks disproven engineering approaches with Git-based staleness checks on watched paths.
  * **Reusable workflows**: Records trigger conditions, steps, and verification criteria.
* **Local Git truth store & managed-block sync**: Approved proposals commit atomically to `~/.agent-learning-gate/memory/` (Markdown + local Git history) and advance the crash-safe session cursor; `sync --write` updates managed blocks (`<!-- agent-learning-gate:start -->`) in `CLAUDE.md`, `AGENTS.md`, and pi / Antigravity `SKILL.md` without touching hand-written sections.

```bash
agent-learning-gate memory init
agent-learning-gate memory prepare --hosts claude,codex,pi,antigravity --limit 30
# Have any local coding agent execute jobs/EXTRACT_JOB.md to write proposals/*.json
agent-learning-gate memory check
agent-learning-gate memory review
agent-learning-gate memory approve <proposal-id>
agent-learning-gate memory commit --sync
agent-learning-gate memory sync --write
```

### Host Compatibility Matrix

| Host | Pre-Write Interception | Authorization Channel | Decision Log Injection | Pre-Exit Check |
| :--- | :---: | :--- | :---: | :---: |
| **Claude Code** | Yes | Native `ask` dialog | Yes | Yes |
| **Codex** | Yes | Blocks protected patch; outputs review diff | Yes | Yes |
| **Cursor** | Yes | Blocks protected write; outputs review diff | Yes | No (CLI lacks stop hook) |
| **Pi** | Yes | Native TUI menu | No | No |
| **Generic CLI / CI** | Manual | Command-line `agent-learning-gate` | Manual `ledger render` | No |

### Quick Start

Requirements: Node.js 18+

```bash
cd /path/to/agent-learning-gate
npm install -g .
agent-learning-gate capabilities
```

#### Claude Code

```bash
claude plugin marketplace add /path/to/agent-learning-gate
claude plugin install agent-learning-gate@agent-learning-gate --scope user
```

#### Codex

```bash
codex plugin marketplace add /path/to/agent-learning-gate
codex plugin add agent-learning-gate@agent-learning-gate
```

### Protected Target Paths

* `CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/`
* `AGENTS.md`, `AGENT.md`, `.agents/skills/`
* `.cursorrules`, `.cursor/rules/`

### Acknowledgments

Part of the offline distillation and sync architecture was inspired by [NevaMind-AI/memU](https://github.com/NevaMind-AI/memU) (Apache-2.0), including the `prepare -> local agent extraction -> commit` workflow, advancing the session cursor only after commit, skipping self-extraction sessions, and the `No-op` / `Patch in place` extraction guidelines. Thanks to the memU contributors for their open-source work.

### License

[Apache-2.0](LICENSE)
