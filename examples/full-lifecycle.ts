// 端到端生命周期示例：写入 → 迁移(提纯钩子) → 统一检索 → 置信度分级 → 修正 → 遗忘 → 无匹配兜底 → 时间线档案
// 运行方式：npx tsx examples/full-lifecycle.ts
// 纯内存运行，不依赖本地模型或外部服务
import {
  DEFAULT_GRADIENT_CONFIG,
  GradientMemoryStore,
  GradientMemoryService,
  PermanentMemoryStore,
  PermanentMemoryService,
  MemorySchedulerService,
  ConfidenceAdapterService,
  MemoryCorrectionService,
} from '../src/index.js';

function main() {
  // ========== 1. 小容量环境，便于演示迁移 ==========
  const config = structuredClone(DEFAULT_GRADIENT_CONFIG);
  const l1 = config.layers.find((l) => l.layer_id === 'l1')!;
  const l2 = config.layers.find((l) => l.layer_id === 'l2')!;
  const l3 = config.layers.find((l) => l.layer_id === 'l3')!;
  l1.max_count = 5;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.6;
  l2.max_count = 10;
  l3.max_count = 10;
  // 调低最低召回权重，让迁移后权重较低的 L2 条目也能在统一检索中展示
  config.scheduler.min_recall_weight = 5;

  const gradientStore = new GradientMemoryStore(config);
  const gradientService = new GradientMemoryService(gradientStore);
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);

  // 永久记忆锚点：最高置信、不参与衰减
  permanentService.addEntity({
    entity_id: 'e_user',
    entity_type: 'person',
    entity_name: '用户',
    content: '用户是产品经理，常住上海',
    source_confirm_flag: true,
    confirm_context: '用户明确确认',
    create_time: Date.now(),
    update_time: Date.now(),
  });

  // ========== 2. 写入 L1 活跃层 ==========
  for (let i = 1; i <= 4; i++) {
    gradientService.addMemory({
      content: `项目A原定下周五交付，第${i}次确认`,
      role: 'user',
      entity_tags: ['项目A', '交付'],
      emotion_tags: ['neutral'],
      weight: i * 10,
    });
  }
  console.log('1) L1 写入后容量:', gradientService.getUsage().layers['l1']);

  // ========== 3. 触发迁移（提纯由外部提供，这里用本地模拟钩子） ==========
  const migration = gradientService.migrateUp({
    purify: (item) => ({
      content: `【摘要】${item.content}`,
      weight: item.weight,
    }),
  });
  console.log('\n2) 迁移结果:', {
    migrated: migration.migrated,
    source_layer: migration.source_layer,
    target_layer: migration.target_layer,
    mappings: migration.mappings.map((m) => ({
      old_id: m.old_id,
      new_id: m.new_id,
      old_weight: m.old_weight,
      new_weight: m.new_weight,
      purified: m.purified,
      new_content: m.new_content,
    })),
  });

  // ========== 4. 统一检索（永久 + 梯度） ==========
  const scheduler = new MemorySchedulerService(permanentService, gradientService);
  const permanentHits = scheduler.search('用户');
  const gradientHits = scheduler.search('项目A');
  console.log('\n3) 统一检索（永久）:', {
    total: permanentHits.total,
    breakdown: permanentHits.breakdown,
    contents: permanentHits.items.map((i) => i.content),
  });
  console.log('   统一检索（项目A）:', {
    total: gradientHits.total,
    breakdown: gradientHits.breakdown,
  });

  // ========== 5. 置信度分级适配 ==========
  const confidenceAdapter = new ConfidenceAdapterService(gradientService);
  const adaptedPermanent = confidenceAdapter.adaptResult(permanentHits);
  const adaptedGradient = confidenceAdapter.adaptResult(gradientHits);

  console.log('\n4) 置信度分级示例:');
  for (const item of [...adaptedPermanent.items, ...adaptedGradient.items]) {
    console.log(`   [${item.confidence_level}] (${item.source}) ${item.content_with_confidence}`);
  }

  // ========== 6. 对话式修正：1 轮生效 ==========
  const correctionService = new MemoryCorrectionService(gradientService);
  const fixTarget = adaptedGradient.items.find((i) => i.source !== 'permanent');
  if (fixTarget) {
    const fixResult = correctionService.handleConversation(
      '不对，项目A应该是下周四交付',
      fixTarget
    );
    console.log('\n5) 修正结果:', {
      success: fixResult.success,
      action: fixResult.action,
      reply: fixResult.reply,
    });
    const afterFix = gradientService.search('下周四交付');
    console.log('   修正后检索「下周四交付」命中:', afterFix.items.length);
  }

  // ========== 7. 对话式遗忘 ==========
  const forgetUnified = scheduler.search('项目A');
  const forgetTarget = forgetUnified.items.find((i) => i.source !== 'permanent');
  if (forgetTarget) {
    const before = gradientService.getUsage().total_count;
    const forgetResult = correctionService.handleConversation('请忘记这段记忆', forgetTarget);
    const after = gradientService.getUsage().total_count;
    console.log('\n6) 遗忘结果:', {
      success: forgetResult.success,
      action: forgetResult.action,
      reply: forgetResult.reply,
      before_count: before,
      after_count: after,
    });
  }

  // ========== 8. 无匹配兜底 ==========
  const noMatchHits = scheduler.search('完全不存在的关键词XYZ');
  const noMatchAdapted = confidenceAdapter.adaptResult(noMatchHits);
  console.log('\n7) 无匹配兜底话术:', noMatchAdapted.no_result_reply);

  // ========== 9. 时间线记忆档案（交给外部 AI） ==========
  const finalGradient = gradientService.search('项目A');
  const archive = gradientService.formatMemoriesForPrompt(finalGradient.items);
  console.log('\n8) 给外部 AI 的时间线记忆档案:\n' + archive);
}

main();
