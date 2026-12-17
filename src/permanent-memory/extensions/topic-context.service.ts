// [2026-12-09 AI 新增] Day8 任务二：话题上下文扩展服务预留
// 仅占位，不实现业务逻辑，阶段二迭代时完善
import type { TopicContext } from '../types/extension.types.js';

export class TopicContextService {
  constructor() {
    console.debug('[Extension] 话题上下文模块已加载（占位中，暂未实现）');
  }

  /** 创建新话题 */
  createTopic(_title: string): TopicContext {
    throw new Error('[Extension] 话题创建功能暂未实现，阶段二迭代上线');
  }

  /** 关联记忆到话题 */
  attachMemory(_topicId: string, _memoryId: string): void {
    throw new Error('[Extension] 话题关联记忆功能暂未实现');
  }

  /** 获取当前活跃话题 */
  getActiveTopic(): TopicContext | null {
    return null;
  }
}
