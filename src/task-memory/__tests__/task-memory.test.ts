import assert from 'node:assert/strict';
import { TaskMemoryStore } from '../store/task-memory.store.js';
import { TaskMemoryService } from '../service/task-memory.service.js';
import { GradientMemoryStore } from '../../permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from '../../permanent-memory/service/gradient-memory.service.js';
import { DEFAULT_SKILL_CONFIG } from '../../permanent-memory/config/skill-memory.default.js';

function buildEnv(customConfig?: Record<string, unknown>) {
  const tStore = new TaskMemoryStore(customConfig as never);
  const tService = new TaskMemoryService(tStore);
  return { tStore, tService };
}

function testStartAndRecordStep(): void {
  const { tService, tStore } = buildEnv();
  const started = tService.startTask({ title: '部署服务' });
  assert.ok(started.task_id.startsWith('task_'));
  assert.equal(tStore.size(), 1);

  const r1 = tService.recordStep({
    task_id: started.task_id,
    step_type: 'input',
    content: '用户请求部署',
  });
  assert.ok(r1);
  assert.equal(r1!.step_count, 1);
  assert.equal(r1!.truncated, false);

  const r2 = tService.recordStep({
    task_id: started.task_id,
    step_type: 'action',
    content: '执行 npm run build',
  });
  assert.equal(r2!.step_count, 2);

  const ctx = tService.getTaskContext(started.task_id)!;
  assert.equal(ctx.steps.length, 2);
  assert.equal(ctx.steps[0]!.content, '用户请求部署');
  assert.equal(ctx.steps[1]!.step_type, 'action');
  console.log('✅ 任务记忆测试1通过：start + recordStep + getTaskContext');
}

function testStepLimitTruncation(): void {
  const { tService } = buildEnv({ max_steps_per_task: 3 });
  const { task_id } = tService.startTask({ title: '限制测试' });
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = tService.recordStep({
      task_id,
      step_type: 'observation',
      content: `步骤${i}`,
    });
    assert.ok(r);
    ids.push(r!.step_id);
  }
  const ctx = tService.getTaskContext(task_id)!;
  assert.equal(ctx.steps.length, 3, '步数上限裁剪后应为 3');
  assert.equal(ctx.steps[0]!.content, '步骤2', '保留最近 3 步（裁剪最早 2 步）');
  assert.equal(ctx.steps[2]!.content, '步骤4');
  console.log('✅ 任务记忆测试2通过：超步数上限裁剪最早步骤，保留最近');
}

function testEndTaskDestroysContext(): void {
  const { tService, tStore } = buildEnv();
  const { task_id } = tService.startTask({ title: '将被结束' });
  tService.recordStep({ task_id, content: '一步' });

  assert.equal(tService.endTask(task_id, 'completed'), true);
  assert.equal(tService.getTaskContext(task_id), null, '结束后上下文被销毁');
  assert.equal(tStore.size(), 0);
  assert.equal(tService.endTask(task_id, 'completed'), false, '重复结束返回 false');
  console.log('✅ 任务记忆测试3通过：endTask 销毁上下文，不保留历史');
}

function testTtlCleanup(): void {
  const { tService, tStore } = buildEnv({ task_ttl_ms: 1000 });
  const { task_id } = tService.startTask({ title: 'TTL 测试' });
  tService.recordStep({ task_id, content: '新任务' });
  const now = Date.now() + 5000;
  const res = tService.cleanup(now);
  assert.ok(res.removed_tasks >= 1, '超 TTL 的任务应被清理');
  assert.equal(tStore.size(), 0);
  console.log('✅ 任务记忆测试4通过：TTL 过期自动清理');
}

function testMaxActiveTasksEviction(): void {
  const { tService, tStore } = buildEnv({ max_active_tasks: 2 });
  const ids = [
    tService.startTask({ title: 'a' }).task_id,
    tService.startTask({ title: 'b' }).task_id,
    tService.startTask({ title: 'c' }).task_id,
  ];
  // 3 个任务，最多 2 个；最久未活跃（a）被移除
  assert.equal(tStore.size(), 2);
  assert.equal(tService.getTaskContext(ids[0]!), null, '最老的被移除');
  assert.ok(tService.getTaskContext(ids[1]!));
  assert.ok(tService.getTaskContext(ids[2]!));
  console.log('✅ 任务记忆测试5通过：活跃任务上限淘汰最久未活跃');
}

function testIsolationFromLongTermSkillMemory(): void {
  const tStore = new TaskMemoryStore();
  const tService = new TaskMemoryService(tStore);
  const sStore = new GradientMemoryStore(structuredClone(DEFAULT_SKILL_CONFIG));
  const gService = new GradientMemoryService(new GradientMemoryStore(), sStore);

  const { task_id } = tService.startTask({ title: '隔离测试' });
  tService.recordStep({
    task_id,
    step_type: 'action',
    content: '执行部署步骤 1：安装依赖',
  });

  // 任务记忆不进入长期技能记忆层
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 0, '过程记忆不应进入长期技能层');
  // 也不进入通用域
  assert.equal(gService.getUsage().total_count, 0);

  // 任务结束不影响技能记忆
  tService.endTask(task_id);
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 0);
  console.log('✅ 任务记忆测试6通过：与长期技能记忆/通用记忆完全隔离');
}

function testListActiveTasks(): void {
  const { tService } = buildEnv();
  const t1 = tService.startTask({ title: '任务A' });
  const t2 = tService.startTask({ title: '任务B' });
  tService.recordStep({ task_id: t1.task_id, content: '步骤 1' });
  tService.endTask(t2.task_id);

  const active = tService.listActiveTasks();
  assert.equal(active.length, 1);
  assert.equal(active[0]!.task_id, t1.task_id);
  assert.equal(active[0]!.step_count, 1);
  console.log('✅ 任务记忆测试7通过：listActiveTasks 只返回活跃任务与步数');
}

function runTaskMemoryTests(): void {
  testStartAndRecordStep();
  testStepLimitTruncation();
  testEndTaskDestroysContext();
  testTtlCleanup();
  testMaxActiveTasksEviction();
  testIsolationFromLongTermSkillMemory();
  testListActiveTasks();
  console.log('\n🎉 任务级过程记忆测试全部通过（7项）');
}

runTaskMemoryTests();
