// 置信度输出适配服务
// 话术模板与规则从配置文件读取，不再硬编码
// 独立模块，不侵入记忆核心逻辑，仅做格式包装与规则增强
import type {
  ConfidenceLevel,
  AdaptedMemoryItem,
  AdaptedSearchResult,
} from '../types/confidence-adapter.types.js';
import type { UnifiedSearchResult, UnifiedMemoryItem } from '../types/memory-scheduler.types.js';
import type { GradientMemoryConfig } from '../types/gradient-memory.types.js';
import type { GradientMemoryService } from './gradient-memory.service.js';

export class ConfidenceAdapterService {
  private gradientService: GradientMemoryService;

  constructor(gradientService: GradientMemoryService) {
    this.gradientService = gradientService;
  }

  /**
   * 批量适配：输入统一检索结果，输出带置信度的标准化结果
   */
  adaptResult(result: UnifiedSearchResult): AdaptedSearchResult {
    const config = this.gradientService.getConfig().confidence;
    const adaptedItems = result.items.map((item) => this.adaptSingle(item, config));

    return {
      total: adaptedItems.length,
      items: adaptedItems,
      usage_guideline: config.usage_guideline,
      no_result_reply: config.no_result_reply,
    };
  }

  /**
   * 单条记忆适配：根据保真等级匹配置信度，拼接限定前缀
   */
  private adaptSingle(
    item: UnifiedMemoryItem,
    config: GradientMemoryConfig['confidence']
  ): AdaptedMemoryItem {
    const level = this.mapFidelityToConfidence(item.fidelity_level);
    let prefix = '';

    // 仅中置信强制加限定前缀；空数组或首项为空白时回退安全值「我记得」，避免拼出「undefined，」
    if (level === 'medium') {
      const firstPrefix = config.medium_prefixes[0];
      const safePrefix = firstPrefix && firstPrefix.trim().length > 0 ? firstPrefix : '我记得';
      prefix = `${safePrefix}，`;
    }

    return {
      ...item,
      confidence_level: level,
      content_with_confidence: prefix + item.content,
    };
  }

  /**
   * 保真层级 → 置信等级 一一映射
   */
  private mapFidelityToConfidence(fidelity: string): ConfidenceLevel {
    switch (fidelity) {
      case 'high':
        return 'high';
      case 'medium_high':
        return 'medium_high';
      case 'medium':
        return 'medium';
      default:
        return 'medium';
    }
  }

  /**
   * 合规校验：输入文本与预期等级，判断是否符合置信度规范
   * @param text 待校验输出文本
   * @param expectedLevel 预期置信等级
   * 中置信前缀从配置读取
   */
  validate(text: string, expectedLevel: ConfidenceLevel): { valid: boolean; reason?: string } {
    const config = this.gradientService.getConfig().confidence;

    // 中置信校验：必须包含限定词前缀
    if (expectedLevel === 'medium') {
      const hasPrefix = config.medium_prefixes.some((prefix: string) => text.includes(prefix));
      if (!hasPrefix) {
        return { valid: false, reason: '中置信输出缺少限定词前缀' };
      }
      return { valid: true };
    }

    // 无依据校验：必须承认记不清
    if (expectedLevel === 'none') {
      const hasNoResult =
        text.includes('记不清') || text.includes('记不太清') || text.includes('没印象');
      if (!hasNoResult) {
        return { valid: false, reason: '无匹配场景未承认记不清' };
      }
      return { valid: true };
    }

    // 高置信、中高置信无强制话术要求，默认合规
    return { valid: true };
  }
}
