import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';

function buildConfig(options?: { auditEnable?: boolean; twoLayers?: boolean; l2Max?: number }) {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  if (options?.auditEnable) cfg.audit_log.enable = true;
  if (options?.twoLayers) {
    cfg.layers = cfg.layers.filter((l) => l.layer_id !== 'l3');
  }

  const l1 = cfg.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;

  const l2 = cfg.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = options?.l2Max ?? 100;
  if (options?.twoLayers) {
    l2.upper_layer = null;
    l2.lower_layer = 'l1';
  }

  cfg.migration.enable_auto_trigger = false;
  return cfg;
}

function captureAuditLogs<T>(fn: () => T): { result: T; logs: string[] } {
  const originalDebug = console.debug;
  const allLines: string[] = [];
  console.debug = (...args: unknown[]) => {
    allLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const result = fn();
    return {
      result,
      logs: allLines.filter((line) => line.includes('[GradientMemory][Audit]')),
    };
  } finally {
    console.debug = originalDebug;
  }
}

// 测试1：迁移生成独立新 ID，mappings 提供 old→new 映射，旧 ID 失效、新 ID 可操作
function testMigrationContract() {
  const config = buildConfig({ auditEnable: false });
  const store = new GradientMemoryStore(config);
  const service = new GradientMemoryService(store);

  const ids: string[] = [];
  for (let i = 1; i <= 8; i++) {
    ids.push(
      service.addMemory({
        content: `记忆-权重${i * 10}`,
        role: 'user',
        entity_tags: ['测试'],
        weight: i * 10,
      })
    );
  }
  const oldLowestId = ids[0]!;

  const result = service.migrateUp();
  assert.equal(result.migrated, 1);
  assert.equal(result.migrated_ids.length, 1);
  assert.equal(result.mappings.length, 1);

  const mapping = result.mappings[0]!;
  assert.equal(mapping.old_id, oldLowestId);
  assert.equal(mapping.new_id, result.migrated_ids[0]);
  assert.notEqual(mapping.old_id, mapping.new_id, '迁移应生成独立新 ID');
  assert.equal(mapping.source_layer, 'l1');
  assert.equal(mapping.target_layer, 'l2');
  assert.equal(mapping.old_content, '记忆-权重10');
  assert.equal(mapping.new_content, '记忆-权重10');
  assert.equal(mapping.old_weight, 10);
  assert.equal(mapping.new_weight, 8);
  assert.equal(mapping.purified, false);

  assert.equal(store.getLayerStore('l1')!.getItemById(oldLowestId), null);
  assert.equal(service.getMemoryById(oldLowestId), null);

  const newItem = store.getLayerStore('l2')!.getItemById(mapping.new_id);
  assert.ok(newItem);
  assert.equal(newItem!.content, '记忆-权重10');
  assert.equal(newItem!.weight, 8);

  const oldUpdate = service.updateMemory({ memory_id: oldLowestId, new_content: '不应成功' });
  assert.equal(oldUpdate.status, 'failed');
  assert.equal(oldUpdate.reason, 'id_not_found');
  assert.equal(service.forgetMemory(oldLowestId), false);

  const newUpdate = service.updateMemory({ memory_id: mapping.new_id, new_content: '补充内容' });
  assert.equal(newUpdate.status, 'success');
  assert.equal(newUpdate.memory_id, mapping.new_id);
  assert.ok(service.getMemoryById(mapping.new_id)!.content.includes('补充内容'));
  assert.equal(service.forgetMemory(mapping.new_id), true);
  assert.equal(service.getMemoryById(mapping.new_id), null);

  console.log('✅ 迁移契约测试1通过：独立新 ID、mappings 映射与旧 ID 失效符合设计');
}

// 测试2：提纯钩子迁移，mappings 记录提纯前后内容与权重
function testMigrationWithPurifyMapping() {
  const config = buildConfig();
  const store = new GradientMemoryStore(config);
  const service = new GradientMemoryService(store);

  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `提纯前内容${i}`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }

  const result = service.migrateUp({
    purify: (item) => ({ content: `提纯摘要：${item.content}`, weight: 20 }),
  });
  assert.equal(result.migrated, 1);
  const mapping = result.mappings[0]!;
  assert.equal(mapping.old_weight, 10);
  assert.equal(mapping.new_weight, 16, '提纯指定权重20 * 衰减0.8 = 16');
  assert.equal(mapping.new_content, '提纯摘要：提纯前内容1');
  assert.equal(mapping.purified, true);

  const newItem = store.getLayerStore('l2')!.getItemById(mapping.new_id)!;
  assert.equal(newItem.content, '提纯摘要：提纯前内容1');
  assert.equal(newItem.weight, 16);

  console.log('✅ 迁移契约测试2通过：提纯前后内容与权重映射正确');
}

