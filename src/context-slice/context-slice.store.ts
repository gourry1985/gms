import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ContextMessage,
  ContextMessageRole,
  ContextSlice,
  ContextSliceConfig,
  ContextSliceStatus,
} from './context-slice.types.js';
import { DEFAULT_CONTEXT_SLICE_CONFIG } from './context-slice.default.js';
import { validateContextSliceConfig } from './validate-context-slice-config.js';

interface PersistedSessionFile {
  version: number;
  session_id: string;
  active_slice_id: string | null;
  slices: ContextSlice[];
}

/**
 * 上下文切片存储
 * 默认纯内存；persist_enabled=true 时按会话一个 JSON 文件原子落盘
 */
export class ContextSliceStore {
  private config: ContextSliceConfig;
  private slices = new Map<string, ContextSlice>();
  private activeBySession = new Map<string, string>();
  private persistQueues = new Map<string, Promise<void>>();
  private ready: Promise<void> = Promise.resolve();
  /** Q4（v0.8.1）：加载失败后禁用持久化，避免内存空数据覆盖损坏的磁盘文件 */
  private persistenceDisabled = false;

  constructor(customConfig?: Partial<ContextSliceConfig>) {
    this.config = { ...DEFAULT_CONTEXT_SLICE_CONFIG, ...customConfig };
    validateContextSliceConfig(this.config);
    if (this.config.persist_enabled) {
      this.ready = this.loadFromDiskInternal();
    }
  }

  getConfig(): Readonly<ContextSliceConfig> {
    return this.config;
  }

  getSlice(sliceId: string): ContextSlice | null {
    return this.slices.get(sliceId) ?? null;
  }

  hasSlice(sliceId: string): boolean {
    return this.slices.has(sliceId);
  }

  getAllSlices(): ContextSlice[] {
    return Array.from(this.slices.values());
  }

  getSlicesBySession(sessionId: string): ContextSlice[] {
    return Array.from(this.slices.values()).filter((s) => s.session_id === sessionId);
  }

  getActiveSlice(sessionId: string): ContextSlice | null {
    const id = this.activeBySession.get(sessionId);
    if (!id) return null;
    return this.slices.get(id) ?? null;
  }

  saveSlice(slice: ContextSlice): void {
    this.slices.set(slice.slice_id, slice);
    if (slice.status === 'active') {
      this.activeBySession.set(slice.session_id, slice.slice_id);
    } else if (this.activeBySession.get(slice.session_id) === slice.slice_id) {
      this.activeBySession.delete(slice.session_id);
    }
  }

  removeSlice(sliceId: string): boolean {
    const slice = this.slices.get(sliceId);
    if (!slice) return false;
    this.slices.delete(sliceId);
    if (this.activeBySession.get(slice.session_id) === sliceId) {
      this.activeBySession.delete(slice.session_id);
    }
    return true;
  }

  clear(): void {
    this.slices.clear();
    this.activeBySession.clear();
  }

  /**
   * 从记忆包导入切片：清空现有内存切片并按清洗结果替换
   */
  replaceAllSlices(parsed: unknown): void {
    if (!Array.isArray(parsed)) {
      throw new Error('context_slices 必须为数组');
    }
    const seen = new Set<string>();
    const sanitized: ContextSlice[] = [];
    for (const candidate of parsed) {
      const slice = this.sanitizeSlice(candidate, seen);
      if (slice) sanitized.push(slice);
    }
    this.slices.clear();
    this.activeBySession.clear();
    for (const slice of sanitized) {
      this.saveSlice(slice);
    }
  }

  size(): number {
    return this.slices.size;
  }

  /** 等待启动加载完成（persist_enabled=false 时立即完成） */
  async loadFromDisk(): Promise<void> {
    await this.ready;
  }

  /**
   * Q4（v0.8.1）：加载失败时禁用持久化
   * 与 DSH 侧"加载失败的数据源禁用自动保存"一致，避免切片内存为空时覆盖磁盘上的损坏文件
   */
  disablePersistence(): void {
    this.persistenceDisabled = true;
    console.warn('[ContextSliceStore] 已禁用切片持久化（加载失败保护）');
  }

  isPersistenceDisabled(): boolean {
    return this.persistenceDisabled;
  }

  /** 等待所有挂起写队列完成（测试/优雅退出用） */
  async flush(): Promise<void> {
    await this.ready;
    await Promise.all(Array.from(this.persistQueues.values()));
  }

