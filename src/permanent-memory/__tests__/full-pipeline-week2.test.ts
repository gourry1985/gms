// [2026-12-09 AI 新增] Day8 任务三：第二周全链路端到端联调测试
// 验证：数据构造 → 统一检索 → 置信度适配 → 三类操作（加固/遗忘/修正） → 二次检索验证 完整闭环
import assert from 'node:assert/strict';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../service/confidence-adapter.service.js';
import { MemoryCorrectionService } from '../service/memory-correction.service.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';

/** 测试辅助：构造永久实体 */
function buildTestEntity(id: string, name: string, content: string): CoreEntity {
  return {
    entity_id: id,
    entity_type: 'general',
    entity_name: name,
    content,
    source_confirm_flag: true,
    confirm_context: '联调测试场景',
    create_time: Date.now(),
    update_time: Date.now(),
  };
}

function runFullPipelineTest() {
  console.log('🚀 开始第二周全链路联调测试（覆盖加固/遗忘/修正三类操作）\n');

  // ========== 步骤1：全链路环境初始化 ==========
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 10, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);
  const confidenceAdapter = new ConfidenceAdapterService(gradientService);
  const correctionService = new MemoryCorrectionService(gradientService);

  console.log('✅ 步骤1：全链路模块初始化完成，配置读取正常');

  // ========== 步骤2：构造测试基准数据 ==========
  permanentService.addEntity(buildTestEntity('e_project', '项目A', '项目A是核心产品迭代项目'));
  // 构造三条梯度记忆，分别用于验证加固、遗忘、修正
  const boostMemoryId = gradientService.addMemory({
    content: '项目A下周启动需求评审',
    role: 'user',
    entity_tags: ['评审', '排期'],
    source_dialog_id: 'd1',
    weight: 50,
  });
  const forgetMemoryId = gradientService.addMemory({
    content: '项目A原定使用旧方案',
    role: 'user',
    entity_tags: ['方案', '旧版'],
    source_dialog_id: 'd2',
    weight: 50,
  });
  const correctMemoryId = gradientService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['交付', '排期'],
    source_dialog_id: 'd3',
    weight: 50,
  });

  console.log('✅ 步骤2：测试数据构造完成（永久实体1条 + 梯度记忆3条）');

  // ========== 步骤3：统一检索调度验证 ==========
  const searchResult = scheduler.search('项目A');
  assert.equal(searchResult.total, 4, '应命中1条永久记忆 + 3条梯度记忆，共4条');
  assert.equal(searchResult.items[0]!.source, 'permanent', '第一条应为永久记忆，优先级最高');
  assert.equal(searchResult.breakdown.permanent, 1);
  assert.equal(searchResult.breakdown.l1, 3);

  console.log('✅ 步骤3：统一检索正常，永久记忆优先级生效，分层结构正确');

  // ========== 步骤4：置信度分级适配验证 ==========
  const adaptedResult = confidenceAdapter.adaptResult(searchResult);
  assert.equal(adaptedResult.total, 4);
  assert.equal(adaptedResult.items[0]!.confidence_level, 'high', '永久记忆对应高置信');
  assert.equal(adaptedResult.items[1]!.confidence_level, 'medium_high', 'L1对应中高置信');
  assert.ok(adaptedResult.usage_guideline.length > 0, '应附带大模型使用规则');
  assert.ok(adaptedResult.no_result_reply.length > 0, '应附带无结果兜底话术');

  console.log('✅ 步骤4：置信度适配正常，分级规则生效');

  // ========== 步骤5：对话式加固操作验证 ==========
  const boostTarget = searchResult.items.find(i => i.item_id === boostMemoryId)!;
  const boostResult = correctionService.handleConversation('对就是这个，记牢一点', boostTarget);
  assert.equal(boostResult.success, true);
  assert.equal(boostResult.action, 'boost');
  assert.ok(boostResult.reply.length > 0, '应返回自然话术回复');

  // 验证权重已提升
  const boostedMemory = gradientService.getMemoryById(boostMemoryId)!;
  assert.equal(boostedMemory.weight, 60, '加固后权重50+10=60');

  // 再次检索验证加固后记忆正常召回
  const afterBoostSearch = scheduler.search('项目A');
  const boostItem = afterBoostSearch.items.find(i => i.item_id === boostMemoryId);
  assert.ok(boostItem !== undefined, '加固后的记忆正常召回，不影响检索');

  console.log('✅ 步骤5：对话式加固操作生效，权重提升，检索正常');

  // ========== 步骤6：对话式遗忘操作验证 ==========
  const forgetTarget = searchResult.items.find(i => i.item_id === forgetMemoryId)!;
  const forgetResult = correctionService.handleConversation('请忘记这段记忆', forgetTarget);
  assert.equal(forgetResult.success, true);
  assert.equal(forgetResult.action, 'forget');
  assert.ok(forgetResult.reply.length > 0, '应返回自然话术回复');

  // 验证权重已降至阈值以下
  const forgottenMemory = gradientService.getMemoryById(forgetMemoryId)!;
  assert.equal(forgottenMemory.weight, 5, '遗忘后权重降至5，低于召回阈值');

  // 再次检索验证遗忘记忆不再返回
  const afterForgetSearch = scheduler.search('项目A');
  const forgetItem = afterForgetSearch.items.find(i => i.item_id === forgetMemoryId);
  assert.equal(forgetItem, undefined, '遗忘后的记忆低于权重阈值，不再被召回');
  assert.equal(afterForgetSearch.total, 3, '遗忘后剩余1条永久 + 2条梯度，共3条');

  console.log('✅ 步骤6：对话式遗忘操作生效，权重降级，检索不再返回');

  // ========== 步骤7：对话式修正操作验证 ==========
  const correctTarget = afterForgetSearch.items.find(i => i.item_id === correctMemoryId)!;
  const correctionResult = correctionService.handleConversation(
    '不对，项目A应该是下周三交付',
    correctTarget
  );
  assert.equal(correctionResult.success, true);
  assert.equal(correctionResult.action, 'correct');
  assert.ok(correctionResult.reply.length > 0, '应返回自然话术回复');

  // 验证内容已更新，权重按公式重置
  const updatedMemory = gradientService.getMemoryById(correctMemoryId)!;
  assert.ok(updatedMemory.content.includes('下周三交付'), '记忆内容应已更新为新表述');
  assert.equal(updatedMemory.weight, 70, '修正后权重按标准公式重置为初始值');

  console.log('✅ 步骤7：对话式修正操作生效，内容更新，权重重置');

  // ========== 步骤8：全链路最终验证 ==========
  const finalSearch = scheduler.search('项目A');
  const finalAdapted = confidenceAdapter.adaptResult(finalSearch);

  assert.equal(finalAdapted.total, 3, '最终结果：1条永久 + 2条有效梯度');
  const finalCorrectItem = finalAdapted.items.find(i => i.item_id === correctMemoryId)!;
  assert.ok(finalCorrectItem.content_with_confidence.includes('下周三交付'), '修正后内容同步到全链路');
  assert.equal(finalCorrectItem.confidence_level, 'medium_high', '置信度规则持续生效');

  console.log('✅ 步骤8：全链路最终验证通过，三类操作效果全部同步到检索与置信度层');

  console.log('\n🎉 第二周全链路联调测试通过（加固/遗忘/修正全覆盖），主流程完整闭环');
}

runFullPipelineTest();


// 执行命令
// npx tsx src/permanent-memory/__tests__/full-pipeline-week2.test.ts