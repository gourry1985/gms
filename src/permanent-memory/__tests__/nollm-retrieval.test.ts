/**
 * W18（v0.8.4 / 零 LLM 路径可用性）测试
 * - 写入侧：score 模式未命中触发词也写入（权重 ×0.7）、exclude 硬排除、gate 可回退
 * - 查询切词 + 粗标签补空维度（entity_tags kw: 前缀 / category_tags 直接粗标签）
 * - 小规模近义映射（近义扩展）
 * - conflict_filter 交互：粗标签不触发永久实体误过滤
 * - 迁移排序：低权重条目先被迁出（(weight, create_time) 升序）
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DialogWriterService } from '../service/dialog-writer.service.js';
import { DialogRetrieverService } from '../service/dialog-retriever.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { ConfidenceAdapterService } from '../service/confidence-adapter.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import { tokenizeQuery, buildCoarseTags } from '../service/query-tokenizer.js';
import { expandQuerySynonyms } from '../config/retrieval-synonyms.js';

function buildEnv(mutate?: (cfg: any) => void) {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG) as any;
  cfg.migration.enable_auto_trigger = false;
  mutate?.(cfg);
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  const writer = new DialogWriterService(service);
  return { store, service, writer };
}

function buildRetriever(mutate?: (cfg: any) => void) {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG) as any;
  cfg.migration.enable_auto_trigger = false;
  mutate?.(cfg);
  const gStore = new GradientMemoryStore(cfg);
  const gService = new GradientMemoryService(gStore);
  const pStore = new PermanentMemoryStore();
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);
  return { gService, pService, pStore, scheduler, retriever, writer };
}

/** 验证：score 模式未命中触发词仍写入，权重=初始 70×0.7=49；命中触发词保持 70 */
function testScoreModeWritesWithWeightFactor(): void {
  const { store, writer } = buildEnv();
  const r1 = writer.writeSingle({ content: '今天天气不错', role: 'user' });
  assert.equal(r1.success, true, '未命中触发词也写入（score 模式）');
  const i1 = store.getLayerStore('l1')!.getItemById(r1.memory_id!)!;
  assert.equal(i1.weight, 49, '未命中触发词的权重 = 70×0.7=49');
  const r2 = writer.writeSingle({ content: '我叫张三', role: 'user' });
  const i2 = store.getLayerStore('l1')!.getItemById(r2.memory_id!)!;
  assert.equal(i2.weight, 70, '命中触发词保持 70');
  console.log('✅ W18 测试1通过：score 模式未命中写入权重 49、命中保持 70');
}

/** 验证：exclude_keywords 仍硬排除（问候/情绪/无意义）；不改排除匹配规则 */
function testExcludeStillHard(): void {
  const { writer } = buildEnv();
  for (const content of ['你好呀', '好累啊', '嗯']) {
    const r = writer.writeSingle({ content, role: 'user' });
    assert.equal(r.success, false, `${content} 应被硬排除`);
    assert.equal(r.reason, 'exclude_filtered');
  }
  console.log('✅ W18 测试2通过：exclude 仍硬排除（exclude_filtered）');
}

/** 验证：gate 开关可回退旧硬门槛（未命中触发词 → trigger_filtered） */
function testGateFallback(): void {
  const { writer } = buildEnv((cfg) => {
    cfg.dialog_writer.trigger_mode = 'gate';
  });
  const r = writer.writeSingle({ content: '今天天气不错', role: 'user' });
  assert.equal(r.success, false);
  assert.equal(r.reason, 'trigger_filtered', 'gate 模式未命中触发词恢复到旧硬门槛');
  console.log('✅ W18 测试3通过：trigger_mode=gate 回退旧行为');
}

/** 验证：切词（中 2-gram + 停用词）与粗标签、近义扩展 */
function testTokenizerCoarseTagsSynonyms(): void {
  const tokens = tokenizeQuery('我家房子多大？');
  assert.ok(tokens.includes('房子'), '应包含 房子 bigram');
  assert.equal(tokens.includes('我家'), false, '停用词 我家 被过滤');
  const tags = buildCoarseTags('房子终于交钥匙了，89 平的小三居');
  assert.ok(tags.includes('房子'), '粗标签应包含 房子');
  const syn = expandQuerySynonyms('装修预算是多少？');
  assert.ok(syn.includes('预算') && syn.includes('花费'), '近义组扩展 预算→花费/费用/开销');
  console.log('✅ W18 测试4通过：切词/粗标签/近义扩展基本行为');
}

