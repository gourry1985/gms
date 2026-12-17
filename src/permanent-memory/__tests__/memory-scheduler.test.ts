// [2026-12-08 AI 新增] Day5 任务一：统一检索调度层专项测试 (1~5)
// [2026-12-08 AI 新增] Day5 任务二： 跨域冲突过滤专项测试 (6~7)
// [2026-12-08 AI 新增] Day5 任务三： 结构一致性专项测试 (8)
// 验证统一入口、优先级排序、同源去重、数量上限四项核心能力
import assert from 'node:assert/strict';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';
import type { UnifiedMemoryItem } from '../types/memory-scheduler.types.js';

/**
 * 测试辅助：快速构造一个已确认的永久实体
 * 补全所有必填字段，对齐 addEntity 入参要求
 */
function buildTestEntity(id: string, name: string, content: string): CoreEntity {
  return {
    entity_id: id,
    entity_type: 'general',
    entity_name: name,
    content: content,
    source_confirm_flag: true,
    confirm_context: '测试场景手动确认',
    create_time: Date.now(),
    update_time: Date.now(),
  };
}

// 测试1：空查询直接返回空结果，不执行无意义检索
function testEmptyQuery() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore();
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  const result = scheduler.search('');
  assert.equal(result.total, 0);
  assert.equal(result.items.length, 0);
  assert.equal(result.breakdown.permanent, 0);
  assert.equal(result.breakdown.l1, 0);
  assert.equal(result.breakdown.l2, 0);

  console.log('✅ 调度测试1通过：空查询返回空结果');
}

// 测试2：仅命中永久记忆时，结果正常返回，优先级最高
function testOnlyPermanentHit() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore();
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  permanentService.addEntity(buildTestEntity('e_zhangsan', '张三', '张三是产品经理'));

  const result = scheduler.search('张三');
  assert.equal(result.total, 1);
  assert.equal(result.items[0]!.source, 'permanent');
  assert.equal(result.items[0]!.fidelity_level, 'high');
  assert.equal(result.breakdown.permanent, 1);

  console.log('✅ 调度测试2通过：仅永久记忆命中时返回正常');
}

// 测试3：仅命中梯度记忆时，L1优先于L2，同源去重生效
function testOnlyGradientHit() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 10, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  // 写入L1
  gradientService.addMemory({
    content: '上周聊过项目进度',
    role: 'user',
    entity_tags: ['项目'],
    source_dialog_id: 'd1',
    weight: 50,
  });

  // 手动写入一条同源的L2，模拟已迁移的记忆
  gradientStore.addL2Item({
    memory_id: 'l2_test',
    content: '聊过项目进度',
    role: 'user',
    entity_tags: ['项目'],
    category_tags: [],
    emotion_tag: 'neutral',
    weight: 40,
    fidelity_level: 'medium',
    create_time: Date.now(),
    original_pointer: gradientStore.getL1List()[0]!.memory_id,
    source_dialog_id: 'd1',
  });

  const result = scheduler.search('项目');
  // 同源去重后只返回1条，且是L1版本
  assert.equal(result.total, 1);
  assert.equal(result.items[0]!.source, 'l1');
  assert.equal(result.items[0]!.fidelity_level, 'medium_high');

  console.log('✅ 调度测试3通过：梯度记忆同源去重生效，L1优先');
}

// 测试4：两类记忆同时命中且无冲突，永久记忆排在最前面
function testPermanentPriority() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 10, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  permanentService.addEntity(buildTestEntity('e_lisi', '李四', '李四是开发工程师'));
  // 梯度记忆内容含「李四」可被检索命中，但实体标签为「工作」，和永久实体不重名，不触发冲突过滤
  gradientService.addMemory({
    content: '李四昨天说项目要延期',
    role: 'user',
    entity_tags: ['工作'],
    source_dialog_id: 'd2',
    weight: 60,
  });

  // 用「李四」检索，两边都能命中，且无实体标签冲突
  const result = scheduler.search('李四');
  assert.equal(result.total, 2, '无冲突时应同时返回永久+梯度共2条');
  // 第一条必须是永久记忆
  assert.equal(result.items[0]!.source, 'permanent');
  // 第二条是梯度记忆
  assert.equal(result.items[1]!.source, 'l1');

  console.log('✅ 调度测试4通过：永久记忆优先级最高，排在最前');
}



// 测试5：召回数量不超过 top_n 上限
function testTopNLimit() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 20, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  // 写入10条梯度记忆
  for (let i = 1; i <= 10; i++) {
    gradientService.addMemory({
      content: `测试记忆${i}`,
      role: 'user',
      entity_tags: ['测试'],
      source_dialog_id: `d${i}`,
      weight: i * 10,
    });
  }

  const result = scheduler.search('测试', 3);
  assert.equal(result.total, 3);
  assert.equal(result.items.length, 3);

  console.log('✅ 调度测试5通过：召回数量遵守top_n上限');
}

