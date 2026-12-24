import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import type { GradientLayerConfig } from '../types/gradient-layer.types.js';
import type { PurifyHook } from '../types/gradient-memory.types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function buildConfig(opts: { autoTrigger: boolean; l1Max?: number }): {
  layers: GradientLayerConfig[];
  [k: string]: unknown;
} {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.layers = cfg.layers.filter((l) => l.layer_id !== 'l3');
  const l1 = cfg.layers.find((l) => l.layer_id === 'l1')!;
  const l2 = cfg.layers.find((l) => l.layer_id === 'l2')!;
  l1.max_count = opts.l1Max ?? 4;
  l1.trigger_threshold = 0.75;
  l1.stop_threshold = 0.5;
  l2.max_count = 100;
  l2.upper_layer = null;
  l2.lower_layer = 'l1';
  cfg.migration.enable_auto_trigger = opts.autoTrigger;
  return cfg as unknown as { layers: GradientLayerConfig[]; [k: string]: unknown };
}

function writeItems(service: GradientMemoryService, n: number): void {
  for (let i = 1; i <= n; i++) {
    service.addMemory({
      content: `测试记忆${i}，项目A交付计划`,
      role: 'user',
      entity_tags: ['项目A'],
      weight: i * 10,
    });
  }
}

async function testAutoMigrationWithAsyncPurify(): Promise<void> {
  const cfg = buildConfig({ autoTrigger: true });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  service.setDefaultPurifyHook(async (item) => {
    await sleep(5);
    return { content: `【摘要】${item.content}` };
  });

  writeItems(service, 3); // L1 max=4, threshold=0.75 → 3条触发；stop=0.5 → 降到2条

  await sleep(50);

  const l1List = store.getLayerStore('l1')!.getList();
  const l2List = store.getLayerStore('l2')!.getList();
  assert.ok(l2List.length >= 1, '自动迁移应触发并迁入 L2');
  assert.ok(l1List.length <= 2, 'L1 应降到停止阈值');
  const moved = l2List[0]!;
  assert.ok(moved.content.startsWith('【摘要】'), 'L2 内容应为异步 purify 的摘要');
  console.log('✅ 迁移提纯测试1通过：自动迁移走异步 purify，L2 为摘要');
}

async function testAutoMigrationPurifyFallbackToOriginal(): Promise<void> {
  const cfg = buildConfig({ autoTrigger: true });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  service.setDefaultPurifyHook(async () => null); // 提纯失败

  writeItems(service, 3);
  await sleep(50);

  const l2List = store.getLayerStore('l2')!.getList();
  assert.ok(l2List.length >= 1, '提纯失败仍应完成迁移（降级原文）');
  assert.ok(l2List[0]!.content.includes('测试记忆'), '内容应为原文');
  console.log('✅ 迁移提纯测试2通过：异步 purify 返回 null 时降级原文搬运');
}

async function testAutoMigrationPurifyThrowsFallback(): Promise<void> {
  const cfg = buildConfig({ autoTrigger: true });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  service.setDefaultPurifyHook(async () => {
    throw new Error('模拟 LLM 异常');
  });

  writeItems(service, 3);
  await sleep(50);

  const l2List = store.getLayerStore('l2')!.getList();
  assert.ok(l2List.length >= 1, 'purify 抛错仍应完成迁移（降级原文）');
  assert.ok(l2List[0]!.content.includes('测试记忆'), '内容应为原文');
  console.log('✅ 迁移提纯测试3通过：异步 purify 抛异常降级原文搬运');
}

function testSyncMigrateUpAsyncPurifyWarnsAndFallsBack(): void {
  const cfg = buildConfig({ autoTrigger: false });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  writeItems(service, 3);

  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const res = service.migrateUp({
      purify: async (item) => ({ content: `【异步摘要】${item.content}` }),
    });
    assert.ok(res.migrated >= 1, '应完成迁移');
    const l2List = store.getLayerStore('l2')!.getList();
    assert.ok(l2List[0]!.content.includes('测试记忆'), '同步路径遇到 async purify 应降级原文');
    assert.ok(!l2List[0]!.content.startsWith('【异步摘要】'));
    assert.ok(
      warns.some((w) => w.includes('同步迁移不支持异步 purify')),
      '应有降级警告日志'
    );
  } finally {
    console.warn = origWarn;
  }
  console.log('✅ 迁移提纯测试4通过：同步 migrateUp 遇 async purify 警告并降级原文');
}

function testSyncMigrateUpWithSyncPurify(): void {
  const cfg = buildConfig({ autoTrigger: false });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  writeItems(service, 3);

  const res = service.migrateUp({
    purify: (item) => ({ content: `【同步摘要】${item.content}` }),
  });
  assert.ok(res.migrated >= 1, '应完成迁移');
  const l2List = store.getLayerStore('l2')!.getList();
  assert.ok(l2List[0]!.content.startsWith('【同步摘要】'), '同步 purify 应生效');
  console.log('✅ 迁移提纯测试5通过：同步 migrateUp 传同步 purify 正常提纯');
}

async function testDefaultHookUsedInManualAsyncTrigger(): Promise<void> {
  const cfg = buildConfig({ autoTrigger: false });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  service.setDefaultPurifyHook(async (item) => ({ content: `【默认摘要】${item.content}` }));
  writeItems(service, 3);

  const triggered = service.triggerMigrationAsync();
  assert.equal(triggered, true);
  await sleep(80);

  const l2List = store.getLayerStore('l2')!.getList();
  assert.ok(l2List.length >= 1, '异步触发应完成迁移');
  assert.ok(l2List[0]!.content.startsWith('【默认摘要】'), '未传 options.purify 时使用默认 hook');
  console.log('✅ 迁移提纯测试6通过：triggerMigrationAsync 未传 purify 时使用默认 hook');
}

