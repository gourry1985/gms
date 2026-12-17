// src/permanent-memory/extensions/types/reminder.types.ts
export interface ReminderItem {
  /** 提醒唯一ID */
  reminder_id: string;
  /** 绑定的话题分片ID（可选） */
  bind_topic_id?: string;
  /** 触发时间戳 */
  trigger_time: number;
  /** 提醒内容 */
  content: string;
  /** 状态：pending / triggered / canceled */
  status: 'pending' | 'triggered' | 'canceled';
  /** 创建时间 */
  create_time: number;
}
