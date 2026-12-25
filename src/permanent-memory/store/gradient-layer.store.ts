import type {
  GradientLayerConfig,
  GradientLayerItem,
  LayerUsage,
  MatchResult,
  MatchQueryFeatures,
  MatchDimWeights,
  DimensionScore,
  ScoredMatchResult,
} from '../types/gradient-layer.types.js';

interface LowerCache {
  content: string;
  entity_tags: string[];
  category_tags: string[];
  /** 预计算的 dedup entity key（小写、排序、| 拼接） */
  dedup_entity_key: string;
  /** 预计算的 dedup content key（前 50 字符 trim） */
  dedup_content_key: string;
}

/**
 * 通用梯度层级存储基类
 * 纯数据层实现，收拢所有层级共有的增删改查、排序、检索、权重操作、容量管理能力
 * 所有层级共用同一套核心逻辑，差异全部通过配置参数体现
 * 保真等级为层级固有属性，由配置统一管理，不在单条记忆中重复存储
 */
export class GradientLayerStore {
  private config: GradientLayerConfig;
  private items: GradientLayerItem[];
  private lowerCache = new Map<string, LowerCache>();

  constructor(config: GradientLayerConfig) {
    this.config = config;
    this.items = [];
  }

  // ========== 小写缓存（检索用，避免每次查询重复 toLowerCase 与数组分配） ==========
  private buildLowerCache(item: GradientLayerItem): LowerCache {
    const lowerTags = item.entity_tags.map((t) => t.toLowerCase());
    return {
      content: item.content.toLowerCase(),
      entity_tags: lowerTags,
      category_tags: item.category_tags.map((t) => t.toLowerCase()),
      dedup_entity_key: [...lowerTags].sort().join('|'),
      dedup_content_key: item.content.slice(0, 50).trim(),
    };
  }

  private getLowerCache(item: GradientLayerItem): LowerCache {
    let entry = this.lowerCache.get(item.memory_id);
    if (!entry) {
      entry = this.buildLowerCache(item);
      this.lowerCache.set(item.memory_id, entry);
    }
    return entry;
  }

  // ========== 新增 ==========
  /**
   * 新增记忆条目
   * @param item 待新增条目，create_time/update_time 自动生成，memory_id 可选传入
   * @returns 生成的条目ID
   */
  addItem(
    item: Omit<GradientLayerItem, 'create_time' | 'update_time' | 'memory_id'> &
      Partial<Pick<GradientLayerItem, 'create_time' | 'update_time' | 'memory_id'>>
  ): string {
    const now = Date.now();
    const memoryId =
      item.memory_id || `${this.config.id_prefix}_${now}_${Math.random().toString(36).slice(2, 6)}`;

    const newItem: GradientLayerItem = {
      memory_id: memoryId,
      content: item.content,
      role: item.role,
      entity_tags: item.entity_tags || [],
      category_tags: item.category_tags || [],
      emotion_tags: item.emotion_tags || [],
      weight: item.weight,
      create_time: item.create_time ?? now,
      update_time: item.update_time ?? now,
    };
    if (item.suppressed === true) newItem.suppressed = true;
    // T-01（DfF-Spec，W15）：双时态字段；可缺省，缺省时读作 null（写入时刻生效 / 仍然有效）
    if (item.valid_from !== undefined) newItem.valid_from = item.valid_from;
    if (item.invalidated_at !== undefined) newItem.invalidated_at = item.invalidated_at;

    this.items.push(newItem);
    this.lowerCache.set(newItem.memory_id, this.buildLowerCache(newItem));
    return memoryId;
  }

  // ========== 删除 ==========
  /**
   * 删除指定ID的条目
   * @param memory_id 记忆ID
   */
  removeItem(memory_id: string): void {
    this.items = this.items.filter((i) => i.memory_id !== memory_id);
    this.lowerCache.delete(memory_id);
  }

  /**
   * 清空全部条目
   */
  clear(): void {
    this.items = [];
    this.lowerCache.clear();
  }

  /**
   * 全量替换所有条目（用于数据加载）
   * @param items 新条目列表
   */
  replaceAll(items: GradientLayerItem[]): void {
    this.items = [...items];
    this.lowerCache.clear();
    for (const item of this.items) {
      this.lowerCache.set(item.memory_id, this.buildLowerCache(item));
    }
  }

  // ========== 查询 ==========
  /**
   * 按ID查询单条
   * @param memory_id 记忆ID
   * @returns 条目或null
   */
  getItemById(memory_id: string): GradientLayerItem | null {
    return this.items.find((i) => i.memory_id === memory_id) ?? null;
  }

  /**
   * 获取全量条目列表
   * @returns 只读数组
   */
  getList(): Readonly<GradientLayerItem[]> {
    return this.items;
  }

