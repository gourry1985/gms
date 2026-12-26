import type { SearchResult } from '../types/gradient-memory.types.js';
import type {
  GradientLayerItem,
  GradientLayerConfig,
  MatchQueryFeatures,
} from '../types/gradient-layer.types.js';
import type { GradientMemoryStore } from '../store/gradient-memory.store.js';
import type { GradientLayerStore } from '../store/gradient-layer.store.js';

/** 跨层级打分结果内部结构 */
export type LayeredScoredItem = {
  memory: GradientLayerItem;
  score: number;
  fidelity_level: number;
  layer_id: string;
};

function buildQueryFeatures(query: string, features?: MatchQueryFeatures): MatchQueryFeatures {
  const raw = (query || '').trim();
  if (features && features.raw_keyword) return features;
  return {
    raw_keyword: raw,
    core_keywords: raw ? [raw] : [],
    synonyms: [],
    related_entities: [],
  };
}

function buildDedupKey(memory: GradientLayerItem): string {
  const entityKey = [...memory.entity_tags]
    .map((t) => t.toLowerCase())
    .sort()
    .join('|');
  const contentKey = memory.content.slice(0, 50).trim();
  return `${entityKey}::${contentKey}`;
}

function dedupByFingerprint(
  items: LayeredScoredItem[],
  enable: boolean,
  getKey: (item: LayeredScoredItem) => string
): LayeredScoredItem[] {
  if (!enable) return items;

  const map = new Map<string, LayeredScoredItem>();
  for (const item of items) {
    const key = getKey(item);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, item);
      continue;
    }
    if (
      item.fidelity_level < existing.fidelity_level ||
      (item.fidelity_level === existing.fidelity_level && item.score > existing.score)
    ) {
      map.set(key, item);
    }
  }
  return Array.from(map.values());
}

function buildComparator(priority: {
  score: number;
  fidelity: number;
  weight: number;
}): (a: LayeredScoredItem, b: LayeredScoredItem) => number {
  const order = (Object.keys(priority) as Array<keyof typeof priority>).sort(
    (x, y) => priority[x] - priority[y]
  );
  const comparators: Record<
    keyof typeof priority,
    (a: LayeredScoredItem, b: LayeredScoredItem) => number
  > = {
    score: (a, b) => b.score - a.score,
    fidelity: (a, b) => a.fidelity_level - b.fidelity_level,
    weight: (a, b) => b.memory.weight - a.memory.weight,
  };
  return (a, b) => {
    for (const key of order) {
      const r = comparators[key](a, b);
      if (r !== 0) return r;
    }
    return 0;
  };
}

function sortByPriority(
  items: LayeredScoredItem[],
  priority: { score: number; fidelity: number; weight: number }
): LayeredScoredItem[] {
  return [...items].sort(buildComparator(priority));
}

/**
 * TopK 选择：按三因子优先级取前 K 条（保持与完整排序 + slice 相同的结果）
 * 小 K 时使用长度 K 的有序数组，避免对全部条目排序。
 */
function selectTopKByPriority(
  items: LayeredScoredItem[],
  priority: { score: number; fidelity: number; weight: number },
  k: number
): LayeredScoredItem[] {
  if (k <= 0) return [];
  if (items.length <= k * 2) {
    return sortByPriority(items, priority).slice(0, k);
  }
  const compare = buildComparator(priority);
  const top: LayeredScoredItem[] = [];
  for (const item of items) {
    if (top.length < k) {
      let i = top.length;
      while (i > 0 && compare(item, top[i - 1]!) < 0) i--;
      top.splice(i, 0, item);
    } else if (compare(item, top[k - 1]!) < 0) {
      let i = k - 1;
      while (i > 0 && compare(item, top[i - 1]!) < 0) i--;
      top.splice(i, 0, item);
      top.pop();
    }
  }
  return top;
}

/**
 * 全层级三维度加权检索
 * 流程：分层打分 → 阈值/角色过滤 → 双指纹去重 → 三因子排序 → TopN 截断
 */
