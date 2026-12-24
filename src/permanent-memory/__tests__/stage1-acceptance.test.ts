// 全量验收测试
// 端到端模拟真实对话流程，逐项验证四大门禁指标与全链路联动效果
import assert from 'node:assert/strict';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../service/confidence-adapter.service.js';
import { MemoryCorrectionService } from '../service/memory-correction.service.js';
import { DialogWriterService } from '../service/dialog-writer.service.js';
import { DialogRetrieverService } from '../service/dialog-retriever.service.js';
import { MonitorService } from '../service/monitor.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import type { GradientLayerConfig } from '../types/gradient-layer.types.js';

function buildAcceptanceEnv() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);

  // 默认配置可能包含 l1/l2/l3 多层；验收用例只验证双层容量封顶，裁剪为 l1 + l2 并设容量 3
  const defaultL1 = DEFAULT_GRADIENT_CONFIG.layers.find((l) => l.layer_id === 'l1')!;
  const defaultL2 = DEFAULT_GRADIENT_CONFIG.layers.find((l) => l.layer_id === 'l2')!;
  const twoLayers: GradientLayerConfig[] = [
    { ...defaultL1, max_count: 3, lower_layer: null, upper_layer: 'l2' },
    { ...defaultL2, max_count: 3, lower_layer: 'l1', upper_layer: null },
  ];

  const gradientStore = new GradientMemoryStore({
    layers: twoLayers,
    migration: { enable_auto_trigger: false },
  });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);
  const confidenceAdapter = new ConfidenceAdapterService(gradientService);
  const correctionService = new MemoryCorrectionService(gradientService);
  const dialogWriter = new DialogWriterService(gradientService);
  const dialogRetriever = new DialogRetrieverService(gradientService, scheduler, confidenceAdapter);
  const monitor = new MonitorService(gradientService, permanentService);

  // 预置 1 条永久实体，作为最高真值基底
  permanentService.addEntity({
    entity_id: 'e_user',
    entity_type: 'person',
    entity_name: '用户',
    content: '用户是产品经理，常住上海',
    source_confirm_flag: true,
    confirm_context: '验收预置永久记忆',
    create_time: Date.now(),
    update_time: Date.now(),
  });

  return {
    permanentService,
    gradientService,
    scheduler,
    confidenceAdapter,
    correctionService,
    dialogWriter,
    dialogRetriever,
    monitor,
  };
}

