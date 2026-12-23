# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

v0.6.0 遗留修复（待 v0.8.0 发布时合并进对应版本条目）。

### Changed
- `migration.enable_auto_trigger` 默认值由 `false` 改为 `true`：写入 L1 达 `trigger_threshold` 时自动触发异步级联迁移（L1→L2→L3）；同步 `migrateUp()` 保持单步语义；字段名与语义不变，可通过配置显式关闭
- 修复：`loadConfig` 加载旧配置时自动过滤长度 ≤ 1 的触发词（`dialog_writer.trigger_keywords` / `dialog_retriever.trigger_keywords` 共 6 个子数组），避免磁盘旧配置覆盖新默认导致的过度触发

### Fixed
- 自动记忆写入路径补计 `monitor.recordWrite()`，`get_memory_metrics` 的 `total_write_count` 随自动写入增长
- 旧磁盘配置里显式 `migration.enable_auto_trigger: false` 覆盖 v0.7.0 新默认 `true` 的问题：加载配置时若检测到旧版单字触发词，把 `enable_auto_trigger: false` 视为旧默认迁为 `true`（仅内存生效、不改磁盘文件）；新配置的显式 `false` 保留为「用户主动关闭」。

## [0.7.0] - 2026-12-23

阶段3 第一项：人格/情感记忆独立模块。

### Added
- 新增独立模块 `src/persona/`：`PersonaStore`、`PersonaService`、`DEFAULT_PERSONA_CONFIG`、`resolvePersonaEnvConfig`、`PersonaProfile` / `PersonaContext` / `PersonaConfig` 等类型
- 多套人格 profile 并存与显式切换（`setPersona` / `switchPersona` / `removePersona` / `disablePersona`）；不按工作/陪伴模式硬编码
- 独立持久化 `<dataDir>/persona.json`（原子写 + 加载清洗）；加载失败禁用其自动保存并告警
- `MemoryContextBuilder` 可选第三参数 `personaProvider`（`PersonaContextProvider` 接口）；有 active persona 时输出【人格设定】段，无内容自动省略；`permanent.persona` 优先于 provider
- `AutoMemoryService` 新增可选 `personaProvider` 与 `persona_auto_inject`；开启时人格段放在 `<system-reminder>` 内、`<memory-context>` 之前；带人格超 `max_inject_chars` 回退为不带人格的注入文本
- DSH 新增第 12 个工具 `persona`（action: get / set / switch / list / remove / disable）；`get_memory_context` 自动包含人格设定段（如有）
- 环境变量：`GMS_PERSONA`、`GMS_PERSONA_AUTO_INJECT`
- 示例 `examples/persona-demo.ts`；根入口导出 persona 模块与 `PersonaContextProvider`
- 公开类型 `OperationMetrics.add_filtered`（v0.6.0 期间向后兼容扩展，随本版记录）

### Changed
- DSH 插件启动日志补充人格记忆状态；数据源可保存列表包含「人格记忆」
- 文档明确模块分工：`permanent-memory` 主体为事件记忆与梯度迁移；人格/情感、技能经验等不可遗忘锚点由独立模块承担
- 结构冻结口径明确：已有 11 个工具不改名/不删除；新增工具与平级模块允许

### Fixed
- 自动记忆人格注入测试以较小 `max_inject_chars` 覆盖「带人格超限回退为不带人格注入」路径


## [0.6.0] - 2026-12-22

灰度公测版：类人记忆第一次正式上线自用测试（自动写入 + 自动检索注入）+ 检索性能优化 + 文件结构冻结。

