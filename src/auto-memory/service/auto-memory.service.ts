import type {
  AutoMemoryResult,
  AutoMemoryServiceDeps,
  AutoMemoryWriteReason,
  PersonaContextLike,
} from '../types/auto-memory.types.js';

/**
 * 将记忆上下文包裹为可注入模型的 system-reminder 文本
 */
export function wrapMemoryContext(formattedText: string): string {
  const trimmed = (formattedText ?? '').trim();
  if (!trimmed) return '';
  return `<system-reminder>\n<memory-context>\n${trimmed}\n</memory-context>\n</system-reminder>`;
}

/**
 * 带人格段的注入包装：人格段放在 <system-reminder> 内、<memory-context> 之前
 */
export function wrapMemoryContextWithPersona(formattedText: string, personaText: string): string {
  const trimmed = (formattedText ?? '').trim();
  if (!trimmed) return '';
  const p = (personaText ?? '').trim();
  if (!p) return wrapMemoryContext(formattedText);
  return `<system-reminder>\n${p}\n<memory-context>\n${trimmed}\n</memory-context>\n</system-reminder>`;
}

function hasPersonaContent(persona: PersonaContextLike): boolean {
  return (
    (persona.name && persona.name.trim().length > 0) ||
    (Array.isArray(persona.traits) && persona.traits.length > 0) ||
    (persona.speech_style && persona.speech_style.trim().length > 0) ||
    (persona.opinion_style && persona.opinion_style.trim().length > 0) ||
    (Array.isArray(persona.boundaries) && persona.boundaries.length > 0)
  );
}

function renderPersonaSection(persona: PersonaContextLike): string {
  const lines: string[] = ['【人格设定】'];
  if (persona.name) lines.push(`名称：${persona.name}`);
  if (persona.traits && persona.traits.length > 0) {
    lines.push(`性格特质：${persona.traits.join('、')}`);
  }
  if (persona.speech_style) lines.push(`表达风格：${persona.speech_style}`);
  if (persona.opinion_style) lines.push(`观点表达：${persona.opinion_style}`);
  if (persona.boundaries && persona.boundaries.length > 0) {
    lines.push('边界与禁忌：');
    for (const b of persona.boundaries) lines.push(`- ${b}`);
  }
  return lines.join('\n');
}

/**
 * 自动记忆编排服务（非 DSH 可测）
 * 对单条 user 消息：
 * 1) 先自动检索（force，跳过触发词），命中则在字符上限内生成注入文本
 * 2) 可选 LLM 写入判定（通过外部注入的 valueJudge；冷却与降级内置）
 * 3) 再自动写入（沿用 DialogWriter 触发词/排除词/24h 去重规则；LLM keep=true 才进入本步）
 * 4) 全程通过 logger 输出可观察日志
 */
export class AutoMemoryService {
  private readonly deps: AutoMemoryServiceDeps;
  /** 冷却结束时间戳（毫秒）；< now 表示无冷却 */
  private judgeCooldownUntil = 0;

  constructor(deps: AutoMemoryServiceDeps) {
    this.deps = deps;
  }

  private emitLog(msg: string): string {
    const line = `[gms][auto-memory] ${msg}`;
    try {
      if (this.deps.logger) this.deps.logger(line);
      else console.debug(line);
    } catch {
      // ignore
    }
    return line;
  }

  /**
   * 是否有可用的 LLM 写入判定
   */
  hasLlmJudge(): boolean {
    if (!this.deps.config.llm_judge_enabled) return false;
    if (!this.deps.valueJudge) return false;
    if (Date.now() < this.judgeCooldownUntil) return false;
    return true;
  }

  /**
   * 执行一次 LLM 写入判定（含冷却与降级）
   * - 未开启/提供器缺失：返回 { keep: true, reason: 'judge_disabled' }（视为不过滤）
   * - 冷却中：返回 { keep: true, reason: 'judge_cooldown' }
   * - 模型返回 degraded：进入冷却，视为 keep=true
   * - 模型异常：进入冷却，视为 keep=true
   */
  async judgeWriteValue(text: string): Promise<{ keep: boolean; reason: string }> {
    const config = this.deps.config;
    if (!config.llm_judge_enabled || !this.deps.valueJudge) {
      return { keep: true, reason: 'judge_disabled' };
    }
    const now = Date.now();
    if (now < this.judgeCooldownUntil) {
      this.emitLog('judge: cooldown active, skip');
      return { keep: true, reason: 'judge_cooldown' };
    }
    const cd = config.llm_judge_cooldown_ms ?? 60000;
    try {
      const res = await this.deps.valueJudge.judgeMemoryValue(text);
      if (res.degraded) {
        this.judgeCooldownUntil = now + cd;
        this.emitLog(`judge: degraded (${res.reason}), cooldown ${cd}ms`);
        return { keep: true, reason: `degraded: ${res.reason}` };
      }
      this.emitLog(`judge: keep=${res.keep} reason=${res.reason}`);
      return { keep: res.keep, reason: res.reason };
    } catch (e) {
      this.judgeCooldownUntil = now + cd;
      this.emitLog(`judge: error (${(e as Error).message}), cooldown ${cd}ms`);
      return { keep: true, reason: `error: ${(e as Error).message}` };
    }
  }

  processUserMessage(params: {
    session_id: string;
    content: string;
    timestamp?: number;
    /** 可选：由调用方预计算的 LLM 写入判定结果；keep=false 时直接过滤写入（不影响检索） */
    pre_write_judge?: { keep: boolean; reason: string };
  }): AutoMemoryResult {
    const logs: string[] = [];
    const log = (msg: string): void => {
      logs.push(this.emitLog(msg));
    };

    const content = params.content.trim();

    if (!content || content.startsWith('<system-reminder>') || content.startsWith('<system-')) {
      log('guard: skip system-reminder or empty content');
      return {
        write: { written: false, reason: 'guard' },
        retrieve: { hit: false, total: 0, inject_text: '', skipped_reason: 'guard' },
        log_lines: logs,
      };
    }

    // 1. 先检索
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
          let injectText = wrapMemoryContext(res.formatted_text);

          if (this.deps.persona_auto_inject && this.deps.personaProvider) {
            try {
              const personaCtx = this.deps.personaProvider.getActivePersonaContext();
              if (personaCtx && hasPersonaContent(personaCtx)) {
                const personaText = renderPersonaSection(personaCtx);
                if (personaText) {
                  const withPersona = wrapMemoryContextWithPersona(res.formatted_text, personaText);
                  if (withPersona && withPersona.length <= this.deps.config.max_inject_chars) {
                    injectText = withPersona;
                  }
                }
              }
            } catch (e) {
              log(`persona inject error: ${(e as Error).message}`);
            }
          }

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

    // 2. 写入：LLM 预判定（如有）→ DialogWriter 规则
    let write: AutoMemoryResult['write'];
    if (!this.deps.config.enabled || !this.deps.config.write_enabled) {
      write = { written: false, reason: 'disabled' };
      log('write: disabled');
    } else if (params.pre_write_judge && !params.pre_write_judge.keep) {
      log(
        `write skipped: llm judge not keep (${params.pre_write_judge.reason}) preview=${content.slice(0, 20)}`
      );
      write = { written: false, reason: 'llm_filtered' };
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
