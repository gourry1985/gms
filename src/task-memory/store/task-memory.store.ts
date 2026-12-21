import type { TaskContext, TaskMemoryConfig } from '../types/task-memory.types.js';
import { DEFAULT_TASK_MEMORY_CONFIG } from '../config/task-memory.default.js';

/**
 * 任务级过程记忆内存存储
 * 不落盘；不参与梯度/永久/长期技能存储；进程退出即消失。
 */
export class TaskMemoryStore {
  private config: TaskMemoryConfig;
  private tasks = new Map<string, TaskContext>();

  constructor(customConfig?: Partial<TaskMemoryConfig>) {
    this.config = { ...DEFAULT_TASK_MEMORY_CONFIG, ...customConfig };
  }

  getConfig(): Readonly<TaskMemoryConfig> {
    return this.config;
  }

  getTask(taskId: string): TaskContext | null {
    return this.tasks.get(taskId) ?? null;
  }

  hasTask(taskId: string): boolean {
    return this.tasks.has(taskId);
  }

  saveTask(task: TaskContext): void {
    this.tasks.set(task.task_id, task);
  }

  removeTask(taskId: string): boolean {
    return this.tasks.delete(taskId);
  }

  getAllTasks(): TaskContext[] {
    return Array.from(this.tasks.values());
  }

  size(): number {
    return this.tasks.size;
  }

  clear(): void {
    this.tasks.clear();
  }
}
