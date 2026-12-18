import type {
  SearchResult,
  UsageSnapshot,
  MigrationResult,
  MigrationMapping,
  PurifyHook,
  UpdateMemoryResult,
  AdjustMemoryResult,
  BoostMemoryResult,
  MergeMemoryResult,
  MergeEnhanceResult,
} from '../types/gradient-memory.types.js';
import type {
  GradientLayerItem,
  GradientLayerConfig,
  MatchQueryFeatures,
} from '../types/gradient-layer.types.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientLayerStore } from '../store/gradient-layer.store.js';
import { DEFAULT_SKILL_CONFIG } from '../config/skill-memory.default.js';
import type { MemoryDomain } from '../types/gradient-memory.types.js';
import { MemoryMetrics } from './memory-metrics.js';
import type { MetricsSnapshot, StorageMetrics } from '../types/metrics.types.js';
import { MemoryAuditLogger } from './audit-logger.js';

/**
 * 梯度记忆业务层：配置驱动的多层级写入、检索、迁移、权重管理
 * 所有层级逻辑通用，无硬编码层级名称，新增层级仅需补充配置
 */
// 跨层级打分结果内部结构
type LayeredScoredItem = {
  memory: GradientLayerItem;
  score: number;
  fidelity_level: number;
  layer_id: string;
};
export class GradientMemoryService {
  private store: GradientMemoryStore;
  private migrationLocked = false;
  // 异步合并增强定时器
  private mergeEnhanceTimer: ReturnType<typeof setInterval> | null = null;
  // 技能记忆域：独立的 Service 实例，复用全部现有逻辑
  private skillService: GradientMemoryService | null = null;
  // 内存监控指标收集器
  private metrics: MemoryMetrics = new MemoryMetrics();
  private auditLogger: MemoryAuditLogger;

  constructor(store: GradientMemoryStore, skillStore?: GradientMemoryStore) {
    this.store = store;
    this.auditLogger = new MemoryAuditLogger(
      () => this.store.getConfig().audit_log?.enable === true
    );
    // 传入 skillStore 时自动挂载技能记忆域
    if (skillStore) {
      this.skillService = new GradientMemoryService(skillStore);
    }
  }

  // ========== 内部辅助：层级定位 ==========
  /**
   * 获取最底层存储实例（默认写入层，lower_layer 为 null）
   */
  private getBottomStore(): GradientLayerStore {
    const config = this.store.getConfig();
    const bottomLayer = config.layers.find((l) => l.lower_layer === null);
    if (!bottomLayer) throw new Error('[配置错误] 未找到最底层配置');
    const store = this.store.getLayerStore(bottomLayer.layer_id);
    if (!store) throw new Error(`[内部错误] 最底层「${bottomLayer.layer_id}」存储实例不存在`);
    return store;
  }

  /**
   * 获取最高层存储实例（upper_layer 为 null）
   */
  private getTopStore(): GradientLayerStore {
    const config = this.store.getConfig();
    const topLayer = config.layers.find((l) => l.upper_layer === null);
    if (!topLayer) throw new Error('[配置错误] 未找到最高层配置');
    const store = this.store.getLayerStore(topLayer.layer_id);
    if (!store) throw new Error(`[内部错误] 最高层「${topLayer.layer_id}」存储实例不存在`);
    return store;
  }

  /**
   * 遍历所有层级存储实例
   */
  private forEachStore(
    callback: (store: GradientLayerStore, config: GradientLayerConfig) => void
  ): void {
    const config = this.store.getConfig();
    for (const layerConfig of config.layers) {
      const store = this.store.getLayerStore(layerConfig.layer_id);
      if (store) callback(store, layerConfig);
    }
  }

  // ========== 异常兜底辅助 ==========

  private emptySearchResult(): SearchResult {
    return { total: 0, items: [], layer_counts: {} };
  }

  private emptyUsageSnapshot(): UsageSnapshot {
    return { layers: {}, total_count: 0, total_capacity: 0, should_trigger_purge: false };
  }

  // ========== 监控指标读取 ==========

  /**
   * 获取本 Service 的监控快照
   * storage 部分实时从 getUsage 汇总；operations / performance 来自内存收集器
   */
  getMetrics(): MetricsSnapshot {
    let storage: StorageMetrics = { total_count: 0, total_capacity: 0, layers: {} };
    try {
      const usage = this.getUsage();
      storage = {
        total_count: usage.total_count,
        total_capacity: usage.total_capacity,
        layers: Object.fromEntries(
          Object.entries(usage.layers).map(([id, l]) => [
            id,
            { count: l.count, capacity: l.capacity, usage_ratio: l.usage_ratio },
          ])
        ),
      };
    } catch (err) {
      console.error('[GradientMemory] getMetrics 获取存储快照异常:', err);
    }
    return this.metrics.getSnapshot(storage);
  }

  /**
   * 重置本 Service 的监控指标（测试与运维用）
   */
  resetMetrics(): void {
    this.metrics.reset();
  }