export function searchAcrossLayers(
  store: GradientMemoryStore,
  query: string,
  options?: {
    top_n?: number;
    only_bottom?: boolean;
    filter_role?: 'user' | 'assistant';
    features?: MatchQueryFeatures;
    /**
     * W17（DfF T-02）：默认 false = 只返回当前有效条目（invalidated_at 为空）；
     * true = 历史取回（同时包含已失效条目），条目保留 valid_from / invalidated_at 原值
     */
    include_invalidated?: boolean;
    /**
     * 方案 C（双路召回）：第二套查询特征（普通路径传 tokens features，secondary 传 LLM features）。
     * 在同一趟分层打分中对两套 features 各打一次分，按 memory_id 合并去重时取较高分；
     * 后续阈值/时段过滤/指纹去重/三因子排序/TopN 与单路保持一致。未提供时行为与单路完全一致。
     */
    secondary_features?: MatchQueryFeatures;
    /**
     * T-04（v0.8.5 / SPEC SHOULD）：时间点历史查询的绝对时间（ms）。
     * 给定后仅返回有效区间 [from, to) 覆盖 as_of 的条目：
     * from = valid_from ?? create_time；to = invalidated_at ?? ∞；
     * as_of == from 有效，as_of == to 已失效。此时不再走 include_invalidated 的默认排除分支。
     */
    as_of?: number;
  }
): SearchResult {
  const config = store.getConfig();
  const topN = options?.top_n ?? config.recall_top_n;
  const features = buildQueryFeatures(query, options?.features);
  if (!features.raw_keyword) {
    return { total: 0, items: [], layer_counts: {} };
  }

  const allScored: LayeredScoredItem[] = [];
  const secondaryFeatures = options?.secondary_features
    ? buildQueryFeatures(query, options.secondary_features)
    : undefined;
  for (const layerConfig of config.layers as GradientLayerConfig[]) {
    const layerStore = store.getLayerStore(layerConfig.layer_id);
    if (!layerStore) continue;
    // 空层快速跳过
    if (layerStore.getList().length === 0) continue;
    if (options?.only_bottom && layerConfig.lower_layer !== null) continue;

    // 跨层检索会统一按三因子优先级排序，内层跳过按 score 排序避免重复工作
    const scored = layerStore.searchByDimensions(features, { skip_sort: true });
    if (!secondaryFeatures) {
      for (const s of scored) {
        allScored.push({
          memory: s.item,
          score: Number((s.score * 100).toFixed(4)),
          fidelity_level: layerConfig.fidelity_level,
          layer_id: layerConfig.layer_id,
        });
      }
    } else {
      // 方案 C：两路各打一次分，同一 memory_id 取较高 score（按 score 合并去重）
      const byId = new Map<string, { item: GradientLayerItem; score: number }>();
      for (const s of scored) {
        const prev = byId.get(s.item.memory_id);
        if (!prev || s.score > prev.score)
          byId.set(s.item.memory_id, { item: s.item, score: s.score });
      }
      for (const s of layerStore.searchByDimensions(secondaryFeatures, { skip_sort: true })) {
        const prev = byId.get(s.item.memory_id);
        if (!prev || s.score > prev.score)
          byId.set(s.item.memory_id, { item: s.item, score: s.score });
      }
      for (const { item, score } of byId.values()) {
        allScored.push({
          memory: item,
          score: Number((score * 100).toFixed(4)),
          fidelity_level: layerConfig.fidelity_level,
          layer_id: layerConfig.layer_id,
        });
      }
    }
  }

  const filterRole = options?.filter_role;
  const includeInvalidated = options?.include_invalidated === true;
  const asOf = options?.as_of;
  const filtered = allScored.filter((item) => {
    if (item.score < config.min_relevance_score) return false;
    if (filterRole && item.memory.role !== filterRole) return false;
    if (asOf !== undefined) {
      // T-04：时间点有效区间 [from, to)；旧数据无字段时 valid_from ?? create_time、to=∞
      const from = item.memory.valid_from ?? item.memory.create_time;
      const to = item.memory.invalidated_at ?? null;
      if (!(from <= asOf && (to === null || asOf < to))) return false;
    } else {
      // W17（DfF T-02）：默认排除已失效条目（invalidated_at 非空）；include_invalidated=true 时保留
      if (
        !includeInvalidated &&
        item.memory.invalidated_at !== undefined &&
        item.memory.invalidated_at !== null
      ) {
        return false;
      }
    }
    return true;
  });

  // 【阶段3 预留】向量召回调用点
  // 阶段3 接入方式：当 config.vector_search?.enabled === true 且调用方注入
  // VectorIndexAdapter 时，在此调用 adapter.search(features, {...}) 与三维度结果合并，
  // 再进入去重/排序。v0.5.0 仅预留配置位与适配器接口，不改变当前同步检索行为。

  const dedupEnable = config.layers[0]?.match_dedup_enable ?? true;
  const layerStores = new Map<string, GradientLayerStore>();
  for (const layerConfig of config.layers as GradientLayerConfig[]) {
    const ls = store.getLayerStore(layerConfig.layer_id);
    if (ls) layerStores.set(layerConfig.layer_id, ls);
  }
  const deduped = dedupByFingerprint(filtered, dedupEnable, (item) => {
    const ls = layerStores.get(item.layer_id);
    return ls ? ls.getDedupKey(item.memory) : item.memory.memory_id;
  });
  const sortPriority = config.layers[0]?.sort_priority ?? { score: 1, fidelity: 2, weight: 3 };
  const topItems = selectTopKByPriority(deduped, sortPriority, topN);

  const result: SearchResult['items'] = topItems.map((item) => ({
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
