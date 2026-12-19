export interface SaveTask {
  name: string;
  save: () => Promise<void>;
}

/**
 * 记忆持久化保存协调器
 * 写入后 debounce 合并保存；支持显式 flush；单个任务失败不影响其它任务
 */
export class MemorySaveCoordinator {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private saving = false;
  private disposed = false;
  private lastError: string | null = null;

  constructor(
    private readonly enabled: boolean,
    private readonly tasks: SaveTask[],
    private readonly delayMs = 1000
  ) {}

  schedule(): void {
    if (!this.enabled || this.disposed) return;
    this.pending = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushInternal();
    }, this.delayMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flushInternal();
  }

  private async flushInternal(): Promise<void> {
    if (!this.enabled || !this.pending || this.saving) return;
    this.saving = true;
    this.pending = false;
    this.lastError = null;
    try {
      for (const task of this.tasks) {
        try {
          await task.save();
        } catch (err) {
          const msg = (err as Error).message;
          this.lastError = `${task.name}: ${msg}`;
          console.error(`[gms] 保存 ${task.name} 失败:`, msg);
        }
      }
    } finally {
      this.saving = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  getLastError(): string | null {
    return this.lastError;
  }
}
