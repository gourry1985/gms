/**
 * 通用语义提取工具
 * 基于本地 Ollama 轻量模型实现，提供写入侧标签提取 / 写入判定 / 迁移提纯、查询侧语义扩展能力
 * 各类任务独立调用模型、独立目标输出，保证效果；内置超时控制、格式校验、异常兜底
 * 所有配置参数由外部统一传入，工具内不内置默认值
 */
import type {
  GradientLayerItem,
  PurifyRulesConfig,
} from '../permanent-memory/types/gradient-layer.types.js';
import {
  buildPurifySystemPrompt,
  buildPurifyUserMessage,
  parsePurifyOutput,
} from '../permanent-memory/prompt/gradient-memory-purify.prompt.js';
import { checkPurifiedByRules } from '../permanent-memory/prompt/gradient-memory-purify.check.js';

// ========== 类型定义 ==========
export interface ExtractTagsResult {
  entity_tags: string[];
  category_tags: string[];
  emotion_tags: string[];
}

export interface ExpandQueryResult {
  core_keywords: string[];
  synonyms: string[];
  related_entities: string[];
  /** v0.8.0 新增：模型失败/超时/返回非法时标记降级 */
  degraded?: boolean;
}

export interface FullExtractResult {
  tags: ExtractTagsResult;
  query: ExpandQueryResult;
}

export interface JudgeValueResult {
  keep: boolean;
  reason: string;
  degraded?: boolean;
}

export interface PurifyMemoryResult {
  content: string;
  category_tags?: string[];
}

export interface SemanticExtractorConfig {
  base_url: string;
  model_name: string;
  timeout_ms: number;
  max_chars: number;
  emotion_enum: string[];
  enable_thinking: boolean;
  extract_tags_prompt: string;
  expand_query_prompt: string;
  judge_value_prompt: string;
  /** 可选：外部 LLM API 密钥（有值时请求头加 Authorization: Bearer）；本地 Ollama 不需要 */
  api_key?: string;
  /** 可选：额外请求头（即开放字段透传，一般用于外部 API 的自定义鉴权/租户头） */
  extra_headers?: Record<string, string>;
}

// ========== 核心实现类 ==========
export class SemanticExtractor {
  private config: SemanticExtractorConfig;

  constructor(config: SemanticExtractorConfig) {
    this.config = config;
  }

  async extractFull(
    text: string,
    initTags?: Partial<ExtractTagsResult>
  ): Promise<FullExtractResult> {
    const [tagsResult, queryResult] = await Promise.all([
      this.extractTags(text, initTags),
      this.expandQuery(text),
    ]);

    return {
      tags: tagsResult,
      query: queryResult,
    };
  }

  async extractTags(
    text: string,
    initTags?: Partial<ExtractTagsResult>
  ): Promise<ExtractTagsResult> {
    if (text.length > this.config.max_chars) {
      console.debug(
        `[SemanticExtractor] 文本超长(${text.length}/${this.config.max_chars})，跳过标签提取`
      );
      return this._mergeTags(initTags, { entity_tags: [], category_tags: [], emotion_tags: [] });
    }

    try {
      console.debug('[SemanticExtractor] 开始调用标签提取');
      const result = await this._request<ExtractTagsResult>(this.config.extract_tags_prompt, text);
      console.debug('[SemanticExtractor] 标签提取成功，原始返回:', JSON.stringify(result));

      if (
        !Array.isArray(result.entity_tags) ||
        !Array.isArray(result.category_tags) ||
        !Array.isArray(result.emotion_tags)
      ) {
        throw new Error('标签提取返回字段格式异常');
      }

      const invalidEmotion = result.emotion_tags.some(
        (tag) => !this.config.emotion_enum.includes(tag)
      );
      if (invalidEmotion) {
        throw new Error(`情绪标签超出枚举范围: ${result.emotion_tags.join(',')}`);
      }

      return this._mergeTags(initTags, result);
    } catch (err) {
      const error = err as Error;
      console.debug(`[SemanticExtractor] 标签提取失败，原因：${error.message}，降级使用原始标签`);
      return this._mergeTags(initTags, { entity_tags: [], category_tags: [], emotion_tags: [] });
    }
  }

