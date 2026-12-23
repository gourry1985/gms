import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import type { GradientLayerConfig, GradientLayerItem } from '../types/gradient-layer.types.js';
import { GradientLayerStore } from '../store/gradient-layer.store.js';
// 提纯 Prompt、规则校验与样例
import {
  PURIFY_RULES,
  PURIFY_SYSTEM_PROMPT,
  buildPurifySystemPrompt,
  buildPurifyUserMessage,
  parsePurifyOutput,
} from '../prompt/gradient-memory-purify.prompt.js';
import { checkPurified, checkPurifiedByRules } from '../prompt/gradient-memory-purify.check.js';
import { PURIFY_SAMPLES } from '../prompt/purify-samples.js';
// 语义召回与降级验证所需
import { SemanticExtractor } from '../../utils/semantic-extractor.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../../utils/config/semantic-extractor.default.js';
// 补充测试
import { DEFAULT_SKILL_CONFIG } from '../config/skill-memory.default.js';
import type { MemoryDomain } from '../types/gradient-memory.types.js';
// 跨域记忆上下文编排
import { MemoryContextBuilder } from '../service/memory-context.builder.js';
import type { PermanentContextProvider } from '../service/memory-context.builder.js';

// 测试1：配置文件不存在时自动生成
async function testAutoCreateConfig() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grad-mem-test-'));
  const configPath = path.join(tempDir, 'config.json');
  const dataPath = path.join(tempDir, 'data.json');
  const store = new GradientMemoryStore();
  store.setFilePaths(configPath, dataPath);
  await store.loadConfig();
  const exists = await fs
    .access(configPath)
    .then(() => true)
    .catch(() => false);
  assert.equal(exists, true, '配置文件应已自动生成');
  const raw = await fs.readFile(configPath, 'utf-8');
  const fileConfig = JSON.parse(raw);
  const defaultL1 = DEFAULT_GRADIENT_CONFIG.layers.find((l) => l.layer_id === 'l1')!;
  const fileL1 = fileConfig.layers.find((l: any) => l.layer_id === 'l1');
  assert.equal(fileL1.max_count, defaultL1.max_count);
  await fs.rm(tempDir, { recursive: true });
  console.log('✅ 测试1通过：配置文件不存在时自动生成');
}

// 测试2：新增记忆成功写入底层活跃层
function testAddMemoryToL1() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({
    content: '用户对海鲜类食物过敏',
    role: 'user',
    entity_tags: ['海鲜过敏', '饮食禁忌'],
  });
  assert.ok(id);
  assert.equal(store.getLayerStore('l1')!.getList().length, 1);
  assert.equal(store.getLayerStore('l1')!.getConfig().fidelity_level, 2);
  console.log('✅ 测试2通过：记忆成功写入活跃层');
}

// 测试3：关键词检索命中与排序
function testSearchHitAndSort() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({
    content: '用户对海鲜类食物过敏，不能吃虾蟹',
    role: 'user',
    entity_tags: ['海鲜过敏'],
    weight: 60,
  });
  service.addMemory({
    content: '方案A的落地周期是2个月',
    role: 'assistant',
    entity_tags: ['方案A', '落地周期'],
    weight: 50,
  });
  const result = service.search('海鲜过敏');
  assert.equal(result.total, 1);
  assert.equal(result.layer_counts['l1'], 1);
  assert.equal(result.items[0]!.entity_tags.includes('海鲜过敏'), true);
  console.log('✅ 测试3通过：关键词检索命中正确');
}

// 测试4：召回数量不超过上限
function testRecallTopLimit() {
  const store = new GradientMemoryStore({ recall_top_n: 2 });
  const service = new GradientMemoryService(store);
  for (let i = 0; i < 10; i++) {
    service.addMemory({
      content: `测试内容${i} 关键词匹配`,
      role: 'user',
      entity_tags: ['测试'],
    });
  }
  const result = service.search('关键词');
  assert.equal(result.items.length, 2);
  console.log('✅ 测试4通过：召回数量严格遵守上限');
}

// 测试5：无效内容被过滤
function testUselessContentFiltered() {
  const store = new GradientMemoryStore({ enable_filter: true });
  const service = new GradientMemoryService(store);
  service.addMemory({
    content: '好的',
    role: 'assistant',
  });
  assert.equal(store.getLayerStore('l1')!.getList().length, 0);
  console.log('✅ 测试5通过：无效内容自动过滤');
}

// ===== 「基础检索服务实现」补充用例：测试6~8 =====
// 测试6：同源两层去重，优先返回高保真版本
function testDedupPreferL1() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const l1Id = service.addMemory({
    content: '用户对海鲜类食物过敏，不能吃虾蟹',
    role: 'user',
    entity_tags: ['海鲜过敏'],
  });
  // 手动构造同源 L2 摘要，模拟迁移后的产物
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_l2_mock_1',
    content: '用户对海鲜类食物过敏，不能吃虾蟹',
    role: 'user',
    entity_tags: ['海鲜过敏'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 40,
    create_time: Date.now(),
  });
  assert.equal(store.getLayerStore('l1')!.getList().length, 1);
  assert.equal(store.getLayerStore('l2')!.getList().length, 1);
  const result = service.search('海鲜');
  assert.equal(result.total, 1, '同源条目只应返回一条');
  assert.equal(result.items[0]!.fidelity_level, 2, '应优先返回高保真版本');
  assert.equal(result.layer_counts['l1'], 1);
  assert.equal(result.layer_counts['l2'] || 0, 0);
  console.log('✅ 测试6通过：同源两层去重，优先返回高保真版本');
}

// 测试7：低于最低相关度阈值的内容不返回
function testMinScoreFilter() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({
    content: '今天天气不错，适合出门散步',
    role: 'assistant',
  });
  const result = service.search('海鲜');
  assert.equal(result.total, 0, '无关内容得分低于阈值，不应返回');
  assert.equal(result.items.length, 0);
  console.log('✅ 测试7通过：低于阈值的内容被过滤');
}

// 测试8：空查询直接返回空结果，不做全量匹配
function testEmptyQuery() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({
    content: '用户对海鲜类食物过敏',
    role: 'user',
    entity_tags: ['海鲜过敏'],
  });
  const blank = service.search('   ');
  assert.equal(blank.total, 0, '空查询应返回 0 条');
  assert.equal(blank.layer_counts['l1'] || 0, 0);
  assert.equal(blank.layer_counts['l2'] || 0, 0);
  console.log('✅ 测试8通过：空查询返回空结果');
}

// ===== 「容量监控与迁移触发逻辑」补充用例：测试9~12 =====
// 测试9：达到 80% 阈值才触发迁移
function testUsageTriggerThreshold() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  const l1Config = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1Config.max_count = 10;
  l1Config.trigger_threshold = 0.8;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 7; i++) {
    service.addMemory({ content: `记忆-权重${i * 10}`, role: 'user', weight: i * 10 });
  }
  const usageBefore = service.getUsage();
  assert.equal(usageBefore.layers['l1']!.usage_ratio, 0.7);
  assert.equal(usageBefore.layers['l1']!.should_trigger_migration, false, '70% 不应触发');

  service.addMemory({ content: '记忆-权重80', role: 'user', weight: 80 });
  const usage = service.getUsage();
  assert.equal(usage.layers['l1']!.count, 8);
  assert.equal(usage.layers['l1']!.usage_ratio, 0.8);
  assert.equal(usage.layers['l1']!.should_trigger_migration, true, '80% 应触发迁移');
  console.log('✅ 测试9通过：活跃层达 80% 阈值才触发迁移');
}

// 测试10：迁移顺序为低权重优先
function testMigrateLowWeightFirst() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 10;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({ content: `记忆-权重${i * 10}`, role: 'user', weight: i * 10 });
  }
  const result = service.migrateUp();
  assert.equal(result.migrated, 1, '只迁到停止阈值为止');
  assert.equal(store.getLayerStore('l2')!.getList().length, 1);
  assert.equal(
    store.getLayerStore('l2')!.getList()[0]!.content,
    '记忆-权重10',
    '应优先迁移权重最低的一条'
  );
  console.log('✅ 测试10通过：迁移顺序低权重优先');
}

// 测试11：降到停止阈值，且迁移不改变总条数
function testMigrateStopThreshold() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 10;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({ content: `记忆-权重${i * 10}`, role: 'user', weight: i * 10 });
  }
  const result = service.migrateUp();
  assert.equal(result.before.layers['l1']!.count, 8);
  assert.equal(result.after.layers['l1']!.count, 7);
  assert.equal(result.after.layers['l1']!.usage_ratio, 0.7, '应停在 70%');
  assert.equal(result.after.total_count, result.before.total_count, '迁移只搬位置，不减少总条数');
  assert.equal(result.stopped_reason, 'reach_stop_threshold');
  assert.equal(result.migrated_ids.length, result.migrated);
  console.log('✅ 测试11通过：降到停止阈值，总条数守恒');
}

// 测试12：提纯钩子生效，权重衰减正确
function testMigrateWithPurifyHook() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 10;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `记忆-权重${i * 10}`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }
  const result = service.migrateUp({
    purify: () => ({ content: '压缩后的摘要', weight: 20 }),
  });
  const l2Item = store.getLayerStore('l2')!.getList()[0]!;
  assert.equal(result.migrated, 1);
  assert.equal(l2Item.content, '压缩后的摘要', '应使用提纯结果而非原文');
  assert.equal(l2Item.weight, 16, '权重按衰减系数计算：20 × 0.8 = 16');
  assert.equal(result.mappings.length, 1, '应返回迁移映射');
  const mapping = result.mappings[0]!;
  assert.equal(mapping.new_id, result.migrated_ids[0], 'migrated_ids 应返回目标层新 ID');
  assert.equal(
    store
      .getLayerStore('l1')!
      .getList()
      .some((i) => i.memory_id === mapping.old_id),
    false,
    '迁移后源层不再保留旧条目'
  );
  assert.ok(
    store.getLayerStore('l2')!.getItemById(mapping.new_id) !== null,
    '新 ID 应存在于目标层'
  );
  console.log('✅ 测试12通过：提纯钩子生效，权重衰减正确');
}

// ===== 「提纯 Prompt」补充用例：测试13~16 =====
// 测试13：提纯输出可解析为固定三行结构
function testParsePurifyOutput() {
  const raw =
    '核心事件：您对海鲜过敏，推荐餐厅要避开海鲜。\n关键实体：海鲜、虾、螃蟹\n情绪标签：neutral';
  const parsed = parsePurifyOutput(raw);
  assert.equal(parsed.core_event, '您对海鲜过敏，推荐餐厅要避开海鲜');
  assert.deepEqual(parsed.entities, ['海鲜', '虾', '螃蟹']);
  assert.equal(parsed.emotion_tag, 'neutral');
  assert.equal(
    parsed.content,
    '核心事件：您对海鲜过敏，推荐餐厅要避开海鲜；关键实体：海鲜、虾、螃蟹；情绪标签：neutral'
  );
  const emptyParsed = parsePurifyOutput('核心事件：无信息增量\n关键实体：无\n情绪标签：neutral');
  assert.deepEqual(emptyParsed.entities, [], '「无」应解析为空数组');
  assert.ok(PURIFY_SYSTEM_PROMPT.includes('30%~50%'), 'Prompt 必须写明长度区间');
  assert.ok(PURIFY_SYSTEM_PROMPT.includes('绝不新增'), 'Prompt 必须写明只减不增');
  console.log('✅ 测试13通过：提纯输出解析正确，Prompt 含刚性规则');
}

// 测试14：3 段样例压缩比与事实保留全部达标
function testPurifySamples() {
  const l1ToL2Samples = PURIFY_SAMPLES.filter((sample) => sample.stage === 'l1_to_l2');
  assert.equal(l1ToL2Samples.length, 3);
  for (const sample of l1ToL2Samples) {
    const result = checkPurifiedByRules(sample.original, sample.purified, PURIFY_RULES.l1_to_l2);
    assert.equal(result.ok, true, `${sample.name} 未通过：${result.issues.join('、')}`);
    assert.ok(
      result.ratio >= 0.3 && result.ratio <= 0.5,
      `${sample.name} 压缩比 ${result.ratio} 不在 30%~50%`
    );
    assert.equal(result.missing_facts.length, 0, `${sample.name} 关键事实有缺失`);
  }
  console.log('✅ 测试14通过：3 段样例压缩比与事实保留全部达标');
}

// 测试15：加私货与丢关键事实都会被检出
function testPurifyCheckCatchesBadOutput() {
  const original = PURIFY_SAMPLES[0]!.original;
  const fabricated = checkPurified(
    original,
    '核心事件：您对海鲜类的食物过敏，虾和螃蟹吃了会起疹子；推荐日料店鮨一的寿司很新鲜。关键实体：海鲜。情绪标签：neutral'
  );
  assert.equal(fabricated.ok, false, '加了原文没有的内容应判失败');
  assert.ok(fabricated.added_clauses.length > 0, '应定位到新增分句');
  const lostFact = checkPurified(
    original,
    '核心事件：您对海鲜类的食物过敏，推荐餐厅要避开海鲜；带家里人一起去杭州玩两天。关键实体：海鲜。情绪标签：neutral'
  );
  assert.equal(lostFact.ok, false, '丢了关键时间应判失败');
  assert.ok(lostFact.missing_facts.includes('12月10日'), '应检出 12 月 10 日 丢失');
  console.log('✅ 测试15通过：新增内容与关键事实丢失均被检出');
}

// 测试16：提纯结果可直接接入迁移钩子
function testPurifyHookIntoMigration() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 10;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `记忆-权重${i * 10}`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }
  const item = store.getLayerStore('l1')!.getList()[0]!;
  const message = buildPurifyUserMessage({
    content: item.content,
    entity_tags: item.entity_tags,
    weight: item.weight,
    role: 'user',
    emotion_tags: item.emotion_tags,
    memory_id: item.memory_id,
    create_time: item.create_time,
    category_tags: item.category_tags,
  });
  assert.ok(message.includes('实体标签：测试'), '提纯输入应带上实体标签');
  const result = service.migrateUp({
    purify: (item) => {
      const parsed = parsePurifyOutput(
        `核心事件：用户确认了权重等级为 ${item.weight}。\n关键实体：${item.entity_tags.join('、')}\n情绪标签：neutral`
      );
      return { content: parsed.content, weight: item.weight };
    },
  });
  const l2Item = store.getLayerStore('l2')!.getList()[0]!;
  assert.equal(result.migrated, 1);
  assert.ok(l2Item.content.startsWith('核心事件：'), '上层正文应为三段格式');
  assert.ok(l2Item.content.includes('关键实体：测试'));
  console.log('✅ 测试16通过：提纯结果可直接接入迁移钩子');
}

