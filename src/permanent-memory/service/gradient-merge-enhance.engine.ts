import type { MergeEnhanceResult, MergeMemoryResult } from '../types/gradient-memory.types.js';
import type { GradientLayerItem } from '../types/gradient-layer.types.js';
import type { GradientMemoryStore } from '../store/gradient-memory.store.js';
import type { GradientLayerStore } from '../store/gradient-layer.store.js';

/** 合并增强引擎会触发的指标键 */
export type MergeEnhanceMetricKey =
  'merge_enhance_scanned' | 'merge_enhance_merged' | 'internal_error';

export interface MergeEnhanceDeps {
  store: GradientMemoryStore;
  isMigrationLocked: () => boolean;
  getBottomStore: () => GradientLayerStore;
  getMemoryById: (memoryId: string) => GradientLayerItem | null;
  mergeMemories: (idA: string, idB: string) => MergeMemoryResult;
  calculateSimilarity: (a: string, b: string) => number;
  incMetric: (key: MergeEnhanceMetricKey, value?: number) => void;
}

const DEFAULT_ENHANCE = {
  enable: false,
  scan_interval_ms: 300000,
  low_weight_threshold: 30,
  similarity_threshold: 0.8,
  max_batch: 10,
  candidate_top_n: 5,
};

/**
 * 异步合并增强引擎
 * 负责低权重同源记忆扫描与合并，以及受配置控制的定时调度
 */
export class MergeEnhanceEngine {
  private timer: ReturnType<typeof setInterval> | null = null;
  private deps: MergeEnhanceDeps;

  constructor(deps: MergeEnhanceDeps) {
    this.deps = deps;
  }

  /**
   * 手动执行一次合并增强扫描
   * 扫描最底层低权重记忆，匹配全层级中更高权重的同源记忆，调用 mergeMemories 合并
   * 持锁期间跳过；不依赖定时器，便于测试与运维手动整理
   */
  runOnce(): MergeEnhanceResult {
    try {
      const empty: MergeEnhanceResult = {
        scanned: 0,
        merged: 0,
        skipped: 0,
        failed: 0,
        merged_pairs: [],
      };

      if (this.deps.isMigrationLocked()) {
        console.debug('[GradientMemory] 迁移锁持有中，合并增强跳过');
        return empty;
      }

      const config = this.deps.store.getConfig();
      const enhance = config.merge_enhance ?? DEFAULT_ENHANCE;
      const result: MergeEnhanceResult = { ...empty };

      const bottomStore = this.deps.getBottomStore();
      const lowItems = bottomStore
        .getList()
        .filter((item) => item.weight <= enhance.low_weight_threshold)
        .slice(0, enhance.max_batch);

      for (const lowItem of lowItems) {
        result.scanned += 1;

        const scanned = this.deps.getMemoryById(lowItem.memory_id);
        if (!scanned || scanned.weight > enhance.low_weight_threshold) {
          result.skipped += 1;
          continue;
        }

        let bestCandidate: GradientLayerItem | null = null;
        let bestWeight = -1;
        let bestFidelity = Number.MAX_SAFE_INTEGER;

        for (const layerConfig of config.layers) {
          const layerStore = this.deps.store.getLayerStore(layerConfig.layer_id);
          if (!layerStore) continue;
          for (const cand of layerStore.getList()) {
            if (cand.memory_id === scanned.memory_id) continue;
            if (cand.weight <= scanned.weight) continue;

            const entityOverlap = scanned.entity_tags.some((tag) =>
              cand.entity_tags.some((ct) => ct.toLowerCase() === tag.toLowerCase())
            );
            const similarity = this.deps.calculateSimilarity(scanned.content, cand.content);
            if (!entityOverlap && similarity < enhance.similarity_threshold) continue;

            if (
              cand.weight > bestWeight ||
              (cand.weight === bestWeight && layerConfig.fidelity_level < bestFidelity)
            ) {
              bestCandidate = cand;
              bestWeight = cand.weight;
              bestFidelity = layerConfig.fidelity_level;
            }
          }
        }

        if (!bestCandidate) {
          result.skipped += 1;
          continue;
        }

        const merged = this.deps.mergeMemories(bestCandidate.memory_id, scanned.memory_id);
        if (merged.status === 'success') {
          result.merged += 1;
          result.merged_pairs.push({
            kept_id: merged.kept_id ?? '',
            removed_id: merged.removed_id ?? '',
            layer_id: merged.layer_id ?? '',
          });
        } else {
          result.failed += 1;
        }
      }

      if (result.scanned > 0) {
        this.deps.incMetric('merge_enhance_scanned', result.scanned);
        if (result.merged > 0) this.deps.incMetric('merge_enhance_merged', result.merged);
        console.debug(
          `[GradientMemory] 合并增强扫描完成：扫描 ${result.scanned}，合并 ${result.merged}，跳过 ${result.skipped}，失败 ${result.failed}`
        );
      }
      return result;
    } catch (err) {
      this.deps.incMetric('internal_error');
      console.error('[GradientMemory] runMergeEnhanceOnce 异常:', err);
      return { scanned: 0, merged: 0, skipped: 0, failed: 0, merged_pairs: [] };
    }
  }

  /**
   * 启动定时合并增强（受 merge_enhance.enable 控制）
   * @returns true 表示已启动；false 表示配置未启用
   */
  start(intervalMs?: number): boolean {
    try {
      const cfg = this.deps.store.getConfig().merge_enhance;
      if (!cfg || !cfg.enable) {
        console.debug('[GradientMemory] merge_enhance 未启用，启动被拒绝');
        return false;
      }

      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }

      const interval = intervalMs ?? cfg.scan_interval_ms ?? 300000;
      this.timer = setInterval(() => {
        this.runOnce();
      }, interval);

      (this.timer as unknown as { unref?: () => void }).unref?.();
      console.debug(`[GradientMemory] 合并增强定时器已启动，间隔 ${interval}ms`);
      return true;
    } catch (err) {
      this.deps.incMetric('internal_error');
      console.error('[GradientMemory] startMergeEnhance 异常:', err);
      return false;
    }
  }

  /**
   * 停止定时合并增强
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.debug('[GradientMemory] 合并增强定时器已停止');
    }
  }
}
