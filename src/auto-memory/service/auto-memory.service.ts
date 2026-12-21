import type {
  AutoMemoryResult,
  AutoMemoryServiceDeps,
  AutoMemoryWriteReason,
} from '../types/auto-memory.types.js';

/**
 * 将记忆上下文包裹为可注入模型的 system-reminder 文本
 * - 外层 <system-reminder> 供 DSH 适配器与切片识别并跳过记录
 * - 内层 <memory-context> 标识这是记忆上下文
 */
export function wrapMemoryContext(formattedText: string): string {
  const trimmed = (formattedText ?? '').trim();
  if (!trimmed) return '';
  return `<system-reminder>\n<memory-context>\n${trimmed}\n</memory-context>\n</system-reminder>`;
}

/**
 * 自动记忆编排服务（非 DSH 可测）
 * 对单条 user 消息：
 * 1) 先自动检索（force，跳过触发词），命中则在字符上限内生成注入文本
 * 2) 再自动写入（沿用 DialogWriter 触发词/排除词/24h 去重规则）
 * 3) 全程通过 logger 输出可观察日志
 * 注入与写入均受配置/环境变量控制，默认开启。
 */
export class AutoMemoryService {
  private readonly deps: AutoMemoryServiceDeps;

  constructor(deps: AutoMemoryServiceDeps) {
    this.deps = deps;
  }

  processUserMessage(params: {
    session_id: string;
    content: string;
    timestamp?: number;
  }): AutoMemoryResult {
    const logs: string[] = [];
    const log = (msg: string): void => {
      const line = `[gms][auto-memory] ${msg}`;
      logs.push(line);
      try {
        if (this.deps.logger) this.deps.logger(line);
        else console.debug(line);
      } catch {
        // ignore logger failure
      }
    };

    const content = params.content.trim();

    // 安全护栏：空内容 / system-reminder / 已注入 memory-context 一律跳过
    if (!content || content.startsWith('<system-reminder>') || content.startsWith('<system-')) {
      log('guard: skip system-reminder or empty content');
      return {
        write: { written: false, reason: 'guard' },
        retrieve: { hit: false, total: 0, inject_text: '', skipped_reason: 'guard' },
        log_lines: logs,
      };
    }

    // 1. 先检索（写入前，避免当前消息自己命中）
    let retrieve: AutoMemoryResult['retrieve'];
    if (!this.deps.config.enabled || !this.deps.config.retrieve_enabled) {
      retrieve = { hit: false, total: 0, inject_text: '', skipped_reason: 'disabled' };
      log('retrieve: disabled');
    } else {
      try {
        const res = this.deps.dialogRetriever.getContext(content, { force: true });
        if (res.total === 0) {
          log(`retrieve: hits=0 preview=${content.slice(0, 20)}`);
          retrieve = { hit: false, total: 0, inject_text: '', skipped_reason: 'no_hit' };
        } else {
          const injectText = wrapMemoryContext(res.formatted_text);
          if (!injectText) {
            log(`retrieve: hits=${res.total} empty inject_text`);
            retrieve = {
              hit: false,
              total: res.total,
              inject_text: '',
              skipped_reason: 'no_hit',
            };
          } else if (injectText.length > this.deps.config.max_inject_chars) {
            log(
              `retrieve: hits=${res.total} chars=${injectText.length} > max=${this.deps.config.max_inject_chars} skipped`
            );
            retrieve = {
              hit: false,
              total: res.total,
              inject_text: '',
              skipped_reason: 'too_long',
            };
          } else {
            log(`retrieve: hits=${res.total} chars=${injectText.length} ready`);
            retrieve = { hit: true, total: res.total, inject_text: injectText };
          }
        }
      } catch (e) {
        log(`retrieve error: ${(e as Error).message}`);
        retrieve = { hit: false, total: 0, inject_text: '', skipped_reason: 'error' };
      }
    }

    // 2. 再写入（触发词/排除词/24h 去重由 DialogWriter 负责）
    let write: AutoMemoryResult['write'];
    if (!this.deps.config.enabled || !this.deps.config.write_enabled) {
      write = { written: false, reason: 'disabled' };
      log('write: disabled');
    } else {
      try {
        const res = this.deps.dialogWriter.writeSingle({
          content,
          role: 'user',
          ...(params.timestamp !== undefined ? { timestamp: params.timestamp } : {}),
        });
        if (res.success) {
          this.deps.onWriteSuccess?.();
          log(`write ok: id=${res.memory_id ?? ''} preview=${content.slice(0, 20)}`);
          write = {
            written: true,
            ...(res.memory_id ? { memory_id: res.memory_id } : {}),
          };
        } else {
          log(`write skipped: reason=${res.reason ?? 'unknown'} preview=${content.slice(0, 20)}`);
          write = {
            written: false,
            reason: (res.reason ?? 'error') as AutoMemoryWriteReason,
          };
        }
      } catch (e) {
        log(`write error: ${(e as Error).message}`);
        write = { written: false, reason: 'error' };
      }
    }

    return { write, retrieve, log_lines: logs };
  }
}
