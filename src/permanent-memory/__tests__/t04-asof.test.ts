/**
 * T-04（v0.8.5 / SPEC SHOULD）：时间点历史查询 searchAsOf 测试
 * 有效区间 [from, to)：from = valid_from ?? create_time，to = invalidated_at ?? ∞
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService, InvalidAsOfError } from '../service/gradient-memory.service.js';

function addTimed(
  store: GradientMemoryStore,
  content: string,
  valid_from: number | null,
  invalidated_at: number | null
): string {
  return store.getLayerStore('l1')!.addItem({
    content,
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: [],
    weight: 90,
    valid_from,
    invalidated_at,
  });
}

function buildEnv(): { store: GradientMemoryStore; service: GradientMemoryService } {
  const store = new GradientMemoryStore();
  const cfg = store.getConfig();
  cfg.migration.enable_auto_trigger = false;
  const service = new GradientMemoryService(store);
  return { store, service };
}

/** 1) 旧/新变更：旧时间点返回旧值；新时间点返回新值；默认 search 仍只返回当前有效 */
function testOldAtPastNewAtNow(): void {
  const { store, service } = buildEnv();
  const oldId = addTimed(store, '我住在浦东新区', 1_000_000, 2_000_000);
  const newId = addTimed(store, '我住在徐汇区', 2_000_000, null);

  const past = service.searchAsOf('住在', 1_500_000);
  assert.equal(past.historical, true, '历史视图带 historical:true');
  assert.equal(past.as_of, 1_500_000);
  assert.ok(
    past.items.some((i) => i.memory_id === oldId),
    '旧时间点返回旧值'
  );
  assert.equal(
    past.items.some((i) => i.memory_id === newId),
    false,
    '旧时间点不返回尚未生效的新值'
  );

  const now = service.searchAsOf('住在', 2_500_000);
  assert.ok(
    now.items.some((i) => i.memory_id === newId),
    '新时间点返回新值'
  );
  assert.equal(
    now.items.some((i) => i.memory_id === oldId),
    false,
    '新时间点不返回已失效旧值'
  );

  const current = service.search('住在');
  assert.equal('historical' in current, false, '默认 search 不加历史标记');
  assert.equal('as_of' in current, false);
  assert.equal(
    current.items.some((i) => i.memory_id === oldId),
    false,
    '默认 search 排除失效旧值'
  );
  assert.ok(current.items.some((i) => i.memory_id === newId));
  console.log('✅ T-04 测试1通过：旧时间点返回旧值（historical/as_of 标记），默认 search 不变');
}

/** 2) 边界：asOf == from 有效；asOf == to 已失效；早于 from 无效 */
function testIntervalBoundary(): void {
  const { store, service } = buildEnv();
  const id = addTimed(store, '阳台种了番茄', 1_000, 2_000);
  assert.equal(
    service.searchAsOf('番茄', 999).items.some((i) => i.memory_id === id),
    false,
    'asOf < from 不在有效区间'
  );
  assert.equal(
    service.searchAsOf('番茄', 1_000).items.some((i) => i.memory_id === id),
    true,
    'asOf == from 命中（左闭）'
  );
  assert.equal(
    service.searchAsOf('番茄', 1_999).items.some((i) => i.memory_id === id),
    true,
    '区间内命中'
  );
  assert.equal(
    service.searchAsOf('番茄', 2_000).items.some((i) => i.memory_id === id),
    false,
    'asOf == to 不命中（右开）'
  );
  console.log('✅ T-04 测试2通过：[from, to) 边界正确（from 含、to 不含）');
}

/** 3) 旧数据无 valid_from/invalidated_at：from=create_time、to=∞ */
function testLegacyData(): void {
  const store = new GradientMemoryStore();
  store.replaceLayerData({
    l1: [
      {
        memory_id: 'legacy_asof',
        content: '旧数据说住在北京',
        role: 'user',
        entity_tags: [],
        category_tags: [],
        emotion_tags: [],
        weight: 50,
        create_time: 500,
        update_time: 500,
      },
    ],
  });
  const cfg = store.getConfig();
  cfg.migration.enable_auto_trigger = false;
  const service = new GradientMemoryService(store);
  assert.equal(service.searchAsOf('北京', 499).total, 0, '早于 create_time 不命中');
  assert.ok(
    service.searchAsOf('北京', 500).items.some((i) => i.memory_id === 'legacy_asof'),
    'create_time 时刻起有效'
  );
  assert.ok(
    service.searchAsOf('北京', 999_999_999).items.some((i) => i.memory_id === 'legacy_asof'),
    '无 invalidated_at → 一直有效'
  );
  console.log('✅ T-04 测试3通过：旧数据按 create_time 生效、无失效时间');
}

