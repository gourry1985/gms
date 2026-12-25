/**
 * W16（DfF-Spec T-01/T-03）：纯规则「同一属性出现新取值」取代检测。
 *
 * 目标：把取代检测接到生产写入路径（addMemory → _executeAddMemory），
 * 让事实变更时旧条目能被标 invalidated_at（保留原文，不删除）。
 *
 * 设计原则（来自 handoff §8.5）：
 *  - 纯规则可用（不依赖 LLM / 不依赖 entity tags）
 *  - 保守：只对「明显是变更的措辞 + 同一属性词」判定；做不到的组合放着不判
 *    （宁可漏判，不要错判 —— 错判会把有效记忆标成失效，比不标更糟）
 *  - 轻量：新写入无变更信号时只做一次正则测试，几乎零开销
 *
 * 判定规则（全部满足才返回候选旧条目）：
 *  1. 新内容包含「变更信号词」（改成 / 改为 / 换了 / 不再 …）
 *  2. 新内容包含至少一个「属性词」（风格 / 工期 / 目的地 …）
 *  3. 当前有效条目中，命中同一属性词的条目恰有 1 条（唯一 → 无歧义）；
 *     0 条或 ≥2 条均不判（0=无旧事实，≥2=存在歧义，都不该猜）
 *  4. 该候选不是新内容本身（新条目还未写入，天然满足；内容完全相同的排除）
 *
 * 这里的「属性词表」是可配置的（GradientMemoryConfig.supersede_detection.attribute_words），
 * 新增属性词只需改配置，不改代码逻辑。
 */

export interface SupersedeDetectionConfig {
  /** 独立开关：false 时行为与 spec-ref-v0 一致（不做取代检测） */
  enabled?: boolean;
  /** 变更信号词（出现其一才进入取代检测） */
  change_markers?: string[];
  /** 属性词表（同一属性词才算可能同一属性） */
  attribute_words?: string[];
}

export interface SupersedeCandidateItem {
  memory_id: string;
  content: string;
  invalidated_at?: number | null;
  entity_tags?: string[];
}

/** 默认变更信号词（可被配置覆盖） */
export const DEFAULT_SUPERSEDE_CHANGE_MARKERS = [
  '改成',
  '改为',
  '改到',
  '改了',
  '改看',
  '改去',
  '改找',
  '改在',
  '换成了',
  '换成',
  '换了',
  '换人',
  '换了一家',
  '换了个',
  '不再',
  '不去了',
  '不去',
  '先放着',
  '先放一放',
  '变成',
  '提前到',
  '推迟到',
  '降到',
  '加到',
  '提到',
  '涨到',
  '调成',
  '调整为',
  '调整到',
  '决定改',
  '改买',
  '改租',
];

/** 默认属性词表（可被配置覆盖）：常见"事实属性"的称谓 */
export const DEFAULT_SUPERSEDE_ATTRIBUTE_WORDS = [
  '装修风格',
  '风格',
  '工期',
  '预算',
  '目的地',
  '出行日期',
  '出发时间',
  '训练频率',
  '训练方法',
  '饮食方案',
  '施工方',
  '施工队',
  '返工时间',
  '练习时间',
  '上课时间',
  '老师',
  '种植品种',
  '施肥方案',
  '意向学校',
  '目标院校',
  '目标学校',
  '目标公司',
  '目标车型',
  '看车时间',
  '报名批次',
  '复查时间',
  '复查项目',
  '上架时间',
  '入职时间',
  '开工时间',
  '开业时间',
  '起租时间',
  '租期',
  '租金',
  '月薪',
  '薪资',
  '底线',
  '剂量',
  '产检医院',
  '产检间隔',
  '桌数',
  '仪式形式',
  '座位安排',
  '打包方式',
  '搬家日期',
  '阅读计划',
  '书单',
  '课程类型',
  '专业方向',
  '学习方式',
  '报班机构',
  '护工安排',
  '疫苗计划',
  '办理进度',
  '报销比例',
  '住址',
  '居住地',
  '地址',
  '手机号',
  '生日',
  '体重',
  '身高',
];

interface CompiledSupersedeMatcher {
  markerRe: RegExp;
  attributeWords: string[];
}

const compiledCache = new WeakMap<object, CompiledSupersedeMatcher>();

function escapeRegExp(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 缺省配置的稳定缓存键（避免无 config 时每次 new 对象导致 WeakMap miss） */
const DEFAULT_SUPERSEDE_CONFIG: SupersedeDetectionConfig = Object.freeze({});

function getCompiled(config?: SupersedeDetectionConfig): CompiledSupersedeMatcher {
  const source = config ?? DEFAULT_SUPERSEDE_CONFIG;
  const cached = compiledCache.get(source);
  if (cached) return cached;
  const markers =
    config?.change_markers && config.change_markers.length > 0
      ? config.change_markers
      : DEFAULT_SUPERSEDE_CHANGE_MARKERS;
  const attributes =
    config?.attribute_words && config.attribute_words.length > 0
      ? config.attribute_words
      : DEFAULT_SUPERSEDE_ATTRIBUTE_WORDS;
  const markerRe = new RegExp(markers.map(escapeRegExp).join('|'));
  const compiled: CompiledSupersedeMatcher = { markerRe, attributeWords: attributes };
  compiledCache.set(source, compiled);
  return compiled;
}

/**
 * 判断新内容是否包含"变更信号"（快速路径：无信号时几乎零成本）
 */
export function hasSupersedeMarker(content: string, config?: SupersedeDetectionConfig): boolean {
  if (!content) return false;
  return getCompiled(config).markerRe.test(content);
}

/**
 * 在一组条目中找出被新内容取代的唯一旧条目。
 * @returns 被取代的旧条目；找不到或存在歧义时返回 null（保守：宁可漏判）
 */
export function findSupersededItem<T extends SupersedeCandidateItem>(
  newContent: string,
  items: Iterable<T>,
  config?: SupersedeDetectionConfig
): { item: T; attribute: string } | null {
  if (!newContent) return null;
  const compiled = getCompiled(config);
  if (!compiled.markerRe.test(newContent)) return null;

  // 找出新内容命中的属性词（去重，长词优先，避免"风格"与"装修风格"重复计数）
  const matchedAttributes: string[] = [];
  for (const attr of compiled.attributeWords) {
    if (attr && newContent.includes(attr)) matchedAttributes.push(attr);
  }
  if (matchedAttributes.length === 0) return null;

  // 候选池：当前有效（invalidated_at 为空）且内容不相同的旧条目
  let pool: T[] | null = null;
  for (const it of items) {
    if (it.invalidated_at !== undefined && it.invalidated_at !== null) continue;
    if (it.content === newContent) continue;
    (pool ??= []).push(it);
  }
  if (!pool || pool.length === 0) return null;

  // 逐个属性词看是否恰好命中 1 条旧条目；命中 0 或 ≥2 都跳过（避免误判）
  for (const attr of matchedAttributes) {
    let found: T | null = null;
    let count = 0;
    for (const it of pool) {
      if (it.content.includes(attr)) {
        count++;
        found = it;
        if (count > 1) break;
      }
    }
    if (count === 1 && found) {
      return { item: found, attribute: attr };
    }
  }
  return null;
}

/** 传入配置是否启用取代检测（缺省按开启处理；显式 false 才关闭） */
export function isSupersedeDetectionEnabled(config?: SupersedeDetectionConfig | null): boolean {
  if (!config) return true;
  return config.enabled !== false;
}
