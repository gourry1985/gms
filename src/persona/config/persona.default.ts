import type { PersonaConfig } from '../types/persona.types.js';

export const DEFAULT_PERSONA_CONFIG: PersonaConfig = {
  enabled: true,
  max_persona_chars: 1200,
  auto_inject: false,
  persist_enabled: false,
  persist_dir: './data/persona',
};
