export interface ResolvedLlmMemoryConfig {
  /** 总开关；DSH 层默认开启 */
  enabled: boolean;
  /** 写入前 LLM 判定 */
  writeJudge: boolean;
  /** 迁移 LLM 提纯 */
  migratePurify: boolean;
  /** 检索前 LLM 语义扩展 */
  searchExpand: boolean;
}

const isOff = (v?: string): boolean => v === '0' || v === 'false' || v === 'off';

/**
 * 解析 LLM 记忆增强环境变量（DSH 层）
 * - GMS_LLM_MEMORY=0/false/off 关闭全部
 * - GMS_LLM_WRITE_JUDGE / GMS_LLM_MIGRATE_PURIFY / GMS_LLM_SEARCH_EXPAND 单独关闭
 * 默认开启。
 */
export function resolveLlmMemoryConfig(
  env: Record<string, string | undefined> = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env ?? {}
): ResolvedLlmMemoryConfig {
  const enabled = !isOff(env.GMS_LLM_MEMORY);
  return {
    enabled,
    writeJudge: enabled && !isOff(env.GMS_LLM_WRITE_JUDGE),
    migratePurify: enabled && !isOff(env.GMS_LLM_MIGRATE_PURIFY),
    searchExpand: enabled && !isOff(env.GMS_LLM_SEARCH_EXPAND),
  };
}
