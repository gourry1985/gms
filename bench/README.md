# bench — DfF 基准与评测

本目录存放 `DfF-Spec` 三份验收（成本–诚实三角 / 中文召回 / 遗忘可验证）所需的**数据、脚本与原始结果**。

**状态（2026-12-28）**：`schema.md` 与 `scripts/validate.ts` 已落地；数据集含 1 段样例（`dataset/v1.0/dialogues/d01.jsonl` + 8 题），用于验证 schema 可实现。完整 30 段与评测脚本按计划在 W3–W8 生产。

---

## 用途

三份验收承担三个用途：

1. **对内**：为 GMS 的改动提供可复现的衡量口径，替代主观判断；
2. **对外**：同一套数据与脚本可用于评测其他记忆系统，使结论具备可比性；
3. **可复现**：任何人 `git clone` 后按 §3 执行，应得到与 `results/` 相差 10 分以内的结果。差异超过 10 分视为不可复现，须在 issue 中报告。

---

## 1. 目录

```
bench/
├── schema.md          # 数据格式（唯一权威，先读这个）
├── dataset/v1.0/      # 30 段中文对话 + 240 题 + 200 记忆 + 100 查询
├── scripts/           # 跑与打分脚本（TypeScript，Node >= 22.6）
└── results/           # 原始输出与汇总，跑一次新增一个带时间戳的文件
```

## 2. 三份验收的观测对象

| 实验 | 观测对象 | 关键指标 | 阈值（规范 §10） |
| --- | --- | --- | --- |
| A 成本–诚实三角 | 相同成本下的事实准确率与诚实表达率 | `Acc_core` `Acc_mut` `Hon` `Fab` `Slope` | `Acc_core≥95%` `Fab≤5%` `Hon≥70%` `Slope(Sx)≤0.3×Slope(S0)` |
| B 中文召回 | 无向量条件下的中文检索效果 | `Recall@5` `MRR`（分五类难点） | 不设统一阈值，按类型分别报告 |
| C 遗忘可验证 | 遗忘操作的实际生效范围 | 12 项清单通过数 | 12 项均须有结论，允许"未通过" |

## 3. 执行方式（脚本尚未落地，落地后以 `scripts/` 内注释为准）

```bash
# 0. 环境：Node >= 22.6，仓库内先 npm install
# 1. 校验数据是否符合 schema（改数据后必须跑）
npx tsx bench/scripts/validate.ts bench/dataset/v1.0

# 2. 实验 A：S0 全量上下文 / S1 摘要+向量 / S2 GMS 纯规则（必测），S2+ LLM 增强（可选）
npx tsx bench/scripts/exp-a.ts --dialogue=d01 --systems=S0,S1,S2

# 3. 实验 B：B0 BM25 / B1 向量 / B2 GMS 三维 / B3 +LLM 标签
npx tsx bench/scripts/exp-b.ts --split=all

# 4. 实验 C：遗忘可验证 12 项
npx tsx bench/scripts/exp-c.ts

# 5. 从原始 jsonl 重算汇总表（汇总表不允许手改）
npx tsx bench/scripts/summarize.ts bench/results/
```

**运行约束**：

- **写入与回答必须分开**：先在会话 S 中逐轮回放对话完成写入，再在**新会话**中提问；提问时提示内不得含被测评对话的任何原始轮次（`history_turns_in_prompt` 必须为 0，仅 S0 基线例外）。否则测的是模型上下文，不是记忆系统。
- 评测外部系统（如 Mem0）时必须记录版本号与关键配置，否则结果不可复现；
- 需要模型判定的实验必须使用两个不同厂商的模型，并报告裁判一致率；
- 每次运行的结果均须写入 `results/`，包括失败的运行。

## 4. 引用格式

引用本基准时使用：

> DfF-Bench-CN-30 v1.0, in `bench/dataset/v1.0/`, part of the Design-for-Forgetting Specification (DfF-Spec) project.

数据版本见目录路径，规范版本见仓库根 `SPEC.md`。

## 5. 许可

- `dataset/` 与 `results/`：**CC BY 4.0**（见 `LICENSE`）
- `scripts/`：**MIT**（随仓库根 `LICENSE`）

## 6. 维护规则

- 本目录不接受实验性修改。试验性内容放在 `docs/benchmarks/` 的草稿区，验证有效后再单向复制进本目录。
- `results/` 中的数字不手工修改。需要更正时重新运行、新增一次结果，并在 commit message 中写明重跑原因。
- 数据仅使用合成对话，不包含真实对话记录。
