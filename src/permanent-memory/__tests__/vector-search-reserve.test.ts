import assert from 'node:assert/strict';
import { NoopVectorIndexAdapter } from '../service/vector-index.noop.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';

async function testNoopAdapter(): Promise<void> {
  const adapter = new NoopVectorIndexAdapter();
  assert.equal(adapter.isAvailable(), false);
  await adapter.index(
    {
      memory_id: 'm1',
      content: '测试内容',
      role: 'user',
      entity_tags: [],
      category_tags: [],
      emotion_tags: [],
      weight: 50,
      create_time: 1,
      update_time: 1,
    },
    'l1'
  );
  await adapter.remove('m1');
  const hits = await adapter.search({ raw_keyword: '测试' }, { top_n: 5 });
  assert.deepEqual(hits, []);
  console.log('✅ 向量预留测试1通过：Noop 适配器不引入依赖，恒返回空命中');
}

function testDefaultConfigDisabled(): void {
  assert.ok(DEFAULT_GRADIENT_CONFIG.vector_search, '默认配置应预留 vector_search 配置块');
  assert.equal(DEFAULT_GRADIENT_CONFIG.vector_search!.enabled, false);
  assert.equal(DEFAULT_GRADIENT_CONFIG.vector_search!.top_n, 5);
  assert.equal(DEFAULT_GRADIENT_CONFIG.vector_search!.min_score, 0.3);
  console.log('✅ 向量预留测试2通过：默认配置 vector_search.enabled=false');
}

function testSearchBehaviorUnchanged(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });
  const res = service.search('项目A');
  assert.equal(res.total, 1, '默认三维检索行为保持不变');
  assert.equal(res.items[0]!.content, '项目A原定下周五交付');
  console.log('✅ 向量预留测试3通过：默认检索行为不受预留配置影响');
}

async function runVectorReserveTests(): Promise<void> {
  await testNoopAdapter();
  testDefaultConfigDisabled();
  testSearchBehaviorUnchanged();
  console.log('\n🎉 向量召回接口预留测试全部通过（3项）');
}

runVectorReserveTests().catch((err) => {
  console.error(err);
  throw err;
});
