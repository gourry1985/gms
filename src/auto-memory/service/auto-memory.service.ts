import type {
  AutoMemoryResult,
  AutoMemoryServiceDeps,
  AutoMemoryTagExtractResult,
  AutoMemoryWriteReason,
  PersonaContextLike,
} from '../types/auto-memory.types.js';
import type { MatchQueryFeatures } from '../../permanent-memory/types/gradient-layer.types.js';

export function wrapMemoryContext(formattedText: string): string {
  const trimmed = (formattedText ?? '').trim();
  if (!trimmed) return '';
  return `<system-reminder>\n<memory-context>\n${trimmed}\n</memory-context>\n</system-reminder>`;
}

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

export interface AutoMemoryDailyStats {
  /** 本地日期（YYYY-MM-DD），跨天归零 */
  date: string;
  writes_today: number;
  llm_filtered_today: number;
  rule_filtered_today: number;
}

export class AutoMemoryService {
  private readonly deps: AutoMemoryServiceDeps;
  private judgeCooldownUntil = 0;
  private queryCooldownUntil = 0;
  // v0.8.1：按本地日期的轻量统计（内存，不落盘；跨天归零），供 UI 今日动态
  private statsDate = '';
  private statsWrites = 0;
  private statsLlmFiltered = 0;
  private statsRuleFiltered = 0;

  constructor(deps: AutoMemoryServiceDeps) {
    this.deps = deps;
  }

