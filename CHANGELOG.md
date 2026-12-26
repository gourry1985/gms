# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]（v0.8.4，待发布）

零 LLM 路径可用性 + 本地 LLM 调用统一封装。**两处默认行为变更**：写入不再按触发词硬过滤，l1 匹配阈值下调。

### Changed
- **写入触发词从硬门槛改为打分**：`dialog_writer.trigger_mode` 默认 `'score'` —— 未命中 `trigger_keywords` 的内容不再被丢弃，仍然写入，但初始权重乘 `untriggered_weight_factor`（默认 0.7，70→49）；`exclude_keywords`（问候/情绪/无意义）仍为硬排除；设 `'gate'` 可回退为旧行为（未命中即 `trigger_filtered`）
- **写入时生成粗标签**：调用方或 LLM 未提供标签时，用内容切词结果填充 —— `category_tags` 直接填，`entity_tags` 填 `kw:` 前缀版（如 `kw:房子`），避免与永久记忆实体名相撞而触发 `conflict_filter` 过滤；显式传入的标签不覆盖
- **检索内部切词**：未提供语义 `features` 时，系统用 `query-tokenizer` 把查询切成多个 `core_keywords`（中文 2-gram + 停用短语剔除）；调用方传入 features 时优先，不覆盖
- **l1 `match_threshold` 0.3 → 0.15**：零 LLM 路径下 `entity_tags`/`category_tags` 长期由粗标签承担，三维加权实际只剩内容维度，0.3 等价于要求查询词半数以上字面命中。d01–d10 实测：召回覆盖 41.3%（0.30）→ 61.3%（0.20）→ 70.0%（0.15），gold 命中同步上升，误召回率同期由 32.8% 升至 45.5%（独立复算 52.1%）。`min_relevance_score` 未动

### Added
- `src/permanent-memory/service/query-tokenizer.ts`：`tokenizeQuery` / `buildCoarseTags`
- `src/permanent-memory/config/retrieval-synonyms.ts`：33 组名词属性近义组，仅在切词检索 0 命中时兜底重试（并入 `core_keywords` 会摊薄内容维度分母，实测反而降低召回）
- `dialog_writer.untriggered_weight_factor`、`addMemory({ weight_factor })`
- 测试 `nollm-retrieval.test.ts`（8 项：权重打折、exclude 硬排除、gate 回退、切词/粗标签、`kw:` 前缀与不覆盖显式标签、`conflict_filter` 与永久实体交互、内部切词召回、迁移低权重先迁出）
- `src/utils/local-llm-client.ts`：本地 LLM 调用统一出口（`openAiCompatibleChat` 固定 `reasoning_effort: 'none'`；`ollamaNativeChat` 固定 `think: false`；白名单字段 + `EmptyAnswerError` 空答案保护），`SemanticExtractor` 与 `local-model-bootstrap` 预热改走此出口
- 测试 `local-llm-client.test.ts`（6 项：两个接口正确字段、调用方不可覆盖、OpenAI/原生空答案保护、SemanticExtractor 走统一出口）

### Removed
- 移除 `SemanticExtractorConfig.enable_thinking` 配置项（取消“使用方开启思考”的路径）；思考关闭字段只由统一出口按接口写死：OpenAI 兼容 `/v1/chat/completions` → `reasoning_effort: 'none'`，原生 `/api/chat` → `think: false`

## [0.8.2] - 2026-12-25（未发布）

> 未发布，内容并见 0.8.4


上下文切片优化：语义特征注入（可选、默认关闭、失败降级）+ 保守同源合并（默认关闭）。本次不含 token 使用量采集（已移除，见下）。

