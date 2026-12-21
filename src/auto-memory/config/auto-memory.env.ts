import type { AutoMemoryConfig } from '../types/auto-memory.types.js';
import { DEFAULT_AUTO_MEMORY_CONFIG } from './auto-memory.default.js';

export interface ResolvedAutoMemoryConfig {
  config: AutoMemoryConfig;
  source: 'env' | 'default';
  env_used: string[];
}

/**
 * 解析自动记忆环境变量配置（默认开启）
 * - GMS_AUTO_MEMORY=0/false/off 关闭总开关（同时关闭写入与检索）
 * - GMS_AUTO_MEMORY_WRITE=0/false/off 仅关闭自动写入
 * - GMS_AUTO_MEMORY_RETRIEVE=0/false/off 仅关闭自动检索注入
 * - GMS_AUTO_MEMORY_MAX_INJECT_CHARS 覆盖注入字符上限
 */
export function resolveAutoMemoryConfig(
  env: Record<string, string | undefined> = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env ?? {}
): ResolvedAutoMemoryConfig {
  const isOff = (v?: string): boolean => v === '0' || v === 'false' || v === 'off';
  const isOn = (v?: string): boolean => v === '1' || v === 'true';

  const used: string[] = [];
  let enabled = DEFAULT_AUTO_MEMORY_CONFIG.enabled;
  if (env.GMS_AUTO_MEMORY !== undefined) {
    used.push('GMS_AUTO_MEMORY');
    enabled = isOn(env.GMS_AUTO_MEMORY);
  }

  let write_enabled = enabled;
  if (env.GMS_AUTO_MEMORY_WRITE !== undefined) {
    used.push('GMS_AUTO_MEMORY_WRITE');
    write_enabled = !isOff(env.GMS_AUTO_MEMORY_WRITE);
  }

  let retrieve_enabled = enabled;
  if (env.GMS_AUTO_MEMORY_RETRIEVE !== undefined) {
    used.push('GMS_AUTO_MEMORY_RETRIEVE');
    retrieve_enabled = !isOff(env.GMS_AUTO_MEMORY_RETRIEVE);
  }

  let max_inject_chars = DEFAULT_AUTO_MEMORY_CONFIG.max_inject_chars;
  if (env.GMS_AUTO_MEMORY_MAX_INJECT_CHARS !== undefined) {
    used.push('GMS_AUTO_MEMORY_MAX_INJECT_CHARS');
    const n = Number(env.GMS_AUTO_MEMORY_MAX_INJECT_CHARS);
    if (Number.isFinite(n) && n > 0) max_inject_chars = n;
  }

  return {
    config: { enabled, write_enabled, retrieve_enabled, max_inject_chars },
    source: used.length > 0 ? 'env' : 'default',
    env_used: used,
  };
}
