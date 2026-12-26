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
import type { MetricsSnapshot, OperationMetrics, StorageMetrics } from '../types/metrics.types.js';
import { MemoryAuditLogger } from './audit-logger.js';
import { searchAcrossLayers } from './gradient-search.helper.js';
import { MergeEnhanceEngine } from './gradient-merge-enhance.engine.js';
import { GradientMigrationEngine } from './gradient-migration.engine.js';
import { detectConflicts } from './conflict-detector.js';
import {
  findSupersededItem,
  hasSupersedeMarker,
  isSupersedeDetectionEnabled,
} from './supersede-detector.js';
import type {
  ConflictPair,
  ListConflictsParams,
  ListInvalidatedParams,
  InvalidatedMemoryItem,
  AsOfSearchResult,
} from '../types/gradient-memory.types.js';

/** T-04（v0.8.5）：asOf 非法（非有限数字 / 非法日期 / 非绝对时间字符串）时抛出，不静默返回空结果 */
export class InvalidAsOfError extends Error {
  readonly input: unknown;
  constructor(input: unknown, message?: string) {
    super(message ?? `Invalid asOf time: ${String(input)}`);
    this.name = 'InvalidAsOfError';
    this.input = input;
  }
}

/**
 * 解析 asOf 为毫秒时间戳（只收绝对时间：number(ms) / Date / 可被 Date.parse 识别的字符串）。
 * 非法 → 抛 InvalidAsOfError。
 */
export function parseAsOfTimestamp(asOf: number | string | Date): number {
  let ms: number;
  if (typeof asOf === 'number') {
    ms = asOf;
  } else if (asOf instanceof Date) {
    ms = asOf.getTime();
  } else if (typeof asOf === 'string') {
    const s = asOf.trim();
    if (!s) throw new InvalidAsOfError(asOf, 'Invalid asOf time: empty string');
    ms = Date.parse(s);
  } else {
    throw new InvalidAsOfError(asOf);
  }
  if (!Number.isFinite(ms)) {
    throw new InvalidAsOfError(asOf, `Invalid asOf time: ${String(asOf)}`);
  }
  return ms;
}

/**
 * 梯度记忆业务层：配置驱动的多层级写入、检索、迁移、权重管理
 * 所有层级逻辑通用，无硬编码层级名称，新增层级仅需补充配置
 */
export class GradientMemoryService {
  private store: GradientMemoryStore;
  private migrationEngine: GradientMigrationEngine;
  // 异步合并增强定时器
  private mergeEnhanceEngine: MergeEnhanceEngine;
  // 技能记忆域：独立的 Service 实例，复用全部现有逻辑
  private skillService: GradientMemoryService | null = null;
  // 内存监控指标收集器
  private metrics: MemoryMetrics = new MemoryMetrics();
  private auditLogger: MemoryAuditLogger;
  /** 默认 purify 钩子（v0.8.0）；自动迁移与未显式传 purify 的调用回落到此钩子 */
  private defaultPurifyHook: PurifyHook | null = null;
  /**
   * 迁移映射：old_id → new_id（Q1，v0.8.1）
   * 迁移会在目标层生成新 ID 并删除旧条目；调用方若仍持有旧 ID，
   * 需能经此映射解析到当前条目（纠正/加固/遗忘/调整等按 ID 的操作）。
   */
  private migrationIdMap: Map<string, string> = new Map();

  /** Q1：记录一条迁移映射（old_id → new_id），由迁移引擎在迁移完成后回调 */
  recordMigrationMapping(oldId: string, newId: string): void {
    if (!oldId || !newId || oldId === newId) return;
    this.migrationIdMap.set(oldId, newId);
  }

