import type {
  SemanticExtractor,
  ExtractTagsResult,
  ExpandQueryResult,
} from '../../utils/semantic-extractor.js';
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';

export interface SemanticEnhancerOptions {
  enabled: boolean;
  extractor: SemanticExtractor | null;
  /** 降级后的冷却时间，毫秒；默认 60s */
  cooldownMs?: number;
}

/**
 * 语义增强包装器（可选，默认关闭）
 * - 为 add_memory 补全标签：人工传入优先，模型补充
 * - 为 search_memory 生成扩展特征：不可用/降级时返回 undefined（退回原字面匹配）
 * - 检测到模型降级时进入冷却，避免模型不可用时每次都等待超时
 */
export class SemanticEnhancer {
  private enabled: boolean;
  private extractor: SemanticExtractor | null;
  private cooldownMs: number;
  private cooldownUntil = 0;

  constructor(options: SemanticEnhancerOptions) {
    this.enabled = options.enabled && options.extractor !== null;
    this.extractor = options.extractor;
    this.cooldownMs = options.cooldownMs ?? 60_000;
  }

  isActive(): boolean {
    return this.enabled && this.extractor !== null && Date.now() >= this.cooldownUntil;
  }

  private markDegraded(): void {
    this.cooldownUntil = Date.now() + this.cooldownMs;
  }

  async enhanceTags(
    content: string,
    init?: Partial<ExtractTagsResult>
  ): Promise<ExtractTagsResult> {
    const base: ExtractTagsResult = {
      entity_tags: init?.entity_tags ? [...init.entity_tags] : [],
      category_tags: init?.category_tags ? [...init.category_tags] : [],
      emotion_tags: init?.emotion_tags ? [...init.emotion_tags] : [],
    };
    if (!this.isActive() || !this.extractor) return base;
    if (!content.trim()) return base;

    try {
      const res = await this.extractor.extractTags(content, base);
      const empty =
        res.entity_tags.length === 0 &&
        res.category_tags.length === 0 &&
        res.emotion_tags.length === 0;
      if (empty) {
        this.markDegraded();
        return base;
      }
      return res;
    } catch {
      this.markDegraded();
      return base;
    }
  }

  async enhanceSearchFeatures(query: string): Promise<MatchQueryFeatures | undefined> {
    if (!this.isActive() || !this.extractor) return undefined;
    const trimmed = query.trim();
    if (trimmed.length < 2) return undefined;

    try {
      const expanded: ExpandQueryResult = await this.extractor.expandQuery(trimmed);
      const onlyFallback =
        expanded.synonyms.length === 0 &&
        expanded.related_entities.length === 0 &&
        expanded.core_keywords.length === 1 &&
        expanded.core_keywords[0] === trimmed;
      if (onlyFallback) {
        this.markDegraded();
        return undefined;
      }
      return {
        raw_keyword: trimmed,
        core_keywords: expanded.core_keywords.length > 0 ? expanded.core_keywords : [trimmed],
        synonyms: expanded.synonyms,
        related_entities: expanded.related_entities,
      };
    } catch {
      this.markDegraded();
      return undefined;
    }
  }
}
