// [2026-12-09 AI 新增] Day8 任务二：阶段二扩展模块类型预留
// 仅定义基础结构，不实现业务逻辑，后续迭代直接扩展

/** 话题上下文类型 */
export interface TopicContext {
  topic_id: string;
  title: string;
  related_memory_ids: string[];
  is_active: boolean;
  create_time: number;
  last_active_time: number;
}

/** 轻量提醒类型 */
export interface ReminderItem {
  reminder_id: string;
  content: string;
  trigger_time?: number; // 时间戳，定时提醒用
  related_memory_id?: string;
  status: 'pending' | 'triggered' | 'cancelled';
  create_time: number;
}
