// 对话式自动写入类型定义
export interface DialogTurn {
  /** 对话内容 */
  content: string;
  /** 发言角色：user用户 / assistant助手 */
  role: 'user' | 'assistant';
  /** 对话时间戳，默认当前时间 */
  timestamp?: number;
  /** 可选实体标签，传入则直接附带，不传则默认空 */
  entity_tags?: string[];
  /** 可选分类标签，传入则透传给 addMemory，不传则默认空 */
  category_tags?: string[];
  /** 可选情绪标签，传入则透传给 addMemory，不传则默认空 */
  emotion_tags?: string[];
  /**
   * 可选（v0.8.1）：为 true 时跳过 trigger_keywords 触发词校验
   * —— LLM 判定 keep=true 时，LLM 判定成为主决策，触发词规则降为 LLM 不可用时的降级路径。
   * exclude_keywords 与 24h 去重仍然生效。默认 false（保持旧行为）。
   */
  skip_trigger_keywords?: boolean;
}

export interface WriteResult {
  /** 是否成功写入 */
  success: boolean;
  /** 写入成功时返回记忆ID */
  memory_id?: string;
  /** 未写入时返回原因（v0.8.1：filtered 拆为 trigger_filtered / exclude_filtered） */
  reason?: 'filtered' | 'trigger_filtered' | 'exclude_filtered' | 'duplicate' | 'error';
}
