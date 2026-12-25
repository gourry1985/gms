// 对话式自动写入专项测试
// 验证触发规则、排除规则、去重逻辑、批量写入四项核心能力
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DialogWriterService } from '../service/dialog-writer.service.js';

/** 测试辅助：初始化测试环境 */
function buildTestEnv() {
  const store = new GradientMemoryStore();
  const gradientService = new GradientMemoryService(store);
  const writer = new DialogWriterService(gradientService);
  return { store, gradientService, writer };
}

// 测试1：正向事实类对话正常触发写入
function testFactTriggerWrite() {
  const { writer } = buildTestEnv();
  const result = writer.writeSingle({
    content: '我是产品经理，住在上海',
    role: 'user',
  });

  assert.equal(result.success, true);
  assert.ok(result.memory_id !== undefined);

  console.log('✅ 写入测试1通过：事实陈述类对话正常触发写入');
}

// 测试2：正向事件类对话正常触发写入
function testEventTriggerWrite() {
  const { writer } = buildTestEnv();
  const result = writer.writeSingle({
    content: '下周三开项目评审会',
    role: 'user',
  });

  assert.equal(result.success, true);

  console.log('✅ 写入测试2通过：事件计划类对话正常触发写入');
}

// 测试3：纯问候闲聊被正确过滤，不写入
function testGreetingFiltered() {
  const { writer } = buildTestEnv();
  const result = writer.writeSingle({
    content: '你好呀',
    role: 'user',
  });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'exclude_filtered');

  console.log('✅ 写入测试3通过：纯问候闲聊被正确过滤');
}

// 测试4：纯情绪吐槽被正确过滤，不写入
function testEmotionFiltered() {
  const { writer } = buildTestEnv();
  const result = writer.writeSingle({
    content: '今天好累啊',
    role: 'user',
  });

  // W18：默认 trigger_mode='score'——'今天好累啊' 不以情绪词开头（exclude 只按相等/开头匹配），
  // 未命中触发词不再硬过滤，而是低权重写入；exclude 硬拦样例见 nollm-retrieval.test.ts
  assert.equal(result.success, true);
  console.log('✅ 写入测试4通过：未命中触发词的普通吐槽按 score 模式写入（低权重）');
}

// 测试5：相同内容24小时内自动去重，不重复写入
function testDuplicateBlocked() {
  const { writer } = buildTestEnv();
  const content = '我喜欢喝咖啡';

  // 第一次写入成功
  const r1 = writer.writeSingle({ content, role: 'user' });
  assert.equal(r1.success, true);

  // 第二次相同内容写入失败
  const r2 = writer.writeSingle({ content, role: 'user' });
  assert.equal(r2.success, false);
  assert.equal(r2.reason, 'duplicate');

  console.log('✅ 写入测试5通过：重复内容自动去重，不重复写入');
}

// 测试6：批量对话写入，自动统计结果
function testBatchWrite() {
  const { writer } = buildTestEnv();
  const turns = [
    { content: '我叫张三', role: 'user' as const }, // 触发写入
    { content: '早上好', role: 'user' as const }, // 被过滤
    { content: '下周去北京出差', role: 'user' as const }, // 触发写入
    { content: '嗯', role: 'user' as const }, // 被过滤
  ];

  const result = writer.writeBatch(turns);
  assert.equal(result.total, 4);
  assert.equal(result.success_count, 2);
  assert.equal(result.fail_count, 2);

  console.log('✅ 写入测试6通过：批量写入正常，统计结果准确');
}

// 执行所有写入测试
function runDialogWriterTests() {
  testFactTriggerWrite();
  testEventTriggerWrite();
  testGreetingFiltered();
  testEmotionFiltered();
  testDuplicateBlocked();
  testBatchWrite();

  console.log('\n🎉 对话式自动写入测试全部通过（6项）');
}

runDialogWriterTests();

// 终端执行
// npx tsx src/permanent-memory/__tests__/dialog-writer.test.ts
