// 任务级过程记忆示例：start → step → get → end → list
// 纯内存运行，不落盘，不进入长期技能记忆
// 运行方式：npx tsx examples/task-memory-demo.ts
import {
  TaskMemoryStore,
  TaskMemoryService,
  GradientMemoryStore,
  GradientMemoryService,
  DEFAULT_SKILL_CONFIG,
} from '../src/index.js';

function main() {
  const taskService = new TaskMemoryService(new TaskMemoryStore());

  // 1. 新建任务
  const { task_id } = taskService.startTask({
    title: '部署服务',
    description: '演示任务级过程记忆与长期记忆隔离',
  });
  console.log('1) 新建任务:', task_id);

  // 2. 记录过程步骤
  taskService.recordStep({
    task_id,
    step_type: 'input',
    content: '用户请求部署服务',
  });
  taskService.recordStep({
    task_id,
    step_type: 'thought',
    content: '先安装依赖，再执行构建',
  });
  const stepRes = taskService.recordStep({
    task_id,
    step_type: 'action',
    content: '执行 npm run build',
  });
  console.log('2) 已记录步骤数:', stepRes?.step_count);

  // 3. 查看任务上下文
  const ctx = taskService.getTaskContext(task_id);
  console.log('3) 任务上下文步骤数:', ctx?.steps.length);
  for (const s of ctx?.steps ?? []) {
    console.log(`   - [${s.step_type}] ${s.content}`);
  }

  // 4. 与长期技能记忆隔离验证
  const gStore = new GradientMemoryStore();
  const sStore = new GradientMemoryStore(structuredClone(DEFAULT_SKILL_CONFIG));
  const gService = new GradientMemoryService(gStore, sStore);
  console.log(
    '4) 长期技能记忆条数（应为 0）:',
    gService.getSkillService()?.getLayerList('sl1').length ?? 0
  );

  // 5. 结束任务：上下文销毁
  const ended = taskService.endTask(task_id, 'completed');
  console.log('5) 结束任务:', ended, '，上下文:', taskService.getTaskContext(task_id));

  // 6. 列出活跃任务
  const active = taskService.listActiveTasks();
  console.log('6) 当前活跃任务数:', active.length);
}

main();
