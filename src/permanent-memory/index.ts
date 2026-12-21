// permanent-memory 模块聚合导出
// 只导出公开 API；内部引擎/helper（gradient-migration.engine、gradient-merge-enhance.engine、
// gradient-search.helper、load-safe）不导出，由 Service 内部使用。

// ===== 类型导出 =====
export type * from './types/permanent-memory.types.js';
export type * from './types/gradient-layer.types.js';
export type * from './types/gradient-memory.types.js';
export type * from './types/memory-scheduler.types.js';
export type * from './types/confidence-adapter.types.js';
export type * from './types/memory-correction.types.js';
export type * from './types/dialog-writer.types.js';
export type * from './types/dialog-retriever.types.js';
export type * from './types/metrics.types.js';
export type * from './types/vector-search.types.js';
export type * from './types/task-memory.types.js';

// ===== 永久记忆 =====
export { PermanentMemoryStore } from './store/permanent-memory.store.js';
export { PermanentMemoryService } from './service/permanent-memory.service.js';
export {
  DEFAULT_PERMANENT_MEMORY,
  DEFAULT_MODULE_CONFIG,
} from './config/permanent-memory.default.js';

// ===== 梯度记忆 =====
export { GradientLayerStore } from './store/gradient-layer.store.js';
export { GradientMemoryStore } from './store/gradient-memory.store.js';
export { GradientMemoryService } from './service/gradient-memory.service.js';
export {
  DEFAULT_GRADIENT_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_DATA_PATH,
} from './config/gradient-memory.default.js';
export { validateLayerConfig } from './config/validate-layer-config.js';

// ===== 调度 / 置信度 / 修正 =====
export { MemorySchedulerService } from './service/memory-scheduler.service.js';
export { ConfidenceAdapterService } from './service/confidence-adapter.service.js';
export { MemoryCorrectionService } from './service/memory-correction.service.js';

// ===== 对话写入 / 对话检索 / 监控 =====
export { DialogWriterService } from './service/dialog-writer.service.js';
export { DialogRetrieverService } from './service/dialog-retriever.service.js';
export { MonitorService } from './service/monitor.service.js';
export type { MonitorMetrics, MonitorLayerMetrics } from './service/monitor.service.js';
export { MemoryMetrics } from './service/memory-metrics.js';

// ===== 持久化辅助与审计 =====
export { MemorySaveCoordinator } from './service/save-coordinator.js';
export type { SaveTask } from './service/save-coordinator.js';
export { MemoryAuditLogger } from './service/audit-logger.js';

// ===== 任务级过程记忆 =====
export { TaskMemoryStore } from './store/task-memory.store.js';
export { TaskMemoryService } from './service/task-memory.service.js';
export { DEFAULT_TASK_MEMORY_CONFIG } from './config/task-memory.default.js';

// ===== 向量召回预留（默认 Noop） =====
export { NoopVectorIndexAdapter } from './service/vector-index.noop.js';

// ===== 技能域默认配置 =====
export { DEFAULT_SKILL_CONFIG } from './config/skill-memory.default.js';