function runStage1Acceptance() {
  console.log('🚀 开始全量验收联调\n');
  const env = buildAcceptanceEnv();
  const { dialogWriter, dialogRetriever, correctionService, gradientService, monitor } = env;

  // ========== 步骤1：多轮对话自动写入记忆 ==========
  console.log('--- 步骤1：多轮对话自动写入 ---');
  const dialogTurns = [
    { content: '我是产品经理，住在上海', role: 'user' as const },
    { content: '下周三要开项目评审会', role: 'user' as const, entity_tags: ['评审', '项目A'] },
    { content: '项目A原定下周五交付', role: 'user' as const, entity_tags: ['项目A', '交付'] },
    { content: '我喜欢喝咖啡', role: 'user' as const, entity_tags: ['咖啡', '偏好'] },
    { content: '下周要去北京出差', role: 'user' as const },
  ];

  const writeResult = dialogWriter.writeBatch(dialogTurns);
  console.log(`写入结果：成功${writeResult.success_count}条，失败${writeResult.fail_count}条`);

  // 触发迁移，模拟后台整理
  const usageBefore = gradientService.getUsage();
  if (usageBefore.layers['l1']?.should_trigger_migration) {
    gradientService.migrateUp();
  }
  const usageAfter = gradientService.getUsage();

  assert.ok(writeResult.success_count >= 3, '有效对话应正常写入记忆');
  assert.ok((usageAfter.layers['l2']?.count ?? 0) > 0, '写入达到阈值后触发迁移，L2产生记忆');
  console.log('✅ 步骤1通过：对话自动写入正常，容量触发迁移生效');

  // ========== 步骤2：检索规则与置信度分级验证 ==========
  console.log('\n--- 步骤2：统一检索与置信度分级验证 ---');

  // 2.1 调度层验证：永久记忆优先级最高，对应高置信等级
  const schedulerSearch = env.scheduler.search('用户');
  assert.ok(schedulerSearch.total > 0, '检索应命中永久记忆');
  assert.equal(schedulerSearch.items[0]!.source, 'permanent', '永久记忆优先级最高，排在首位');

  const schedulerAdapted = env.confidenceAdapter.adaptResult(schedulerSearch);
  assert.equal(schedulerAdapted.items[0]!.confidence_level, 'high', '永久记忆对应高置信等级');
  assert.ok(
    schedulerAdapted.items[0]!.content_with_confidence.includes('产品经理'),
    '永久记忆内容准确'
  );

  // 2.2 对话入口验证：提问自动触发检索，梯度记忆分级生效
  const gradientSearch = env.dialogRetriever.getContext('项目A什么时候交付？');
  assert.equal(gradientSearch.triggered, true, '提问类语句自动触发检索');
  assert.ok(gradientSearch.total > 0, '应命中梯度记忆');
  // 记忆已迁移至L2层，对应中置信等级，符合保真对应规则
  assert.ok(gradientSearch.formatted_text.includes('[中置信]'), 'L2梯度记忆标记为中置信');
  assert.ok(gradientSearch.formatted_text.includes('记忆内容使用规则'), '同步附带使用规范');

  console.log('✅ 步骤2通过：永久记忆优先级与高置信规则生效，对话自动检索与分级规则正常');

  // ========== 步骤3：记忆修正1轮生效 ==========
  console.log('\n--- 步骤3：对话式记忆修正验证 ---');
  const targetItem = gradientSearch.raw_items.find((i) => i.content.includes('下周五交付'));
  assert.ok(targetItem !== undefined, '找到待修正的目标记忆');

  const correctResult = correctionService.handleConversation(
    '不对，项目A应该是下周三交付',
    targetItem
  );
  assert.equal(correctResult.success, true, '修正操作执行成功');

  const afterCorrectSearch = dialogRetriever.getContext('项目A什么时候交付？');
  const hasNewContent = afterCorrectSearch.formatted_text.includes('下周三交付');
  assert.equal(hasNewContent, true, '修正后1轮内检索到新内容，立即生效');
  console.log('✅ 步骤3通过：记忆修正1轮生效，同步到检索链路');

  // ========== 步骤4：对话式遗忘操作验证 ==========
  console.log('\n--- 步骤4：对话式遗忘验证 ---');
  const forgetSearch = dialogRetriever.getContext('咖啡是什么？');
  assert.ok(forgetSearch.total > 0, '应命中相关记忆');

  const forgetItem = forgetSearch.raw_items[0];
  assert.ok(forgetItem.content.includes('喝咖啡'), '找到待遗忘的目标记忆');

  const forgetResult = correctionService.handleConversation('请忘记这段记忆', forgetItem);
  assert.equal(forgetResult.success, true, '遗忘操作执行成功');

  const afterForgetSearch = dialogRetriever.getContext('咖啡是什么？');
  const hasForgotten = afterForgetSearch.formatted_text.includes('喝咖啡');
  assert.equal(hasForgotten, false, '遗忘后的记忆低于权重阈值，不再被检索召回');
  console.log('✅ 步骤4通过：对话式遗忘操作生效，检索不再返回对应内容');

  // ========== 步骤5：无记忆场景不编造 ==========
  console.log('\n--- 步骤5：无匹配场景幻觉防控验证 ---');
  const noResultSearch = dialogRetriever.getContext('项目B的预算是多少？');
  assert.equal(noResultSearch.total, 0, '无匹配记忆时结果为空');
  assert.ok(noResultSearch.formatted_text.includes('禁止编造'), '无记忆场景强制注入禁编造规则');
  assert.ok(noResultSearch.formatted_text.includes('记不清楚'), '引导如实告知无印象');
  console.log('✅ 步骤5通过：无匹配场景不编造，幻觉防控机制生效');

  // ========== 步骤6：容量严格封顶验证 ==========
  console.log('\n--- 步骤6：容量封顶验证 ---');
  for (let i = 0; i < 20; i++) {
    dialogWriter.writeSingle({ content: `批量对话第${i}条，是测试内容`, role: 'user' });
    const usage = gradientService.getUsage();
    if (usage.layers['l1']?.should_trigger_migration) {
      gradientService.migrateUp();
    }
  }

  const finalUsage = gradientService.getUsage();
  const finalL1 = finalUsage.layers['l1']?.count ?? 0;
  const finalL2 = finalUsage.layers['l2']?.count ?? 0;
  assert.ok(finalL1 <= 3, 'L1容量始终不超过上限');
  assert.ok(finalL2 <= 3, 'L2容量始终不超过上限');
  assert.ok(finalUsage.total_count <= 6, '梯度记忆总容量严格封顶，无无限增长');
  console.log('✅ 步骤6通过：容量严格封顶，双满场景自动淘汰，无超限增长');

  // ========== 步骤7：监控基线数据输出 ==========
  console.log('\n--- 步骤7：监控基线数据 ---');
  const metrics = monitor.getMetrics();
  assert.ok(metrics.storage.permanent_count > 0, '永久记忆统计准确');
  assert.ok(metrics.storage.total_gradient_count > 0, '梯度记忆统计准确');
  const l1Usage = metrics.storage.layers['l1']?.usage_ratio ?? 0;
  assert.ok(l1Usage >= 0 && l1Usage <= 1, '使用率计算正常');
  monitor.printReport();
  console.log('✅ 步骤7通过：基础监控仪表正常，基线数据可读取');

  // Q5（v0.8.1）：原此处打印「全部达标 / MVP核心验收全部通过 / 主动编造率可控」等固定文案，
  // 这些不是本测试断言所能证明的（没有效果评测/编造率统计）——改为按断言覆盖范围如实描述，
  // 不再输出效果承诺类结论文本。
  console.log(
    '\n✅ 规则与接口回归断言全部通过（本测试仅证明步骤 1~7 的代码路径行为，不代表效果评测）'
  );
  console.log(
    '   说明：本测试的断言覆盖为——调用链可用、容量迁移按顺序执行、硬规则文本存在、修正后检索同步等；'
  );
  console.log('   真实的"准确率/编造率"等效果指标需要独立评测，不在本测试结论内。');
}

runStage1Acceptance();

// 终端执行
// npx tsx src/permanent-memory/__tests__/stage1-acceptance.test.ts
