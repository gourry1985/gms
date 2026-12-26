/**
 * E16（2026-12-26）：本地 LLM 调用统一出口
 *
 * 背景：Ollama 的思考模式只能逐请求关闭，且两种接口认不同字段，传错不报错、静默返回空 content。
 * 本模块把「按接口写死关闭思考字段」封装在内部，调用方无法覆盖：
 * - OpenAI 兼容 /v1/chat/completions → 固定 `reasoning_effort: 'none'`（禁止 think / chat_template_kwargs）
 * - 原生 /api/chat → 固定 `think: false`
 *
 * 同时做空答案保护：content 为空 / 只有空白 时抛出带 finish_reason（原生为 done_reason）
 * 与 content 长度的明确错误，绝不静默返回空串。
 *
 * 注意：调用方只传白名单字段（model / messages / temperature / response_format / headers / timeout）。
 * 不提供 think / reasoning_effort / chat_template_kwargs 等选项——这些字段只能由本出口设置。
 */

export interface LocalLlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenAiCompatibleChatOptions {
  /** OpenAI 兼容基址（如 http://127.0.0.1:11434/v1，或外部 API 的 https://api.example.com/v1） */
  baseUrl: string;
  model: string;
  messages: LocalLlmChatMessage[];
  timeoutMs: number;
  temperature?: number;
  response_format?: Record<string, unknown>;
  /** 额外请求头（Content-Type 加上；可含 Authorization 等） */
  headers?: Record<string, string>;
}

export interface OllamaNativeChatOptions {
  /** Ollama 原生服务 origin（如 http://127.0.0.1:11434，不含 /v1） */
  origin: string;
  model: string;
  messages: LocalLlmChatMessage[];
  timeoutMs: number;
  temperature?: number;
  headers?: Record<string, string>;
}

export interface ChatAnswerResult {
  content: string;
  /** 结束原因：OpenAI 为 finish_reason，原生为 done_reason（缺失时 null） */
  finishReason: string | null;
  raw: unknown;
}

/** 空答案保护错误：带 finish_reason 与 content 长度，便于排查思考模式吃预算等问题 */
export class EmptyAnswerError extends Error {
  finishReason: string | null;
  contentLength: number;
  constructor(finishReason: string | null, contentLength: number) {
    super(
      `模型返回内容为空（finish_reason=${finishReason ?? 'unknown'}, content_length=${contentLength}）`
    );
    this.name = 'EmptyAnswerError';
    this.finishReason = finishReason;
    this.contentLength = contentLength;
  }
}

function ensureNonEmpty(content: unknown, finishReason: string | null): string {
  const text = typeof content === 'string' ? content : '';
  if (!text.trim()) {
    throw new EmptyAnswerError(finishReason, text.length);
  }
  return text;
}

function normalizeHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (k && typeof v === 'string') headers[k] = v;
    }
  }
  return headers;
}

/**
 * OpenAI 兼容 /v1/chat/completions 请求（统一出口）
 * - 请求体固定 reasoning_effort: 'none'，不接受调用方覆盖
 * - 只发送白名单字段；绝不出现 think / chat_template_kwargs
 */
export async function openAiCompatibleChat(
  options: OpenAiCompatibleChatOptions
): Promise<ChatAnswerResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const url = `${options.baseUrl}/chat/completions`;
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    // 固定字段：不暴露给调用方，不可覆盖
    reasoning_effort: 'none',
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.response_format !== undefined) body.response_format = options.response_format;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: normalizeHeaders(options.headers),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText.slice(0, 200)}`);
    }
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: string | null }>;
    };
    const choice = data.choices?.[0];
    const finishReason = choice?.finish_reason ?? null;
    const content = ensureNonEmpty(choice?.message?.content, finishReason);
    return { content, finishReason, raw: data };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ollama 原生 /api/chat 请求（统一出口）
 * - 请求体固定 think: false，不接受调用方覆盖
 */
export async function ollamaNativeChat(
  options: OllamaNativeChatOptions
): Promise<ChatAnswerResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const origin = options.origin.replace(/\/+$/, '');
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    stream: false,
    // 固定字段：不暴露给调用方，不可覆盖
    think: false,
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;

  try {
    const response = await fetch(`${origin}/api/chat`, {
      method: 'POST',
      headers: normalizeHeaders(options.headers),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText.slice(0, 200)}`);
    }
    const data = (await response.json()) as {
      message?: { content?: unknown };
      done_reason?: string | null;
      done?: boolean;
    };
    const finishReason = data.done_reason ?? null;
    const content = ensureNonEmpty(data.message?.content, finishReason);
    return { content, finishReason, raw: data };
  } finally {
    clearTimeout(timer);
  }
}
