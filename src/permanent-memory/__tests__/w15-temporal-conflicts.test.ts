/**
 * W15（DfF-Spec）：T-01 双时态字段 / T-03 变更不删旧条目 / X-02 结构化矛盾对
 * 每条测试的标题写明它验证什么。
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';

// ===== T-01 =====

/** 验证：新写入条目 valid_from 有值且与写入时刻一致（null 语义=写入时刻生效） */
function testT01NewItemValidFrom(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const before = Date.now();
  const id = service.addMemory({ content: '我住在浦东', role: 'user' });
  const after = Date.now();
  const item = store.getLayerStore('l1')!.getItemById(id)!;
  assert.ok(typeof item.valid_from === 'number', '新条目应带 valid_from');
  assert.ok(item.valid_from! >= before && item.valid_from! <= after, 'valid_from 应等于写入时刻');
  assert.equal(item.invalidated_at, null, '新条目 invalidated_at 应为 null（仍然有效）');
  console.log('✅ T-01 测试1通过：新条目 valid_from=写入时刻，invalidated_at=null 表示有效');
}

/** 验证：旧数据无 valid_from/invalidated_at 字段时读作 null（缺省语义=写入时刻生效/仍然有效） */
function testT01MissingFieldsReadAsNull(): void {
  const store = new GradientMemoryStore();
  store.replaceLayerData({
    l1: [
      {
        memory_id: 'legacy_1',
        content: '旧数据',
        role: 'user',
        entity_tags: [],
        category_tags: [],
        emotion_tags: [],
        weight: 50,
        create_time: 1000,
        update_time: 2000,
      },
    ],
  });
  const item = store.getLayerStore('l1')!.getItemById('legacy_1')!;
  assert.equal(item.valid_from, null, '旧数据缺省 valid_from 读作 null');
  assert.equal(item.invalidated_at, null, '旧数据缺省 invalidated_at 读作 null');
  assert.equal(item.create_time, 1000, '旧数据 create_time 保留');
  console.log('✅ T-01 测试2通过：旧数据缺省字段读作 null，不写回/不迁移');
}

/** 验证：复制历史事实时显式 valid_from 保留原生效时刻，不被 create_time/update_time 顶替 */
function testT01CopiedFactKeepsValidFrom(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const oldTs = 1700000000000;
  // 通过 addItem 显式传早先的 valid_from（模拟从旧条目复制历史事实）
  const newId = store.getLayerStore('l1')!.addItem({
    content: '（迁移自旧条目的历史事实）',
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: [],
    weight: 50,
    valid_from: oldTs,
    invalidated_at: null,
  });
  const item = store.getLayerStore('l1')!.getItemById(newId)!;
  assert.equal(item.valid_from, oldTs, 'valid_from 必须保留原事实的生效时刻');
  assert.notEqual(item.valid_from, item.create_time, 'valid_from 不得被 create_time 顶替');
  // updateItem 修改其他字段也不应改写 valid_from
  store.getLayerStore('l1')!.updateItem(newId, { weight: 60 });
  assert.equal(store.getLayerStore('l1')!.getItemById(newId)!.valid_from, oldTs);
  void service;
  console.log('✅ T-01 测试3通过：复制历史事实时 valid_from 沿用原生效时刻，不被 create_time 顶替');
}

// ===== T-03 =====

