import type { ContextSliceConfig } from './context-slice.types.js';

/**
 * 上下文切片默认配置
 * 原则：单切片远小于模型上下文窗口；超时后默认保守新开切片；只替换不追加
 */
export const DEFAULT_CONTEXT_SLICE_CONFIG: ContextSliceConfig = {
  max_slice_turns: 20,
  max_slice_chars: 4000,
  max_active_slices: 10,
  max_total_slices: 50,
  slice_ttl_ms: 24 * 60 * 60 * 1000, // 24 小时
  time_gap_threshold_ms: 4 * 60 * 60 * 1000, // 4 小时
  switch_keywords: ['换个话题', '另外问一下', '另外问下', '说回刚才', '说回之前', '换个问题'],
  similarity_threshold: 0.1,
  max_recall_slices: 2,
  max_window_chars: 8000,
  eviction_policy: 'ttl+lru',
  integration_mode: 'replace',
  persist_enabled: false,
  persist_dir: './data/context-slices',
  // v0.8.2：可选能力默认关闭（保持零依赖默认行为与 v0.8.1 一致）
  semantic_features_enabled: false,
  merge_similar_slices: false,
  merge_similarity_threshold: 0.8,
};
