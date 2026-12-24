/**
 * Q1（v0.8.1）：迁移后按旧 ID 纠正/加固/遗忘
 *
 * 迁移会在目标层生成新 ID 并删除旧条目（见 migration-contract）
 * ——同时旧 ID 调用方的纠正动作不能再失败或静默失效。
 * 本测试验证：用旧 ID 调 correctMemory / boostMemory / forgetMemory 能经 migrationIdMap 解析到新条目。
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemoryCorrectionService } from '../service/memory-correction.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';

function buildEnv() {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.migration.enable_auto_trigger = false;
  cfg.layers = [
    {
      ...cfg.layers[0]!,
      layer_id: 'l1',
      max_count: 5,
      trigger_threshold: 0.8,
      stop_threshold: 0.7,
      upper_layer: 'l2',
      lower_layer: null,
    },
    {
      ...cfg.layers[1]!,
      layer_id: 'l2',
      max_count: 10,
      upper_layer: null,
      lower_layer: 'l1',
    },
  ];
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  const correction = new MemoryCorrectionService(service);
  return { store, service, correction };
}

function seedFive(service: GradientMemoryService): string[] {
  const ids: string[] = [];
  for (let i = 1; i <= 5; i++) {
    ids.push(service.addMemory({ content: `记忆${i}`, role: 'user', weight: i * 10 }));
  }
  return ids;
}

function testCorrectOldIdAfterMigration(): void {
  const { store, service, correction } = buildEnv();
  seedFive(service);
  const res = service.migrateUp();
  assert.ok(res.migrated >= 1, '应发生迁移');
  const mapping = res.mappings[0]!;
  const oldId = mapping.old_id;
  const newId = mapping.new_id;

  // 旧 ID 按契约失效（getMemoryById 仍返回 null）
  assert.equal(service.getMemoryById(oldId), null, '契约：getMemoryById(旧 ID) 仍为 null');

  // Q1：用旧 ID 纠正应落到迁移后的新条目
  const r = correction.correctMemory(oldId, '更正后的正确内容');
  assert.equal(r.success, true, '用旧 ID 纠正应成功');
  assert.equal(r.target_id, newId, '应返回解析后的新 ID');
  const newItem = store.getLayerStore('l2')!.getItemById(newId)!;
  assert.ok(newItem, '新条目应在 l2');
  assert.equal(newItem.content, '更正后的正确内容', '新条目内容应被更新');
  console.log('✅ Q1 迁移纠正测试1通过：用旧 ID 纠正能落到迁移后的新条目');
}

function testBoostAndForgetOldIdAfterMigration(): void {
  const { store, service, correction } = buildEnv();
  seedFive(service);
  const res = service.migrateUp();
  const mapping = res.mappings[0]!;
  const oldId = mapping.old_id;
  const newId = mapping.new_id;

  const b = correction.boostMemory(oldId);
  assert.equal(b.success, true, '用旧 ID 加固应成功');
  assert.equal(b.target_id, newId);
  const after = store.getLayerStore('l2')!.getItemById(newId)!;
  assert.ok(after.weight > 8, `新条目权重应被加固提升（当前 ${after.weight}）`);

  const f = correction.forgetMemory(oldId);
  assert.equal(f.success, true, '用旧 ID 遗忘应成功');
  const forgotten = store.getLayerStore('l2')!.getItemById(newId)!;
  assert.equal(forgotten.weight, 5, '遗忘后权重应设为 5');
  console.log('✅ Q1 迁移纠正测试2通过：用旧 ID 加固/遗忘能落到迁移后的新条目');
}

function testChainedMappingResolution(): void {
  const { service } = buildEnv();
  // 直接验证 resolveMemoryId 链式解析
  service.recordMigrationMapping('a', 'b');
  service.recordMigrationMapping('b', 'c');
  assert.equal(service.resolveMemoryId('a'), 'c', '应链式跟踪到最新 ID');
  assert.equal(service.resolveMemoryId('x'), 'x', '未知 ID 原样返回');
  // 环
  service.recordMigrationMapping('c', 'a');
  assert.equal(service.resolveMemoryId('a'), 'c', '出现环时应停止，不死循环');
  console.log('✅ Q1 迁移纠正测试3通过：resolveMemoryId 支持链式映射与环保护');
}

function run(): void {
  testCorrectOldIdAfterMigration();
  testBoostAndForgetOldIdAfterMigration();
  testChainedMappingResolution();
  console.log('\n🎉 Q1 迁移后纠正测试全部通过（3项）');
}

run();