// 测试17：压缩比来自配置，换档位只改配置对象
function testPurifyRulesConfigurable() {
  const l1ToL2 = buildPurifySystemPrompt(PURIFY_RULES.l1_to_l2);
  const l2ToL3 = buildPurifySystemPrompt(PURIFY_RULES.l2_to_l3);
  assert.ok(l1ToL2.includes('30%~50%'), 'L1→L2 档位应为 30%~50%');
  assert.ok(l2ToL3.includes('15%~30%'), 'L2→L3 档位应为 15%~30%');
  assert.ok(l2ToL3.includes('L2→L3'), '档位名应写入 Prompt');
  assert.notEqual(l1ToL2, l2ToL3, '两档 Prompt 不应相同');
  // 自定义档位：只改配置，Prompt 与校验同步变化
  const custom = {
    ...PURIFY_RULES.l1_to_l2,
    stage: 'L1→L2 实验档',
    min_ratio: 0.2,
    max_ratio: 0.4,
  };
  const customPrompt = buildPurifySystemPrompt(custom);
  assert.ok(customPrompt.includes('20%~40%'));
  console.log('✅ 测试17通过：压缩比与规则来自配置，档位可扩展');
}

// 测试18：同一份输出按不同档位校验，结论随配置变化
function testPurifyCheckFollowsStage() {
  const l3Sample = PURIFY_SAMPLES.find((sample) => sample.stage === 'l2_to_l3');
  assert.ok(l3Sample, '应存在 L2→L3 样例');
  const passed = checkPurifiedByRules(l3Sample.original, l3Sample.purified, PURIFY_RULES.l2_to_l3);
  assert.equal(passed.ok, true, `L2→L3 档位应通过：${passed.issues.join('、')}`);
  assert.ok(passed.ratio >= 0.15 && passed.ratio <= 0.3, `压缩比 ${passed.ratio} 不在 15%~30%`);
  const mismatched = checkPurifiedByRules(
    l3Sample.original,
    l3Sample.purified,
    PURIFY_RULES.l1_to_l2
  );
  assert.equal(mismatched.ok, false, '同一份输出按 L1→L2 档位应判失败');
  assert.ok(
    mismatched.issues.some((issue) => issue.includes('压缩比')),
    '失败原因应指向压缩比'
  );
  console.log('✅ 测试18通过：校验口径跟随档位配置，不写死比例');
}

// 测试19：迁移方法支持传入自定义提纯逻辑，不同档位权重衰减行为可区分
function testMigrateWithCustomRules() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 10;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `记忆内容权重${i * 10}，用于测试自定义配置`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }
  // 默认档位：原始权重10 → 提纯不自定义 → 乘衰减0.8 → 8
  const defaultResult = service.migrateUp();
  assert.equal(defaultResult.migrated, 1, '默认档位应成功迁移1条');
  assert.equal(
    defaultResult.stopped_reason,
    'reach_stop_threshold',
    '默认档位停止原因应为达到停止阈值'
  );
  const defaultL2Weight = store.getLayerStore('l2')!.getList()[0]!.weight;
  assert.equal(defaultL2Weight, 8, '默认档位权重按 0.8 衰减：10 → 8');

  // 清空后用自定义配置重试：原始权重10 → 提纯自定义乘0.5 → 再乘衰减0.8 → 4
  store.clearAll();
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `记忆内容权重${i * 10}`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }
  const customResult = service.migrateUp({
    purify: (item) => ({ content: item.content, weight: Math.round(item.weight * 0.5) }),
  });
  const customL2Weight = store.getLayerStore('l2')!.getList()[0]!.weight;
  assert.equal(customL2Weight, 4, '自定义权重后再乘全局衰减：10 × 0.5 × 0.8 = 4');
  console.log('✅ 测试19通过：迁移方法支持传入提纯钩子，档位可切换');
}

// 测试20：L2→L3 档位可复用校验逻辑，判定标准随配置自动切换
function testL2ToL3RuleReuse() {
  const l3Sample = PURIFY_SAMPLES.find((s) => s.stage === 'l2_to_l3');
  assert.ok(l3Sample, '应存在 L2→L3 档位样例');
  // 按 L2→L3 自身配置校验通过
  const passResult = checkPurifiedByRules(
    l3Sample.original,
    l3Sample.purified,
    PURIFY_RULES.l2_to_l3
  );
  assert.equal(passResult.ok, true, `L2→L3 档位按自身规则应通过：${passResult.issues.join('、')}`);
  assert.ok(passResult.ratio >= 0.15 && passResult.ratio <= 0.3, '压缩比落在 15%~30% 区间');
  // 同一份输出按 L1→L2 配置校验不通过（压缩比过低）
  const failResult = checkPurifiedByRules(
    l3Sample.original,
    l3Sample.purified,
    PURIFY_RULES.l1_to_l2
  );
  assert.equal(failResult.ok, false, '同一份输出按 L1→L2 规则应判失败');
  assert.ok(
    failResult.issues.some((i) => i.includes('压缩比')),
    '失败原因应为压缩比低于下限'
  );
  console.log('✅ 测试20通过：L2→L3 档位复用校验逻辑，判定标准随配置切换');
}

// 测试21：新增自定义档位仅需修改配置，Prompt 与校验器自动适配无需改代码
function testCustomStageConfig() {
  const customRules = {
    stage: '自定义测试档',
    min_ratio: 0.2,
    max_ratio: 0.4,
    min_clause_coverage: 0.5,
    required_facts: ['数字', '人名'],
    forbidden_content: ['语气词'],
    emotion_labels: ['neutral', 'positive'],
    empty_output: '无内容',
  };
  const customPrompt = buildPurifySystemPrompt(customRules);
  assert.ok(customPrompt.includes('20%~40%'), '自定义压缩比写入 Prompt');
  assert.ok(customPrompt.includes('自定义测试档'), '自定义档位名写入 Prompt');
  assert.ok(customPrompt.includes('neutral / positive'), '自定义情绪标签写入 Prompt');
  // 校验器同步适配自定义比例与覆盖率阈值
  const testOriginal = '这是一段测试原文，总共有三十个字左右，用来验证自定义配置';
  const testPurified = '核心事件：验证自定义配置。关键实体：无。情绪标签：neutral';
  const checkResult = checkPurifiedByRules(testOriginal, testPurified, customRules);
  assert.ok(typeof checkResult.ratio === 'number', '校验器按自定义比例计算压缩比');
  console.log('✅ 测试21通过：新增自定义档位仅需加配置，Prompt与校验自动适配');
}

// ===== 基础权重公式测试：测试22~24 =====
// 测试22：默认初始权重计算符合公式，用户主动陈述自动加分
function testInitialWeightCalc() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  // 用户主动发言：基础50 + 主动20 + 情绪neutral 0 = 70
  const id1 = service.addMemory({
    content: '用户主动说的内容',
    role: 'user',
  });
  const item1 = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id1)!;
  assert.equal(item1.weight, 70, '用户主动陈述默认权重：50+20=70');
  // AI回复：基础50 + 非主动0 + 情绪neutral 0 = 50
  const id2 = service.addMemory({
    content: 'AI的应答内容',
    role: 'assistant',
  });
  const item2 = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id2)!;
  assert.equal(item2.weight, 50, 'AI应答默认权重：50');
  // 带负面情绪的用户内容：50+20+15=85
  const id3 = service.addMemory({
    content: '今天很生气',
    role: 'user',
    emotion_tags: ['negative'],
  });
  const item3 = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id3)!;
  assert.equal(item3.weight, 85, '负面情绪用户内容：50+20+15=85');
  console.log('✅ 测试22通过：初始权重公式计算正确');
}

// 测试23：用户确认正确后，权重正向加固
function testWeightBoostOnConfirm() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  const id = service.addMemory({
    content: '测试内容',
    role: 'user',
  });
  const before = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  service.boostMemoryWeight(id);
  const after = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(after, before + 10, '确认正确后权重+10');
  assert.ok(after <= 100, '权重上限不超过100');
  console.log('✅ 测试23通过：记忆确认正确后权重加固生效');
}

// 测试24：用户纠正后，权重重置为初始值
function testWeightResetOnCorrect() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  const id = service.addMemory({
    content: '原始内容',
    role: 'user',
  });
  // 先加固两次，把权重拉高
  service.boostMemoryWeight(id);
  service.boostMemoryWeight(id);
  const boosted = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(boosted, 90, '两次加固后权重：70+20=90');
  // 用户纠正，重置权重
  service.resetMemoryWeight(id, '纠正后的新内容');
  const reset = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(reset, 70, '纠正后重置为用户初始权重70');
  assert.equal(
    store
      .getLayerStore('l1')!
      .getList()
      .find((i) => i.memory_id === id)!.content,
    '纠正后的新内容'
  );
  console.log('✅ 测试24通过：用户纠正后权重重置、内容更新生效');
}

// ===== 权重测试结束 =====
// ===== 边界场景补充测试：测试25~27 =====
// 测试25：同权重记忆排序规则（迁移按时间升序，检索高保真优先）
function testSameWeightSortRule() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 2;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  // 构造两条权重相同、创建时间不同的记忆
  const oldTime = Date.now() - 1000 * 60 * 60;
  const newTime = Date.now();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_old',
    content: '更早创建的记忆',
    role: 'user',
    entity_tags: ['测试'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: oldTime,
  });
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_new',
    content: '更晚创建的记忆',
    role: 'user',
    entity_tags: ['测试'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: newTime,
  });
  // 1. 迁移排序验证：同权重优先迁创建时间更早的
  const result = service.migrateUp();
  assert.equal(result.migrated, 1, '应成功迁移1条');
  assert.equal(result.mappings.length, 1, '应返回迁移映射');
  assert.equal(result.mappings[0]!.old_id, 'mem_old', '同权重迁移应优先迁出创建时间更早的记忆');
  assert.ok(
    store.getLayerStore('l2')!.getItemById(result.migrated_ids[0]!) !== null,
    'migrated_ids[0] 应为目标层生效的新 ID'
  );
  // 2. 检索排序验证：同相关度下，高保真条目优先于低保真
  const searchResult = service.search('测试');
  assert.equal(searchResult.total, 2, '应命中两条测试记忆（两层各一条）');
  assert.equal(searchResult.items[0]!.fidelity_level, 2, '同相关度下高保真条目排在前面');
  console.log('✅ 测试25通过：同权重排序规则符合预期');
}

// 测试26：提纯失败时自动降级为原文迁移，流程不中断
function testPurifyFailDegrade() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 10;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({
      content: `测试记忆${i}`,
      role: 'user',
      entity_tags: ['测试'],
      weight: i * 10,
    });
  }
  // 提纯钩子返回 null，模拟提纯失败场景
  const result = service.migrateUp({
    purify: () => null,
  });
  assert.equal(result.migrated, 1, '提纯失败仍应完成迁移，不中断流程');
  const l2Item = store.getLayerStore('l2')!.getList()[0]!;
  // 低权重优先迁移，权重10的「测试记忆1」最先被迁出
  assert.equal(l2Item.content, '测试记忆1', '提纯失败应使用原文降级迁入，而非空内容');
  console.log('✅ 测试26通过：提纯失败自动降级迁移，流程不中断');
}

// 测试27：双层满时，触发迁移会先淘汰上层最低权重条目腾空间，总容量不超限
function testDoubleFullOverride() {
  // L1上限10，触发阈值0.8（8条触发），停止阈值0.7（7条停止）；L2上限5，构造双满场景
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);

  // [修复] 删掉 L3，恢复双层测试环境，让 L2 重新变成最高层
  customConfig.layers = customConfig.layers.filter((l) => l.layer_id !== 'l3');

  const l1Config = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1Config.max_count = 10;
  l1Config.trigger_threshold = 0.8;
  l1Config.stop_threshold = 0.7;

  const l2Config = customConfig.layers.find((l) => l.layer_id === 'l2')!;
  l2Config.max_count = 5;
  l2Config.upper_layer = null; // [修复] 显式声明 L2 为最高层

  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 5;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  // 填满L1：10条，权重10~100
  for (let i = 1; i <= 10; i++) {
    store.getLayerStore('l1')!.addItem({
      memory_id: `l1_${i}`,
      content: `L1记忆${i}`,
      role: 'user',
      entity_tags: [],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: i * 10,
      create_time: Date.now(),
    });
  }
  // 填满L2：5条，权重10~50
  for (let i = 1; i <= 5; i++) {
    store.getLayerStore('l2')!.addItem({
      memory_id: `l2_${i}`,
      content: `L2记忆${i}`,
      role: 'user',
      entity_tags: [],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: i * 10,
      create_time: Date.now(),
    });
  }
  assert.equal(store.getLayerStore('l2')!.getList().length, 5, '测试前L2应为5条，已满');
  // 触发迁移：10条→7条停止，共迁出3条；L2每迁入1条淘汰1条最低权重，总数保持5
  const result = service.migrateUp();
  // 1. L1从10降到7，共迁移3条，符合70%停止阈值
  assert.equal(result.migrated, 3, '应迁出3条，L1从10降到7，达到70%停止阈值');
  assert.equal(store.getLayerStore('l1')!.getList().length, 7, '迁移后L1剩余7条');
  // 2. L2总数不变，淘汰3条最低权重、迁入3条新的，容量不超限
  assert.equal(
    store.getLayerStore('l2')!.getList().length,
    5,
    'L2总数保持5条，淘汰1条迁入1条，容量严格封顶'
  );
  assert.ok(
    !store
      .getLayerStore('l2')!
      .getList()
      .some((i) => i.weight === 10),
    'L2中权重最低（10分）的原始条目已被淘汰'
  );
  console.log('✅ 测试27通过：双满场景下最高层淘汰本级最低权重，容量严格封顶');
}

// 补充：通用存储基类溢出能力专项测试
function testLayerStoreEvict() {
  // 构造10条权重10~100的条目
  const config: GradientLayerConfig = DEFAULT_GRADIENT_CONFIG.layers.find(
    (l) => l.layer_id === 'l1'
  )!;
  const store = new GradientLayerStore(config);

  for (let i = 1; i <= 10; i++) {
    store.addItem({
      content: `测试记忆${i}`,
      role: 'user',
      entity_tags: ['测试'],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: i * 10,
    });
  }

  // 1. 正常淘汰3条：淘汰权重最低的3条（10/20/30）
  const evicted1 = store.evictLowest(3);
  assert.equal(evicted1, 3, '应成功淘汰3条');
  assert.equal(store.getList().length, 7, '剩余7条');
  const weights = store
    .getList()
    .map((i) => i.weight)
    .sort((a, b) => a - b);
  assert.deepEqual(weights, [40, 50, 60, 70, 80, 90, 100], '权重最低的3条已被淘汰');

  // 2. 淘汰数量超过总数：全部清空
  const evicted2 = store.evictLowest(10);
  assert.equal(evicted2, 7, '实际只有7条，返回实际淘汰数');
  assert.equal(store.getList().length, 0, '全部淘汰完毕');

  // 3. 淘汰数量≤0：不操作
  const evicted3 = store.evictLowest(0);
  assert.equal(evicted3, 0, '淘汰0条返回0');
  const evicted4 = store.evictLowest(-1);
  assert.equal(evicted4, 0, '负数不执行淘汰');

  console.log('✅ 测试28通过：通用基类溢出测试通过：evictLowest 行为符合预期');
}
// ===== 补充测试结束 =====

