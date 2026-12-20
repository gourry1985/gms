export interface LoadResult<T = unknown> {
  label: string;
  ok: boolean;
  value?: T;
  error?: string;
}

/**
 * 安全加载数据源：失败不抛错，记录并返回 ok=false
 * 调用方应根据 ok 决定该数据源是否允许后续自动保存
 */
export async function loadSafe<T>(label: string, fn: () => Promise<T>): Promise<LoadResult<T>> {
  try {
    const value = await fn();
    return { label, ok: true, value };
  } catch (err) {
    const error = (err as Error).message;
    console.warn(
      `[gms] 加载 ${label} 失败，该数据源降级为内存模式（本次不自动落盘，避免覆盖原文件）:`,
      error
    );
    return { label, ok: false, error };
  }
}
