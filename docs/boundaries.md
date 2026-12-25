# GMS 设计边界与外部协作契约

本文档说明 GMS（Gradient Memory System）的职责边界、非目标，以及与外部 AI / 业务层的协作方式。

## 1. 核心定位：无状态历史记录员

GMS 只记录**发生过什么**：谁在什么时间说了什么、包含哪些实体与分类标签、权重如何变化、当前处于哪一保真层级。

它不推断动机、不做因果归因、不自动“理解”用户，也不内置 LLM 依赖：

- 写入由显式调用或规则触发（关键词、去重窗口、矛盾词降权）
- 检索由配置化的字面 + 标签三维打分完成，不依赖外部模型即可工作
- 提纯（purify）只是按配置规则压缩摘要，刚性原则为「只减不增」
- 迁移与淘汰是容量和权重策略，不代表对“记忆重要性”的最终裁决

## 2. 职责边界：GMS vs 外部 AI

| 能力 | GMS 负责 | 外部 AI / 业务层负责 |
| --- | --- | --- |
| 记录 | 写入、截断、重复窗口、触发词过滤、降级容错 | 决定何时调用写入 |
| 压缩 | 提纯钩子注入、压缩比校验、摘要落层、格式解析 | 实际调用 LLM 生成摘要（purify hook） |
| 冲突 | 矛盾词启发式降权、相似合并、保真等级排序 | 真假判断、最终事实选择、跨来源仲裁 |
| 回复 | 按时间线格式化证据档案、附置信度标注 | 决定采信哪条、组织自然语言回复 |
| 模型依赖 | 无（核心链路纯规则/配置驱动） | 可自行接入任意 LLM |

GMS 不会替调用方回答“哪条记忆是对的”。冲突如何裁决、回复中采用哪种口径，由外部 AI 或上层业务决定。

## 3. 冲突与去重机制说明（启发式，不是仲裁器）

- `conflict_detection.opposite_words_map`：新旧内容命中相反词时，对旧记忆做静默降权，避免强行覆盖
- `conflict_detection.similarity_threshold`：高度相似内容触发提权/合并
- `mergeMemories` / `runMergeEnhanceOnce`：同源或高度相似条目合并，保留高保真/高权重版本
- `sort_priority`：检索结果按匹配得分、保真等级、权重排序，交给外部 AI

以上均为**证据整理与启发式降权**，不输出“真/假”结论。

## 4. 保真等级与置信度话术

- 永久记忆：`fidelity_level = high`，高置信，直接陈述事实
- L1 活跃层：中高置信，正常表达
- L2 / L3 摘要层：中置信，追加“我记得……”“之前聊过……”等限定前缀
- 无匹配结果：返回承认记不清的兜底话术，禁止编造

`formatMemoriesForPrompt` 输出带时间线的系统记忆档案，并显式提示：若前后存在不一致，由外部 AI 结合时间顺序自行判断。

## 5. 非目标（Non-goals）

- 不内置云端向量数据库或远程推理服务
- 不替代业务侧的真值管理或合规审计
- 不在未配置时自动联网调用模型；`SemanticExtractor` 默认指向本地 Ollama 地址且失败自动降级
- 不对原始记忆做不可逆改写（保留原始内容指针，支持修正/合并/遗忘）

## 6. 持久化与外部依赖

- 梯度记忆与永久记忆的磁盘读写由 Store 层显式触发，路径可配置，默认不强制写盘
- 语义标签提取依赖本地 Ollama 时，服务不可用会自动降级为原始标签，不阻塞主流程

## 7. 独立记忆、迁移与日志溯源

- **记忆条目保持纯粹**：每条记忆只包含 `memory_id`、`content`、`role`、标签（实体/分类/情绪）、`weight`、`create_time`、`update_time`，不存储父指针或“来源记忆”字段。
- **迁移是独立新条目**：向高层迁移/提纯时，在目标层生成新的 `memory_id`，源层旧条目删除。`MigrationResult.migrated_ids` 返回目标层实际生效的新 ID；`MigrationResult.mappings` 提供 `old_id → new_id`、迁移前后内容与权重等映射信息。
- **旧 ID 的预期失效**：迁移完成后源层旧 `memory_id` 不再存在；调用方若仍持有旧 ID，按 ID 更新/删除会返回 `id_not_found`。需通过检索重新获取新 ID，或从 `MigrationResult.mappings` / 审计日志查询对应关系。
- **日志溯源**：记忆变更可通过审计日志记录前后内容、权重、层级与 ID 变化。审计日志由 `audit_log.enable` 控制，默认关闭；开启时输出到调试通道，不写入记忆数据本体。
- **向量检索规划**：核心默认路径不依赖向量数据库或额外重组件，零额外安装成本；后续将把向量检索作为可选高配能力接入，面向高需求场景，不改变核心独立记忆模型与默认轻量链路。

