import type { ContextSliceConfig } from './context-slice.types.js';

/**
 * 上下文切片配置合法性校验
 * 非法配置启动即抛错（fail-fast），不做自动修复
 */
export function validateContextSliceConfig(config: ContextSliceConfig): void {
  if (!config || typeof config !== 'object') {
    throw new Error('[配置错误] 上下文切片配置不能为空');
  }

  const ensurePositiveInt = (value: number, name: string): void => {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`[配置错误] ${name} 必须为正整数`);
    }
  };

  ensurePositiveInt(config.max_slice_turns, 'max_slice_turns');
  ensurePositiveInt(config.max_slice_chars, 'max_slice_chars');
  ensurePositiveInt(config.max_active_slices, 'max_active_slices');
  ensurePositiveInt(config.max_total_slices, 'max_total_slices');
  ensurePositiveInt(config.slice_ttl_ms, 'slice_ttl_ms');
  ensurePositiveInt(config.time_gap_threshold_ms, 'time_gap_threshold_ms');
  ensurePositiveInt(config.max_recall_slices, 'max_recall_slices');
  ensurePositiveInt(config.max_window_chars, 'max_window_chars');

  if (!(config.similarity_threshold >= 0 && config.similarity_threshold <= 1)) {
    throw new Error('[配置错误] similarity_threshold 须在 [0, 1] 范围内');
  }

  if (config.max_slice_chars > config.max_window_chars) {
    throw new Error(
      '[配置错误] max_slice_chars 不能大于 max_window_chars（单切片应小于窗口总上限）'
    );
  }

  if (config.max_active_slices > config.max_total_slices) {
    throw new Error('[配置错误] max_active_slices 不能大于 max_total_slices');
  }

  if (!Array.isArray(config.switch_keywords)) {
    throw new Error('[配置错误] switch_keywords 必须为字符串数组');
  }

  if (config.eviction_policy !== 'ttl+lru') {
    throw new Error(`[配置错误] 不支持的淘汰策略：${String(config.eviction_policy)}`);
  }

  if (typeof config.persist_enabled !== 'boolean') {
    throw new Error('[配置错误] persist_enabled 必须为布尔值');
  }

  if (typeof config.persist_dir !== 'string' || !config.persist_dir.trim()) {
    throw new Error('[配置错误] persist_dir 不能为空字符串');
  }

  if (config.integration_mode !== 'replace' && config.integration_mode !== 'window-api') {
    throw new Error(`[配置错误] 不支持的集成模式：${String(config.integration_mode)}`);
  }

  // v0.8.2 可选字段校验（仅在提供时校验）
  if (
    config.semantic_features_enabled !== undefined &&
    typeof config.semantic_features_enabled !== 'boolean'
  ) {
    throw new Error('[配置错误] semantic_features_enabled 必须为布尔值');
  }
  if (
    config.merge_similar_slices !== undefined &&
    typeof config.merge_similar_slices !== 'boolean'
  ) {
    throw new Error('[配置错误] merge_similar_slices 必须为布尔值');
  }
  if (
    config.merge_similarity_threshold !== undefined &&
    !(config.merge_similarity_threshold >= 0 && config.merge_similarity_threshold <= 1)
  ) {
    throw new Error('[配置错误] merge_similarity_threshold 须在 [0, 1] 范围内');
  }
  if (
    config.merge_time_gap_ms !== undefined &&
    (!(typeof config.merge_time_gap_ms === 'number') || config.merge_time_gap_ms < 0)
  ) {
    throw new Error('[配置错误] merge_time_gap_ms 必须为非负数');
  }
}
