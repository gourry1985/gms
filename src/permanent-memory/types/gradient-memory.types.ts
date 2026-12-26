import type {
  GradientLayerConfig,
  GradientLayerItem,
  PurifyRulesConfig,
} from './gradient-layer.types.js';
import type { VectorSearchConfig } from './vector-search.types.js';

export type MemoryRole = 'user' | 'assistant' | 'mixed';

/**
 * X-02（DfF-Spec，W15）：结构化矛盾对（字段按 SPEC 附录 C，不新增/不改名）
 * 禁止字段：correct、winner、is_true、recommend、suggested
 */
export interface ConflictPair {
  /** 两条冲突条目的 memory_id；a 为较早生效的一条 */
  a_id: string;
  b_id: string;
  /** 冲突类型：取值不同 / 时序矛盾 / 同一称呼指向不同实体 / 一正一反 */
  conflict_type: 'value' | 'temporal' | 'entity' | 'negation';
  /** 检测方式：纯规则路径一律 rule */
  detected_by: 'rule' | 'model' | 'user';
  /** 两条 valid_from 之差（秒）；任一为 null 时输出 null（不许填 0） */
  time_gap: number | null;
  /** 来源证据（缺失写 null，不许省略键） */
  evidence: {
    a: { turn: number | string | null; session: string | null; writer: string | null };
    b: { turn: number | string | null; session: string | null; writer: string | null };
  };
}

export interface ListConflictsParams {
  /** 可选：限定在某层内查找 */
  layer_id?: string;
  /** 可选：最多返回条数（默认 50） */
  limit?: number;
}

/** W17（DfF T-02）：历史（已失效）条目取回参数 */
export interface ListInvalidatedParams {
  /** 可选：限定在某层内查找 */
  layer_id?: string;
  /** 可选：最多返回条数（默认 50） */
  limit?: number;
}

/**
 * W17（DfF T-02）：已失效条目（历史）视图项
 * 保留 valid_from / invalidated_at 原值（不改写、不新增语义字段），仅附 layer_id 便于定位层级
 */
export type InvalidatedMemoryItem = GradientLayerItem & { layer_id: string };

/**
 * 检索结果
 * 动态适配所有配置层级，不绑定具体层级数量与名称
 */
export interface SearchResult {
  total: number;
  items: (GradientLayerItem & { fidelity_level: number; layer_id: string })[];
  /** 按层级ID统计的召回数量 */
  layer_counts: Record<string, number>;
  /** X-02（W15）：本次检索命中条目之间存在冲突时出现；无冲突时不输出该键 */
  conflicts?: ConflictPair[];
}

/**
 * T-04（v0.8.5 / SPEC SHOULD）：时间点历史查询结果
 * - as_of: 查询的绝对时间点（毫秒时间戳）
 * - historical: true 表示这是历史视图（非现状）；是否注入/如何提示由调用方决定
 * - 条目保留 valid_from / invalidated_at 原值，由调用方按需判断
 */
export type AsOfSearchResult = SearchResult & {
  as_of: number;
  historical: true;
};

/**
 * 全量容量快照
 * 动态适配所有配置层级，自动统计每层状态
 */
export interface UsageSnapshot {
  /** 各层级独立状态 */
  layers: Record<
    string,
    {
      count: number;
      capacity: number;
      usage_ratio: number;
      should_trigger_migration: boolean;
    }
  >;
  /** 全局总计 */
  total_count: number;
  total_capacity: number;
  /** 是否触发淘汰（保留全局开关判断） */
  should_trigger_purge: boolean;
}

/**
 * 提纯钩子返回结果
 * null 表示提纯失败，按原文降级迁移
 */
export type PurifyHookResult = {
  content: string;
  category_tags?: string[];
  weight?: number;
} | null;

/**
 * 提纯钩子函数
 * v0.8.0 起支持同步返回与 Promise：
 * - 自动迁移（triggerMigrationAsync）支持异步 purify（LLM 提纯）
 * - 同步 migrateUp 遇到 Promise 返回时 warn 并降级为原文搬运
 */
export type PurifyHook = (
  item: GradientLayerItem,
  rules?: PurifyRulesConfig
) => PurifyHookResult | Promise<PurifyHookResult>;

