# bench — DfF 基准与评测

本目录存放 `DfF-Spec` 三份验收（成本–诚实三角 / 中文召回 / 遗忘可验证）所需的**数据、脚本与原始结果**。

**状态（2026-12-28）**：schema 已定稿，**数据集与脚本尚未创建**。按计划 W3–W4 造数据、W5 起跑第一轮。在此之前本目录只有 `schema.md`，是空的骨架，不要当成已有成果引用。

---

## 为什么要在公开仓库里做这件事

规范写"编造率 ≤ 5%"很容易，证明这句话有意义很难。三份验收的用途：

1. **对内**：给 GMS 自己的改动一个可复现的尺子，避免"感觉变好了"；
2. **对外**：同一套数据与脚本可以测**任何**记忆系统。只有能测别人，这套东西才叫基准，否则只是自我陈述；
3. **可复现**：任何人 `git clone` 后按 §3 执行，应得到与 `results/` 相差 10 分以内的结果。差异超过 10 分视为不可复现，须在 issue 里报告。

---

## 1. 目录

```
bench/
├── schema.md          # 数据格式（唯一权威，先读这个）
├── dataset/v1.0/      # 30 段中文对话 + 240 题 + 200 记忆 + 100 查询
├── scripts/           # 跑与打分脚本（TypeScript，Node >= 22.6）
└── results/           # 原始输出与汇总，跑一次新增一个带时间戳的文件
```

## 2. 三份验收分别看什么

| 实验 | 回答的问题 | 关键指标 | 阈值（规范 §10） |
| --- | --- | --- | --- |
| A 成本–诚实三角 | 在同样成本下，它是否更准、更诚实 | `Acc_core` `Acc_mut` `Hon` `Fab` `Slope` | `Acc_core≥95%` `Fab≤5%` `Hon≥70%` `Slope(Sx)≤0.3×Slope(S0)` |
| B 中文召回 | 不用向量，中文检索到底行不行 | `Recall@5` `MRR`（分五类难点） | 不设统一阈值，分类型报账 |
| C 遗忘可验证 | 说忘了，是不是真的忘了 | 12 项清单通过数 | 12 项全部有结论，允许"未通过" |

## 3. 怎么跑（当前为规划，脚本落地后以 `scripts/` 内注释为准）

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

- 测外部系统（Mem0 等）时，必须记录版本号与关键配置，否则结果不可复现；
- 需要模型判定的实验，**必须用两个不同厂商的模型**并报告一致率；
- 任何一次运行都要落 `results/`，包括失败的运行。

## 4. 引用

若引用本基准，用：

> DfF-Bench-CN-30 v1.0, in `bench/dataset/v1.0/`, part of the Design-for-Forgetting Specification (DfF-Spec) project.

数据版本在路径里，规范版本见仓库根 `SPEC.md`。

## 5. 许可

- `dataset/` 与 `results/`：**CC BY 4.0**（见 `LICENSE`）
- `scripts/`：**MIT**（随仓库根 `LICENSE`）

## 6. 纪律

- 本目录**不做实验性修改**。想试新东西去 `docs/benchmarks/` 下的草稿区，验证有效再单向复制进来。
- `results/` 里的数字不手改。要更正就重跑、新增一次结果，并在 commit message 里写清为什么重跑。
- 数据只放**合成对话**，绝不掺真实对话记录。