### Added
- 新增 `src/auto-memory/` 自动记忆模块：`AutoMemoryService`、`wrapMemoryContext`、`DEFAULT_AUTO_MEMORY_CONFIG`、`resolveAutoMemoryConfig`，对 user 消息执行「先检索 → 注入 → 再写入」，全程输出 `[gms][auto-memory]` 日志
- DSH `agent/pre-step` 接入自动记忆：默认开启；命中记忆时以 `<system-reminder><memory-context>` 注入到当前 user 消息之前；无命中不注入；注入消息被护栏跳过切片记录与自动写入；与历史截断替换（默认关闭）解耦
- 自动记忆开关：`GMS_AUTO_MEMORY`（总开关）、`GMS_AUTO_MEMORY_WRITE`、`GMS_AUTO_MEMORY_RETRIEVE`、`GMS_AUTO_MEMORY_MAX_INJECT_CHARS`
- `DialogRetrieverService.getContext` 新增 `force` 选项（跳过触发词，供自动检索直接检索；无命中返回空文本）
- `GradientLayerStore` 新增条目级小写内容/标签缓存与 dedup key 缓存，新增 `getDedupKey`；`searchByDimensions` 新增 `skip_sort` 选项
- 跨层检索：空层快速跳过、内层跳过按 score 排序、TopK 选择替代全排序后截断
- `scripts/bench-baseline.ts` 参数化（`--sizes=1000,5000,10000`），新增加载与内存指标，静默业务 debug 输出
- 新增平级模块 `src/task-memory/`（从 `src/permanent-memory/` 迁出，公开导出名不变）
- 本地文档：`docs/structure-freeze.md`（结构冻结清单）

### Changed
- `dialog_writer.trigger_keywords.fact` 默认值去掉单字 `是`、`在`，保留短语（避免自动记忆默认开启后过度写入）
- DSH 插件启动日志补充自动记忆状态与开关；注册工具仍为 11 个
- 目录结构冻结：后续只新增平级模块，不做已有目录搬家与导出改名（2.0.0 除外）

### Fixed
- 自动记忆先检索后写入，避免当前消息自己命中自己
- 注入消息 `<system-reminder>` / `<system-` 前缀护栏，避免二次切片记录与重复写入
- `read-context-slices.ts` 与基准脚本补齐 `/// <reference types="node" />`，修复 scripts 目录类型解析

### Performance
- 10k 条饱和查询检索 avg：17.18ms → 7.07ms（约 -59%）；5k：9.09ms → 4.20ms；1k：1.85ms → 0.71ms
- 写入/保存/加载保持线性且量级可接受，不引入外部依赖

## [0.5.0] - 2026-12-21

阶段1收尾版本：全链路基础功能打通 + 接口预留 + 基线。

### Added
- DSH 新增 4 个工具：`dialog_write`、`dialog_retrieve`、`get_memory_metrics`、`task_memory`（工具总数 7 → 11）
- 任务级过程记忆隔离：`TaskMemoryStore` / `TaskMemoryService` / `DEFAULT_TASK_MEMORY_CONFIG`，纯内存临时工作台，任务结束销毁，不落盘、不进入长期技能记忆
- `SemanticExtractor` 可选接入 DSH：`GMS_SEMANTIC_EXTRACT=1/true` 开启，支持 `GMS_SEMANTIC_BASE_URL` / `GMS_SEMANTIC_MODEL` / `GMS_SEMANTIC_TIMEOUT_MS` 覆盖；新增 `SemanticEnhancer` 包装器，降级后 60s 冷却，默认关闭
- 向量召回接口预留：`VectorIndexAdapter` 接口、`NoopVectorIndexAdapter` 默认实现、`GradientMemoryConfig.vector_search` 配置（默认 `enabled: false`）；`searchAcrossLayers` 标注阶段3 接入位
- 人格/情感记忆结构预留：`PermanentContextProvider` 返回可选 `persona`；`MemoryContextBuilder` 在永久基底后预留【人格设定】段，无 persona 时自动省略
- 公共导出补齐：`DialogWriterService`、`DialogRetrieverService`、`MonitorService`、`MemoryMetrics`、`MemorySaveCoordinator`、`MemoryAuditLogger`、`GradientLayerStore`、`validateLayerConfig`、`NoopVectorIndexAdapter`、`attachContextSliceToDsh`、`validateContextSliceConfig`、`SemanticExtractor` 等
- 新增基线脚本 `scripts/bench-baseline.ts`（只测量当前状态，不做优化）

### Changed
- `MemoryContextBuilder` 支持可选人格设定段（当前默认不输出，行为兼容）
- DSH 插件日志补充持久化/语义增强状态与工具数量

### Fixed
- 补齐 `src/permanent-memory/index.ts` 与 `src/index.ts` 的聚合导出，避免外部按需导入缺失


## [0.4.0] - 2026-12-20

多域记忆闭环与 DSH 持久化集成版本。

