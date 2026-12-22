import type { PersonaConfig } from '../types/persona.types.js';
import { DEFAULT_PERSONA_CONFIG } from './persona.default.js';

export interface ResolvedPersonaEnv {
  enabled: boolean;
  auto_inject: boolean;
  source: 'env' | 'default';
  env_used: string[];
}

/**
 * 解析人格模块环境变量（持久化由 dsh-plugin 按 GMS_PERSIST 传入，不在此处理）
 * - GMS_PERSONA=0/false/off 关闭模块
 * - GMS_PERSONA_AUTO_INJECT=1/true 开启自动记忆注入附带人格段（默认关闭）
 */
export function resolvePersonaEnvConfig(
  env: Record<string, string | undefined> = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env ?? {}
): ResolvedPersonaEnv {
  const isOff = (v?: string): boolean => v === '0' || v === 'false' || v === 'off';
  const isOn = (v?: string): boolean => v === '1' || v === 'true';

  const used: string[] = [];
  let enabled = DEFAULT_PERSONA_CONFIG.enabled;
  if (env.GMS_PERSONA !== undefined) {
    used.push('GMS_PERSONA');
    enabled = !isOff(env.GMS_PERSONA);
  }

  let auto_inject = DEFAULT_PERSONA_CONFIG.auto_inject;
  if (env.GMS_PERSONA_AUTO_INJECT !== undefined) {
    used.push('GMS_PERSONA_AUTO_INJECT');
    auto_inject = isOn(env.GMS_PERSONA_AUTO_INJECT);
  }

  return {
    enabled,
    auto_inject,
    source: used.length > 0 ? 'env' : 'default',
    env_used: used,
  };
}