// 测试3：审计日志开关与迁移前后详情
function testMigrationAuditLogSwitchAndDetail() {
  const config = buildConfig({ auditEnable: true });
  const store = new GradientMemoryStore(config);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `日志测试记忆${i}`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }

  const { result, logs } = captureAuditLogs(() => service.migrateUp());
  assert.equal(result.migrated, 1);
  const migrateLog = logs.find((line) => line.includes('migrate'));
  assert.ok(migrateLog, '开启审计日志后应输出 migrate 日志');
  assert.ok(migrateLog!.includes('"old_id"'), '日志应包含 old_id');
  assert.ok(migrateLog!.includes('"new_id"'), '日志应包含 new_id');
  assert.ok(migrateLog!.includes('"old_content":"日志测试记忆1"'), '日志应包含原文');
  assert.ok(migrateLog!.includes('"new_content":"日志测试记忆1"'), '日志应包含迁移后内容');
  assert.ok(migrateLog!.includes('"old_weight":10'), '日志应包含迁移前权重');
  assert.ok(migrateLog!.includes('"new_weight":8'), '日志应包含迁移后权重');
  assert.ok(migrateLog!.includes('"purify_stage"'), '日志应包含提纯档位');

  const configOff = buildConfig({ auditEnable: false });
  const storeOff = new GradientMemoryStore(configOff);
  const serviceOff = new GradientMemoryService(storeOff);
  for (let i = 1; i <= 8; i++) {
    serviceOff.addMemory({
      content: `关闭日志记忆${i}`,
      role: 'user',
      weight: i * 10,
    });
  }
  const { logs: offLogs } = captureAuditLogs(() => serviceOff.migrateUp());
  assert.equal(offLogs.length, 0, '审计日志关闭时不应输出 Audit 日志');

  console.log('✅ 迁移契约测试3通过：审计日志开关与迁移前后详情记录正确');
}

// 测试4：顶层溢出淘汰有详细审计日志
function testTopLevelEvictionAuditLog() {
  const config = buildConfig({ auditEnable: true, twoLayers: true, l2Max: 2 });
  const store = new GradientMemoryStore(config);
  const service = new GradientMemoryService(store);

  store.getLayerStore('l2')!.addItem({
    memory_id: 'l2_pre_1',
    content: 'L2预置低权重记忆A',
    role: 'assistant',
    entity_tags: ['预置'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 5,
    create_time: Date.now() - 1000,
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'l2_pre_2',
    content: 'L2预置低权重记忆B',
    role: 'assistant',
    entity_tags: ['预置'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 6,
    create_time: Date.now(),
  });

  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `待迁入记忆${i}`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }

  const { result, logs } = captureAuditLogs(() => service.migrateUp());
  assert.equal(result.migrated, 1);
  assert.equal(result.stopped_reason, 'target_full', '目标顶层超容应标记 target_full');
  const evictLogs = logs.filter((line) => line.includes('evict'));
  assert.ok(evictLogs.length > 0, '顶层溢出应输出 evict 审计日志');
  assert.ok(
    evictLogs.some((line) => line.includes('L2预置低权重记忆A') && line.includes('"weight":5')),
    '应记录被淘汰的具体记忆内容与权重'
  );

  console.log('✅ 迁移契约测试4通过：顶层溢出淘汰有详细审计日志');
}

function runMigrationContractTests() {
  testMigrationContract();
  testMigrationWithPurifyMapping();
  testMigrationAuditLogSwitchAndDetail();
  testTopLevelEvictionAuditLog();
  console.log('\n🎉 迁移契约与审计日志测试全部通过（4项）');
}

runMigrationContractTests();

// 终端执行命令
// npx tsx src/permanent-memory/__tests__/migration-contract.test.ts
