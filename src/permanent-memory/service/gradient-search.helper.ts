import type { SearchResult } from '../types/gradient-memory.types.js';
import type {
  GradientLayerItem,
  GradientLayerConfig,
  MatchQueryFeatures,
} from '../types/gradient-layer.types.js';
import type { GradientMemoryStore } from '../store/gradient-memory.store.js';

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

function dedupByFingerprint(items: LayeredScoredItem[], enable: boolean): LayeredScoredItem[] {
  if (!enable) return items;

  const map = new Map<string, LayeredScoredItem>();
  for (const item of items) {
    const key = buildDedupKey(item.memory);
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

function sortByPriority(
  items: LayeredScoredItem[],
  priority: { score: number; fidelity: number; weight: number }
): LayeredScoredItem[] {
  const comparators: Record<
    keyof typeof priority,
    (a: LayeredScoredItem, b: LayeredScoredItem) => number
  > = {
    score: (a, b) => b.score - a.score,
    fidelity: (a, b) => a.fidelity_level - b.fidelity_level,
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
  }
): SearchResult {
  const config = store.getConfig();
  const topN = options?.top_n ?? config.recall_top_n;
  const features = buildQueryFeatures(query, options?.features);
  if (!features.raw_keyword) {
    return { total: 0, items: [], layer_counts: {} };
  }

  const allScored: LayeredScoredItem[] = [];
  for (const layerConfig of config.layers as GradientLayerConfig[]) {
    const layerStore = store.getLayerStore(layerConfig.layer_id);
    if (!layerStore) continue;
    // 空层快速跳过
    if (layerStore.getList().length === 0) continue;
    if (options?.only_bottom && layerConfig.lower_layer !== null) continue;

    // 跨层检索会统一按三因子优先级排序，内层跳过按 score 排序避免重复工作
    const scored = layerStore.searchByDimensions(features, { skip_sort: true });
    for (const s of scored) {
      allScored.push({
        memory: s.item,
        score: Number((s.score * 100).toFixed(4)),
        fidelity_level: layerConfig.fidelity_level,
        layer_id: layerConfig.layer_id,
      });
    }
  }

  const filterRole = options?.filter_role;
  const filtered = allScored.filter((item) => {
    if (item.score < config.min_relevance_score) return false;
    if (filterRole && item.memory.role !== filterRole) return false;
    return true;
  });

  // 【阶段3 预留】向量召回调用点
  // 阶段3 接入方式：当 config.vector_search?.enabled === true 且调用方注入
  // VectorIndexAdapter 时，在此调用 adapter.search(features, {...}) 与三维度结果合并，
  // 再进入去重/排序。v0.5.0 仅预留配置位与适配器接口，不改变当前同步检索行为。

  const dedupEnable = config.layers[0]?.match_dedup_enable ?? true;
  const deduped = dedupByFingerprint(filtered, dedupEnable);
  const sortPriority = config.layers[0]?.sort_priority ?? { score: 1, fidelity: 2, weight: 3 };
  const sorted = sortByPriority(deduped, sortPriority);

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
