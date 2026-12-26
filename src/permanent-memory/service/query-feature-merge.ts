/**
 * W19（v0.8.5 前，查询扩展方案 A）：把 LLM 查询扩展得到的 core_keywords 与系统切词结果取并集。
 *
 * 约束（handoff 2026-12-26-query-expand-recall §9）：
 * - 并入 core_keywords 的 LLM 词必须能在用户原问题里字面找到（input.includes(k)）；
 *   过滤后为空则只用 tokenizeQuery(input)。
 * - synonyms 一律留在 synonyms 字段（只参与实体/分类维度，不进内容分母）；本函数不改它。
 * - 只做加法：tokenizeQuery(input) 的结果永远保留；raw_keyword 保持原文。
 */
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';
import { tokenizeQuery } from './query-tokenizer.js';

export interface QueryKeywordMergeStats {
  /** tokenizeQuery(input) 的 2-gram 数（切词基线） */
  tokenCount: number;
  /** LLM/调用方传入的 core_keywords 原始个数 */
  requestedLlmCount: number;
  /** 通过 input.includes(k) 过滤后并入的 LLM 词个数（去重后） */
  keptLlmCount: number;
  /** 并集后的 core_keywords 个数 */
  unionCount: number;
  /** (unionCount - tokenCount) / tokenCount；tokenCount=0 时为 0 */
  growthRatio: number;
}

export interface RetrievalQueryFeaturesResult {
  features: MatchQueryFeatures;
  stats: QueryKeywordMergeStats;
}

export function buildRetrievalQueryFeatures(
  input: string,
  features?: MatchQueryFeatures
): RetrievalQueryFeaturesResult {
  const tokens = tokenizeQuery(input);
  if (!features) {
    return {
      features: {
        raw_keyword: input,
        core_keywords: tokens,
        synonyms: [],
        related_entities: [],
      },
      stats: {
        tokenCount: tokens.length,
        requestedLlmCount: 0,
        keptLlmCount: 0,
        unionCount: tokens.length,
        growthRatio: 0,
      },
    };
  }

  const requested = Array.isArray(features.core_keywords) ? features.core_keywords : [];
  const kept = Array.from(
    new Set(
      requested
        .filter((k): k is string => typeof k === 'string')
        .map((k) => k.trim())
        .filter((k) => k.length > 0 && input.includes(k))
    )
  );
  const union = Array.from(new Set([...tokens, ...kept]));
  const core = union.length > 0 ? union : tokens;
  return {
    features: {
      ...features,
      raw_keyword: features.raw_keyword || input,
      core_keywords: core,
      synonyms: features.synonyms ?? [],
      related_entities: features.related_entities ?? [],
    },
    stats: {
      tokenCount: tokens.length,
      requestedLlmCount: requested.length,
      keptLlmCount: kept.length,
      unionCount: core.length,
      growthRatio: tokens.length > 0 ? (core.length - tokens.length) / tokens.length : 0,
    },
  };
}