### Added
- 跨域按 ID 操作：`getMemoryById` / `updateMemory` / `adjustMemory` / `boostMemory` / `boostMemoryWeight` / `resetMemoryWeight` / `forgetMemory` 等自动在通用域与技能域查找，无需传 domain
- DSH 插件完整接线：永久记忆、梯度通用+技能域、调度、置信度、修正、监控初始化；新增第 7 个工具 `get_memory_context`
- DSH 持久化闭环：默认数据目录 `~/.dsh/gms-data`（`GMS_DATA_DIR` 覆盖、`GMS_PERSIST=0/false/off` 关闭）；启动加载、写入后 debounce 原子保存、退出 flush
- `MemorySaveCoordinator` 串行保存队列：保存进行中 `schedule` / `flush` 不丢 pending；新增并发测试 4 项（总计 9 项）
- `loadSafe` 加载安全封装：加载失败的数据源禁用自动保存并告警，避免空数据覆盖原文件；新增 `load-safe.test.ts` 3 项
- `data-dir` 目录解析与 4 项测试（默认 / 环境变量覆盖 / 关闭持久化 / 空白回退）
- `MemoryContextBuilder` 扩展 `include_all_domains`：聚合永久基底 + 通用域 + 技能域，分段输出；新增 `memory-context-builder.test.ts` 6 项
- 上下文切片安全替换：原地截断 `decision.messages`，tool 链保护、未超预算安全跳过；`GMS_ENABLE_CONTEXT_REPLACE=1` 可开启（默认关闭）；新增 `context-slice-replace-safety.test.ts` 5 项
- 文件级治理 API `MemoryGovernanceService`：记忆包导出/导入（支持备份）、清空记忆（需 `confirm: true`）；新增 `memory-governance.test.ts` 5 项
- Store 补 `replaceLayerData` / `replaceData` / `replaceAllSlices`
- 示例 `examples/multi-domain-persistence.ts`；根入口导出 `MemoryContextBuilder`、`MemoryGovernanceService`、`DEFAULT_SKILL_CONFIG` 等

### Changed
- DSH 注册工具从 6 个增加到 7 个（新增 `get_memory_context`）
- 上下文切片 `enable_replace` 语义调整为“原地截断”，不再重建 decision 与消息对象
- `docs/boundaries.md` 新增第 10 节：持久化、治理与跨域边界

### Fixed
- 保存协调器在保存进行中再次 `schedule`/`flush` 时丢 pending 的问题
- 加载失败后空 store 可能覆盖损坏原文件的问题
- 技能域记忆按 ID 操作返回 `id_not_found` 的问题
- 上下文切片替换重建 decision 对象触发 `Cannot read properties of undefined (reading 'kind')` 的问题

## [0.3.0] - 2026-12-19

短期上下文切片引擎版本。

### Added
- 新增独立模块 `src/context-slice/`：类型、默认配置、配置校验、内存 Store、切片服务、指纹/相似度工具、会话转录格式化器、DSH 适配器
- 自动切分与延续判定：显式信号（`force_new_slice` / `slice_id`）、话题切换词、轮数/字符数上限、时间跨度阈值（默认 4h，超时保守新开并记录 `prev_slice_id`）、相似度阈值（默认 0.1）
- 上下文窗口生成 `buildContextWindow`：必选当前活跃切片，按需召回相关历史切片，严格受 `max_window_chars` 限制，超限优先保留最近消息
- 只读诊断 `getSessionSnapshot` 与 DSH 工具 `inspect_context_slices`：查看切片列表、消息预览、窗口结果、`persist_enabled` / `persist_dir`
- 清理能力 `cleanup`：TTL 过期移除、单会话活跃切片 LRU 关闭、全局切片池上限淘汰
- 可选按会话原子落盘：`persist_enabled` 默认关闭，`persist_dir` 默认 `./data/context-slices`；临时文件 + rename 原子写、写队列串行化、加载清洗
- 本地可读工具 `scripts/read-context-slices.ts`：把会话切片 JSON 渲染为按切片分组的对话记录
- 示例 `examples/context-slice-demo.ts`
- 包根入口导出 `ContextSliceStore`、`ContextSliceService`、`formatSessionTranscript`、`DEFAULT_CONTEXT_SLICE_CONFIG` 及上下文切片类型
- DSH 插件注册第 6 个工具 `inspect_context_slices`；`agent/pre-step` 适配默认 `enable_replace: false`（只记录切片，不替换发给模型的消息）

### Changed
- 移除旧占位文件 `extensions/topic-context.*` 及 `extension.types.ts` 中的 `TopicContext`
- `docs/v0.3.0-plan.md` 记录 DSH 0.3.0-rc.3 `agent/pre-step` 钩子验证结论与实际落地情况
- `docs/boundaries.md` 新增上下文切片边界说明