  // ========== 写入入口 ==========
  /**
   * 新增一条记忆，默认写入最底层（活跃入口层）
   * [修改] 委托 _executeAddMemory，统一过滤与 auto_trigger 行为
   */
  addMemory(params: {
    content: string;
    role: 'user' | 'assistant';
    entity_tags?: string[];
    category_tags?: string[];
    emotion_tags?: string[];
    weight?: number;
  }): string {
    try {
      const start = performance.now();
      const calculatedWeight = this.calcInitialWeight({
        weight: params.weight,
        emotion_tags: params.emotion_tags,
        is_user_active: params.role === 'user',
      });
      const id = this._executeAddMemory(params, calculatedWeight);
      this.metrics.inc('add_normal');
      this.metrics.recordAdd(performance.now() - start);
      return id;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] addMemory 异常:', err);
      return '';
    }
  }

  // ========== 检索逻辑 ==========
  /**
   * 全层级三维度加权检索
   * 流程：分层打分 → 阈值/角色过滤 → 双指纹去重 → 三因子排序 → TopN 截断
   * @param query 原始查询文本
   * @param options.features 语义提炼产出的扩展特征，缺省时退化为纯字面匹配
   */
  // [修改] 返回值结构保持不变，内部算法升级
  // ========== 检索逻辑 ==========
  search(
    query: string,
    options?: {
      top_n?: number;
      only_bottom?: boolean;
      filter_role?: 'user' | 'assistant';
      features?: MatchQueryFeatures;
    }
  ): SearchResult {
    try {
      const start = performance.now();
      const result = this._searchInternal(query, options);
      this.metrics.inc('search_general');
      this.metrics.recordSearch(performance.now() - start);
      return result;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] search 异常:', err);
      return this.emptySearchResult();
    }
  }

  // 原 search 方法体迁入，逻辑不变
  private _searchInternal(
    query: string,
    options?: {
      top_n?: number;
      only_bottom?: boolean;
      filter_role?: 'user' | 'assistant';
      features?: MatchQueryFeatures;
    }
  ): SearchResult {
    const config = this.store.getConfig();
    const topN = options?.top_n ?? config.recall_top_n;
    const features = this.buildQueryFeatures(query, options?.features);
    if (!features.raw_keyword) {
      return { total: 0, items: [], layer_counts: {} };
    }

    const allScored: LayeredScoredItem[] = [];
    this.forEachStore((store, layerConfig) => {
      if (options?.only_bottom && layerConfig.lower_layer !== null) return;
      const scored = store.searchByDimensions(features);
      for (const s of scored) {
        allScored.push({
          memory: s.item,
          score: Number((s.score * 100).toFixed(4)),
          fidelity_level: layerConfig.fidelity_level,
          layer_id: layerConfig.layer_id,
        });
      }
    });

    const filterRole = options?.filter_role;
    const filtered = allScored.filter((item) => {
      if (item.score < config.min_relevance_score) return false;
      if (filterRole && item.memory.role !== filterRole) return false;
      return true;
    });

    const deduped = this.dedupByFingerprint(filtered);
    const sortPriority = config.layers[0]?.sort_priority ?? { score: 1, fidelity: 2, weight: 3 };
    const sorted = this.sortByPriority(deduped, sortPriority);

    const result: SearchResult['items'] = sorted.slice(0, topN).map((item) => ({
      ...item.memory,
      fidelity_level: item.fidelity_level,
      layer_id: item.layer_id,
    }));

    const layerCounts: Record<string, number> = {};
    for (const item of result) {
      layerCounts[item.layer_id] = (layerCounts[item.layer_id] || 0) + 1;
    }

    return {
      total: result.length,
      items: result,
      layer_counts: layerCounts,
    };
  }

  // ========== 检索辅助方法==========

  /**
   * 构造检索特征：未传扩展特征时退化为纯字面匹配
   */
  // [新增]
  private buildQueryFeatures(query: string, features?: MatchQueryFeatures): MatchQueryFeatures {
    const raw = (query || '').trim();
    if (features && features.raw_keyword) return features;
    return {
      raw_keyword: raw,
      core_keywords: raw ? [raw] : [],
      synonyms: [],
      related_entities: [],
    };
  }

  /**
   * 双指纹去重：核心实体集合 + 内容语义指纹
   * 同源条目仅保留保真等级最高版本；同保真保留得分更高版本
   */
  // [新增]
  private dedupByFingerprint(items: LayeredScoredItem[]): LayeredScoredItem[] {
    const enable = this.store.getConfig().layers[0]?.match_dedup_enable ?? true;
    if (!enable) return items;

    const map = new Map<string, LayeredScoredItem>();
    for (const item of items) {
      const key = this.buildDedupKey(item.memory);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, item);
        continue;
      }
      // 保真等级数字越小等级越高，优先保留
      if (
        item.fidelity_level < existing.fidelity_level ||
        (item.fidelity_level === existing.fidelity_level && item.score > existing.score)
      ) {
        map.set(key, item);
      }
    }
    return Array.from(map.values());
  }

  /**
   * 构造双指纹：核心实体集合（排序拼接） + 内容前 50 字
   * 实体为空时退化为纯内容指纹
   */
  // [新增]
  private buildDedupKey(memory: GradientLayerItem): string {
    const entityKey = [...memory.entity_tags]
      .map((t) => t.toLowerCase())
      .sort()
      .join('|');
    const contentKey = memory.content.slice(0, 50).trim();
    return `${entityKey}::${contentKey}`;
  }

  /**
   * 三因子排序：匹配得分 → 保真等级 → 记忆权重
   * 优先级由层级配置 sort_priority 决定，数值越小越优先
   */
  // [新增]
  private sortByPriority(
    items: LayeredScoredItem[],
    priority: { score: number; fidelity: number; weight: number }
  ): LayeredScoredItem[] {
    const comparators: Record<
      keyof typeof priority,
      (a: LayeredScoredItem, b: LayeredScoredItem) => number
    > = {
      // 匹配得分降序
      score: (a, b) => b.score - a.score,
      // 保真等级升序（数字小优先）
      fidelity: (a, b) => a.fidelity_level - b.fidelity_level,
      // 记忆权重降序
      weight: (a, b) => b.memory.weight - a.memory.weight,
    };
    const order = (Object.keys(priority) as Array<keyof typeof priority>).sort(
      (x, y) => priority[x] - priority[y]
    );

    return [...items].sort((a, b) => {
      for (const key of order) {
        const r = comparators[key](a, b);
        if (r !== 0) return r;
      }
      return 0;
    });
  }
  // ========== 容量监控 ==========
  /**
   * 检查最底层容量状态，达到阈值提示迁移
   */
  checkBottomCapacity(): {
    current: number;
    max: number;
    should_trigger: boolean;
  } {
    const bottomStore = this.getBottomStore();
    const usage = bottomStore.getUsage();
    if (usage.should_trigger_migration) {
      console.warn('[GradientMemory] 写入层容量已达阈值，可调用 migrateUp() 执行整理');
    }
    return {
      current: usage.count,
      max: bottomStore.getConfig().max_count,
      should_trigger: usage.should_trigger_migration,
    };
  }

  /**
   * 全量容量快照：动态统计所有层级状态
   */
  getUsage(): UsageSnapshot {
    const config = this.store.getConfig();
    const layers: UsageSnapshot['layers'] = {};
    let totalCount = 0;
    let totalCapacity = 0;
    let shouldTriggerPurge = false;

    this.forEachStore((store, layerConfig) => {
      const usage = store.getUsage();
      layers[layerConfig.layer_id] = {
        count: usage.count,
        capacity: layerConfig.max_count,
        usage_ratio: Number(usage.usage_ratio.toFixed(4)),
        should_trigger_migration: usage.should_trigger_migration,
      };

      totalCount += usage.count;
      totalCapacity += layerConfig.max_count;

      // 最底层满容触发淘汰
      if (config.enable_purge && layerConfig.lower_layer === null) {
        if (usage.usage_ratio >= layerConfig.trigger_threshold) {
          shouldTriggerPurge = true;
        }
      }
    });

    return {
      layers,
      total_count: totalCount,
      total_capacity: totalCapacity,
      should_trigger_purge: shouldTriggerPurge,
    };
  }

  // ========== 迁移逻辑 ==========
  /**
   * 最底层向上一层迁移：低权重优先，自动按目标层规则提纯
   */
  // migrateUp(options?: {
  // purify?: PurifyHook;
  // }): MigrationResult {
  // const config = this.store.getConfig();
  // const sourceStore = this.getBottomStore();
  // const sourceConfig = sourceStore.getConfig();
  // const targetLayerId = sourceConfig.upper_layer;

  // // 最顶层无法向上迁移
  // if (!targetLayerId) {
  // const before = this.getUsage();
  // return {
  // migrated: 0,
  // migrated_ids: [],
  // source_layer: sourceConfig.layer_id,
  // target_layer: '',
  // before,
  // after: before,
  // stopped_reason: 'not_triggered',
  // };
  // }

  // const targetStore = this.store.getLayerStore(targetLayerId);
  // if (!targetStore) throw new Error(`[配置错误] 目标层级「${targetLayerId}」不存在`);
  // const targetConfig = targetStore.getConfig();
  // const purifyRules = targetConfig.purify_rules;

  // const before = this.getUsage();
  // const migratedIds: string[] = [];

  // if (!before.layers[sourceConfig.layer_id]?.should_trigger_migration) {
  // return {
  // migrated: 0,
  // migrated_ids: [],
  // source_layer: sourceConfig.layer_id,
  // target_layer: targetLayerId,
  // before,
  // after: before,
  // stopped_reason: 'not_triggered',
  // };
  // }

  // // 低权重优先：权重升序，同权重先迁更早创建的
  // const candidates = sourceStore.getSortedByWeight();
  // let stoppedReason: MigrationResult['stopped_reason'] = 'reach_stop_threshold';

  // for (const item of candidates) {
  // if (sourceStore.getUsage().usage_ratio <= sourceConfig.stop_threshold) {
  // stoppedReason = 'reach_stop_threshold';
  // break;
  // }

  // const purified = options?.purify?.(item, purifyRules) ?? null;

  // // 写入目标层
  // targetStore.addItem({
  // content: purified?.content?.trim() || item.content,
  // role: item.role,
  // entity_tags: item.entity_tags,
  // category_tags: purified?.category_tags ?? item.category_tags,
  // emotion_tags: item.emotion_tags,
  // weight: Math.round((purified?.weight ?? item.weight) * targetConfig.weight_decay_rate),
  // });

  // sourceStore.removeItem(item.memory_id);
  // migratedIds.push(item.memory_id);
  // }

  // if (migratedIds.length === candidates.length) {
  // stoppedReason = 'all_migrated';
  // }

  // // 目标层为最高层时，超容自动淘汰
  // if (targetConfig.upper_layer === null) {
  // const targetUsage = targetStore.getUsage();
  // if (targetUsage.count > targetConfig.max_count) {
  // const overflowCount = targetUsage.count - targetConfig.max_count;
  // targetStore.evictLowest(overflowCount);
  // console.debug(`[GradientMemory] ${targetLayerId} 层溢出，淘汰 ${overflowCount} 条最低权重记忆`);
  // stoppedReason = 'target_full';
  // }
  // }

  // console.debug(
  // `[GradientMemory] 迁移完成：${migratedIds.length} 条，停止原因 ${stoppedReason}，档位 ${purifyRules.stage}`
  // );

  // return {
  // migrated: migratedIds.length,
  // migrated_ids: migratedIds,
  // source_layer: sourceConfig.layer_id,
  // target_layer: targetLayerId,
  // before,
  // after: this.getUsage(),
  // stopped_reason: stoppedReason,
  // };
  // }

  /**
   * 无效内容过滤规则
   */
  private isUselessContent(content: string): boolean {
    const trimmed = content.trim();
    if (trimmed.length < 2) return true;
    const uselessPatterns = ['好的', '明白', '嗯', '哦', '哈哈', '收到', '没问题', '对的'];
    return uselessPatterns.some((p) => trimmed === p);
  }

  // ========== 权重操作方法 ==========
  /**
   * 计算单条记忆的初始权重
   * 公式：基础分 + 角色加成 + 情绪加成，结果做 0-100 截断
   * 显式传入 weight 时优先使用传入值（同样做 0-100 截断）
   * 情绪标签取首个命中项，不叠加多标签
   */
  // [修改] 显式传入值也做截断；情绪分数判断改用 !== undefined
  private calcInitialWeight(params: {
    weight: number | undefined;
    emotion_tags: string[] | undefined;
    is_user_active: boolean;
  }): number {
    const config = this.store.getConfig();
    const weightConfig = config.weight;

    // 显式传了权重就直接用，兼容测试与手动指定场景
    if (params.weight !== undefined && params.weight !== null) {
      return Math.max(0, Math.min(100, params.weight));
    }

    let weight = weightConfig.base_score;
    if (params.is_user_active) {
      weight += weightConfig.active_mention_bonus;
    }

    // 情绪标签匹配加分：取首个命中的情绪标签，避免多标签叠加
    const emotionTags = params.emotion_tags ?? [];
    for (const tag of emotionTags) {
      const emotionScore =
        weightConfig.emotion_score_map[tag as keyof typeof weightConfig.emotion_score_map];
      if (emotionScore !== undefined) {
        weight += emotionScore;
        break;
      }
    }

    return Math.max(0, Math.min(100, weight));
  }

  /**
   * 正向加固：记忆被召回且用户确认正确，全层级提升权重
   * 加固值取 weight.confirm_boost，默认 +10；权重上限 100
   * 不区分记忆归属角色——确认语义是「内容正确」，与谁说的无关
   */
  // [修改] 移除「仅 user 角色加固」限制，改为无条件全层级加固
    boostMemoryWeight(memoryId: string): void {
    const config = this.store.getConfig();
    const entries = this.findMemoryEntries(memoryId);
    if (entries.length === 0) {
      console.debug(`[GradientMemory] 权重加固跳过：记忆 ${memoryId} 不存在`);
      return;
    }

    const before = entries.map((entry) => ({
      layer_id: entry.layerConfig.layer_id,
      content: entry.item.content,
      weight: entry.item.weight,
    }));

    this.forEachStore((store) => {
      store.addWeight(memoryId, config.weight.confirm_boost);
    });

    const after = entries.map((entry) => ({
      layer_id: entry.layerConfig.layer_id,
      content: entry.item.content,
      weight: entry.item.weight,
    }));

    this.logAudit('boost_weight', memoryId, {
      delta: config.weight.confirm_boost,
      before,
      after,
    });

    console.debug(`[GradientMemory] 记忆权重加固: ${memoryId} +${config.weight.confirm_boost}`);
  }

  /**
   * 重置权重：用户纠正记忆后，全层级同步更新内容并按初始公式重置权重
   * - 内容更新：全层级同步更新 content 字段（允许传空字符串清空内容）
   * - 权重重置：按初始公式重算，覆盖原有值
   * - 时间刷新：updateItemContent / setWeight 内部自动刷新 update_time
   */
  // [修改] 新内容判断改用 !== undefined，支持清空内容；单次遍历完成内容+权重更新
    resetMemoryWeight(memoryId: string, newContent?: string): void {
    const entries = this.findMemoryEntries(memoryId);
    if (entries.length === 0) {
      console.debug(`[GradientMemory] 权重重置跳过：记忆 ${memoryId} 不存在`);
      return;
    }

    const firstItem = entries[0]!.item;
    const newWeight = this.calcInitialWeight({
      weight: undefined,
      emotion_tags: firstItem.emotion_tags,
      is_user_active: firstItem.role === 'user',
    });

    const before = entries.map((entry) => ({
      layer_id: entry.layerConfig.layer_id,
      content: entry.item.content,
      weight: entry.item.weight,
    }));

    this.forEachStore((store) => {
      if (newContent !== undefined) {
        store.updateItemContent(memoryId, newContent);
      }
      store.setWeight(memoryId, newWeight);
    });

    const after = entries.map((entry) => ({
      layer_id: entry.layerConfig.layer_id,
      content: entry.item.content,
      weight: entry.item.weight,
    }));

    this.logAudit('reset_weight', memoryId, {
      old_content: before.map((b) => b.content),
      new_content: newContent,
      final_content: firstItem.content,
      new_weight: newWeight,
      before,
      after,
    });

    console.debug(`[GradientMemory] 记忆权重重置: ${memoryId} → ${newWeight}`);
  }

  // ========== 基础操作方法 ==========
  /**
   * 根据ID全层级查找记忆
   */
  getMemoryById(memoryId: string): GradientLayerItem | null {
    for (const layerConfig of this.store.getConfig().layers) {
      const store = this.store.getLayerStore(layerConfig.layer_id);
      const item = store?.getItemById(memoryId);
      if (item) return item;
    }
    return null;
  }

  /**
   * 全层级更新记忆内容
   */
  updateMemoryContent(memoryId: string, newContent: string): void {
    const before = this.snapshotEntries(this.findMemoryEntries(memoryId));
    this.forEachStore((store) => {
      store.updateItemContent(memoryId, newContent);
    });
    const after = this.snapshotEntries(this.findMemoryEntries(memoryId));
    this.logAudit('update_content', memoryId, {
      new_content: newContent,
      before,
      after,
    });
    console.debug(`[GradientMemory] 记忆内容更新: ${memoryId}`);
  }

  setMemoryWeight(memoryId: string, weight: number): void {
    const before = this.snapshotEntries(this.findMemoryEntries(memoryId));
    this.forEachStore((store) => {
      store.setWeight(memoryId, weight);
    });
    const after = this.snapshotEntries(this.findMemoryEntries(memoryId));
    this.logAudit('set_weight', memoryId, {
      target_weight: weight,
      before,
      after,
    });
    console.debug(`[GradientMemory] 记忆权重设置: ${memoryId} → ${weight}`);
  }

  getConfig() {
    return this.store.getConfig();
  }

  /**
   * 按层级ID获取对应记忆列表
   */
  getLayerList(layerId: string): Readonly<GradientLayerItem[]> {
    return this.store.getLayerStore(layerId)?.getList() || [];
  }

  // ========== 技能记忆域入口 ==========

  /**
   * 挂载技能记忆域
   * 未在构造函数传 skillStore 时，可手动挂载
   */
  attachSkillStore(skillStore: GradientMemoryStore): void {
    this.skillService = new GradientMemoryService(skillStore);
  }

  /**
   * 获取技能记忆域 Service
   * 未挂载时返回 null
   */
  getSkillService(): GradientMemoryService | null {
    return this.skillService;
  }

  /**
   * 域路由判定
   * - AI 显式传 domain → 直接用（语义判断优先）
   * - 未传 → 关键词规则兜底
   */
  routeDomain(query: string, explicitDomain?: MemoryDomain): MemoryDomain {
    if (explicitDomain) return explicitDomain;
    const config = this.store.getConfig();
    const keywords = config.skill_domain?.route_keywords ?? [];
    const lower = (query || '').toLowerCase();
    if (keywords.some((k) => lower.includes(k.toLowerCase()))) {
      return 'skill';
    }
    return 'general';
  }

  /**
   * 统一写入入口（按域路由）
   * 供 AI tool 调用：AI 传入 domain 则直接用，否则走 routeDomain 兜底
   */
  addMemoryByDomain(
    params: {
      content: string;
      role: 'user' | 'assistant';
      entity_tags?: string[];
      category_tags?: string[];
      emotion_tags?: string[];
      weight?: number;
    },
    domain?: MemoryDomain
  ): string {
    try {
      const target = this.routeDomain(params.content, domain);
      if (target === 'skill') {
        if (!this.skillService) {
          console.debug('[GradientMemory] 技能域未挂载，降级写入通用域');
          return this.addMemory(params);
        }
        return this.skillService.addMemory(params);
      }
      return this.addMemory(params);
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] addMemoryByDomain 异常:', err);
      return '';
    }
  }

  /**
   * 统一检索入口（按域路由）
   */
  searchByDomain(
    query: string,
    options?: {
      top_n?: number;
      only_bottom?: boolean;
      filter_role?: 'user' | 'assistant';
      features?: MatchQueryFeatures;
      domain?: MemoryDomain;
    }
  ): SearchResult {
    try {
      const target = this.routeDomain(query, options?.domain);
      if (target === 'skill') {
        if (!this.skillService) return this.emptySearchResult();
        return this.skillService.search(query, options);
      }
      return this.search(query, options);
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] searchByDomain 异常:', err);
      return this.emptySearchResult();
    }
  }

  // ========== 技能域直白入口（可选） ==========

  addSkillMemory(params: {
    content: string;
    role: 'user' | 'assistant';
    entity_tags?: string[];
    category_tags?: string[];
    emotion_tags?: string[];
    weight?: number;
  }): string {
    try {
      if (!this.skillService) {
        console.debug('[GradientMemory] 技能域未挂载，写入被忽略');
        return '';
      }
      return this.skillService.addMemory(params);
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] addSkillMemory 异常:', err);
      return '';
    }
  }

  searchSkill(
    query: string,
    options?: {
      top_n?: number;
      only_bottom?: boolean;
      filter_role?: 'user' | 'assistant';
      features?: MatchQueryFeatures;
    }
  ): SearchResult {
    try {
      if (!this.skillService) return this.emptySearchResult();
      const start = performance.now();
      const result = this.skillService.search(query, options);
      this.metrics.inc('search_skill');
      this.metrics.recordSearch(performance.now() - start);
      return result;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] searchSkill 异常:', err);
      return this.emptySearchResult();
    }
  }

  getSkillUsage(): UsageSnapshot | null {
    return this.skillService?.getUsage() ?? null;
  }

  migrateSkillUp(options?: { purify?: PurifyHook }): MigrationResult | null {
    try {
      return this.skillService?.migrateUp(options) ?? null;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] migrateSkillUp 异常:', err);
      return null;
    }
  }

  // ========== 写入入口（带查重与冲突降权） ==========
  /**
   * 带查重与冲突降权的写入入口
   * 负责在写入前进行去重提权与矛盾静默降权，防止记忆库无限膨胀
   */
  addMemoryWithDeduplication(params: {
    content: string;
    role: 'user' | 'assistant';
    entity_tags?: string[];
    category_tags?: string[];
    emotion_tags?: string[];
    weight?: number;
  }): string {
    try {
      const config = this.store.getConfig();
      const conflictConfig = config.conflict_detection;

      const calculatedWeight = this.calcInitialWeight({
        weight: params.weight,
        emotion_tags: params.emotion_tags,
        is_user_active: params.role === 'user',
      });

      if (conflictConfig.enable) {
        const searchKey =
          params.entity_tags && params.entity_tags.length > 0 && params.entity_tags[0]
            ? params.entity_tags[0]
            : params.content.slice(0, 5);

        const candidates = this.search(searchKey, { top_n: 5 }).items;

        for (const oldMem of candidates) {
          const hasConflict = this.checkOppositeWords(
            oldMem.content,
            params.content,
            conflictConfig.opposite_words_map
          );
          if (hasConflict) {
            const before = this.snapshotEntries(this.findMemoryEntries(oldMem.memory_id));
            this.forEachStore((store) => {
              const current = store.getItemById(oldMem.memory_id);
              if (current) {
                store.setWeight(oldMem.memory_id, Math.floor(current.weight * 0.5));
              }
            });
            const after = this.snapshotEntries(this.findMemoryEntries(oldMem.memory_id));
            this.logAudit('conflict_demote', oldMem.memory_id, {
              reason: 'opposite_words',
              old_content: oldMem.content,
              new_content_candidate: params.content,
              before,
              after,
            });
            console.debug(`[GradientMemory] 发现矛盾记忆，旧记忆静默降权：${oldMem.memory_id}`);
            break;
          }

          const similarity = this.calculateSimilarity(oldMem.content, params.content);
          if (similarity >= conflictConfig.similarity_threshold) {
            const before = this.snapshotEntries(this.findMemoryEntries(oldMem.memory_id));
            this.forEachStore((store) => {
              store.updateItemContent(oldMem.memory_id, params.content);
              store.addWeight(oldMem.memory_id, 10);
            });
            const after = this.snapshotEntries(this.findMemoryEntries(oldMem.memory_id));
            this.logAudit('dedup_refresh', oldMem.memory_id, {
              reason: 'high_similarity',
              similarity,
              old_content: oldMem.content,
              new_content: params.content,
              weight_delta: 10,
              before,
              after,
            });
            console.debug(`[GradientMemory] 高度重复记忆，提权刷新：${oldMem.memory_id}`);
            this.metrics.inc('add_dedup');
            return oldMem.memory_id;
          }
        }
      }

      const bottomStore = this.getBottomStore();
      const memoryId = bottomStore.addItem({
        content: params.content,
        role: params.role,
        entity_tags: params.entity_tags ?? [],
        category_tags: params.category_tags ?? [],
        emotion_tags: params.emotion_tags ?? [],
        weight: calculatedWeight,
      });

      if (config.enable_filter && this.isUselessContent(params.content)) {
        bottomStore.removeItem(memoryId);
        return '';
      }

      this.logAudit('add', memoryId, {
        source: 'addMemoryWithDeduplication',
        layer_id: bottomStore.getConfig().layer_id,
        content: params.content,
        weight: calculatedWeight,
        role: params.role,
        entity_tags: params.entity_tags ?? [],
        category_tags: params.category_tags ?? [],
        emotion_tags: params.emotion_tags ?? [],
      });

      this.checkBottomCapacity();
      this.metrics.inc('add_dedup');
      return memoryId;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] addMemoryWithDeduplication 异常:', err);
      return '';
    }
  }

  // ========== 检索透传入口 ==========

  // ========== 内部辅助方法 ==========
  /**
   * 简易文本相似度计算（Jaccard 系数，按字符去重比对）
   */
  private calculateSimilarity(textA: string, textB: string): number {
    const setA = new Set(textA.split(''));
    const setB = new Set(textB.split(''));
    const intersection = new Set([...setA].filter((x) => setB.has(x)));
    const union = new Set([...setA, ...setB]);
    return intersection.size / union.size;
  }

  /**
   * 矛盾词库命中检测
   */
  private checkOppositeWords(
    oldContent: string,
    newContent: string,
    oppositeMap: Record<string, string[]>
  ): boolean {
    for (const [word, opposites] of Object.entries(oppositeMap)) {
      const oldHasWord = oldContent.includes(word);
      const newHasOpposite = opposites.some((opp) => newContent.includes(opp));

      const oldHasOpposite = opposites.some((opp) => oldContent.includes(opp));
      const newHasWord = newContent.includes(word);

      if ((oldHasWord && newHasOpposite) || (oldHasOpposite && newHasWord)) {
        return true;
      }
    }
    return false;
  }

  // ========== 内部辅助 ==========
  /**
   * 归一化内容，用于一致性比对
   */
  private normalizeContent(s: string): string {
    return (s || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * 内部审计日志入口（受 audit_log.enable 控制，默认关闭）
   */
  private logAudit(action: string, memoryId: string, detail?: unknown): void {
    this.auditLogger.log(action, memoryId, detail);
  }

  /**
   * 构造单条记忆的审计快照
   */
  private snapshotItem(
    item: GradientLayerItem,
    layerId?: string
  ): Record<string, unknown> {
    return {
      memory_id: item.memory_id,
      ...(layerId ? { layer_id: layerId } : {}),
      content: item.content,
      role: item.role,
      entity_tags: item.entity_tags,
      category_tags: item.category_tags,
      emotion_tags: item.emotion_tags,
      weight: item.weight,
      create_time: item.create_time,
      update_time: item.update_time,
    };
  }

  /**
   * 构造多层级条目快照（用于全层级操作、删除、合并溯源）
   */
  private snapshotEntries(
    entries: Array<{
      store: GradientLayerStore;
      layerConfig: GradientLayerConfig;
      item: GradientLayerItem;
    }>
  ): Array<Record<string, unknown>> {
    return entries.map((entry) => ({
      layer_id: entry.layerConfig.layer_id,
      ...this.snapshotItem(entry.item),
    }));
  }

  /**
   * 淘汰指定层最低权重的若干条目，并为每条被淘汰记忆写审计日志
   * 不改变 Store 公开 API，由 Service 统一承接溯源记录
   */
  private evictLowestWithAudit(
    store: GradientLayerStore,
    layerId: string,
    count: number
  ): number {
    if (count <= 0) return 0;
    const victims = store.getSortedByWeight().slice(0, count);
    for (const victim of victims) {
      this.logAudit('evict', victim.memory_id, {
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
   * 按 ID 查找所有命中层
   */
  private findMemoryEntries(memoryId: string): Array<{
    store: GradientLayerStore;
    layerConfig: GradientLayerConfig;
    item: GradientLayerItem;
  }> {
    const result: Array<{
      store: GradientLayerStore;
      layerConfig: GradientLayerConfig;
      item: GradientLayerItem;
    }> = [];
    this.forEachStore((store, layerConfig) => {
      const item = store.getItemById(memoryId);
      if (item) result.push({ store, layerConfig, item });
    });
    return result;
  }

  /**
   * 删除某 ID 在所有层级的条目，并记录删除前各层快照
   */
  private removeItemEverywhere(memoryId: string, reason = 'remove'): void {
    const entries = this.findMemoryEntries(memoryId);
    const removedItems = this.snapshotEntries(entries);

    this.forEachStore((store) => store.removeItem(memoryId));

    this.logAudit('remove', memoryId, {
      reason,
      removed_layers: entries.map((e) => e.layerConfig.layer_id),
      removed_items: removedItems,
    });
  }

  /**
   * 前置乐观写入：无判断，显式低权重
   * 权重取 weight.optimistic_add_weight，默认 30
   */
  addMemoryOptimistic(params: {
    content: string;
    role: 'user' | 'assistant';
    entity_tags?: string[];
    category_tags?: string[];
    emotion_tags?: string[];
  }): string {
    try {
      const config = this.store.getConfig();
      const w = config.weight.optimistic_add_weight;
      const id = this._executeAddMemory(params, w);
      this.logAudit('optimistic_add', id || 'filtered', { weight: w });
      this.metrics.inc('add_optimistic');
      return id;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] addMemoryOptimistic 异常:', err);
      return '';
    }
  }

  private _executeAddMemory(
    params: {
      content: string;
      role: 'user' | 'assistant';
      entity_tags?: string[];
      category_tags?: string[];
      emotion_tags?: string[];
    },
    calculatedWeight: number
  ): string {
    const config = this.store.getConfig();
    const bottomStore = this.getBottomStore();

    if (config.enable_filter && this.isUselessContent(params.content)) {
      console.debug('[GradientMemory] 无信息增量内容，已过滤');
      return '';
    }

    const memoryId = bottomStore.addItem({
      content: params.content,
      role: params.role,
      entity_tags: params.entity_tags ?? [],
      category_tags: params.category_tags ?? [],
      emotion_tags: params.emotion_tags ?? [],
      weight: calculatedWeight,
    });

    this.logAudit('add', memoryId, {
      source: 'executeAdd',
      layer_id: bottomStore.getConfig().layer_id,
      content: params.content,
      weight: calculatedWeight,
      role: params.role,
      entity_tags: params.entity_tags ?? [],
      category_tags: params.category_tags ?? [],
      emotion_tags: params.emotion_tags ?? [],
    });

    console.debug(`[GradientMemory] 新增记忆: ${memoryId}`);

    this.checkBottomCapacity();
    if (this.store.getConfig().migration?.enable_auto_trigger) {
      this.triggerMigrationAsync();
    }
    return memoryId;
  }

  /**
   * 原子更新能力
   * 原地修改（ID不变、层不变）：内容追加 + 权重增量
   * 硬校验：ID存在 + old_content 归一化一致；失败直接返回，不兜底
   */
  updateMemory(params: {
    memory_id: string;
    old_content?: string | undefined;
    new_content?: string | undefined;
    weight_delta?: number | undefined;
  }): UpdateMemoryResult {
    try {
      const { memory_id, old_content, new_content, weight_delta } = params;

      if (new_content === undefined && weight_delta === undefined) {
        this.metrics.inc('update_failed');
        return { status: 'failed', reason: 'empty_update' };
      }
      if (
        weight_delta !== undefined &&
        (typeof weight_delta !== 'number' || Number.isNaN(weight_delta))
      ) {
        this.metrics.inc('update_failed');
        return { status: 'failed', reason: 'invalid_delta' };
      }

      const entries = this.findMemoryEntries(memory_id);
      if (entries.length === 0) {
        this.metrics.inc('update_failed');
        return { status: 'failed', reason: 'id_not_found' };
      }

      if (old_content !== undefined) {
        const target = this.normalizeContent(old_content);
        const allMatch = entries.every((e) => this.normalizeContent(e.item.content) === target);
        if (!allMatch) {
          this.metrics.inc('update_failed');
          return { status: 'failed', reason: 'content_mismatch' };
        }
      }

      const beforeSnapshots = entries.map((entry) => ({
        layer_id: entry.layerConfig.layer_id,
        content: entry.item.content,
        weight: entry.item.weight,
        update_time: entry.item.update_time,
      }));

      for (const entry of entries) {
        const current = entry.item.content;
        const nextContent =
          new_content !== undefined
            ? current
              ? `${current};${new_content}`
              : new_content
            : current;
        const nextWeight =
          weight_delta !== undefined ? entry.item.weight + weight_delta : entry.item.weight;

        entry.store.updateItem(memory_id, {
          content: nextContent,
          weight: nextWeight,
        });
      }

      const first = entries[0]!;
      const updated = first.store.getItemById(memory_id)!;
      const afterSnapshots = entries.map((entry) => ({
        layer_id: entry.layerConfig.layer_id,
        content: entry.item.content,
        weight: entry.item.weight,
        update_time: entry.item.update_time,
      }));

      this.logAudit('update', memory_id, {
        old_content: beforeSnapshots.map((s) => s.content),
        new_content,
        final_content: updated.content,
        weight_delta,
        before: beforeSnapshots,
        after: afterSnapshots,
      });

      this.metrics.inc('update_success');

      return {
        status: 'success',
        memory_id,
        layer_id: first.layerConfig.layer_id,
        content: updated.content,
        weight: updated.weight,
      };
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] updateMemory 异常:', err);
      return { status: 'failed', reason: 'internal_error' };
    }
  }

  /**
   * 业务更新封装（给外部 AI 调用）
   * 权重增量仅允许配置的档位（默认 +10/-10/0）
   * 更新失败且带 new_content 时，走兜底低权重新增（权重 fallback_add_weight）
   */
  adjustMemory(params: {
    memory_id: string;
    old_content?: string | undefined;
    new_content?: string | undefined;
    weight_delta?: number | undefined;
    role?: 'user' | 'assistant' | undefined;
    entity_tags?: string[] | undefined;
    category_tags?: string[] | undefined;
    emotion_tags?: string[] | undefined;
  }): AdjustMemoryResult {
    try {
      const config = this.store.getConfig();
      const allowed = config.weight.adjust_weight_options ?? [10, -10, 0];

      if (params.weight_delta !== undefined && !allowed.includes(params.weight_delta)) {
        return { status: 'failed', reason: 'invalid_weight_delta' };
      }

      const updateRes = this.updateMemory({
        memory_id: params.memory_id,
        old_content: params.old_content,
        new_content: params.new_content,
        weight_delta: params.weight_delta,
      });

      if (updateRes.status === 'success') {
        this.logAudit('adjust', params.memory_id, {
          old_content: params.old_content,
          new_content: params.new_content,
          weight_delta: params.weight_delta,
          result_content: updateRes.content,
          result_weight: updateRes.weight,
        });
        this.metrics.inc('adjust_success');
        return { status: 'success', memory_id: params.memory_id };
      }

      if (params.new_content !== undefined) {
        const fallbackWeight = config.weight.fallback_add_weight;
        const newId = this._executeAddMemory(
          {
            content: params.new_content,
            role: params.role ?? 'user',
            entity_tags: params.entity_tags ?? [],
            category_tags: params.category_tags ?? [],
            emotion_tags: params.emotion_tags ?? [],
          },
          fallbackWeight
        );
        this.logAudit('fallback_add', newId, { reason: updateRes.reason, weight: fallbackWeight });
        this.metrics.inc('adjust_fallback');
        return {
          status: 'failed_fallback_added',
          new_memory_id: newId,
          reason: updateRes.reason,
        };
      }

      return { status: 'failed', reason: updateRes.reason };
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] adjustMemory 异常:', err);
      return { status: 'failed', reason: 'internal_error' };
    }
  }

  /**
   * 合并两条记忆（原子能力）
   * 规则：优先高层（fidelity_level 小），同层取高权重；ID 跟保留者走
   * 权重取最高；内容按 create_time 升序用 ; 拼接；标签并集；删除另一条
   */
  mergeMemories(idA: string, idB: string): MergeMemoryResult {
    try {
      if (idA === idB) {
        return { status: 'failed', reason: 'same_id' };
      }

      const entriesA = this.findMemoryEntries(idA);
      const entriesB = this.findMemoryEntries(idB);
      if (entriesA.length === 0 || entriesB.length === 0) {
        return { status: 'failed', reason: 'id_not_found' };
      }

      const pickTop = (entries: typeof entriesA) =>
        entries.reduce((best, cur) =>
          cur.layerConfig.fidelity_level < best.layerConfig.fidelity_level ? cur : best
        );
      const a = pickTop(entriesA);
      const b = pickTop(entriesB);

      let keep = a;
      let drop = b;
      if (a.layerConfig.fidelity_level > b.layerConfig.fidelity_level) {
        keep = b;
        drop = a;
      } else if (a.layerConfig.fidelity_level === b.layerConfig.fidelity_level) {
        if (b.item.weight > a.item.weight) {
          keep = b;
          drop = a;
        }
      }

      const keepBefore = this.snapshotItem(keep.item, keep.layerConfig.layer_id);
      const dropEntries = this.findMemoryEntries(drop.item.memory_id);
      const dropBefore = this.snapshotEntries(dropEntries);

      const [earlier, later] =
        a.item.create_time <= b.item.create_time ? [a.item, b.item] : [b.item, a.item];
      const mergedContent =
        earlier.content === later.content ? earlier.content : `${earlier.content};${later.content}`;

      const mergedWeight = Math.max(a.item.weight, b.item.weight);
      const mergedTags = {
        entity_tags: Array.from(new Set([...a.item.entity_tags, ...b.item.entity_tags])),
        category_tags: Array.from(new Set([...a.item.category_tags, ...b.item.category_tags])),
        emotion_tags: Array.from(new Set([...a.item.emotion_tags, ...b.item.emotion_tags])),
      };

      keep.store.updateItem(keep.item.memory_id, {
        content: mergedContent,
        weight: mergedWeight,
        ...mergedTags,
      });
      this.removeItemEverywhere(drop.item.memory_id, 'merge');

      const mergedResult = keep.store.getItemById(keep.item.memory_id);
      this.logAudit('merge', keep.item.memory_id, {
        kept_id: keep.item.memory_id,
        removed_id: drop.item.memory_id,
        kept_layer_id: keep.layerConfig.layer_id,
        removed_layers: dropEntries.map((e) => e.layerConfig.layer_id),
        keep_before: keepBefore,
        keep_after: mergedResult
          ? this.snapshotItem(mergedResult, keep.layerConfig.layer_id)
          : null,
        removed_before: dropBefore,
        merged_weight: mergedWeight,
        merged_content: mergedContent,
        merged_tags: mergedTags,
      });

      this.metrics.inc('merge');

      return {
        status: 'success',
        kept_id: keep.item.memory_id,
        removed_id: drop.item.memory_id,
        layer_id: keep.layerConfig.layer_id,
        weight: mergedWeight,
        content: mergedContent,
      };
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] mergeMemories 异常:', err);
      return { status: 'failed', reason: 'internal_error' };
    }
  }

  /**
   * 记忆加固业务封装
   * 写新（L1，权重=旧+confirm_boost）→ 合并原子删旧
   */
  boostMemory(params: {
    memory_id: string;
    new_content: string;
    role?: 'user' | 'assistant';
    entity_tags?: string[];
    category_tags?: string[];
    emotion_tags?: string[];
  }): BoostMemoryResult {
    try {
      const { memory_id, new_content } = params;
      if (!new_content || !new_content.trim()) {
        return { status: 'failed', reason: 'new_content_required' };
      }

      const entries = this.findMemoryEntries(memory_id);
      if (entries.length === 0) {
        return { status: 'failed', reason: 'id_not_found' };
      }
      const oldEntry = entries[0]!;
      const oldContent = oldEntry.item.content;
      const oldWeight = oldEntry.item.weight;
      const config = this.store.getConfig();
      const newWeight = Math.min(100, oldWeight + config.weight.confirm_boost);

      const newId = this._executeAddMemory(
        {
          content: new_content.trim(),
          role: params.role ?? (oldEntry.item.role as 'user' | 'assistant'),
          entity_tags: params.entity_tags ?? [],
          category_tags: params.category_tags ?? [],
          emotion_tags: params.emotion_tags ?? [],
        },
        newWeight
      );

      if (!newId) {
        return { status: 'failed', reason: 'add_failed' };
      }

      const merged = this.mergeMemories(newId, memory_id);
      if (merged.status !== 'success') {
        return { status: 'failed', reason: merged.reason ?? 'merge_failed' };
      }

      this.logAudit('boost', memory_id, {
        old_memory_id: memory_id,
        new_memory_id: newId,
        kept_id: merged.kept_id,
        removed_id: merged.removed_id,
        old_content: oldContent,
        new_content: new_content.trim(),
        old_weight: oldWeight,
        target_weight: newWeight,
        final_weight: merged.weight,
        final_content: merged.content,
      });

      this.metrics.inc('boost');
      return {
        status: 'success',
        new_memory_id: merged.kept_id,
        old_memory_id: memory_id,
      };
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] boostMemory 异常:', err);
      return { status: 'failed', reason: 'internal_error' };
    }
  }

  /**
   * 将检索结果格式化为带时间线的记忆档案
   */
  formatMemoriesForPrompt(items: Array<GradientLayerItem & { fidelity_level?: number }>): string {
    if (!items || items.length === 0) return '';

    const sorted = [...items].sort((a, b) => a.create_time - b.create_time);
    const lines = sorted.map((item) => {
      const date = new Date(item.create_time).toISOString().split('T')[0];
      let prefix = '';
      if (item.fidelity_level !== undefined && item.fidelity_level >= 4) {
        prefix = '印象里大概是：';
      } else if (item.fidelity_level === 3) {
        prefix = '我之前记下了：';
      }
      return `- [${date}] ${prefix}${item.content}`;
    });

    return `【系统记忆档案】（若存在前后不一致，请结合时间顺序自行判断）\n${lines.join('\n')}`;
  }

  /**
   * 全层级删除某条记忆（原子能力）
   */
  forgetMemory(memoryId: string): boolean {
    try {
      const entries = this.findMemoryEntries(memoryId);
      if (entries.length === 0) return false;

      const snapshots = this.snapshotEntries(entries);
      const layers = entries.map((e) => e.layerConfig.layer_id);

      this.removeItemEverywhere(memoryId, 'forget');
      this.logAudit('forget', memoryId, {
        layers,
        items: snapshots,
      });

      this.metrics.inc('forget');
      return true;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] forgetMemory 异常:', err);
      return false;
    }
  }

  // ========== 异步合并增强（后期增强） ==========

  /**
   * 手动执行一次合并增强扫描
   * 扫描最底层低权重记忆，匹配全层级中更高权重的同源记忆，调用 mergeMemories 合并
   * 持锁期间跳过；不依赖定时器，便于测试与运维手动整理
   */
  runMergeEnhanceOnce(): MergeEnhanceResult {
    try {
      const empty: MergeEnhanceResult = {
        scanned: 0,
        merged: 0,
        skipped: 0,
        failed: 0,
        merged_pairs: [],
      };

      if (this.migrationLocked) {
        console.debug('[GradientMemory] 迁移锁持有中，合并增强跳过');
        return empty;
      }

      const config = this.store.getConfig();
      const enhance = config.merge_enhance ?? {
        enable: false,
        scan_interval_ms: 300000,
        low_weight_threshold: 30,
        similarity_threshold: 0.8,
        max_batch: 10,
        candidate_top_n: 5,
      };

      const result: MergeEnhanceResult = { ...empty };

      const bottomStore = this.getBottomStore();
      const lowItems = bottomStore
        .getList()
        .filter((item) => item.weight <= enhance.low_weight_threshold)
        .slice(0, enhance.max_batch);

      for (const lowItem of lowItems) {
        result.scanned += 1;

        const scanned = this.getMemoryById(lowItem.memory_id);
        if (!scanned || scanned.weight > enhance.low_weight_threshold) {
          result.skipped += 1;
          continue;
        }

        let bestCandidate: GradientLayerItem | null = null;
        let bestWeight = -1;
        let bestFidelity = Number.MAX_SAFE_INTEGER;

        for (const layerConfig of config.layers) {
          const layerStore = this.store.getLayerStore(layerConfig.layer_id);
          if (!layerStore) continue;
          for (const cand of layerStore.getList()) {
            if (cand.memory_id === scanned.memory_id) continue;
            if (cand.weight <= scanned.weight) continue;

            const entityOverlap = scanned.entity_tags.some((tag) =>
              cand.entity_tags.some((ct) => ct.toLowerCase() === tag.toLowerCase())
            );
            const similarity = this.calculateSimilarity(scanned.content, cand.content);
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

        const merged = this.mergeMemories(bestCandidate.memory_id, scanned.memory_id);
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
        this.metrics.inc('merge_enhance_scanned', result.scanned);
        if (result.merged > 0) this.metrics.inc('merge_enhance_merged', result.merged);
        console.debug(
          `[GradientMemory] 合并增强扫描完成：扫描 ${result.scanned}，合并 ${result.merged}，跳过 ${result.skipped}，失败 ${result.failed}`
        );
      }
      return result;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] runMergeEnhanceOnce 异常:', err);
      return { scanned: 0, merged: 0, skipped: 0, failed: 0, merged_pairs: [] };
    }
  }

  /**
   * 启动定时合并增强（受 merge_enhance.enable 控制）
   * @returns true 表示已启动；false 表示配置未启用
   */
  startMergeEnhance(intervalMs?: number): boolean {
    try {
      const cfg = this.store.getConfig().merge_enhance;
      if (!cfg || !cfg.enable) {
        console.debug('[GradientMemory] merge_enhance 未启用，启动被拒绝');
        return false;
      }

      if (this.mergeEnhanceTimer) {
        clearInterval(this.mergeEnhanceTimer);
        this.mergeEnhanceTimer = null;
      }

      const interval = intervalMs ?? cfg.scan_interval_ms ?? 300000;
      this.mergeEnhanceTimer = setInterval(() => {
        this.runMergeEnhanceOnce();
      }, interval);

      (this.mergeEnhanceTimer as unknown as { unref?: () => void }).unref?.();
      console.debug(`[GradientMemory] 合并增强定时器已启动，间隔 ${interval}ms`);
      return true;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] startMergeEnhance 异常:', err);
      return false;
    }
  }

  /**
   * 停止定时合并增强
   */
  stopMergeEnhance(): void {
    if (this.mergeEnhanceTimer) {
      clearInterval(this.mergeEnhanceTimer);
      this.mergeEnhanceTimer = null;
      console.debug('[GradientMemory] 合并增强定时器已停止');
    }
  }

  // ========== 迁移逻辑（迁移锁 + 按层） ==========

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
    const config = this.store.getConfig();
    const sourceStore = this.store.getLayerStore(layerId);
    if (!sourceStore) throw new Error(`[内部错误] 层级「${layerId}」存储不存在`);
    const sourceConfig = sourceStore.getConfig();
    const targetLayerId = sourceConfig.upper_layer;

    const before = this.getUsage();

    // 顶层：满容淘汰最低权重
    if (!targetLayerId) {
      const usage = sourceStore.getUsage();
      const overflow = usage.count - sourceConfig.max_count;
      let evicted = 0;
      if (overflow > 0) {
        evicted = this.evictLowestWithAudit(sourceStore, layerId, overflow);
        console.debug(
          `[GradientMemory] 顶层 ${layerId} 溢出，淘汰 ${evicted} 条最低权重记忆`
        );
        if (evicted > 0) this.metrics.inc('migrate_evicted_count', evicted);
      }
      return {
        migrated: evicted,
        migrated_ids: [],
        mappings: [],
        source_layer: layerId,
        target_layer: '',
        before,
        after: this.getUsage(),
        stopped_reason: evicted > 0 ? 'target_full' : 'not_triggered',
      };
    }

    const targetStore = this.store.getLayerStore(targetLayerId);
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

      // 目标层生成新的 memory_id，不在记忆本体存来源指针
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

      this.logAudit('migrate', newId, {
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
      this.metrics.inc('migrate_migrated_count', migratedIds.length);
    }

    if (targetConfig.upper_layer === null) {
      const targetUsage = targetStore.getUsage();
      if (targetUsage.count > targetConfig.max_count) {
        const overflowCount = targetUsage.count - targetConfig.max_count;
        const evictedCount = this.evictLowestWithAudit(targetStore, targetLayerId, overflowCount);
        console.debug(
          `[GradientMemory] ${targetLayerId} 层溢出，淘汰 ${evictedCount} 条最低权重记忆`
        );
        if (evictedCount > 0) this.metrics.inc('migrate_evicted_count', evictedCount);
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
      after: this.getUsage(),
      stopped_reason: stoppedReason,
    };
  }

  /**
   * 异步触发迁移（全局锁、按层顺序、等锁跳过）
   */
  triggerMigrationAsync(): boolean {
    try {
      if (this.migrationLocked) {
        console.debug('[GradientMemory] 迁移进行中，本次触发跳过（允许超容等待）');
        this.metrics.inc('migrate_skipped');
        return false;
      }

      const holdStart = performance.now();
      this.migrationLocked = true;
      void (async () => {
        await Promise.resolve();
        try {
          // ===== 多轮级联迁移逻辑（必须保留，不要用注释占位） =====
          const config = this.store.getConfig();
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
              const store = this.store.getLayerStore(layer.layer_id);
              if (!store) continue;
              const usage = store.getUsage();
              const isTop = layer.upper_layer === null;
              const shouldRun = isTop
                ? usage.count > layer.max_count
                : usage.should_trigger_migration;

              if (shouldRun) {
                this.migrateLayerUpInternal(layer.layer_id);
                migratedAny = true;
                break; // 一次只处理一层，重新从底层开始检查
              }
            }

            if (!migratedAny) break;
          }
          // ===== 多轮级联迁移逻辑结束 =====
        } catch (err) {
          console.error('[GradientMemory] 异步迁移异常：', err);
        } finally {
          this.migrationLocked = false;
          this.metrics.recordLockHold(performance.now() - holdStart);
        }
      })();

      this.metrics.inc('migrate_triggered');
      return true;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] triggerMigrationAsync 异常:', err);
      return false;
    }
  }

  /**
   * [修改] 同步 migrateUp 保留兼容，底层迁移并尊重全局锁
   */
  migrateUp(options?: { purify?: PurifyHook }): MigrationResult {
    try {
      const start = performance.now();
      const result = this._migrateUpInternal(options);
      this.metrics.recordMigrate(performance.now() - start);
      return result;
    } catch (err) {
      this.metrics.inc('internal_error');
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

  // 原 migrateUp 方法体迁入，逻辑不变
  private _migrateUpInternal(options?: { purify?: PurifyHook }): MigrationResult {
    const bottomConfig = this.store.getConfig().layers.find((l) => l.lower_layer === null);
    if (!bottomConfig) throw new Error('[配置错误] 未找到最底层配置');

    if (this.migrationLocked) {
      const before = this.getUsage();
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

    this.migrationLocked = true;
    try {
      return this.migrateLayerUpInternal(bottomConfig.layer_id, options);
    } finally {
      this.migrationLocked = false;
    }
  }
}
