// 自动上下文切片：类型定义
// 说明：切片只保存对话原文（role / content / timestamp），不改写、不摘要

export type ContextMessageRole = 'user' | 'assistant' | 'system' | 'tool';

/** 对话原文消息 */
export interface ContextMessage {
  role: ContextMessageRole;
  content: string;
  timestamp: number;
  message_id?: string;
  tags?: string[];
}

export type ContextSliceStatus = 'active' | 'closed';

/** 话题切片 */
export interface ContextSlice {
  slice_id: string;
  session_id: string;
  topic_label: string;
  messages: ContextMessage[];
  turn_count: number;
  char_count: number;
  topic_fingerprint: string[];
  status: ContextSliceStatus;
  create_time: number;
  last_active_time: number;
  prev_slice_id?: string;
}

/** 上下文窗口统计 */
export interface ContextWindowStats {
  active_slice_id?: string;
  included_slice_ids: string[];
  dropped_slices: number;
  total_messages: number;
  total_chars: number;
  truncated: boolean;
}

/** 上下文窗口生成结果 */
export interface ContextWindowResult {
  slice_ids: string[];
  messages: ContextMessage[];
  total_chars: number;
  stats: ContextWindowStats;
}

export type ContextEvictionPolicy = 'ttl+lru';
export type ContextIntegrationMode = 'replace' | 'window-api';

/** 上下文切片配置 */
export interface ContextSliceConfig {
  max_slice_turns: number;
  max_slice_chars: number;
  max_active_slices: number;
  max_total_slices: number;
  slice_ttl_ms: number;
  time_gap_threshold_ms: number;
  switch_keywords: string[];
  similarity_threshold: number;
  max_recall_slices: number;
  max_window_chars: number;
  eviction_policy: ContextEvictionPolicy;
  integration_mode: ContextIntegrationMode;
}