### Added
- `ContextSliceService.setSemanticFeatureProvider(provider)` / `getSemanticFeatureProvider()`：可选注入语义特征提供者（结构兼容 `SemanticExtractor.expandQuery`）
- `ContextSliceService.buildContextWindowAsync(sessionId, options?)`：语义开启时把 expandQuery 的 core_keywords / synonyms / related_entities 并入 query 指纹；失败/degraded 回退字面
- `ContextSliceConfig` 可选字段（默认关闭）：`semantic_features_enabled?: boolean`、`merge_similar_slices?: boolean`、`merge_similarity_threshold?: number`（默认 0.8）、`merge_time_gap_ms?: number`（默认取 `time_gap_threshold_ms`）
- `BuildContextWindowOptions.extra_fingerprint?: string[]`：调用方可传入额外指纹词（由异步语义路径使用）
- `ContextWindowStats.merged_slice_ids?: string[]`：同源合并时记录被合并的原切片 id
- `get_memory_metrics` 输出新增 `service_metrics: service.getMetrics()`（含 storage / operations / performance 与 v0.8.1 的 `llm_*` 指标）
- 测试 `context-slice-v082.test.ts`（6 项：语义召回/关闭一致/provider 抛错降级/degraded 忽略/合并开启/合并默认关）

### Changed
- `buildContextWindow`：开启 `merge_similar_slices` 时，closed 切片 jaccard ≥ 阈值（默认 0.8）且 last_active_time 差 ≤ `time_gap_threshold_ms`（或 `merge_time_gap_ms`）合并为逻辑窗口块（消息按时间合并排序）；不删存储、不改存储格式；默认关闭时行为与 v0.8.1 完全一致
- DSH 插件：`semantic_features_enabled` 复用 `GMS_LLM_MEMORY`（不新增环境变量）；LLM 增强开启时把 `llmExtractor` 注入 `contextSliceService`
- README / docs/boundaries.md 第 18 节

### Removed（v0.8.2 计划调整）
- 原计划的 token 使用量采集（`inject_chars_total` / `inject_count` / `inject_skipped_count` / `injected_entries_total` / `cache_hit_estimate`）**不做**：真实缓存命中数据来自模型 provider usage（核心库拿不到）；前缀相似度启发式与真实 KV/prompt 缓存无关，会误导

## [0.8.1] - 2026-12-25

质量加固（Q1–Q7，来自《代码质量与开源规范审查报告》提交 `3ea9944`）+ 外部 API 支持 + LLM 判定收口。

### Fixed（质量加固 Q1–Q7）
- **Q1 纠正语义/遗忘**：迁移生成的新 ID 经内存映射 `recordMigrationMapping` / `resolveMemoryId` 供 `MemoryCorrectionService` 纠正/加固/遗忘旧 ID 时解析（`getMemoryById(旧ID)` 仍按契约返回 null）；遗忘改为独立状态 `GradientLayerItem.suppressed?: boolean`（检索不召回，不依赖权重阈值；迁移保留；纠正后解除）
- **Q2 硬容量/并发重入**：`triggerMigrationAsync` 在途时记录 `pendingRetrigger`，任务结束后补发；写入提交点超 `max_count` 且未锁定时同步 `migrateUp()` 容量整理
- **Q3 技能域 purify 继承**：`setDefaultPurifyHook` 传播到技能域 Service，`attachSkillStore` 继承当前默认钩子
- **Q4 治理原子性/切片保护**：`importMemoryBundle` 先深度校验各段，通过后才替换（失败回滚到内存快照）；`ContextSliceStore.disablePersistence()` 在加载失败时禁用持久化，避免覆盖坏文件
- **Q5 测试/文档说真话**：移除 `stage1-acceptance.test.ts` 的固定「全部达标 / MVP 核心验收全部通过 / 主动编造率可控」文案
- **Q6 提纯边界**：`docs/boundaries.md` 第 16 节说明 `checkPurifiedByRules` 是启发式后验，不是强语义保证
- **Q7 注入来源可信**：`isTrustedSystemMessage` 优先检查 `source.kind === 'gms-memory-context'`，文本前缀仅作兜底

