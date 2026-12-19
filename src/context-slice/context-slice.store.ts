import type { ContextSlice, ContextSliceConfig } from './context-slice.types.js';
import { DEFAULT_CONTEXT_SLICE_CONFIG } from './context-slice.default.js';
import { validateContextSliceConfig } from './validate-context-slice-config.js';

/**
 * 上下文切片内存存储
 * 只负责切片存取与当前活跃切片索引，不承载切分/召回算法
 */
export class ContextSliceStore {
  private config: ContextSliceConfig;
  private slices = new Map<string, ContextSlice>();
  /** 每个 session 当前活跃切片 ID */
  private activeBySession = new Map<string, string>();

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
}
