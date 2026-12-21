import type { TaskMemoryConfig } from '../types/task-memory.types.js';

/**
 * 任务级过程记忆默认配置
 * 纯内存、临时工作台语义；参数保守，避免异常调用导致内存膨胀。
 */
export const DEFAULT_TASK_MEMORY_CONFIG: TaskMemoryConfig = {
  max_active_tasks: 50,
  max_steps_per_task: 200,
  task_ttl_ms: 30 * 60 * 1000, // 30 分钟
};
