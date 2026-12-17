// [2026-12-05 AI 新增] Day3 任务三：L1→L2 提纯 Prompt 模板与输出解析
// [2026-12-05 AI 修改] 规则参数化：压缩比、必留项、必删项、情绪标签全部来自配置，L1→L2 与 L2→L3 共用同一模板
// [2026-12-05 AI 修改] Day3 任务三：全量配置化提纯规则，压缩比与Prompt规则统一由配置驱动
// [2026-12-05 AI 修改] 刚性原则（只减不增、三行格式）写死在模板底层，可变参数全部走配置；L1→L2与L2→L3复用同一套模板
import type { PurifyRulesConfig, GradientLayerItem } from '../types/gradient-layer.types.js'


export type PurifyStage = 'l1_to_l2' | 'l2_to_l3';

/**
 * 提纯规则配置：换档位只改这里，Prompt 文本、校验口径同步生效
 * 刚性规则（只减不增、三行输出格式）不属于可配置项，固化在模板底层
 */
// export interface PurifyRulesConfig {
//   /** 展示用档位名，会写进 Prompt 正文 */
//   stage: string;
//   /** 压缩比下限，如 0.3 表示原文的 30% */
//   min_ratio: number;
//   /** 压缩比上限，如 0.5 表示原文的 50% */
//   max_ratio: number;
//   /** 分句覆盖率阈值：低于该值判定为新增内容 */
//   min_clause_coverage: number;
//   /** 必须保留的信息类别 */
//   required_facts: string[];
//   /** 必须删除的信息类别 */
//   forbidden_content: string[];
//   /** 情绪标签候选值枚举 */
//   emotion_labels: string[];
//   /** 原文无有效信息时的固定输出 */
//   empty_output: string;
// }

// 公共基础规则，两档共用，仅比例不同
const REQUIRED_FACTS = [
  '数字',
  '人名',
  '时间',
  '地点',
  '约定事项',
  '用户明确表达的观点与偏好',
  '否定与限制条件（如「不能」「除了」「不要」）',
];
const FORBIDDEN_CONTENT = ['语气词', '寒暄', '重复表述', '题外话', '无信息增量的应答'];
const EMOTION_LABELS = ['neutral', 'positive', 'negative', 'anxious', 'excited'];

/**
 * 两档预设：L1→L2 保细节，L2→L3 只留骨架；后续新增档位在同一结构里加一条即可
 * 后续新增档位仅需在此对象中追加一条，Prompt 与校验器自动适配
 */
export const PURIFY_RULES: Record<PurifyStage, PurifyRulesConfig> = {
  l1_to_l2: {
    stage: 'L1→L2',
    min_ratio: 0.3,
    max_ratio: 0.5,
    min_clause_coverage: 0.4,
    required_facts: REQUIRED_FACTS,
    forbidden_content: FORBIDDEN_CONTENT,
    emotion_labels: EMOTION_LABELS,
    empty_output: '无信息增量',
  },
  l2_to_l3: {
    stage: 'L2→L3',
    min_ratio: 0.15,
    max_ratio: 0.3,
    min_clause_coverage: 0.4,
    required_facts: REQUIRED_FACTS,
    forbidden_content: FORBIDDEN_CONTENT,
    emotion_labels: EMOTION_LABELS,
    empty_output: '无信息增量',
  },
};

function percent(value: number): string {
  return `${Number((value * 100).toFixed(0))}%`;
}

/**
 * 按配置生成系统 Prompt；比例、必留项、必删项都不写死在文本里
 */
export function buildPurifySystemPrompt(rules: PurifyRulesConfig): string {
  return `你是对话记忆提纯器。唯一任务：把一条 ${rules.stage} 的原始记忆压缩为摘要。

刚性规则（违反任意一条即视为失败）：
1. 只做删减，绝不新增：不得添加原文没有的事实、细节、推论、评价、建议或情绪。
2. 必须保留：${rules.required_facts.join('、')}。
3. 必须删除：${rules.forbidden_content.join('、')}。
4. 长度控制在原文的 ${percent(rules.min_ratio)}~${percent(rules.max_ratio)}（按字数计）。信息密度优先：宁可删掉修饰，绝不能丢关键事实。

只输出下面三行，不要解释、不要前后缀、不要代码块：
核心事件：<一句话，谁 + 做了什么 / 发生了什么>
关键实体：<用「、」分隔，无则写「无」>
情绪标签：<${rules.emotion_labels.join(' / ')} 之一>

若原文没有任何可用信息（纯应答、纯寒暄），输出：
核心事件：${rules.empty_output}
关键实体：无
情绪标签：neutral`;
}

/** 默认档位（L1→L2）的系统 Prompt，兼容既有调用 */
export const PURIFY_SYSTEM_PROMPT = buildPurifySystemPrompt(PURIFY_RULES.l1_to_l2);

/**
 * 提纯输入类型
 * 只强制要求提纯流程实际用到的字段；ID、权重、时间戳等元数据全部可选
 * 兼容旧调用方（不传 update_time）的同时，不放松对业务字段的约束
 */
export type PurifyInputItem = Pick<
  GradientLayerItem,
  'content' | 'role' | 'entity_tags' | 'category_tags' | 'emotion_tags'
> & Partial<Pick<
  GradientLayerItem,
  'memory_id' | 'weight' | 'create_time' | 'update_time'
>>;

/**
 * 组装单条记忆的提纯输入
 */
export function buildPurifyUserMessage(item: PurifyInputItem): string {
  const entities = item.entity_tags.length ? item.entity_tags.join('、') : '无';
  const categories = item.category_tags.length ? item.category_tags.join('、') : '无';
  const emotions = item.emotion_tags.length ? item.emotion_tags.join('、') : '无';

  return [
    '原始记忆：',
    `角色：${item.role}`,
    `内容：${item.content}`,
    `实体标签：${entities}`,
    `分类标签：${categories}`,
    `情绪标签（原值）：${emotions}`,
  ].join('\n');
}

/**
 * 一次拿到某个档位的 system + user，供上层调用模型
 */
export function buildPurifyMessages(
  item: GradientLayerItem,
  rules: PurifyRulesConfig = PURIFY_RULES.l1_to_l2
): { system: string; user: string } {
  return { system: buildPurifySystemPrompt(rules), user: buildPurifyUserMessage(item) };
}

export interface PurifiedMemory {
  core_event: string;
  entities: string[];
  emotion_tag: string;
  /** 拼装后写入下一层的正文，格式固定为「核心事件 + 关键实体 + 情绪标签」 */
  content: string;
}

/**
 * 解析模型输出；缺字段时按「无信息增量」降级，不抛错，保证迁移流程不中断
 */
export function parsePurifyOutput(raw: string): PurifiedMemory {
  const pick = (label: string): string => {
    const matched = raw.match(new RegExp(`${label}[:：]\\s*(.+)`));
    return matched ? (matched[1] ?? '').trim() : '';
  };

  const coreEvent = (pick('核心事件') || '无信息增量').replace(/[。；;]+$/, '');
  const entityRaw = pick('关键实体');
  const emotion = pick('情绪标签') || 'neutral';
  const entities =
    !entityRaw || entityRaw === '无' || entityRaw === '无。'
      ? []
      : entityRaw
          .split(/[、,，;；]/)
          .map(item => item.trim())
          .filter(Boolean);

  return {
    core_event: coreEvent,
    entities,
    emotion_tag: emotion,
    content: `核心事件：${coreEvent}；关键实体：${entities.length ? entities.join('、') : '无'}；情绪标签：${emotion}`,
  };
}
