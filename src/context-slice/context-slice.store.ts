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

/**
 * 上下文切片内存存储
 * 负责切片存取、活跃索引与可选的原子持久化；不承载切分/召回算法
 */
export class ContextSliceStore {
  private config: ContextSliceConfig;
  private slices = new Map<string, ContextSlice>();
  /** 每个 session 当前活跃切片 ID */
  private activeBySession = new Map<string, string>();
  private dataFilePath: string | null = null;
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(customConfig?: Partial<ContextSliceConfig>) {
    this.config = { ...DEFAULT_CONTEXT_SLICE_CONFIG, ...customConfig };
    validateContextSliceConfig(this.config);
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

  size(): number {
    return this.slices.size;
  }

  /** 设置可选持久化路径；不调用则不落盘 */
  setFilePath(filePath: string): void {
    this.dataFilePath = filePath;
  }

  /** 原子写 + 串行队列保存到磁盘 */
  async saveToFile(): Promise<void> {
    if (!this.dataFilePath) {
      throw new Error('[配置错误] 未设置上下文切片持久化路径');
    }
    const task = this.saveQueue.then(() => this.saveToFileInternal());
    this.saveQueue = task.catch(() => {});
    return task;
  }

  private async saveToFileInternal(): Promise<void> {
    const filePath = this.dataFilePath!;
    const payload = {
      slices: Array.from(this.slices.values()),
      active_sessions: Object.fromEntries(this.activeBySession.entries()),
    };
    const content = JSON.stringify(payload, null, 2);
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });

    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    try {
      await fs.writeFile(tmpPath, content, 'utf-8');
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw new Error(`上下文切片持久化失败: ${(err as Error).message}`);
    }
  }

  /**
   * 从磁盘加载并清洗：顶层非法抛错；无效切片跳过并告警；重复 slice_id 保留首次出现
   * 文件不存在时初始化为空
   */
  async loadFromFile(): Promise<void> {
    if (!this.dataFilePath) {
      throw new Error('[配置错误] 未设置上下文切片持久化路径');
    }
    try {
      const raw = await fs.readFile(this.dataFilePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('数据顶层结构必须为对象');
      }
      const obj = parsed as Record<string, unknown>;
      const rawSlices = Array.isArray(obj.slices) ? obj.slices : [];
      const rawActive =
        obj.active_sessions &&
        typeof obj.active_sessions === 'object' &&
        !Array.isArray(obj.active_sessions)
          ? (obj.active_sessions as Record<string, unknown>)
          : {};

      this.slices.clear();
      this.activeBySession.clear();

      const seenIds = new Set<string>();
      for (const candidate of rawSlices) {
        const slice = this.sanitizeSlice(candidate, seenIds);
        if (slice) this.slices.set(slice.slice_id, slice);
      }

      for (const [sessionId, sliceIdRaw] of Object.entries(rawActive)) {
        if (typeof sliceIdRaw !== 'string') continue;
        const slice = this.slices.get(sliceIdRaw);
        if (slice && slice.session_id === sessionId && slice.status === 'active') {
          this.activeBySession.set(sessionId, sliceIdRaw);
        }
      }
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'ENOENT') {
        this.clear();
        return;
      }
      throw new Error(`上下文切片加载失败: ${error.message}`);
    }
  }

  private sanitizeSlice(candidate: unknown, seenIds: Set<string>): ContextSlice | null {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return null;
    }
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