/** 验证：写入粗标签：category_tags 直接粗标签；entity_tags 为 kw: 前缀；显式标签不覆盖 */
function testCoarseTagsOnWrite(): void {
  const { store, writer } = buildEnv();
  const r = writer.writeSingle({ content: '医院说多喝水', role: 'user' });
  const item = store.getLayerStore('l1')!.getItemById(r.memory_id!)!;
  assert.ok(item.category_tags.length > 0, 'category_tags 应填粗标签');
  assert.ok(item.category_tags.includes('医院'), 'category_tags 含医院');
  assert.ok(item.entity_tags.length > 0, 'entity_tags 应填 kw: 粗标签');
  assert.ok(
    item.entity_tags.every((t) => t.startsWith('kw:')),
    'entity_tags 全部 kw: 前缀'
  );
  assert.ok(item.entity_tags.includes('kw:医院'));

  // 显式标签不覆盖
  const r2 = writer.writeSingle({
    content: '我喜欢周末去爬山',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: ['运动'],
    emotion_tags: ['positive'],
  });
  const i2 = store.getLayerStore('l1')!.getItemById(r2.memory_id!)!;
  assert.deepEqual(i2.entity_tags, ['爬山'], '调用方显式 entity_tags 保留');
  assert.deepEqual(i2.category_tags, ['运动'], '调用方显式 category_tags 保留');
  console.log('✅ W18 测试5通过：粗标签两列填写（kw: 前缀）且不覆盖显式标签');
}

/** 验证：conflict_filter 交互——永久实体「医院」存在时，含“医院”的梯度条目不被误过滤 */
function testConflicFilterNotFilterGradientWithKwPrefix(): void {
  const { gService, pService, writer, scheduler } = buildRetriever();
  // 永久实体 医院
  pService.addEntity({
    entity_id: 'perm_hospital',
    entity_type: 'place',
    entity_name: '医院',
    content: '常去的医院',
    source_confirm_flag: true,
    confirm_context: 'user confirm',
    create_time: 1,
    update_time: 1,
  });
  const r = writer.writeSingle({ content: '医院说多喝水', role: 'user' });
  assert.equal(r.success, true);
  const res = scheduler.search('医院', 5);
  assert.ok(res.total > 0, '不应因永久实体医院而下掉医院相关梯度条目');
  assert.ok(
    res.items.some((i) => i.content === '医院说多喝水'),
    '梯度条目应保留'
  );
  console.log('✅ W18 测试6通过：kw: 前缀使 conflict_filter 不误过滤梯度条目');
}

/** 验证：检索内部切词生效（不需要调用方传 features）——含房子的问句可召回房子记忆 */
function testRetrieverInternalTokenization(): void {
  const { gService, retriever } = buildRetriever();
  gService.addMemory({
    content: '房子终于交钥匙了，89 平的小三居，准备开始装修',
    role: 'user',
    category_tags: ['房子', '89'],
    entity_tags: ['kw:房子'],
    weight: 70,
  });
  const res = retriever.getContext('我家房子多大？', { force: true });
  assert.ok(res.total > 0, '内部切词使 我家房子多大 能召回 房子 记忆');
  console.log('✅ W18 测试7通过：纯规则 T2 查询内部切词后可命中');
}

/** 验证：迁移候选排序——低权重条目先被迁出到上层（(weight, create_time) 升序） */
function testMigrationLowWeightFirst(): void {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG) as any;
  cfg.migration.enable_auto_trigger = false;
  cfg.layers[0].max_count = 2;
  cfg.layers[0].trigger_threshold = 0.75;
  cfg.layers[0].stop_threshold = 0.5;
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  const low = service.addMemory({ content: '低权重条目', role: 'user', weight: 10 });
  const high = service.addMemory({ content: '高权重条目', role: 'user', weight: 90 });
  const res = service.migrateUp();
  assert.ok(res.migrated >= 1, '应触发迁移');
  const movedOldIds = res.mappings.map((m) => m.old_id);
  assert.ok(movedOldIds.includes(low), '低权重条目先被迁出');
  assert.equal(movedOldIds.includes(high), false, '高权重条目留在 L1');
  console.log('✅ W18 测试8通过：迁移候选 (weight, create_time) 升序——低权重先迁出');
}

function run(): void {
  testScoreModeWritesWithWeightFactor();
  testExcludeStillHard();
  testGateFallback();
  testTokenizerCoarseTagsSynonyms();
  testCoarseTagsOnWrite();
  testConflicFilterNotFilterGradientWithKwPrefix();
  testRetrieverInternalTokenization();
  testMigrationLowWeightFirst();
  console.log('\n🎉 W18 零 LLM 可用性测试全部通过（8项）');
}

run();
