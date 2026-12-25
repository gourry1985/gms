import type {
  MigrationResult,
  MigrationMapping,
  PurifyHook,
  PurifyHookResult,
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
  /** 可选：默认 purify 钩子（v0.8.0）；未传 options.purify 时回落到该钩子 */
  getDefaultPurifyHook?: () => PurifyHook | null;
  /** Q1（v0.8.1）：迁移产生 old_id → new_id 映射时回调，供旧 ID 的后续按 ID 操作解析 */
  registerMigrationMapping?: (oldId: string, newId: string) => void;
}

/**
 * 梯度迁移引擎
 * 负责层间迁移、顶层溢出淘汰、级联异步迁移与迁移锁
 */
export class GradientMigrationEngine {
  private locked = false;
  private deps: MigrationEngineDeps;
  /**
   * Q2（v0.8.1）：迁移在途期间收到新的触发请求时记录为 pending，
   * 在途任务结束后补发一轮整理（避免 migrate_skipped 直接丢弃触发导致容量永久不回落）
   */
  private pendingRetrigger = false;
  /** 补发时携带的 purify 选项（只保留最近一次请求的选项） */
  private pendingRetriggerOptions: { purify?: PurifyHook } | undefined;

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
   * 解析本次迁移使用的 purify 钩子：
   * - options.purify 显式传入优先
   * - 未传则回落到 deps.getDefaultPurifyHook（如果有）
   */
  private resolvePurifyHook(options?: { purify?: PurifyHook }): PurifyHook | undefined {
    if (options?.purify !== undefined) return options.purify;
    const def = this.deps.getDefaultPurifyHook?.() ?? null;
    return def ?? undefined;
  }

  private isPromiseLike(value: unknown): value is PromiseLike<PurifyHookResult> {
    return (
      !!value &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as { then?: unknown }).then === 'function'
    );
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
   * 内部：同步迁移指定层到其上层
   * 若 purify 钩子返回 Promise（异步），同步路径无法 await，会 warn 并降级为原文搬运；
   * 自动迁移走 migrateLayerUpInternalAsync，支持异步提纯。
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

    const resolvedPurify = this.resolvePurifyHook(options);
    const migratedIds: string[] = [];
    const mappings: MigrationMapping[] = [];
    // W18（Q1 配套）：候选排序语义锁定为 (weight, create_time) 升序——低权重条目先被迁出（DfF 轻的先沉）
    const candidates = sourceStore.getSortedByWeight();
    let stoppedReason: MigrationResult['stopped_reason'] = 'reach_stop_threshold';

    for (const item of candidates) {
      if (sourceStore.getUsage().usage_ratio <= sourceConfig.stop_threshold) {
        stoppedReason = 'reach_stop_threshold';
        break;
      }

      const purifyHookProvided = resolvedPurify !== undefined;
      const rawPurifyResult = resolvedPurify?.(item, purifyRules) ?? null;

      let purified: PurifyHookResult = null;
      if (this.isPromiseLike(rawPurifyResult)) {
        console.warn(
          '[GradientMemory] 同步迁移不支持异步 purify 钩子，已降级为原文搬运（自动迁移路径支持异步提纯）'
        );
        purified = null;
      } else {
        purified = rawPurifyResult as PurifyHookResult;
      }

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
        // Q1（v0.8.1）：迁移时保留用户的遗忘/屏蔽状态
        ...(item.suppressed === true ? { suppressed: true } : {}),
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
      // Q1（v0.8.1）：登记旧 ID → 新 ID 映射，供迁移后仍按旧 ID 的纠正/调整解析
      this.deps.registerMigrationMapping?.(item.memory_id, newId);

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
   * 内部：异步迁移指定层到其上层
   * 支持 await purify 钩子（LLM 提纯）；purify 抛出异常或返回 Promise reject 时降级原文搬运。
   */
  private async migrateLayerUpInternalAsync(
    layerId: string,
    options?: { purify?: PurifyHook }
  ): Promise<MigrationResult> {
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

    const resolvedPurify = this.resolvePurifyHook(options);
    const migratedIds: string[] = [];
    const mappings: MigrationMapping[] = [];
    // W18（Q1 配套）：候选排序语义锁定为 (weight, create_time) 升序——低权重条目先被迁出（DfF 轻的先沉）
    const candidates = sourceStore.getSortedByWeight();
    let stoppedReason: MigrationResult['stopped_reason'] = 'reach_stop_threshold';

    for (const item of candidates) {
      if (sourceStore.getUsage().usage_ratio <= sourceConfig.stop_threshold) {
        stoppedReason = 'reach_stop_threshold';
        break;
      }

      const purifyHookProvided = resolvedPurify !== undefined;
      const rawPurifyResult = resolvedPurify?.(item, purifyRules) ?? null;

      let purified: PurifyHookResult = null;
      if (this.isPromiseLike(rawPurifyResult)) {
        try {
          purified = await rawPurifyResult;
        } catch (err) {
          console.warn(
            '[GradientMemory] 异步 purify 钩子异常，降级为原文搬运:',
            (err as Error).message
          );
          purified = null;
        }
      } else {
        purified = rawPurifyResult as PurifyHookResult;
      }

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
        // Q1（v0.8.1）：迁移时保留用户的遗忘/屏蔽状态
        ...(item.suppressed === true ? { suppressed: true } : {}),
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
      // Q1（v0.8.1）：登记旧 ID → 新 ID 映射，供迁移后仍按旧 ID 的纠正/调整解析
      this.deps.registerMigrationMapping?.(item.memory_id, newId);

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
   * 使用异步迁移路径，支持异步 purify 钩子（LLM 提纯）。
   */
  triggerMigrationAsync(options?: { purify?: PurifyHook }): boolean {
    try {
      if (this.locked) {
        // Q2（v0.8.1）：在途期间收到新触发不再直接丢弃，而是记录 pending，
        // 当前任务结束后会补发一轮整理；仍然照常计入 migrate_skipped 指标以便观测。
        console.debug('[GradientMemory] 迁移进行中，本次触发已排队（结束后补发）');
        this.pendingRetrigger = true;
        this.pendingRetriggerOptions = options;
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
                await this.migrateLayerUpInternalAsync(layer.layer_id, options);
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
          // Q2：在途期间有新的触发请求 → 补发一轮（先清标志再调用，避免无限循环）
          if (this.pendingRetrigger) {
            const pendingOptions = this.pendingRetriggerOptions;
            this.pendingRetrigger = false;
            this.pendingRetriggerOptions = undefined;
            console.debug('[GradientMemory] 补发在途期间积压的迁移触发');
            // 让出微任务后再次触发，复用同一入口的锁与指标
            void Promise.resolve().then(() => {
              this.triggerMigrationAsync(pendingOptions);
            });
          }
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
