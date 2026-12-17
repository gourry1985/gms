// src/permanent-memory/extensions/topic-context.ext.ts
// 阶段一：仅占位，不实现具体逻辑

import type { TopicContext } from './types/topic-context.types.ts';

export class TopicContextExtension {
  /** 创建新话题分片 */
  createTopic(): string {
    throw new Error('[扩展预留] 话题上下文功能阶段二实现');
  }
  /** 召回当前活跃话题 */
  getActiveTopic(): TopicContext | null {
    throw new Error('[扩展预留] 话题上下文功能阶段二实现');
  }
  /** 淘汰过期话题 */
  expireTopics(): void {
    throw new Error('[扩展预留] 话题上下文功能阶段二实现');
  }
}