async function testExplicitOptionOverridesDefaultHook(): Promise<void> {
  const cfg = buildConfig({ autoTrigger: false });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  service.setDefaultPurifyHook(async (item) => ({ content: `【默认】${item.content}` }));
  writeItems(service, 3);

  service.triggerMigrationAsync({
    purify: async (item) => ({ content: `【覆盖】${item.content}` }),
  });
  await sleep(80);

  const l2List = store.getLayerStore('l2')!.getList();
  assert.ok(l2List.length >= 1);
  assert.ok(l2List[0]!.content.startsWith('【覆盖】'), '显式 options.purify 应覆盖默认 hook');
  console.log('✅ 迁移提纯测试7通过：options.purify 显式传入优先于默认 hook');
}

async function testNoDefaultHookBehaviorUnchanged(): Promise<void> {
  const cfg = buildConfig({ autoTrigger: true });
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);
  // 不设置默认 hook

  writeItems(service, 3);
  await sleep(50);

  const l2List = store.getLayerStore('l2')!.getList();
  assert.ok(l2List.length >= 1);
  assert.ok(l2List[0]!.content.includes('测试记忆'), '无默认 hook 时原文搬运，与 v0.7.0 一致');
  console.log('✅ 迁移提纯测试8通过：未设默认 hook 时行为与 v0.7.0 一致');
}

// ---------- Q3（v0.8.1）：技能域继承默认 purify 钩子 ----------
function buildSkillConfig(autoTrigger = false) {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  const skill = structuredClone(cfg);
  // 用通用配置的 layer 结构快速构造一个 2 层技能域配置（sl1→sl2）
  const layers = [
    {
      ...skill.layers[0]!,
      layer_id: 'sl1',
      id_prefix: 'mem_sl1',
      max_count: 4,
      trigger_threshold: 0.75,
      stop_threshold: 0.5,
      upper_layer: 'sl2',
      lower_layer: null,
    },
    {
      ...skill.layers[1]!,
      layer_id: 'sl2',
      id_prefix: 'mem_sl2',
      max_count: 100,
      upper_layer: null,
      lower_layer: 'sl1',
    },
  ];
  cfg.layers = layers as typeof cfg.layers;
  cfg.migration.enable_auto_trigger = autoTrigger;
  return cfg;
}

function testSkillDomainInheritsDefaultPurifyHook(): void {
  const skillStore = new GradientMemoryStore(buildSkillConfig(false) as never);
  const service = new GradientMemoryService(new GradientMemoryStore(), skillStore);
  const skillService = service.getSkillService();
  assert.ok(skillService, '技能域应已挂载');
  const hook: PurifyHook = (item) => ({ content: `【技能摘要】${item.content}` });
  service.setDefaultPurifyHook(hook);
  assert.equal(
    skillService!.getDefaultPurifyHook(),
    hook,
    '技能域 Service 应继承主 Service 的默认 purify 钩子（Q3）'
  );
  console.log('✅ 迁移提纯测试9通过：setDefaultPurifyHook 传播到技能域 Service');
}

function testSkillDomainPurifyHookCleared(): void {
  const skillStore = new GradientMemoryStore(buildSkillConfig(false) as never);
  const service = new GradientMemoryService(new GradientMemoryStore(), skillStore);
  const skillService = service.getSkillService()!;
  service.setDefaultPurifyHook((item) => ({ content: `【摘要】${item.content}` }));
  service.setDefaultPurifyHook(null);
  assert.equal(skillService.getDefaultPurifyHook(), null, '清空默认钩子应同步到技能域');
  console.log('✅ 迁移提纯测试10通过：clear 默认钩子同步清空技能域');
}

function testAttachSkillStoreInheritsHook(): void {
  const service = new GradientMemoryService(new GradientMemoryStore());
  const hook: PurifyHook = (item) => ({ content: `【摘要】${item.content}` });
  service.setDefaultPurifyHook(hook);
  service.attachSkillStore(new GradientMemoryStore(buildSkillConfig(false) as never));
  assert.equal(
    service.getSkillService()!.getDefaultPurifyHook(),
    hook,
    'attachSkillStore 后新技能域 Service 应继承当前默认钩子'
  );
  console.log('✅ 迁移提纯测试11通过：attachSkillStore 继承当前默认钩子');
}

async function runTests(): Promise<void> {
  await testAutoMigrationWithAsyncPurify();
  await testAutoMigrationPurifyFallbackToOriginal();
  await testAutoMigrationPurifyThrowsFallback();
  testSyncMigrateUpAsyncPurifyWarnsAndFallsBack();
  testSyncMigrateUpWithSyncPurify();
  await testDefaultHookUsedInManualAsyncTrigger();
  await testExplicitOptionOverridesDefaultHook();
  await testNoDefaultHookBehaviorUnchanged();
  testSkillDomainInheritsDefaultPurifyHook();
  testSkillDomainPurifyHookCleared();
  testAttachSkillStoreInheritsHook();
  console.log('\n🎉 迁移 LLM 提纯测试全部通过（11项）');
}

runTests().catch((err) => {
  console.error(err);
  throw err;
});
