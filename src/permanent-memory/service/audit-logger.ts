/**
 * 记忆变更审计日志器
 * 受配置 audit_log.enable 控制，默认关闭；
 * 开启时以结构化 JSON 输出到 console.debug，不写入记忆数据本体。
 */
export class MemoryAuditLogger {
  constructor(private readonly isEnabled: () => boolean) {}

  log(action: string, memoryId: string, detail?: unknown): void {
    if (!this.isEnabled()) return;

    let serialized = '';
    if (detail !== undefined) {
      try {
        serialized = JSON.stringify(detail);
      } catch {
        serialized = String(detail);
      }
    }

    console.debug(`[GradientMemory][Audit] ${action} ${memoryId}`, serialized);
  }
}
