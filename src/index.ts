/**
 * GMS 库入口（给 npm 使用者 / 后续扩展用）
 * DSH 插件入口仍然是 src/dsh-plugin.ts，由 cordis.patch.yml 加载 lib/dsh-plugin.js
 */
export * from './permanent-memory/index.js';
export type * from './context-slice/context-slice.types.js';
export { ContextSliceStore } from './context-slice/context-slice.store.js';
export { ContextSliceService } from './context-slice/context-slice.service.js';
export { DEFAULT_CONTEXT_SLICE_CONFIG } from './context-slice/context-slice.default.js';
export { formatSessionTranscript } from './context-slice/context-slice.formatter.js';

export { MemoryContextBuilder } from './permanent-memory/service/memory-context.builder.js';
export type {
  PermanentContextProvider,
  GlobalMemoryContextInput,
  GlobalMemoryContextResult,
} from './permanent-memory/service/memory-context.builder.js';

export { MemoryGovernanceService } from './permanent-memory/service/memory-governance.service.js';
export type {
  MemoryBundle,
  MemoryGovernanceDeps,
  ImportMemoryBundleResult,
  ImportMemoryBundleOptions,
  ClearMemoryOptions,
  ClearMemoryResult,
} from './permanent-memory/service/memory-governance.service.js';

export { DEFAULT_SKILL_CONFIG } from './permanent-memory/config/skill-memory.default.js';

export { TaskMemoryStore } from './permanent-memory/store/task-memory.store.js';
export { TaskMemoryService } from './permanent-memory/service/task-memory.service.js';
export { DEFAULT_TASK_MEMORY_CONFIG } from './permanent-memory/config/task-memory.default.js';
export type * from './permanent-memory/types/task-memory.types.js';

export { resolveSemanticExtractorConfig } from './utils/config/semantic-env.js';
export type { ResolvedSemanticConfig } from './utils/config/semantic-env.js';
export { SemanticEnhancer } from './permanent-memory/service/semantic-enhance.helper.js';
export type { SemanticEnhancerOptions } from './permanent-memory/service/semantic-enhance.helper.js';

export type * from './permanent-memory/types/vector-search.types.js';
export { NoopVectorIndexAdapter } from './permanent-memory/service/vector-index.noop.js';
export type { PermanentPersonaContext } from './permanent-memory/service/memory-context.builder.js';
