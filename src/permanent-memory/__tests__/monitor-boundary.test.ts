// [2026-12-10 AI 新增] Day11 异常兜底+监控+边界场景专项测试
import assert from 'node:assert/strict';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MonitorService } from '../service/monitor.service.js';
import { DialogWriterService } from '../service/dialog-writer.service.js';

function buildTestEnv() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 3, l2_max_count: 3 }); // 小容量便于测试边界
  const gradientService = new GradientMemoryService(gradientStore);
  const monitor = new MonitorService(gradientService, permanentService);
  const writer = new DialogWriterService(gradientService);
  return { permanentService, gradientService, monitor, writer };
}

// 测试1：监控指标可正常读取，存储类数据准确
function testMonitorStorageMetrics() {
  const { gradientService, monitor } = buildTestEnv();
  gradientService.addMemory({ content: '测试记忆1', role: 'user', entity_tags: ['测试'], source_dialog_id: 'd1' });
  gradientService.addMemory({ content: '测试记忆2', role: 'user', entity_tags: ['测试'], source_dialog_id: 'd2' });

  const metrics = monitor.getMetrics();
  assert.equal(metrics.storage.l1_count, 2);
  assert.equal(metrics.storage.total_gradient_count, 2);
  assert.ok(metrics.storage.l1_usage_rate > 0);

  console.log('✅ 监控测试1通过：存储类指标读取正常，数据准确');
}

// 测试2：监控报表可正常输出，无报错
function testMonitorReportPrint() {
  const { monitor } = buildTestEnv();
  // 不报错即为通过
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
      source_dialog_id: `d${i}`,
      weight: 10 + i, // 权重递增，保证低权重先被淘汰
    });

    // 达到阈值就手动触发迁移，模拟真实整理流程
    const usage = gradientService.getUsage();
    if (usage.should_trigger_migration) {
      gradientService.migrateToL2();
    }
  }

  const l1Count = gradientService.getL1List().length;
  const l2Count = gradientService.getL2List().length;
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