### 审计日志动作与字段

开启 `audit_log.enable` 后，以下变更均输出结构化审计日志（`[GradientMemory][Audit] <action> <memory_id> <JSON detail>`），默认关闭：

| action | 触发操作 | 关键字段 |
| --- | --- | --- |
| `add` | 新增记忆（正常/乐观/去重入口） | layer_id、content、weight、role、tags |
| `update` | `updateMemory` 原地更新 | before/after（各层内容与权重）、new_content、final_content、weight_delta |
| `adjust` | `adjustMemory` 业务更新成功 | old_content、new_content、weight_delta、result_content、result_weight |
| `fallback_add` | `adjustMemory` 失败兜底新增 | reason、weight |
| `dedup_refresh` | 写入时命中高相似重复 | similarity、old_content、new_content、weight_delta、before/after |
| `conflict_demote` | 写入时命中矛盾词降权 | old_content、new_content_candidate、before/after |
| `boost_weight` | `boostMemoryWeight` 正向加固 | delta、before/after |
| `reset_weight` | `resetMemoryWeight` 用户纠正重置 | old_content、new_content、final_content、new_weight、before/after |
| `update_content` / `set_weight` | 内容/权重直接更新入口 | before/after |
| `merge` | `mergeMemories` 合并 | kept_id、removed_id、keep_before、keep_after、removed_before、merged_content、merged_tags、merged_weight |
| `boost` | `boostMemory` 业务加固 | old/new_memory_id、old_content、new_content、old_weight、target_weight、final_weight |
| `migrate` | 梯度迁移/提纯 | old_id、new_id、source/target_layer、old_content、new_content、old_weight、new_weight、purified、purify_stage |
| `evict` | 顶层溢出淘汰 | layer_id、content、weight、tags、reason |
| `remove` / `forget` | 全层级删除 | reason、removed_layers、removed_items 或 layers/items |

## 8. 持久化可靠性与规模边界

- **默认形态**：单进程、内存持有 + 全量 JSON 文件读写。适合个人助理、DSH 单实例插件、中小规模记忆（通常单库数百至数千条）。
- **写入可靠性**：梯度记忆与永久记忆的保存均采用「同目录临时文件 + rename 原子覆盖」，并在进程内使用串行写队列，防止并发保存交错与中途崩溃写坏原文件；写入失败会清理临时文件。
- **加载校验**：数据文件顶层结构非法时直接抛错，不自动覆盖原文件（防止误毁数据）；内部无效条目、未知层、重复 ID 会被跳过并记录告警，重复 ID 保留首次出现；权重越界会被截断到 `[0, 100]`。
- **不支持多进程并发写**：当前没有跨进程文件锁。多个进程/实例同时写同一个数据文件会互相覆盖，请确保单写者；如需多实例或更大规模，应扩展 Store 层对接外部数据库。
- **审计日志与记忆本体分离**：`audit_log.enable` 默认关闭；开启后输出结构化调试日志（包含迁移前后 ID、内容、权重等），不写入记忆 JSON 本体。
- **向量数据库定位**：核心默认路径不引入向量数据库或重依赖，保证低安装成本、可预测与可审计；向量检索作为可选高配能力规划在后续版本接入，服务高需求场景，不改变「独立记忆 + 配置驱动分层 + 日志溯源」的核心模型。

## 9. 短期上下文切片的边界

