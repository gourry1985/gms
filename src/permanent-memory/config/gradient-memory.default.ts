import type { GradientMemoryConfig } from '../types/gradient-memory.types.js';

export const DEFAULT_GRADIENT_CONFIG: GradientMemoryConfig = {
  // ========== 全局通用配置（跨层级生效） ==========
  /** 单次召回最大条目数 */
  recall_top_n: 5,
  /** 最终召回最低相关度总分阈值 */
  min_relevance_score: 10,
  /** 是否启用无效内容自动过滤 */
  enable_filter: true,
  /** 是否启用满容自动淘汰 */
  enable_purge: false,
  /** 初始权重计算公式参数 */
  weight: {
    base_score: 50,
    active_mention_bonus: 20,
    // 情绪标签对应加分
    emotion_score_map: {
      neutral: 0,
      positive: 10,
      negative: 15,
      anxious: 20,
      excited: 20,
    },
    confirm_boost: 10,
    // 权重三档与更新增量
    optimistic_add_weight: 30,
    fallback_add_weight: 20,
    update_boost: 10, // [说明] 预留：adjust_memory 当前走 adjust_weight_options(+10/-10/0)，此值未启用
    adjust_weight_options: [10, -10, 0],
  },

  // ========== 梯度层级配置（每个层级完整对应GradientLayerConfig） ==========
  layers: [
    {
      layer_id: 'l1',
      max_count: 80,
      trigger_threshold: 0.8,
      stop_threshold: 0.7,
      weight_decay_rate: 0.8,
      fidelity_level: 2,
      // W18（v0.8.4）：纯规则 2-gram 查询 + 粗标签下阈值试验三档 0.30/0.20/0.15 后采纳 0.15
      // （覆盖率 41.3%→61.3%→70.0%，gold 命中 29→45→49 不降；误召回率 32.8%→39.0%→45.5%；详见 handoff §10）
      match_threshold: 0.15,
      // 三维度加权匹配：内容 60% / 实体 30% / 分类 10%
      match_dim_weights: {
        content: 0.6,
        entity: 0.3,
        category: 0.1,
      },
      // 同源去重开关（核心实体集合 + 内容指纹双判定）
      match_dedup_enable: true,
      // 排序因子优先级：匹配得分 > 保真等级 > 记忆权重
      sort_priority: {
        score: 1,
        fidelity: 2,
        weight: 3,
      },
      upper_layer: 'l2',
      lower_layer: null,
      id_prefix: 'mem_l1',
      purify_rules: {
        stage: '底层写入校验',
        min_ratio: 0.3,
        max_ratio: 0.5,
        min_clause_coverage: 0.6,
        required_facts: ['核心事实', '关键事件', '明确偏好'],
        forbidden_content: ['冗余语气词', '重复表述', '无意义寒暄'],
        emotion_labels: ['positive', 'negative', 'neutral', 'anxious', 'excited'],
        empty_output: '无有效信息留存',
      },
    },
    {
      layer_id: 'l2',
      max_count: 120,
      trigger_threshold: 0.9,
      stop_threshold: 0.8,
      weight_decay_rate: 0.8,
      fidelity_level: 3,
      match_threshold: 0.25,
      // 三维度加权匹配：内容 60% / 实体 30% / 分类 10%
      match_dim_weights: {
        content: 0.6,
        entity: 0.3,
        category: 0.1,
      },
      // 同源去重开关（核心实体集合 + 内容指纹双判定）
      match_dedup_enable: true,
      // 排序因子优先级：匹配得分 > 保真等级 > 记忆权重
      sort_priority: {
        score: 1,
        fidelity: 2,
        weight: 3,
      },
      upper_layer: 'l3',
      lower_layer: 'l1',
      id_prefix: 'mem_l2',
      purify_rules: {
        stage: 'L1→L2 模糊化沉淀',
        min_ratio: 0.3,
        max_ratio: 0.5,
        min_clause_coverage: 0.6,
        required_facts: ['核心事实', '关键事件', '明确偏好'],
        forbidden_content: ['冗余语气词', '重复表述', '无意义寒暄'],
        emotion_labels: ['positive', 'negative', 'neutral', 'anxious', 'excited'],
        empty_output: '无有效信息留存',
      },
    },
    {
      layer_id: 'l3',
      max_count: 50,
      trigger_threshold: 0.9,
      stop_threshold: 0.8,
      weight_decay_rate: 0.8,
      fidelity_level: 3,
      match_threshold: 0.25,
      // 三维度加权匹配：内容 60% / 实体 30% / 分类 10%
      match_dim_weights: {
        content: 0.6,
        entity: 0.3,
        category: 0.1,
      },
      // 同源去重开关（核心实体集合 + 内容指纹双判定）
      match_dedup_enable: true,
      // 排序因子优先级：匹配得分 > 保真等级 > 记忆权重
      sort_priority: {
        score: 1,
        fidelity: 2,
        weight: 3,
      },
      upper_layer: null,
      lower_layer: 'l2',
      id_prefix: 'mem_l3',
      purify_rules: {
        stage: 'L2→L3 模糊化沉淀',
        min_ratio: 0.3,
        max_ratio: 0.5,
        min_clause_coverage: 0.6,
        required_facts: ['核心事实', '关键事件', '明确偏好'],
        forbidden_content: ['冗余语气词', '重复表述', '无意义寒暄'],
        emotion_labels: ['positive', 'negative', 'neutral', 'anxious', 'excited'],
        empty_output: '无有效信息留存',
      },
    },
  ],

  // 调度、置信度、修正模块默认配置
  scheduler: {
    enable_conflict_filter: true,
    default_recall_top_n: 5,
    min_recall_weight: 10, // 遗忘后权重5低于阈值，默认不召回
  },
  confidence: {
    medium_prefixes: ['我记得', '之前聊过', '印象里', '好像是'],
    no_result_reply: '我记不太清这件事了，没什么印象。',
    usage_guideline: `【记忆内容使用规则】
1. permanent（永久记忆）为确定事实，可直接陈述，无需加限定词；
2. l1（短期记忆）为近期高保真信息，可正常表述；
3. l2（中期记忆）为摘要化记忆，表述前必须加「我记得」「之前聊过」类限定词，不得作为确定事实断言；
4. l3（长期记忆）为模糊化记忆，表述前必须加「我印象里」「好像是」类限定词，不得作为确定事实断言；
5. 没有匹配到对应记忆时，直接承认记不清楚，禁止编造内容补全答案。`,
  },
  correction: {
    intent_keywords: {
      correct: ['不对', '你记错了', '应该是', '其实是', '搞错了', '不是的'],
      boost: ['对就是', '没错', '记下来', '别忘记', '很重要', '记牢'],
      forget: [
        '请忘记这段记忆',
        '把这件事忘了',
        '忘了这件事吧',
        '别再提这件事了',
        '请删掉这段记忆',
      ],
    },
    reply_templates: {
      correct: '好的，我记下来了。',
      boost: '好的，我记牢一点。',
      forget: '好的，我不提了。',
      fail: '抱歉，我没找到对应的记忆。',
    },
  },
  dialog_writer: {
    trigger_keywords: {
      fact: ['我是', '我叫', '我在', '我住在', '我喜欢', '我不喜欢', '我的'],
      event: ['明天', '下周', '约定', '计划', '决定', '要去', '要做'],
      confirm: ['没错', '对的', '就是这样', '确认', '定了'],
    },
    exclude_keywords: {
      greeting: ['你好', '哈喽', '在吗', '早上好', '晚安', '哈哈'],
      emotion: ['好烦', '好累', '气死了', '开心', '难受'],
      trivial: ['嗯', '哦', '啊', '好的', '收到', '知道了'],
    },
    duplicate_window_ms: 24 * 60 * 60 * 1000, // 24小时
    // W18（v0.8.4）：触发词从硬门槛改为打分；'gate' 可回退旧行为
    trigger_mode: 'score',
    untriggered_weight_factor: 0.7,
  },
  dialog_retriever: {
    trigger_keywords: {
      question: ['什么', '哪里', '什么时候', '是谁', '多少', '怎么', '为什么'],
      recall: ['还记得', '之前说过', '上次聊到', '关于那件事', '之前聊过'],
      confirm: ['是吗', '对不对', '是不是', '真的吗', '确认一下'],
    },
    exclude_keywords: {
      statement: ['我觉得', '我认为', '我想', '其实'],
      greeting: ['你好', '哈喽', '好的', '嗯', '哦', '收到'],
      command: ['忘记', '加固', '修正', '记下来'],
    },
    default_recall_count: 5,
  },
  max_content_length: 500,
  // 冲突与去重配置
  conflict_detection: {
    enable: true,
    similarity_threshold: 0.85,
    opposite_words_map: {
      喜欢: ['讨厌', '不喜欢', '反感'],
      能: ['不能', '不可以', '无法'],
      是: ['不是', '并非'],
      有: ['没有', '无'],
    },
  },
  // 迁移锁与自动触发
  migration: {
    enable_auto_trigger: true,
  },
  // W16（DfF-Spec T-01/T-03）：生产写入路径取代检测（纯规则）
  // enabled:false → 关闭取代检测，行为与 spec-ref-v0 一致（可回退）
  supersede_detection: {
    enabled: true,
  },
  // 内部审计日志（默认关闭）
  audit_log: {
    enable: false,
  },
  // 技能记忆域路由配置（AI 未显式指定 domain 时的规则兜底）
  skill_domain: {
    route_keywords: [
      '步骤',
      '操作',
      '怎么做',
      '如何做',
      '流程',
      '方法',
      '教程',
      '命令',
      '配置',
      '安装',
      '部署',
      '执行',
      '运行',
      '报错',
      '错误',
      '修复',
      '解决',
      '调试',
      'API',
      '接口',
      '参数',
      '语法',
    ],
  },
  // 异步合并增强默认配置（默认关闭定时器）
  merge_enhance: {
    enable: false,
    scan_interval_ms: 300000, // 5 分钟
    low_weight_threshold: 30, // 覆盖乐观写入 30 / 兜底新增 20
    similarity_threshold: 0.8,
    max_batch: 10,
    candidate_top_n: 5,
  },
  vector_search: {
    enabled: false,
    top_n: 5,
    min_score: 0.3,
  },
};

// 默认配置文件路径
export const DEFAULT_CONFIG_PATH = './data/gradient-memory.config.json';
// 默认记忆数据文件路径
export const DEFAULT_DATA_PATH = './data/gradient-memory.data.json';
