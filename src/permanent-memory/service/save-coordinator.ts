export interface SaveTask {
  name: string;
  save: () => Promise<void>;
}

/**
 * 记忆持久化保存协调器
 * 写入后 debounce 合并保存；支持显式 flush；单个任务失败不影响其它任务
 *
 * 并发语义：
 * - 保存进行中再次 schedule：pending 置 true，当前保存结束后自动补存一次
 * - 保存进行中 flush：等待当前保存完成，并确保 pending 落盘
 * - 多次 schedule 合并为一次保存
 * - disabled / disposed 后 schedule no-op；flush 只等待已有队列
 */
export class MemorySaveCoordinator {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private disposed = false;
  private lastError: string | null = null;
  /** 串行保存队列，保证同一时刻只有一个保存任务在跑 */
  private queue: Promise<void> = Promise.resolve();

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
      this.enqueueSave();
    }, this.delayMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.enabled || this.disposed) {
      await this.queue;
      return;
    }
    this.enqueueSave();
    await this.queue;
  }

  private enqueueSave(): void {
    this.queue = this.queue
      .then(() => this.saveIfPending())
      .catch((err) => {
        // saveIfPending 内部已隔离单任务错误；这里只防队列卡死
        console.error('[gms] 保存队列异常:', (err as Error).message);
      });
  }

  private async saveIfPending(): Promise<void> {
    if (!this.enabled || this.disposed) return;
    if (!this.pending) return;

    this.pending = false;
    this.lastError = null;

    for (const task of this.tasks) {
      try {
        await task.save();
      } catch (err) {
        const msg = (err as Error).message;
        this.lastError = `${task.name}: ${msg}`;
        console.error(`[gms] 保存 ${task.name} 失败:`, msg);
      }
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
