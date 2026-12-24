// 对话场景自动检索服务
// 独立入口模块，负责触发判定、检索调用、置信适配、格式化注入全流程
import type { MemoryContextResult } from '../types/dialog-retriever.types.js';
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';
import type { MemorySchedulerService } from './memory-scheduler.service.js';
import type { ConfidenceAdapterService } from './confidence-adapter.service.js';
import type { GradientMemoryService } from './gradient-memory.service.js';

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
   * @param options.features v0.8.0：语义扩展特征，透传给检索调度
   */
  getContext(
    input: string,
    options?: { force?: boolean; features?: MatchQueryFeatures }
  ): MemoryContextResult {
    try {
      const config = this.gradientService.getConfig().dialog_retriever;
      const force = options?.force === true;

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
      const searchResult = options?.features
        ? this.scheduler.search(input, config.default_recall_count, options.features)
        : this.scheduler.search(input, config.default_recall_count);
      const adaptedResult = this.confidenceAdapter.adaptResult(searchResult);

      // force 模式下无命中时返回空文本（不返回「未检索到」兜底）
      if (force && adaptedResult.total === 0) {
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