### Added（v0.8.1 LLM 调优）
- 外部 LLM API：`SemanticExtractorConfig` 增可选 `api_key?` / `extra_headers?`；有 `api_key` 时请求头加 `Authorization: Bearer <key>`；环境变量 `GMS_SEMANTIC_API_KEY`
- LLM 可观测：`OperationMetrics` 增可选 `llm_calls` / `llm_fallbacks` 及 `llm_write_judge_*` / `llm_migrate_purify_*` / `llm_search_expand_*`；`GradientMemoryService.recordLlmMetric(kind, ok)`
- 自动记忆今日轻量统计：`AutoMemoryService.getStats()` → `{ date, writes_today, llm_filtered_today, rule_filtered_today }`；`get_memory_metrics` 输出附 `auto_memory_stats`

### Changed
- **LLM 判定收口（三段式）**：LLM 有效判 `keep=false` → `llm_filtered`；LLM 有效判 `keep=true` → 绕过 `trigger_keywords`（保留 `exclude_keywords` 与 24h 去重）；LLM 不可用/降级/冷却/未开启 → 走原完整规则。降级 `keep=true` 不绕过触发词
- 过滤原因细化：`WriteResult.reason` / `AutoMemoryWriteReason` 增 `trigger_filtered` / `exclude_filtered`（原 `filtered` 保留兼容）
- **提纯校验放宽**：`purifyMemory` 层对模型输出放宽压缩比上限到 1.0（保留事实/新增内容校验），丢事实仍降级原文
- `docs/boundaries.md` 第 17 节；README LLM 增强章节与环境变量表更新

## [0.8.0] - 2026-12-24

阶段3 第二项：LLM 参与类人记忆（写入判定 / 迁移提纯 / 检索扩展 / 本地模型引导）+ v0.6.0 遗留修复。

### Added
- `SemanticExtractor.judgeMemoryValue()`：写入前 LLM 判定是否有信息量；失败/超时降级为 `keep=true`
- `SemanticExtractor.purifyMemory()`：迁移时 LLM 提纯（`buildPurifySystemPrompt` + `parsePurifyOutput` + `checkPurifiedByRules`），校验失败返回 `null` 降级原文搬运
- `SemanticExtractor` 请求层重构：`_requestJsonOnce` / `_requestTextOnce` + `_withRetry`，首次超时/连接失败后重试一次（重试超时 ×3）；仅可重试错误重试（`AbortError` / `ECONNREFUSED` / `Failed to fetch`），HTTP/JSON 错误不重试
- `SemanticExtractor.expandQuery()` 降级时返回 `degraded: true`
- `PurifyHook` 类型放宽为可返回 Promise；`GradientMigrationEngine` 拆出 async 迁移路径供 `triggerMigrationAsync` 使用，同步 `migrateUp()` 遇到 async hook 时 warn 并降级原文
- `GradientMemoryService.setDefaultPurifyHook()` / `getDefaultPurifyHook()`：自动迁移与未显式传 purify 的调用回落到默认 hook
- `DialogRetrieverService.getContext()` 新增 `features` 参数；`MemorySchedulerService.search()` 透传 `features` 到 `gradientService.search`
- `AutoMemoryService` 新增 `judgeWriteValue()` / `expandQueryForRetrieval()` / `extractWriteTags()`（含 60s 冷却与降级）+ 可选 deps `valueJudge` / `queryExpander` / `tagExtractor`；`processUserMessage` 新增 `pre_write_judge` / `pre_retrieve_features` / `pre_tags` 参数（保持同步 API 不变）
- 自动写入前自动调用 `tagExtractor.extractTags` 补全标签；`DialogTurn` 增可选 `category_tags?` / `emotion_tags?`，`DialogWriterService` 透传
- 新增 `src/utils/config/llm-memory-env.ts`：`resolveLlmMemoryConfig` 解析 `GMS_LLM_MEMORY` / `GMS_LLM_WRITE_JUDGE` / `GMS_LLM_MIGRATE_PURIFY` / `GMS_LLM_SEARCH_EXPAND`（DSH 层默认开启，核心库默认关闭）
- 新增 `src/utils/local-model-bootstrap.ts`：`ensureLocalModel(options)` 核心库函数，仅本地回环 + LLM 开启时探测/拉起本机 Ollama（`GET {origin}/api/tags` → 已运行即返回 → 未运行才 `spawn(executable, ['serve'])` → 轮询就绪）；6 个状态枚举（`disabled` / `not_local` / `already_running` / `started` / `start_timeout` / `launch_failed`）；异常降级不阻塞启动
- 环境变量：`GMS_LLM_MEMORY`、`GMS_LLM_WRITE_JUDGE`、`GMS_LLM_MIGRATE_PURIFY`、`GMS_LLM_SEARCH_EXPAND`、`GMS_LOCAL_MODEL_BOOTSTRAP`、`GMS_OLLAMA_EXECUTABLE`
- 根入口新增导出：`ensureLocalModel` 及类型、`resolveLlmMemoryConfig` 及类型、`JudgeValueResult`、`PurifyMemoryResult`、`AutoMemoryValueJudge`、`AutoMemoryQueryExpander`、`AutoMemoryTagExtractor` 及结果类型
- 示例 `examples/llm-memory-demo.ts`；`docs/boundaries.md` 第 15 节「本地模型与 LLM 增强部署（v0.8.0）」

