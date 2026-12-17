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

/**
 * 通用梯度层级存储基类
 * 纯数据层实现，收拢所有层级共有的增删改查、排序、检索、权重操作、容量管理能力
 * 所有层级共用同一套核心逻辑，差异全部通过配置参数体现
 * 保真等级为层级固有属性，由配置统一管理，不在单条记忆中重复存储
 */
export class GradientLayerStore {
  private config: GradientLayerConfig;
  private items: GradientLayerItem[];

  constructor(config: GradientLayerConfig) {
    this.config = config;
    this.items = [];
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
      item.memory_id ||
      `${this.config.id_prefix}_${now}_${Math.random().toString(36).slice(2, 6)}`;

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

    this.items.push(newItem);
    return memoryId;
  }

  // ========== 删除 ==========
  /**
   * 删除指定ID的条目
   * @param memory_id 记忆ID
   */
  removeItem(memory_id: string): void {
    this.items = this.items.filter((i) => i.memory_id !== memory_id);
  }

  /**
   * 清空全部条目
   */
  clear(): void {
    this.items = [];
  }

  /**
   * 全量替换所有条目（用于数据加载）
   * @param items 新条目列表
   */
  replaceAll(items: GradientLayerItem[]): void {
    this.items = [...items];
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
    return [...this.items].sort(
      (a, b) => a.weight - b.weight || a.create_time - b.create_time
    );
  }

  // ========== 关键词匹配检索 ==========
  // /**
  //  * 关键词匹配检索
  //  * 统一匹配逻辑：内容命中 + 标签命中综合打分，低于配置阈值自动过滤
  //  * @param keyword 检索关键词
  //  * @returns 匹配结果列表，按得分降序
  //  */
  // searchByKeyword(keyword: string): MatchResult[] {
  //   if (!keyword.trim()) return [];
  //   const lowerKeyword = keyword.toLowerCase();
  //   const results: MatchResult[] = [];

  //   for (const item of this.items) {
  //     let score = 0;
  //     // 内容匹配分
  //     if (item.content.toLowerCase().includes(lowerKeyword)) {
  //       score += 0.6;
  //     }
  //     // 标签匹配分
  //     const tagHit = item.entity_tags.some((tag) =>
  //       tag.toLowerCase().includes(lowerKeyword)
  //     );
  //     if (tagHit) {
  //       score += 0.4;
  //     }

  //     if (score >= this.config.match_threshold) {
  //       results.push({ item, score });
  //     }
  //   }

  //   // 按得分降序
  //   return results.sort((a, b) => b.score - a.score);
  // }
  // ========== 三维度加权匹配检索 ==========
  /**
   * 三维度加权打分检索（内容 + 实体 + 分类）
   * 算法全层级通用，差异通过配置的 match_dim_weights 体现
   * 打分结果 0-1 归一化，低于本层 match_threshold 自动过滤
   * @param features 检索特征，未提供扩展特征时退化为纯字面匹配
   * @returns 匹配结果列表，按得分降序
   */
  // [新增] 主匹配方法，替代原 searchByKeyword 的内部实现
  searchByDimensions(features: MatchQueryFeatures): ScoredMatchResult[] {
    const raw = (features.raw_keyword || '').trim();
    if (!raw) return [];

    const coreWords = this.normalizeWords(
      features.core_keywords && features.core_keywords.length
        ? features.core_keywords
        : [raw]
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
      const dimScores = this.computeDimensionScore(item, contentWords, tagWords, weights);
      if (dimScores.total >= this.config.match_threshold) {
        results.push({ item, score: dimScores.total, dim_scores: dimScores });
      }
    }

    return results.sort((a, b) => b.score - a.score);
  }