// [2026-12-08 AI 新增] Day5 任务二：跨域冲突过滤专项测试
// 测试6：梯度记忆与永久实体冲突时，自动过滤冲突的梯度条目
function testConflictFilter() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 10, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  // 写入永久实体：王五
  permanentService.addEntity(buildTestEntity('e_wangwu', '王五', '王五是测试工程师'));
  
  // 梯度记忆1：实体标签=王五，和永久实体重名，会触发冲突过滤
  gradientService.addMemory({
    content: '王五说下周提交测试报告',
    role: 'user',
    entity_tags: ['王五'],
    source_dialog_id: 'd1',
    weight: 60,
  });
  // 梯度记忆2：实体标签=工作，和永久实体不重名，不会被过滤
  gradientService.addMemory({
    content: '王五负责项目测试工作',
    role: 'user',
    entity_tags: ['工作'],
    source_dialog_id: 'd2',
    weight: 50,
  });

  // 用「王五」检索，永久实体命中，两条梯度记忆内容都命中
  const result = scheduler.search('王五');
  
  // 预期：永久1条 + 不冲突的梯度1条 = 共2条；带王五标签的梯度被过滤
  assert.equal(result.total, 2);
  assert.equal(result.breakdown.permanent, 1);
  assert.equal(result.breakdown.l1, 1);
  
  // 验证返回的梯度条目是标签为「工作」的那条，不是标签为「王五」的冲突条
  const gradientItem = result.items.find(i => i.source === 'l1');
  assert.ok(gradientItem?.entity_tags.includes('工作'));
  assert.ok(!gradientItem?.entity_tags.includes('王五'));

  console.log('✅ 调度测试6通过：冲突梯度条目被自动过滤');
}


// 测试7：无冲突场景下，梯度记忆正常返回，过滤逻辑不影响正常结果
function testNoConflictNormal() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 10, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  // 永久实体：赵六
  permanentService.addEntity(buildTestEntity('e_zhaoliu', '赵六', '赵六是产品经理'));
  // 梯度记忆：完全不相关的主题
  gradientService.addMemory({
    content: '周末去爬山',
    role: 'user',
    entity_tags: ['周末', '爬山'],
    source_dialog_id: 'd1',
    weight: 50,
  });

  const result = scheduler.search('周末');
  // 只命中梯度记忆，永久不命中，正常返回
  assert.equal(result.total, 1);
  assert.equal(result.items[0]!.source, 'l1');

  console.log('✅ 调度测试7通过：无冲突场景下梯度记忆正常返回');
}

// [2026-12-08 AI 新增] Day5 任务二：增量结束

// [2026-12-08 AI 新增] Day5 任务三：结构一致性专项测试
// 测试8：所有来源返回的条目格式统一，字段完整
function testUnifiedFormatConsistency() {
  const permanentStore = new PermanentMemoryStore();
  const permanentService = new PermanentMemoryService(permanentStore);
  const gradientStore = new GradientMemoryStore({ l1_max_count: 10, l2_max_count: 20 });
  const gradientService = new GradientMemoryService(gradientStore);
  const scheduler = new MemorySchedulerService(permanentService, gradientService);

  // 构造永久记忆 1 条
  permanentService.addEntity(buildTestEntity('e_test', '测试实体', '测试实体内容'));

  // L1 独立记忆 1 条
  gradientService.addMemory({
    content: 'L1测试记忆',
    role: 'user',
    entity_tags: ['测试'],
    source_dialog_id: 'd1',
    weight: 50,
  });

  // L2 独立记忆 1 条（原始指针独立，和L1不同源，不会触发去重）
  gradientStore.addL2Item({
    memory_id: 'l2_format_test',
    content: 'L2测试记忆',
    role: 'user',
    entity_tags: ['测试'],
    category_tags: [],
    emotion_tag: 'neutral',
    weight: 40,
    fidelity_level: 'medium',
    create_time: Date.now(),
    original_pointer: 'l2_original_independent', // 独立原始指针，和L1不重复
    source_dialog_id: 'd2',
  });

  const result = scheduler.search('测试');
  assert.equal(result.total, 3, '三类来源各命中1条，共3条');

  // 逐个验证必填字段，所有来源都必须包含
  for (const item of result.items) {
    assert.ok(item.item_id !== undefined, `${item.source} 来源缺少必填字段: item_id`);
    assert.ok(item.content !== undefined, `${item.source} 来源缺少必填字段: content`);
    assert.ok(item.source !== undefined, `${item.source} 来源缺少必填字段: source`);
    assert.ok(item.fidelity_level !== undefined, `${item.source} 来源缺少必填字段: fidelity_level`);
    assert.ok(item.entity_tags !== undefined, `${item.source} 来源缺少必填字段: entity_tags`);
    assert.ok(item.weight !== undefined, `${item.source} 来源缺少必填字段: weight`);
    assert.ok(item.original_pointer !== undefined, `${item.source} 来源缺少必填字段: original_pointer`);
    assert.ok(Array.isArray(item.entity_tags), `${item.source} 来源 entity_tags 必须是数组`);
    assert.ok(typeof item.weight === 'number', `${item.source} 来源 weight 必须是数字`);
  }

  console.log('✅ 调度测试8通过：所有来源返回格式统一，字段完整');
}

// [2026-12-08 AI 新增] Day5 任务三：增量结束


// 执行所有调度测试
function runSchedulerTests() {
  testEmptyQuery();
  testOnlyPermanentHit();
  testOnlyGradientHit();
  testPermanentPriority();
  testTopNLimit();
  // 任务二：跨域冲突过滤专项测试
  testConflictFilter();
  testNoConflictNormal();
  // 任务三：结构一致性专项测试
  testUnifiedFormatConsistency();
  console.log('\n🎉 统一检索调度层测试全部通过（7项）');
}

runSchedulerTests();


// 终端执行命令
// npx tsx src/permanent-memory/__tests__/memory-scheduler.test.ts