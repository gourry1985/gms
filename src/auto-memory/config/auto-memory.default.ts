import type { AutoMemoryConfig } from '../types/auto-memory.types.js';

export const DEFAULT_AUTO_MEMORY_CONFIG: AutoMemoryConfig = {
  enabled: true,
  write_enabled: true,
  retrieve_enabled: true,
  max_inject_chars: 4000,
};
