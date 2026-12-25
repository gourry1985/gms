/**
 * 提纯规则配置
 * 每个层级专属，定义向该层级迁移时的压缩、校验规则
 */
export interface PurifyRulesConfig {
  /** 展示用档位名，会写进 Prompt 正文 */
  stage: string;
  /** 压缩比下限，如 0.3 表示原文的 30% */
  min_ratio: number;
  /** 压缩比上限，如 0.5 表示原文的 50% */
  max_ratio: number;
  /** 分句覆盖率阈值：低于该值判定为新增内容 */
  min_clause_coverage: number;
  /** 必须保留的信息类别 */
  required_facts: string[];
  /** 必须删除的信息类别 */
  forbidden_content: string[];
  /** 情绪标签候选值枚举 */
  emotion_labels: string[];
  /** 原文无有效信息时的固定输出 */
  empty_output: string;
}

/**
 * 通用梯度层级配置
 * 所有层级差异全部通过配置参数体现，新增层级仅需补充本配置
 */
export interface GradientLayerConfig {
  /** 层级唯一标识 */
  layer_id: string;
  /** 最大容量上限（条目数） */
  max_count: number;
  /** 迁移触发阈值（0-1） */
  trigger_threshold: number;
  /** 迁移停止阈值（0-1） */
  stop_threshold: number;
  /** 权重衰减系数（迁入本层时生效） */
  weight_decay_rate: number;
  /** 层级保真等级：数字越小等级越高，1级为最高 */
  fidelity_level: number;
  /** 关键词匹配最低阈值 */
  match_threshold: number;
  // 三维度匹配权重系数（内容 / 实体 / 分类）
  match_dim_weights: MatchDimWeights;
  // 是否启用同源去重（核心实体集合 + 内容指纹）
  match_dedup_enable: boolean;
  // 排序因子优先级（score / fidelity / weight）
  sort_priority: SortPriority;
  /** 上级层级ID，为空表示最高层级 */
  upper_layer: string | null;
  /** 下级层级ID，为空表示最低层级 */
  lower_layer: string | null;
  /** 条目ID前缀 */
  id_prefix: string;
  /** 本层专属提纯规则（向本层迁移时使用） */
  purify_rules: PurifyRulesConfig;
}

/**
 * 通用梯度记忆条目
 * 仅存储记忆本身的核心属性，层级属性由所属层级配置统一管理
 */
export interface GradientLayerItem {
  /** 记忆唯一ID */
  memory_id: string;
  /** 记忆正文内容 */
  content: string;
  /** 记忆归属角色：user / assistant */
  role: string;
  /** 实体标签列表 */
  entity_tags: string[];
  /** 分类标签列表 */
  category_tags: string[];
  /** 情绪标签列表 */
  emotion_tags: string[];
  /** 权重值 0-100 */
  weight: number;
  /** 创建时间戳（毫秒） */
  create_time: number;
  /** 更新时间戳（毫秒） */
  update_time: number;
  /**
   * 用户遗忘/屏蔽标记（Q1，v0.8.1）
   * - true：该条被用户明确遗忘，检索时不再召回（独立于权重的硬状态）
   * - 缺省或 false：正常条目（向后兼容：旧数据无此字段）
   */
  suppressed?: boolean;
  /**
   * T-01（DfF-Spec，W15）：生效时刻（毫秒时间戳，number | null）
   * - null / 缺省：该条写入时刻即生效（等价于 create_time）
   * - 从旧条目复制出来的历史事实必须沿用原事实的生效时刻，不得用 create_time / update_time 顶替
   * - 与 invalidated_at 独立于 suppressed（遗忘≠失效）
   */
  valid_from?: number | null;
  /**
   * T-01/T-03（DfF-Spec，W15）：失效时刻（毫秒时间戳，number | null）
   * - null / 缺省：仍然有效
   * - 非空：事实已被新事实取代（仅标记、不删除旧条目，历史可查）
   * - 不使用 is_active 布尔值表示有效性
   */
  invalidated_at?: number | null;
}

/**
 * 容量使用情况
 */
export interface LayerUsage {
  /** 当前条目总数 */
  count: number;
  /** 容量使用率（0-1） */
  usage_ratio: number;
  /** 是否达到迁移触发阈值 */
  should_trigger_migration: boolean;
}

/**
 * 检索匹配结果
 */
export interface MatchResult {
  /** 匹配条目 */
  item: GradientLayerItem;
  /** 匹配得分 */
  score: number;
}

/**
 * 三维度匹配权重系数
 * 内容 / 实体 / 分类三路加权，三者之和应为 1
 */
export interface MatchDimWeights {
  /** 内容匹配权重，默认 0.6 */
  content: number;
  /** 实体匹配权重，默认 0.3 */
  entity: number;
  /** 分类匹配权重，默认 0.1 */
  category: number;
}

/**
 * 排序因子优先级
 * 数值越小优先级越高，默认 score > fidelity > weight
 */
export interface SortPriority {
  /** 匹配得分优先级 */
  score: number;
  /** 保真等级优先级 */
  fidelity: number;
  /** 记忆权重优先级 */
  weight: number;
}

/**
 * 检索匹配输入特征
 * 由语义提炼环节产出，检索环节按需取用
 * 未提供扩展特征时退化为纯字面匹配，保证旧行为兼容
 */
export interface MatchQueryFeatures {
  /** 原始查询文本，兜底必填 */
  raw_keyword: string;
  /** 核心意图词，默认取 raw_keyword */
  core_keywords?: string[];
  /** 同义表述，仅参与实体 / 分类维度匹配，不参与内容全文匹配 */
  synonyms?: string[];
  /** 关联实体，仅参与实体 / 分类维度匹配，不参与内容全文匹配 */
  related_entities?: string[];
}

/**
 * 三维度匹配明细得分
 * 各维度分值范围 0-1，total 为加权总分
 */
export interface DimensionScore {
  content: number;
  entity: number;
  category: number;
  total: number;
}

/**
 * 三维度加权打分结果
 */
export interface ScoredMatchResult {
  /** 匹配条目 */
  item: GradientLayerItem;
  /** 加权总分，0-1 */
  score: number;
  /** 三维度明细 */
  dim_scores: DimensionScore;
}