### Changed
- `migration.enable_auto_trigger` 默认值由 `false` 改为 `true`（v0.6.0 遗留修复 6-2）：写入 L1 达 `trigger_threshold` 时自动触发异步级联迁移（L1→L2→L3）；同步 `migrateUp()` 保持单步语义；字段名与语义不变，可通过配置显式关闭
- `loadConfig` 加载旧配置时过滤长度 ≤ 1 的触发词（v0.6.0 遗留修复 6-3，`dialog_writer.trigger_keywords` / `dialog_retriever.trigger_keywords` 共 6 个子数组），避免磁盘旧配置覆盖新默认导致的过度触发
- DSH 插件启动日志补充「LLM 记忆增强」状态；数据源可保存列表沿用 v0.7.0
- `README` 环境变量表新增 `GMS_LOCAL_MODEL_BOOTSTRAP` / `GMS_OLLAMA_EXECUTABLE`

### Fixed
- 自动记忆写入路径补计 `monitor.recordWrite()`（v0.6.0 遗留修复 6-1），`get_memory_metrics` 的 `total_write_count` 随自动写入增长
- 模型调用超时重试（冷启动 5.4s 压线 6000ms 默认超时导致的首请求降级）
- 自动写入实体/分类/情绪标签为空的问题（通过 `tagExtractor` 补全，失败降级为空数组不阻塞写入）
- `AutoMemoryService` 写入成功回调触发 `monitor.recordWrite()`；`get_memory_metrics` 的 operation 计数与自动写入口径一致

### Notes
- **本地模型超时口径**：`SemanticExtractorConfig.timeout_ms` 默认仍 6000ms（不改所有调用方默认）；DSH 侧通过 `GMS_SEMANTIC_TIMEOUT_MS` 覆盖，建议值 15000（冷启动足够）；单次超时后自动重试一次（重试超时 ×3）
- **自动写入标签的开关复用**：`tagExtractor` 复用 `GMS_LLM_SEARCH_EXPAND` 开关（不新增独立环境变量）；关闭后自动写入标签为空
- **本地模型引导继承主开关**：`GMS_LOCAL_MODEL_BOOTSTRAP` 未设置时跟随 `GMS_LLM_MEMORY`；设 `0/false/off` 可单独关闭
- **外部 API 模式现状**：`SemanticExtractorConfig` 目前无 `api_key` 字段、请求头仅 `Content-Type`；若需支持外部 API 需另开改动
- **未实现项**（v0.8.x 后续）：LLM `keep=true` 绕过 DialogWriter 触发词过滤、迁移提纯压缩比校验放宽（`checkPurifiedByRules` 常把模型输出判失败）、外部 API `api_key` 支持

## [0.7.0] - 2026-12-23
（保持原内容不动）