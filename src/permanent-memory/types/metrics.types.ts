/**
 * 监控指标类型定义
 */

export interface LayerMetrics {
  count: number;
  capacity: number;
  usage_ratio: number;
}

export interface StorageMetrics {
  total_count: number;
  total_capacity: number;
  layers: Record<string, LayerMetrics>;
}

export interface OperationMetrics {
  // 写入
  add_normal: number;
  add_optimistic: number;
  add_dedup: number;
  add_fallback: number;
  add_filtered: number;
  // 更新
  update_success: number;
  update_failed: number;
  // 调整
  adjust_success: number;
  adjust_fallback: number;
  // 其他操作
  boost: number;
  merge: number;
  forget: number;
  // 检索（按域）
  search_general: number;
  search_skill: number;
  search_permanent: number;
  // 迁移
  migrate_triggered: number;
  migrate_skipped: number;
  migrate_migrated_count: number;
  migrate_evicted_count: number;
  // 合并增强
  merge_enhance_scanned: number;
  merge_enhance_merged: number;
  // 异常
  internal_error: number;
}

export interface PerformanceMetrics {
  search_p50_ms: number;
  search_p95_ms: number;
  search_sample_count: number;
  add_p50_ms: number;
  add_p95_ms: number;
  add_sample_count: number;
  migrate_p50_ms: number;
  migrate_p95_ms: number;
  migrate_sample_count: number;
  lock_hold_p50_ms: number;
  lock_hold_p95_ms: number;
  lock_hold_sample_count: number;
}

export interface MetricsSnapshot {
  storage: StorageMetrics;
  operations: OperationMetrics;
  performance: PerformanceMetrics;
}
