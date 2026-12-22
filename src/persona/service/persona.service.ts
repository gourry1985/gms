import type {
  PersonaContext,
  PersonaProfile,
  PersonaStatus,
  SetPersonaParams,
} from '../types/persona.types.js';
import { PersonaStore } from '../store/persona.store.js';

export class PersonaService {
  private store: PersonaStore;

  constructor(store: PersonaStore) {
    this.store = store;
  }

  private newPersonaId(): string {
    return `persona_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  getActivePersona(): PersonaProfile | null {
    const active = this.store.getActiveProfile();
    if (!active || !active.enabled) return null;
    return active;
  }

  getPersonaById(id: string): PersonaProfile | null {
    return this.store.getProfile(id);
  }

  listPersonas(): PersonaProfile[] {
    return this.store.listProfiles();
  }

  setPersona(params: SetPersonaParams): PersonaProfile {
    if (!params.name || !params.name.trim()) {
      throw new Error('[人格错误] name 不能为空');
    }
    const now = Date.now();
    const existing = params.persona_id ? this.store.getProfile(params.persona_id) : null;
    const personaId = params.persona_id || this.newPersonaId();

    const profile: PersonaProfile = {
      persona_id: personaId,
      name: params.name.trim(),
      traits: params.traits ? [...params.traits] : [],
      boundaries: params.boundaries ? [...params.boundaries] : [],
      create_time: existing ? existing.create_time : now,
      update_time: now,
      enabled: true,
    };
    if (params.role !== undefined) profile.role = params.role;
    if (params.speech_style !== undefined) profile.speech_style = params.speech_style;
    if (params.opinion_style !== undefined) profile.opinion_style = params.opinion_style;

    this.store.saveProfile(profile);
    this.store.schedulePersist();
    return profile;
  }

  switchPersona(personaId: string): boolean {
    const target = this.store.getProfile(personaId);
    if (!target || !target.enabled) return false;
    this.store.setActivePersonaId(personaId);
    this.store.schedulePersist();
    return true;
  }

  removePersona(personaId: string): boolean {
    const removed = this.store.removeProfile(personaId);
    if (removed) this.store.schedulePersist();
    return removed;
  }

  disablePersona(): void {
    this.store.setActivePersonaId(null);
    this.store.schedulePersist();
  }

  getStatus(): PersonaStatus {
    return {
      enabled: this.store.getConfig().enabled,
      active_persona_id: this.store.getActivePersonaId(),
      profile_count: this.store.size(),
      auto_inject: this.store.getConfig().auto_inject,
    };
  }

  /**
   * 返回用于 Prompt 渲染的 persona 上下文（已按 max_persona_chars 截断）
   * 模块关闭或无 active profile 时返回 null
   */
  getActivePersonaContext(): PersonaContext | null {
    const config = this.store.getConfig();
    if (!config.enabled) return null;
    const profile = this.getActivePersona();
    if (!profile) return null;

    const raw: PersonaContext = {};
    if (profile.name) raw.name = profile.name;
    if (profile.traits.length > 0) raw.traits = [...profile.traits];
    if (profile.speech_style) raw.speech_style = profile.speech_style;
    if (profile.opinion_style) raw.opinion_style = profile.opinion_style;
    if (profile.boundaries.length > 0) raw.boundaries = [...profile.boundaries];

    return this.trimToBudget(raw, config.max_persona_chars);
  }

  private estimateRenderedLength(ctx: PersonaContext): number {
    const lines: string[] = ['【人格设定】'];
    if (ctx.name) lines.push(`名称：${ctx.name}`);
    if (ctx.traits && ctx.traits.length > 0) lines.push(`性格特质：${ctx.traits.join('、')}`);
    if (ctx.speech_style) lines.push(`表达风格：${ctx.speech_style}`);
    if (ctx.opinion_style) lines.push(`观点表达：${ctx.opinion_style}`);
    if (ctx.boundaries && ctx.boundaries.length > 0) {
      lines.push('边界与禁忌：');
      for (const b of ctx.boundaries) lines.push(`- ${b}`);
    }
    return lines.join('\n').length;
  }

  private trimToBudget(ctx: PersonaContext, max: number): PersonaContext | null {
    const cur: PersonaContext = {};
    if (ctx.name) cur.name = ctx.name;
    if (ctx.traits && ctx.traits.length > 0) cur.traits = [...ctx.traits];
    if (ctx.speech_style) cur.speech_style = ctx.speech_style;
    if (ctx.opinion_style) cur.opinion_style = ctx.opinion_style;
    if (ctx.boundaries && ctx.boundaries.length > 0) cur.boundaries = [...ctx.boundaries];

    if (this.estimateRenderedLength(cur) <= max) return cur;

    if (cur.boundaries) {
      while (cur.boundaries.length > 0) {
        cur.boundaries.pop();
        if (this.estimateRenderedLength(cur) <= max) return cur;
      }
      delete cur.boundaries;
      if (this.estimateRenderedLength(cur) <= max) return cur;
    }

    if (cur.opinion_style) {
      delete cur.opinion_style;
      if (this.estimateRenderedLength(cur) <= max) return cur;
    }

    if (cur.speech_style) {
      delete cur.speech_style;
      if (this.estimateRenderedLength(cur) <= max) return cur;
    }

    if (cur.traits) {
      while (cur.traits.length > 0) {
        cur.traits.pop();
        if (this.estimateRenderedLength(cur) <= max) return cur;
      }
      delete cur.traits;
      if (this.estimateRenderedLength(cur) <= max) return cur;
    }

    if (cur.name) {
      const overhead = this.estimateRenderedLength({ name: '' });
      const allowed = max - overhead;
      if (allowed > 2) {
        cur.name = cur.name.slice(0, allowed - 1) + '…';
        if (this.estimateRenderedLength(cur) <= max) return cur;
      }
      delete cur.name;
    }

    if (Object.keys(cur).length === 0) return null;
    return cur;
  }
}
