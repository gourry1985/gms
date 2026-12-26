/**
 * 查询扩展示范 C（双路召回合并）测试：
 * - 有 LLM features 时：切词 features 与 LLM features 各检索一次，按 memory_id 取较高 score 合并去重
 * - 单一 token 路不命中、仅 LLM 路命中的条目，双路后能召回
 * - 两路都命中时只返回一条（去重）
 * - DialogRetrieverService.getContext 在传 features 时走双路
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { DialogRetrieverService } from '../service/dialog-retriever.service.js';
import { ConfidenceAdapterService } from '../service/confidence-adapter.service.js';
import { tokenizeQuery } from '../service/query-tokenizer.js';
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';

function buildEnv() {
  const gStore = new GradientMemoryStore();
  const cfg = gStore.getConfig();
  cfg.migration.enable_auto_trigger = false;
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(new PermanentMemoryStore());
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);
  return { gStore, gService, scheduler, retriever };
}

function tokenFeatures(input: string): MatchQueryFeatures {
  return {
    raw_keyword: input,
    core_keywords: tokenizeQuery(input),
    synonyms: [],
    related_entities: [],
  };
}

function testLlmOnlyHitRecoveredByDual(): void {
  const { gService, scheduler } = buildEnv();
  const id = gService.addMemory({ content: '我对海鲜过敏，不能吃虾', role: 'user', weight: 70 });
  const input = '忌口有什么';
  const token = tokenFeatures(input);
  const llm: MatchQueryFeatures = {
    raw_keyword: input,
    core_keywords: ['海鲜过敏'],
    synonyms: ['海鲜忌口'],
    related_entities: ['虾'],
  };
  const tokenOnly = scheduler.search(input, 5, token);
  assert.equal(tokenOnly.total, 0, '仅切词路不应命中（原问题与内容无字面交集）');
  const dual = scheduler.search(input, 5, token, llm);
  assert.ok(
    dual.items.some((i) => i.item_id === id),
    '双路时 LLM features 独立成路，可召回到海鲜过敏条目'
  );
  console.log('✅ 方案 C 测试1通过：仅 LLM 路命中的条目被双路召回');
}

function testDualDedupAndLimit(): void {
  const { gService, scheduler } = buildEnv();
  const id = gService.addMemory({ content: '我对海鲜过敏，不能吃虾', role: 'user', weight: 70 });
  const input = '海鲜过敏';
  const token = tokenFeatures(input);
  const llm: MatchQueryFeatures = {
    raw_keyword: input,
    core_keywords: ['海鲜过敏'],
    synonyms: ['海鲜忌口'],
    related_entities: ['虾'],
  };
  const tokenOnly = scheduler.search(input, 5, token);
  assert.ok(
    tokenOnly.items.some((i) => i.item_id === id),
    '切词路命中'
  );
  const dual = scheduler.search(input, 5, token, llm);
  const ids = dual.items.filter((i) => i.item_id === id);
  assert.equal(ids.length, 1, '两路都命中时按 memory_id 去重，只出现一条');
  assert.equal(dual.total, dual.items.length);
  const limited = scheduler.search(input, 1, token, llm);
  assert.equal(limited.total, 1, 'TopN 上限在双路合并后仍生效');
  console.log('✅ 方案 C 测试2通过：两路命中同一条时去重；TopN 仍生效');
}

function testDualIncludesBothRoutes(): void {
  const { gService, scheduler } = buildEnv();
  const tokenHit = gService.addMemory({ content: '我的预算是25万', role: 'user', weight: 70 });
  // 用已结构化 tag 模拟 LLM 标签命中（LLM 走的实体/分类维依赖标签）。
  const second = gService.addMemory({
    content: '记账习惯：每月固定存钱',
    role: 'user',
    entity_tags: ['花费'],
    category_tags: ['财务'],
    weight: 70,
  });
  const input = '预算多少';
  const token = tokenFeatures(input);
  const llm: MatchQueryFeatures = {
    raw_keyword: input,
    core_keywords: ['花费'],
    synonyms: [],
    related_entities: [],
  };
  const dual = scheduler.search(input, 5, token, llm);
  assert.ok(
    dual.items.some((i) => i.item_id === tokenHit),
    '切词路命中项在双路结果中'
  );
  assert.ok(
    dual.items.some((i) => i.item_id === second),
    'LLM 路（按 tag 命中 花费）的项也在双路结果中'
  );
  console.log('✅ 方案 C 测试3通过：双路合并同时保留切词路与 LLM 路的命中');
}

function testRetrieverUsesDualWhenFeaturesProvided(): void {
  const { gService, retriever } = buildEnv();
  const id = gService.addMemory({ content: '我对海鲜过敏，不能吃虾', role: 'user', weight: 70 });
  const llm: MatchQueryFeatures = {
    raw_keyword: '忌口有什么',
    core_keywords: ['海鲜过敏'],
    synonyms: ['海鲜忌口'],
    related_entities: ['虾'],
  };
  // 无 features：纯切词（问句与内容无字面交集）→ 无命中
  const noFeatures = retriever.getContext('忌口有什么', { force: true });
  assert.equal(noFeatures.total, 0, '无 LLM features 的纯切词路径不被改变');
  // 有 features：双路（里面含 LLM 独立路）→ 命中
  const withFeatures = retriever.getContext('忌口有什么', { force: true, features: llm });
  assert.ok(
    withFeatures.raw_items.some((i) => i.item_id === id),
    'DialogRetrieverService.getContext 传入 features 时走双路并可命中 LLM 路'
  );
  console.log('✅ 方案 C 测试4通过：getContext 有 features 走双路，无 features 保持纯切词');
}

function run(): void {
  testLlmOnlyHitRecoveredByDual();
  testDualDedupAndLimit();
  testDualIncludesBothRoutes();
  testRetrieverUsesDualWhenFeaturesProvided();
  console.log('\n🎉 方案 C 双路召回测试全部通过（4项）');
}

run();
