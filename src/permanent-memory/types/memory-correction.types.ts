// [2026-12-08 AI 新增] Day7 对话式记忆修正类型定义
import type { UnifiedMemoryItem } from './memory-scheduler.types.js';

/** 操作意图枚举 */
export type CorrectionIntent = 'correct' | 'boost' | 'forget' | 'none';

/** 意图识别结果 */
export interface IntentRecognitionResult {
  intent: CorrectionIntent;
  /** 修正时提取的新内容，其他意图可为空 */
  new_content?: string;
  /** 匹配到的关键词，用于调试 */
  matched_keyword?: string;
}

/** 操作执行结果 */
export interface CorrectionActionResult {
  success: boolean;
  /** 自然语言回复话术，可直接输出给用户 */
  reply: string;
  /** 操作类型 */
  action: CorrectionIntent;
  /** 目标记忆ID */
  target_id?: string;
  /** 失败原因 */
  fail_reason?: string;
}