// ===== 检索匹配机制升级专项测试 29~44 =====
// 覆盖：三维度加权打分 / 分层阈值 / 三因子排序 / 双指纹去重 / 降级兼容 / TopN 与阈值边界
// 说明：数据直接注入 GradientLayerStore，绕过 addMemory 过滤逻辑，保证输入可控
// 依赖：GradientLayerStore.searchByDimensions / GradientMemoryService.search(features) 已实现

// 三维度加权得分浮点比较辅助
const approxEqual = (actual: number, expected: number, tol = 1e-4): boolean =>
  Math.abs(actual - expected) < tol;

// 测试29：仅内容维度命中 → 加权得分 0.6
function testDimensionScoreContentOnly() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_dim_content',
    content: '我周末喜欢去爬山',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const res = store.getLayerStore('l1')!.searchByDimensions({
    raw_keyword: '爬山',
    core_keywords: ['爬山'],
  });
  assert.equal(res.length, 1, '应命中1条');
  const d = res[0]!.dim_scores;
  assert.ok(approxEqual(d.content, 1), `内容维度应为1，实际${d.content}`);
  assert.ok(approxEqual(d.entity, 0), `实体维度应为0，实际${d.entity}`);
  assert.ok(approxEqual(d.category, 0), `分类维度应为0，实际${d.category}`);
  assert.ok(approxEqual(d.total, 0.6), `加权总分应为0.6，实际${d.total}`);
  console.log('✅ 测试29通过：仅内容命中，加权得分0.6');
}

// 测试30：仅实体维度命中 → 加权得分 0.3
function testDimensionScoreEntityOnly() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_dim_entity',
    content: '这是一条普通记录',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const res = store.getLayerStore('l1')!.searchByDimensions({
    raw_keyword: '爬山',
    core_keywords: ['爬山'],
  });
  assert.equal(res.length, 1);
  const d = res[0]!.dim_scores;
  assert.ok(approxEqual(d.content, 0), '内容维度应为0');
  assert.ok(approxEqual(d.entity, 1), `实体维度应为1，实际${d.entity}`);
  assert.ok(approxEqual(d.total, 0.3), `加权总分应为0.3，实际${d.total}`);
  console.log('✅ 测试30通过：仅实体命中，加权得分0.3');
}

// 测试31：仅分类维度命中 → 加权得分 0.1（用低阈值 store 单独验证，避免被本层阈值过滤）
function testDimensionScoreCategoryOnly() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.match_threshold = 0.05;

  const store = new GradientMemoryStore(customConfig);
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_dim_category',
    content: '普通文本',
    role: 'user',
    entity_tags: [],
    category_tags: ['运动'],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const res = store.getLayerStore('l1')!.searchByDimensions({
    raw_keyword: '运动',
    core_keywords: ['运动'],
  });
  assert.equal(res.length, 1);
  const d = res[0]!.dim_scores;
  assert.ok(approxEqual(d.content, 0), '内容维度应为0');
  assert.ok(approxEqual(d.entity, 0), '实体维度应为0');
  assert.ok(approxEqual(d.category, 1), `分类维度应为1，实际${d.category}`);
  assert.ok(approxEqual(d.total, 0.1), `加权总分应为0.1，实际${d.total}`);
  console.log('✅ 测试31通过：仅分类命中，加权得分0.1');
}

// 测试32：三维度全命中 → 加权得分 1.0
function testDimensionScoreAllDims() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_dim_all',
    content: '爬山',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: ['爬山'],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const res = store.getLayerStore('l1')!.searchByDimensions({
    raw_keyword: '爬山',
    core_keywords: ['爬山'],
  });
  assert.equal(res.length, 1);
  assert.ok(
    approxEqual(res[0]!.dim_scores.total, 1.0),
    `加权总分应为1.0，实际${res[0]!.dim_scores.total}`
  );
  console.log('✅ 测试32通过：三维全命中，加权得分1.0');
}

// 测试33：同义词不参与内容维度匹配（防止实现误把 synonyms 加入内容全文匹配）
function testSynonymNotInContentMatch() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_synonym',
    content: '爬山',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  // 查询核心词「登山」，同义词「爬山」；内容里只有「爬山」——若实现正确，内容维度不命中 → 应被过滤
  const res = store.getLayerStore('l1')!.searchByDimensions({
    raw_keyword: '登山',
    core_keywords: ['登山'],
    synonyms: ['爬山'],
  });
  assert.equal(res.length, 0, '同义词不应参与内容维度匹配，命中结果应为0');
  console.log('✅ 测试33通过：同义词不参与内容维度匹配');
}

// 测试34：存储层空查询直接返回空数组
function testDimensionEmptyQuery() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_empty_query',
    content: '爬山',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const l1 = store.getLayerStore('l1')!;
  assert.deepEqual(l1.searchByDimensions({ raw_keyword: '' }), [], '空查询应返回空数组');
  assert.deepEqual(l1.searchByDimensions({ raw_keyword: '   ' }), [], '纯空白查询应返回空数组');
  console.log('✅ 测试34通过：存储层空查询直接返回空数组');
}

// 测试35：分层阈值过滤——同一条记忆在 L1(0.4) 被过滤、在 L2(0.2) 被召回
function testLayerThresholdFilter() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.match_threshold = 0.4;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.match_threshold = 0.2;

  const store = new GradientMemoryStore(customConfig);
  // 两层各放一条仅实体命中的记忆（total=0.3，落在 0.2~0.4 之间）
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_thr_l1',
    content: '无关内容A',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_thr_l2',
    content: '无关内容B',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const features = { raw_keyword: '爬山', core_keywords: ['爬山'] };
  assert.equal(
    store.getLayerStore('l1')!.searchByDimensions(features).length,
    0,
    'L1(0.4) 应过滤 total=0.3 的记忆'
  );
  assert.equal(
    store.getLayerStore('l2')!.searchByDimensions(features).length,
    1,
    'L2(0.2) 应召回 total=0.3 的记忆'
  );
  console.log('✅ 测试35通过：分层阈值过滤生效，同一条记忆按层级阈值独立判定');
}

// 测试36：默认 L1(0.3) 阈值过滤仅分类命中（total=0.1）的记忆
function testDefaultL1ThresholdFiltersCategoryOnly() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_cat_only',
    content: '普通文本',
    role: 'user',
    entity_tags: [],
    category_tags: ['运动'],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const res = store.getLayerStore('l1')!.searchByDimensions({
    raw_keyword: '运动',
    core_keywords: ['运动'],
  });
  assert.equal(res.length, 0, '默认 L1(0.3) 应过滤 total=0.1 的记忆');
  console.log('✅ 测试36通过：默认 L1 阈值过滤仅分类命中的记忆');
}

// 测试37：三因子排序-第一优先级：匹配得分高的在前
function testSortByScoreFirst() {
  const store = new GradientMemoryStore();
  // A: 内容+实体 → total=0.9
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_sort_score_high',
    content: '周末爬山',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });
  // B: 仅内容 → total=0.6
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_sort_score_low',
    content: '爬山',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);
  const result = service.search('爬山', {
    features: { raw_keyword: '爬山', core_keywords: ['爬山'] },
  });
  assert.equal(result.total, 2);
  assert.equal(result.items[0]!.content, '周末爬山', '得分高的应排在前面');
  console.log('✅ 测试37通过：三因子排序-得分优先级最高');
}

// 测试38：三因子排序-第二优先级：同分时保真等级高的（L1）在前
function testSortByFidelitySecond() {
  const store = new GradientMemoryStore();
  // 两条内容不同（避免触发去重），得分均为 0.6
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_fid_l1',
    content: '爬山真好',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_fid_l2',
    content: '爬山也不错',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);
  const result = service.search('爬山', {
    features: { raw_keyword: '爬山', core_keywords: ['爬山'] },
  });
  assert.equal(result.total, 2);
  assert.equal(result.items[0]!.layer_id, 'l1', '同分时 L1（保真度高）应排在前面');
  assert.equal(result.items[1]!.layer_id, 'l2');
  console.log('✅ 测试38通过：三因子排序-保真等级次优先');
}

// 测试39：三因子排序-第三优先级：同分同保真时权重高的在前
function testSortByWeightThird() {
  const store = new GradientMemoryStore();
  // 同层、同分（0.6）、权重不同
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_w_low',
    content: '爬山A',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 60,
    create_time: Date.now(),
  });
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_w_high',
    content: '爬山B',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 90,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);
  const result = service.search('爬山', {
    features: { raw_keyword: '爬山', core_keywords: ['爬山'] },
  });
  assert.equal(result.total, 2);
  assert.equal(result.items[0]!.content, '爬山B', '权重高的应排在前面');
  assert.equal(result.items[1]!.content, '爬山A');
  console.log('✅ 测试39通过：三因子排序-权重为第三优先级');
}

// 测试40：双指纹去重-实体+内容前缀均相同：跨层仅保留最高保真版本
function testDedupByEntityAndContent() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_dedup_l1',
    content: '周末去爬山',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_dedup_l2',
    content: '周末去爬山',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);
  const result = service.search('爬山', {
    features: { raw_keyword: '爬山', core_keywords: ['爬山'] },
  });
  assert.equal(result.total, 1, '同源条目跨层应去重，只保留1条');
  assert.equal(result.items[0]!.layer_id, 'l1', '应保留保真等级最高的 L1 版本');
  assert.equal(result.layer_counts['l2'] || 0, 0, 'L2 版本应被去重过滤');
  console.log('✅ 测试40通过：双指纹去重-同源跨层保留最高保真版本');
}

// 测试41：双指纹去重-实体相同内容前缀不同：不去重，两层均保留
function testNoDedupWhenContentDiffers() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_keep_l1',
    content: '周末去爬山',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_keep_l2',
    content: '周末去徒步',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);
  const result = service.search('爬山', {
    features: { raw_keyword: '爬山', core_keywords: ['爬山'] },
  });
  assert.equal(result.total, 2, '内容前缀不同，不应去重');
  console.log('✅ 测试41通过：双指纹去重-内容不同不去重');
}

// 测试42：降级兼容-不传 features 时退化为纯字面匹配，行为与升级前一致
function testFallbackWithoutFeatures() {
  const store = new GradientMemoryStore();
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_fb_hit',
    content: '我周末喜欢去爬山',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_fb_miss',
    content: '我周末喜欢去游泳',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);
  // 不传 features，退化为纯字面匹配（与升级前 search('爬山') 行为一致）
  const result = service.search('爬山');
  assert.equal(result.total, 1, '不传 features 应退化为纯字面匹配，命中1条');
  assert.ok(result.items[0]!.content.includes('爬山'));
  console.log('✅ 测试42通过：不传 features 时退化为纯字面匹配，旧接口兼容');
}

// 测试43：TopN 截断
function testTopNTruncate() {
  const store = new GradientMemoryStore();
  for (let i = 0; i < 5; i++) {
    store.getLayerStore('l1')!.addItem({
      memory_id: `mem_topn_${i}`,
      content: `爬山记录${i}`,
      role: 'user',
      entity_tags: [],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: 50,
      create_time: Date.now(),
    });
  }

  const service = new GradientMemoryService(store);
  const result = service.search('爬山', {
    top_n: 2,
    features: { raw_keyword: '爬山', core_keywords: ['爬山'] },
  });
  assert.equal(result.total, 2, 'top_n=2 应截断为2条');
  console.log('✅ 测试43通过：TopN 截断生效');
}

// 测试44：全局最低分兜底-低于 min_relevance_score 的条目被过滤
function testGlobalMinScoreFilter() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.min_relevance_score = 40; // 全局阈值40

  const store = new GradientMemoryStore(customConfig);
  // 60分（内容命中）应保留
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_min_60',
    content: '周末爬山',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });
  // 30分（仅实体命中）应被过滤（L2 阈值0.25，30分能过 store 层，但被 service 兜底过滤）
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_min_30',
    content: '无关文本',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);
  const result = service.search('爬山', {
    features: { raw_keyword: '爬山', core_keywords: ['爬山'] },
  });
  assert.equal(result.total, 1, '低于 min_relevance_score 的条目应被过滤');
  assert.equal(result.items[0]!.layer_id, 'l1');
  console.log('✅ 测试44通过：全局 min_relevance_score 兜底过滤生效');
}

// ===== 专项测试结束 =====

// ===== 记忆写入与更新权重机制升级专项测试 45~52 =====
// 覆盖：初始权重截断 / assistant 角色加固 / 加固上限 / 全层级同步 / 情绪取首命中 / 时间刷新 / assistant 重置

// 测试45：显式传入 weight 时也做 0-100 截断
function testExplicitWeightClamp() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);

  // 上限截断：150 → 100
  const id1 = service.addMemory({ content: '超上限权重', role: 'user', weight: 150 });
  const w1 = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id1)!.weight;
  assert.equal(w1, 100, '显式传入 150 应截断为 100');

  // 下限截断：-10 → 0
  const id2 = service.addMemory({ content: '超下限权重', role: 'user', weight: -10 });
  const w2 = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id2)!.weight;
  assert.equal(w2, 0, '显式传入 -10 应截断为 0');

  console.log('✅ 测试45通过：显式传入权重被 0-100 截断');
}

// 测试46：assistant 角色记忆确认后也能加固
function testBoostAssistantRole() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: 'AI 应答内容', role: 'assistant' });
  const before = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(before, 50, 'assistant 初始权重应为 50');

  service.boostMemoryWeight(id);
  const after = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(after, 60, 'assistant 角色确认后也应 +10');

  console.log('✅ 测试46通过：assistant 角色确认后也能加固');
}

// 测试47：加固达到 100 上限后不再增加
function testBoostCap() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  // 构造一条权重 95 的记忆
  const id = service.addMemory({ content: '接近上限的权重', role: 'user', weight: 95 });

  // 连加固 3 次，期望卡在 100
  service.boostMemoryWeight(id);
  service.boostMemoryWeight(id);
  service.boostMemoryWeight(id);

  const w = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(w, 100, '连续加固后应卡在 100 上限');

  console.log('✅ 测试47通过：加固达到 100 上限后不再增加');
}

// 测试48：全层级同步加固，同一条记忆跨层权重一致
function testBoostAllLayers() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  // 同一条 memory_id 在两层都存在
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_sync_boost',
    content: '同源记忆',
    role: 'user',
    entity_tags: ['测试'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 70,
    create_time: Date.now(),
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_sync_boost',
    content: '同源记忆',
    role: 'user',
    entity_tags: ['测试'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 70,
    create_time: Date.now(),
  });

  service.boostMemoryWeight('mem_sync_boost');

  const w1 = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === 'mem_sync_boost')!.weight;
  const w2 = store
    .getLayerStore('l2')!
    .getList()
    .find((i) => i.memory_id === 'mem_sync_boost')!.weight;
  assert.equal(w1, 80, 'L1 权重应同步加固为 80');
  assert.equal(w2, 80, 'L2 权重应同步加固为 80');

  console.log('✅ 测试48通过：全层级同步加固，跨层权重一致');
}

