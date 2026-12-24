/**
 * GMS 库入口（给 npm 使用者 / 后续扩展用）
 * DSH 插件入口仍然是 src/dsh-plugin.ts，由 cordis.patch.yml 加载 lib/dsh-plugin.js
 */
export * from './permanent-memory/index.js';
export * from './task-memory/index.js';
export * from './auto-memory/index.js';
export * from './persona/index.js';

// ===== 跨域编排与治理（依赖 permanent-memory + context-slice） =====
export { MemoryContextBuilder } from './permanent-memory/service/memory-context.builder.js';
export type {
  PermanentContextProvider,
  PermanentPersonaContext,
  PersonaContextProvider,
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

// ===== 短期上下文切片 =====
export type * from './context-slice/context-slice.types.js';
export { ContextSliceStore } from './context-slice/context-slice.store.js';
export { ContextSliceService } from './context-slice/context-slice.service.js';
export { DEFAULT_CONTEXT_SLICE_CONFIG } from './context-slice/context-slice.default.js';
export { formatSessionTranscript } from './context-slice/context-slice.formatter.js';
export { validateContextSliceConfig } from './context-slice/validate-context-slice-config.js';
export { attachContextSliceToDsh } from './context-slice/context-slice.dsh-adapter.js';
export type {
  DshContextAdapterOptions,
  DshContextAdapterHandle,
} from './context-slice/context-slice.dsh-adapter.js';

// ===== 语义提取（可选增强，跨 utils） =====
export { SemanticExtractor } from './utils/semantic-extractor.js';
export type {
  ExtractTagsResult,
  ExpandQueryResult,
  FullExtractResult,
  SemanticExtractorConfig,
  JudgeValueResult,
  PurifyMemoryResult,
} from './utils/semantic-extractor.js';
export { DEFAULT_SEMANTIC_CONFIG } from './utils/config/semantic-extractor.default.js';
export { resolveSemanticExtractorConfig } from './utils/config/semantic-env.js';
export type { ResolvedSemanticConfig } from './utils/config/semantic-env.js';
export { SemanticEnhancer } from './permanent-memory/service/semantic-enhance.helper.js';
export type { SemanticEnhancerOptions } from './permanent-memory/service/semantic-enhance.helper.js';
export type { ResolvedLlmMemoryConfig } from './utils/config/llm-memory-env.js';
export { resolveLlmMemoryConfig } from './utils/config/llm-memory-env.js';

// ===== 本地模型启动引导（v0.8.0，核心库能力，与宿主解耦） =====
export { ensureLocalModel } from './utils/local-model-bootstrap.js';
export type {
  LocalModelBootstrapOptions,
  LocalModelBootstrapResult,
  LocalModelBootstrapStatus,
} from './utils/local-model-bootstrap.js';