  /**
   * 按权重升序排序，同权重按创建时间升序
   * @returns 排序后的数组副本
   */
  getSortedByWeight(): GradientLayerItem[] {
    return [...this.items].sort((a, b) => a.weight - b.weight || a.create_time - b.create_time);
  }

  // ========== 三维度加权匹配检索 ==========
  /**
   * 三维度加权打分检索（内容 + 实体 + 分类）
   * 算法全层级通用，差异通过配置的 match_dim_weights 体现
   * 打分结果 0-1 归一化，低于本层 match_threshold 自动过滤
   * @param features 检索特征，未提供扩展特征时退化为纯字面匹配
   * @param options.skip_sort 为 true 时跳过内部按 score 降序排序（跨层检索会统一排序，避免重复工作）
   * @returns 匹配结果列表，默认按得分降序
   */
  searchByDimensions(
    features: MatchQueryFeatures,
    options?: { skip_sort?: boolean }
  ): ScoredMatchResult[] {
    const raw = (features.raw_keyword || '').trim();
    if (!raw) return [];

    const coreWords = this.normalizeWords(
      features.core_keywords && features.core_keywords.length ? features.core_keywords : [raw]
    );
    const synonymWords = this.normalizeWords(features.synonyms ?? []);
    const relatedWords = this.normalizeWords(features.related_entities ?? []);

    // 内容维度仅使用原文 + 核心词（同义词/关联实体不参与内容全文匹配）
    const contentWords = this.uniqueWords([raw.toLowerCase(), ...coreWords]);
    // 实体 / 分类维度使用核心词 + 同义词 + 关联实体
    const tagWords = this.uniqueWords([...coreWords, ...synonymWords, ...relatedWords]);

    const weights = this.config.match_dim_weights;
    const results: ScoredMatchResult[] = [];

    for (const item of this.items) {
      // Q1（v0.8.1）：被用户遗忘/屏蔽的条目不再参与检索召回
      if (item.suppressed === true) continue;
      const dimScores = this.computeDimensionScore(item, contentWords, tagWords, weights);
      if (dimScores.total >= this.config.match_threshold) {
        results.push({ item, score: dimScores.total, dim_scores: dimScores });
      }
    }

    if (options?.skip_sort) return results;
    return results.sort((a, b) => b.score - a.score);
  }

  /**
   * 单条记忆三维度加权打分（读取小写缓存，避免重复 toLowerCase）
   */
  private computeDimensionScore(
    item: GradientLayerItem,
    contentWords: string[],
    tagWords: string[],
    weights: MatchDimWeights
  ): DimensionScore {
    const cache = this.getLowerCache(item);
    const content = this.ratioHitContent(contentWords, cache.content);
    const entity = this.ratioHitTags(tagWords, cache.entity_tags);
    const category = this.ratioHitTags(tagWords, cache.category_tags);
    const total = content * weights.content + entity * weights.entity + category * weights.category;
    return { content, entity, category, total };
  }

  /** 内容命中率：命中词数 / 查询词数（双向子串匹配，lowerContent 已小写） */
  private ratioHitContent(words: string[], lowerContent: string): number {
    if (!words.length) return 0;
    let hit = 0;
    for (const w of words) {
      if (lowerContent.includes(w) || w.includes(lowerContent)) hit++;
    }
    return hit / words.length;
  }

  /** 标签命中率：命中词数 / 查询词数（lowerTags 已小写） */
  private ratioHitTags(words: string[], lowerTags: string[]): number {
    if (!words.length || !lowerTags.length) return 0;
    let hit = 0;
    for (const w of words) {
      for (const t of lowerTags) {
        if (t.includes(w) || w.includes(t)) {
          hit++;
          break;
        }
      }
    }
    return hit / words.length;
  }

  // 归一化：去空格、转小写、去空
  private normalizeWords(words: string[]): string[] {
    return words.map((w) => (w || '').trim().toLowerCase()).filter(Boolean);
  }

  // 去重
  private uniqueWords(words: string[]): string[] {
    return Array.from(new Set(words));
  }

  /**
   * 关键词匹配检索（兼容旧接口）
   * 内部退化为「仅原文」三维度匹配，返回值尺度与原接口保持一致（0-1）
   */
  searchByKeyword(keyword: string, features?: MatchQueryFeatures): MatchResult[] {
    const effective: MatchQueryFeatures = features ?? {
      raw_keyword: keyword,
      core_keywords: [keyword],
    };
    return this.searchByDimensions(effective).map((r) => ({
      item: r.item,
      score: r.score,
    }));
  }

