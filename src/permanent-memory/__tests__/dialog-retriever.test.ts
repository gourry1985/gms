// [2026-12-10 AI 新增] Day10 对话自动检索专项测试
// 验证触发规则、结果格式化、空结果兜底三项核心能力
import assert from 'node:assert/strict';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../service/confidence-adapter.service.js';
import { DialogRetrieverService } from '../service/dialog-retriever.service.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';

/** 测试辅助：初始化全链路测试环境 */
function buildTestEnv() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 10, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);
  const confidenceAdapter = new ConfidenceAdapterService(gradientService);
  const retriever = new DialogRetrieverService(gradientService, scheduler, confidenceAdapter);

  // 预置一条测试记忆
  gradientService.addMemory({
    content: '项目A下周三交付',
    role: 'user',
    entity_tags: ['项目A', '交付'],
    source_dialog_id: 'd1',
    weight: 50,
  });

  return { gradientService, retriever };
}

// 测试1：提问类语句正常触发检索
function testQuestionTrigger() {
  const { retriever } = buildTestEnv();
  const result = retriever.getContext('项目A什么时候交付？');

  assert.equal(result.triggered, true);
  assert.ok(result.total > 0);
  assert.ok(result.formatted_text.includes('【记忆参考】'));
  assert.ok(result.formatted_text.includes('项目A'));

  console.log('✅ 检索测试1通过：提问类语句正常触发检索');
}

// 测试2：回溯类语句正常触发检索
function testRecallTrigger() {
  const { retriever } = buildTestEnv();
  const result = retriever.getContext('还记得之前聊的项目A吗');

  assert.equal(result.triggered, true);
  assert.ok(result.total > 0);

  console.log('✅ 检索测试2通过：话题回溯类语句正常触发检索');
}

// 测试3：纯问候闲聊不触发检索
function testGreetingNotTrigger() {
  const { retriever } = buildTestEnv();
  const result = retriever.getContext('你好呀');

  assert.equal(result.triggered, false);
  assert.equal(result.total, 0);
  assert.equal(result.formatted_text, '');

  console.log('✅ 检索测试3通过：纯问候闲聊不触发检索');
}

// 测试4：纯陈述表达不触发检索
function testStatementNotTrigger() {
  const { retriever } = buildTestEnv();
  const result = retriever.getContext('我觉得项目A进度还可以');

  assert.equal(result.triggered, false);

  console.log('✅ 检索测试4通过：纯陈述表达不触发检索');
}

// 测试5：无匹配结果时返回兜底规则，禁止编造
function testNoResultFallback() {
  const { retriever } = buildTestEnv();
  const result = retriever.getContext('项目B什么时候启动？');

  assert.equal(result.triggered, true);
  assert.equal(result.total, 0);
  assert.ok(result.formatted_text.includes('未检索到相关记忆'));
  assert.ok(result.formatted_text.includes('禁止编造'));

  console.log('✅ 检索测试5通过：无匹配结果返回兜底约束，禁止编造');
}

// 测试6：格式化结果包含置信度标注与使用规则
function testFormatWithConfidence() {
  const { retriever } = buildTestEnv();
  const result = retriever.getContext('项目A交付时间是什么时候？');

  assert.ok(result.formatted_text.includes('[中高置信]'));
  assert.ok(result.formatted_text.includes('记忆内容使用规则'));

  console.log('✅ 检索测试6通过：格式化结果带置信度标注与使用规则');
}

// 执行所有检索测试
function runDialogRetrieverTests() {
  testQuestionTrigger();
  testRecallTrigger();
  testGreetingNotTrigger();
  testStatementNotTrigger();
  testNoResultFallback();
  testFormatWithConfidence();

  console.log('\n🎉 对话自动检索测试全部通过（6项）');
}

runDialogRetrieverTests();

// 终端执行
// npx tsx src/permanent-memory/__tests__/dialog-retriever.test.ts