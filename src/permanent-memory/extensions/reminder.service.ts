// [2026-12-09 AI 新增] Day8 任务二：轻量提醒扩展服务预留
// 仅占位，不实现业务逻辑，阶段二迭代时完善
import type { ReminderItem } from '../types/extension.types.js';

export class ReminderService {
  constructor() {
    console.debug('[Extension] 轻量提醒模块已加载（占位中，暂未实现）');
  }

  /** 新增提醒 */
  addReminder(_content: string, _triggerTime?: number): string {
    throw new Error('[Extension] 提醒创建功能暂未实现，阶段二迭代上线');
  }

  /** 取消提醒 */
  cancelReminder(_reminderId: string): boolean {
    return false;
  }

  /** 检查到期提醒 */
  checkDueReminders(): ReminderItem[] {
    return [];
  }
}