  /** 本地日期字符串 YYYY-MM-DD（用于按日统计归零） */
  private currentLocalDate(): string {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd}`;
  }

  /** 跨天时把统计归零 */
  private ensureStatsDate(): void {
    const today = this.currentLocalDate();
    if (this.statsDate !== today) {
      this.statsDate = today;
      this.statsWrites = 0;
      this.statsLlmFiltered = 0;
      this.statsRuleFiltered = 0;
    }
  }

  /** v0.8.1：自动记忆今日轻量统计（写入 / 被 LLM 过滤 / 被规则过滤） */
  getStats(): AutoMemoryDailyStats {
    this.ensureStatsDate();
    return {
      date: this.statsDate,
      writes_today: this.statsWrites,
      llm_filtered_today: this.statsLlmFiltered,
      rule_filtered_today: this.statsRuleFiltered,
    };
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

  hasLlmJudge(): boolean {
    if (!this.deps.config.llm_judge_enabled) return false;
    if (!this.deps.valueJudge) return false;
    if (Date.now() < this.judgeCooldownUntil) return false;
    return true;
  }

  async judgeWriteValue(
    text: string
  ): Promise<{ keep: boolean; reason: string; effective?: boolean }> {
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
      this.deps.gradientService.recordLlmMetric('write_judge', !res.degraded);
      if (res.degraded) {
        this.judgeCooldownUntil = now + cd;
        this.emitLog(`judge: degraded (${res.reason}), cooldown ${cd}ms`);
        return { keep: true, reason: `degraded: ${res.reason}` };
      }
      this.emitLog(`judge: keep=${res.keep} reason=${res.reason}`);
      // v0.8.1：effective=true 表示这是 LLM 的真实判定结果（非降级/冷却/未开启）
      return { keep: res.keep, reason: res.reason, effective: true };
    } catch (e) {
      this.deps.gradientService.recordLlmMetric('write_judge', false);
      this.judgeCooldownUntil = now + cd;
      this.emitLog(`judge: error (${(e as Error).message}), cooldown ${cd}ms`);
      return { keep: true, reason: `error: ${(e as Error).message}` };
    }
  }

  /** 是否有可用的 LLM 检索语义扩展 */
  hasLlmQueryExpander(): boolean {
    if (!this.deps.config.query_expand_enabled) return false;
    if (!this.deps.queryExpander) return false;
    if (Date.now() < this.queryCooldownUntil) return false;
    return true;
  }

  /**
   * 执行一次 LLM 语义扩展（含冷却与降级）
   * - 未开启/提供器缺失/冷却中：返回 undefined（不过滤，退化为原字面检索）
   * - 返回 degraded：进入冷却，返回 undefined
   * - 抛异常：进入冷却，返回 undefined
   * - 正常：返回 MatchQueryFeatures（含 raw_keyword）
   */
  async expandQueryForRetrieval(text: string): Promise<MatchQueryFeatures | undefined> {
    const config = this.deps.config;
    if (!config.query_expand_enabled || !this.deps.queryExpander) {
      return undefined;
    }
    const now = Date.now();
    if (now < this.queryCooldownUntil) {
      this.emitLog('expand: cooldown active, skip');
      return undefined;
    }
    const cd = config.query_expand_cooldown_ms ?? 60000;
    try {
      const res = await this.deps.queryExpander.expandQuery(text);
      this.deps.gradientService.recordLlmMetric('search_expand', !res.degraded);
      if (res.degraded) {
        this.queryCooldownUntil = now + cd;
        this.emitLog(`expand: degraded, cooldown ${cd}ms`);
        return undefined;
      }
      this.emitLog(
        `expand: core=${res.core_keywords.length} syn=${res.synonyms.length} rel=${res.related_entities.length}`
      );
      return {
        raw_keyword: text,
        core_keywords: res.core_keywords,
        synonyms: res.synonyms,
        related_entities: res.related_entities,
      };
    } catch (e) {
      this.deps.gradientService.recordLlmMetric('search_expand', false);
      this.queryCooldownUntil = now + cd;
      this.emitLog(`expand: error (${(e as Error).message}), cooldown ${cd}ms`);
      return undefined;
    }
  }

  /**
   * 提取自动写入条目的标签（v0.8.0 任务 2）
   * - 未注入 tagExtractor：返回空标签（不调模型）
   * - 调用失败/抛错：返回空标签（不阻塞写入）
   * - 无独立冷却：由调用链上的调用频率控制（每条新 user 消息一次）
   */
  async extractWriteTags(content: string): Promise<AutoMemoryTagExtractResult> {
    const empty: AutoMemoryTagExtractResult = {
      entity_tags: [],
      category_tags: [],
      emotion_tags: [],
    };
    if (!this.deps.tagExtractor) return empty;
    const text = (content || '').trim();
    if (!text) return empty;
    try {
      const res = await this.deps.tagExtractor.extractTags(text, {});
      return {
        entity_tags: Array.isArray(res?.entity_tags) ? res.entity_tags : [],
        category_tags: Array.isArray(res?.category_tags) ? res.category_tags : [],
        emotion_tags: Array.isArray(res?.emotion_tags) ? res.emotion_tags : [],
      };
    } catch (e) {
      this.emitLog(`tags: extract failed (${(e as Error).message}), using empty tags`);
      return empty;
    }
  }

  processUserMessage(params: {
    session_id: string;
    content: string;
    timestamp?: number;
    pre_write_judge?: { keep: boolean; reason: string; effective?: boolean };
    /** 可选：由调用方预计算的语义扩展特征（v0.8.0） */
    pre_retrieve_features?: MatchQueryFeatures;
    /** 可选：由调用方预提取的标签（v0.8.0 任务 2），缺省时 tags 为空 */
    pre_tags?: Partial<AutoMemoryTagExtractResult>;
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
        const retrieveOptions: { force: boolean; features?: MatchQueryFeatures } = { force: true };
        if (params.pre_retrieve_features) {
          retrieveOptions.features = params.pre_retrieve_features;
        }
        const res = this.deps.dialogRetriever.getContext(content, retrieveOptions);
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

    // 2. 写入
    let write: AutoMemoryResult['write'];
    if (!this.deps.config.enabled || !this.deps.config.write_enabled) {
      write = { written: false, reason: 'disabled' };
      log('write: disabled');
    } else if (params.pre_write_judge && !params.pre_write_judge.keep) {
      log(
        `write skipped: llm judge not keep (${params.pre_write_judge.reason}) preview=${content.slice(0, 20)}`
      );
      this.ensureStatsDate();
      this.statsLlmFiltered++;
      write = { written: false, reason: 'llm_filtered' };
    } else {
      try {
        const preTags = params.pre_tags;
        const entityTags = preTags?.entity_tags ?? [];
        const categoryTags = preTags?.category_tags ?? [];
        const emotionTags = preTags?.emotion_tags ?? [];
        const res = this.deps.dialogWriter.writeSingle({
          content,
          role: 'user',
          ...(params.timestamp !== undefined ? { timestamp: params.timestamp } : {}),
          ...(entityTags.length > 0 ? { entity_tags: entityTags } : {}),
          ...(categoryTags.length > 0 ? { category_tags: categoryTags } : {}),
          ...(emotionTags.length > 0 ? { emotion_tags: emotionTags } : {}),
          // v0.8.1：LLM 有效判定 keep=true → 绕过 trigger_keywords（exclude_keywords 与去重仍生效）
          ...(params.pre_write_judge &&
          params.pre_write_judge.effective === true &&
          params.pre_write_judge.keep === true
            ? { skip_trigger_keywords: true }
            : {}),
        });
        if (res.success) {
          this.ensureStatsDate();
          this.statsWrites++;
          this.deps.onWriteSuccess?.();
          log(
            `write ok: id=${res.memory_id ?? ''} tags=entity:${entityTags.length}/category:${categoryTags.length}/emotion:${emotionTags.length} preview=${content.slice(0, 20)}`
          );
          write = {
            written: true,
            ...(res.memory_id ? { memory_id: res.memory_id } : {}),
          };
        } else {
          this.ensureStatsDate();
          const reason = res.reason ?? 'error';
          if (
            reason === 'trigger_filtered' ||
            reason === 'exclude_filtered' ||
            reason === 'filtered'
          ) {
            this.statsRuleFiltered++;
          }
          log(`write skipped: reason=${reason} preview=${content.slice(0, 20)}`);
          write = {
            written: false,
            reason: reason as AutoMemoryWriteReason,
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