/** 4) 空库/不命中：返回空结果 + as_of/historical:true，不报错 */
function testEmptyNoMatch(): void {
  const { service } = buildEnv();
  const res = service.searchAsOf('任何无命中的词', 1_234_567);
  assert.equal(res.total, 0);
  assert.equal(res.items.length, 0);
  assert.equal(res.as_of, 1_234_567);
  assert.equal(res.historical, true);
  console.log('✅ T-04 测试4通过：空库/无命中返回空结果并带历史标记');
}

/** 5) 非法 asOf → 抛 InvalidAsOfError（不静默返回空结果） */
function testInvalidAsOfThrows(): void {
  const { service } = buildEnv();
  const badInputs: Array<number | string | Date> = [
    NaN,
    Infinity,
    'not-a-date',
    '',
    new Date('bad'),
  ];
  for (const bad of badInputs) {
    assert.throws(
      () => service.searchAsOf('住在', bad),
      (e: unknown) => e instanceof InvalidAsOfError && e.name === 'InvalidAsOfError',
      `非法 asOf ${String(bad)} 应抛 InvalidAsOfError`
    );
  }
  console.log('✅ T-04 测试5通过：非法 asOf 抛 InvalidAsOfError（与空结果区分）');
}

/** 6) 检索内部异常：仍按既有风格 catch 成空结果（带 as_of/historical），不抛错 */
function testInternalErrorReturnsEmpty(): void {
  const { service, store } = buildEnv();
  const orig = store.getConfig.bind(store);
  (store as any).getConfig = () => {
    throw new Error('simulated internal error');
  };
  let res: ReturnType<GradientMemoryService['searchAsOf']> | undefined;
  assert.doesNotThrow(() => {
    res = service.searchAsOf('住在', 42);
  });
  assert.equal(res!.total, 0);
  assert.equal(res!.as_of, 42);
  assert.equal(res!.historical, true);
  (store as any).getConfig = orig;
  console.log('✅ T-04 测试6通过：内部异常返回空结果不抛错（与 InvalidAsOfError 分开）');
}

/** 7) options.features 透传：用 features 的 core_keywords 才能命中的词验证 */
function testFeaturesPassThrough(): void {
  const { store, service } = buildEnv();
  const id = addTimed(store, '我住在浦东新区', 1_000, null);
  // 原始 query 词 不在内容中；features.core_keywords 的 '浦东' 在内容中 → 只有透传才命中
  const noFeat = service.searchAsOf('临时住所', 5000);
  assert.equal(noFeat.total, 0, '无 features 时不命中');
  const withFeat = service.searchAsOf('临时住所', 5000, {
    features: {
      raw_keyword: '临时住所',
      core_keywords: ['临时住所', '浦东'],
      synonyms: [],
      related_entities: [],
    },
  });
  assert.ok(
    withFeat.items.some((i) => i.memory_id === id),
    'features 透传后命中'
  );
  console.log('✅ T-04 测试7通过：searchAsOf options.features 透传到检索');
}

/** 8) asOf 接受 number(ms) / Date / ISO 字符串（绝对时间） */
function testAsOfTypes(): void {
  const { store, service } = buildEnv();
  const oldId = addTimed(store, '我住在浦东新区', 1_000_000, 2_000_000);
  const asDate = service.searchAsOf('住在', new Date(1_500_000));
  assert.ok(asDate.items.some((i) => i.memory_id === oldId));
  assert.equal(asDate.as_of, 1_500_000);
  const asStr = service.searchAsOf('住在', new Date(1_500_000).toISOString());
  assert.equal(asStr.as_of, 1_500_000);
  assert.ok(asStr.items.some((i) => i.memory_id === oldId));
  console.log('✅ T-04 测试8通过：asOf 支持 ms 数字 / Date / ISO 字符串');
}

function run(): void {
  testOldAtPastNewAtNow();
  testIntervalBoundary();
  testLegacyData();
  testEmptyNoMatch();
  testInvalidAsOfThrows();
  testInternalErrorReturnsEmpty();
  testFeaturesPassThrough();
  testAsOfTypes();
  console.log('\n🎉 T-04 时间点历史查询测试全部通过（8项）');
}

run();
