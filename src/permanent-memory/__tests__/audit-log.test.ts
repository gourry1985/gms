import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';

function buildConfig(auditEnable: boolean) {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.audit_log.enable = auditEnable;
  cfg.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;
  return cfg;
}

function captureAuditLogs<T>(fn: () => T): { result: T; logs: string[] } {
  const originalDebug = console.debug;
  const lines: string[] = [];
  console.debug = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const result = fn();
    return {
      result,
      logs: lines.filter((line) => line.includes('[GradientMemory][Audit]')),
    };
  } finally {
    console.debug = originalDebug;
  }
}

function findAuditLog(logs: string[], action: string): string | undefined {
  return logs.find((line) => line.includes(`[GradientMemory][Audit] ${action} `));
}

// 测试1：updateMemory 记录前后内容、权重与层级
function testUpdateAudit() {
  const store = new GradientMemoryStore(buildConfig(true));
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '原始内容', role: 'user', weight: 50 });

  const { result, logs } = captureAuditLogs(() =>
    service.updateMemory({
      memory_id: id,
      old_content: '原始内容',
      new_content: '追加片段',
      weight_delta: 10,
    })
  );
  assert.equal(result.status, 'success');
  const log = findAuditLog(logs, 'update');
  assert.ok(log, '应输出 update 审计日志');
  assert.ok(log!.includes('"old_content":["原始内容"]'));
  assert.ok(log!.includes('"final_content":"原始内容;追加片段"'));
  assert.ok(log!.includes('"weight_delta":10'));
  console.log('✅ 审计测试1通过：updateMemory 详细日志正确');
}

// 测试2：mergeMemories 记录保留与删除条目的前后快照
function testMergeAudit() {
  const store = new GradientMemoryStore(buildConfig(true));
  const service = new GradientMemoryService(store);
  const idA = service.addMemory({ content: '合并A', role: 'user', entity_tags: ['A'], weight: 50 });
  const idB = service.addMemory({ content: '合并B', role: 'user', entity_tags: ['B'], weight: 60 });

  const { result, logs } = captureAuditLogs(() => service.mergeMemories(idA, idB));
  assert.equal(result.status, 'success');
  const log = findAuditLog(logs, 'merge');
  assert.ok(log, '应输出 merge 审计日志');
  assert.ok(log!.includes('"merged_content"'));
  assert.ok(log!.includes('"removed_before"'));
  assert.ok(log!.includes('"keep_before"'));
  assert.ok(log!.includes('"merged_tags"'));
  console.log('✅ 审计测试2通过：mergeMemories 详细日志正确');
}

// 测试3：boostMemoryWeight 与 resetMemoryWeight 记录前后权重/内容
function testBoostAndResetAudit() {
  const store = new GradientMemoryStore(buildConfig(true));
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '权重测试', role: 'user', weight: 50 });

  const boost = captureAuditLogs(() => service.boostMemoryWeight(id));
  const boostLog = findAuditLog(boost.logs, 'boost_weight');
  assert.ok(boostLog, '应输出 boost_weight 日志');
  assert.ok(boostLog!.includes('"delta":10'));
  assert.ok(boostLog!.includes('"weight":60'));

  const reset = captureAuditLogs(() => service.resetMemoryWeight(id, '重置后的内容'));
  const resetLog = findAuditLog(reset.logs, 'reset_weight');
  assert.ok(resetLog, '应输出 reset_weight 日志');
  assert.ok(resetLog!.includes('"new_weight":70'));
  assert.ok(resetLog!.includes('"new_content":"重置后的内容"'));
  console.log('✅ 审计测试3通过：权重加固/重置日志正确');
}

// 测试4：forgetMemory 记录被删除条目的内容与层级
function testForgetAudit() {
  const store = new GradientMemoryStore(buildConfig(true));
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '将被遗忘的内容', role: 'user', weight: 50 });

  const { result, logs } = captureAuditLogs(() => service.forgetMemory(id));
  assert.equal(result, true);
  const forgetLog = findAuditLog(logs, 'forget');
  assert.ok(forgetLog, '应输出 forget 日志');
  assert.ok(forgetLog!.includes('"将被遗忘的内容"'));
  assert.ok(forgetLog!.includes('"layers"'));
  assert.ok(forgetLog!.includes('"items"'));
  console.log('✅ 审计测试4通过：forgetMemory 详细日志正确');
}

// 测试5：addMemoryWithDeduplication 命中重复刷新 / 矛盾降权时写日志
function testDedupAudit() {
  const store = new GradientMemoryStore(buildConfig(true));
  const service = new GradientMemoryService(store);

  const id1 = service.addMemory({
    content: '我喜欢喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
    weight: 50,
  });
  const { result: refreshId, logs: refreshLogs } = captureAuditLogs(() =>
    service.addMemoryWithDeduplication({
      content: '我喜欢喝咖啡',
      role: 'user',
      entity_tags: ['咖啡'],
      weight: 50,
    })
  );
  assert.equal(refreshId, id1, '高相似重复应返回原记忆 ID');
  const refreshLog = findAuditLog(refreshLogs, 'dedup_refresh');
  assert.ok(refreshLog, '应输出 dedup_refresh 日志');
  assert.ok(refreshLog!.includes('"similarity"'));

  const conflictStore = new GradientMemoryStore(buildConfig(true));
  const conflictService = new GradientMemoryService(conflictStore);
  const cid = conflictService.addMemory({
    content: '我喜欢喝咖啡',
    role: 'user',
    entity_tags: ['咖啡'],
    weight: 60,
  });
  const { logs: conflictLogs } = captureAuditLogs(() =>
    conflictService.addMemoryWithDeduplication({
      content: '我讨厌喝咖啡',
      role: 'user',
      entity_tags: ['咖啡'],
      weight: 50,
    })
  );
  const conflictLog = findAuditLog(conflictLogs, 'conflict_demote');
  assert.ok(conflictLog, '应输出 conflict_demote 日志');
  assert.ok(conflictLog!.includes('"reason":"opposite_words"'));
  assert.equal(conflictService.getMemoryById(cid)!.weight, 30, '矛盾旧记忆权重减半');
  console.log('✅ 审计测试5通过：去重刷新与冲突降权日志正确');
}

// 测试6：开关关闭时不产生 Audit 日志
function testAuditDisabled() {
  const store = new GradientMemoryStore(buildConfig(false));
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '关闭日志测试', role: 'user', weight: 50 });

  const { logs } = captureAuditLogs(() => {
    service.updateMemory({ memory_id: id, old_content: '关闭日志测试', new_content: '追加' });
  });
  assert.equal(logs.length, 0, 'audit_log.enable=false 时不应输出任何 Audit 日志');
  console.log('✅ 审计测试6通过：开关关闭时零日志开销');
}

function runAuditTests() {
  testUpdateAudit();
  testMergeAudit();
  testBoostAndResetAudit();
  testForgetAudit();
  testDedupAudit();
  testAuditDisabled();
  console.log('\n🎉 记忆变更审计日志测试全部通过（6项）');
}

runAuditTests();


// 终端执行
// npx tsx src/permanent-memory/__tests__/audit-log.test.ts