/**
 * 单条记忆迁移映射（旧条目 → 目标层新条目）
 * 独立记忆模型：迁移不携带来源指针，对应关系由本结果与审计日志记录
 */
export interface MigrationMapping {
  old_id: string;
  new_id: string;
  source_layer: string;
  target_layer: string;
  old_content: string;
  new_content: string;
  old_weight: number;
  new_weight: number;
  purified: boolean;
}

/**
 * 迁移执行结果
 */
export interface MigrationResult {
  migrated: number;
  /** 本次迁移后目标层实际生效的新 memory_id 列表 */
  migrated_ids: string[];
  /** 旧 ID → 新 ID 及前后内容/权重映射，供调用方与日志溯源 */
  mappings: MigrationMapping[];
  source_layer: string;
  target_layer: string;
  before: UsageSnapshot;
  after: UsageSnapshot;
  stopped_reason: 'not_triggered' | 'reach_stop_threshold' | 'target_full' | 'all_migrated';
}

/**
 * 梯度记忆全局配置
 * 仅保留跨层级通用规则，层级专属配置全部下沉到 layers 数组
 */
export interface GradientMemoryConfig {
  /** 单次召回最大条目数 */
  recall_top_n: number;
  /** 最终召回最低相关度总分阈值 */
  min_relevance_score: number;
  /** 是否启用无效内容自动过滤 */
  enable_filter: boolean;
  /** 是否启用满容自动淘汰 */
  enable_purge: boolean;
  /** 初始权重计算公式参数（全局生效） */
  weight: WeightConfig;
  /** 梯度层级配置数组，新增层级仅需补充本数组 */
  layers: GradientLayerConfig[];
  scheduler: {
    /** 是否开启永久-梯度记忆冲突过滤 */
    enable_conflict_filter: boolean;
    /** 统一检索默认召回数量 */
    default_recall_top_n: number;
    /** 梯度记忆最低召回权重，低于此阈值的记忆不进入结果（支撑遗忘逻辑） */
    min_recall_weight: number;
  };
  confidence: {
    /** 中置信限定词前缀列表 */
    medium_prefixes: string[];
    /** 无匹配结果默认兜底话术 */
    no_result_reply: string;
    /** 大模型侧记忆使用规则 */
    usage_guideline: string;
  };
  correction: {
    /** 三类意图识别关键词 */
    intent_keywords: {
      correct: string[];
      boost: string[];
      forget: string[];
    };
    /** 操作结果回复话术模板 */
    reply_templates: {
      correct: string;
      boost: string;
      forget: string;
      fail: string;
    };
  };
  dialog_writer: {
    /** 正向触发关键词：命中则判定为可写入 */
    trigger_keywords: {
      fact: string[];
      event: string[];
      confirm: string[];
    };
    /** 反向排除关键词：命中则不写入 */
    exclude_keywords: {
      greeting: string[];
      emotion: string[];
      trivial: string[];
    };
    /** 重复内容去重时间窗口，单位毫秒 */
    duplicate_window_ms: number;
    /**
     * W18（v0.8.4/DfF 零 LLM 路径）：写入触发模式
     * - 'score'（默认）：命中触发词保持现有权重；未命中仍写入但初始权重 × untriggered_weight_factor；exclude 仍硬排除
     * - 'gate'：保留旧硬门槛行为（未命中触发词 → trigger_filtered），可回退
     */
    trigger_mode?: 'gate' | 'score';
    /** W18：'score' 模式下未命中触发词的权重系数（默认 0.7） */
    untriggered_weight_factor?: number;
  };
  dialog_retriever: {
    /** 正向触发关键词：命中则触发检索 */
    trigger_keywords: {
      question: string[];
      recall: string[];
      confirm: string[];
    };
    /** 反向排除关键词：命中则不触发检索 */
    exclude_keywords: {
      statement: string[];
      greeting: string[];
      command: string[];
    };
    /** 触发检索时默认召回条数 */
    default_recall_count: number;
  };
  /** 单条记忆最大字符长度，超长自动截断 */
  max_content_length: number;
  conflict_detection: ConflictDetectionConfig;
  /**
   * W16（DfF-Spec T-01/T-03）：生产写入路径的取代检测（纯规则）
   * 可选；缺省按默认配置（enabled=true）处理；enabled=false 时行为与 spec-ref-v0 一致
   */
  supersede_detection?: {
    /** 独立开关（默认 true）；false 时关闭取代检测 */
    enabled?: boolean;
    /** 变更信号词（可选，覆盖默认表） */
    change_markers?: string[];
    /** 属性词表（可选，覆盖默认表） */
    attribute_words?: string[];
  };
  migration: MigrationConfig;
  audit_log: AuditLogConfig;
  /** 技能记忆域路由配置（可选；缺省时用默认关键词） */
  skill_domain?: SkillDomainConfig;
  /** 向量召回预留配置（阶段3 实现；默认禁用，仅留接口位） */
  vector_search?: VectorSearchConfig;
  // 异步合并增强配置（可选，兼容旧配置）
  merge_enhance?: MergeEnhanceConfig;
}

