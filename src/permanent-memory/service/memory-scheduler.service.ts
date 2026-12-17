// [2026-12-05 AI 新增] Day5 任务一：统一检索调度服务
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
  constructor(
    permanentService: PermanentMemoryService,
    gradientService: GradientMemoryService
  ) {
    this.permanentService = permanentService;
    this.gradientService = gradientService;
  }

  /**
   * 统一检索入口：一次查询同时召回永久记忆+梯度记忆
   * 优先级规则：永久记忆 > L1短期记忆 > L2中期记忆
   * @param query 查询关键词
   * @param top_n 召回数量上限
   */
    search(query: string, top_n?: number): UnifiedSearchResult {
    const config = this.gradientService.getConfig();
    // 未传参时从配置读取默认值
    const finalTopN = top_n ?? config.scheduler.default_recall_top_n;
    const keyword = query.trim();

    // 空查询直接返回空结果，不做无意义计算
    if (!keyword) {
      return {
        total: 0,
        items: [],
        breakdown: { permanent: 0, l1: 0, l2: 0 },
      };
    }

    // 第一步：分别调用两个模块的原生检索
    const permanentResults = this.permanentService.searchEntities(keyword);
    const gradientResult = this.gradientService.search(query);

    // 第二步：分别转换为统一格式
    const permanentItems = permanentResults.map(item => this.mapPermanentToUnified(item));
    // [2026-12-08 AI 修改] Day5 任务二：改为 let 声明，用于后续冲突过滤后重新赋值
    let gradientItems = gradientResult.items.map(item => this.mapGradientToUnified(item));
    // [2026-12-09 AI 新增] 梯度记忆权重过滤：低于最低召回阈值的不进入结果（支撑遗忘逻辑）
    const minWeight = config.scheduler.min_recall_weight;
    gradientItems = gradientItems.filter(item => item.weight >= minWeight);


    // [2026-12-09 AI 修改] Day8 任务一：从配置文件读取冲突过滤开关，复用上方已读取的 config
    const enableConflictFilter = config.scheduler.enable_conflict_filter;
    if (enableConflictFilter && permanentItems.length > 0) {
      const permanentEntityNames = new Set(permanentItems.map(i => i.entity_tags[0]!));
      gradientItems = gradientItems.filter(item => {
        return !item.entity_tags.some(tag => permanentEntityNames.has(tag));
      });
    }

    // 第三步：按优先级合并排序：永久全部在前，然后是L1，最后是L2
    // 同层级保持原有检索的排序顺序，不打乱原有相关度排序
    const allItems: UnifiedMemoryItem[] = [
      ...permanentItems,
      ...gradientItems.filter(i => i.source === 'l1'),
      ...gradientItems.filter(i => i.source === 'l2'),
    ];

    // 第四步：梯度记忆内部去重（同源仅保留最高保真版本）
    // 永久记忆都是独立实体，不参与去重
    const seenPointers = new Set<string>();
    const deduplicated: UnifiedMemoryItem[] = [];
    for (const item of allItems) {
      // 永久记忆直接保留
      if (item.source === 'permanent') {
        deduplicated.push(item);
        continue;
      }
      // 梯度记忆按原始指针对针，重复的跳过
      if (!seenPointers.has(item.original_pointer)) {
        seenPointers.add(item.original_pointer);
        deduplicated.push(item);
      }
    }

    // 第五步：按数量上限截断
    const finalItems = deduplicated.slice(0, finalTopN);

    // 统计各来源数量
    const breakdown = {
      permanent: finalItems.filter(i => i.source === 'permanent').length,
      l1: finalItems.filter(i => i.source === 'l1').length,
      l2: finalItems.filter(i => i.source === 'l2').length,
    };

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
      weight: 100, // 永久记忆权重固定最高
      original_pointer: entity.entity_id,
    };
  }

  /**
   * 梯度记忆条目 → 统一格式映射
   * [修改] 参数类型改为 GradientSearchItem，fidelity_level 按数字映射，层用 layer_id 判定
   */
  private mapGradientToUnified(item: GradientSearchItem): UnifiedMemoryItem {
    const source: MemorySource = item.layer_id === 'l1' ? 'l1' : 'l2';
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
   * [新增] 数字保真等级 → FidelityLevel 字符串
   * 1 最高、数字越大越模糊
   */
  private mapFidelityNumber(level: number): FidelityLevel {
    if (level <= 1) return 'high';
    if (level === 2) return 'medium_high';
    return 'medium';
  }
}