- **定位**：上下文切片是短期上下文窗口优化层，用于单话题对话中保持连贯与控制 token 成本；它不是长期记忆，不写入梯度 / 永久记忆，也不自动从记忆检索结果拼接。
- **只保存原文**：切片只存 `role / content / timestamp`，不做摘要、不做改写；提纯压缩属于梯度记忆的 `purify` 钩子，与切片无关。
- **保守切分**：无法确认延续时宁开新切片，不错误合并；超时（默认 4h）后默认新开并记录 `prev_slice_id` 供窗口生成参考。
- **窗口生成受控**：`buildContextWindow` 的总字符数严格受 `max_window_chars` 限制，超限优先保留最近消息；单切片上限远小于模型上下文窗口。
- **与 DSH 的集成**：默认 `enable_replace: false`，只记录切片、不替换 DSH 发给模型的消息；替换模式需部署方显式开启并自行验证。DSH 手动话题分类不在兼容范围内，本模块服务于单话题、无界面的 AI 机器人场景。
- **存储与落盘**：默认纯内存，重启后失效；`persist_enabled` 默认关闭，开启后按会话一个 JSON 文件原子写到 `persist_dir`（默认 `./data/context-slices`，已被 `.gitignore` 忽略）。`scripts/read-context-slices.ts` 用于把切片文件渲染为人类可读对话记录。
- **未启用项**：轻量提醒（小闹钟）归 skill 方向，本版本不做。

## 10. 持久化、治理与跨域边界（v0.4.0）

- **DSH 数据目录**：默认 `~/.dsh/gms-data`，可用 `GMS_DATA_DIR` 覆盖；`GMS_PERSIST=0/false/off` 关闭持久化回退纯内存。运行数据不写入仓库 `data/` 或包安装目录。
- **保存语义**：写入后 debounce（约 1s）原子保存；退出/重载时 flush；保存队列串行化，保存进行中再次 schedule/flush 不丢 pending。
- **加载失败降级**：数据源加载失败时告警并禁用该数据源的自动保存，不覆盖原文件；其他数据源正常保存。不自动重命名坏文件，保留供人工排查。
- **跨域按 ID 操作**：`adjust_memory` / `boost_memory` / `forget_memory` 及对应库方法按 `memory_id` 自动在通用域与技能域查找，无需传 domain；`add_memory` / `search_memory` 保持 domain 路由。
- **跨域上下文编排**：`MemoryContextBuilder` 聚合永久基底 + 通用域 + 技能域召回，默认单域路由（向后兼容），`include_all_domains: true` 时按段输出。默认不自动追加到每轮模型请求，通过 `get_memory_context` 工具按需调用。
- **上下文切片安全替换**：`enable_replace` 默认关闭；显式开启（代码或 `GMS_ENABLE_CONTEXT_REPLACE=1`）后仅在无 tool 链且对话消息超出窗口字符预算时原地截断历史对话消息，不重建消息对象、不新建 decision 对象；否则安全跳过。这是**超预算时的保护性截断，非常规路径**：对话消息未超窗口字符预算时（大多数短会话）会安全跳过，不替换。
- **文件级治理**：`MemoryGovernanceService` 提供记忆包导出/导入（导入前可选备份）与清空（必须 `confirm: true`；默认不清永久记忆，`include_permanent: true` 清实体与能力、保留身份设定与元认知规则）。只提供库 API，不提供记忆列表/单条管理 UI。
- **未启用项**：轻量提醒（小闹钟）归 skill 方向，本版本不做；向量数据库/向量召回仍为后续可选高配。

## 11. 阶段3 预留接口位（v0.5.0）

v0.5.0 只预留接口与配置位，不实现能力、不改默认行为：

- **向量召回**：`VectorIndexAdapter` 接口 + `NoopVectorIndexAdapter` 默认实现 + `GradientMemoryConfig.vector_search` 配置（默认 `enabled: false`）。`searchAcrossLayers` 内已标注阶段3 接入位置；当前默认三维度检索行为不变，不引入外部依赖。
- **人格/情感记忆**：`PermanentContextProvider.buildDialogContext` 返回类型增加可选 `persona`（名称、性格特质、表达风格、观点表达、边界与禁忌）；`MemoryContextBuilder` 在永久基底之后预留【人格设定】段，当前无 persona 返回时自动省略；现有 Prompt 输出不变。阶段3 实现时由 `PermanentMemoryService.buildDialogContext` 填充即可，无需改构建器调用方。

## 12. 阶段1收尾说明（v0.5.0）

