// 置信度适配层专项测试
// 验证分级适配、空结果话术、合规校验三项核心能力
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { ConfidenceAdapterService } from '../service/confidence-adapter.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import type { UnifiedMemoryItem, UnifiedSearchResult } from '../types/memory-scheduler.types.js';

/** 测试辅助：快速构造指定保真等级的记忆条目 */
function buildTestItem(
  fidelity: 'high' | 'medium_high' | 'medium',
  content: string
): UnifiedMemoryItem {
  return {
    item_id: `test_${Date.now()}`,
    content,
    source: fidelity === 'high' ? 'permanent' : fidelity === 'medium_high' ? 'l1' : 'l2',
    fidelity_level: fidelity,
    entity_tags: ['测试'],
    weight: 50,
    original_pointer: 'test_pointer',
  };
}

function buildTestEnv() {
  const store = new GradientMemoryStore();
  const gradientService = new GradientMemoryService(store);
  const adapter = new ConfidenceAdapterService(gradientService);
  return { store, gradientService, adapter };
}

// 测试1：高置信（永久记忆）适配，不加限定前缀，原文输出
function testHighConfidenceAdapt() {
  const { adapter } = buildTestEnv();
  const item = buildTestItem('high', '张三是产品经理');

  const result = adapter.adaptResult({
    total: 1,
    items: [item],
    breakdown: { permanent: 1, l1: 0, l2: 0 },
  });

  assert.equal(result.total, 1);
  assert.equal(result.items[0]!.confidence_level, 'high');
  // 高置信不加前缀，内容和原文一致
  assert.equal(result.items[0]!.content_with_confidence, '张三是产品经理');

  console.log('✅ 置信度测试1通过：高置信记忆无额外前缀，原文输出');
}

// 测试2：中置信（L2记忆）适配，自动追加限定词前缀
function testMediumConfidenceAdapt() {
  const { adapter } = buildTestEnv();
  const item = buildTestItem('medium', '上周聊过项目排期');

  const result = adapter.adaptResult({
    total: 1,
    items: [item],
    breakdown: { permanent: 0, l1: 0, l2: 1 },
  });

  assert.equal(result.items[0]!.confidence_level, 'medium');
  // 中置信必须带限定前缀
  assert.ok(result.items[0]!.content_with_confidence.startsWith('我记得，'));
  assert.ok(result.items[0]!.content_with_confidence.includes('上周聊过项目排期'));

  console.log('✅ 置信度测试2通过：中置信记忆自动追加限定前缀');
}

// 测试3：中高置信（L1记忆）适配，无强制前缀，正常输出
function testMediumHighConfidenceAdapt() {
  const { adapter } = buildTestEnv();
  const item = buildTestItem('medium_high', '昨天说要延期交付');

  const result = adapter.adaptResult({
    total: 1,
    items: [item],
    breakdown: { permanent: 0, l1: 1, l2: 0 },
  });

  assert.equal(result.items[0]!.confidence_level, 'medium_high');
  assert.equal(result.items[0]!.content_with_confidence, '昨天说要延期交付');

  console.log('✅ 置信度测试3通过：中高置信记忆无强制前缀');
}

// 测试4：无匹配结果时，返回标准记不清话术与使用规则
function testNoResultAdapt() {
  const { adapter } = buildTestEnv();

  const result = adapter.adaptResult({
    total: 0,
    items: [],
    breakdown: { permanent: 0, l1: 0, l2: 0 },
  });

  assert.equal(result.total, 0);
  // 匹配实际话术：包含「记不太清」或「没什么印象」均视为合规
  assert.ok(
    result.no_result_reply.includes('记不太清') || result.no_result_reply.includes('印象'),
    '无结果场景应返回承认记不清的标准话术'
  );
  assert.ok(result.usage_guideline.length > 0, '必须附带大模型使用规则');
  assert.ok(result.usage_guideline.includes('记忆内容使用规则'));

  console.log('✅ 置信度测试4通过：无结果场景返回标准话术与使用规则');
}

// 测试5：合规校验 - 正向合规内容正常通过
function testValidatePass() {
  const { adapter } = buildTestEnv();

  const validMedium = '我记得，之前聊过这件事';
  const res1 = adapter.validate(validMedium, 'medium');
  assert.equal(res1.valid, true);

  const validNone = '这件事我记不太清了';
  const res2 = adapter.validate(validNone, 'none');
  assert.equal(res2.valid, true);

  console.log('✅ 置信度测试5通过：合规内容校验正常通过');
}

// 测试6：合规校验 - 反向违规内容准确拦截
function testValidateFail() {
  const { adapter } = buildTestEnv();

  // 中置信不带任何限定前缀，应判定违规
  const invalidMedium = '这件事上周已经定好了';
  const res1 = adapter.validate(invalidMedium, 'medium');
  assert.equal(res1.valid, false);
  assert.equal(res1.reason, '中置信输出缺少限定词前缀');

  // 无结果场景不承认记不清，应判定违规
  const invalidNone = '这件事是这样的';
  const res2 = adapter.validate(invalidNone, 'none');
  assert.equal(res2.valid, false);
  assert.equal(res2.reason, '无匹配场景未承认记不清');

  console.log('✅ 置信度测试6通过：违规内容可被准确拦截');
}

// 测试7：空 medium_prefixes 回退安全值，不拼出 undefined
function testMediumConfidenceEmptyPrefixesFallback() {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.confidence.medium_prefixes = [];
  const store = new GradientMemoryStore(cfg);
  const gradientService = new GradientMemoryService(store);
  const adapter = new ConfidenceAdapterService(gradientService);

  const item = buildTestItem('medium', '上周聊过项目排期');
  const result = adapter.adaptResult({
    total: 1,
    items: [item],
    breakdown: { permanent: 0, l1: 0, l2: 1 },
  });

  const text = result.items[0]!.content_with_confidence;
  assert.equal(result.items[0]!.confidence_level, 'medium');
  assert.equal(text.includes('undefined'), false, '空 prefixes 时不应拼出 undefined');
  assert.ok(text.startsWith('我记得，'), '空 prefixes 时回退安全值「我记得」');
  assert.ok(text.includes('上周聊过项目排期'));

  console.log('✅ 置信度测试7通过：空 medium_prefixes 回退安全值，不出现 undefined');
}

// 执行所有置信度测试
function runConfidenceTests() {
  testHighConfidenceAdapt();
  testMediumConfidenceAdapt();
  testMediumHighConfidenceAdapt();
  testNoResultAdapt();
  testValidatePass();
  testValidateFail();
  testMediumConfidenceEmptyPrefixesFallback();

  console.log('\n🎉 置信度适配层测试全部通过（7项）');
}

runConfidenceTests();

// 终端执行
// npx tsx src/permanent-memory/__tests__/confidence-adapter.test.ts
