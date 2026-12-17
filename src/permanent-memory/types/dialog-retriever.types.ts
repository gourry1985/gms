// [2026-12-10 AI 新增] Day10 对话自动检索类型定义
export interface MemoryContextResult {
  /** 是否触发了检索 */
  triggered: boolean;
  /** 可直接注入系统提示的格式化文本 */
  formatted_text: string;
  /** 原始命中条数 */
  total: number;
  /** 原始结构化结果，供上层二次处理 */
  raw_items: any[];
}