  // ========== 更新 ==========
  /**
   * 更新条目内容
   */
  updateItemContent(memory_id: string, new_content: string): boolean {
    const item = this.getItemById(memory_id);
    if (!item) return false;

    item.content = new_content;
    item.update_time = Date.now();
    this.lowerCache.delete(memory_id);
    return true;
  }

  /**
   * 通用条目字段更新
   */
  updateItem(
    memory_id: string,
    patch: Partial<
      Pick<
        GradientLayerItem,
        | 'content'
        | 'weight'
        | 'entity_tags'
        | 'category_tags'
        | 'emotion_tags'
        | 'valid_from'
        | 'invalidated_at'
        | 'suppressed'
      >
    >
  ): boolean {
    const item = this.getItemById(memory_id);
    if (!item) return false;

    if (patch.content !== undefined) item.content = patch.content;
    if (patch.weight !== undefined) {
      item.weight = Math.max(0, Math.min(100, patch.weight));
    }
    if (patch.entity_tags !== undefined) item.entity_tags = patch.entity_tags;
    if (patch.category_tags !== undefined) item.category_tags = patch.category_tags;
    if (patch.emotion_tags !== undefined) item.emotion_tags = patch.emotion_tags;
    // T-01（DfF-Spec，W15）：双时态字段（可选，null 合法）
    if (patch.valid_from !== undefined) item.valid_from = patch.valid_from;
    if (patch.invalidated_at !== undefined) item.invalidated_at = patch.invalidated_at;
    if (patch.suppressed !== undefined) {
      if (patch.suppressed) item.suppressed = true;
      else delete item.suppressed;
    }
    item.update_time = Date.now();
    this.lowerCache.delete(memory_id);
    return true;
  }

  /**
   * T-03（DfF-Spec，W15）：把条目标记为已失效（仅标记、不删除、不改原文、不动 valid_from/create_time）
   */
  markInvalidated(memory_id: string, invalidated_at = Date.now()): boolean {
    const item = this.getItemById(memory_id);
    if (!item) return false;
    item.invalidated_at = invalidated_at;
    item.update_time = Date.now();
    return true;
  }

  /** T-01：当前有效条目（invalidated_at 为空）——只读视图，不参与默认检索排序变化 */
  getValidItems(): GradientLayerItem[] {
    return this.items.filter((i) => i.invalidated_at === undefined || i.invalidated_at === null);
  }

  /** T-03：已失效（历史）条目——仍在存储中，可按 memory_id 正常取回 */
  getInvalidatedItems(): GradientLayerItem[] {
    return this.items.filter((i) => i.invalidated_at !== undefined && i.invalidated_at !== null);
  }

  // ========== 权重操作 ==========
  /**
   * 权重增减
   */
  addWeight(memory_id: string, delta: number, min = 0, max = 100): number {
    const item = this.getItemById(memory_id);
    if (!item) return -1;

    item.weight = Math.max(min, Math.min(max, item.weight + delta));
    item.update_time = Date.now();
    return item.weight;
  }

  /**
   * 直接设置权重
   */
  setWeight(memory_id: string, weight: number, min = 0, max = 100): boolean {
    const item = this.getItemById(memory_id);
    if (!item) return false;

    item.weight = Math.max(min, Math.min(max, weight));
    item.update_time = Date.now();
    return true;
  }

  /**
   * Q1（v0.8.1）：设置条目的遗忘/屏蔽状态
   * true → 标记 suppressed（检索不召回）；false/undefined → 清除标记（恢复正常）
   */
  setSuppressed(memory_id: string, suppressed: boolean): boolean {
    const item = this.getItemById(memory_id);
    if (!item) return false;
    if (suppressed) {
      item.suppressed = true;
    } else {
      delete item.suppressed;
    }
    item.update_time = Date.now();
    return true;
  }

  // ========== 容量管理 ==========
  getUsage(): LayerUsage {
    const count = this.items.length;
    const usageRatio = count / this.config.max_count;
    return {
      count,
      usage_ratio: usageRatio,
      should_trigger_migration: usageRatio >= this.config.trigger_threshold,
    };
  }

  evictLowest(count: number): number {
    if (count <= 0) return 0;
    const sorted = this.getSortedByWeight();
    const toRemove = sorted.slice(0, count);

    for (const item of toRemove) {
      this.removeItem(item.memory_id);
    }

    return toRemove.length;
  }

  // ========== 配置读取 ==========
  getConfig(): Readonly<GradientLayerConfig> {
    return this.config;
  }

  /**
   * 获取条目预计算的 dedup 指纹 key（内容/标签变更后由缓存失效自动重建）
   */
  getDedupKey(item: GradientLayerItem): string {
    const cache = this.getLowerCache(item);
    return `${cache.dedup_entity_key}::${cache.dedup_content_key}`;
  }
}
