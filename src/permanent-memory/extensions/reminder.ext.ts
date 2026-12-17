// src/permanent-memory/extensions/reminder.ext.ts
// 阶段一：仅占位，不实现具体逻辑

import type { ReminderItem } from './types/reminder.types.ts';

export class ReminderExtension {
  /** 创建新提醒 */
  createReminder(): string {
    throw new Error('[扩展预留] 轻量提醒功能阶段二实现');
  }
  /** 检查并触发到期提醒 */
  checkTrigger(): ReminderItem[] {
    throw new Error('[扩展预留] 轻量提醒功能阶段二实现');
  }
}