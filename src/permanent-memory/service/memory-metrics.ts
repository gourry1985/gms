import type {
  MetricsSnapshot,
  OperationMetrics,
  PerformanceMetrics,
  StorageMetrics,
} from '../types/metrics.types.js';

/**
 * 内存监控指标收集器
 * - 操作类：调用方 inc() 累加
 * - 性能类：滑动窗口记录最近 100 次采样，计算 P50 / P95
 * - 存储类：由外部传入快照（从各域 getUsage 汇总）
 */
export class MemoryMetrics {
  private operations: OperationMetrics = this.freshOperations();
  private searchDurations: number[] = [];
  private addDurations: number[] = [];
  private migrateDurations: number[] = [];
  private lockHoldDurations: number[] = [];
  private readonly windowSize = 100;

  private freshOperations(): OperationMetrics {
    return {
      add_normal: 0,
      add_optimistic: 0,
      add_dedup: 0,
      add_fallback: 0,
      add_filtered: 0,
      update_success: 0,
      update_failed: 0,
      adjust_success: 0,
      adjust_fallback: 0,
      boost: 0,
      merge: 0,
      forget: 0,
      search_general: 0,
      search_skill: 0,
      search_permanent: 0,
      migrate_triggered: 0,
      migrate_skipped: 0,
      migrate_migrated_count: 0,
      migrate_evicted_count: 0,
      merge_enhance_scanned: 0,
      merge_enhance_merged: 0,
      internal_error: 0,
      // v0.8.1：LLM 调用/降级计数
      llm_calls: 0,
      llm_fallbacks: 0,
      llm_write_judge_calls: 0,
      llm_write_judge_fallbacks: 0,
      llm_migrate_purify_calls: 0,
      llm_migrate_purify_fallbacks: 0,
      llm_search_expand_calls: 0,
      llm_search_expand_fallbacks: 0,
    };
  }

  private push(arr: number[], value: number): void {
    arr.push(value);
    if (arr.length > this.windowSize) arr.shift();
  }

  private percentile(arr: number[], p: number): number {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.max(0, idx)]!;
  }

  inc(key: keyof OperationMetrics, delta = 1): void {
    this.operations[key] += delta;
  }

  recordSearch(ms: number): void {
    this.push(this.searchDurations, ms);
  }
  recordAdd(ms: number): void {
    this.push(this.addDurations, ms);
  }
  recordMigrate(ms: number): void {
    this.push(this.migrateDurations, ms);
  }
  recordLockHold(ms: number): void {
    this.push(this.lockHoldDurations, ms);
  }

  getPerformance(): PerformanceMetrics {
    return {
      search_p50_ms: this.percentile(this.searchDurations, 50),
      search_p95_ms: this.percentile(this.searchDurations, 95),
      search_sample_count: this.searchDurations.length,
      add_p50_ms: this.percentile(this.addDurations, 50),
      add_p95_ms: this.percentile(this.addDurations, 95),
      add_sample_count: this.addDurations.length,
      migrate_p50_ms: this.percentile(this.migrateDurations, 50),
      migrate_p95_ms: this.percentile(this.migrateDurations, 95),
      migrate_sample_count: this.migrateDurations.length,
      lock_hold_p50_ms: this.percentile(this.lockHoldDurations, 50),
      lock_hold_p95_ms: this.percentile(this.lockHoldDurations, 95),
      lock_hold_sample_count: this.lockHoldDurations.length,
    };
  }

  getSnapshot(storage: StorageMetrics): MetricsSnapshot {
    return {
      storage,
      operations: { ...this.operations },
      performance: this.getPerformance(),
    };
  }

  reset(): void {
    this.operations = this.freshOperations();
    this.searchDurations = [];
    this.addDurations = [];
    this.migrateDurations = [];
    this.lockHoldDurations = [];
  }
}
