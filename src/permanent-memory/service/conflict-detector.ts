/**
 * X-02（DfF-Spec，W15）：结构化矛盾对检测（纯规则，不裁决）
 *
 * 规则判定依据"取值互斥 / 语义互斥"，而不是词面重叠：
 *  - negation：一方含某词，另一方含其在 opposite_words_map 中的反义词
 *  - temporal：一方表达未完成/将来，另一方表达已完成/过去
 *  - entity：同一称呼（人名）在不同条目里指向不同身份关系
 *  - value：同一槽位（共享前缀/否定限定词之外）取不同值
 * 反例："预算 25 万" 与 "预算不含家电" 只共享词面，不构成矛盾（负向限定词不触发 value）。
 *
 * 输出字段严格对齐 SPEC 附录 C；不得出现 correct/winner/is_true/recommend/suggested。
 */

export interface ConflictDetectorItem {
  memory_id: string;
  content: string;
  valid_from?: number | null;
  invalidated_at?: number | null;
  create_time?: number;
  role?: string;
}

export interface ConflictDetectorConfig {
  opposite_words_map: Record<string, string[]>;
  /** 已不再需要：value 判定由槽位/否定词规则完成，保留以兼容调用方 */
  similarity_threshold?: number;
}

import type { ConflictPair } from '../types/gradient-memory.types.js';

/** 关系词表（entity 冲突用）：同一称呼在不同条目里指向不同的"称谓" */
const RELATION_WORDS = [
  '女儿',
  '儿子',
  '外甥女',
  '外甥',
  '侄女',
  '侄子',
  '孙女',
  '孙子',
  '妻子',
  '丈夫',
  '老婆',
  '老公',
  '母亲',
  '父亲',
  '妈妈',
  '爸爸',
  '姐姐',
  '妹妹',
  '哥哥',
  '弟弟',
  '朋友',
  '同事',
  '同学',
  '老板',
  '领导',
  '老师',
  '邻居',
  '闺蜜',
];

/** 将来/未完成标记 */
const FUTURE_MARKERS = [
  '下周',
  '下个月',
  '明年',
  '明天',
  '后天',
  '下周',
  '下周日',
  '下周六',
  '下周一',
  '下周二',
  '下周三',
  '下周四',
  '下周五',
  '准备',
  '打算',
  '计划',
  '预计',
  '将会',
  '将要',
  '原定',
  '约定',
  '定于',
];

/** 完成/过去标记 */
const PAST_MARKERS = [
  '已经',
  '已完成',
  '完成了',
  '结束了',
  '交房了',
  '已经交房',
  '上周',
  '上个月',
  '去年',
  '昨天',
  '前天',
  '之前',
  '以前',
];

/** 负向/限定词：出现时不做 value 冲突（如"不含家电""不是我的"） */
const QUALIFIER_NEGATIONS = [
  '不含',
  '不包括',
  '不算',
  '不包括',
  '除此之外',
  '另外',
  '其他',
  '还有',
  '但',
  '不过',
  '只是',
  '除非',
];