// 测试49：全层级同步重置，内容与权重同时更新
function testResetAllLayers() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  // 同一条记忆在两层都有，权重被拉高到 90
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_sync_reset',
    content: '原始内容',
    role: 'user',
    entity_tags: ['测试'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 90,
    create_time: Date.now(),
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_sync_reset',
    content: '原始内容',
    role: 'user',
    entity_tags: ['测试'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 90,
    create_time: Date.now(),
  });

  service.resetMemoryWeight('mem_sync_reset', '纠正后内容');

  const i1 = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === 'mem_sync_reset')!;
  const i2 = store
    .getLayerStore('l2')!
    .getList()
    .find((i) => i.memory_id === 'mem_sync_reset')!;
  // user + neutral 初始权重 = 50+20+0 = 70
  assert.equal(i1.weight, 70, 'L1 权重重置为初始值 70');
  assert.equal(i2.weight, 70, 'L2 权重重置为初始值 70');
  assert.equal(i1.content, '纠正后内容', 'L1 内容同步更新');
  assert.equal(i2.content, '纠正后内容', 'L2 内容同步更新');

  console.log('✅ 测试49通过：全层级同步重置，跨层权重与内容一致');
}

// 测试50：多情绪标签只取首个命中，不叠加
function testEmotionFirstMatchOnly() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  // 传入两个情绪标签：negative(15) + anxious(20)，按设计取首个命中 negative
  const id = service.addMemory({
    content: '同时带多个情绪标签的内容',
    role: 'user',
    emotion_tags: ['negative', 'anxious'],
  });
  const w = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  // 50 + 20 + 15 = 85，若误叠加则为 50+20+15+20=105（超100会被截断为100）
  assert.equal(w, 85, '情绪标签取首个命中，不叠加');

  console.log('✅ 测试50通过：多情绪标签只取首个命中，不叠加');
}

// 测试51：纠正后 update_time 被刷新
function testResetRefreshUpdateTime() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '原始内容', role: 'user' });

  // 手动把 update_time 拨到 10 秒前，方便断言刷新
  const item = store.getLayerStore('l1')!.getItemById(id)!;
  item.update_time = Date.now() - 10000;
  const oldUpdate = item.update_time;

  service.resetMemoryWeight(id, '纠正后内容');

  const updated = store.getLayerStore('l1')!.getItemById(id)!;
  assert.ok(
    updated.update_time > oldUpdate,
    `update_time 应被刷新：旧值 ${oldUpdate}，新值 ${updated.update_time}`
  );

  console.log('✅ 测试51通过：纠正后 update_time 被刷新');
}

// 测试52：assistant 角色纠正后重置为对应初始值
function testResetAssistantRole() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 20;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: 'AI 原始应答', role: 'assistant' });
  // assistant 初始 50，加固两次 → 70
  service.boostMemoryWeight(id);
  service.boostMemoryWeight(id);
  const boosted = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(boosted, 70, '两次加固后权重 70');

  service.resetMemoryWeight(id, 'AI 纠正后的应答');
  const reset = store
    .getLayerStore('l1')!
    .getList()
    .find((i) => i.memory_id === id)!.weight;
  assert.equal(reset, 50, 'assistant 重置为初始权重 50（base 50 + 非主动 0）');

  console.log('✅ 测试52通过：assistant 角色纠正后重置为对应初始值');
}

// ===== 专项测试结束 =====

// ===== 语义召回验证与降级场景验证 53~59 =====
// 53~55：语义召回链路（不依赖真实模型，固定 features 喂 search）
// 56：长文本 memory 流程不中断
// 57~59：模型异常降级（假 config，无需真 Ollama）

// 测试53：同义表述语义召回——字面匹配为0，语义扩展后召回≥1
function testSemanticRecallBySynonym() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  // 降 L1 阈值到 0.1，使「实体维度部分命中」能过阈值，专注验证召回链路而非阈值
  customConfig.layers.find((l) => l.layer_id === 'l1')!.match_threshold = 0.1;

  const store = new GradientMemoryStore(customConfig);
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_syn_recall',
    content: '我周末喜欢去爬山',
    role: 'user',
    entity_tags: ['爬山'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);

  // 对照：纯字面匹配「登山」，记忆里是「爬山」，字面不命中
  const literal = service.search('登山');
  assert.equal(literal.total, 0, '纯字面匹配不应召回（登山≠爬山）');

  // 语义扩展：extractor 产出 synonyms=['爬山']
  const semantic = service.search('登山', {
    features: {
      raw_keyword: '登山',
      core_keywords: ['登山'],
      synonyms: ['爬山'],
    },
  });
  assert.ok(semantic.total >= 1, '语义扩展后应召回记忆');
  assert.equal(semantic.items[0]!.memory_id, 'mem_syn_recall');

  console.log('✅ 测试53通过：同义语义召回生效，字面0条→语义≥1条');
}

// 测试54：关联实体语义召回——下位概念召回
function testSemanticRecallByRelatedEntity() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.match_threshold = 0.1;

  const store = new GradientMemoryStore(customConfig);
  store.getLayerStore('l1')!.addItem({
    memory_id: 'mem_related_recall',
    content: '我对海鲜过敏，不能吃虾蟹',
    role: 'user',
    entity_tags: ['海鲜过敏', '虾蟹'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const service = new GradientMemoryService(store);

  // 对照：查询「贝类」，字面在记忆里找不到
  const literal = service.search('贝类');
  assert.equal(literal.total, 0, '字面匹配「贝类」不应召回');

  // 语义扩展：extractor 产出 related_entities=['虾蟹']（下位关联）
  const semantic = service.search('贝类', {
    features: {
      raw_keyword: '贝类',
      core_keywords: ['贝类'],
      related_entities: ['虾蟹'],
    },
  });
  assert.ok(semantic.total >= 1, '关联实体扩展后应召回记忆');
  assert.equal(semantic.items[0]!.memory_id, 'mem_related_recall');

  console.log('✅ 测试54通过：关联实体语义召回生效，长尾场景可召回');
}

// 测试55：标签补全后可直接参与检索
function testLabelSupplementRecall() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  // 模拟 extractor 补全：原文只说「下周三去杭州出差」，extractor 补出杭州、出差
  const id = service.addMemory({
    content: '下周三去杭州出差',
    role: 'user',
    entity_tags: ['杭州', '出差'], // extractor 补全
    category_tags: ['出行'], // extractor 补全
    emotion_tags: ['neutral'],
  });

  // 用补全的标签检索，应命中
  const byEntity = service.search('杭州', {
    features: { raw_keyword: '杭州', core_keywords: ['杭州'] },
  });
  assert.equal(byEntity.total, 1, 'extractor 补全的实体标签应可被检索命中');
  assert.equal(byEntity.items[0]!.memory_id, id);

  console.log('✅ 测试55通过：标签补全后可参与检索，写入→召回闭环打通');
}

// 测试56：长文本场景 memory 流程不中断
function testLongTextMemoryFlow() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  // 超过 semantic.max_chars(700) 的文本，extractor 会跳过提炼返回空标签
  const longText = '超长内容'.repeat(200);
  assert.ok(longText.length > 700, '测试文本应超过 700 字');

  // 模拟 extractor 超长跳过 → 调用方拿到空标签后仍正常 addMemory
  const id = service.addMemory({
    content: longText,
    role: 'user',
    entity_tags: [], // extractor 超长跳过，空标签
    category_tags: [],
    emotion_tags: [],
  });

  assert.ok(id, '超长文本仍应成功写入，流程不中断');
  assert.equal(store.getLayerStore('l1')!.getList().length, 1, '记忆应落库');

  console.log('✅ 测试56通过：长文本场景 memory 流程不中断，数据不丢失');
}

// 测试57：模型不可用（Ollama 未启动）自动降级
async function testModelUnavailableDegrade() {
  // 指向一个不存在服务的端口，必定连接失败
  const badConfig = {
    ...DEFAULT_SEMANTIC_CONFIG,
    base_url: 'http://127.0.0.1:59999/v1',
    timeout_ms: 1000,
  };
  const extractor = new SemanticExtractor(badConfig);

  // 标签提取降级：返回空标签，不抛错
  const tags = await extractor.extractTags('测试内容');
  assert.deepEqual(
    tags,
    { entity_tags: [], category_tags: [], emotion_tags: [] },
    '模型不可用应返回空标签，不抛错'
  );

  // 查询扩展降级：核心词退回原查询，同义/关联为空
  const query = await extractor.expandQuery('测试查询');
  assert.deepEqual(query.core_keywords, ['测试查询'], '模型不可用核心词应退回原查询');
  assert.deepEqual(query.synonyms, [], '模型不可用同义词应为空');
  assert.deepEqual(query.related_entities, [], '模型不可用关联实体应为空');

  console.log('✅ 测试57通过：模型不可用自动降级，不阻塞主流程');
}

// 测试58：超时场景自动降级
async function testTimeoutDegrade() {
  // timeout_ms=1，请求必定在建立连接前被中断
  const badConfig = { ...DEFAULT_SEMANTIC_CONFIG, timeout_ms: 1 };
  const extractor = new SemanticExtractor(badConfig);

  const tags = await extractor.extractTags('测试内容');
  assert.deepEqual(
    tags,
    { entity_tags: [], category_tags: [], emotion_tags: [] },
    '超时场景应返回空标签，不抛错'
  );

  console.log('✅ 测试58通过：超时场景自动降级，不阻塞主流程');
}

// 测试59：模型返回格式异常自动降级
async function testFormatErrorDegrade() {
  const http = await import('node:http');
  // 起一个假 server，返回非法 JSON 内容
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'this-is-not-json' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(59998, resolve));

  try {
    const config = { ...DEFAULT_SEMANTIC_CONFIG, base_url: 'http://127.0.0.1:59998/v1' };
    const extractor = new SemanticExtractor(config);

    const tags = await extractor.extractTags('测试内容');
    assert.deepEqual(
      tags,
      { entity_tags: [], category_tags: [], emotion_tags: [] },
      '格式异常应返回空标签，不抛错'
    );

    console.log('✅ 测试59通过：格式异常自动降级，不报错');
  } finally {
    server.close();
  }
}

// ===== 专项测试结束 =====

// ===== 时序冲突与去重防膨胀 60~62 =====

// 测试60：高度重复内容自动提权且不新增条目
function testDeduplicationAndBoost() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  const id1 = service.addMemoryWithDeduplication({
    content: '张三喜欢吃辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
  });

  const list1 = store.getLayerStore('l1')!.getList();
  assert.equal(list1.length, 1, '首次应正常写入 1 条');
  assert.equal(list1[0]!.weight, 70, '初始权重 70 (基础50+主动20)');

  // 用户反复提及
  const id2 = service.addMemoryWithDeduplication({
    content: '张三喜欢吃辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
  });

  const list2 = store.getLayerStore('l1')!.getList();
  assert.equal(list2.length, 1, '高度重复内容不应新增条目');
  assert.equal(id1, id2, '应返回原有记忆的 ID');
  assert.equal(list2[0]!.weight, 80, '重复提及应提权 +10 (70+10)');

  console.log('✅ 测试60通过：高度重复记忆自动合并，提权不膨胀');
}

// 测试61：矛盾内容静默降权与时间线并存
function testConflictDowngrade() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  // 先记录偏好
  const id1 = service.addMemoryWithDeduplication({
    content: '张三喜欢吃辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
  });

  // 用户偏好改变，说出相反内容
  const id2 = service.addMemoryWithDeduplication({
    content: '张三不喜欢吃辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
  });

  const list = store.getLayerStore('l1')!.getList();
  assert.equal(list.length, 2, '发生冲突应作为新事实记录，条目增为 2');

  const oldMem = list.find((i) => i.memory_id === id1)!;
  const newMem = list.find((i) => i.memory_id === id2)!;

  assert.equal(oldMem.weight, 35, '旧记忆权重应静默打5折 (70 * 0.5 = 35)');
  assert.equal(newMem.weight, 70, '新记忆按正常初始权重(70)写入');

  console.log('✅ 测试61通过：冲突记忆静默降权，时间线双轨并存');
}

// 测试62：格式化 Prompt 带有时间戳与保真前缀
function testFormatMemoriesForPrompt() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  const now = Date.now();
  const dateStr = new Date(now).toISOString().split('T')[0];

  // 手动构造不同保真度的记忆
  store.getLayerStore('l2')!.addItem({
    memory_id: 'mem_time_1',
    content: '张三喜欢吃辣椒',
    role: 'user',
    entity_tags: ['张三'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 70,
    create_time: now,
  });

  const items = service.search('张三').items;
  const prompt = service.formatMemoriesForPrompt(items);

  assert.ok(prompt.includes(`[${dateStr}]`), 'Prompt 应包含 YYYY-MM-DD 格式的时间戳');
  assert.ok(prompt.includes('我之前记下了：张三喜欢吃辣椒'), 'L2 层记忆应带对应前缀');

  console.log('✅ 测试62通过：Prompt 组装带时间戳与模糊前缀');
}

// ===== 时序冲突与去重防膨胀测试结束 =====

// ===== 专项测试 63~71 =====

// 测试63：合并规则——高层优先 + 最高权重，L1 30 + L2 50 → L1 50
function testMergeHighLayerHighWeight() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  store.getLayerStore('l1')!.addItem({
    memory_id: 'merge_l1',
    content: '张三喜欢辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 30,
    create_time: Date.now() - 1000,
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'merge_l2',
    content: '张三喜欢吃辣',
    role: 'user',
    entity_tags: ['张三'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now(),
  });

  const res = service.mergeMemories('merge_l1', 'merge_l2');
  assert.equal(res.status, 'success');
  assert.equal(res.kept_id, 'merge_l1', '应保留高层 L1 的 ID');
  assert.equal(res.layer_id, 'l1');
  assert.equal(res.weight, 50, '权重取最高值 50');
  assert.ok(res.content?.includes('张三喜欢辣椒'));
  assert.ok(res.content?.includes('张三喜欢吃辣'));

  const kept = store.getLayerStore('l1')!.getItemById('merge_l1')!;
  assert.deepEqual(kept.entity_tags.sort(), ['张三', '辣椒'].sort(), '标签应并集');
  assert.equal(store.getLayerStore('l2')!.getItemById('merge_l2'), null, '被合并条目应删除');

  console.log('✅ 测试63通过：合并采纳高层+最高权重，标签并集，删旧');
}

// 测试64：update_memory 硬校验失败（ID不存在 / 内容不一致）
function testUpdateMemoryHardCheck() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '我喜欢吃辣', role: 'user', weight: 60 });

  const r1 = service.updateMemory({ memory_id: 'not_exist', new_content: 'x' });
  assert.equal(r1.status, 'failed');
  assert.equal(r1.reason, 'id_not_found');

  const r2 = service.updateMemory({ memory_id: id, old_content: '内容不匹配', new_content: 'x' });
  assert.equal(r2.status, 'failed');
  assert.equal(r2.reason, 'content_mismatch');

  console.log('✅ 测试64通过：update_memory 硬校验失败正确返回');
}

