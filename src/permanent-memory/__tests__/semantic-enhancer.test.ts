import assert from 'node:assert/strict';
import { SemanticEnhancer } from '../service/semantic-enhance.helper.js';
import type { SemanticExtractor } from '../../utils/semantic-extractor.js';

function buildMockExtractor(overrides: {
  extractTags?: SemanticExtractor['extractTags'];
  expandQuery?: SemanticExtractor['expandQuery'];
}): SemanticExtractor {
  return {
    extractTags:
      overrides.extractTags ??
      (async () => ({ entity_tags: [], category_tags: [], emotion_tags: [] })),
    expandQuery:
      overrides.expandQuery ??
      (async (q: string) => ({ core_keywords: [q], synonyms: [], related_entities: [] })),
  } as unknown as SemanticExtractor;
}

async function testDisabledReturnsOriginal(): Promise<void> {
  const enhancer = new SemanticEnhancer({ enabled: false, extractor: null });
  const tags = await enhancer.enhanceTags('用户喜欢喝咖啡', { entity_tags: ['咖啡'] });
  assert.deepEqual(tags, { entity_tags: ['咖啡'], category_tags: [], emotion_tags: [] });
  const features = await enhancer.enhanceSearchFeatures('咖啡');
  assert.equal(features, undefined);
  console.log('✅ 语义增强测试1通过：关闭时原样返回，不调用模型');
}

async function testEnabledTagsMerge(): Promise<void> {
  let calls = 0;
  const extractor = buildMockExtractor({
    extractTags: async (_text, init) => {
      calls++;
      return {
        entity_tags: [...(init?.entity_tags ?? []), '模型补充实体'],
        category_tags: [...(init?.category_tags ?? []), '模型分类'],
        emotion_tags: [...(init?.emotion_tags ?? []), 'positive'],
      };
    },
  });
  const enhancer = new SemanticEnhancer({ enabled: true, extractor });
  const tags = await enhancer.enhanceTags('内容', { entity_tags: ['人工实体'] });
  assert.equal(calls, 1);
  assert.deepEqual(tags.entity_tags, ['人工实体', '模型补充实体']);
  assert.deepEqual(tags.category_tags, ['模型分类']);
  assert.deepEqual(tags.emotion_tags, ['positive']);
  console.log('✅ 语义增强测试2通过：开启时人工标签优先、模型补充');
}

async function testEnabledSearchFeatures(): Promise<void> {
  const extractor = buildMockExtractor({
    expandQuery: async () => ({
      core_keywords: ['咖啡'],
      synonyms: ['coffee'],
      related_entities: ['拿铁'],
    }),
  });
  const enhancer = new SemanticEnhancer({ enabled: true, extractor });
  const features = await enhancer.enhanceSearchFeatures('咖啡');
  assert.ok(features);
  assert.deepEqual(features!.core_keywords, ['咖啡']);
  assert.deepEqual(features!.synonyms, ['coffee']);
  assert.deepEqual(features!.related_entities, ['拿铁']);
  console.log('✅ 语义增强测试3通过：开启时生成扩展检索特征');
}

async function testDegradedCooldown(): Promise<void> {
  let calls = 0;
  const extractor = buildMockExtractor({
    extractTags: async () => {
      calls++;
      return { entity_tags: [], category_tags: [], emotion_tags: [] };
    },
  });
  const enhancer = new SemanticEnhancer({ enabled: true, extractor, cooldownMs: 60_000 });

  const first = await enhancer.enhanceTags('有内容', { entity_tags: [] });
  assert.equal(calls, 1, '首次应调用模型');
  assert.deepEqual(first.entity_tags, [], '降级返回原始（空）标签');
  assert.equal(enhancer.isActive(), false, '降级后进入冷却');

  const second = await enhancer.enhanceTags('又一条', { entity_tags: ['人工'] });
  assert.equal(calls, 1, '冷却期间不应再次调用模型');
  assert.deepEqual(second.entity_tags, ['人工'], '冷却期间直接返回人工标签');

  const features = await enhancer.enhanceSearchFeatures('查询');
  assert.equal(features, undefined, '冷却期间不返回扩展特征');
  console.log('✅ 语义增强测试4通过：降级后冷却，避免反复等待超时');
}

async function runSemanticEnhancerTests(): Promise<void> {
  await testDisabledReturnsOriginal();
  await testEnabledTagsMerge();
  await testEnabledSearchFeatures();
  await testDegradedCooldown();
  console.log('\n🎉 语义增强包装器测试全部通过（4项）');
}

runSemanticEnhancerTests().catch((err) => {
  console.error(err);
  throw err;
});
