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
  /** 可选（v0.8.2）：被同源合并的各原切片 id（诊断可见；未合并时不设置） */
  merged_slice_ids?: string[];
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
  persist_enabled: boolean;
  persist_dir: string;
  /** 可选（v0.8.2）：语义特征注入开关（默认 false；开启后 buildContextWindow 用语义扩展 query 指纹） */
  semantic_features_enabled?: boolean;
  /** 可选（v0.8.2）：保守同源合并开关（默认 false） */
  merge_similar_slices?: boolean;
  /** 可选（v0.8.2）：同源合并的指纹相似度阈值（默认 0.8） */
  merge_similarity_threshold?: number;
  /** 可选（v0.8.2）：同源合并的时间接近阈值（毫秒，默认取 time_gap_threshold_ms） */
  merge_time_gap_ms?: number;
}

/**
 * 语义特征提供者（v0.8.2）
 * 结构上兼容 SemanticExtractor.expandQuery 返回值；由宿主注入（如 DSH 的 llmExtractor）
 */
export interface SemanticFeatureProvider {
  expandQuery(text: string): Promise<{
    core_keywords?: string[];
    synonyms?: string[];
    related_entities?: string[];
    degraded?: boolean;
  }>;
}

/** 记录单条消息时的可选控制参数 */
export interface RecordMessageOptions {
  /** 强制新开切片 */
  force_new_slice?: boolean;
  /** 指定加入已有切片（可选，必须同 session） */
  slice_id?: string;
  /** 显式指定话题标签 */
  topic_label?: string;
  /** 显式指定话题指纹（关键词集合） */
  topic_fingerprint?: string[];
}

/** 记录消息的结果 */
export interface RecordMessageResult {
  slice: ContextSlice;
  created_new: boolean;
  closed_previous_slice_id?: string;
}

/** 构建上下文窗口的可选参数 */
export interface BuildContextWindowOptions {
  /** 用于匹配历史切片的关键词/问句；不传时用当前活跃切片指纹 */
  query?: string;
  /** 是否尝试召回相关历史切片，默认 true */
  include_history?: boolean;
  /** 最多召回历史切片数，默认取配置 max_recall_slices */
  max_recall_slices?: number;
  /** 最大窗口字符数，默认取配置 max_window_chars */
  max_window_chars?: number;
  /**
   * 可选（v0.8.2）：语义扩展后的额外查询指纹词（由 buildContextWindowAsync 计算后传入，
   * 并入 queryFp 参与历史切片相似度打分；不影响存储）
   */
  extra_fingerprint?: string[];
}

/** 清理结果 */
export interface ContextCleanupResult {
  removed_slices: number;
  closed_slices: number;
  remaining_slices: number;
}

/** 单个切片的诊断摘要 */
export interface ContextSliceSummary {
  slice_id: string;
  status: ContextSliceStatus;
  topic_label: string;
  turn_count: number;
  char_count: number;
  topic_fingerprint: string[];
  create_time: number;
  last_active_time: number;
  prev_slice_id?: string;
  message_previews: string[];
}

/** 会话上下文切片诊断快照（只读） */
export interface ContextSessionSnapshot {
  session_id: string;
  active_slice_id: string | null;
  slices: ContextSliceSummary[];
  window: {
    slice_ids: string[];
    message_count: number;
    total_chars: number;
    truncated: boolean;
    previews: string[];
  };
  persist_enabled: boolean;
  persist_dir: string;
}