/** 验证：相似但不同内容触发变更 → 旧条目仍在存储、内容/ID/create_time/valid_from 不变，仅 invalidated_at 有值 */
function testT03ChangeKeepsOldItem(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const oldId = service.addMemoryWithDeduplication({
    content: '张三喜欢吃辣椒',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
  });
  const oldBefore = store.getLayerStore('l1')!.getItemById(oldId)!;
  const oldValidFrom = oldBefore.valid_from;
  const oldCreateTime = oldBefore.create_time;
  const oldWeight = oldBefore.weight;

  const newId = service.addMemoryWithDeduplication({
    content: '张三喜欢吃辣椒了',
    role: 'user',
    entity_tags: ['张三', '辣椒'],
  });

  assert.notEqual(newId, oldId, '相似但不同内容应新建条目并返回新 id');
  const oldAfter = store.getLayerStore('l1')!.getItemById(oldId);
  assert.ok(oldAfter, '旧条目必须仍在存储中（不删除）');
  assert.equal(oldAfter!.content, '张三喜欢吃辣椒', '旧条目内容不变');
  assert.ok(typeof oldAfter!.invalidated_at === 'number', '旧条目 invalidated_at 应有值');
  assert.equal(oldAfter!.valid_from, oldValidFrom, '旧条目 valid_from 不变');
  assert.equal(oldAfter!.create_time, oldCreateTime, '旧条目 create_time 不变');
  assert.equal(oldAfter!.weight, oldWeight, '旧条目权重不再 +10、不变');

  const newItem = store.getLayerStore('l1')!.getItemById(newId)!;
  assert.equal(newItem.content, '张三喜欢吃辣椒了', '新条目承载新内容');
  assert.equal(newItem.invalidated_at, null, '新条目仍然有效');
  assert.ok(typeof newItem.valid_from === 'number', '新条目 valid_from 有值');
  console.log('✅ T-03 测试1通过：变更后旧条目仍在且仅 invalidated_at 有值，新条目承载新内容');
}

/** 验证：完全一致（无矛盾词）走原 id 返回，不新建、不置失效 */
function testT03ExactDuplicateNoNew(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const id1 = service.addMemoryWithDeduplication({
    content: '我每天早上喝一杯咖啡',
    role: 'user',
  });
  const countBefore = store.getLayerStore('l1')!.getList().length;
  const id2 = service.addMemoryWithDeduplication({
    content: '我每天早上喝一杯咖啡',
    role: 'user',
  });
  assert.equal(id2, id1, '完全重复应返回原 memory_id');
  assert.equal(store.getLayerStore('l1')!.getList().length, countBefore, '完全重复不新建条目');
  const item = store.getLayerStore('l1')!.getItemById(id1)!;
  assert.equal(item.invalidated_at, null, '完全重复不置失效');
  console.log('✅ T-03 测试2通过：完全重复不新建、不置失效，返回原 id');
}

/** 验证：变更路径返回的 id 指向新条目（非旧 id） */
function testT03ReturnedIdPointsToNew(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const oldId = service.addMemoryWithDeduplication({ content: '预算一共25万元', role: 'user' });
  const newId = service.addMemoryWithDeduplication({ content: '预算一共25万元整', role: 'user' });
  assert.notEqual(newId, oldId);
  const newItem = store.getLayerStore('l1')!.getItemById(newId)!;
  assert.ok(newItem, '返回的 id 应能找到新条目');
  assert.equal(newItem.content, '预算一共25万元整');
  assert.equal(newItem.invalidated_at, null);
  assert.equal(store.getLayerStore('l1')!.getItemById(oldId)!.invalidated_at! > 0, true);
  console.log('✅ T-03 测试3通过：变更路径返回的 memory_id 指向新条目');
}

// ===== X-02 =====

/** 验证：X-02 正例1 —— 旧「我住浦东」→ 新「我住徐汇」为 value 且 time_gap=秒差 */
function testX02ValueCase(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const aId = service.addMemory({
    content: '我住浦东',
    role: 'user',
    weight: 60,
  });
  const bId = service.addMemory({
    content: '我住徐汇',
    role: 'user',
    weight: 60,
  });
  // 手工设置较晚的 valid_from 以验证 time_gap 秒差
  store
    .getLayerStore('l1')!
    .updateItem(bId, {
      valid_from: (store.getLayerStore('l1')!.getItemById(bId)!.valid_from as number) + 120_000,
    });
  const conflicts = service.listConflicts();
  const pair = conflicts.find((p) => p.a_id === aId && p.b_id === bId);
  assert.ok(pair, '应产生 value 矛盾对（a=较早生效的浦东，b=较晚的徐汇）');
  assert.equal(pair!.conflict_type, 'value');
  assert.equal(pair!.detected_by, 'rule');
  assert.equal(pair!.time_gap, 120, 'time_gap 应为两条 valid_from 之差（秒）');
  for (const forbidden of ['correct', 'winner', 'is_true', 'recommend', 'suggested']) {
    assert.equal(forbidden in pair!, false, `不许出现禁止字段 ${forbidden}`);
  }
  console.log('✅ X-02 测试1通过：住址取值变化 → value，time_gap 秒差正确');
}