  /**
   * 单条记忆三维度加权打分
   * 每个维度按「命中词数 / 查询词数」计算命中率，再加权求和
   */
  // [新增] 内部打分核心
  private computeDimensionScore(
    item: GradientLayerItem,
    contentWords: string[],
    tagWords: string[],
    weights: MatchDimWeights
  ): DimensionScore {
    const content = this.ratioHit(contentWords, [item.content]);
    const entity = this.ratioHit(tagWords, item.entity_tags);
    const category = this.ratioHit(tagWords, item.category_tags);
    const total =
      content * weights.content +
      entity * weights.entity +
      category * weights.category;
    return { content, entity, category, total };
  }

  /** 命中率：命中词数 / 查询词数 */
  // [新增]
  private ratioHit(words: string[], targets: string[]): number {
    if (!words.length) return 0;
    const lowerTargets = targets.map(t => t.toLowerCase());
    const hit = words.filter(w =>
      lowerTargets.some(t => t.includes(w) || w.includes(t))
    ).length;
    return hit / words.length;
  }

  // [新增] 归一化：去空格、转小写、去空
  private normalizeWords(words: string[]): string[] {
    return words.map(w => (w || '').trim().toLowerCase()).filter(Boolean);
  }

  // [新增] 去重
  private uniqueWords(words: string[]): string[] {
    return Array.from(new Set(words));
  }

  /**
   * 关键词匹配检索（兼容旧接口）
   * 内部退化为「仅原文」三维度匹配，返回值尺度与原接口保持一致（0-1）
   * @param keyword 检索关键词
   * @param features 可选扩展特征，提供时覆盖默认字面匹配
   */
  // [修改] 原 searchByKeyword 逻辑替换为对 searchByDimensions 的包装
  searchByKeyword(keyword: string, features?: MatchQueryFeatures): MatchResult[] {
    const effective: MatchQueryFeatures = features ?? {
      raw_keyword: keyword,
      core_keywords: [keyword],
    };
    return this.searchByDimensions(effective).map(r => ({
      item: r.item,
      score: r.score,
    }));
  }

  // ========== 更新 ==========
  /**
   * 更新条目内容
   * @param memory_id 记忆ID
   * @param new_content 新内容
   * @returns 是否更新成功
   */
  updateItemContent(memory_id: string, new_content: string): boolean {
    const item = this.getItemById(memory_id);
    if (!item) return false;

    item.content = new_content;
    item.update_time = Date.now();
    return true;
  }

  /**
   * [2026-12-16 AI 新增] 通用条目字段更新
   * 用于合并/加固时一次性更新内容、权重、标签
   */
  updateItem(
    memory_id: string,
    patch: Partial<Pick<
      GradientLayerItem,
      'content' | 'weight' | 'entity_tags' | 'category_tags' | 'emotion_tags'
    >>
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
    item.update_time = Date.now();
    return true;
  }

  // ========== 权重操作 ==========
  /**
   * 权重增减
   * @param memory_id 记忆ID
   * @param delta 增减量，支持正负
   * @param min 权重下限，默认0
   * @param max 权重上限，默认100
   * @returns 更新后的权重值，条目不存在返回-1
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
   * @param memory_id 记忆ID
   * @param weight 目标权重值
   * @param min 权重下限，默认0
   * @param max 权重上限，默认100
   * @returns 是否设置成功
   */
  setWeight(memory_id: string, weight: number, min = 0, max = 100): boolean {
    const item = this.getItemById(memory_id);
    if (!item) return false;

    item.weight = Math.max(min, Math.min(max, weight));
    item.update_time = Date.now();
    return true;
  }

  // ========== 容量管理 ==========
  /**
   * 获取容量使用情况
   */
  getUsage(): LayerUsage {
    const count = this.items.length;
    const usageRatio = count / this.config.max_count;
    return {
      count,
      usage_ratio: usageRatio,
      should_trigger_migration: usageRatio >= this.config.trigger_threshold,
    };
  }

  /**
   * 淘汰最低权重的条目
   * @param count 淘汰数量
   * @returns 实际淘汰条目数
   */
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
  /**
   * 获取当前层级配置
   */
  getConfig(): Readonly<GradientLayerConfig> {
    return this.config;
  }
}