function stripPunctuation(text: string): string {
  return (text || '')
    .replace(/[\s，。！？、,.!?;:："'“”‘’（）()【】\[\]{}<>《》…—\-_/\\]/g, '')
    .toLowerCase();
}

/** 规范化用于比较：去空白 + 标点 + 尾部的"了" */
function normalizeForCompare(text: string): string {
  return stripPunctuation(text).replace(/了$/g, '');
}

function makeEvidence(item: ConflictDetectorItem): ConflictPair['evidence']['a'] {
  // 目前条目没有 turn/session 字段；缺失写 null（不许省略键）。writer 用 role（user/assistant）
  return {
    turn: null,
    session: null,
    writer: item.role ?? null,
  };
}

function buildPair(
  a: ConflictDetectorItem,
  b: ConflictDetectorItem,
  conflict_type: ConflictPair['conflict_type']
): ConflictPair {
  const aTime = typeof a.valid_from === 'number' ? a.valid_from : null;
  const bTime = typeof b.valid_from === 'number' ? b.valid_from : null;
  let time_gap: number | null = null;
  if (aTime !== null && bTime !== null) {
    time_gap = Math.round(Math.abs(bTime - aTime) / 1000);
  }
  return {
    a_id: a.memory_id,
    b_id: b.memory_id,
    conflict_type,
    detected_by: 'rule',
    time_gap,
    evidence: { a: makeEvidence(a), b: makeEvidence(b) },
  };
}

/** 一方含 word，另一方含 opposite 或反向 */
function detectNegation(
  aText: string,
  bText: string,
  oppositeMap: Record<string, string[]>
): boolean {
  for (const [word, opposites] of Object.entries(oppositeMap)) {
    const aHasWord = aText.includes(word);
    const bHasWord = bText.includes(word);
    const aHasOpp = opposites.some((opp) => aText.includes(opp));
    const bHasOpp = opposites.some((opp) => bText.includes(opp));
    if ((aHasWord && bHasOpp) || (bHasWord && aHasOpp)) return true;
  }
  return false;
}

function hasAny(text: string, words: string[]): boolean {
  return words.some((w) => text.includes(w));
}

/** temporal：一方是对将来/计划的陈述，另一方是已完成/过去的陈述 */
function detectTemporal(aText: string, bText: string): boolean {
  const aFuture = hasAny(aText, FUTURE_MARKERS);
  const bFuture = hasAny(bText, FUTURE_MARKERS);
  const aPast = hasAny(aText, PAST_MARKERS);
  const bPast = hasAny(bText, PAST_MARKERS);
  // 一边有 future 且另一边有 past（且不是同一句两者都有）
  if (aFuture && !aPast && bPast && !bFuture) return true;
  if (bFuture && !bPast && aPast && !aFuture) return true;
  return false;
}

/** 抽取 "关系词+叫+姓名" 与 "姓名+是+关系词" 两种句式中的（姓名→关系）映射 */
function extractRelationMap(text: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const add = (name: string, relation: string) => {
    if (!name || !relation) return;
    const list = map.get(name) ?? [];
    if (!list.includes(relation)) list.push(relation);
    map.set(name, list);
  };
  // 关系词叫/名叫 姓名，例：我女儿叫糖糖
  for (const rel of RELATION_WORDS) {
    const re = new RegExp(`(?:我|的)?${rel}(?:叫|名叫)([\\u4e00-\\u9fa5A-Za-z0-9]{1,6})`);
    const m = text.match(re);
    if (m && m[1]) add(m[1], rel);
  }
  // 姓名是/是我 关系词，例：糖糖是我外甥女 / 糖糖是我的外甥女
  for (const rel of RELATION_WORDS) {
    const re = new RegExp(`([\\u4e00-\\u9fa5A-Za-z0-9]{1,6})(?:是|为)(?:我|我的)?${rel}`);
    const m = text.match(re);
    if (m && m[1]) {
      const name = m[1].replace(/^(?:我的|我|这个|那个)/, '');
      if (name) add(name, rel);
    }
  }
  return map;
}

/** entity：同一称呼（姓名）在不同条目里被赋予互相排斥的关系 */
function detectEntity(aText: string, bText: string): boolean {
  const aMap = extractRelationMap(aText);
  const bMap = extractRelationMap(bText);
  for (const [name, aRels] of aMap) {
    const bRels = bMap.get(name);
    if (!bRels || bRels.length === 0) continue;
    const same = aRels.some((r) => bRels.includes(r));
    if (!same) return true;
  }
  return false;
}

/**
 * value：同槽位不同取值。
 * 规则保守：必须有共同前缀（>=2 个字符的骨架），其后余下的值互不相同、都非空，
 * 且余值里不含否定/限定词（否则只是补充说明，不是互斥取值）。
 */
function detectValue(aText: string, bText: string): boolean {
  const a = normalizeForCompare(aText);
  const b = normalizeForCompare(bText);
  if (!a || !b || a === b) return false;
  const minLen = Math.min(a.length, b.length);
  if (minLen < 3) return false;
  let common = 0;
  while (common < minLen && a[common] === b[common]) common++;
  if (common < 2) return false;
  const aRest = a.slice(common);
  const bRest = b.slice(common);
  if (!aRest || !bRest || aRest === bRest) return false;
  // 负向/限定词：如"不含家电"只是补充，不构成冲突
  if (hasAny(aRest, QUALIFIER_NEGATIONS) || hasAny(bRest, QUALIFIER_NEGATIONS)) return false;
  // 余值宜短（是"取值"而非长句），长度差太大时通常是补充描述而非互斥值
  const maxRest = Math.max(aRest.length, bRest.length);
  if (maxRest > 8) return false;
  return true;
}

/** 检测两条条目间的冲突类型（无冲突返回 null） */
export function detectConflictType(
  a: ConflictDetectorItem,
  b: ConflictDetectorItem,
  config: ConflictDetectorConfig
): ConflictPair['conflict_type'] | null {
  if (!a || !b || a.memory_id === b.memory_id) return null;
  const aText = stripPunctuation(a.content);
  const bText = stripPunctuation(b.content);
  if (!aText || !bText) return null;
  if (aText === bText) return null;

  // 1) 否定/反义（最高优先，如 喜欢/讨厌）
  if (detectNegation(aText, bText, config.opposite_words_map)) return 'negation';
  // 2) 时序（计划 vs 已完成）
  if (detectTemporal(aText, bText)) return 'temporal';
  // 3) 实体：同一称呼不同关系
  if (detectEntity(aText, bText)) return 'entity';
  // 4) 取值不同
  if (detectValue(aText, bText)) return 'value';
  return null;
}

/** 两条条目的较早/较晚排序（按 valid_from；null 视为未知排后；相同则按 create_time） */
function orderByValidFrom(
  a: ConflictDetectorItem,
  b: ConflictDetectorItem
): [ConflictDetectorItem, ConflictDetectorItem] {
  const at = typeof a.valid_from === 'number' ? a.valid_from : null;
  const bt = typeof b.valid_from === 'number' ? b.valid_from : null;
  if (at !== null && bt !== null) {
    if (at !== bt) return at <= bt ? [a, b] : [b, a];
  } else if (at !== null && bt === null) {
    return [a, b];
  } else if (at === null && bt !== null) {
    return [b, a];
  }
  const ac = a.create_time ?? 0;
  const bc = b.create_time ?? 0;
  return ac <= bc ? [a, b] : [b, a];
}

/**
 * 在一组条目中找出全部两两冲突（仅检测当前有效条目之间；已失效的历史条目不参与
 * "现行事实"冲突对，避免把被取代的旧值再报成冲突）。
 * @returns 若存在冲突则返回 ConflictPair[]，无冲突返回 undefined（调用方据此不输出 conflicts 键）
 */
export function detectConflicts(
  items: ConflictDetectorItem[],
  config: ConflictDetectorConfig,
  options?: { includeInvalidated?: boolean }
): ConflictPair[] | undefined {
  const pool = options?.includeInvalidated
    ? items
    : items.filter((it) => it.invalidated_at === undefined || it.invalidated_at === null);
  const pairs: ConflictPair[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const type = detectConflictType(pool[i]!, pool[j]!, config);
      if (!type) continue;
      const [a, b] = orderByValidFrom(pool[i]!, pool[j]!);
      const key = `${a.memory_id}|${b.memory_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push(buildPair(a, b, type));
    }
  }
  return pairs.length > 0 ? pairs : undefined;
}
