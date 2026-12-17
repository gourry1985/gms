// [2026-12-08 AI 新增] Day6 置信度适配层类型定义
import type { UnifiedSearchResult, UnifiedMemoryItem } from './memory-scheduler.types.js';

/** 置信等级枚举，与保真层级一一对应 */
export type ConfidenceLevel = 'high' | 'medium_high' | 'medium' | 'none';

/** 单条适配后的记忆条目 */
export interface AdaptedMemoryItem extends UnifiedMemoryItem {
  /** 置信度等级 */
  confidence_level: ConfidenceLevel;
  /** 带置信度前缀的输出内容，可直接用于对话生成 */
  content_with_confidence: string;
}

/** 适配后的统一检索结果 */
export interface AdaptedSearchResult {
  /** 总命中条数 */
  total: number;
  /** 适配后的记忆条目列表 */
  items: AdaptedMemoryItem[];
  /** 给大模型的置信度使用规则，可直接拼入系统提示 */
  usage_guideline: string;
  /** 无匹配时的标准回复话术 */
  no_result_reply: string;
}

/** 话术模板配置 */
export interface ConfidenceTemplates {
  medium: string[]; // 中置信限定词前缀
  none: string; // 无匹配标准回复
  guideline: string; // 大模型使用规则
}
