// 异常兜底+监控+边界场景专项测试
import assert from 'node:assert/strict';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MonitorService } from '../service/monitor.service.js';
import { DialogWriterService } from '../service/dialog-writer.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import type { GradientLayerConfig } from '../types/gradient-layer.types.js';

function buildTestEnv() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);

  // 默认配置可能包含 l1/l2/l3 多层；本测试只验证“两层双满”场景，
  // 这里裁剪为 l1（底层）+ l2（顶层），并把容量都设为 3
  const l1 = DEFAULT_GRADIENT_CONFIG.layers.find((l) => l.layer_id === 'l1')!;
  const l2 = DEFAULT_GRADIENT_CONFIG.layers.find((l) => l.layer_id === 'l2')!;
  const twoLayers: GradientLayerConfig[] = [
    { ...l1, max_count: 3, lower_layer: null, upper_layer: 'l2' },
    { ...l2, max_count: 3, lower_layer: 'l1', upper_layer: null },
  ];

  const gradientStore = new GradientMemoryStore({
    layers: twoLayers,
    migration: { enable_auto_trigger: false },
  });
  const gradientService = new GradientMemoryService(gradientStore);
  const monitor = new MonitorService(gradientService, permanentService);
  const writer = new DialogWriterService(gradientService);
  return { permanentService, gradientService, monitor, writer };
}

// 测试1：监控指标可正常读取，存储类数据准确
function testMonitorStorageMetrics() {
  const { gradientService, monitor } = buildTestEnv();
  gradientService.addMemory({ content: '测试记忆1', role: 'user', entity_tags: ['测试'] });
  gradientService.addMemory({ content: '测试记忆2', role: 'user', entity_tags: ['测试'] });

  const metrics = monitor.getMetrics();
  assert.equal(metrics.storage.layers['l1']?.count, 2);
  assert.equal(metrics.storage.total_gradient_count, 2);
  assert.ok((metrics.storage.layers['l1']?.usage_ratio ?? 0) > 0);
  assert.ok(
    'l1' in metrics.storage.layers && 'l2' in metrics.storage.layers,
    '默认配置各层均出现在监控中'
  );

  console.log('✅ 监控测试1通过：存储类指标读取正常，数据准确');
}

// 测试2：监控报表可正常输出，无报错
function testMonitorReportPrint() {
  const { monitor } = buildTestEnv();
  monitor.printReport();
  assert.ok(true, '报表输出正常无异常');

  console.log('✅ 监控测试2通过：监控报表输出正常');
}

// 测试3：双满场景自动淘汰，容量不超限
function testFullCapacityEviction() {
  const { gradientService } = buildTestEnv(); // L1上限3，L2上限3

  // 连续写入，达到迁移阈值自动执行整理，模拟真实运行流程
  for (let i = 0; i < 10; i++) {
    gradientService.addMemory({
      content: `批量写入第${i}条`,
      role: 'user',
      entity_tags: ['批量'],
      weight: 10 + i, // 权重递增，保证低权重先被淘汰
    });

    // 达到阈值就手动触发迁移，模拟真实整理流程
    const usage = gradientService.getUsage();
    if (usage.layers['l1']?.should_trigger_migration) {
      gradientService.migrateUp();
    }
  }

  const usageAfter = gradientService.getUsage();
  const l1Count = usageAfter.layers['l1']?.count ?? 0;
  const l2Count = usageAfter.layers['l2']?.count ?? 0;
  const totalCount = l1Count + l2Count;

  assert.ok(l1Count <= 3, 'L1不超过容量上限');
  assert.ok(l2Count <= 3, 'L2不超过容量上限');
  assert.ok(totalCount <= 6, '总容量不超过两层封顶值');
  assert.ok(totalCount > 0, '有记忆正常留存，未被全部淘汰');

  console.log('✅ 边界测试3通过：双满场景自动淘汰，容量严格封顶');
}

// 测试4：超长文本自动截断，不写入完整长内容
function testLongTextTruncate() {
  const { writer, gradientService } = buildTestEnv();
  // 前缀加入触发词，确保命中写入规则，再拼接超长内容
  const longText = '我是' + 'a'.repeat(1000);

  const result = writer.writeSingle({ content: longText, role: 'user' });
  assert.equal(result.success, true, '带有效信息的长文本应正常写入');

  const memory = gradientService.getMemoryById(result.memory_id!)!;
  assert.ok(memory.content.length < 600, '超长文本已截断，长度在阈值附近');
  assert.ok(memory.content.endsWith('...'), '截断后末尾带省略标记');

  console.log('✅ 边界测试4通过：超长文本自动截断，长度受控');
}

// 执行所有测试
function runMonitorBoundaryTests() {
  testMonitorStorageMetrics();
  testMonitorReportPrint();
  testFullCapacityEviction();
  testLongTextTruncate();

  console.log('\n🎉 监控与边界测试全部通过（4项）');
}

runMonitorBoundaryTests();

// 终端执行命令
// npx tsx src/permanent-memory/__tests__/monitor-boundary.test.ts
