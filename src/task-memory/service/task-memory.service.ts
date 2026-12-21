import type {
  TaskContext,
  TaskMemoryConfig,
  TaskStep,
  TaskStepType,
  StartTaskResult,
  RecordStepResult,
  TaskCleanupResult,
} from '../types/task-memory.types.js';
import { TaskMemoryStore } from '../store/task-memory.store.js';

const VALID_STEP_TYPES: TaskStepType[] = ['input', 'observation', 'thought', 'action', 'result'];

/**
 * 任务级过程记忆服务
 * - startTask / recordStep / getTaskContext / endTask / listActiveTasks / cleanup
 * - 任务结束（completed / cancelled）后销毁上下文，不落盘
 * - 与长期技能记忆完全隔离：不写入 GradientMemoryStore
 */
export class TaskMemoryService {
  private store: TaskMemoryStore;

  constructor(store: TaskMemoryStore) {
    this.store = store;
  }

  getConfig(): Readonly<TaskMemoryConfig> {
    return this.store.getConfig();
  }

  private newTaskId(): string {
    return `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  private newStepId(): string {
    return `step_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  /**
   * 开启任务：新建临时上下文
   * 若传入的 task_id 已存在则直接返回已有任务（幂等）
   */
  startTask(params: { task_id?: string; title: string; description?: string }): StartTaskResult {
    const now = Date.now();
    if (params.task_id) {
      const existing = this.store.getTask(params.task_id);
      if (existing && existing.status === 'active') {
        return {
          task_id: existing.task_id,
          title: existing.title,
          create_time: existing.create_time,
        };
      }
    }

    const taskId = params.task_id || this.newTaskId();
    const task: TaskContext = {
      task_id: taskId,
      title: params.title,
      steps: [],
      status: 'active',
      create_time: now,
      last_active_time: now,
    };
    if (params.description !== undefined) task.description = params.description;

    this.store.saveTask(task);
    this.enforceActiveLimit();
    return { task_id: taskId, title: task.title, create_time: task.create_time };
  }

  /**
   * 记录一步过程
   * 超单任务步数上限时裁剪最早的步骤（保留最近 max_steps_per_task 条）
   */
  recordStep(params: {
    task_id: string;
    step_type?: TaskStepType;
    content: string;
    metadata?: Record<string, unknown>;
  }): RecordStepResult | null {
    const task = this.store.getTask(params.task_id);
    if (!task || task.status !== 'active') return null;

    const now = Date.now();
    const stepType: TaskStepType =
      params.step_type && VALID_STEP_TYPES.includes(params.step_type)
        ? params.step_type
        : 'observation';

    const step: TaskStep = {
      step_id: this.newStepId(),
      step_type: stepType,
      content: params.content,
      timestamp: now,
    };
    if (params.metadata !== undefined) step.metadata = params.metadata;

    task.steps.push(step);
    task.last_active_time = now;

    const max = this.store.getConfig().max_steps_per_task;
    let truncated = false;
    if (task.steps.length > max) {
      const overflow = task.steps.length - max;
      task.steps.splice(0, overflow);
      truncated = true;
    }

    this.store.saveTask(task);
    return {
      task_id: task.task_id,
      step_id: step.step_id,
      step_count: task.steps.length,
      truncated,
    };
  }

  /**
   * 获取任务上下文（只读副本）
   */
  getTaskContext(taskId: string): TaskContext | null {
    const task = this.store.getTask(taskId);
    if (!task) return null;
    return structuredClone(task);
  }

  /**
   * 结束任务：标记状态并销毁上下文（不保留历史）
   * 返回 false 表示任务不存在或已结束
   */
  endTask(taskId: string, status: 'completed' | 'cancelled' = 'completed'): boolean {
    const task = this.store.getTask(taskId);
    if (!task) return false;
    if (task.status !== 'active') return false;
    task.status = status;
    task.end_time = Date.now();
    // 结束即销毁（规划书「任务结束销毁」语义）
    this.store.removeTask(taskId);
    return true;
  }

  /** 列出当前活跃任务（只读摘要） */
  listActiveTasks(): Array<
    Pick<TaskContext, 'task_id' | 'title' | 'create_time' | 'last_active_time'> & {
      step_count: number;
    }
  > {
    return this.store
      .getAllTasks()
      .filter((t) => t.status === 'active')
      .map((t) => ({
        task_id: t.task_id,
        title: t.title,
        create_time: t.create_time,
        last_active_time: t.last_active_time,
        step_count: t.steps.length,
      }));
  }

  /**
   * 清理：TTL 过期移除 + 活跃任务超限关闭最久未活跃
   * 返回移除/关闭数量
   */
  cleanup(now = Date.now()): TaskCleanupResult {
    const config = this.store.getConfig();
    let removed = 0;

    for (const task of [...this.store.getAllTasks()]) {
      if (now - task.last_active_time > config.task_ttl_ms) {
        if (this.store.removeTask(task.task_id)) removed++;
      }
    }

    this.enforceActiveLimit();
    return {
      removed_tasks: removed,
      remaining_tasks: this.store.size(),
    };
  }

  private enforceActiveLimit(): void {
    const max = this.store.getConfig().max_active_tasks;
    const active = this.store
      .getAllTasks()
      .filter((t) => t.status === 'active')
      .sort((a, b) => a.last_active_time - b.last_active_time);
    if (active.length <= max) return;
    const overflow = active.length - max;
    for (const task of active.slice(0, overflow)) {
      this.store.removeTask(task.task_id);
    }
  }
}
