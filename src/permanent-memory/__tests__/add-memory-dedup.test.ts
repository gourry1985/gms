import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';

function buildEnv(overrides?: { enable_filter?: boolean }) {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  if (overrides?.enable_filter !== undefined) {
    cfg.enable_filter = overrides.enable_filter;
  }
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  return { store, service };
}

// 测试1：filter 命中时走 dedup 入口不写入，返回空字符串，add_filtered 计数 +1
function testFilteredContentNotWritten() {
  const { service } = buildEnv();
  const beforeCount = service.getUsage().total_count;
  const beforeFiltered = service.getMetrics().operations.add_filtered;

  const id = service.addMemoryWithDeduplication({
    content: '好的',
    role: 'user',
  });

  assert.equal(id, '', '无效内容应返回空字符串');
  assert.equal(service.getUsage().total_count, beforeCount, '无效内容不应写入');
  assert.equal(
    service.getMetrics().operations.add_filtered,
    beforeFiltered + 1,
    'filter 分支应计入 add_filtered'
  );
  console.log('✅ dedup 测试1通过：filter 命中不写入，add_filtered 计数正确');
}

// 测试2：正常内容走 dedup 入口写入成功，add_dedup 计数 +1，add_filtered 不变
function testNormalContentWritten() {
  const { service } = buildEnv();
  const beforeFiltered = service.getMetrics().operations.add_filtered;
  const beforeDedup = service.getMetrics().operations.add_dedup;

  const id = service.addMemoryWithDeduplication({
    content: '今天项目A有进展',
    role: 'user',
  });

  assert.ok(id, '正常内容应写入成功');
  assert.equal(service.getUsage().total_count, 1);
  assert.equal(service.getMetrics().operations.add_dedup, beforeDedup + 1);
  assert.equal(service.getMetrics().operations.add_filtered, beforeFiltered, 'filter 计数不应变');
  console.log('✅ dedup 测试2通过：正常内容写入成功，add_dedup 计数正确');
}

// 测试3：filter 关闭时无效内容也走正常写入路径（与 _executeAddMemory 行为对齐）
function testFilterDisabledWritesUselessContent() {
  const { service } = buildEnv({ enable_filter: false });
  const beforeFiltered = service.getMetrics().operations.add_filtered;

  const id = service.addMemoryWithDeduplication({
    content: '好的',
    role: 'user',
  });

  assert.ok(id, 'filter 关闭时无效内容也会写入');
  assert.equal(service.getUsage().total_count, 1);
  assert.equal(
    service.getMetrics().operations.add_filtered,
    beforeFiltered,
    'filter 关闭时 add_filtered 不变'
  );
  console.log('✅ dedup 测试3通过：filter 关闭时无效内容也写入');
}

// 测试4：高相似重复走 dedup 入口返回原 ID，不新增
function testHighSimilarityDedupRefresh() {
  const { service } = buildEnv();
  const id1 = service.addMemory({ content: '我喜欢喝咖啡', role: 'user', entity_tags: ['咖啡'] });
  const beforeCount = service.getUsage().total_count;

  const refreshId = service.addMemoryWithDeduplication({
    content: '我喜欢喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
  });

  assert.equal(refreshId, id1, '高相似重复应返回原记忆 ID');
  assert.equal(service.getUsage().total_count, beforeCount, '不应新增记忆');
  console.log('✅ dedup 测试4通过：高相似重复不新增，返回原 ID');
}

// 测试5：矛盾词命中时旧记忆降权，新内容写入
function testConflictDemoteOldMemory() {
  const { service } = buildEnv();
  const oldId = service.addMemory({
    content: '我喜欢喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
    weight: 60,
  });

  const newId = service.addMemoryWithDeduplication({
    content: '我讨厌喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
    weight: 50,
  });

  assert.ok(newId, '新内容应写入');
  assert.notEqual(newId, oldId, '新内容应是新 ID');
  const oldItem = service.getMemoryById(oldId);
  assert.ok(oldItem, '旧记忆应仍存在');
  assert.equal(oldItem!.weight, 30, '矛盾旧记忆权重应减半');
  console.log('✅ dedup 测试5通过：矛盾词命中时旧记忆降权');
}

function runAddMemoryDedupTests() {
  testFilteredContentNotWritten();
  testNormalContentWritten();
  testFilterDisabledWritesUselessContent();
  testHighSimilarityDedupRefresh();
  testConflictDemoteOldMemory();
  console.log('\n🎉 dedup 入口测试全部通过（5项）');
}

runAddMemoryDedupTests();