  /** 异步排队持久化某个会话；persist_enabled=false 或加载失败禁用持久化时时是空操作 */
  schedulePersistSession(sessionId: string): void {
    if (!this.config.persist_enabled || this.persistenceDisabled) return;
    const prev = this.persistQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        await this.ready;
        await this.persistSessionInternal(sessionId);
      })
      .catch((err) => {
        console.error(`[ContextSliceStore] 持久化会话失败 ${sessionId}:`, (err as Error).message);
      });
    this.persistQueues.set(sessionId, next);
  }

  /** 异步排队删除某个会话文件；会话已无切片时调用 */
  deleteSessionFile(sessionId: string): void {
    if (!this.config.persist_enabled || this.persistenceDisabled) return;
    const prev = this.persistQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        await this.ready;
        await this.deleteSessionFileInternal(sessionId);
      })
      .catch((err) => {
        console.error(`[ContextSliceStore] 删除会话文件失败 ${sessionId}:`, (err as Error).message);
      });
    this.persistQueues.set(sessionId, next);
  }

  private hashString(input: string): string {
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  private fileNameForSession(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    return `${safe}_${this.hashString(sessionId)}.json`;
  }

  private async persistSessionInternal(sessionId: string): Promise<void> {
    const sessionSlices = this.getSlicesBySession(sessionId);
    if (sessionSlices.length === 0) {
      await this.deleteSessionFileInternal(sessionId);
      return;
    }
    const active = this.getActiveSlice(sessionId);
    const data: PersistedSessionFile = {
      version: 1,
      session_id: sessionId,
      active_slice_id: active ? active.slice_id : null,
      slices: sessionSlices,
    };

    const dir = this.config.persist_dir;
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, this.fileNameForSession(sessionId));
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

  private async deleteSessionFileInternal(sessionId: string): Promise<void> {
    const filePath = path.join(this.config.persist_dir, this.fileNameForSession(sessionId));
    await fs.rm(filePath, { force: true });
  }

  private async loadFromDiskInternal(): Promise<void> {
    const dir = this.config.persist_dir;
    let files: string[];
    try {
      files = await fs.readdir(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      throw err;
    }

    const seenSliceIds = new Set<string>();
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const full = path.join(dir, file);
      try {
        const raw = await fs.readFile(full, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        const data = this.sanitizeSessionFile(parsed, seenSliceIds);
        if (!data) {
          console.warn(`[ContextSliceStore] 跳过无效会话文件：${file}`);
          continue;
        }
        for (const slice of data.slices) {
          this.slices.set(slice.slice_id, slice);
        }
        if (data.active_slice_id) {
          const active = this.slices.get(data.active_slice_id);
          if (active && active.session_id === data.session_id && active.status === 'active') {
            this.activeBySession.set(data.session_id, active.slice_id);
          }
        }
      } catch (e) {
        console.warn(`[ContextSliceStore] 加载会话文件失败 ${file}: ${(e as Error).message}`);
      }
    }
  }

  private sanitizeSessionFile(
    parsed: unknown,
    seenSliceIds: Set<string>
  ): { session_id: string; active_slice_id: string | null; slices: ContextSlice[] } | null {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.session_id !== 'string' || !obj.session_id.trim()) return null;
    if (!Array.isArray(obj.slices)) return null;

    const slices: ContextSlice[] = [];
    for (const cand of obj.slices) {
      const slice = this.sanitizeSlice(cand, seenSliceIds);
      if (slice && slice.session_id === obj.session_id) {
        slices.push(slice);
      }
    }
    const active = typeof obj.active_slice_id === 'string' ? obj.active_slice_id : null;
    return { session_id: obj.session_id, active_slice_id: active, slices };
  }

  private sanitizeSlice(candidate: unknown, seenIds: Set<string>): ContextSlice | null {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const c = candidate as Record<string, unknown>;
    if (typeof c.slice_id !== 'string' || !c.slice_id.trim()) return null;
    if (seenIds.has(c.slice_id)) return null;
    if (typeof c.session_id !== 'string' || !c.session_id.trim()) return null;
    if (!Array.isArray(c.messages)) return null;

    const messages: ContextMessage[] = [];
    for (const m of c.messages) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
      const mm = m as Record<string, unknown>;
      const role = mm.role;
      if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'tool') {
        continue;
      }
      if (typeof mm.content !== 'string') continue;
      const timestamp =
        typeof mm.timestamp === 'number' && !Number.isNaN(mm.timestamp) ? mm.timestamp : Date.now();
      const msg: ContextMessage = {
        role: role as ContextMessageRole,
        content: mm.content,
        timestamp,
      };
      if (typeof mm.message_id === 'string') msg.message_id = mm.message_id;
      if (Array.isArray(mm.tags)) {
        msg.tags = mm.tags.filter((t): t is string => typeof t === 'string');
      }
      messages.push(msg);
    }

    const now = Date.now();
    const createTime =
      typeof c.create_time === 'number' && !Number.isNaN(c.create_time) ? c.create_time : now;
    const lastActive =
      typeof c.last_active_time === 'number' && !Number.isNaN(c.last_active_time)
        ? c.last_active_time
        : createTime;
    const status: ContextSliceStatus = c.status === 'active' ? 'active' : 'closed';
    const fingerprint = Array.isArray(c.topic_fingerprint)
      ? c.topic_fingerprint.filter((x): x is string => typeof x === 'string')
      : [];
    const charCount = messages.reduce((sum, m) => sum + m.content.length, 0);

    const slice: ContextSlice = {
      slice_id: c.slice_id,
      session_id: c.session_id,
      topic_label: typeof c.topic_label === 'string' ? c.topic_label : 'unknown',
      messages,
      turn_count:
        typeof c.turn_count === 'number' && !Number.isNaN(c.turn_count)
          ? c.turn_count
          : messages.length,
      char_count:
        typeof c.char_count === 'number' && !Number.isNaN(c.char_count) ? c.char_count : charCount,
      topic_fingerprint: fingerprint,
      status,
      create_time: createTime,
      last_active_time: lastActive,
    };
    if (typeof c.prev_slice_id === 'string' && c.prev_slice_id.trim()) {
      slice.prev_slice_id = c.prev_slice_id;
    }

    seenIds.add(slice.slice_id);
    return slice;
  }
}
