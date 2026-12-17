/**
 * 通用语义提取工具
 * 基于本地 Ollama 轻量模型实现，提供写入侧标签提取、查询侧语义扩展能力
 * 两类任务独立调用模型、独立目标输出，保证效果；内置超时控制、格式校验、异常兜底
 * 所有配置参数由外部统一传入，工具内不内置默认值
 */

// ========== 类型定义 ==========
/**
 * 写入侧标签提取结果
 * 严格对齐 GradientLayerItem 标签字段定义
 */
export interface ExtractTagsResult {
  entity_tags: string[];
  category_tags: string[];
  emotion_tags: string[];
}

/**
 * 查询侧语义扩展结果
 */
export interface ExpandQueryResult {
  core_keywords: string[];
  synonyms: string[];
  related_entities: string[];
}

/**
 * 全量提炼结果（标签+扩展）
 */
export interface FullExtractResult {
  tags: ExtractTagsResult;
  query: ExpandQueryResult;
}

/**
 * 语义提取器配置
 * 所有参数由外部配置文件统一管理，工具内不内置默认值
 */
export interface SemanticExtractorConfig {
  /** Ollama 服务地址，OpenAI 兼容接口 */
  base_url: string;
  /** 模型名称 */
  model_name: string;
  /** 单次调用超时时间，毫秒 */
  timeout_ms: number;
  /** 最大处理字符数，超过直接跳过 */
  max_chars: number;
  /** 情绪标签允许枚举范围，严格对齐权重配置 */
  emotion_enum: string[];
  /** 是否开启模型思考过程输出，结构化输出场景建议关闭 */
  enable_thinking: boolean;
  /** 标签提取系统提示词，可配置覆盖 */
  extract_tags_prompt: string;
  /** 查询扩展系统提示词，可配置覆盖 */
  expand_query_prompt: string;
}

// ========== 核心实现类 ==========
export class SemanticExtractor {
  private config: SemanticExtractorConfig;

  constructor(config: SemanticExtractorConfig) {
    this.config = config;
  }

  /**
   * 全量提炼：一次输入，分别完成标签提取+查询扩展，返回完整结果
   * 内部两次独立调用模型，各自使用专属提示词，保证单一目标效果
   */
  async extractFull(
    text: string,
    initTags?: Partial<ExtractTagsResult>
  ): Promise<FullExtractResult> {
    // 并行执行两次独立提炼，互不阻塞
    const [tagsResult, queryResult] = await Promise.all([
      this.extractTags(text, initTags),
      this.expandQuery(text),
    ]);

    return {
      tags: tagsResult,
      query: queryResult,
    };
  }

  /**
   * 写入侧：从文本中提取结构化标签（独立调用，单一目标：精准）
   * @param text 原始文本
   * @param initTags 调用方已传入的初始标签，合并时优先保留
   */
  async extractTags(
    text: string,
    initTags?: Partial<ExtractTagsResult>
  ): Promise<ExtractTagsResult> {
    // 超长文本直接跳过，返回初始标签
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

      // 格式校验：字段类型校验
      if (
        !Array.isArray(result.entity_tags) ||
        !Array.isArray(result.category_tags) ||
        !Array.isArray(result.emotion_tags)
      ) {
        throw new Error('标签提取返回字段格式异常');
      }

      // 格式校验：情绪标签枚举范围校验
      const invalidEmotion = result.emotion_tags.some(
        (tag) => !this.config.emotion_enum.includes(tag)
      );
      if (invalidEmotion) {
        throw new Error(`情绪标签超出枚举范围: ${result.emotion_tags.join(',')}`);
      }

      // 与初始标签合并，人工传入优先
      return this._mergeTags(initTags, result);
    } catch (err) {
      const error = err as Error;
      console.debug(`[SemanticExtractor] 标签提取失败，原因：${error.message}，降级使用原始标签`);
      return this._mergeTags(initTags, { entity_tags: [], category_tags: [], emotion_tags: [] });
    }
  }

  /**
   * 查询侧：对查询进行语义扩展（独立调用，单一目标：扩展）
   * @param query 原始查询文本
   */
  async expandQuery(query: string): Promise<ExpandQueryResult> {
    // 空查询/极短查询直接返回，不调用模型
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

      // 格式校验
      if (
        !Array.isArray(result.core_keywords) ||
        !Array.isArray(result.synonyms) ||
        !Array.isArray(result.related_entities)
      ) {
        throw new Error('查询扩展返回字段格式异常');
      }

      // 核心关键词兜底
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
      };
    }
  }

  // ========== 内部通用方法 ==========
  /**
   * 统一模型请求方法：超时控制、格式解析、全链路日志埋点
   */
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

    // 【关键修正】Ollama /v1 忽略 chat_template_kwargs，但识别 reasoning_effort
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

      // 细分错误类型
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

  /**
   * 合并初始标签与提取标签，人工传入优先
   */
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
