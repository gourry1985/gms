import { DEFAULT_SEMANTIC_CONFIG } from './semantic-extractor.default.js';
import type { SemanticExtractorConfig } from '../semantic-extractor.js';

export interface ResolvedSemanticConfig {
  enabled: boolean;
  config: SemanticExtractorConfig;
}

/**
 * 解析语义提取器环境配置（默认关闭）
 * - GMS_SEMANTIC_EXTRACT=1/true 开启
 * - GMS_SEMANTIC_BASE_URL 覆盖模型服务地址
 * - GMS_SEMANTIC_MODEL 覆盖模型名
 * - GMS_SEMANTIC_TIMEOUT_MS 覆盖超时毫秒
 */
export function resolveSemanticExtractorConfig(
  env: Record<string, string | undefined> = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env ?? {}
): ResolvedSemanticConfig {
  const flag = env.GMS_SEMANTIC_EXTRACT;
  const enabled = flag === '1' || flag === 'true';

  const timeoutRaw = env.GMS_SEMANTIC_TIMEOUT_MS;
  const timeoutNum = timeoutRaw ? Number(timeoutRaw) : NaN;

  const config: SemanticExtractorConfig = {
    ...DEFAULT_SEMANTIC_CONFIG,
    ...(env.GMS_SEMANTIC_BASE_URL && env.GMS_SEMANTIC_BASE_URL.trim()
      ? { base_url: env.GMS_SEMANTIC_BASE_URL.trim() }
      : {}),
    ...(env.GMS_SEMANTIC_MODEL && env.GMS_SEMANTIC_MODEL.trim()
      ? { model_name: env.GMS_SEMANTIC_MODEL.trim() }
      : {}),
    ...(!Number.isNaN(timeoutNum) && timeoutNum > 0 ? { timeout_ms: timeoutNum } : {}),
    // v0.8.1：外部 LLM API 密钥（可选；本地 Ollama 不需要）
    ...(env.GMS_SEMANTIC_API_KEY && env.GMS_SEMANTIC_API_KEY.trim()
      ? { api_key: env.GMS_SEMANTIC_API_KEY.trim() }
      : {}),
  };

  return { enabled, config };
}
