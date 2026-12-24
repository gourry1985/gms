import type { AutoMemoryConfig } from '../types/auto-memory.types.js';

export const DEFAULT_AUTO_MEMORY_CONFIG: AutoMemoryConfig = {
  enabled: true,
  write_enabled: true,
  retrieve_enabled: true,
  max_inject_chars: 4000,
  llm_judge_enabled: false,
  llm_judge_cooldown_ms: 60000,
  query_expand_enabled: false,
  query_expand_cooldown_ms: 60000,
};
