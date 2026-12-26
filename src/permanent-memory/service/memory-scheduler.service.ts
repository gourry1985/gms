// 统一检索调度服务
// 纯组合逻辑，不修改原有记忆数据，仅做结果聚合与排序
import type {
  UnifiedMemoryItem,
  UnifiedSearchResult,
  MemorySource,
  FidelityLevel,
} from '../types/memory-scheduler.types.js';
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';
import type { PermanentMemoryService } from './permanent-memory.service.js';
import type { GradientMemoryService } from './gradient-memory.service.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';
import type { GradientLayerItem } from '../types/gradient-layer.types.js';

type GradientSearchItem = GradientLayerItem & {
  fidelity_level: number;
  layer_id: string;
};

export class MemorySchedulerService {
  private permanentService: PermanentMemoryService;
  private gradientService: GradientMemoryService;

  constructor(permanentService: PermanentMemoryService, gradientService: GradientMemoryService) {
    this.permanentService = permanentService;
    this.gradientService = gradientService;
  }

  /**
   * 统一检索入口：一次查询同时召回永久记忆+梯度记忆
   * 优先级规则：永久记忆最前；梯度记忆按层 fidelity_level 数字升序，同 fidelity 层内保持原梯度检索顺序
   * @param query 查询关键词
   * @param top_n 召回数量上限
   * @param features 可选：语义扩展特征（v0.8.0 起透传给梯度检索）
   */
  search(
    query: string,
    top_n?: number,
    features?: MatchQueryFeatures,
    secondaryFeatures?: MatchQueryFeatures
  ): UnifiedSearchResult {
    const config = this.gradientService.getConfig();
    const finalTopN = top_n ?? config.scheduler.default_recall_top_n;
    const keyword = query.trim();

    const emptyBreakdown: Record<string, number> = { permanent: 0 };
    for (const layer of config.layers) {
      emptyBreakdown[layer.layer_id] = 0;
    }

    if (!keyword) {
      return { total: 0, items: [], breakdown: emptyBreakdown };
    }

    const permanentResults = this.permanentService.searchEntities(keyword);

    // 透传 features（v0.8.0）：条件构造 options，避免 exactOptionalPropertyTypes 下传 features: undefined
    // 方案 C（双路召回）：secondaryFeatures 非空时，gradient 层按两套特征各打分一次合并
    const searchOptions: {
      features?: MatchQueryFeatures;
      secondary_features?: MatchQueryFeatures;
    } = {};
    if (features !== undefined) searchOptions.features = features;
    if (secondaryFeatures !== undefined) searchOptions.secondary_features = secondaryFeatures;
    const gradientResult = this.gradientService.search(query, searchOptions);

    const permanentItems = permanentResults.map((item) => this.mapPermanentToUnified(item));
    let gradientItems = gradientResult.items.map((item) => this.mapGradientToUnified(item));

    const minWeight = config.scheduler.min_recall_weight;
    gradientItems = gradientItems.filter((item) => item.weight >= minWeight);

    const enableConflictFilter = config.scheduler.enable_conflict_filter;
    if (enableConflictFilter && permanentItems.length > 0) {
      // v0.6.0 S-9：过滤空字符串/纯空白 entity_name，避免误过滤
      const permanentEntityNames = new Set(
        permanentItems
          .map((i) => i.entity_tags[0]!)
          .filter((n) => typeof n === 'string' && n.trim().length > 0)
      );
      gradientItems = gradientItems.filter(
        (item) => !item.entity_tags.some((tag) => permanentEntityNames.has(tag))
      );
    }

    const layerFidelityMap = new Map<string, number>();
    for (const layer of config.layers) {
      layerFidelityMap.set(layer.layer_id, layer.fidelity_level);
    }

    const gradientSorted = gradientItems
      .map((item) => ({
        item,
        fidelityNum: layerFidelityMap.get(item.source) ?? Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => a.fidelityNum - b.fidelityNum)
      .map(({ item }) => item);

    const allItems: UnifiedMemoryItem[] = [...permanentItems, ...gradientSorted];

    const seenPointers = new Set<string>();
    const deduplicated: UnifiedMemoryItem[] = [];
    for (const item of allItems) {
      if (item.source === 'permanent') {
        deduplicated.push(item);
        continue;
      }
      if (!seenPointers.has(item.original_pointer)) {
        seenPointers.add(item.original_pointer);
        deduplicated.push(item);
      }
    }

    const finalItems = deduplicated.slice(0, finalTopN);

    const breakdown: Record<string, number> = { ...emptyBreakdown };
    for (const item of finalItems) {
      breakdown[item.source] = (breakdown[item.source] ?? 0) + 1;
    }

    return {
      total: finalItems.length,
      items: finalItems,
      breakdown,
    };
  }

  private mapPermanentToUnified(entity: CoreEntity): UnifiedMemoryItem {
    return {
      item_id: entity.entity_id,
      content: entity.content,
      source: 'permanent',
      fidelity_level: 'high',
      entity_tags: [entity.entity_name],
      weight: 100,
      original_pointer: entity.entity_id,
    };
  }

  private mapGradientToUnified(item: GradientSearchItem): UnifiedMemoryItem {
    const source: MemorySource = item.layer_id;
    const fidelity: FidelityLevel = this.mapFidelityNumber(item.fidelity_level);

    return {
      item_id: item.memory_id,
      content: item.content,
      source,
      fidelity_level: fidelity,
      entity_tags: item.entity_tags,
      weight: item.weight,
      original_pointer: item.memory_id,
    };
  }

  private mapFidelityNumber(level: number): FidelityLevel {
    if (level <= 1) return 'high';
    if (level === 2) return 'medium_high';
    return 'medium';
  }
}
