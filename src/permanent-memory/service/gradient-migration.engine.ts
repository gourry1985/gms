import type {
  MigrationResult,
  MigrationMapping,
  PurifyHook,
  UsageSnapshot,
} from '../types/gradient-memory.types.js';
import type { GradientLayerConfig } from '../types/gradient-layer.types.js';
import type { GradientMemoryStore } from '../store/gradient-memory.store.js';
import type { GradientLayerStore } from '../store/gradient-layer.store.js';

/** 迁移引擎会触发的指标键 */
export type MigrationMetricKey =
  | 'migrate_evicted_count'
  | 'migrate_migrated_count'
  | 'migrate_triggered'
  | 'migrate_skipped'
  | 'internal_error';

export interface MigrationEngineDeps {
  store: GradientMemoryStore;
  getUsage: () => UsageSnapshot;
  logAudit: (action: string, memoryId: string, detail?: unknown) => void;
  incMetric: (key: MigrationMetricKey, value?: number) => void;
  recordMigrate: (durationMs: number) => void;
  recordLockHold: (durationMs: number) => void;
}

/**
 * 梯度迁移引擎
 * 负责层间迁移、顶层溢出淘汰、级联异步迁移与迁移锁
 */
export class GradientMigrationEngine {
  private locked = false;
  private deps: MigrationEngineDeps;

  constructor(deps: MigrationEngineDeps) {
    this.deps = deps;
  }

  isLocked(): boolean {
    return this.locked;
  }

  private emptyUsageSnapshot(): UsageSnapshot {
    return { layers: {}, total_count: 0, total_capacity: 0, should_trigger_purge: false };
  }

  /**
   * 淘汰指定层最低权重的若干条目，并为每条被淘汰记忆写审计日志
   */
  private evictLowestWithAudit(store: GradientLayerStore, layerId: string, count: number): number {
    if (count <= 0) return 0;
    const victims = store.getSortedByWeight().slice(0, count);
    for (const victim of victims) {
      this.deps.logAudit('evict', victim.memory_id, {
        layer_id: layerId,
        content: victim.content,
        weight: victim.weight,
        role: victim.role,
        entity_tags: victim.entity_tags,
        category_tags: victim.category_tags,
        emotion_tags: victim.emotion_tags,
        create_time: victim.create_time,
        reason: 'capacity_overflow',
      });
    }
    return store.evictLowest(count);
  }

  /**
   * 内部：迁移指定层到其上层
   * 独立记忆模型：目标层生成新 memory_id，源层旧条目删除；
   * 映射关系通过 MigrationResult.mappings 与审计日志保留。
   * 顶层（upper_layer===null）超容时执行 evictLowestWithAudit
   */
  private migrateLayerUpInternal(
    layerId: string,
    options?: { purify?: PurifyHook }
  ): MigrationResult {
    const store = this.deps.store;
    const sourceStore = store.getLayerStore(layerId);
    if (!sourceStore) throw new Error(`[内部错误] 层级「${layerId}」存储不存在`);
    const sourceConfig = sourceStore.getConfig();
    const targetLayerId = sourceConfig.upper_layer;

    const before = this.deps.getUsage();

    if (!targetLayerId) {
      const usage = sourceStore.getUsage();
      const overflow = usage.count - sourceConfig.max_count;
      let evicted = 0;
      if (overflow > 0) {
        evicted = this.evictLowestWithAudit(sourceStore, layerId, overflow);
        console.debug(`[GradientMemory] 顶层 ${layerId} 溢出，淘汰 ${evicted} 条最低权重记忆`);
        if (evicted > 0) this.deps.incMetric('migrate_evicted_count', evicted);
      }
      return {
        migrated: evicted,
        migrated_ids: [],
        mappings: [],
        source_layer: layerId,
        target_layer: '',
        before,
        after: this.deps.getUsage(),
        stopped_reason: evicted > 0 ? 'target_full' : 'not_triggered',
      };
    }

    const targetStore = store.getLayerStore(targetLayerId);
    if (!targetStore) throw new Error(`[配置错误] 目标层级「${targetLayerId}」不存在`);
    const targetConfig = targetStore.getConfig();
    const purifyRules = targetConfig.purify_rules;

    if (!before.layers[layerId]?.should_trigger_migration) {
      return {
        migrated: 0,
        migrated_ids: [],
        mappings: [],
        source_layer: layerId,
        target_layer: targetLayerId,
        before,
        after: before,
        stopped_reason: 'not_triggered',
      };
    }

    const migratedIds: string[] = [];
    const mappings: MigrationMapping[] = [];
    const candidates = sourceStore.getSortedByWeight();
    let stoppedReason: MigrationResult['stopped_reason'] = 'reach_stop_threshold';

    for (const item of candidates) {
      if (sourceStore.getUsage().usage_ratio <= sourceConfig.stop_threshold) {
        stoppedReason = 'reach_stop_threshold';
        break;
      }

      const purifyHookProvided = options?.purify !== undefined;
      const purified = options?.purify?.(item, purifyRules) ?? null;
      const newContent = purified?.content?.trim() || item.content;
      const newCategoryTags = [...(purified?.category_tags ?? item.category_tags)];
      const newWeight = Math.round(
        (purified?.weight ?? item.weight) * targetConfig.weight_decay_rate
      );

      const newId = targetStore.addItem({
        content: newContent,
        role: item.role,
        entity_tags: [...item.entity_tags],
        category_tags: newCategoryTags,
        emotion_tags: [...item.emotion_tags],
        weight: newWeight,
      });

      sourceStore.removeItem(item.memory_id);

      migratedIds.push(newId);
      mappings.push({
        old_id: item.memory_id,
        new_id: newId,
        source_layer: layerId,
        target_layer: targetLayerId,
        old_content: item.content,
        new_content: newContent,
        old_weight: item.weight,
        new_weight: newWeight,
        purified: purified !== null,
      });

      this.deps.logAudit('migrate', newId, {
        old_id: item.memory_id,
        new_id: newId,
        source_layer: layerId,
        target_layer: targetLayerId,
        old_content: item.content,
        new_content: newContent,
        old_weight: item.weight,
        new_weight: newWeight,
        weight_decay_rate: targetConfig.weight_decay_rate,
        purify_hook_provided: purifyHookProvided,
        purified: purified !== null,
        purify_stage: purifyRules.stage,
        role: item.role,
        entity_tags: item.entity_tags,
        category_tags: newCategoryTags,
        emotion_tags: item.emotion_tags,
      });
    }

    if (migratedIds.length === candidates.length) {
      stoppedReason = 'all_migrated';
    }
    if (migratedIds.length > 0) {
      this.deps.incMetric('migrate_migrated_count', migratedIds.length);
    }

    if (targetConfig.upper_layer === null) {
      const targetUsage = targetStore.getUsage();
      if (targetUsage.count > targetConfig.max_count) {
        const overflowCount = targetUsage.count - targetConfig.max_count;
        const evictedCount = this.evictLowestWithAudit(targetStore, targetLayerId, overflowCount);
        console.debug(
          `[GradientMemory] ${targetLayerId} 层溢出，淘汰 ${evictedCount} 条最低权重记忆`
        );
        if (evictedCount > 0) this.deps.incMetric('migrate_evicted_count', evictedCount);
        stoppedReason = 'target_full';
      }
    }

    console.debug(
      `[GradientMemory] 迁移完成：${layerId} → ${targetLayerId}，${migratedIds.length} 条`
    );
    return {
      migrated: migratedIds.length,
      migrated_ids: migratedIds,
      mappings,
      source_layer: layerId,
      target_layer: targetLayerId,
      before,
      after: this.deps.getUsage(),
      stopped_reason: stoppedReason,
    };
  }

