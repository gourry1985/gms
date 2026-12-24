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
      const check = checkPurifiedByRules(item.content, purifiedContent, rules);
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

  private async _request<T>(systemPrompt: string, userContent: string): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.config.timeout_ms);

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
        `[SemanticExtractor] 请求参数 → 模型: ${this.config.model_name}, 超时: ${this.config.timeout_ms}ms, 思考: ${this.config.enable_thinking}`
      );
      console.debug(`[SemanticExtractor] 用户内容长度: ${userContent.length} 字符`);

      const response = await fetch(requestUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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
        throw new Error(`调用超时(${this.config.timeout_ms}ms)，连接已中断`);
      }
      if (error.message.includes('ECONNREFUSED') || error.message.includes('Failed to fetch')) {
        throw new Error(`连接失败，无法访问 ${requestUrl}，请检查 Ollama 服务是否启动`);
      }
      if (error.message.includes('Unexpected token')) {
        throw new Error(`JSON解析失败，模型返回非标准格式: ${error.message.slice(0, 100)}`);
      }

      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async _requestText(systemPrompt: string, userContent: string): Promise<string> {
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
        headers: { 'Content-Type': 'application/json' },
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
        throw new Error(`调用超时(${this.config.timeout_ms}ms)，连接已中断`);
      }
      if (error.message.includes('ECONNREFUSED') || error.message.includes('Failed to fetch')) {
        throw new Error(`连接失败，无法访问 ${requestUrl}，请检查 Ollama 服务是否启动`);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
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
