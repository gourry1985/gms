/**
 * Q1（v0.8.1）：遗忘独立状态（suppressed）
 *
 * - forgetMemory（correction）→ suppressed=true + 权重降为 5
 * - suppressed 的条目在检索（gradient search / scheduler search）中不被召回，不依赖权重阈值
 * - correctMemory 后解除 suppressed
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemoryCorrectionService } from '../service/memory-correction.service.js';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';

function buildEnv() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const correction = new MemoryCorrectionService(service);
  return { store, service, correction };
}

function testForgetMarksSuppressedAndHidesFromSearch(): void {
  const { store, service, correction } = buildEnv();
  const id = service.addMemory({
    content: '用户喜欢喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
    weight: 70,
  });
  // 遗忘前可搜到
  assert.ok(service.search('咖啡').items.length >= 1, '遗忘前应能检索到');

  const r = correction.forgetMemory(id);
  assert.equal(r.success, true);
  const item = store.getLayerStore('l1')!.getItemById(id)!;
  assert.equal(item.suppressed, true, '遗忘应设置 suppressed 标记');
  assert.equal(item.weight, 5, '遗忘应保留降权到 5 的既有语义');

  // 遗忘后检索不到（不依赖权重阈值）
  const after = service.search('咖啡');
  assert.equal(after.items.length, 0, 'suppressed 条目检索不应召回');
  console.log('✅ Q1 遗忘状态测试1通过：遗忘设置 suppressed 后检索不召回');
}

function testSuppressedFilteredInScheduler(): void {
  const gStore = new GradientMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(new PermanentMemoryStore());
  const scheduler = new MemorySchedulerService(pService, gService);
  const correction = new MemoryCorrectionService(gService);
  const id = gService.addMemory({
    content: '用户喜欢喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
    weight: 70,
  });
  assert.ok(scheduler.search('咖啡').total >= 1, '调度检索应召回');
  correction.forgetMemory(id);
  assert.equal(scheduler.search('咖啡').total, 0, 'suppressed 后统一调度检索不应召回');
  console.log('✅ Q1 遗忘状态测试2通过：统一调度检索也不召回 suppressed 条目');
}

function testCorrectClearsSuppressed(): void {
  const { store, service, correction } = buildEnv();
  const id = service.addMemory({
    content: '用户喜欢喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
    weight: 70,
  });
  correction.forgetMemory(id);
  const item = store.getLayerStore('l1')!.getItemById(id)!;
  assert.equal(item.suppressed, true);

  const r = correction.correctMemory(id, '用户喜欢喝奶茶');
  assert.equal(r.success, true);
  const after = store.getLayerStore('l1')!.getItemById(id)!;
  assert.notEqual(after.suppressed, true, '纠正后应解除 suppressed');
  assert.ok(service.search('奶茶').items.length >= 1, '纠正后的新内容应能被检索到');
  console.log('✅ Q1 遗忘状态测试3通过：纠正后解除 suppressed，新内容可检索');
}

function testSuppressedPersistsThroughSanitize(): void {
  const { store } = buildEnv();
  // 通过 replaceLayerData（走 sanitizeLoadedItem）加载带 suppressed 的数据
  store.replaceLayerData({
    l1: [
      {
        memory_id: 'mem_l1_sup_1',
        content: '已遗忘的内容',
        role: 'user',
        entity_tags: [],
        category_tags: [],
        emotion_tags: [],
        weight: 5,
        create_time: 1,
        update_time: 1,
        suppressed: true,
      },
      {
        memory_id: 'mem_l1_sup_2',
        content: '正常内容',
        role: 'user',
        entity_tags: [],
        category_tags: [],
        emotion_tags: [],
        weight: 50,
        create_time: 1,
        update_time: 1,
      },
    ],
  });
  const a = store.getLayerStore('l1')!.getItemById('mem_l1_sup_1')!;
  const b = store.getLayerStore('l1')!.getItemById('mem_l1_sup_2')!;
  assert.equal(a.suppressed, true, 'sanitize 应保留 suppressed 标记');
  assert.equal(b.suppressed, undefined, '普通条目不应有 suppressed 字段');
  console.log('✅ Q1 遗忘状态测试4通过：sanitizeLoadedItem 保留 suppressed 标记');
}

function testSuppressedPreservedThroughMigration(): void {
  const { store, service, correction } = buildEnv();
  // 填满 l1 触发迁移的阈值（默认 l1 max_count 80 / 0.8 → 64）太多；用小容量自定义配置更直接
  const cfg = structuredClone(service.getConfig());
  cfg.migration.enable_auto_trigger = false; // 手动控制迁移时机，避免异步迁移抢先触发
  const idx = cfg.layers.findIndex((l) => l.layer_id === 'l1');
  cfg.layers[idx] = {
    ...cfg.layers[idx]!,
    max_count: 5,
    trigger_threshold: 0.8,
    stop_threshold: 0.7,
  };
  // 用带小容量的新 service 环境重测
  const store2 = new GradientMemoryStore(cfg);
  const svc2 = new GradientMemoryService(store2);
  const corr2 = new MemoryCorrectionService(svc2);
  const ids: string[] = [];
  for (let i = 1; i <= 5; i++) {
    ids.push(svc2.addMemory({ content: `记忆内容${i}`, role: 'user', weight: i * 10 }));
  }
  const victim = ids[0]!;
  corr2.forgetMemory(victim); // suppressed=true, weight=5
  const r = svc2.migrateUp();
  const mapping = r.mappings.find((m) => m.old_id === victim);
  assert.ok(mapping, '被遗忘的低权条目应最先被迁移');
  const moved = store2.getLayerStore('l2')!.getItemById(mapping!.new_id)!;
  assert.equal(moved.suppressed, true, '迁移后 suppressed 状态必须保留');
  assert.equal(svc2.search('记忆内容1').items.length, 0, '迁移后仍不应被检索到');
  void store;
  console.log('✅ Q1 遗忘状态测试5通过：suppressed 状态迁移后保留，仍不可检索');
}

function run(): void {
  testForgetMarksSuppressedAndHidesFromSearch();
  testSuppressedFilteredInScheduler();
  testCorrectClearsSuppressed();
  testSuppressedPersistsThroughSanitize();
  testSuppressedPreservedThroughMigration();
  console.log('\n🎉 Q1 遗忘独立状态测试全部通过（5项）');
}

run();