  /**
   * Q1：把可能已经迁移过的 ID 解析到当前条目 ID（链式追踪：A→B→C）
   * - 未发生迁移的 ID 原样返回
   * - 链过深或形成环时返回当前可达的最后节点，避免死循环
   */
  resolveMemoryId(memoryId: string): string {
    let cur = memoryId;
    const seen = new Set<string>([cur]);
    for (let i = 0; i < 32; i++) {
      const next = this.migrationIdMap.get(cur);
      if (!next || seen.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur;
  }

  constructor(store: GradientMemoryStore, skillStore?: GradientMemoryStore) {
    this.store = store;
    this.auditLogger = new MemoryAuditLogger(
      () => this.store.getConfig().audit_log?.enable === true
    );

    this.migrationEngine = new GradientMigrationEngine({
      store: this.store,
      getUsage: () => this.getUsage(),
      logAudit: (action, memoryId, detail) => this.logAudit(action, memoryId, detail),
      incMetric: (key, value) => {
        if (value === undefined) this.metrics.inc(key);
        else this.metrics.inc(key, value);
      },
      recordMigrate: (durationMs) => this.metrics.recordMigrate(durationMs),
      recordLockHold: (durationMs) => this.metrics.recordLockHold(durationMs),
      getDefaultPurifyHook: () => this.defaultPurifyHook,
      registerMigrationMapping: (oldId, newId) => this.recordMigrationMapping(oldId, newId),
    });

    this.mergeEnhanceEngine = new MergeEnhanceEngine({
      store: this.store,
      isMigrationLocked: () => this.migrationEngine.isLocked(),
      getBottomStore: () => this.getBottomStore(),
      getMemoryById: (id) => this.getMemoryById(id),
      mergeMemories: (a, b) => this.mergeMemories(a, b),
      calculateSimilarity: (a, b) => this.calculateSimilarity(a, b),
      incMetric: (key, value) => {
        if (value === undefined) this.metrics.inc(key);
        else this.metrics.inc(key, value);
      },
    });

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

  /**
   * v0.8.1：记录一次 LLM 调用及其是否降级（供 getMetrics().operations.llm_* 可观测）
   * @param kind 调用类别：write_judge / migrate_purify / search_expand
   * @param ok true=成功（非降级），false=失败/降级
   */
  recordLlmMetric(kind: 'write_judge' | 'migrate_purify' | 'search_expand', ok: boolean): void {
    this.metrics.inc('llm_calls');
    const callsKey = `llm_${kind}_calls` as keyof OperationMetrics;
    this.metrics.inc(callsKey);
    if (!ok) {
      this.metrics.inc('llm_fallbacks');
      const fbKey = `llm_${kind}_fallbacks` as keyof OperationMetrics;
      this.metrics.inc(fbKey);
    }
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
    /** W18：可选权重系数（应用在 calcInitialWeight 结果上并 clamp 0-100；未传=1） */
    weight_factor?: number;
  }): string {
    try {
      const start = performance.now();
      const baseWeight = this.calcInitialWeight({
        weight: params.weight,
        emotion_tags: params.emotion_tags,
        is_user_active: params.role === 'user',
      });
      const calculatedWeight =
        params.weight_factor !== undefined && params.weight_factor !== null
          ? Math.max(0, Math.min(100, Math.round(baseWeight * params.weight_factor)))
          : baseWeight;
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
      /**
       * W17（DfF T-02）：默认 false = 排除 invalidated_at 非空的已失效条目；
       * true = 历史取回（含已失效条目，条目保留 valid_from / invalidated_at 原值）
       */
      include_invalidated?: boolean;
      /** 方案 C（双路召回）：第二套查询特征，两路分层打分后按 score 取高合并去重 */
      secondary_features?: MatchQueryFeatures;
    }
  ): SearchResult {
    try {
      const start = performance.now();
      const result = searchAcrossLayers(this.store, query, options);
      // X-02（DfF-Spec，W15）：检索结果旁挂结构化矛盾对；无冲突时不输出 conflicts 键
      const conflicts = this.detectSearchConflicts(result.items);
      if (conflicts) result.conflicts = conflicts;
      this.metrics.inc('search_general');
      this.metrics.recordSearch(performance.now() - start);
      return result;
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] search 异常:', err);
      return this.emptySearchResult();
    }
  }

  // ========== X-02（DfF-Spec，W15）：结构化矛盾对 ==========

  // ========== T-04（v0.8.5 / SPEC SHOULD）：时间点历史查询 ==========

  /**
   * 查询某个绝对时间点 asOf 的有效事实（历史视图）。
   * 有效区间 [from, to)：from = valid_from ?? create_time，to = invalidated_at ?? ∞；
   * asOf == from 视为有效，asOf == to 视为已失效（不返回）。
   * 返回 SearchResult + as_of + historical:true；条目保留 valid_from / invalidated_at 原值。
   * 非法 asOf 抛 InvalidAsOfError；检索过程异常仍按既有风格返回空结果（带 as_of/historical）。
   * 只做通用域；options.features 透传给检索（查询扩展特征不丢）。
   */
  searchAsOf(
    query: string,
    asOf: number | string | Date,
    options?: {
      top_n?: number;
      only_bottom?: boolean;
      filter_role?: 'user' | 'assistant';
      features?: MatchQueryFeatures;
    }
  ): AsOfSearchResult {
    // 非法 asOf 必须抛出（不能被下面的整体 catch 吞成空结果）
    const asOfTs = parseAsOfTimestamp(asOf);
    try {
      const start = performance.now();
      const searchOptions: {
        top_n?: number;
        only_bottom?: boolean;
        filter_role?: 'user' | 'assistant';
        features?: MatchQueryFeatures;
        as_of: number;
      } = { as_of: asOfTs };
      if (options?.top_n !== undefined) searchOptions.top_n = options.top_n;
      if (options?.only_bottom !== undefined) searchOptions.only_bottom = options.only_bottom;
      if (options?.filter_role !== undefined) searchOptions.filter_role = options.filter_role;
      if (options?.features !== undefined) searchOptions.features = options.features;
      const result = searchAcrossLayers(this.store, query, searchOptions);
      const conflicts = this.detectSearchConflicts(result.items);
      if (conflicts) result.conflicts = conflicts;
      this.metrics.inc('search_general');
      this.metrics.recordSearch(performance.now() - start);
      return { ...result, as_of: asOfTs, historical: true };
    } catch (err) {
      this.metrics.inc('internal_error');
      console.error('[GradientMemory] searchAsOf 异常:', err);
      return { total: 0, items: [], layer_counts: {}, as_of: asOfTs, historical: true };
    }
  }

  /** 仅对检索命中条目做两两冲突检测；无冲突返回 undefined（不输出 conflicts 键） */
  private detectSearchConflicts(items: GradientLayerItem[]): ConflictPair[] | undefined {
    try {
      const cfg = this.store.getConfig().conflict_detection;
      return detectConflicts(items, { opposite_words_map: cfg.opposite_words_map });
    } catch (err) {
      console.error('[GradientMemory] 冲突检测异常:', err);
      return undefined;
    }
  }

  /**
   * X-02（W15）：独立查询当前有效条目之间的结构化矛盾对
   * @param params layer_id 可选限定层；limit 可选最多返回条数（默认 50）
   * @returns ConflictPair[]（无冲突返回空数组）
   */
  listConflicts(params?: ListConflictsParams): ConflictPair[] {
    try {
      const config = this.store.getConfig();
      const cfg = config.conflict_detection;
      const layerId = params?.layer_id;
      const limit = params?.limit ?? 50;
      let items: GradientLayerItem[];
      if (layerId) {
        const layerConfig = config.layers.find((l) => l.layer_id === layerId);
        const layerStore = layerConfig ? this.store.getLayerStore(layerConfig.layer_id) : null;
        items = layerStore ? [...layerStore.getList()] : [];
      } else {
        items = [];
        for (const layerConfig of config.layers) {
          const s = this.store.getLayerStore(layerConfig.layer_id);
          if (s) items.push(...s.getList());
        }
      }
      const pairs = detectConflicts(items, { opposite_words_map: cfg.opposite_words_map }) ?? [];
      return limit >= 0 ? pairs.slice(0, limit) : pairs;
    } catch (err) {
      console.error('[GradientMemory] listConflicts 异常:', err);
      return [];
    }
  }

  /**
   * W17（DfF T-02）：历史取回——列出已失效条目（invalidated_at 非空）
   * - 服务层公开入口（不再只留在 store 层）；read-only
   * - 条目保留 valid_from / invalidated_at 原值，另附 layer_id
   * - 排序：invalidated_at 降序（最近失效在前），同值按 create_time 降序
   * @param params layer_id 可选限定层；limit 可选最多返回条数（默认 50）
   */
  listInvalidated(params?: ListInvalidatedParams): InvalidatedMemoryItem[] {
    try {
      const config = this.store.getConfig();
      const layerId = params?.layer_id;
      const limit = params?.limit ?? 50;
      const result: InvalidatedMemoryItem[] = [];

      const collect = (layerConfigId: string): void => {
        const layerStore = this.store.getLayerStore(layerConfigId);
        if (!layerStore) return;
        for (const it of layerStore.getList()) {
          if (it.invalidated_at === undefined || it.invalidated_at === null) continue;
          result.push({ ...it, layer_id: layerConfigId });
        }
      };

      if (layerId) {
        const layerConfig = config.layers.find((l) => l.layer_id === layerId);
        if (layerConfig) collect(layerConfig.layer_id);
      } else {
        for (const layerConfig of config.layers) collect(layerConfig.layer_id);
      }

      result.sort((a, b) => {
        const ai = a.invalidated_at ?? 0;
        const bi = b.invalidated_at ?? 0;
        if (bi !== ai) return bi - ai;
        return b.create_time - a.create_time;
      });
      return limit >= 0 ? result.slice(0, limit) : result;
    } catch (err) {
      console.error('[GradientMemory] listInvalidated 异常:', err);
      return [];
    }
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
  boostMemoryWeight(memoryId: string): void {
    const entries = this.findMemoryEntries(memoryId);
    if (entries.length === 0) {
      if (this.skillService && this.skillService.getLocalMemoryById(memoryId)) {
        this.skillService.boostMemoryWeight(memoryId);
        return;
      }
      console.debug(`[GradientMemory] 权重加固跳过：记忆 ${memoryId} 不存在`);
      return;
    }

    const config = this.store.getConfig();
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
      if (this.skillService && this.skillService.getLocalMemoryById(memoryId)) {
        this.skillService.resetMemoryWeight(memoryId, newContent);
        return;
      }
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
   * 仅在当前实例本域按 ID 查找（不含技能域）
   */
  private getLocalMemoryById(memoryId: string): GradientLayerItem | null {
    for (const layerConfig of this.store.getConfig().layers) {
      const store = this.store.getLayerStore(layerConfig.layer_id);
      const item = store?.getItemById(memoryId);
      if (item) return item;
    }
    return null;
  }

  /**
   * 根据ID全层级查找记忆：先本域，未命中再查技能域
   */
  getMemoryById(memoryId: string): GradientLayerItem | null {
    const local = this.getLocalMemoryById(memoryId);
    if (local) return local;
    if (this.skillService) {
      return this.skillService.getLocalMemoryById(memoryId);
    }
    return null;
  }

  /**
   * 全层级更新记忆内容
   */
  updateMemoryContent(memoryId: string, newContent: string): void {
    if (this.findMemoryEntries(memoryId).length === 0) {
      if (this.skillService && this.skillService.getLocalMemoryById(memoryId)) {
        this.skillService.updateMemoryContent(memoryId, newContent);
        return;
      }
    }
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
    if (this.findMemoryEntries(memoryId).length === 0) {
      if (this.skillService && this.skillService.getLocalMemoryById(memoryId)) {
        this.skillService.setMemoryWeight(memoryId, weight);
        return;
      }
    }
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

  /**
   * Q1（v0.8.1）：设置记忆的遗忘/屏蔽状态（跨域）
   * suppressed=true → 检索不召回（独立于权重阈值的硬状态）
   * suppressed=false → 解除屏蔽
   */
  setMemorySuppressed(memoryId: string, suppressed: boolean): void {
    if (this.findMemoryEntries(memoryId).length === 0) {
      if (this.skillService && this.skillService.getLocalMemoryById(memoryId)) {
        this.skillService.setMemorySuppressed(memoryId, suppressed);
        return;
      }
    }
    this.forEachStore((store) => {
      store.setSuppressed(memoryId, suppressed);
    });
    console.debug(`[GradientMemory] 记忆屏蔽状态设置: ${memoryId} → suppressed=${suppressed}`);
  }

  getConfig() {
    return this.store.getConfig();
  }

  /**
   * 设置默认 purify 钩子（v0.8.0）
   * - 自动迁移触发时使用该钩子（支持异步，LLM 提纯）
   * - 手动 migrateUp / migrateSkillUp 未传 purify 时也回落到该钩子
   * - 传 null 清除
   */
  setDefaultPurifyHook(hook: PurifyHook | null): void {
    this.defaultPurifyHook = hook;
    // Q3（v0.8.1）：技能域是独立 Service 实例，必须同步继承默认 purify 钩子，
    // 否则技能域自动迁移不会走 LLM 提纯。
    if (this.skillService) {
      this.skillService.setDefaultPurifyHook(hook);
    }
  }

  getDefaultPurifyHook(): PurifyHook | null {
    return this.defaultPurifyHook;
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
    // Q3：新挂载的技能域 Service 继承主 Service 当前的默认 purify 钩子
    if (this.defaultPurifyHook) {
      this.skillService.setDefaultPurifyHook(this.defaultPurifyHook);
    }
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
      /** W17（DfF T-02）：默认排除已失效条目；true = 历史取回 */
      include_invalidated?: boolean;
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
      /** W17（DfF T-02）：默认排除已失效条目；true = 历史取回 */
      include_invalidated?: boolean;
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
   * 先判后写：无效内容过滤在写入前完成（与 _executeAddMemory 顺序对齐）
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

      // 先判：无效内容过滤（避免先写入再删除）
      if (config.enable_filter && this.isUselessContent(params.content)) {
        this.metrics.inc('add_filtered');
        return '';
      }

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
          // T-03（DfF-Spec，W15）：若命中的候选已被取代（invalidated_at 非空），不再作为变更对象
          // （只针对当前有效条目做去重/变更判定；历史条目保留可查）
          if (oldMem.invalidated_at !== undefined && oldMem.invalidated_at !== null) continue;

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
            // T-03（§2.2）：完全一致不新建、不置失效，返回原 id（沿用既有"重复提及提权"行为）
            if (oldMem.content === params.content) {
              const before = this.snapshotEntries(this.findMemoryEntries(oldMem.memory_id));
              this.forEachStore((store) => {
                store.addWeight(oldMem.memory_id, 10);
              });
              const after = this.snapshotEntries(this.findMemoryEntries(oldMem.memory_id));
              this.logAudit('dedup_refresh', oldMem.memory_id, {
                reason: 'exact_duplicate',
                similarity,
                old_memory_id: oldMem.memory_id,
                new_memory_id: oldMem.memory_id,
                old_content: oldMem.content,
                new_content: params.content,
                weight_delta: 10,
                before,
                after,
              });
              this.metrics.inc('add_dedup');
              return oldMem.memory_id;
            }
            // T-03（§2.1）：相似但内容不同 → 旧条目标记失效（保留原文/ID/时间/权重），新建条目承载新内容
            const now = Date.now();
            const oldId = oldMem.memory_id;
            const bottomStore = this.getBottomStore();
            const newId = bottomStore.addItem({
              content: params.content,
              role: params.role,
              entity_tags: params.entity_tags ?? [],
              category_tags: params.category_tags ?? [],
              emotion_tags: params.emotion_tags ?? [],
              weight: calculatedWeight,
              valid_from: now,
              invalidated_at: null,
            });
            this.forEachStore((store) => {
              store.markInvalidated(oldId, now);
            });
            const before = this.snapshotEntries(this.findMemoryEntries(oldId));
            const after = this.snapshotEntries(this.findMemoryEntries(newId));
            this.logAudit('dedup_refresh', oldId, {
              reason: 'high_similarity',
              similarity,
              old_memory_id: oldId,
              new_memory_id: newId,
              old_content: oldMem.content,
              new_content: params.content,
              weight_delta: 0,
              before,
              after,
            });
            console.debug(`[GradientMemory] 高度相似记忆变更：旧 ${oldId} 失效，新 ${newId}`);
            this.checkBottomCapacity();
            if (this.store.getConfig().migration?.enable_auto_trigger) {
              this.triggerMigrationAsync();
            }
            this.metrics.inc('add_dedup');
            return newId;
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
        // T-01（DfF-Spec，W15）：写入时刻即生效；当前有效
        valid_from: Date.now(),
        invalidated_at: null,
      });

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
  private snapshotItem(item: GradientLayerItem, layerId?: string): Record<string, unknown> {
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
      // T-01（DfF-Spec，W15）：写入时刻即生效；当前有效（invalidated_at=null）
      valid_from: Date.now(),
      invalidated_at: null,
    });

    // W16（DfF-Spec T-01/T-03）：生产写入路径的取代检测（纯规则；enabled=false 时完全跳过）
    this.applySupersedeDetection(params.content, memoryId, config);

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
    // Q2（v0.8.1）：写入提交点的容量保护 —— 加入后若超过 max_count（硬上限），
    // 且未处于迁移在途状态，则同步触发一次整理（不依赖后台异步任务，守卫容量不变量）；
    // 若迁移正在途中，triggerMigrationAsync 会把本次触发排队，结束后补发（pendingRetrigger）。
    if (this.store.getConfig().migration?.enable_auto_trigger) {
      const bottomUsage = bottomStore.getUsage();
      const bottomMax = bottomStore.getConfig().max_count;
      if (bottomUsage.count > bottomMax && !this.migrationEngine.isLocked()) {
        console.warn(
          `[GradientMemory] 写入达到硬上限(${bottomUsage.count}/${bottomMax})，同步触发容量整理`
        );
        this.migrateUp();
      }
      this.triggerMigrationAsync();
    }
    return memoryId;
  }

  /**
   * W16（DfF-Spec T-01/T-03）：生产写入路径的取代检测（纯规则）
   * - 独立开关 config.supersede_detection.enabled（默认 true）；显式 false 直接返回（行为同 spec-ref-v0）
   * - 先做超轻量「变更信号词」正则；无信号立即返回（快路径几乎零开销）
   * - 命中信号再按属性词匹配当前有效旧条目；仅当恰好唯一命中才标记旧条目 invalidated_at
   *   （保守：宁可漏判，不误标有效记忆）
   */
  private applySupersedeDetection(
    newContent: string,
    newMemoryId: string,
    config: ReturnType<GradientMemoryStore['getConfig']>
  ): void {
    const supCfg = config.supersede_detection;
    if (!supCfg || supCfg.enabled === false) return;
    if (!hasSupersedeMarker(newContent, supCfg)) return;

    // 收集所有层的当前有效条目（不含刚写入的新条目自身）
    const candidates: Array<{
      memory_id: string;
      content: string;
      invalidated_at?: number | null;
      entity_tags?: string[];
      layer_id: string;
    }> = [];
    for (const layerConfig of config.layers) {
      const layerStore = this.store.getLayerStore(layerConfig.layer_id);
      if (!layerStore) continue;
      for (const it of layerStore.getList()) {
        if (it.memory_id === newMemoryId) continue;
        candidates.push({
          memory_id: it.memory_id,
          content: it.content,
          invalidated_at: it.invalidated_at ?? null,
          entity_tags: it.entity_tags ?? [],
          layer_id: layerConfig.layer_id,
        });
      }
    }

    const hit = findSupersededItem(newContent, candidates, supCfg);
    if (!hit) return;
    const oldId = hit.item.memory_id;
    const now = Date.now();
    this.forEachStore((store) => {
      store.markInvalidated(oldId, now);
    });
    this.logAudit('supersede', oldId, {
      reason: 'same_attribute_new_value',
      attribute: hit.attribute,
      old_memory_id: oldId,
      new_memory_id: newMemoryId,
      old_content: hit.item.content,
      new_content: newContent,
    });
    console.debug(`[GradientMemory] 取代检测：旧 ${oldId} 标记失效（属性「${hit.attribute}」）`);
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
        if (this.skillService && this.skillService.getLocalMemoryById(memory_id)) {
          return this.skillService.updateMemory(params);
        }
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

      if (this.skillService && this.skillService.getLocalMemoryById(params.memory_id)) {
        if (this.findMemoryEntries(params.memory_id).length === 0) {
          return this.skillService.adjustMemory(params);
        }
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
        if (this.skillService && this.skillService.getLocalMemoryById(memory_id)) {
          return this.skillService.boostMemory(params);
        }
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
      if (entries.length === 0) {
        if (this.skillService && this.skillService.getLocalMemoryById(memoryId)) {
          return this.skillService.forgetMemory(memoryId);
        }
        return false;
      }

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

  // ========== 异步合并增强（委托引擎） ==========

  runMergeEnhanceOnce(): MergeEnhanceResult {
    return this.mergeEnhanceEngine.runOnce();
  }

  startMergeEnhance(intervalMs?: number): boolean {
    return this.mergeEnhanceEngine.start(intervalMs);
  }

  stopMergeEnhance(): void {
    this.mergeEnhanceEngine.stop();
  }

  // ========== 迁移逻辑（委托引擎） ==========
  triggerMigrationAsync(options?: { purify?: PurifyHook }): boolean {
    return this.migrationEngine.triggerMigrationAsync(options);
  }

  migrateUp(options?: { purify?: PurifyHook }): MigrationResult {
    return this.migrationEngine.migrateUp(options);
  }
}
