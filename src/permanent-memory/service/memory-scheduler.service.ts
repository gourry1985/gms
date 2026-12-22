// 统一检索调度服务
// 纯组合逻辑，不修改原有记忆数据，仅做结果聚合与排序
import type {
  UnifiedMemoryItem,
  UnifiedSearchResult,
  MemorySource,
  FidelityLevel,
} from '../types/memory-scheduler.types.js';
import type { PermanentMemoryService } from './permanent-memory.service.js';
import type { GradientMemoryService } from './gradient-memory.service.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';
import type { GradientLayerItem } from '../types/gradient-layer.types.js';

// search() 返回的条目带额外字段
type GradientSearchItem = GradientLayerItem & {
  fidelity_level: number;
  layer_id: string;
};

export class MemorySchedulerService {
  private permanentService: PermanentMemoryService;
  private gradientService: GradientMemoryService;

  /**
   * 构造函数：注入两个已有的记忆服务实例
   * 不创建新实例，复用已有对象，保证数据一致性
   */
  constructor(permanentService: PermanentMemoryService, gradientService: GradientMemoryService) {
    this.permanentService = permanentService;
    this.gradientService = gradientService;
  }

  /**
   * 统一检索入口：一次查询同时召回永久记忆+梯度记忆
   * 优先级规则：永久记忆最前；梯度记忆按层 fidelity_level 数字升序（数字越小保真越高），
   * 同 fidelity 层内保持原梯度检索顺序（稳定排序）
   */
  search(query: string, top_n?: number): UnifiedSearchResult {
    const config = this.gradientService.getConfig();
    const finalTopN = top_n ?? config.scheduler.default_recall_top_n;
    const keyword = query.trim();

    // 初始化 breakdown：为每个配置层建立 0 值键，保证消费方读取不出现 undefined
    const emptyBreakdown: Record<string, number> = { permanent: 0 };
    for (const layer of config.layers) {
      emptyBreakdown[layer.layer_id] = 0;
    }

    if (!keyword) {
      return {
        total: 0,
        items: [],
        breakdown: emptyBreakdown,
      };
    }

    // 第一步：分别调用两个模块的原生检索
    const permanentResults = this.permanentService.searchEntities(keyword);
    const gradientResult = this.gradientService.search(query);

    // 第二步：分别转换为统一格式
    const permanentItems = permanentResults.map((item) => this.mapPermanentToUnified(item));
    let gradientItems = gradientResult.items.map((item) => this.mapGradientToUnified(item));

    // 梯度记忆权重过滤：低于最低召回阈值的不进入结果（支撑遗忘逻辑）
    const minWeight = config.scheduler.min_recall_weight;
    gradientItems = gradientItems.filter((item) => item.weight >= minWeight);

    // 冲突过滤：永久记忆命中的实体名对应梯度条目被过滤
    // 仅使用非空、非空白实体名构造集合，避免空字符串误过滤空标签梯度条目
    const enableConflictFilter = config.scheduler.enable_conflict_filter;
    if (enableConflictFilter && permanentItems.length > 0) {
      const permanentEntityNames = new Set(
        permanentItems.map((i) => i.entity_tags[0] ?? '').filter((name) => name.trim().length > 0)
      );
      gradientItems = gradientItems.filter(
        (item) => !item.entity_tags.some((tag) => permanentEntityNames.has(tag))
      );
    }

    // 第三步：动态层间排序
    // 永久记忆全部在前；梯度按所在层的 fidelity_level 数字升序稳定排序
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

    // 第四步：梯度记忆内部去重（同源仅保留首次出现者；排序后高保真层先出现，符合「保留高保真」语义）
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

    // 第五步：按数量上限截断
    const finalItems = deduplicated.slice(0, finalTopN);

    // 动态统计各来源数量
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

  /**
   * 永久记忆实体 → 统一格式映射
   * 永久记忆保真度最高，对应 high 等级
   */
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

  /**
   * 梯度记忆条目 → 统一格式映射
   * source 直接使用所在层 layer_id，不再写死 l1/l2
   */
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

  /**
   * 数字保真等级 → FidelityLevel 字符串
   * 1 最高、数字越大越模糊
   */
  private mapFidelityNumber(level: number): FidelityLevel {
    if (level <= 1) return 'high';
    if (level === 2) return 'medium_high';
    return 'medium';
  }
}
