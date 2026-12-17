# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本](https://semver.org/lang/zh-CN/)。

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