### Fixed
- 中文短句相似度阈值默认值过高导致同话题被过度切分，默认调整为 0.1

## [0.2.0] - 2026-12-18

契约稳定与生产化底座版本。

### Added
- 迁移结果新增 `mappings`（old_id → new_id、前后内容与权重、是否提纯），`migrated_ids` 返回目标层实际生效的新 ID
- 完整记忆变更审计日志：add / update / adjust / fallback_add / dedup_refresh / conflict_demote / boost_weight / reset_weight / update_content / set_weight / merge / boost / migrate / evict / remove / forget，受 `audit_log.enable` 控制，默认关闭
- 独立配置校验模块 `validate-layer-config.ts`：layer_id 唯一、唯一顶/底层、阈值范围与顺序、三维权重和为 1、提纯压缩比、上下层互指、无环与全层可达、跨层 `sort_priority` / `match_dedup_enable` 一致性
- 梯度/永久 Store 持久化原子写（临时文件 + rename）+ 进程内串行写队列；加载时顶层结构校验、无效条目清洗、重复 ID 保留首次出现、权重截断
- 新增 `examples/full-lifecycle.ts` 端到端示例
- 包入口补导出 `MemorySchedulerService`、`ConfidenceAdapterService`、`MemoryCorrectionService` 及相关类型
- `docs/boundaries.md` 新增「独立记忆、迁移与日志溯源」与「持久化可靠性与规模边界」章节

### Changed
- 移除 `GradientMemoryStore` 的 L1/L2 过渡方法（`getL1List`、`getL2List`、`addL1Item` 等）
- `MonitorService` 改为按配置动态输出各层指标（`storage.layers`）
- `MemorySchedulerService` 彻底动态化：`source` 为 `'permanent'` 或 layer_id、按各层 `fidelity_level` 排序、`breakdown` 动态键
- `GradientMemoryService` 拆分：检索辅助（`gradient-search.helper.ts`）、合并增强引擎（`gradient-merge-enhance.engine.ts`）、迁移引擎（`gradient-migration.engine.ts`）
- 迁移锁移交迁移引擎，合并增强引擎通过 `isMigrationLocked()` 读取

### Fixed
- 三层配置下 L3 条目不再被错标或丢弃
- 并发 `saveData` / `saveToFile` 不再交错写坏文件

## [0.1.0] - 2026-12-17

首个早期预览版本。

### Added
- 配置驱动的多层级梯度记忆（默认 L1 / L2 / L3 三层）：容量、迁移阈值、保真等级、权重衰减、提纯规则均通过 `layers` 配置定义
- 永久记忆（`PermanentMemoryStore` / `PermanentMemoryService`）与梯度记忆统一检索调度（`MemorySchedulerService`）
- 三维度加权检索（内容 / 实体 / 分类）、同源去重、保真等级与权重排序
- 梯度迁移（`migrateUp`）、提纯钩子（`purify`）、顶层超容淘汰
- 记忆修正服务（修正 / 加固 / 遗忘）与置信度适配话术
- 对话自动写入（`DialogWriterService`）与对话自动检索（`DialogRetrieverService`）
- 技能记忆域独立存储与域路由（`general` / `skill`）
- 语义特征提取工具（`SemanticExtractor`），基于本地 Ollama，不可用时自动降级
- 监控指标（`MemoryMetrics` / `MonitorService`）与容量快照（`getUsage`）
- DSH 插件入口（`src/dsh-plugin.ts` + `cordis.patch.yml`）
- 最小可运行示例 `examples/basic-usage.ts`
- 设计边界文档 `docs/boundaries.md`

### Changed
- 记忆层级由硬编码 L1/L2 重构为配置驱动，移除 `l1_max_count` / `l2_max_count` 等扁平字段与 `getL1List` / `getL2List` 过渡方法
- `GradientLayerItem` 的 `emotion_tag` 统一为 `emotion_tags: string[]`，`fidelity_level` 由层级配置统一管理
- 测试套件对齐新配置接口，语义提取器测试改为本地 mock 服务，不依赖外部模型

### Known Limitations
- 目录结构与公开 API 仍可能调整，属于早期预览版本
- 尚未发布至 npm registry，目前通过源码 / 本地构建使用