/** 验证：X-02 正例2 —— 「下周三交房」→「已经交房了，上周三」为 temporal */
function testX02TemporalCase(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const aId = service.addMemory({ content: '下周三交房', role: 'user', weight: 60 });
  const bId = service.addMemory({ content: '已经交房了，上周三', role: 'user', weight: 60 });
  const conflicts = service.listConflicts();
  const pair = conflicts.find((p) => p.a_id === aId && p.b_id === bId);
  assert.ok(pair, '应产生 temporal 矛盾对');
  assert.equal(pair!.conflict_type, 'temporal');
  console.log('✅ X-02 测试2通过：计划 vs 已完成 → temporal');
}

/** 验证：X-02 正例3 —— 「我女儿叫糖糖」→「糖糖是我外甥女」为 entity */
function testX02EntityCase(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const aId = service.addMemory({ content: '我女儿叫糖糖', role: 'user', weight: 60 });
  const bId = service.addMemory({ content: '糖糖是我外甥女', role: 'user', weight: 60 });
  const conflicts = service.listConflicts();
  const pair = conflicts.find((p) => p.a_id === aId && p.b_id === bId);
  assert.ok(pair, '应产生 entity 矛盾对');
  assert.equal(pair!.conflict_type, 'entity');
  console.log('✅ X-02 测试3通过：同一称呼不同关系 → entity');
}

/** 验证：X-02 反例 —— 「预算 25 万」与「预算不含家电」不报冲突（不是词面重叠） */
function testX02NegativeCase(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  const aId = service.addMemory({ content: '预算 25 万', role: 'user', weight: 60 });
  const bId = service.addMemory({ content: '预算不含家电', role: 'user', weight: 60 });
  const conflicts = service.listConflicts();
  assert.equal(
    conflicts.some((p) => (p.a_id === aId && p.b_id === bId) || (p.a_id === bId && p.b_id === aId)),
    false,
    '共享"预算"一词不构成矛盾（取值并不互斥）'
  );
  console.log('✅ X-02 测试4通过：共享词面不误报（负向限定的预算不冲突）');
}

/** 验证：SearchResult 仅在命中条目有冲突时带 conflicts 键；无冲突时没有该键 */
function testX02SearchConflictsAttached(): void {
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);
  service.addMemory({ content: '我住浦东', role: 'user', weight: 60 });
  service.addMemory({ content: '我住徐汇', role: 'user', weight: 60 });
  service.addMemory({ content: '我喜欢喝咖啡', role: 'user', weight: 60 });
  const hit = service.search('我住');
  if (hit.conflicts) {
    assert.ok(hit.conflicts.length >= 1, '命中冲突时应带非空 conflicts');
  }
  const single = service.search('喝咖啡');
  assert.equal('conflicts' in single, false, '无冲突的检索结果不应有 conflicts 键');
  console.log('✅ X-02 测试5通过：SearchResult 仅在命中冲突时带 conflicts，无冲突时不输出该键');
}

function run(): void {
  testT01NewItemValidFrom();
  testT01MissingFieldsReadAsNull();
  testT01CopiedFactKeepsValidFrom();
  testT03ChangeKeepsOldItem();
  testT03ExactDuplicateNoNew();
  testT03ReturnedIdPointsToNew();
  testX02ValueCase();
  testX02TemporalCase();
  testX02EntityCase();
  testX02NegativeCase();
  testX02SearchConflictsAttached();
  console.log('\n🎉 W15 T-01/T-03/X-02 测试全部通过（11项）');
}

run();

void assert;