- **DSH 工具数量**：v0.5.0 新增 `dialog_write`、`dialog_retrieve`、`get_memory_metrics`、`task_memory`，工具总数 11 个；按项目管理约定，阶段1 先新增，1.0.0 前再做工具合并与精简。
- **任务级过程记忆**：纯内存临时工作台，按 `task_id` 维度记录 input/observation/thought/action/result 步骤；任务 `endTask` 即销毁；不落盘、不进入长期技能记忆/梯度记忆；默认上限 `max_active_tasks=50`、`max_steps_per_task=200`、`task_ttl_ms=30min`，超步数上限裁剪最早步骤，超活跃上限淘汰最久未活跃任务。
- **语义增强（可选）**：默认关闭；`GMS_SEMANTIC_EXTRACT=1/true` 开启后，`add_memory` 写入前补全标签（人工标签优先），`search_memory` 检索前生成扩展特征；`SemanticExtractor` 失败时由 `SemanticEnhancer` 捕获并进入 60s 冷却，期间退回原字面/标签检索，不阻塞主流程；不改变默认零依赖路径。
- **对话读写工具**：`dialog_write` / `dialog_retrieve` 默认按需工具触发，不自动挂到每轮对话，避免意外写入或行为变化。
- **基线观察（v0.6.0 输入）**：500 条写入基线显示 L1→L2 同步迁移可将 L2 推至超过容量（如 440/120），L3 为 0；原因是同步 `migrateUp()` 只做单层迁移，级联需异步 `triggerMigrationAsync()` 或后续按层整理。0.6.0 需评估同步迁移是否级联、容量配置是否合理，以及更大规模下的检索/保存增长曲线。
- **接口预留**：向量召回（`VectorIndexAdapter` / Noop / `vector_search` 配置默认禁用）与人格记忆（`persona` 段位）保持阶段3 定位，默认行为不变。

## 13. 灰度公测版说明（v0.6.0）

- **自动记忆默认开启**：`agent/pre-step` 中对 user 消息自动执行「检索 → 注入 → 写入」。assistant 回复不自动写入，仍由 AI 调 `add_memory`。
- **自动检索直接注入**：不依赖 `dialog_retriever` 触发词（`force` 直接检索）；无命中不注入，不返回「未检索到」兜底。注入格式为 `<system-reminder><memory-context>…</memory-context></system-reminder>`，插在当前 user 消息之前；已有注入时跳过重复注入。
- **自动写入沿用 DialogWriter 规则**：触发词/排除词/24h 去重；`dialog_writer.trigger_keywords.fact` 已去掉单字 `是`、`在`（原会命中几乎全部句子），保留短语。用户可按需在配置中调整触发/排除词。
- **注入消息护栏**：以 `<system-reminder>` / `<system-` 开头的内容会被切片记录与自动写入跳过，避免二次记忆与切片污染；自动记忆内部也先做 guard 检查。
- **开关与降级**：`GMS_AUTO_MEMORY=0/false/off` 关闭总开关；`GMS_AUTO_MEMORY_WRITE=0`、`GMS_AUTO_MEMORY_RETRIEVE=0` 单独关闭；`GMS_AUTO_MEMORY_MAX_INJECT_CHARS` 控制注入字符上限（默认 4000，超限跳过注入）。任一环节异常只记录日志，不阻塞对话。
- **可观察日志**：统一前缀 `[gms][auto-memory]`，记录 `retrieve: hits=… chars=…` / `write ok:` / `write skipped: reason=…` / `guard:`；非 DSH 平台通过 `AutoMemoryService` 的 `logger` 注入观察。
- **监控计数口径**（`get_memory_metrics` 返回的 `operation` 计数）：
  - `total_write_count` 共 **7 处**：`add_memory`、`adjust_memory`（success / failed_fallback_added 两个分支）、`boost_memory`、`forget_memory`、`dialog_write`（6 处工具调用路径）+ 自动记忆 `onWriteSuccess` 回调（1 处，v0.7.0 6-1 补）。
  - `total_search_count` 共 **3 处**：`search_memory`、`get_memory_context`（`contextBuilder.build` 调用前）、`dialog_retrieve`（`getContext` 调用前）；自动记忆 pre-step 检索路径不计入。
  - `total_migrate_count` 当前 **0 处**：DSH 侧无迁移触发入口，为预留不计数。
  - `migrate_triggered` 语义：`triggerMigrationAsync()` 入口被调用次数；`enable_auto_trigger=true` 下每次 `addMemory` 都可能计入（锁占用时走 `migrate_skipped`）；实际迁移数看 `migrate_migrated_count`。
  - `inspect_context_slices`、`get_memory_metrics`、`task_memory`、`persona` 不计入 write/search。