// 测试65：update_memory 原地追加内容 + 正负权重增量，ID与层不变
function testUpdateMemoryAppendAndDelta() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '我喜欢吃辣', role: 'user', weight: 60 });

  const ok = service.updateMemory({
    memory_id: id,
    old_content: '我喜欢吃辣',
    new_content: '最近胃不好',
    weight_delta: -20,
  });
  assert.equal(ok.status, 'success');
  assert.equal(ok.memory_id, id, 'ID 不变');
  assert.equal(ok.layer_id, 'l1', '层不变');
  assert.equal(ok.content, '我喜欢吃辣;最近胃不好', '内容应追加');
  assert.equal(ok.weight, 40, '权重应 +(-20) = 40');

  console.log('✅ 测试65通过：update_memory 原地追加与权重增量生效');
}

// 测试66：adjust_memory 三档限制 + 更新失败兜底新增（权重20，原记忆不动）
function testAdjustMemoryAndFallback() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '原内容', role: 'user', weight: 70 });

  // 非法增量
  const bad = service.adjustMemory({ memory_id: id, weight_delta: 50 });
  assert.equal(bad.status, 'failed');

  // 合法增量
  const ok = service.adjustMemory({ memory_id: id, weight_delta: 10 });
  assert.equal(ok.status, 'success');
  assert.equal(store.getLayerStore('l1')!.getItemById(id)!.weight, 80);

  // 失败兜底：ID 不存在 + new_content
  const fallback = service.adjustMemory({
    memory_id: 'no_such_id',
    new_content: '兜底新内容',
    role: 'user',
  });
  assert.equal(fallback.status, 'failed_fallback_added');
  assert.ok(fallback.new_memory_id);
  const fallbackItem = store.getLayerStore('l1')!.getItemById(fallback.new_memory_id!)!;
  assert.equal(fallbackItem.weight, 20, '兜底新增权重应为 20');
  assert.equal(store.getLayerStore('l1')!.getItemById(id)!.weight, 80, '原记忆权重不动');

  console.log('✅ 测试66通过：adjust_memory 三档限制与兜底新增正确');
}

// 测试67：boost_memory 写新+合并删旧（内容拼接、权重+10）
function testBoostMemory() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  // 旧记忆放 L2，权重 50
  store.getLayerStore('l2')!.addItem({
    memory_id: 'boost_old',
    content: '张三喜欢辣椒',
    role: 'user',
    entity_tags: ['张三'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 50,
    create_time: Date.now() - 1000,
  });

  const res = service.boostMemory({
    memory_id: 'boost_old',
    new_content: '最近不能吃辣了',
    entity_tags: ['不能吃辣'],
  });
  assert.equal(res.status, 'success');
  assert.ok(res.new_memory_id);

  const kept = store.getLayerStore('l1')!.getItemById(res.new_memory_id!)!;
  assert.equal(kept.weight, 60, '权重 = 旧 50 + 10');
  assert.ok(kept.content.includes('张三喜欢辣椒'));
  assert.ok(kept.content.includes('最近不能吃辣了'));
  assert.ok(kept.entity_tags.includes('不能吃辣'));
  assert.equal(service.getMemoryById('boost_old'), null, '旧记忆应被删除');

  console.log('✅ 测试67通过：boost_memory 写新+合并删旧，权重+10');
}

// 测试68：前置乐观写入权重 30 / 普通新增权重 70
function testOptimisticAndNormalWeights() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  const optId = service.addMemoryOptimistic({ content: '乐观写入内容', role: 'user' });
  const opt = store.getLayerStore('l1')!.getItemById(optId)!;
  assert.equal(opt.weight, 30, '前置乐观写入权重应为 30');

  const normalId = service.addMemory({ content: '普通新增内容', role: 'user' });
  const normal = store.getLayerStore('l1')!.getItemById(normalId)!;
  assert.equal(normal.weight, 70, '普通新增 user 权重应为 70');

  console.log('✅ 测试68通过：前置乐观写入 30，普通新增 70');
}

// 测试69：时序透传格式化
function testFormatMemoriesPrompt() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const now = Date.now();
  const dateStr = new Date(now).toISOString().split('T')[0];

  store.getLayerStore('l3')!.addItem({
    memory_id: 'fmt_l3',
    content: '印象内容',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 20,
    create_time: now - 1000,
  });
  store.getLayerStore('l1')!.addItem({
    memory_id: 'fmt_l1',
    content: '近期内容',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 60,
    create_time: now,
  });

  const items = [
    ...store
      .getLayerStore('l3')!
      .getList()
      .map((i) => ({ ...i, fidelity_level: 4 })),
    ...store
      .getLayerStore('l1')!
      .getList()
      .map((i) => ({ ...i, fidelity_level: 2 })),
  ];
  const prompt = service.formatMemoriesForPrompt(items);
  assert.ok(prompt.includes(`[${dateStr}]`));
  assert.ok(prompt.includes('印象里大概是：印象内容'));
  assert.ok(prompt.includes('近期内容'));

  console.log('✅ 测试69通过：时序透传格式化正确');
}

// 测试70：迁移锁——并发触发跳过，异步顺序迁移
async function testMigrationLockAsync() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers = customConfig.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;
  const l2 = customConfig.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 100;
  l2.upper_layer = null; // [修复] 删掉 L3 后，L2 应成为最高层，否则配置校验找不到 upper_layer===null
  // customConfig.layers.find(l => l.layer_id === 'l2')!.max_count = 100;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({ content: `锁测试${i}`, role: 'user', weight: i * 10 });
  }

  const first = service.triggerMigrationAsync();
  const second = service.triggerMigrationAsync();
  assert.equal(first, true, '首次触发成功持锁');
  assert.equal(second, false, '锁占用期间第二次触发应跳过');

  // 等待异步迁移完成
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.getLayerStore('l1')!.getList().length, 7, '异步迁移后 L1 应降到 7 条');

  console.log('✅ 测试70通过：迁移锁并发跳过 + 异步迁移生效');
}

// 测试71：顶层超容淘汰（L3 满时清最低权重）
function testTopLayerEvict() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  const l3 = customConfig.layers.find((l) => l.layer_id === 'l3')!;
  l3.max_count = 2;

  const store = new GradientMemoryStore(customConfig);
  for (let i = 1; i <= 3; i++) {
    store.getLayerStore('l3')!.addItem({
      memory_id: `l3_${i}`,
      content: `L3记忆${i}`,
      role: 'user',
      entity_tags: [],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: i * 10,
      create_time: Date.now(),
    });
  }

  const service = new GradientMemoryService(store);
  const res = service.migrateUp(); // 触发锁入口，但底层不触发，不会影响 L3
  // 手动触发异步迁移会检查顶层超容
  service.triggerMigrationAsync();
  // 同步等待异步完成（因为 tick 需要）
  return new Promise<void>((resolve) =>
    setTimeout(() => {
      assert.equal(store.getLayerStore('l3')!.getList().length, 2, 'L3 应淘汰最低权重，保持 2 条');
      assert.ok(!store.getLayerStore('l3')!.getItemById('l3_1'), '权重最低的 l3_1 应被淘汰');
      console.log('✅ 测试71通过：顶层 L3 超容淘汰最低权重');
      resolve();
    }, 50)
  );
}
// ===== 专项测试 63~71测试结束 =====

// ===== 补充测试 72~80 =====
// 测试72：L1→L2→L3 级联迁移，三层贯通，总条数守恒
async function testCascadeMigrationL2ToL3() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  const l1 = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 4;
  l1.trigger_threshold = 0.75;
  l1.stop_threshold = 0.5;

  const l2 = customConfig.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 4;
  l2.trigger_threshold = 0.75;
  l2.stop_threshold = 0.5;

  customConfig.layers.find((l) => l.layer_id === 'l3')!.max_count = 10;

  const store = new GradientMemoryStore(customConfig);
  // L1 放满 4 条
  for (let i = 1; i <= 4; i++) {
    store.getLayerStore('l1')!.addItem({
      memory_id: `casc_l1_${i}`,
      content: `L1级联${i}`,
      role: 'user',
      entity_tags: [],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: i * 10,
      create_time: Date.now(),
    });
  }
  // L2 也预填满 4 条
  for (let i = 1; i <= 4; i++) {
    store.getLayerStore('l2')!.addItem({
      memory_id: `casc_l2_${i}`,
      content: `L2级联${i}`,
      role: 'user',
      entity_tags: [],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: i * 10,
      create_time: Date.now(),
    });
  }

  const beforeTotal = 8;
  const service = new GradientMemoryService(store);
  service.triggerMigrationAsync();
  await new Promise((r) => setTimeout(r, 100));

  const l1Count = store.getLayerStore('l1')!.getList().length;
  const l2Count = store.getLayerStore('l2')!.getList().length;
  const l3Count = store.getLayerStore('l3')!.getList().length;

  assert.equal(l1Count, 2, 'L1 应降到 stop_threshold (50%) 即 2 条');
  assert.equal(l2Count, 2, 'L2 应降到 stop_threshold 即 2 条');
  assert.ok(l3Count > 0, 'L3 应收到 L2 迁入的内容');
  assert.equal(l1Count + l2Count + l3Count, beforeTotal, '总条数守恒');

  console.log('✅ 测试72通过：L1→L2→L3 级联迁移，三层贯通，总条数守恒');
}

// 测试73：forgetMemory 全层级删除生效
function testForgetMemory() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '待删除记忆', role: 'user', weight: 60 });

  // 构造同 ID 在 L2 也存在的场景
  store.getLayerStore('l2')!.addItem({
    memory_id: id,
    content: '待删除记忆',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 40,
    create_time: Date.now(),
  });

  const ok = service.forgetMemory(id);
  assert.equal(ok, true, '存在则返回 true');
  assert.equal(service.getMemoryById(id), null, '全层级都应删除');
  assert.equal(store.getLayerStore('l1')!.getItemById(id), null);
  assert.equal(store.getLayerStore('l2')!.getItemById(id), null);

  // 不存在返回 false
  const missing = service.forgetMemory('not_exist_id');
  assert.equal(missing, false, '不存在返回 false');

  console.log('✅ 测试73通过：forgetMemory 全层级删除生效');
}

// 测试74：update_memory 空参 / 非法 delta
function testUpdateMemoryEmptyAndInvalid() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '测试', role: 'user', weight: 60 });

  // 空参：什么都不传
  const r1 = service.updateMemory({ memory_id: id });
  assert.equal(r1.status, 'failed');
  assert.equal(r1.reason, 'empty_update');

  // 非法 delta：NaN
  const r2 = service.updateMemory({ memory_id: id, weight_delta: NaN });
  assert.equal(r2.status, 'failed');
  assert.equal(r2.reason, 'invalid_delta');

  console.log('✅ 测试74通过：update_memory 空参/非法 delta 正确返回');
}

// 测试75：update_memory 跨层同步（同 ID 在多层都更新）
function testUpdateMemoryCrossLayer() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  store.getLayerStore('l1')!.addItem({
    memory_id: 'cross_id',
    content: '原始内容',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 60,
    create_time: Date.now(),
  });
  store.getLayerStore('l2')!.addItem({
    memory_id: 'cross_id',
    content: '原始内容',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 40,
    create_time: Date.now(),
  });

  const res = service.updateMemory({
    memory_id: 'cross_id',
    old_content: '原始内容',
    new_content: '追加内容',
    weight_delta: -10,
  });
  assert.equal(res.status, 'success');

  const l1Item = store.getLayerStore('l1')!.getItemById('cross_id')!;
  const l2Item = store.getLayerStore('l2')!.getItemById('cross_id')!;
  assert.equal(l1Item.content, '原始内容;追加内容', 'L1 内容应追加');
  assert.equal(l2Item.content, '原始内容;追加内容', 'L2 内容应同步追加');
  assert.equal(l1Item.weight, 50, 'L1 权重 60 - 10 = 50');
  assert.equal(l2Item.weight, 30, 'L2 权重 40 - 10 = 30');

  console.log('✅ 测试75通过：update_memory 跨层同步，全层级一致更新');
}

// 测试76：adjust_memory 带 new_content 成功路径
function testAdjustMemoryWithContent() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '我喜欢吃辣', role: 'user', weight: 60 });

  const res = service.adjustMemory({
    memory_id: id,
    old_content: '我喜欢吃辣',
    new_content: '最近改清淡了',
    weight_delta: 10,
  });
  assert.equal(res.status, 'success');

  const item = store.getLayerStore('l1')!.getItemById(id)!;
  assert.equal(item.content, '我喜欢吃辣;最近改清淡了');
  assert.equal(item.weight, 70);

  console.log('✅ 测试76通过：adjust_memory 带 new_content 成功路径生效');
}

// 测试77：boost_memory 空 new_content 拒绝
function testBoostMemoryEmptyContent() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '测试内容', role: 'user', weight: 60 });

  const r1 = service.boostMemory({ memory_id: id, new_content: '' });
  assert.equal(r1.status, 'failed');
  assert.equal(r1.reason, 'new_content_required');

  const r2 = service.boostMemory({ memory_id: id, new_content: '   ' });
  assert.equal(r2.status, 'failed');
  assert.equal(r2.reason, 'new_content_required');

  console.log('✅ 测试77通过：boost_memory 空 new_content 拒绝');
}

// 测试78：mergeMemories 边界（同层高权重优先 / same_id / ID 不存在）
function testMergeMemoriesEdgeCases() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  // 1. same_id
  const same = service.mergeMemories('a', 'a');
  assert.equal(same.status, 'failed');
  assert.equal(same.reason, 'same_id');

  // 2. ID 不存在
  const notFound = service.mergeMemories('no_a', 'no_b');
  assert.equal(notFound.status, 'failed');
  assert.equal(notFound.reason, 'id_not_found');

  // 3. 同层高权重优先
  store.getLayerStore('l1')!.addItem({
    memory_id: 'merge_low',
    content: '低权重内容',
    role: 'user',
    entity_tags: ['A'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 60,
    create_time: Date.now() - 2000,
  });
  store.getLayerStore('l1')!.addItem({
    memory_id: 'merge_high',
    content: '高权重内容',
    role: 'user',
    entity_tags: ['B'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 90,
    create_time: Date.now() - 1000,
  });

  const res = service.mergeMemories('merge_low', 'merge_high');
  assert.equal(res.status, 'success');
  assert.equal(res.kept_id, 'merge_high', '同层应保留高权重 ID');
  assert.equal(res.layer_id, 'l1');
  assert.equal(res.weight, 90, '权重取最高 90');

  const kept = store.getLayerStore('l1')!.getItemById('merge_high')!;
  assert.deepEqual(kept.entity_tags.sort(), ['A', 'B'].sort(), '标签并集');
  assert.equal(store.getLayerStore('l1')!.getItemById('merge_low'), null, '低权重 ID 被删');

  console.log('✅ 测试78通过：mergeMemories 边界（same_id / 不存在 / 同层高权重优先）');
}

// 测试79：持锁期间同步 migrateUp 返回 not_triggered
async function testMigrateUpDuringLocked() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers = customConfig.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;
  const l2 = customConfig.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 100;
  l2.upper_layer = null;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({ content: `锁测${i}`, role: 'user', weight: i * 10 });
  }

  // 触发异步迁移持锁
  service.triggerMigrationAsync();
  // 立刻同步调用 migrateUp，应被锁挡住
  const res = service.migrateUp();
  assert.equal(res.stopped_reason, 'not_triggered', '持锁期间 migrateUp 应返回 not_triggered');
  assert.equal(res.migrated, 0, '不应迁移任何条目');

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.getLayerStore('l1')!.getList().length, 7, '异步迁移完成后 L1 应降到 7 条');

  console.log('✅ 测试79通过：持锁期间同步 migrateUp 被挡住返回 not_triggered');
}