  /**
   * 异步触发迁移（全局锁、按层顺序、等锁跳过）
   */
  triggerMigrationAsync(): boolean {
    try {
      if (this.locked) {
        console.debug('[GradientMemory] 迁移进行中，本次触发跳过（允许超容等待）');
        this.deps.incMetric('migrate_skipped');
        return false;
      }

      const holdStart = performance.now();
      this.locked = true;
      void (async () => {
        await Promise.resolve();
        try {
          const config = this.deps.store.getConfig();
          const orderedLayers: GradientLayerConfig[] = [];
          let cursor = config.layers.find((l) => l.lower_layer === null);
          while (cursor) {
            orderedLayers.push(cursor);
            if (cursor.upper_layer === null) break;
            const next = config.layers.find((l) => l.layer_id === cursor!.upper_layer);
            if (!next || next === cursor) break;
            cursor = next;
          }
          const maxRounds = orderedLayers.length + 2;

          for (let round = 0; round < maxRounds; round++) {
            let migratedAny = false;

            for (const layer of orderedLayers) {
              const store = this.deps.store.getLayerStore(layer.layer_id);
              if (!store) continue;
              const usage = store.getUsage();
              const isTop = layer.upper_layer === null;
              const shouldRun = isTop
                ? usage.count > layer.max_count
                : usage.should_trigger_migration;

              if (shouldRun) {
                this.migrateLayerUpInternal(layer.layer_id);
                migratedAny = true;
                break;
              }
            }

            if (!migratedAny) break;
          }
        } catch (err) {
          console.error('[GradientMemory] 异步迁移异常：', err);
        } finally {
          this.locked = false;
          this.deps.recordLockHold(performance.now() - holdStart);
        }
      })();

      this.deps.incMetric('migrate_triggered');
      return true;
    } catch (err) {
      this.deps.incMetric('internal_error');
      console.error('[GradientMemory] triggerMigrationAsync 异常:', err);
      return false;
    }
  }

  migrateUp(options?: { purify?: PurifyHook }): MigrationResult {
    try {
      const start = performance.now();
      const result = this._migrateUpInternal(options);
      this.deps.recordMigrate(performance.now() - start);
      return result;
    } catch (err) {
      this.deps.incMetric('internal_error');
      console.error('[GradientMemory] migrateUp 异常:', err);
      return {
        migrated: 0,
        migrated_ids: [],
        mappings: [],
        source_layer: '',
        target_layer: '',
        before: this.emptyUsageSnapshot(),
        after: this.emptyUsageSnapshot(),
        stopped_reason: 'not_triggered',
      };
    }
  }

  private _migrateUpInternal(options?: { purify?: PurifyHook }): MigrationResult {
    const bottomConfig = this.deps.store.getConfig().layers.find((l) => l.lower_layer === null);
    if (!bottomConfig) throw new Error('[配置错误] 未找到最底层配置');

    if (this.locked) {
      const before = this.deps.getUsage();
      return {
        migrated: 0,
        migrated_ids: [],
        mappings: [],
        source_layer: bottomConfig.layer_id,
        target_layer: bottomConfig.upper_layer ?? '',
        before,
        after: before,
        stopped_reason: 'not_triggered',
      };
    }

    this.locked = true;
    try {
      return this.migrateLayerUpInternal(bottomConfig.layer_id, options);
    } finally {
      this.locked = false;
    }
  }
}