- **迁移级联范围**：级联仅作用于梯度记忆 L1→L2→L3；技能域保持单层 `migrateSkillUp`（sl1→sl2）；永久记忆无迁移。同步 `migrateUp()` 单步，异步 `triggerMigrationAsync()` 级联。**默认 `migration.enable_auto_trigger: true`**：写入 L1 达 `trigger_threshold` 时自动触发异步级联迁移；可通过配置显式关闭。**旧配置迁移**：磁盘旧配置（含旧版单字触发词）里显式写的 `enable_auto_trigger: false` 在加载时会被视为旧默认并迁为 `true`（不改磁盘文件，仅内存生效）；新配置的显式 `false` 保留（视为用户主动关闭）。
- **性能特征（已知）**：饱和查询（10k 条均含共同关键词）下检索 ~7ms；真实命中率下更低；写入/保存/加载保持线性。dedup key 缓存带来约 3.5KB/条内存成本，属预期。
- **结构冻结**：目录结构、公开导出、配置 schema、公共服务/Store 签名、DSH 工具集合（11 个）、环境变量表已冻结；后续只新增平级模块，不做已有目录搬家与导出改名（2.0.0 除外）。
- **未启用项**：小闹钟（阶段3）、人格/情感记忆正式实现（阶段3，仅预留 persona 段位）、向量库实现与向量召回接入（阶段3，仅预留接口位与配置）、上下文切片语义召回增强（阶段3）、工具合并精简（1.0.0 前）、npm 发布与宣传（本轮仅 GitHub Release）。

## 14. 人格/情感记忆（v0.7.0）

- **独立模块**：`src/persona/`（types / config / store / service / __tests__），与 `permanent-memory`（事件记忆与梯度迁移）分离，不参与记忆评分、权重衰减与迁移；`PermanentMemoryService.identity_config` 保留兼容，新人设优先使用 persona 模块，二者可共存。
- **多 profile 并存、显式切换**：不按"工作模式/陪伴模式"硬编码；由显式 `switch` / 代码指定 active profile；上下文有限时通过显式选择与 `max_persona_chars` 预算控制，不自动挤占项目信息。
- **不自动推断**：不自动推断用户情绪、不自动改变人格；无 active profile 或模块关闭时，Prompt 不输出【人格设定】段，行为与 v0.6.0 一致。
- **持久化**：独立文件 `<dataDir>/persona.json`（不混入 `permanent-memory.json`），跟随 `GMS_PERSIST`；原子写 + 加载清洗；加载失败禁用其自动保存并告警，不覆盖原文件。
- **Prompt 渲染**：`MemoryContextBuilder` 可选第三参数 `personaProvider`；来源优先级 `permanent.persona` > `personaProvider`；无内容自动省略；超 `max_persona_chars` 时按 边界→观点→表达→特质→名称 顺序裁剪。
- **自动记忆注入**：默认不附带人格段；`GMS_PERSONA_AUTO_INJECT=1/true` 时在 `<system-reminder>` 内、`<memory-context>` 之前附加人格段；带人格超 `max_inject_chars` 时回退为不带人格的注入文本。
- **开关**：`GMS_PERSONA=0/false/off` 关闭模块；`GMS_PERSONA_AUTO_INJECT` 控制自动注入附带人格段（默认关闭）。
- **工具**：新增 `persona`（action: get / set / switch / list / remove / disable），工具总数 11 → 12；已有 11 个工具不改名、不删除。
- **未做**：小闹钟（后续）、向量召回接入（后续，保持预留接口与默认 Noop）、上下文切片语义优化（后续）、工具合并精简（1.0.0 前）、npm 发布与宣传。

## 15. 本地模型与 LLM 增强部署（v0.8.0）