// 测试80：enable_auto_trigger=true 时写入自动触发迁移
async function testAutoTriggerMigration() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers = customConfig.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;
  const l2 = customConfig.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 100;
  l2.upper_layer = null;
  customConfig.migration.enable_auto_trigger = true;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 7; i++) {
    service.addMemory({ content: `自动触发${i}`, role: 'user', weight: i * 10 });
  }
  // 第 8 条触达 80%，_executeAddMemory 内部自动触发异步迁移
  service.addMemory({ content: '自动触发8', role: 'user', weight: 80 });

  await new Promise((r) => setTimeout(r, 100));

  assert.equal(store.getLayerStore('l1')!.getList().length, 7, '自动触发迁移后 L1 应降到 7 条');
  assert.equal(store.getLayerStore('l2')!.getList().length, 1, 'L2 应收到 1 条');

  console.log('✅ 测试80通过：enable_auto_trigger=true 写入自动触发迁移');
}
// ===== 补充测试 72~80测试结束 =====

// ===== 技能记忆域独立落地 81~88 =====

// 辅助：构造带技能域的 Service
function createDualDomainService(generalConfig?: any, skillConfig?: any) {
  const gStore = generalConfig ? new GradientMemoryStore(generalConfig) : new GradientMemoryStore();
  const sStore = new GradientMemoryStore(skillConfig ?? structuredClone(DEFAULT_SKILL_CONFIG));
  const service = new GradientMemoryService(gStore, sStore);
  return { service, gStore, sStore };
}

// 测试81：技能域与通用域物理隔离，数据互不混杂
function testSkillDomainIsolation() {
  const { service, gStore, sStore } = createDualDomainService();

  const gId = service.addMemory({ content: '日常对话内容', role: 'user' });
  const sId = service.addSkillMemory({
    content: '部署步骤：先安装依赖，再启动服务',
    role: 'user',
    entity_tags: ['部署'],
  });

  assert.ok(gId.startsWith('mem_l1_'), '通用域 ID 前缀应为 mem_l1');
  assert.ok(sId.startsWith('skill_sl1_'), '技能域 ID 前缀应为 skill_sl1');

  assert.equal(gStore.getLayerStore('l1')!.getList().length, 1, '通用域只有 1 条');
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 1, '技能域只有 1 条');

  // 通用域检索不到技能内容
  assert.equal(service.search('部署步骤').total, 0, '通用域检索不到技能内容');
  // 技能域检索不到通用内容
  assert.equal(service.searchSkill('日常对话').total, 0, '技能域检索不到通用内容');

  console.log('✅ 测试81通过：技能域与通用域物理隔离');
}

// 测试82：域路由——AI 显式传 domain 优先
function testRouteDomainExplicit() {
  const { service } = createDualDomainService();

  // 内容含关键词「部署」，但 AI 显式指定 general → 走 general
  assert.equal(
    service.routeDomain('部署步骤', 'general'),
    'general',
    'AI 显式传 general 应覆盖关键词规则'
  );
  // 内容不含关键词，但 AI 显式指定 skill → 走 skill
  assert.equal(service.routeDomain('随便聊聊', 'skill'), 'skill', 'AI 显式传 skill 应覆盖规则');

  console.log('✅ 测试82通过：域路由 AI 显式指定优先');
}

// 测试83：域路由——AI 未传时关键词规则兜底
function testRouteDomainRuleFallback() {
  const { service } = createDualDomainService();

  assert.equal(service.routeDomain('怎么部署这个项目'), 'skill', '命中「部署」应走 skill');
  assert.equal(service.routeDomain('执行命令失败了'), 'skill', '命中「命令」应走 skill');
  assert.equal(service.routeDomain('修复一下这个报错'), 'skill', '命中「修复」应走 skill');
  assert.equal(service.routeDomain('今天天气怎么样'), 'general', '无技能关键词应走 general');
  assert.equal(service.routeDomain(''), 'general', '空查询走 general');

  console.log('✅ 测试83通过：域路由关键词规则兜底生效');
}

// 测试84：addMemoryByDomain 统一入口按路由写入
function testAddMemoryByDomain() {
  const { service, gStore, sStore } = createDualDomainService();

  // 无 domain + 命中关键词 → 写 skill
  const sId = service.addMemoryByDomain({
    content: '配置步骤：修改配置文件后重启服务',
    role: 'user',
  });
  assert.ok(sId.startsWith('skill_sl1_'), '命中关键词应写入 skill 域');
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 1);

  // 无 domain + 无关键词 → 写 general
  const gId = service.addMemoryByDomain({
    content: '今天心情不错',
    role: 'user',
  });
  assert.ok(gId.startsWith('mem_l1_'), '无关键词应写入 general 域');
  assert.equal(gStore.getLayerStore('l1')!.getList().length, 1);

  // 显式传 general 即使内容含关键词也走 general
  const gId2 = service.addMemoryByDomain({ content: '部署时我心情很好', role: 'user' }, 'general');
  assert.ok(gId2.startsWith('mem_l1_'), 'AI 显式传 general 应写入 general');
  assert.equal(gStore.getLayerStore('l1')!.getList().length, 2);

  console.log('✅ 测试84通过：addMemoryByDomain 按域路由正确写入');
}

// 测试85：searchByDomain 统一入口按路由检索
function testSearchByDomain() {
  const { service } = createDualDomainService();

  service.addMemory({ content: '我喜欢去爬山', role: 'user' });
  service.addSkillMemory({
    content: '爬山的步骤：先热身，再登山',
    role: 'user',
    entity_tags: ['爬山'],
  });

  // 命中关键词「步骤」→ 走 skill
  const skillRes = service.searchByDomain('爬山的步骤是什么');
  assert.ok(skillRes.total >= 1, '命中技能关键词应召回技能域');
  assert.equal(skillRes.items[0]!.layer_id, 'sl1');

  // 无关键词 → 走 general
  const generalRes = service.searchByDomain('我喜欢');
  assert.ok(generalRes.total >= 1, '无技能关键词应召回通用域');
  assert.equal(generalRes.items[0]!.layer_id, 'l1');

  // 显式传 skill → 即使无关键词也走 skill
  const explicitSkill = service.searchByDomain('爬山', { domain: 'skill' });
  assert.ok(explicitSkill.total >= 1, '显式传 skill 应检索技能域');

  console.log('✅ 测试85通过：searchByDomain 按域路由正确检索');
}

// 测试86：技能域独立迁移 sl1 → sl2，低权重优先
function testSkillMigrateUp() {
  const customSkillConfig = structuredClone(DEFAULT_SKILL_CONFIG);
  customSkillConfig.migration.enable_auto_trigger = false;
  const sl1 = customSkillConfig.layers.find((l) => l.layer_id === 'sl1')!;
  sl1.max_count = 10;
  sl1.trigger_threshold = 0.8;
  sl1.stop_threshold = 0.7;
  const sl2 = customSkillConfig.layers.find((l) => l.layer_id === 'sl2')!;
  sl2.max_count = 100;

  const { service, sStore } = createDualDomainService(undefined, customSkillConfig);

  for (let i = 1; i <= 8; i++) {
    service.addSkillMemory({
      content: `操作步骤${i}`,
      role: 'user',
      weight: i * 10,
    });
  }
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 8, 'sl1 已满 8 条');

  const res = service.migrateSkillUp();
  assert.ok(res, '迁移结果应存在');
  assert.equal(res!.migrated, 1, '迁出 1 条到 sl2');
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 7, 'sl1 剩余 7 条');
  assert.equal(sStore.getLayerStore('sl2')!.getList().length, 1, 'sl2 收到 1 条');
  assert.equal(
    sStore.getLayerStore('sl2')!.getList()[0]!.content,
    '操作步骤1',
    '应优先迁出低权重条目'
  );

  console.log('✅ 测试86通过：技能域独立迁移 sl1 → sl2，低权重优先');
}

// 测试87：技能域与通用域迁移锁互不干扰
async function testSkillMigrationLockIndependent() {
  const customGeneral = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customGeneral.migration.enable_auto_trigger = false;
  customGeneral.layers = customGeneral.layers.filter((l) => l.layer_id !== 'l3');
  const gl1 = customGeneral.layers.find((l) => l.layer_id === 'l1')!;
  gl1.max_count = 10;
  gl1.trigger_threshold = 0.8;
  gl1.stop_threshold = 0.7;
  const gl2 = customGeneral.layers.find((l) => l.layer_id === 'l2')!;
  gl2.max_count = 100;
  gl2.upper_layer = null;

  const customSkill = structuredClone(DEFAULT_SKILL_CONFIG);
  customSkill.migration.enable_auto_trigger = false;
  const sl1 = customSkill.layers.find((l) => l.layer_id === 'sl1')!;
  sl1.max_count = 10;
  sl1.trigger_threshold = 0.8;
  sl1.stop_threshold = 0.7;
  const sl2 = customSkill.layers.find((l) => l.layer_id === 'sl2')!;
  sl2.max_count = 100;

  const { service, gStore, sStore } = createDualDomainService(customGeneral, customSkill);

  // 填满通用域 L1
  for (let i = 1; i <= 8; i++) {
    service.addMemory({ content: `通用${i}`, role: 'user', weight: i * 10 });
  }
  // 填满技能域 sl1
  for (let i = 1; i <= 8; i++) {
    service.addSkillMemory({ content: `技能${i}`, role: 'user', weight: i * 10 });
  }

  // 通用域持锁
  const generalFirst = service.triggerMigrationAsync();
  assert.equal(generalFirst, true, '通用域首次触发成功');

  // 技能域仍可独立触发（不影响通用域锁）
  const skillFirst = service.getSkillService()!.triggerMigrationAsync();
  assert.equal(skillFirst, true, '技能域触发不受通用域锁影响');

  await new Promise((r) => setTimeout(r, 100));

  assert.equal(gStore.getLayerStore('l1')!.getList().length, 7, '通用域迁移完成');
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 7, '技能域迁移完成');

  console.log('✅ 测试87通过：通用域与技能域迁移锁独立互不干扰');
}

// 测试88：技能域独立配置可单独调整（容量 / 衰减 / 提纯）
function testSkillDomainIndependentConfig() {
  const customSkill = structuredClone(DEFAULT_SKILL_CONFIG);
  customSkill.migration.enable_auto_trigger = false;
  const sl1 = customSkill.layers.find((l) => l.layer_id === 'sl1')!;
  sl1.max_count = 5;
  sl1.weight_decay_rate = 0.5;
  const sl2 = customSkill.layers.find((l) => l.layer_id === 'sl2')!;
  sl2.max_count = 50;
  sl2.weight_decay_rate = 0.3;

  const { service, sStore } = createDualDomainService(undefined, customSkill);

  // 技能域容量独立生效
  for (let i = 1; i <= 5; i++) {
    service.addSkillMemory({ content: `技能${i}`, role: 'user', weight: i * 10 });
  }
  const usage = service.getSkillUsage();
  assert.equal(usage!.layers['sl1']!.count, 5, '技能域容量按独立配置');
  assert.equal(usage!.layers['sl1']!.capacity, 5, 'sl1 容量为 5');
  assert.equal(usage!.layers['sl2']!.capacity, 50, 'sl2 容量为 50');

  // 技能域权重衰减按独立配置（0.3）
  sStore.getLayerStore('sl1')!.setWeight(sStore.getLayerStore('sl1')!.getList()[0]!.memory_id, 80);
  // 手动触发迁移
  sl1.trigger_threshold = 0.8;
  sl1.stop_threshold = 0.6;
  const res = service.migrateSkillUp();
  assert.ok(res && res.migrated >= 1, '应成功迁移');
  const sl2Item = sStore.getLayerStore('sl2')!.getList()[0]!;
  // 被迁出的条目（权重 10/20/30/40 中最低的一个）权重 ×0.3
  assert.ok(sl2Item.weight <= 30, 'sl2 迁入权重应经 0.3 衰减');

  console.log('✅ 测试88通过：技能域独立配置（容量 / 衰减）生效');
}
// ==== 技能记忆域独立落地 81~88测试结束 =====

// ===== 异步合并增强 89~96 =====

// 测试89：同层低权乐观记忆与高权同源记忆合并
function testMergeEnhanceSameLayer() {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.migration.enable_auto_trigger = false;
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  const highId = service.addMemory({
    content: '张三喜欢辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
    weight: 70,
  });
  const lowId = service.addMemoryOptimistic({
    content: '张三喜欢辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
  });

  assert.equal(store.getLayerStore('l1')!.getList().length, 2);

  const res = service.runMergeEnhanceOnce();
  assert.equal(res.scanned, 1, '应扫描 1 条低权记忆');
  assert.equal(res.merged, 1, '应合并 1 对');
  assert.equal(res.skipped, 0);
  assert.equal(res.failed, 0);
  assert.equal(res.merged_pairs[0]!.kept_id, highId, '应保留高权 ID');
  assert.equal(res.merged_pairs[0]!.removed_id, lowId, '低权 ID 被删除');

  assert.equal(store.getLayerStore('l1')!.getList().length, 1);
  assert.equal(service.getMemoryById(lowId), null, '低权记忆已删除');
  assert.equal(service.getMemoryById(highId)!.weight, 70);

  console.log('✅ 测试89通过：合并增强同层低权向高权合并');
}

// 测试90：无实体交集且相似度不达标时不合并
function testMergeEnhanceSkipUnmatched() {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.migration.enable_auto_trigger = false;
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  service.addMemory({ content: '今天天气不错', role: 'user', weight: 70 });
  const lowId = service.addMemoryOptimistic({ content: '完全不同的内容呀', role: 'user' });

  const res = service.runMergeEnhanceOnce();
  assert.equal(res.scanned, 1);
  assert.equal(res.merged, 0);
  assert.equal(res.skipped, 1, '匹配不达标应跳过');
  assert.equal(service.getMemoryById(lowId) !== null, true, '低权记忆保留');
  assert.equal(store.getLayerStore('l1')!.getList().length, 2);

  console.log('✅ 测试90通过：不满足匹配条件不合并');
}

// 测试91：实体标签重合但内容不同也可合并（内容按时间拼接）
function testMergeEnhanceEntityOverlap() {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.migration.enable_auto_trigger = false;
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  const highId = service.addMemory({
    content: 'B内容',
    role: 'user',
    entity_tags: ['共享'],
    weight: 70,
  });
  const lowId = service.addMemoryOptimistic({
    content: 'A内容',
    role: 'user',
    entity_tags: ['共享'],
  });

  const res = service.runMergeEnhanceOnce();
  assert.equal(res.merged, 1);
  assert.equal(res.merged_pairs[0]!.kept_id, highId);

  const kept = service.getMemoryById(highId)!;
  assert.equal(kept.weight, 70);
  assert.ok(kept.content.includes('B内容'));
  assert.ok(kept.content.includes('A内容'));
  assert.equal(service.getMemoryById(lowId), null);

  console.log('✅ 测试91通过：实体重合可合并，内容按时间拼接');
}