  async expandQuery(query: string): Promise<ExpandQueryResult> {
    if (!query.trim() || query.trim().length < 2) {
      console.debug('[SemanticExtractor] 空/极短查询，直接返回兜底结果');
      return {
        core_keywords: [query.trim()],
        synonyms: [],
        related_entities: [],
      };
    }

    try {
      console.debug('[SemanticExtractor] 开始调用查询扩展');
      const result = await this._request<ExpandQueryResult>(this.config.expand_query_prompt, query);
      console.debug('[SemanticExtractor] 查询扩展成功，原始返回:', JSON.stringify(result));

      if (
        !Array.isArray(result.core_keywords) ||
        !Array.isArray(result.synonyms) ||
        !Array.isArray(result.related_entities)
      ) {
        throw new Error('查询扩展返回字段格式异常');
      }

      if (result.core_keywords.length === 0) {
        result.core_keywords = [query.trim()];
      }

      return result;
    } catch (err) {
      const error = err as Error;
      console.debug(`[SemanticExtractor] 查询扩展失败，原因：${error.message}，降级使用原始查询`);
      return {
        core_keywords: [query.trim()],
        synonyms: [],
        related_entities: [],
        degraded: true,
      };
    }
  }

  async judgeMemoryValue(text: string): Promise<JudgeValueResult> {
    const trimmed = (text || '').trim();
    if (!trimmed) {
      return { keep: false, reason: 'empty_text' };
    }
    if (trimmed.length > this.config.max_chars) {
      console.debug(
        `[SemanticExtractor] 文本超长(${trimmed.length}/${this.config.max_chars})，视为有信息量，跳过判定`
      );
      return { keep: true, reason: 'too_long_skip_judge' };
    }

    try {
      console.debug('[SemanticExtractor] 开始调用写入判定');
      const result = await this._request<Partial<JudgeValueResult>>(
        this.config.judge_value_prompt,
        trimmed
      );
      console.debug('[SemanticExtractor] 写入判定成功，原始返回:', JSON.stringify(result));

      if (typeof result.keep !== 'boolean') {
        throw new Error('写入判定返回 keep 字段格式异常');
      }
      const reason = typeof result.reason === 'string' ? result.reason : '';
      return { keep: result.keep, reason };
    } catch (err) {
      const error = err as Error;
      console.debug(`[SemanticExtractor] 写入判定失败，原因：${error.message}，降级为 keep=true`);
      return { keep: true, reason: `fallback: ${error.message}`, degraded: true };
    }
  }

  async purifyMemory(
    item: GradientLayerItem,
    rules: PurifyRulesConfig
  ): Promise<PurifyMemoryResult | null> {
    if (item.content.length > this.config.max_chars) {
      console.debug(
        `[SemanticExtractor] 提纯文本超长(${item.content.length}/${this.config.max_chars})，跳过提纯`
      );
      return null;
    }

    try {
      console.debug('[SemanticExtractor] 开始调用迁移提纯');
      const systemPrompt = buildPurifySystemPrompt(rules);
      const userContent = buildPurifyUserMessage(item);
      const raw = await this._requestText(systemPrompt, userContent);
      console.debug('[SemanticExtractor] 迁移提纯模型原始返回:', raw.slice(0, 300));

      const parsed = parsePurifyOutput(raw);
      const purifiedContent = `核心事件：${parsed.core_event}。关键实体：${
        parsed.entities.length ? parsed.entities.join('、') : '无'
      }。情绪标签：${parsed.emotion_tag}`;
      // v0.8.1 Step 4：只在 purifyMemory 层对模型输出放宽压缩比上限（实测模型输出
      // 0.917 > max_ratio 0.5 被判失败 → 一律降级原文）。保留 min_ratio、事实覆盖、
      // 新增内容（二元组）等其余校验；不改 checkPurifiedByRules 自身与规划书默认值。
      const relaxedRules = {
        ...rules,
        max_ratio: Math.max(rules.max_ratio, SemanticExtractor.PURIFY_RELAXED_MAX_RATIO),
      };
      const check = checkPurifiedByRules(item.content, purifiedContent, relaxedRules);
      if (!check.ok || check.missing_facts.length > 0) {
        console.debug(
          `[SemanticExtractor] 提纯校验未通过，降级原文搬运: issues=${check.issues.join(
            '; '
          )} missing=${check.missing_facts.join(', ')}`
        );
        return null;
      }
      return { content: purifiedContent };
    } catch (err) {
      const error = err as Error;
      console.debug(`[SemanticExtractor] 迁移提纯失败，降级原文搬运: ${error.message}`);
      return null;
    }
  }

