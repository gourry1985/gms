// 对话场景自动检索服务
// 独立入口模块，负责触发判定、检索调用、置信适配、格式化注入全流程
import type { MemoryContextResult } from '../types/dialog-retriever.types.js';
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';
import type { MemorySchedulerService } from './memory-scheduler.service.js';
import type { ConfidenceAdapterService } from './confidence-adapter.service.js';
import type { GradientMemoryService } from './gradient-memory.service.js';
import { tokenizeQuery } from './query-tokenizer.js';
import { expandQuerySynonyms } from '../config/retrieval-synonyms.js';

export class DialogRetrieverService {
  private gradientService: GradientMemoryService;
  private scheduler: MemorySchedulerService;
  private confidenceAdapter: ConfidenceAdapterService;

  constructor(
    gradientService: GradientMemoryService,
    scheduler: MemorySchedulerService,
    confidenceAdapter: ConfidenceAdapterService
  ) {
    this.gradientService = gradientService;
    this.scheduler = scheduler;
    this.confidenceAdapter = confidenceAdapter;
  }

  private shouldTrigger(input: string): boolean {
    const config = this.gradientService.getConfig().dialog_retriever;
    const text = input.trim();
    if (text.length < 2) return false;

    const allExclude = [
      ...config.exclude_keywords.statement,
      ...config.exclude_keywords.greeting,
      ...config.exclude_keywords.command,
    ];
    if (allExclude.some((word) => text.startsWith(word) || text === word)) {
      return false;
    }

    const allTrigger = [
      ...config.trigger_keywords.question,
      ...config.trigger_keywords.recall,
      ...config.trigger_keywords.confirm,
    ];
    return allTrigger.some((word) => text.includes(word));
  }

  private formatContext(adaptedResult: any): string {
    if (adaptedResult.total === 0) {
      return `【记忆参考】
未检索到相关记忆内容。

【记忆使用规则】
未找到对应记忆时，请如实告知用户记不清楚，禁止编造相关信息。`;
    }

    const itemTexts = adaptedResult.items
      .map((item: any, index: number) => {
        const levelLabelMap: Record<string, string> = {
          high: '高置信',
          medium_high: '中高置信',
          medium: '中置信',
        };
        const levelLabel = levelLabelMap[item.confidence_level] || '中置信';
        return `${index + 1}. [${levelLabel}] ${item.content_with_confidence}`;
      })
      .join('\n');

    return `【记忆参考】
${itemTexts}

${adaptedResult.usage_guideline}`;
  }

  /**
   * 对话检索统一入口
   * @param input 用户文本
   * @param options.force 为 true 时跳过触发词判定，直接检索（自动记忆 / 按需检索用）
   * @param options.fallback eval 读取侧 §2.4：为 true 时无命中返回系统兜底文本（默认 false，
   *   保留 force 无命中返回空文本的既有行为；不影响非 force 时正常触发后的兜底）
   * @param options.features v0.8.0：语义扩展特征，透传给检索调度
   */
  getContext(
    input: string,
    options?: { force?: boolean; fallback?: boolean; features?: MatchQueryFeatures }
  ): MemoryContextResult {
    try {
      const config = this.gradientService.getConfig().dialog_retriever;
      const force = options?.force === true;
      const allowFallback = options?.fallback === true;

      // 1. 触发判定（force 时跳过）
      if (!force && !this.shouldTrigger(input)) {
        return {
          triggered: false,
          formatted_text: '',
          total: 0,
          raw_items: [],
        };
      }

      // 2. 执行统一检索 + 置信度适配
      // W18（v0.8.4 / 零 LLM 路径）：系统内部用切词构造 core_keywords。
      // W19（查询扩展方案 A）：传入 LLM features 时，core_keywords 取「切词 ∪ 经 input.includes 过滤的 LLM 词」，
      // 扩展只做加法；synonyms 保留在 synonyms 字段（只进实体/分类维度，不进内容分母）。
      // 方案 C（双路召回合并）：有 LLM features 时，用切词 features 与 LLM features 各检索一次，
      // 在 gradient 层同一趟分层打分中按 memory_id 取较高 score 合并去重（不稀释内容分母）。
      const tokens = tokenizeQuery(input);
      const tokenFeatures: MatchQueryFeatures = {
        raw_keyword: input,
        core_keywords: tokens,
        synonyms: [],
        related_entities: [],
      };
      let searchResult;
      if (options?.features) {
        const llmFeatures: MatchQueryFeatures = {
          ...options.features,
          raw_keyword: options.features.raw_keyword || input,
          core_keywords: options.features.core_keywords ?? [],
          synonyms: options.features.synonyms ?? [],
          related_entities: options.features.related_entities ?? [],
        };
        searchResult = this.scheduler.search(
          input,
          config.default_recall_count,
          tokenFeatures,
          llmFeatures
        );
        console.debug(
          `[DialogRetriever] query-dual-path tokens=${tokens.length} llm_core=${llmFeatures.core_keywords!.length} llm_syn=${llmFeatures.synonyms!.length} llm_rel=${llmFeatures.related_entities!.length} merged=${searchResult.total}`
        );
      } else {
        searchResult = this.scheduler.search(input, config.default_recall_count, tokenFeatures);
        // L1 近义映射：仅在切词检索无命中时作为兜底（避免把同义组塞进 core_keywords 摊薄分母）；
        // 只做同义词组的扩展检索，不做动词推断/不改阈值。
        if (searchResult.total === 0) {
          const synonyms = expandQuerySynonyms(input);
          if (synonyms.length > 0) {
            const expandedFeatures: MatchQueryFeatures = {
              raw_keyword: input,
              core_keywords: Array.from(new Set([...tokens, ...synonyms])),
              synonyms: [],
              related_entities: [],
            };
            const retried = this.scheduler.search(
              input,
              config.default_recall_count,
              expandedFeatures
            );
            if (retried.total > 0) searchResult = retried;
          }
        }
      }

      const adaptedResult = this.confidenceAdapter.adaptResult(searchResult);

      // force 模式下无命中时默认返回空文本（不返回「未检索到」兜底）；
      // eval 读取侧 §2.4：显式 fallback:true 时返回系统兜底文本（formatContext 的 total=0 分支），
      // 让评测拿到 GMS 自己的 F-03 兜底话术而非被评测侧抹成空串。
      if (force && adaptedResult.total === 0 && !allowFallback) {
        return {
          triggered: true,
          formatted_text: '',
          total: 0,
          raw_items: [],
        };
      }

      // 3. 格式化输出
      const formattedText = this.formatContext(adaptedResult);

      return {
        triggered: true,
        formatted_text: formattedText,
        total: adaptedResult.total,
        raw_items: adaptedResult.items,
      };
    } catch (e) {
      console.debug('[DialogRetriever] 检索异常，降级返回空上下文:', e);
      return {
        triggered: false,
        formatted_text: '',
        total: 0,
        raw_items: [],
      };
    }
  }
}
