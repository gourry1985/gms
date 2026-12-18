// 统一检索调度层类型定义
// 所有记忆来源统一输出格式，上层无需区分记忆域

/** 记忆来源：'permanent' 或任意配置的 layer_id */
export type MemorySource = string;

/** 保真等级枚举 */
export type FidelityLevel = 'high' | 'medium_high' | 'medium';

/**
 * 统一记忆条目格式
 * 永久记忆与各梯度层全部映射为该结构，上层按统一字段读取
 */
export interface UnifiedMemoryItem {
  /** 条目唯一ID，可直接用于修正、加固操作 */
  item_id: string;
  /** 记忆正文内容 */
  content: string;
  /** 记忆来源：'permanent' 或 layer_id */
  source: MemorySource;
  /** 保真等级：永久=high，高保真梯度层=medium_high，其余=medium */
  fidelity_level: FidelityLevel;
  /** 实体标签数组 */
  entity_tags: string[];
  /** 权重分，影响排序和衰减优先级 */
  weight: number;
  /** 原始内容指针，当前使用条目自身 memory_id */
  original_pointer: string;
  /** 来源对话ID（可选，保留字段） */
  source_dialog_id?: string;
}

/**
 * 统一检索返回结果
 */
export interface UnifiedSearchResult {
  /** 总命中条数 */
  total: number;
  /** 召回条目列表，按优先级降序排列 */
  items: UnifiedMemoryItem[];
  /** 各来源命中统计，键为 'permanent' 与所有配置 layer_id（未命中为 0） */
  breakdown: Record<string, number>;
}
