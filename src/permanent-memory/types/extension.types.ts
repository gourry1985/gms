// 阶段二扩展模块类型预留
// 仅定义基础结构，不实现业务逻辑，后续迭代直接扩展

/** 轻量提醒类型 */
export interface ReminderItem {
  reminder_id: string;
  content: string;
  trigger_time?: number; // 时间戳，定时提醒用
  related_memory_id?: string;
  status: 'pending' | 'triggered' | 'cancelled';
  create_time: number;
}