- **定位**：LLM 增强（写入判定 `judgeMemoryValue` / 迁移提纯 `purifyMemory` / 检索语义扩展 `expandQuery`）由外部模型提供，默认复用 `SemanticExtractor` 与本地 Ollama 配置（`GMS_SEMANTIC_*`）。核心库 `AutoMemoryConfig` 中相关字段默认 `false`（零依赖底线）；DSH 插件层默认开启（`GMS_LLM_MEMORY` 未设即开启，`0/false/off` 关闭总开关）。
- **超时与重试**：`SemanticExtractor` 首次请求因**超时或连接类错误**（AbortError、ECONNREFUSED、fetch failed）失败后自动重试一次，重试超时放大为 `timeout_ms * 3`；HTTP 错误、JSON 解析失败、模型字段格式异常**不重试**，直接走原有降级（judge 降级 `keep=true`、purify 返回 `null` 原文搬运、expand 无 features）。默认 `timeout_ms=6000` 不改；建议本地模型冷启动场景通过 `GMS_SEMANTIC_TIMEOUT_MS` 覆盖为 15000（DSH 层建议值）。
- **自动写入标签**：自动记忆写入前调用 `AutoMemoryService.extractWriteTags()`（依赖可选 `tagExtractor`，复用同一 `llmExtractor` 实例）提取 `entity_tags` / `category_tags` / `emotion_tags`；提取失败降级为空标签，不阻塞写入。DSH 层标签提取**复用 `GMS_LLM_SEARCH_EXPAND` 开关**（关掉它则标签提取也停，避免新增环境变量造成困惑）。写入成功日志含 `tags=entity:N/category:M/emotion:K`。
- **本地模型启动引导（核心库 API，与宿主解耦）**：`ensureLocalModel(options)`（`src/utils/local-model-bootstrap.ts`，从库入口导出）——仅当 `base_url` 指向**本地回环**（`127.0.0.1` / `localhost` / `::1` / `0.0.0.0`）且被显式调用（`enabled: true`）时动作：先 `GET {origin}/api/tags` 探测（默认 1000ms），已在运行则返回 `already_running` 不拉起；不通才 `spawn(executable, ['serve'], {detached, stdio:'ignore'})` 拉起并轮询就绪（默认 15000ms / 500ms 间隔）；失败返回 `launch_failed` / `start_timeout` 只记日志不抛错。局域网（192.168.x.x 等）与外网一律 `not_local`，不误启本机 Ollama。`prewarm` 预热默认关闭（保留配置位）。核心库本身无自动执行入口，由宿主在初始化记忆系统时调用。
- **DSH 集成与开关**：DSH 插件在 `apply()` 中当 LLM 记忆增强开启（`GMS_LLM_MEMORY` 未关闭）时调用一次 `ensureLocalModel`，结果打 `[gms] 本地模型引导: status=… elapsed=…ms`。`GMS_LOCAL_MODEL_BOOTSTRAP=0/false/off` 可单独关闭引导（不设时跟随 LLM 开关）；`GMS_OLLAMA_EXECUTABLE` 覆盖可执行文件（默认 `ollama`）。不新增 DSH 工具。
- **Ollama 常驻建议**：设系统/用户环境变量 `OLLAMA_KEEP_ALIVE=30m`（或 `-1`）避免模型闲置 5 分钟从显存卸载导致下次请求冷启动超时；也可关闭 Ollama，由启动引导在记忆系统启动时拉起（配合超时重试与 `GMS_SEMANTIC_TIMEOUT_MS=15000`，冷启动 ~5.4s 不会误触发降级）。
- **外部 API 模式现状**：`SemanticExtractorConfig` 目前**无 `api_key` 字段**，请求头仅带 `Content-Type`；若要使用外部 OpenAI 兼容服务需另开小改动支持 `api_key` 与对应环境变量（列入后续待办）。当前仅配置 `GMS_SEMANTIC_BASE_URL` 指向非回环地址时：LLM 请求可发出但不带鉴权，且本地引导会判 `not_local` 不拉起本地进程。
- **未来 UI 铺路**：模型地址/模型名/超时/LLM 增强开关/本地引导开关等均通过配置文件与环境变量表达、可序列化，不硬编码在代码逻辑中；将来提供 UI 界面修改记忆系统配置与阅读日志时可直接映射这些字段与 `[gms][llm-*]` 日志。