  /** 重试时使用的超时倍数（首次超时后，重试使用 timeout_ms * 该倍数） */
  private static readonly RETRY_TIMEOUT_MULTIPLIER = 3;

  /** v0.8.1 Step 4：purifyMemory 对模型输出放宽后的压缩比上限（不再因略超原档上限就一律降级） */
  private static readonly PURIFY_RELAXED_MAX_RATIO = 1.0;

  /** 判断错误是否可重试（仅超时 / 连接类错误；HTTP 错误、JSON 解析失败、模型返回字段异常不重试） */
  private _isRetryableError(error: Error): boolean {
    const msg = error.message;
    // Node fetch 连接被拒时抛 'fetch failed'，具体原因（ECONNREFUSED 等）在 error.cause 上
    const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
    const causeCode = cause?.code ?? '';
    const causeMsg = cause?.message ?? '';
    return (
      error.name === 'AbortError' ||
      msg.includes('AbortError') ||
      msg.includes('调用超时') ||
      msg.includes('ECONNREFUSED') ||
      msg.includes('Failed to fetch') ||
      msg.includes('连接已中断') ||
      causeCode === 'ECONNREFUSED' ||
      causeCode === 'ECONNRESET' ||
      causeMsg.includes('ECONNREFUSED')
    );
  }

  /** 统一重试包装：首次请求因超时/连接错误失败后，自动重试一次（重试超时 = timeout_ms * 3） */
  private async _withRetry<R>(fn: () => Promise<R>): Promise<R> {
    try {
      return await fn();
    } catch (err) {
      const error = err as Error;
      if (!this._isRetryableError(error)) {
        throw error;
      }
      console.debug(`[SemanticExtractor] 首次请求失败，重试一次: ${error.message}`);
      return await fn();
    }
  }

