import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// 测试1：默认 enable_auto_trigger=true，L1 达阈值写入后自动触发异步迁移
// 说明：migrate_triggered 语义为「triggerMigrationAsync 入口被调用」，
// 在 enable_auto_trigger=true 时每次 addMemory 都会调用一次入口（锁占用时走 migrate_skipped）；
// 是否实际迁移以 migrate_migrated_count 为准。
async function testAutoTriggerAtThreshold(): Promise<void> {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.layers = cfg.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = cfg.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;
  const l2 = cfg.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 100;
  l2.upper_layer = null;
  // 不显式设置，依赖默认值 true（本测试验证的默认行为）

  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  // 写 7 条：未达 80%（7/10 = 0.7），不应发生实际迁移
  for (let i = 1; i <= 7; i++) {
    service.addMemory({ content: `auto测试${i}`, role: 'user', weight: i * 10 });
  }
  await sleep(50);
  assert.equal(
    service.getMetrics().operations.migrate_migrated_count,
    0,
    '7/10 未达阈值，不应实际迁移（migrate_migrated_count 应为 0）'
  );
  assert.equal(store.getLayerStore('l1')!.getList().length, 7, 'L1 应保持 7 条');
  assert.equal(store.getLayerStore('l2')!.getList().length, 0, 'L2 应为空');

  // 写第 8 条：达 80%，写入触发异步迁移
  service.addMemory({ content: 'auto测试8', role: 'user', weight: 80 });
  await sleep(100);

  const metrics = service.getMetrics();
  assert.ok(metrics.operations.migrate_migrated_count >= 1, '应至少迁移 1 条');
  assert.ok(metrics.operations.migrate_triggered >= 1, '应有触发入口记录');
  assert.ok(store.getLayerStore('l1')!.getList().length <= 7, 'L1 应降到停止阈值附近');
  assert.ok(store.getLayerStore('l2')!.getList().length >= 1, 'L2 应收到迁移条目');

  console.log('✅ 自动迁移测试1通过：默认 enable_auto_trigger=true，L1 达阈值写入自动触发异步迁移');
}

// 测试2：显式关闭 enable_auto_trigger=false，写入达阈值不触发自动迁移
async function testAutoTriggerDisabled(): Promise<void> {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.layers = cfg.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = cfg.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;
  const l2 = cfg.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 100;
  l2.upper_layer = null;
  cfg.migration.enable_auto_trigger = false; // 显式关闭

  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  for (let i = 1; i <= 8; i++) {
    service.addMemory({ content: `关闭测试${i}`, role: 'user', weight: i * 10 });
  }
  await sleep(100);

  assert.equal(
    service.getMetrics().operations.migrate_triggered,
    0,
    '显式关闭时不应触发自动迁移入口'
  );
  assert.equal(
    service.getMetrics().operations.migrate_migrated_count,
    0,
    '显式关闭时不应发生迁移'
  );
  assert.equal(store.getLayerStore('l1')!.getList().length, 8, 'L1 应保持 8 条');

  console.log('✅ 自动迁移测试2通过：显式关闭 enable_auto_trigger=false 时写入不触发迁移');
}

async function runMigrationAutoTriggerTests(): Promise<void> {
  await testAutoTriggerAtThreshold();
  await testAutoTriggerDisabled();
  console.log('\n🎉 自动迁移触发测试全部通过（2项）');
}

runMigrationAutoTriggerTests().catch((err) => {
  console.error(err);
  throw err;
});