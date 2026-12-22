// 对话式记忆修正专项测试
// 验证意图识别、三类操作生效、对话式一键处理
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemoryCorrectionService } from '../service/memory-correction.service.js';
import type { UnifiedMemoryItem } from '../types/memory-scheduler.types.js';

/** 测试辅助：快速初始化测试环境 */
function buildTestEnv() {
  const store = new GradientMemoryStore();
  const gradientService = new GradientMemoryService(store);
  const correctionService = new MemoryCorrectionService(gradientService);
  return { store, gradientService, correctionService };
}

// 测试1：修正意图识别准确，可提取新内容
function testRecognizeCorrectIntent() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('不对，应该是下周三交付');

  assert.equal(result.intent, 'correct');
  assert.ok(result.new_content?.includes('下周三交付'), '应提取到修正后的新内容');
  // 只验证匹配到了关键词，不强制具体是哪一个
  assert.ok(result.matched_keyword !== undefined);

  console.log('✅ 修正测试1通过：修正意图识别准确');
}

// 测试2：加固意图识别准确
function testRecognizeBoostIntent() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('对就是这个，记牢一点');

  assert.equal(result.intent, 'boost');
  // 只验证匹配到了关键词，不强制具体是哪一个
  assert.ok(result.matched_keyword !== undefined);

  console.log('✅ 修正测试2通过：加固意图识别准确');
}

// 测试3：遗忘意图识别准确
function testRecognizeForgetIntent() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('请忘记这段记忆');

  assert.equal(result.intent, 'forget');
  assert.equal(result.matched_keyword, '请忘记这段记忆');

  console.log('✅ 修正测试3通过：遗忘意图识别准确');
}

// 测试4：正常对话不触发任何操作意图
function testNormalDialogNoIntent() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('今天天气不错');

  assert.equal(result.intent, 'none');

  console.log('✅ 修正测试4通过：正常对话不误判意图');
}

// 测试5：修正操作生效：内容更新，权重按公式重置为初始值
function testCorrectMemoryAction() {
  const { gradientService, correctionService } = buildTestEnv();
  const memoryId = gradientService.addMemory({
    content: '原记忆内容：项目下周五交付',
    role: 'user',
    entity_tags: ['项目'],
    weight: 50, // 手动指定50，仅用于测试新增
  });

  const result = correctionService.correctMemory(memoryId, '修正后内容：项目下周三交付');
  assert.equal(result.success, true);
  assert.equal(result.action, 'correct');
  assert.ok(result.reply.length > 0);

  // 验证内容已更新
  const updated = gradientService.getMemoryById(memoryId)!;
  assert.equal(updated.content, '修正后内容：项目下周三交付');
  // 验证权重按标准公式重置为初始值（用户主动陈述：基础分+主动加分=70）
  assert.equal(updated.weight, 70, '修正后权重按标准公式重置为初始值');

  console.log('✅ 修正测试5通过：记忆修正操作生效，内容与权重同步更新');
}

// 测试6：加固操作生效：权重+10
function testBoostMemoryAction() {
  const { gradientService, correctionService } = buildTestEnv();
  const memoryId = gradientService.addMemory({
    content: '测试加固记忆',
    role: 'user',
    entity_tags: ['测试'],
    weight: 50,
  });

  const result = correctionService.boostMemory(memoryId);
  assert.equal(result.success, true);
  assert.equal(result.action, 'boost');

  const boosted = gradientService.getMemoryById(memoryId)!;
  assert.equal(boosted.weight, 60, '权重50+10=60');

  console.log('✅ 修正测试6通过：记忆加固操作生效，权重提升');
}

// 测试7：遗忘操作生效：权重降至极低，等效于遗忘
function testForgetMemoryAction() {
  const { gradientService, correctionService } = buildTestEnv();
  const memoryId = gradientService.addMemory({
    content: '要被遗忘的记忆',
    role: 'user',
    entity_tags: ['测试'],
    weight: 50,
  });

  const result = correctionService.forgetMemory(memoryId);
  assert.equal(result.success, true);
  assert.equal(result.action, 'forget');

  const forgotten = gradientService.getMemoryById(memoryId)!;
  assert.equal(forgotten.weight, 5, '遗忘后权重降至5分');

  console.log('✅ 修正测试7通过：记忆遗忘操作生效，权重降至极低');
}

