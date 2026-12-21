import type { GradientLayerItem, MatchQueryFeatures } from './gradient-layer.types.js';

/** 向量召回命中条目（与 GradientLayerItem 字段对齐，附加层与分数） */
export interface VectorSearchHit {
  memory_id: string;
  content: string;
  role: string;
  entity_tags: string[];
  category_tags: string[];
  emotion_tags: string[];
  weight: number;
  create_time: number;
  update_time: number;
  layer_id: string;
  /** 向量相似度分数 0-1 */
  score: number;
}

/**
 * 向量索引适配器接口（阶段3 实现）
 * v0.5.0 仅定义接口位与 Noop 默认实现，不引入任何外部依赖。
 * 实现方（如独立插件）可注入自定义适配器；核心检索默认不使用。
 */
export interface VectorIndexAdapter {
  /** 适配器是否可用（外部服务已连接/索引已构建等） */
  isAvailable(): boolean;
  /** 写入或更新一条记忆的向量索引 */
  index(item: GradientLayerItem, layerId: string): Promise<void>;
  /** 移除一条记忆的向量索引 */
  remove(memoryId: string): Promise<void>;
  /** 向量检索：按特征返回命中条目（按分数降序） */
  search(
    features: MatchQueryFeatures,
    options: { top_n: number; layer_ids?: string[] }
  ): Promise<VectorSearchHit[]>;
}

/** 向量召回配置（阶段3 实现时启用；v0.5.0 默认禁用） */
export interface VectorSearchConfig {
  /** 是否启用向量召回；默认 false，仅预留 */
  enabled: boolean;
  /** 向量召回候选条数上限 */
  top_n: number;
  /** 向量召回最低分数阈值 0-1 */
  min_score: number;
}
