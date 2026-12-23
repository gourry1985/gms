import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PersonaConfig, PersonaProfile } from '../types/persona.types.js';
import { DEFAULT_PERSONA_CONFIG } from '../config/persona.default.js';

interface PersistedPersonaFile {
  version: number;
  active_persona_id: string | null;
  profiles: PersonaProfile[];
}

/**
 * 人格/情感记忆存储
 * 独立文件 <persist_dir>/persona.json；原子写 + 串行写队列；加载清洗
 */
export class PersonaStore {
  private config: PersonaConfig;
  private profiles = new Map<string, PersonaProfile>();
  private activePersonaId: string | null = null;
  private ready: Promise<void> = Promise.resolve();
  private saveQueue: Promise<void> = Promise.resolve();
  private persistenceDisabled = false;

  constructor(customConfig?: Partial<PersonaConfig>) {
    this.config = { ...DEFAULT_PERSONA_CONFIG, ...customConfig };
    this.validateConfig(this.config);
    if (this.config.persist_enabled) {
      this.ready = this.loadFromDiskInternal();
    }
  }

  private validateConfig(config: PersonaConfig): void {
    if (!config || typeof config !== 'object') {
      throw new Error('[配置错误] 人格配置不能为空');
    }
    if (!Number.isInteger(config.max_persona_chars) || config.max_persona_chars <= 0) {
      throw new Error('[配置错误] max_persona_chars 必须为正整数');
    }
    if (typeof config.enabled !== 'boolean') {
      throw new Error('[配置错误] enabled 必须为布尔值');
    }
    if (typeof config.auto_inject !== 'boolean') {
      throw new Error('[配置错误] auto_inject 必须为布尔值');
    }
    if (typeof config.persist_enabled !== 'boolean') {
      throw new Error('[配置错误] persist_enabled 必须为布尔值');
    }
    if (typeof config.persist_dir !== 'string' || !config.persist_dir.trim()) {
      throw new Error('[配置错误] persist_dir 不能为空字符串');
    }
  }

  getConfig(): Readonly<PersonaConfig> {
    return this.config;
  }

  getProfile(id: string): PersonaProfile | null {
    return this.profiles.get(id) ?? null;
  }

  hasProfile(id: string): boolean {
    return this.profiles.has(id);
  }

  listProfiles(): PersonaProfile[] {
    return Array.from(this.profiles.values());
  }

  getActiveProfile(): PersonaProfile | null {
    if (!this.activePersonaId) return null;
    return this.profiles.get(this.activePersonaId) ?? null;
  }

  getActivePersonaId(): string | null {
    return this.activePersonaId;
  }

  saveProfile(profile: PersonaProfile): void {
    this.profiles.set(profile.persona_id, profile);
  }

  setActivePersonaId(id: string | null): void {
    if (id !== null && !this.profiles.has(id)) {
      throw new Error(`[人格错误] 无法切换到不存在的 profile: ${id}`);
    }
    this.activePersonaId = id;
  }

  removeProfile(id: string): boolean {
    const existed = this.profiles.delete(id);
    if (existed && this.activePersonaId === id) {
      this.activePersonaId = null;
    }
    return existed;
  }

  clear(): void {
    this.profiles.clear();
    this.activePersonaId = null;
  }

  size(): number {
    return this.profiles.size;
  }

  /** 禁用后续自动持久化（加载失败降级用，不删除已加载内存数据） */
  disablePersistence(): void {
    this.persistenceDisabled = true;
  }

  /** 等待启动加载完成 */
  async loadFromDisk(): Promise<void> {
    await this.ready;
  }

  /** 等待所有挂起写完成 */
  async flush(): Promise<void> {
    await this.ready;
    await this.saveQueue;
  }

  /** 异步排队持久化；persist_enabled=false 或已禁用时为空操作 */
  schedulePersist(): void {
    if (!this.config.persist_enabled || this.persistenceDisabled) return;
    const next = this.saveQueue
      .then(async () => {
        await this.ready;
        await this.persistInternal();
      })
      .catch((err) => {
        console.error('[PersonaStore] 持久化失败:', (err as Error).message);
      });
    this.saveQueue = next;
  }

  private getFilePath(): string {
    return path.join(this.config.persist_dir, 'persona.json');
  }

  private async persistInternal(): Promise<void> {
    const filePath = this.getFilePath();
    await fs.mkdir(this.config.persist_dir, { recursive: true });
    const data: PersistedPersonaFile = {
      version: 1,
      active_persona_id: this.activePersonaId,
      profiles: Array.from(this.profiles.values()),
    };
    const content = JSON.stringify(data, null, 2);
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    try {
      await fs.writeFile(tmpPath, content, 'utf-8');
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async loadFromDiskInternal(): Promise<void> {
    const filePath = this.getFilePath();
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.warn('[PersonaStore] persona.json 解析失败，已忽略:', (err as Error).message);
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn('[PersonaStore] persona.json 顶层结构非法，已忽略');
      return;
    }
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.profiles)) {
      console.warn('[PersonaStore] persona.json 缺少 profiles 数组，已忽略');
      return;
    }

    const seen = new Set<string>();
    for (const cand of obj.profiles) {
      const p = this.sanitizeProfile(cand, seen);
      if (p) this.profiles.set(p.persona_id, p);
    }

    if (typeof obj.active_persona_id === 'string' && obj.active_persona_id.trim()) {
      const active = this.profiles.get(obj.active_persona_id);
      if (active && active.enabled) this.activePersonaId = active.persona_id;
    }
  }

  private sanitizeProfile(cand: unknown, seen: Set<string>): PersonaProfile | null {
    if (!cand || typeof cand !== 'object' || Array.isArray(cand)) return null;
    const c = cand as Record<string, unknown>;
    if (typeof c.persona_id !== 'string' || !c.persona_id.trim()) return null;
    if (seen.has(c.persona_id)) return null;
    if (typeof c.name !== 'string' || !c.name.trim()) return null;

    const now = Date.now();
    const toStringArray = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

    const profile: PersonaProfile = {
      persona_id: c.persona_id,
      name: c.name,
      traits: toStringArray(c.traits),
      boundaries: toStringArray(c.boundaries),
      create_time:
        typeof c.create_time === 'number' && !Number.isNaN(c.create_time) ? c.create_time : now,
      update_time:
        typeof c.update_time === 'number' && !Number.isNaN(c.update_time) ? c.update_time : now,
      enabled: typeof c.enabled === 'boolean' ? c.enabled : true,
    };
    if (typeof c.role === 'string') profile.role = c.role;
    if (typeof c.speech_style === 'string') profile.speech_style = c.speech_style;
    if (typeof c.opinion_style === 'string') profile.opinion_style = c.opinion_style;

    seen.add(profile.persona_id);
    return profile;
  }
}