  /**
   * 构造请求头（v0.8.1 外部 API 支持）
   * - 固定 Content-Type: application/json
   * - extra_headers 合并（调用方自定义）
   * - api_key 有值时加 Authorization: Bearer <key>
   */
  private _buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.extra_headers) {
      for (const [k, v] of Object.entries(this.config.extra_headers)) {
        if (k && typeof v === 'string') headers[k] = v;
      }
    }
    if (this.config.api_key && this.config.api_key.trim()) {
      headers['Authorization'] = `Bearer ${this.config.api_key.trim()}`;
    }
    return headers;
  }

  /** 按指定的超时毫秒数执行一次 JSON 请求（不带重试） */
  private async _requestJsonOnce<T>(
    systemPrompt: string,
    userContent: string,
    timeoutMs: number
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const useJsonMode = true;
    const fullSystem =
      useJsonMode && !/json/i.test(systemPrompt)
        ? `${systemPrompt}\n\nYou must respond in valid JSON format.`
        : systemPrompt;

    const requestUrl = `${this.config.base_url}/chat/completions`;
    const requestBody: Record<string, any> = {
      model: this.config.model_name,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: fullSystem },
        { role: 'user', content: userContent },
      ],
    };

    if (!this.config.enable_thinking) {
      requestBody.reasoning_effort = 'none';
    }

    try {
      console.debug(`[SemanticExtractor] 发送请求 → 地址: ${requestUrl}`);
      console.debug(
        `[SemanticExtractor] 请求参数 → 模型: ${this.config.model_name}, 超时: ${timeoutMs}ms, 思考: ${this.config.enable_thinking}`
      );
      console.debug(`[SemanticExtractor] 用户内容长度: ${userContent.length} 字符`);

      const response = await fetch(requestUrl, {
        method: 'POST',
        headers: this._buildHeaders(),
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      console.debug(
        `[SemanticExtractor] 收到响应 → 状态码: ${response.status} ${response.statusText}`
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText.slice(0, 200)}`);
      }

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content;

      console.debug(`[SemanticExtractor] 模型原始回复内容: ${content?.slice(0, 300) || '空'}`);

      if (!content) {
        throw new Error('模型返回内容为空');
      }

      return JSON.parse(content) as T;
    } catch (err) {
      const error = err as Error;

      if (error.name === 'AbortError') {
        throw new Error(`调用超时(${timeoutMs}ms)，连接已中断`);
      }
      if (this._isConnectionError(error)) {
        throw this._wrapWithCause(
          `连接失败，无法访问 ${requestUrl}，请检查 Ollama 服务是否启动`,
          error
        );
      }
      if (error.message.includes('Unexpected token')) {
        throw new Error(`JSON解析失败，模型返回非标准格式: ${error.message.slice(0, 100)}`);
      }

      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /** 构造新错误并保留原始 cause，方便外层重试逻辑判断错误类型 */
  private _wrapWithCause(message: string, cause: unknown): Error {
    const e = new Error(message) as Error & { cause?: unknown };
    e.cause = cause;
    return e;
  }

  /** 判断错误是否为"连不上服务"一类（Node fetch 抛 'fetch failed'，原因在 error.cause；浏览器/旧环境为 Failed to fetch） */
  private _isConnectionError(error: Error): boolean {
    const msg = error.message;
    const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
    const causeCode = cause?.code ?? '';
    const causeMsg = cause?.message ?? '';
    return (
      msg.includes('ECONNREFUSED') ||
      msg.includes('Failed to fetch') ||
      msg.includes('fetch failed') ||
      causeCode === 'ECONNREFUSED' ||
      causeMsg.includes('ECONNREFUSED')
    );
  }

  /** 统一 JSON 请求入口：首次超时/连接失败时重试一次（重试超时 = timeout_ms * 3） */
  private async _request<T>(systemPrompt: string, userContent: string): Promise<T> {
    let attempt = 0;
    return this._withRetry(() => {
      const timeoutMs =
        attempt++ === 0
          ? this.config.timeout_ms
          : this.config.timeout_ms * SemanticExtractor.RETRY_TIMEOUT_MULTIPLIER;
      return this._requestJsonOnce<T>(systemPrompt, userContent, timeoutMs);
    });
  }

  /** 按指定的超时毫秒数执行一次纯文本请求（不带重试） */
  private async _requestTextOnce(
    systemPrompt: string,
    userContent: string,
    timeoutMs: number
  ): Promise<string> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.config.timeout_ms);

    const requestUrl = `${this.config.base_url}/chat/completions`;
    const requestBody: Record<string, any> = {
      model: this.config.model_name,
      temperature: 0.1,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
    };
    if (!this.config.enable_thinking) {
      requestBody.reasoning_effort = 'none';
    }

    try {
      console.debug(`[SemanticExtractor] 发送文本请求 → 地址: ${requestUrl}`);
      const response = await fetch(requestUrl, {
        method: 'POST',
        headers: this._buildHeaders(),
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText.slice(0, 200)}`);
      }

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('模型返回内容为空');
      }
      return content;
    } catch (err) {
      const error = err as Error;
      if (error.name === 'AbortError') {
        throw new Error(`调用超时(${timeoutMs}ms)，连接已中断`);
      }
      if (this._isConnectionError(error)) {
        throw this._wrapWithCause(
          `连接失败，无法访问 ${requestUrl}，请检查 Ollama 服务是否启动`,
          error
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /** 统一纯文本请求入口：首次超时/连接失败时重试一次（重试超时 = timeout_ms * 3） */
  private async _requestText(systemPrompt: string, userContent: string): Promise<string> {
    let attempt = 0;
    return this._withRetry(() => {
      const timeoutMs =
        attempt++ === 0
          ? this.config.timeout_ms
          : this.config.timeout_ms * SemanticExtractor.RETRY_TIMEOUT_MULTIPLIER;
      return this._requestTextOnce(systemPrompt, userContent, timeoutMs);
    });
  }

  private _mergeTags(
    init?: Partial<ExtractTagsResult>,
    extracted?: ExtractTagsResult
  ): ExtractTagsResult {
    const base = extracted ?? { entity_tags: [], category_tags: [], emotion_tags: [] };
    if (!init) return base;

    return {
      entity_tags: Array.from(new Set([...(init.entity_tags || []), ...base.entity_tags])),
      category_tags: Array.from(new Set([...(init.category_tags || []), ...base.category_tags])),
      emotion_tags: Array.from(new Set([...(init.emotion_tags || []), ...base.emotion_tags])),
    };
  }
}
