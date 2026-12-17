// [2026-12-05 AI 新增] Day5 任务一：统一检索调度层类型定义
// 所有记忆来源统一输出格式，上层无需区分记忆域

/** 记忆来源枚举 */
export type MemorySource = 'permanent' | 'l1' | 'l2';

/** 保真等级枚举，与来源一一对应 */
export type FidelityLevel = 'high' | 'medium_high' | 'medium';

/**
 * 统一记忆条目格式
 * 永久记忆、L1、L2 全部映射为该结构，上层按统一字段读取
 */
export interface UnifiedMemoryItem {
  /** 条目唯一ID，可直接用于修正、加固操作 */
  item_id: string;
  /** 记忆正文内容 */
  content: string;
  /** 记忆来源 */
  source: MemorySource;
  /** 保真等级：永久=high，L1=medium_high，L2=medium */
  fidelity_level: FidelityLevel;
  /** 实体标签数组 */
  entity_tags: string[];
  /** 权重分，影响排序和衰减优先级 */
  weight: number;
  /** 原始内容指针，可回溯到最高保真版本 */
  original_pointer: string;
  /** 来源对话ID，梯度记忆有值，永久记忆可为空 */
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
  /** 各来源命中统计 */
  breakdown: {
    permanent: number;
    l1: number;
    l2: number;
  };
}
