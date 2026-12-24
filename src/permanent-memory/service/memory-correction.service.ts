// 对话式记忆修正服务
// 独立模块，包含意图识别、操作执行、交互话术三部分，零侵入原有记忆代码
// 意图关键词与话术模板从配置读取，不再硬编码
import type {
  CorrectionIntent,
  IntentRecognitionResult,
  CorrectionActionResult,
} from '../types/memory-correction.types.js';
import type { GradientMemoryService } from './gradient-memory.service.js';
import type { UnifiedMemoryItem } from '../types/memory-scheduler.types.js';

export class MemoryCorrectionService {
  private gradientService: GradientMemoryService;

  constructor(gradientService: GradientMemoryService) {
    this.gradientService = gradientService;
  }

  // ========== 意图识别 ==========
  /**
   * 识别用户输入的操作意图
   * 纯关键词匹配，规则严格，宁漏勿误
   */
  recognizeIntent(input: string): IntentRecognitionResult {
    const config = this.gradientService.getConfig().correction.intent_keywords;
    const text = input.trim();

    // 依次匹配三类意图，优先级：修正 > 遗忘 > 加固
    for (const keyword of config.correct) {
      if (text.includes(keyword)) {
        // 优化内容提取：去掉关键词后，额外清理开头的标点与空格
        let newContent = text.replace(keyword, '').trim();
        // 移除开头的常见中文标点
        newContent = newContent.replace(/^[，。：；、]/, '').trim();
        return {
          intent: 'correct',
          new_content: newContent,
          matched_keyword: keyword,
        };
      }
    }

    for (const keyword of config.forget) {
      if (text.includes(keyword)) {
        return { intent: 'forget', matched_keyword: keyword };
      }
    }

    for (const keyword of config.boost) {
      if (text.includes(keyword)) {
        return { intent: 'boost', matched_keyword: keyword };
      }
    }

    // 都没匹配到，返回无意图
    return { intent: 'none' };
  }

  // ========== 操作执行 ==========
  /**
   * 对指定记忆执行修正操作
   */
  correctMemory(targetId: string, newContent: string): CorrectionActionResult {
    const templates = this.gradientService.getConfig().correction.reply_templates;
    // Q1（v0.8.1）：若传入的是迁移前的旧 ID，先解析到当前条目 ID；
    // 找不到（含未解析）则如实返回失败，不静默只改旧条目或谎报成功。
    const resolvedId = this.resolveTargetId(targetId);
    const item = resolvedId ? this.gradientService.getMemoryById(resolvedId) : null;
    if (!item) {
      return {
        success: false,
        reply: templates.fail,
        action: 'correct',
        fail_reason: '未找到目标记忆',
      };
    }

    // 更新内容 + 重置权重为初始值（提升召回优先级）
    this.gradientService.updateMemoryContent(resolvedId!, newContent);
    this.gradientService.resetMemoryWeight(resolvedId!);
    // Q1：纠正后解除遗忘/屏蔽标记（用户重新确认了这条内容）
    this.gradientService.setMemorySuppressed(resolvedId!, false);

    return {
      success: true,
      reply: templates.correct,
      action: 'correct',
      target_id: resolvedId!,
    };
  }

  /**
   * Q1：解析目标 ID —— 若该 ID 已通过迁移生成新 ID，则经 migrationIdMap 解析到当前条目 ID；
   * 否则原样返回。返回 null 表示 ID 为空或无法解析。
   */
  private resolveTargetId(targetId: string): string | null {
    if (!targetId) return null;
    return this.gradientService.resolveMemoryId(targetId);
  }

  /**
   * 对指定记忆执行加固操作
   */
  boostMemory(targetId: string): CorrectionActionResult {
    const resolvedId = this.resolveTargetId(targetId);
    const item = resolvedId ? this.gradientService.getMemoryById(resolvedId) : null;
    const templates = this.gradientService.getConfig().correction.reply_templates;
    if (!item) {
      return {
        success: false,
        reply: templates.fail,
        action: 'boost',
        fail_reason: '未找到目标记忆',
      };
    }

    this.gradientService.boostMemoryWeight(resolvedId!);

    return {
      success: true,
      reply: templates.boost,
      action: 'boost',
      target_id: resolvedId!,
    };
  }

  /**
   * 对指定记忆执行遗忘操作（权重降级，不物理删除）
   */
  forgetMemory(targetId: string): CorrectionActionResult {
    const resolvedId = this.resolveTargetId(targetId);
    const item = resolvedId ? this.gradientService.getMemoryById(resolvedId) : null;
    const templates = this.gradientService.getConfig().correction.reply_templates;
    if (!item) {
      return {
        success: false,
        reply: templates.fail,
        action: 'forget',
        fail_reason: '未找到目标记忆',
      };
    }

    // Q1（v0.8.1）：遗忘 = 独立屏蔽状态 + 降权（suppressed=true 让检索直接不召回，不依赖权重阈值）
    this.gradientService.setMemorySuppressed(resolvedId!, true);
    this.gradientService.setMemoryWeight(resolvedId!, 5);

    return {
      success: true,
      reply: templates.forget,
      action: 'forget',
      target_id: resolvedId!,
    };
  }

  // ========== 一键执行（识别+执行+返回话术） ==========
  /**
   * 完整对话式处理：输入用户文本+目标记忆，自动识别意图并执行
   * @param input 用户输入文本
   * @param targetItem 当前命中的目标记忆条目
   * 补全异常兜底，异常返回标准失败话术
   */
  handleConversation(input: string, targetItem: UnifiedMemoryItem): CorrectionActionResult {
    try {
      const intentResult = this.recognizeIntent(input);

      switch (intentResult.intent) {
        case 'correct':
          return this.correctMemory(
            targetItem.item_id,
            intentResult.new_content || targetItem.content
          );
        case 'boost':
          return this.boostMemory(targetItem.item_id);
        case 'forget':
          return this.forgetMemory(targetItem.item_id);
        case 'none':
        default:
          return { success: false, reply: '', action: 'none', fail_reason: '未识别到操作意图' };
      }
    } catch (e) {
      console.debug('[MemoryCorrection] 修正操作异常，降级返回失败:', e);
      const templates = this.gradientService.getConfig().correction.reply_templates;
      return { success: false, reply: templates.fail, action: 'none', fail_reason: '操作异常' };
    }
  }
}
