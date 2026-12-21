// 任务级过程记忆：临时工作台类型
// 纯内存、按 task_id 维度、不落盘、不进长期技能记忆层

export type TaskStepType = 'input' | 'observation' | 'thought' | 'action' | 'result';

export interface TaskStep {
  step_id: string;
  step_type: TaskStepType;
  content: string;
  timestamp: number;
  metadata?: Record<string, unknown>;
}

export type TaskStatus = 'active' | 'completed' | 'cancelled';

export interface TaskContext {
  task_id: string;
  title: string;
  description?: string;
  steps: TaskStep[];
  status: TaskStatus;
  create_time: number;
  last_active_time: number;
  end_time?: number;
}

export interface TaskMemoryConfig {
  /** 同时活跃任务上限，超限时按最久未活跃关闭 */
  max_active_tasks: number;
  /** 单任务步数上限，超限时裁剪最早步 */
  max_steps_per_task: number;
  /** 任务 TTL：超过后自动清理（毫秒） */
  task_ttl_ms: number;
}

export interface StartTaskResult {
  task_id: string;
  title: string;
  create_time: number;
}

export interface RecordStepResult {
  task_id: string;
  step_id: string;
  step_count: number;
  truncated: boolean;
}

export interface TaskCleanupResult {
  removed_tasks: number;
  remaining_tasks: number;
}
