// 对话式自动写入服务
// 独立入口模块，负责对话内容的触发判定、去重校验与自动写入，仅操作梯度记忆
import type { DialogTurn, WriteResult } from '../types/dialog-writer.types.js';
import type { GradientMemoryService } from './gradient-memory.service.js';

export class DialogWriterService {
  private gradientService: GradientMemoryService;

  constructor(gradientService: GradientMemoryService) {
    this.gradientService = gradientService;
  }

  /**
   * 判定单轮对话是否需要写入记忆
   * v0.8.1：返回细化原因（trigger_filtered / exclude_filtered）；
   * skipTriggerKeywords=true 时跳过触发词校验（LLM 判 keep=true 的路径），仍执行排除词校验。
   */
  private needWrite(
    content: string,
    skipTriggerKeywords = false
  ): { ok: boolean; reason?: 'trigger_filtered' | 'exclude_filtered' } {
    const config = this.gradientService.getConfig().dialog_writer;
    const text = content.trim();
    if (text.length < 2) return { ok: false, reason: 'exclude_filtered' };

    const allExclude = [
      ...config.exclude_keywords.greeting,
      ...config.exclude_keywords.emotion,
      ...config.exclude_keywords.trivial,
    ];
    if (allExclude.some((word) => text === word || text.startsWith(word))) {
      return { ok: false, reason: 'exclude_filtered' };
    }

    if (skipTriggerKeywords) return { ok: true };

    const allTrigger = [
      ...config.trigger_keywords.fact,
      ...config.trigger_keywords.event,
      ...config.trigger_keywords.confirm,
    ];
    return allTrigger.some((word) => text.includes(word))
      ? { ok: true }
      : { ok: false, reason: 'trigger_filtered' };
  }

  /**
   * 重复校验：24小时内完全相同内容不重复写入
   * [修改] 改为遍历所有配置层级，不再调用已移除的 getL1List / getL2List
   */
  private isDuplicate(content: string): boolean {
    const config = this.gradientService.getConfig();
    const dialogCfg = config.dialog_writer;
    const now = Date.now();

    for (const layer of config.layers) {
      const list = this.gradientService.getLayerList(layer.layer_id);
      for (const item of list) {
        if (item.content !== content) continue;
        if (now - item.create_time < dialogCfg.duplicate_window_ms) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * 单轮对话写入入口
   */
  writeSingle(turn: DialogTurn): WriteResult {
    const content = turn.content.trim();
    const timestamp = turn.timestamp || Date.now();

    // 1. 触发判定（v0.8.1：LLM keep=true 时跳过 trigger_keywords，保留 exclude_keywords）
    const need = this.needWrite(content, turn.skip_trigger_keywords === true);
    if (!need.ok) {
      return { success: false, reason: need.reason ?? 'filtered' };
    }

    // 2. 超长文本自动截断
    const maxLen = this.gradientService.getConfig().max_content_length;
    const finalContent = content.length > maxLen ? content.slice(0, maxLen) + '...' : content;

    // 3. 重复校验（使用截断后的内容比对）
    if (this.isDuplicate(finalContent)) {
      return { success: false, reason: 'duplicate' };
    }

    try {
      // 4. 执行写入
      // [修改] source_dialog_id 已不在 addMemory 入参类型中，改为调试日志输出
      const memoryId = this.gradientService.addMemory({
        content: finalContent,
        role: turn.role,
        entity_tags: turn.entity_tags || [],
        category_tags: turn.category_tags || [],
        emotion_tags: turn.emotion_tags || [],
      });
      console.debug(`[DialogWriter] memory=${memoryId} source_dialog_id=dialog_${timestamp}`);

      return { success: true, memory_id: memoryId };
    } catch (e) {
      return { success: false, reason: 'error' };
    }
  }

  /**
   * 批量写入多轮对话
   */
  writeBatch(turns: DialogTurn[]): {
    total: number;
    success_count: number;
    fail_count: number;
    results: WriteResult[];
  } {
    const results = turns.map((turn) => this.writeSingle(turn));
    const successCount = results.filter((r) => r.success).length;

    return {
      total: turns.length,
      success_count: successCount,
      fail_count: turns.length - successCount,
      results,
    };
  }
}
