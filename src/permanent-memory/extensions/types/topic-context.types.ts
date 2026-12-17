// src/permanent-memory/extensions/types/topic-context.types.ts
export interface TopicContext {
  /** 话题分片唯一ID */
  topic_id: string;
  /** 话题核心关键词标签 */
  keyword_tags: string[];
  /** 话题正文分片（按轮次聚合） */
  content_slices: string[];
  /** 对话轮次计数 */
  turn_count: number;
  /** 最后访问时间 */
  last_access_time: number;
  /** 创建时间 */
  create_time: number;
  /** 话题状态：active / closed */
  status: 'active' | 'closed';
}