## 16. 质量加固与 v0.8.1 行为说明

> 2026-12-24 依据《代码质量与开源规范审查报告》（提交 `3ea9944`）新增的 Q1–Q7 修复说明。

- **Q1 纠正语义**：`MemoryCorrectionService` 按旧 `memory_id` 纠正/加固/遗忘时，会经迁移映射（`MigrationResult.mappings` / 内存 map）解析到迁移后的新条目，不再静默失败或只改旧条目（`getMemoryById(旧ID)` 仍按迁移契约返回 null，解析由 correction 层做）。遗忘改为独立状态 `suppressed`（新增可选字段 `GradientLayerItem.suppressed?: boolean`），检索（逐层检索与统一调度）直接不召回，不依赖权重阈值；更正后解除 suppressed。**注意**：`adjust_memory` 仍是"追加到原内容末尾"（与工具描述一致）；"纠正替代"走 `MemoryCorrectionService.correctMemory`（`updateMemoryContent` 直接替换正文），二者语义不同、文档分别说明。
- **Q2 硬容量与并发重入**：`GradientMigrationEngine.triggerMigrationAsync` 在迁移在途时不再直接丢弃新触发，改为记录 pending 并在当前任务结束后补发一轮（`pendingRetrigger`）；写入提交点若发现已超过 `max_count` 且未被锁占用则同步触发一次 `migrateUp()` 容量整理；`migrate_skipped` 指标仍按原语义统计（在途期间被排队的触发）。
- **Q3 技能域 purify 钩子**：`setDefaultPurifyHook` 同步传播到技能域 Service；`attachSkillStore` 时继承当前默认钩子。技能域自动迁移也走 LLM 提纯。
- **Q4 治理导入原子性 + 加载失败保护**：`importMemoryBundle` 先对 bundle 各段做深度结构校验（不通过即拒绝，不改任何数据），替换阶段失败则回滚到导入前内存快照；`ContextSliceStore` 新增 `disablePersistence()`，加载失败时由 DSH 插件调用以禁用切片持久化，避免内存空数据覆盖磁盘原文件。
- **Q5 测试/文档说真话**：`stage1-acceptance.test.ts` 等的固定"全部达标/MVP核心验收全部通过/主动编造率可控"文案已移除或改为覆盖范围说明（规则测试通过 ≠ 效果评测达标）。README 顶层导出清单已核对与 `src/index.ts` 实际导出一致。
- **Q6 提纯/防幻觉可信度边界**：`checkPurifiedByRules` 是**启发式后验**（事实抽取以数字/日期/百分比/数量词为主；新增内容判断用字符二元组覆盖），不是语义蕴含的强证明；失败即原文搬运是**保守降级**。不要把它宣传为"零编造/核心永久精准"的绝对保证。
- **Q7 注入来源可信度**：`isSystemReminder` 的文本前缀兜底保留，同时新增结构化可信来源检查 —— `source.kind === 'gms-memory-context'` 的消息会被当作注入消息跳过（切片记录与自动写入都不处理），不依赖文本前缀。DSH 会话会重发派生消息时也按此来源标记处理。

## 17. v0.8.1：外部 API 与 LLM 判定收口

> 依据 v0.8.1-plan 的 Q 项之后的 LLM 调优部分（Step 1–4）。