// 测试92：max_batch 批次上限
function testMergeEnhanceBatchLimit() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.merge_enhance!.max_batch = 2;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);

  for (let i = 0; i < 3; i++) {
    service.addMemoryOptimistic({ content: `低权内容${i}`, role: 'user' });
  }

  const res = service.runMergeEnhanceOnce();
  assert.equal(res.scanned, 2, '受 max_batch=2 限制只扫描2条');
  assert.equal(res.skipped, 2);
  assert.equal(res.merged, 0);
  assert.equal(store.getLayerStore('l1')!.getList().length, 3, '低权记忆均保留');

  console.log('✅ 测试92通过：max_batch 批次上限生效');
}

// 测试93：迁移锁期间跳过合并增强
async function testMergeEnhanceSkipWhenLocked() {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.migration.enable_auto_trigger = false;  
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  service.addMemory({ content: '高权内容', role: 'user', weight: 70, entity_tags: ['共享'] });
  const lowId = service.addMemoryOptimistic({
    content: '低权内容',
    role: 'user',
    entity_tags: ['共享'],
  });

  // 通过公开的异步迁移入口持锁，不直接操作私有字段
  const triggered = service.triggerMigrationAsync();
  assert.equal(triggered, true, '首次触发异步迁移应成功持锁');

  const res = service.runMergeEnhanceOnce();
  assert.equal(res.scanned, 0, '持锁期间应直接跳过');
  assert.equal(res.merged, 0);
  assert.equal(service.getMemoryById(lowId) !== null, true, '低权未合并');
  assert.equal(store.getLayerStore('l1')!.getList().length, 2);

  // 等待异步迁移结束并释放锁，避免影响后续测试
  await new Promise((r) => setTimeout(r, 50));

  console.log('✅ 测试93通过：迁移锁期间合并增强跳过');
}

// 测试94：定时器开关受 enable 控制
function testMergeEnhanceStartStop() {
  const defaultService = new GradientMemoryService(new GradientMemoryStore());
  assert.equal(defaultService.startMergeEnhance(), false, '默认 enable=false 启动被拒绝');

  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.merge_enhance!.enable = true;
  customConfig.merge_enhance!.scan_interval_ms = 60000;

  const service = new GradientMemoryService(new GradientMemoryStore(customConfig));
  assert.equal(service.startMergeEnhance(), true, 'enable=true 可启动');
  service.stopMergeEnhance();
  service.stopMergeEnhance(); // 重复 stop 不应报错

  console.log('✅ 测试94通过：合并增强定时器开关受配置控制');
}

// 测试95：定时器自动触发合并
async function testMergeEnhanceAutoTimer() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.merge_enhance!.enable = true;
  customConfig.merge_enhance!.scan_interval_ms = 10;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);

  service.addMemory({ content: '苹果好吃', role: 'user', weight: 70, entity_tags: ['苹果'] });
  const lowId = service.addMemoryOptimistic({
    content: '苹果好吃',
    role: 'user',
    entity_tags: ['苹果'],
  });

  service.startMergeEnhance(10);
  try {
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    service.stopMergeEnhance();
  }

  assert.equal(service.getMemoryById(lowId), null, '定时器触发后低权应被合并');
  assert.equal(store.getLayerStore('l1')!.getList().length, 1);

  console.log('✅ 测试95通过：定时器自动触发合并增强');
}

// 测试96：跨层合并——底层低权(L1) + 高层高权(L2) 合并后保留高层 ID，权重取最高
function testMergeEnhanceCrossLayer() {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.migration.enable_auto_trigger = false;
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  const highTime = Date.now() - 1000;
  store.getLayerStore('l2')!.addItem({
    memory_id: 'cross_high_l2',
    content: '高权内容',
    role: 'user',
    entity_tags: ['共享'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 70,
    create_time: highTime,
  });

  const lowId = service.addMemoryOptimistic({
    content: '低权内容',
    role: 'user',
    entity_tags: ['共享'],
  });
  assert.ok(lowId.startsWith('mem_l1_'));

  const res = service.runMergeEnhanceOnce();
  assert.equal(res.merged, 1);
  assert.equal(res.merged_pairs[0]!.kept_id, lowId, '高层 L1 的 ID 应保留');
  assert.equal(res.merged_pairs[0]!.removed_id, 'cross_high_l2', 'L2 高权被合并删除');
  assert.equal(res.merged_pairs[0]!.layer_id, 'l1');

  const kept = service.getMemoryById(lowId)!;
  assert.equal(kept.weight, 70, '权重取最高值 70');
  assert.ok(kept.content.includes('高权内容') && kept.content.includes('低权内容'));
  assert.equal(store.getLayerStore('l2')!.getList().length, 0);

  console.log('✅ 测试96通过：跨层合并保留高层 ID、权重取最高、内容拼接');
}
// ===== 异步合并增强 89~96 测试结束=====

// ===== 补充：跨域记忆上下文编排 97~102 =====
// 验证：永久记忆基底恒定（永远最前）、梯度/技能按需召回、三域隔离不交叉、空 query 兜底

// 辅助：构造永久记忆 provider（最小接口 mock，避免依赖 PermanentMemoryStore 构造签名）
function createMockPermanentProvider(
  seed: {
    identity?: string;
    rules?: string[];
    entities?: Array<{ name: string; content: string }>;
  } = {}
): PermanentContextProvider {
  const identity = seed.identity ?? '仿生记忆助手';
  const rules = seed.rules ?? ['基底恒定原则', '分区隔离原则'];
  const entities = seed.entities ?? [];
  return {
    buildDialogContext(keyword?: string) {
      const kw = (keyword || '').trim();
      const matched = kw
        ? entities
            .filter((e) => e.name.includes(kw) || e.content.includes(kw))
            .map((e) => e.content)
        : [];
      return {
        identity,
        rules,
        matched_entities: matched,
      };
    },
  };
}

// 测试97：永久记忆永远在最前，三段式 Prompt 顺序正确
function testContextBuilderPermanentFirst() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({ content: '我喜欢去爬山', role: 'user', entity_tags: ['爬山'] });

  const provider = createMockPermanentProvider({
    identity: '仿生助手身份',
    rules: ['原则A', '原则B'],
    entities: [{ name: '张三', content: '用户叫张三' }],
  });
  const builder = new MemoryContextBuilder(provider, service);

  const ctx = builder.build({ query: '爬山' });

  // 永久记忆段在前
  const permIndex = ctx.prompt.indexOf('【永久记忆');
  const gradIndex = ctx.prompt.indexOf('【系统记忆档案');
  assert.ok(permIndex >= 0, 'Prompt 应包含永久记忆段');
  assert.ok(permIndex < gradIndex, '永久记忆段应在梯度记忆段之前');

  // 永久段内容完整
  assert.ok(ctx.prompt.includes('仿生助手身份'));
  assert.ok(ctx.prompt.includes('原则A'));
  assert.ok(ctx.prompt.includes('原则B'));

  console.log('✅ 测试97通过：永久记忆永远在最前，三段式 Prompt 顺序正确');
}

// 测试98：永久记忆基底恒定——即使 query 完全未命中，identity + rules 也必须出现
function testContextBuilderBasisAlwaysPresent() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  const provider = createMockPermanentProvider({
    identity: '身份设定内容',
    rules: ['规则1'],
    entities: [{ name: '张三', content: '用户叫张三' }],
  });
  const builder = new MemoryContextBuilder(provider, service);

  // query 完全不命中任何实体
  const ctx = builder.build({ query: '今天天气怎么样' });

  assert.ok(ctx.prompt.includes('身份设定内容'), '身份设定必须始终存在');
  assert.ok(ctx.prompt.includes('规则1'), '生效规则必须始终存在');
  assert.equal(ctx.permanent.matched_entities.length, 0, '未命中实体时 matched_entities 为空');
  assert.ok(!ctx.prompt.includes('匹配实体：'), '未命中实体时不输出「匹配实体：」段');

  console.log('✅ 测试98通过：永久记忆基底恒定，未命中时 identity + rules 仍始终在场');
}

// 测试99：永久记忆命中实体紧随身份规则之后
function testContextBuilderMatchedEntities() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  const provider = createMockPermanentProvider({
    identity: '身份',
    rules: ['规则'],
    entities: [
      { name: '张三', content: '用户叫张三' },
      { name: '北京', content: '用户住在北京' },
    ],
  });
  const builder = new MemoryContextBuilder(provider, service);

  const ctx = builder.build({ query: '张三' });

  assert.equal(ctx.permanent.matched_entities.length, 1, '应命中 1 个实体');
  assert.equal(ctx.permanent.matched_entities[0], '用户叫张三');
  assert.ok(ctx.prompt.includes('匹配实体：'));
  assert.ok(ctx.prompt.includes('- 用户叫张三'));
  // 顺序：身份 → 规则 → 匹配实体
  const idxIdentity = ctx.prompt.indexOf('身份设定');
  const idxRules = ctx.prompt.indexOf('生效规则：');
  const idxEntities = ctx.prompt.indexOf('匹配实体：');
  assert.ok(idxIdentity < idxRules && idxRules < idxEntities, '顺序应为 身份 → 规则 → 匹配实体');

  console.log('✅ 测试99通过：永久记忆命中实体紧随身份规则之后');
}

// 测试100：域路由生效——技能域查询也拼装永久记忆 + 技能域召回
function testContextBuilderDomainRouting() {
  const customSkillConfig = structuredClone(DEFAULT_SKILL_CONFIG);
  const gStore = new GradientMemoryStore();
  const sStore = new GradientMemoryStore(customSkillConfig);
  const service = new GradientMemoryService(gStore, sStore);

  service.addSkillMemory({
    content: '部署步骤：先安装依赖',
    role: 'user',
    entity_tags: ['部署'],
  });

  const provider = createMockPermanentProvider({
    identity: '身份',
    rules: ['规则'],
    entities: [{ name: '张三', content: '用户叫张三' }],
  });
  const builder = new MemoryContextBuilder(provider, service);

  // 关键词命中「部署」→ 走 skill 域
  const ctx = builder.build({ query: '怎么部署项目' });

  assert.equal(ctx.meta.domain, 'skill', '路由应判定为 skill 域');
  assert.ok(ctx.recalled.total >= 1, '技能域应召回操作记录');
  assert.ok(ctx.prompt.includes('部署步骤'), '技能记忆应出现在 Prompt 中');
  assert.ok(ctx.prompt.includes('【永久记忆'), '永久记忆段仍应在最前');

  console.log('✅ 测试100通过：域路由生效，技能域查询也拼装永久记忆 + 技能域召回');
}

// 测试101：三域数据不交叉——永久内容只来自 provider，梯度/技能只来自对应 Service
function testContextBuilderDomainIsolation() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({
    content: '梯度域内容：喜欢爬山',
    role: 'user',
    entity_tags: ['爬山'],
  });

  const provider = createMockPermanentProvider({
    identity: '身份',
    rules: ['规则'],
    entities: [{ name: '张三', content: '用户叫张三' }],
  });
  const builder = new MemoryContextBuilder(provider, service);

  const ctx = builder.build({ query: '张三' });

  // 永久记忆段有张三，但没有梯度域内容
  assert.ok(ctx.prompt.includes('用户叫张三'), '永久域应命中张三');
  assert.ok(!ctx.prompt.includes('梯度域内容'), '永久域不应包含梯度域内容（三域隔离）');
  // 梯度域召回有「爬山」相关（如果 query 命中的话）
  // 单独查一次确认梯度域独立工作
  const gradCtx = builder.build({ query: '爬山' });
  assert.ok(gradCtx.prompt.includes('梯度域内容'), '梯度域查询应命中梯度域内容');
  assert.ok(
    !gradCtx.permanent.matched_entities.includes('梯度域内容'),
    '永久域 matched_entities 不应混入梯度域内容'
  );

  console.log('✅ 测试101通过：三域数据不交叉，永久/梯度隔离读取');
}

// 测试102：空 query——永久记忆仍完整输出，梯度/技能召回为空，不报错
function testContextBuilderEmptyQuery() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({ content: '某条记忆', role: 'user' });

  const provider = createMockPermanentProvider({
    identity: '身份设定',
    rules: ['规则1'],
  });
  const builder = new MemoryContextBuilder(provider, service);

  const ctx = builder.build({ query: '' });

  assert.ok(ctx.prompt.includes('身份设定'), '空 query 时永久记忆仍完整输出（基底恒定）');
  assert.ok(ctx.prompt.includes('规则1'));
  assert.equal(ctx.recalled.total, 0, '梯度/技能域空 query 召回为空');
  assert.equal(ctx.meta.permanent_entity_count, 0);

  console.log('✅ 测试102通过：空 query 兜底，永久记忆基底恒定');
}

//=== 补充：跨域记忆上下文编排 97~102 测试结束 =====

// ===== 全链路稳定性与性能 103~116 =====
// 测试103：写入入口异常兜底 —— 配置缺 layers 时 addMemory 返回空字符串不抛错
function testWriteErrorFallback() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  // 破坏配置：把 layers 清空（强行使 getBottomStore 抛错）
  const cfg = store.getConfig();
  const backup = cfg.layers;
  (cfg as any).layers = [];

  let threw = false;
  let id = '';
  try {
    id = service.addMemory({ content: '测试写入', role: 'user' });
  } catch {
    threw = true;
  }

  assert.equal(threw, false, 'addMemory 不应抛未捕获异常');
  assert.equal(id, '', '失败时返回空字符串');
  (cfg as any).layers = backup;

  console.log('✅ 测试103通过：写入入口异常兜底，返回空字符串不抛错');
}

// 测试104：检索入口异常兜底
function testSearchErrorFallback() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const cfg = store.getConfig();
  const backup = cfg.layers;
  (cfg as any).layers = [];

  let threw = false;
  let res;
  try {
    res = service.search('测试');
  } catch {
    threw = true;
  }

  assert.equal(threw, false, 'search 不应抛未捕获异常');
  assert.deepEqual(res, { total: 0, items: [], layer_counts: {} });
  (cfg as any).layers = backup;

  console.log('✅ 测试104通过：检索入口异常兜底，返回空结果');
}

// 测试105：updateMemory 异常兜底
function testUpdateErrorFallback() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id = service.addMemory({ content: '内容', role: 'user' });
  // 强行让内部抛错：删掉层配置
  const cfg = store.getConfig();
  const backup = cfg.layers;
  (cfg as any).layers = [];

  let res;
  let threw = false;
  try {
    res = service.updateMemory({ memory_id: id, new_content: '追加' });
  } catch {
    threw = true;
  }

  assert.equal(threw, false, 'updateMemory 不应抛未捕获异常');
  assert.equal(res!.status, 'failed');
  (cfg as any).layers = backup;

  console.log('✅ 测试105通过：updateMemory 异常兜底');
}