/**
 * 权重计算配置
 * 权重三档与迁移锁相关配置
 */
export interface WeightConfig {
  base_score: number;
  active_mention_bonus: number;
  emotion_score_map: Record<string, number>;
  confirm_boost: number;
  // [新增] 权重三档与更新增量
  optimistic_add_weight: number;
  fallback_add_weight: number;
  update_boost: number;
  adjust_weight_options: number[];
}

// 冲突与去重配置
export interface ConflictDetectionConfig {
  /** 是否启用冲突与去重检测 */
  enable: boolean;
  /** 判定为重复的相似度阈值 (0-1) */
  similarity_threshold: number;
  /** 矛盾词典（新老记忆命中相反词视为冲突） */
  opposite_words_map: Record<string, string[]>;
}

export interface MigrationConfig {
  /** 写入后是否自动异步触发迁移，默认 false 保持旧测试稳定 */
  enable_auto_trigger: boolean;
}

export interface AuditLogConfig {
  /** 内部操作流水日志开关，默认 false */
  enable: boolean;
}

// 更新/加固/合并结果类型
export interface UpdateMemoryResult {
  status: 'success' | 'failed';
  reason?:
    | 'id_not_found'
    | 'content_mismatch'
    | 'empty_update'
    | 'invalid_delta'
    | 'internal_error'
    | undefined;
  memory_id?: string;
  layer_id?: string;
  content?: string;
  weight?: number;
}

export interface AdjustMemoryResult {
  status: 'success' | 'failed_fallback_added' | 'failed';
  memory_id?: string;
  new_memory_id?: string;
  reason?: string | undefined;
}

export interface BoostMemoryResult {
  status: 'success' | 'failed';
  new_memory_id?: string | undefined;
  old_memory_id?: string | undefined;
  reason?: string | undefined;
}

export interface MergeMemoryResult {
  status: 'success' | 'failed';
  kept_id?: string;
  removed_id?: string;
  layer_id?: string;
  weight?: number;
  content?: string;
  reason?: string | undefined;
}

// 记忆域类型
export type MemoryDomain = 'general' | 'skill';

// 技能域路由配置
export interface SkillDomainConfig {
  /** 域路由关键词：命中即判定为 skill 域（规则兜底，AI 显式传 domain 时以 AI 为准） */
  route_keywords: string[];
}

// 异步合并增强配置
export interface MergeEnhanceConfig {
  /** 总开关（控制定时器是否启动；手动 runMergeEnhanceOnce 不受此开关限制） */
  enable: boolean;
  /** 定时扫描间隔，毫秒 */
  scan_interval_ms: number;
  /** 扫描对象权重上限（低于等于该值的底层记忆会被扫描） */
  low_weight_threshold: number;
  /** 内容相似度匹配阈值（0-1） */
  similarity_threshold: number;
  /** 单轮最多处理条数 */
  max_batch: number;
  /** 每条扫描对象的候选召回数量（预留） */
  candidate_top_n: number;
}

// 异步合并增强结果
export interface MergeEnhanceResult {
  scanned: number;
  merged: number;
  skipped: number;
  failed: number;
  merged_pairs: Array<{ kept_id: string; removed_id: string; layer_id: string }>;
}