- **LLM 判定收口（三段式）**：自动写入判定优先级从高到低为——① LLM **有效**判 `keep=false` → 直接过滤（`reason = llm_filtered`，不走 `DialogWriter` 规则）；② LLM **有效**判 `keep=true` → **绕过 `trigger_keywords`**，仍执行 `exclude_keywords` 与 24h 去重；③ LLM 不可用/降级/冷却/未开启 → 走原有完整规则（`exclude_keywords` + `trigger_keywords` + 去重）。"有效"指拿到 LLM 真实判定结果（`judgeWriteValue` 返回 `effective: true`）；降级/冷却返回的 `keep=true` 不绕过触发词。过滤原因细分：`trigger_filtered`（未命中触发词）、`exclude_filtered`（命中排除词）、`llm_filtered`（LLM 判否）；原有 `filtered` 仍保留在联合类型中（向后兼容）。
- **外部 API**：`SemanticExtractorConfig` 新增可选 `api_key?` 与 `extra_headers?`；有 `api_key` 时请求头加 `Authorization: Bearer <key>`，`extra_headers` 合并（不覆盖由 `api_key` 生成的 Authorization）；`GMS_SEMANTIC_API_KEY` 环境变量可提供 key；**`api_key` 不写入日志**，未来 `serializeEffectiveConfig()` 需脱敏。无 key 时请求头与本地 Ollama 完全一致。外部 API（非回环 base_url）不触发本地模型引导。
- **提纯校验放宽**：`purifyMemory` 层把模型输出的压缩比上限放宽到 `1.0`（原规则值不变；不在 `checkPurifiedByRules` 内部改），保留最低压缩比、关键事实（`missing_facts`）、新增内容（二元组覆盖）等校验；丢失事实仍返回 `null` → 迁移降级原文搬运。
- **LLM 可观测**：`getMetrics().operations` 新增可选字段 `llm_calls` / `llm_fallbacks` 及按类别 `llm_write_judge_calls` / `llm_write_judge_fallbacks` / `llm_migrate_purify_calls` / `llm_migrate_purify_fallbacks` / `llm_search_expand_calls` / `llm_search_expand_fallbacks`（向后兼容扩展）。`gradient-memory.service.ts` 提供 `recordLlmMetric(kind, ok)` 记录。
- **自动记忆今日轻量统计**：`AutoMemoryService.getStats()` 返回 `{ date, writes_today, llm_filtered_today, rule_filtered_today }`，按本地日期跨天归零、仅内存保存；`get_memory_metrics` 输出附带 `auto_memory_stats` 字段。

## 18. v0.8.2：上下文切片语义增强与同源合并

- **语义特征注入（可选、默认关闭、失败降级）**：`ContextSliceService.setSemanticFeatureProvider(provider)` 由宿主注入（结构兼容 `SemanticExtractor.expandQuery` 返回值：core_keywords / synonyms / related_entities / degraded）；配置 `semantic_features_enabled?: boolean` 默认 false（DSH 侧复用 `GMS_LLM_MEMORY`，未新增环境变量）。`buildContextWindowAsync(sessionId, options)` 在 `buildContextWindow` 打分前异步取值，把语义词归一化后并入 query 指纹再算 jaccard；provider 抛错 / `degraded: true` / 空结果 → 回退字面指纹（与 v0.8.1 一致），不阻塞、不改变默认零依赖路径。同步 `buildContextWindow` 未被改动（仍是字面），可通过可选的 `options.extra_fingerprint` 接收由调用方计算好的语义词。不改 `recordMessage` 同步签名、不改切片存储格式。
- **保守同源合并（默认关闭）**：配置可选字段 `merge_similar_slices?: boolean`（默认 false）、`merge_similarity_threshold?: number`（默认 0.8）、`merge_time_gap_ms?: number`（默认取 `time_gap_threshold_ms`）。开启后，`buildContextWindow` 在 selectedHistory（closed 切片）中把指纹 jaccard ≥ 阈值且 `last_active_time` 差 ≤ 时间阈值的切片合并为一个逻辑窗口块（消息按 timestamp 合并排序），受 `max_window_chars` / `max_recall_slices` 约束不变。**不修改存储、不删除切片**；`stats.merged_slice_ids` 记录被合并的原切片 id；`included_slice_ids` 列出全部原 id。默认关闭时行为与 v0.8.1 完全一致。
- **`get_memory_metrics` 输出**：新增 `service_metrics: service.getMetrics()`（含 storage / operations / performance，其中 operations 含 v0.8.1 的 `llm_*` 指标）；保留既有 `metrics` / `usage` / `skill_usage` / `auto_memory_stats`。
- **明确不做（2026-12-25 拍板）**：原计划的 token 使用量采集（`inject_chars_total` / `inject_count` / `inject_skipped_count` / `injected_entries_total` / `cache_hit_estimate`）全部移除——真实缓存命中数据来自模型 provider 的 usage，核心库（与 DSH 解耦）拿不到；基于注入文本前缀相似度的启发式与真实 KV/prompt 缓存无关，会误导。后续可另行设计「拼进上下文的有哪些」。