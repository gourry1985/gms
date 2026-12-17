// [2026-12-07 AI 新增] Day4 第一周全流程联调
// 最小全流程联调验证（写入→迁移→检索→加固→二次迁移）
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';

function runFullPipelineTest() {
  const store = new GradientMemoryStore({
    l1_max_count: 10,
    l1_trigger_threshold: 0.8,
    l1_stop_threshold: 0.7,
    l2_max_count: 20,
  });
  const service = new GradientMemoryService(store);

  // ===== 步骤1：批量写入初始记忆 =====
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `第${i}条对话记忆，主题是测试内容`,
      role: 'user',
      entity_tags: ['测试', `标签${i}`],
      source_dialog_id: `dialog_${i}`,
      weight: i * 10,
    });
  }
  assert.equal(store.getL1List().length, 8, '初始写入8条记忆');
  assert.equal(service.getUsage().should_trigger_migration, true, '8/10达到80%触发阈值');

  // ===== 步骤2：第一次迁移，验证提纯与降级 =====
  const firstMigrate = service.migrateToL2({
    purify: (item) => ({ content: `提纯摘要：${item.content}`, weight: item.weight }),
  });
  // 8→7，迁1条达到70%停止阈值
  assert.equal(firstMigrate.migrated, 1, '第一次迁移1条，回落到70%停止');
  assert.equal(store.getL1List().length, 7);
  assert.equal(store.getL2List().length, 1);
  const firstL2 = store.getL2List()[0]!;
  assert.equal(firstL2.weight, 8, '权重10 * 0.8衰减 = 8');
  assert.ok(firstL2.content.startsWith('提纯摘要：'), '提纯结果正常写入L2');
  assert.equal(firstL2.fidelity_level, 'medium');

  // ===== 步骤3：检索验证分层召回 =====
  // 检索L1独有内容
  const searchL1 = service.search('标签8');
  assert.equal(searchL1.total, 1);
  assert.equal(searchL1.items[0]!.fidelity_level, 'high');

  // 检索L2独有内容
  const searchL2 = service.search('标签1');
  assert.equal(searchL2.total, 1);
  assert.equal(searchL2.items[0]!.fidelity_level, 'medium');

  // ===== 步骤4：权重加固 =====
  const targetId = store.getL2List()[0]!.memory_id;
  service.boostMemoryWeight(targetId);
  const boosted = store.getL2List().find(i => i.memory_id === targetId)!;
  assert.equal(boosted.weight, 18, '加固后权重8+10=18');

  // ===== 步骤5：再次写入触发迁移，验证权重排序联动 =====
  // 再写入2条，L1从7→9条，触发迁移；9→7需要迁2条
  for (let i = 9; i <= 10; i++) {
    service.addMemory({
      content: `新增记忆${i}`,
      role: 'user',
      entity_tags: ['新增'],
      source_dialog_id: `dialog_${i}`,
      weight: i * 10,
    });
  }
  const secondMigrate = service.migrateToL2();
  // 9条降到7条停止，共迁移2条
  assert.equal(secondMigrate.migrated, 2, '第二次迁移2条，L1从9降到7达到停止阈值');
  
  // 验证：被加固过的第1条权重18，高于第2条衰减后的16，因此优先迁第2、3条，不迁加固过的
  assert.ok(
    store.getL2List().some(i => i.content.includes('第2条对话记忆')),
    '第二次迁移应迁出权重更低的第2条，而非被加固的第1条'
  );

  console.log('\n🎉 第一周全流程联调正常，模块衔接与状态联动符合预期');
}


runFullPipelineTest();

// 执行命令
// npx tsx src/permanent-memory/__tests__/full-pipeline-week1.test.ts