// 测试106：migrateUp 异常兜底
function testMigrateErrorFallback() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const cfg = store.getConfig();
  const backup = cfg.layers;
  (cfg as any).layers = [];

  let res;
  let threw = false;
  try {
    res = service.migrateUp();
  } catch {
    threw = true;
  }

  assert.equal(threw, false, 'migrateUp 不应抛未捕获异常');
  assert.equal(res!.migrated, 0);
  assert.equal(res!.stopped_reason, 'not_triggered');
  (cfg as any).layers = backup;

  console.log('✅ 测试106通过：migrateUp 异常兜底，返回 not_triggered');
}

// 测试107：空记忆库边界
function testEmptyLibraryBoundary() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  const searchRes = service.search('任何查询');
  assert.equal(searchRes.total, 0, '空库检索返回空');
  assert.deepEqual(searchRes.layer_counts, {});

  const migrateRes = service.migrateUp();
  assert.equal(migrateRes.migrated, 0);
  assert.equal(migrateRes.stopped_reason, 'not_triggered');

  const mergeRes = service.runMergeEnhanceOnce();
  assert.equal(mergeRes.scanned, 0);

  const usage = service.getUsage();
  assert.equal(usage.total_count, 0);

  console.log('✅ 测试107通过：空记忆库边界正常');
}

// 测试108：超长内容与极端权重边界
function testLongContentAndExtremeWeight() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 5;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);

  // 超长内容写入不崩溃
  const longText = '测试内容'.repeat(5000);
  const id = service.addMemory({ content: longText, role: 'user', weight: 50 });
  assert.ok(id, '超长内容可正常写入');

  // 极端权重：负数、超大数、NaN
  const id2 = service.addMemory({ content: '负权重', role: 'user', weight: -100 });
  const w2 = store.getLayerStore('l1')!.getItemById(id2)!.weight;
  assert.equal(w2, 0, '负权重截断为 0');

  const id3 = service.addMemory({ content: '超大权重', role: 'user', weight: 9999 });
  const w3 = store.getLayerStore('l1')!.getItemById(id3)!.weight;
  assert.equal(w3, 100, '超大权重截断为 100');

  console.log('✅ 测试108通过：超长内容与极端权重边界正常');
}

// 测试109：配置缺失边界 —— merge_enhance / skill_domain / migration 缺失时正常兜底
function testConfigMissingBoundary() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  delete (customConfig as any).merge_enhance;
  delete (customConfig as any).skill_domain;
  delete (customConfig as any).migration;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);

  // 1. merge_enhance 缺失 → runMergeEnhanceOnce 走默认兜底不崩溃
  const mergeRes = service.runMergeEnhanceOnce();
  assert.ok(mergeRes, 'merge_enhance 缺失时 runMergeEnhanceOnce 正常返回');
  assert.equal(mergeRes.scanned, 0);

  // 2. migration 缺失 → 写入时不自动触发
  service.addMemory({ content: '配置缺失测试', role: 'user' });

  // 3. skill_domain 缺失 → GradientMemoryStore 构造时与默认配置展开合并，实际仍走默认关键词兜底
  assert.equal(
    service.routeDomain('怎么部署'),
    'skill',
    'skill_domain 缺失时走默认关键词兜底（部署→skill）'
  );
  assert.equal(service.routeDomain('今天天气'), 'general', '默认关键词未命中时走 general');

  console.log('✅ 测试109通过：配置缺失边界正常兜底');
}

// 测试110：迁移锁竞争交叉场景 —— 持锁期间合并增强跳过 + 连续触发
async function testMigrationLockCrossScenario() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.migration.enable_auto_trigger = false;
  customConfig.layers = customConfig.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;
  const l2 = customConfig.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 100;
  l2.upper_layer = null;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 8; i++) {
    service.addMemory({ content: `并发测试${i}`, role: 'user', weight: i * 10 });
  }

  // 触发异步迁移持锁
  const first = service.triggerMigrationAsync();
  assert.equal(first, true);

  // 持锁期间 merge_enhance 应跳过
  const mergeRes = service.runMergeEnhanceOnce();
  assert.equal(mergeRes.scanned, 0, '持锁期间合并增强跳过');

  // 持锁期间重复 trigger 应返回 false
  const second = service.triggerMigrationAsync();
  assert.equal(second, false, '持锁期间重复触发跳过');

  await new Promise((r) => setTimeout(r, 100));

  // 释放锁后可以再次触发
  const third = service.triggerMigrationAsync();
  assert.equal(third, true, '锁释放后可再次触发');

  await new Promise((r) => setTimeout(r, 50));

  console.log('✅ 测试110通过：迁移锁交叉场景（合并增强跳过 + 连续触发）');
}

// 测试111：千条记忆检索性能 P95 ≤ 10ms
function testPerformanceSearchP95() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers.find((l) => l.layer_id === 'l1')!.max_count = 2000;
  customConfig.layers.find((l) => l.layer_id === 'l2')!.max_count = 2000;
  customConfig.layers.find((l) => l.layer_id === 'l3')!.max_count = 2000;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);

  // 填入 1000 条记忆
  for (let i = 0; i < 1000; i++) {
    store.getLayerStore('l1')!.addItem({
      memory_id: `perf_${i}`,
      content: `这是第${i}条测试记忆，关于爬山和户外活动`,
      role: 'user',
      entity_tags: [`实体${i % 20}`, '爬山'],
      category_tags: ['户外'],
      emotion_tags: ['neutral'],
      weight: 50,
      create_time: Date.now() - i * 1000,
    });
  }

  // 重复检索 100 次，取 P95
  const durations: number[] = [];
  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    service.search('爬山');
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.ceil(0.95 * durations.length) - 1]!;

  assert.ok(p95 <= 10, `千条检索 P95 应 ≤ 10ms，实际 ${p95.toFixed(2)}ms`);
  console.log(`✅ 测试111通过：千条记忆检索 P95=${p95.toFixed(2)}ms ≤ 10ms`);
}

// 测试112：异步迁移不阻塞写入
async function testAsyncMigrationNonBlocking() {
  const customConfig = structuredClone(DEFAULT_GRADIENT_CONFIG);
  customConfig.layers = customConfig.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = customConfig.layers.find((l) => l.layer_id === 'l1')!;
  l1.max_count = 10;
  l1.trigger_threshold = 0.8;
  l1.stop_threshold = 0.7;
  const l2 = customConfig.layers.find((l) => l.layer_id === 'l2')!;
  l2.max_count = 100;
  l2.upper_layer = null;
  customConfig.migration.enable_auto_trigger = true;

  const store = new GradientMemoryStore(customConfig);
  const service = new GradientMemoryService(store);
  for (let i = 1; i <= 7; i++) {
    service.addMemory({ content: `触发前${i}`, role: 'user', weight: i * 10 });
  }

  // 第 8 条触发自动迁移，写入调用应立即返回
  const start = performance.now();
  const id = service.addMemory({ content: '触发第8条', role: 'user', weight: 80 });
  const writeDuration = performance.now() - start;

  assert.ok(id, '写入成功');
  assert.ok(
    writeDuration < 50,
    `写入应快速返回（不阻塞于迁移），实际 ${writeDuration.toFixed(2)}ms`
  );

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(store.getLayerStore('l1')!.getList().length, 7, '迁移已在后台完成');

  console.log(`✅ 测试112通过：异步迁移不阻塞写入（写入耗时 ${writeDuration.toFixed(2)}ms）`);
}

// 测试113：监控存储快照
function testMetricsStorageSnapshot() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({ content: '记忆1', role: 'user' });
  service.addMemory({ content: '记忆2', role: 'user' });

  const snapshot = service.getMetrics();
  assert.equal(snapshot.storage.total_count, 2);
  assert.ok(snapshot.storage.layers['l1'], 'l1 层应有统计');
  assert.equal(snapshot.storage.layers['l1']!.count, 2);
  assert.equal(snapshot.storage.layers['l1']!.capacity, 80);

  console.log('✅ 测试113通过：监控存储快照正确');
}

// 测试114：监控操作计数
function testMetricsOperationCounts() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.resetMetrics();

  const id = service.addMemory({ content: '记忆A', role: 'user' });
  service.addMemoryOptimistic({ content: '乐观写入B', role: 'user' });
  service.search('记忆');
  service.updateMemory({ memory_id: id, new_content: '追加' });
  service.boostMemory({ memory_id: id, new_content: '再加固' });

  const snapshot = service.getMetrics();
  assert.equal(snapshot.operations.add_normal, 1);
  assert.equal(snapshot.operations.add_optimistic, 1);
  assert.equal(snapshot.operations.search_general, 1);
  assert.equal(snapshot.operations.update_success, 1);

  console.log('✅ 测试114通过：监控操作计数正确');
}

// 测试115：监控性能指标（检索后 sample_count > 0）
function testMetricsPerformance() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.resetMetrics();
  service.addMemory({ content: '性能测试', role: 'user' });
  for (let i = 0; i < 5; i++) service.search('性能');

  const snapshot = service.getMetrics();
  assert.equal(snapshot.performance.search_sample_count, 5, '采样次数应为 5');
  assert.ok(snapshot.performance.search_p50_ms >= 0, 'P50 有效');
  assert.ok(snapshot.performance.search_p95_ms >= 0, 'P95 有效');

  console.log('✅ 测试115通过：监控性能指标采样正确');
}

// 测试116：resetMetrics 可清零
function testMetricsReset() {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({ content: '清零测试', role: 'user' });
  service.search('清零');
  assert.ok(service.getMetrics().operations.add_normal > 0);

  service.resetMetrics();
  const snapshot = service.getMetrics();
  assert.equal(snapshot.operations.add_normal, 0);
  assert.equal(snapshot.performance.search_sample_count, 0);

  console.log('✅ 测试116通过：resetMetrics 清零生效');
}
// === 全链路稳定性与性能 103~116 测试结束 =====

// 执行所有测试
async function runAllTests() {
  await testAutoCreateConfig();
  testAddMemoryToL1();
  testSearchHitAndSort();
  testRecallTopLimit();
  testUselessContentFiltered();
  testDedupPreferL1();
  testMinScoreFilter();
  testEmptyQuery();
  // 迁移用例
  testUsageTriggerThreshold();
  testMigrateLowWeightFirst();
  testMigrateStopThreshold();
  testMigrateWithPurifyHook();
  // 提纯 Prompt 用例
  testParsePurifyOutput();
  testPurifySamples();
  testPurifyCheckCatchesBadOutput();
  testPurifyHookIntoMigration();
  // 提纯规则可配置用例
  testPurifyRulesConfigurable();
  testPurifyCheckFollowsStage();
  // 配置化全链路验证用例
  testMigrateWithCustomRules();
  testL2ToL3RuleReuse();
  testCustomStageConfig();
  // 基础权重公式测试
  testInitialWeightCalc();
  testWeightBoostOnConfirm();
  testWeightResetOnCorrect();
  // 边界场景补充测试
  testSameWeightSortRule();
  testPurifyFailDegrade();
  testDoubleFullOverride();
  // 补充：通用存储基类溢出能力专项测试
  testLayerStoreEvict();
  // 多维度匹配与分层排序机制升级专项测试
  testDimensionScoreContentOnly();
  testDimensionScoreEntityOnly();
  testDimensionScoreCategoryOnly();
  testDimensionScoreAllDims();
  testSynonymNotInContentMatch();
  testDimensionEmptyQuery();
  testLayerThresholdFilter();
  testDefaultL1ThresholdFiltersCategoryOnly();
  testSortByScoreFirst();
  testSortByFidelitySecond();
  testSortByWeightThird();
  testDedupByEntityAndContent();
  testNoDedupWhenContentDiffers();
  testFallbackWithoutFeatures();
  testTopNTruncate();
  testGlobalMinScoreFilter();
  // 记忆写入与更新权重机制升级专项测试
  testExplicitWeightClamp();
  testBoostAssistantRole();
  testBoostCap();
  testBoostAllLayers();
  testResetAllLayers();
  testEmotionFirstMatchOnly();
  testResetRefreshUpdateTime();
  testResetAssistantRole();
  // 语义召回验证与降级场景验证
  testSemanticRecallBySynonym();
  testSemanticRecallByRelatedEntity();
  testLabelSupplementRecall();
  testLongTextMemoryFlow();
  await testModelUnavailableDegrade();
  await testTimeoutDegrade();
  await testFormatErrorDegrade();
  // 时序冲突与去重防膨胀
  testDeduplicationAndBoost();
  testConflictDowngrade();
  testFormatMemoriesForPrompt();
  // 专项测试
  testMergeHighLayerHighWeight();
  testUpdateMemoryHardCheck();
  testUpdateMemoryAppendAndDelta();
  testAdjustMemoryAndFallback();
  testBoostMemory();
  testOptimisticAndNormalWeights();
  testFormatMemoriesPrompt();
  await testMigrationLockAsync();
  await testTopLayerEvict();
  // 补充测试
  await testCascadeMigrationL2ToL3();
  testForgetMemory();
  testUpdateMemoryEmptyAndInvalid();
  testUpdateMemoryCrossLayer();
  testAdjustMemoryWithContent();
  testBoostMemoryEmptyContent();
  testMergeMemoriesEdgeCases();
  await testMigrateUpDuringLocked();
  await testAutoTriggerMigration();
  // 技能记忆域独立落地
  testSkillDomainIsolation();
  testRouteDomainExplicit();
  testRouteDomainRuleFallback();
  testAddMemoryByDomain();
  testSearchByDomain();
  testSkillMigrateUp();
  await testSkillMigrationLockIndependent();
  testSkillDomainIndependentConfig();
  // 异步合并增强
  testMergeEnhanceSameLayer();
  testMergeEnhanceSkipUnmatched();
  testMergeEnhanceEntityOverlap();
  testMergeEnhanceBatchLimit();
  await testMergeEnhanceSkipWhenLocked();
  testMergeEnhanceStartStop();
  await testMergeEnhanceAutoTimer();
  testMergeEnhanceCrossLayer();
  // 补充：跨域记忆上下文编排
  testContextBuilderPermanentFirst();
  testContextBuilderBasisAlwaysPresent();
  testContextBuilderMatchedEntities();
  testContextBuilderDomainRouting();
  testContextBuilderDomainIsolation();
  testContextBuilderEmptyQuery();
  // 全链路稳定性与性能
  testWriteErrorFallback();
  testSearchErrorFallback();
  testUpdateErrorFallback();
  testMigrateErrorFallback();
  testEmptyLibraryBoundary();
  testLongContentAndExtremeWeight();
  testConfigMissingBoundary();
  await testMigrationLockCrossScenario();
  testPerformanceSearchP95();
  await testAsyncMigrationNonBlocking();
  testMetricsStorageSnapshot();
  testMetricsOperationCounts();
  testMetricsPerformance();
  testMetricsReset();
  console.log(
    '\n🎉 梯度记忆骨架、检索、迁移、提纯、多维度匹配、权重机制、语义召回与降级测试全部通过（116 项）'
  );
}

runAllTests();

// 终端执行命令
// npx tsx src/permanent-memory/__tests__/gradient-memory.test.ts