// 测试8：对话式一键处理：自动识别意图并执行
function testFullConversationHandle() {
  const { gradientService, correctionService } = buildTestEnv();
  const memoryId = gradientService.addMemory({
    content: '原记忆内容',
    role: 'user',
    entity_tags: ['测试'],
    weight: 50,
  });

  // 显式指定类型，source 字段严格匹配 MemorySource 枚举
  const targetItem: UnifiedMemoryItem = {
    item_id: memoryId,
    content: '原记忆内容',
    source: 'l1',
    fidelity_level: 'medium_high',
    entity_tags: ['测试'],
    weight: 50,
    original_pointer: memoryId,
  };

  // 传入修正指令，自动识别并执行
  const result = correctionService.handleConversation('不对，应该是新的内容', targetItem);
  assert.equal(result.success, true);
  assert.equal(result.action, 'correct');
  assert.ok(result.reply.length > 0);

  console.log('✅ 修正测试8通过：对话式一键处理正常，意图识别+执行+话术完整');
}

// ===== 新增 GT2：混合意图 —— 固化 S-7 优先级 correct > forget > boost =====

// 测试9：correct 与 forget 混合 —— correct 优先
function testMixedIntentCorrectBeatsForget() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('不对，请忘记这段记忆');

  assert.equal(result.intent, 'correct', 'correct 优先级高于 forget');
  assert.equal(result.matched_keyword, '不对');
  assert.equal(result.new_content, '请忘记这段记忆', '去掉「不对」后剩余作为修正内容');

  console.log('✅ 修正测试9通过：correct 与 forget 混合时 correct 优先（固化 S-7）');
}

// 测试10：forget 与 boost 混合 —— forget 优先
function testMixedIntentForgetBeatsBoost() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('请忘记这段记忆，对就是');

  assert.equal(result.intent, 'forget', 'forget 优先级高于 boost');
  assert.equal(result.matched_keyword, '请忘记这段记忆');

  console.log('✅ 修正测试10通过：forget 与 boost 混合时 forget 优先（固化 S-7）');
}

// 测试11：correct 与 boost 混合 —— correct 优先
function testMixedIntentCorrectBeatsBoost() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('不对，记下来');

  assert.equal(result.intent, 'correct', 'correct 优先级高于 boost');
  assert.equal(result.matched_keyword, '不对');
  assert.equal(result.new_content, '记下来', '去掉「不对」后剩余作为修正内容');

  console.log('✅ 修正测试11通过：correct 与 boost 混合时 correct 优先（固化 S-7）');
}

// 测试12：correct 关键词位置不影响优先级 —— 即使 boost 词在前
function testPriorityIndependentOfKeywordPosition() {
  const { correctionService } = buildTestEnv();
  const result = correctionService.recognizeIntent('对就是，不对');

  assert.equal(result.intent, 'correct', 'correct 优先与关键词位置无关');
  assert.equal(result.matched_keyword, '不对', '命中关键词为 correct 类第一个匹配项');
  // 去掉「不对」后剩下「对就是，」，再清理尾部/前导标点视当前实现；此处只断言非空
  assert.ok(
    typeof result.new_content === 'string' && result.new_content.length > 0,
    'new_content 应保留剩余内容'
  );

  console.log('✅ 修正测试12通过：优先级与关键词出现位置无关（固化 S-7）');
}

// 执行所有修正测试
function runCorrectionTests() {
  testRecognizeCorrectIntent();
  testRecognizeBoostIntent();
  testRecognizeForgetIntent();
  testNormalDialogNoIntent();
  testCorrectMemoryAction();
  testBoostMemoryAction();
  testForgetMemoryAction();
  testFullConversationHandle();
  testMixedIntentCorrectBeatsForget();
  testMixedIntentForgetBeatsBoost();
  testMixedIntentCorrectBeatsBoost();
  testPriorityIndependentOfKeywordPosition();

  console.log('\n🎉 对话式记忆修正测试全部通过（12项）');
}

runCorrectionTests();

// 终端执行
// npx tsx src/permanent-memory/__tests__/memory-correction.test.ts
