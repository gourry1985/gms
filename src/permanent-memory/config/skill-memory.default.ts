import type { GradientMemoryConfig } from '../types/gradient-memory.types.js';
import { DEFAULT_GRADIENT_CONFIG } from './gradient-memory.default.js';

/**
 * [2026-12-16 AI 新增] 技能记忆域默认配置
 * 定位：操作类 / 步骤类内容的分层沉淀，与通用梯度记忆物理隔离
 * 两层结构：sl1（短期操作记录）→ sl2（中期经验沉淀）
 */
export const DEFAULT_SKILL_CONFIG: GradientMemoryConfig = {
  ...structuredClone(DEFAULT_GRADIENT_CONFIG),
  layers: [
    {
      layer_id: 'sl1',
      max_count: 200,            // 短期操作记录容量较大
      trigger_threshold: 0.8,
      stop_threshold: 0.7,
      weight_decay_rate: 0.8,
      fidelity_level: 2,
      match_threshold: 0.3,
      match_dim_weights: { content: 0.6, entity: 0.3, category: 0.1 },
      match_dedup_enable: true,
      sort_priority: { score: 1, fidelity: 2, weight: 3 },
      upper_layer: 'sl2',
      lower_layer: null,
      id_prefix: 'skill_sl1',
      purify_rules: {
        stage: 'SL1→SL2 经验沉淀',
        min_ratio: 0.3,
        max_ratio: 0.5,
        min_clause_coverage: 0.6,
        required_facts: ['操作步骤', '关键命令', '结果验证'],
        forbidden_content: ['冗余语气词', '重复表述'],
        emotion_labels: ['neutral'],
        empty_output: '无有效经验留存',
      },
    },
    {
      layer_id: 'sl2',
      max_count: 50,             // 经验沉淀容量小，只留稳定经验
      trigger_threshold: 0.8,
      stop_threshold: 0.7,
      weight_decay_rate: 0.7,
      fidelity_level: 3,
      match_threshold: 0.25,
      match_dim_weights: { content: 0.6, entity: 0.3, category: 0.1 },
      match_dedup_enable: true,
      sort_priority: { score: 1, fidelity: 2, weight: 3 },
      upper_layer: null,
      lower_layer: 'sl1',
      id_prefix: 'skill_sl2',
      purify_rules: {
        stage: 'SL2 稳定经验',
        min_ratio: 0.15,
        max_ratio: 0.3,
        min_clause_coverage: 0.5,
        required_facts: ['核心步骤', '关键结论'],
        forbidden_content: ['细节描述', '过程冗余'],
        emotion_labels: ['neutral'],
        empty_output: '无稳定经验留存',
      },
    },
  ],
};