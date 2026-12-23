// 全流程联调
// 最小全流程联调验证（写入→迁移→检索→加固→二次迁移）
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import type { GradientLayerConfig } from '../types/gradient-layer.types.js';

function runFullPipelineTest() {
  // 默认配置可能包含 l1/l2/l3 多层；本用例只验证 l1→l2，故裁剪为两层并指定容量与阈值
  const defaultL1 = DEFAULT_GRADIENT_CONFIG.layers.find((l) => l.layer_id === 'l1')!;
  const defaultL2 = DEFAULT_GRADIENT_CONFIG.layers.find((l) => l.layer_id === 'l2')!;

  const twoLayers: GradientLayerConfig[] = [
    {
      ...defaultL1,
      max_count: 10,
      trigger_threshold: 0.8,
      stop_threshold: 0.7,
      lower_layer: null,
      upper_layer: 'l2',
    },
    {
      ...defaultL2,
      max_count: 20,
      weight_decay_rate: 0.8, // 权重10 * 0.8衰减 = 8
      lower_layer: 'l1',
      upper_layer: null,
    },
  ];

  const store = new GradientMemoryStore({
    layers: twoLayers,
    migration: { enable_auto_trigger: false },
  });
  const service = new GradientMemoryService(store);

  const l1Store = () => store.getLayerStore('l1')!;
  const l2Store = () => store.getLayerStore('l2')!;

  // ===== 步骤1：批量写入初始记忆 =====
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `第${i}条对话记忆，主题是测试内容`,
      role: 'user',
      entity_tags: ['测试', `标签${i}`],
      weight: i * 10,
    });
  }
  assert.equal(l1Store().getList().length, 8, '初始写入8条记忆');
  assert.equal(
    service.getUsage().layers['l1']?.should_trigger_migration,
    true,
    '8/10达到80%触发阈值'
  );

  // ===== 步骤2：第一次迁移，验证提纯与降级 =====
  const firstMigrate = service.migrateUp({
    purify: (item) => ({ content: `提纯摘要：${item.content}`, weight: item.weight }),
  });
  // 8→7，迁1条达到70%停止阈值
  assert.equal(firstMigrate.migrated, 1, '第一次迁移1条，回落到70%停止');
  assert.equal(l1Store().getList().length, 7);
  assert.equal(l2Store().getList().length, 1);

  const firstL2 = l2Store().getList()[0]!;
  assert.equal(firstL2.weight, 8, '权重10 * 0.8衰减 = 8');
  assert.ok(firstL2.content.startsWith('提纯摘要：'), '提纯结果正常写入L2');

  // ===== 步骤3：检索验证分层召回 =====
  const l1Fidelity = l1Store().getConfig().fidelity_level;
  const l2Fidelity = l2Store().getConfig().fidelity_level;

  // 检索L1独有内容
  const searchL1 = service.search('标签8');
  assert.equal(searchL1.total, 1);
  assert.equal(searchL1.items[0]!.layer_id, 'l1');
  assert.equal(searchL1.items[0]!.fidelity_level, l1Fidelity);

  // 检索L2独有内容
  const searchL2 = service.search('标签1');
  assert.equal(searchL2.total, 1);
  assert.equal(searchL2.items[0]!.layer_id, 'l2');
  assert.equal(searchL2.items[0]!.fidelity_level, l2Fidelity);

  // ===== 步骤4：权重加固 =====
  const targetId = l2Store().getList()[0]!.memory_id;
  service.boostMemoryWeight(targetId);
  const boosted = l2Store()
    .getList()
    .find((i) => i.memory_id === targetId)!;
  assert.equal(boosted.weight, 18, '加固后权重8+10=18');

  // ===== 步骤5：再次写入触发迁移，验证权重排序联动 =====
  // 再写入2条，L1从7→9条，触发迁移；9→7需要迁2条
  for (let i = 9; i <= 10; i++) {
    service.addMemory({
      content: `新增记忆${i}`,
      role: 'user',
      entity_tags: ['新增'],
      weight: i * 10,
    });
  }
  const secondMigrate = service.migrateUp();
  // 9条降到7条停止，共迁移2条
  assert.equal(secondMigrate.migrated, 2, '第二次迁移2条，L1从9降到7达到停止阈值');

  // 验证：第二次迁移应迁出权重更低的第2条，而非被加固的第1条
  assert.ok(
    l2Store()
      .getList()
      .some((i) => i.content.includes('第2条对话记忆')),
    '第二次迁移应迁出权重更低的第2条，而非被加固的第1条'
  );

  console.log('\n🎉 全流程联调正常，模块衔接与状态联动符合预期');
}

runFullPipelineTest();

// 执行命令
// npx tsx src/permanent-memory/__tests__/full-pipeline-week1.test.ts
