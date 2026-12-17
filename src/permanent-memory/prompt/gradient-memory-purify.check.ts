// [2026-12-05 AI 新增] Day3 任务三：提纯结果规则校验
// 三条硬指标：压缩比 30%~50%、关键事实零丢失、无原文之外的新增内容
// [2026-12-05 AI 修改] Day3 任务三：校验阈值与配置文件对齐，默认值取自L1→L2档，避免两边硬编码不一致
// 三条硬指标：压缩比、关键事实零丢失、无原文之外的新增内容，全部支持按配置档位切换判定标准
import { PURIFY_RULES } from './gradient-memory-purify.prompt.js';

export interface PurifyCheckResult {
  ok: boolean;
  ratio: number;
  missing_facts: string[];
  coverage: number;
  added_clauses: string[];
  issues: string[];
}

const LABEL_PATTERNS = [/核心事件[:：]/g, /关键实体[:：]/g, /情绪标签[:：]/g];

interface PurifySections {
  core: string;
  entities: string;
  emotion: string;
}

/**
 * 拆出三行输出；缺标签时把全文当核心事件，保证老格式也能校验
 */
function splitSections(text: string): PurifySections {
  const coreMatched = text.match(/核心事件[:：]\s*([\s\S]*?)(?:关键实体[:：]|情绪标签[:：]|$)/);
  const entityMatched = text.match(/关键实体[:：]\s*([\s\S]*?)(?:情绪标签[:：]|$)/);
  const emotionMatched = text.match(/情绪标签[:：]\s*([\s\S]*)$/);

  return {
    core: (coreMatched?.[1] ?? text).trim(),
    entities: (entityMatched?.[1] ?? '').trim(),
    emotion: (emotionMatched?.[1] ?? '').trim(),
  };
}

/**
 * 归一化：去掉标点与空白，只留可比较的正文
 */
function normalize(text: string): string {
  return text.replace(/[\s，。；、：:,.;!?！？「」“”"'（）()【】[\]—…\-→]/g, '');
}

/**
 * 抽取必须保留的关键事实：数字、日期、百分比、中文数量
 */
export function extractFacts(text: string): string[] {
  const compact = text.replace(/\s/g, '');
  const patterns = [
    /[0-9]+(?:[.\-/年月日号:：%]+[0-9]+)*[%年月日号]?/g,
    /[一二三四五六七八九十百千万两]+(?:个)?(?:月|天|周|年|次|人|小时)/g,
  ];

  const facts: string[] = [];
  for (const pattern of patterns) {
    for (const matched of compact.match(pattern) ?? []) {
      if (!facts.includes(matched)) facts.push(matched);
    }
  }
  return facts;
}

/**
 * 字符二元组覆盖率：摘要沿用原文用词时接近 1，改写成新说法或加入新内容时下降
 */
export function charBigramCoverage(source: string, target: string): number {
  const sourceBigrams = new Set<string>();
  for (let i = 0; i < source.length - 1; i++) sourceBigrams.add(source.slice(i, i + 2));
  if (sourceBigrams.size === 0 || target.length < 2) return 1;

  let hit = 0;
  let total = 0;
  for (let i = 0; i < target.length - 1; i++) {
    total++;
    if (sourceBigrams.has(target.slice(i, i + 2))) hit++;
  }
  return total === 0 ? 1 : Number((hit / total).toFixed(4));
}

/**
 * 校验一条提纯结果
 * 压缩比只按「核心事件」正文计，实体列表与情绪标签属结构化抽取，不计入篇幅；
 * 新增内容按分句判定：任一分句与原文覆盖率过低即视为「加了原文没有的话」
 */
export function checkPurified(
  original: string,
  purified: string,
  options?: { min_ratio?: number; max_ratio?: number; min_clause_coverage?: number }
): PurifyCheckResult {
  // 默认值取自 L1→L2 档配置，保证与 Prompt 规则一致
  const minRatio = options?.min_ratio ?? PURIFY_RULES.l1_to_l2.min_ratio;
  const maxRatio = options?.max_ratio ?? PURIFY_RULES.l1_to_l2.max_ratio;
  const minClauseCoverage = options?.min_clause_coverage ?? PURIFY_RULES.l1_to_l2.min_clause_coverage;

  const sections = splitSections(purified);
  const ratio = Number((sections.core.length / original.trim().length).toFixed(3));
  const issues: string[] = [];

  const normalizedOriginal = normalize(original);
  const normalizedPurified = normalize(
    `${sections.core}${sections.entities === '无' ? '' : sections.entities}`
  );

  const missingFacts = extractFacts(original).filter(fact => !normalizedPurified.includes(fact));
  const coverage = charBigramCoverage(normalizedOriginal, normalizedPurified);

  const addedClauses = sections.core
    .split(/[；;。]/)
    .map(clause => clause.trim())
    .filter(clause => clause.length >= 6)
    .filter(clause => charBigramCoverage(normalizedOriginal, normalize(clause)) < minClauseCoverage);

  if (ratio < minRatio) issues.push(`压缩比 ${ratio} 低于 ${minRatio}`);
  if (ratio > maxRatio) issues.push(`压缩比 ${ratio} 高于 ${maxRatio}`);
  if (missingFacts.length) issues.push(`关键事实缺失：${missingFacts.join('、')}`);
  if (addedClauses.length) issues.push(`疑似新增内容：${addedClauses.join('｜')}`);

  return {
    ok: issues.length === 0,
    ratio,
    missing_facts: missingFacts,
    coverage,
    added_clauses: addedClauses,
    issues,
  };
}

/**
 * [2026-12-05 AI 修改] 按档位配置校验：压缩比上下限直接取自配置，避免 Prompt 与校验两头硬编码
 */
export function checkPurifiedByRules(
  original: string,
  purified: string,
  rules: { min_ratio: number; max_ratio: number }
): PurifyCheckResult {
  return checkPurified(original, purified, {
    min_ratio: rules.min_ratio,
    max_ratio: rules.max_ratio,
  });
}
