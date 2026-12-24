import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { ContextSliceStore } from '../../context-slice/context-slice.store.js';
import { ContextSliceService } from '../../context-slice/context-slice.service.js';
import { DEFAULT_SKILL_CONFIG } from '../config/skill-memory.default.js';
import { MemoryGovernanceService } from '../service/memory-governance.service.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';

function buildEnv() {
  const gStore = new GradientMemoryStore();
  const sStore = new GradientMemoryStore(structuredClone(DEFAULT_SKILL_CONFIG));
  const pStore = new PermanentMemoryStore();
  const cStore = new ContextSliceStore();
  let changed = 0;
  const governance = new MemoryGovernanceService({
    gradientStore: gStore,
    skillStore: sStore,
    permanentStore: pStore,
    contextSliceStore: cStore,
    onChanged: () => {
      changed++;
    },
  });
  const gService = new GradientMemoryService(gStore, sStore);
  const cService = new ContextSliceService(cStore);
  return {
    gStore,
    sStore,
    pStore,
    cStore,
    governance,
    gService,
    cService,
    getChanged: () => changed,
  };
}

function seed(env: ReturnType<typeof buildEnv>) {
  env.gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });
  env.gService.addSkillMemory({
    content: '部署步骤：先安装依赖再启动',
    role: 'user',
    entity_tags: ['部署'],
  });
  env.pStore.updateIdentityConfig({ persona_name: '测试助手' });
  const entity: CoreEntity = {
    entity_id: 'e_user',
    entity_type: 'person',
    entity_name: '用户',
    content: '用户是产品经理',
    source_confirm_flag: true,
    confirm_context: '测试',
    create_time: Date.now(),
    update_time: Date.now(),
  };
  env.pStore.setEntityList([entity]);
  env.cService.recordMessage('s1', {
    role: 'user',
    content: '项目A切片内容',
    timestamp: Date.now(),
  });
}

function testExportShapeAndRoundTrip(): void {
  const env1 = buildEnv();
  seed(env1);
  const bundle = env1.governance.exportMemoryBundle();

  assert.equal(bundle.format, 'gms-memory-bundle');
  assert.equal(bundle.version, 1);
  assert.ok(bundle.gradient.l1 && bundle.gradient.l1.length === 1);
  assert.ok(bundle.skill && bundle.skill.sl1 && bundle.skill.sl1.length === 1);
  assert.ok(bundle.permanent);
  assert.equal(bundle.permanent!.identity_config.persona_name, '测试助手');
  assert.ok(bundle.context_slices && bundle.context_slices.length === 1);

  const env2 = buildEnv();
  const res = env2.governance.importMemoryBundle(bundle);
  assert.equal(res.imported_gradient_items, 1);
  assert.equal(res.imported_skill_items, 1);
  assert.equal(res.imported_permanent, true);
  assert.equal(res.imported_context_slices, 1);

  assert.equal(env2.gService.getLayerList('l1').length, 1);
  assert.equal(env2.gService.getLayerList('l1')[0]!.content, '项目A原定下周五交付');
  assert.equal(
    env2.sStore.getLayerStore('sl1')!.getList()[0]!.content,
    '部署步骤：先安装依赖再启动'
  );
  assert.equal(env2.pStore.getIdentityConfig().persona_name, '测试助手');
  assert.equal(env2.pStore.getEntityList().length, 1);
  assert.equal(env2.cStore.getActiveSlice('s1')?.messages[0]?.content, '项目A切片内容');
  assert.equal(env2.getChanged(), 1);
  console.log('✅ 治理测试1通过：导出格式正确，导入往返一致并触发 onChanged');
}

function testInvalidBundleRejected(): void {
  const env = buildEnv();
  assert.throws(() => env.governance.importMemoryBundle(null), /顶层必须为对象/);
  assert.throws(() => env.governance.importMemoryBundle({ format: 'bad' }), /format 不匹配/);
  assert.throws(
    () =>
      env.governance.importMemoryBundle({ format: 'gms-memory-bundle', version: 99, gradient: {} }),
    /版本不受支持/
  );
  assert.throws(
    () =>
      env.governance.importMemoryBundle({ format: 'gms-memory-bundle', version: 1, gradient: [] }),
    /gradient 必须为对象/
  );
  console.log('✅ 治理测试2通过：非法记忆包被校验拒绝');
}

function testClearMemoryRequiresConfirmAndDefaults(): void {
  const env = buildEnv();
  seed(env);

  assert.throws(() => env.governance.clearMemoryData({ confirm: false }), /confirm/);

  const res = env.governance.clearMemoryData({ confirm: true });
  assert.equal(res.cleared_gradient_items, 1);
  assert.equal(res.cleared_skill_items, 1);
  assert.equal(res.cleared_context_slices, 1);
  assert.equal(res.cleared_permanent_entities, 0);
  assert.equal(env.pStore.getEntityList().length, 1, '默认不清永久实体');
  assert.equal(env.pStore.getIdentityConfig().persona_name, '测试助手');
  assert.equal(env.gStore.getLayerStore('l1')!.getList().length, 0);
  assert.equal(env.sStore.getLayerStore('sl1')!.getList().length, 0);
  assert.equal(env.cStore.size(), 0);
  assert.equal(env.getChanged(), 1);
  console.log('✅ 治理测试3通过：清空需 confirm，默认不清永久记忆');
}

function testClearMemoryIncludePermanentKeepsIdentity(): void {
  const env = buildEnv();
  seed(env);
  const res = env.governance.clearMemoryData({ confirm: true, include_permanent: true });
  assert.equal(res.cleared_permanent_entities, 1);
  assert.equal(env.pStore.getEntityList().length, 0, '永久实体应被清空');
  assert.equal(env.pStore.getIdentityConfig().persona_name, '测试助手', '身份设定保留');
  console.log('✅ 治理测试4通过：include_permanent=true 清实体，保留身份与规则');
}

async function testExportImportFileAndBackup(): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gms-governance-test-'));
  try {
    const env = buildEnv();
    seed(env);
    const bundlePath = path.join(dir, 'bundle.json');
    const backupPath = path.join(dir, 'backup.json');

    const exported = await env.governance.exportMemoryBundleToFile(bundlePath);
    assert.equal(exported.format, 'gms-memory-bundle');
    const raw = await fs.readFile(bundlePath, 'utf-8');
    assert.ok(raw.includes('gms-memory-bundle'));

    // 清空后从文件导入，并确认备份文件生成
    env.governance.clearMemoryData({ confirm: true, include_permanent: true });
    const res = await env.governance.importMemoryBundleFromFile(bundlePath, {
      backupFilePath: backupPath,
    });
    assert.equal(res.imported_gradient_items, 1);
    assert.equal(res.imported_skill_items, 1);
    assert.equal(res.imported_permanent, true);
    assert.equal(res.imported_context_slices, 1);

    const backupRaw = await fs.readFile(backupPath, 'utf-8');
    assert.ok(backupRaw.includes('gms-memory-bundle'));
    assert.equal(env.pStore.getEntityList().length, 1);
    assert.equal(env.cStore.getActiveSlice('s1')?.messages.length, 1);

    const files = await fs.readdir(dir);
    assert.equal(files.filter((f) => f.includes('.tmp-')).length, 0, '不应残留临时文件');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  console.log('✅ 治理测试5通过：文件导出/导入与导入前备份正常');
}

// Q4（v0.8.1）：原子性 —— 深度校验失败（坏切片/坏 permanent 条目）时，不改动任何现有数据
function testInvalidBundleDeepRejectedAtomically(): void {
  const env = buildEnv();
  seed(env);
  const beforeG = env.gService.getLayerList('l1').length;
  const beforeS = env.sStore.getLayerStore('sl1')!.getList().length;
  const beforeP = env.pStore.getEntityList().length;

  // 合法梯度/技能，但 context_slices 含非法元素（缺 slice_id）
  const bad = env.governance.exportMemoryBundle();
  (bad as { context_slices: unknown[] }).context_slices = [{ bad: true }];
  assert.throws(
    () => env.governance.importMemoryBundle(bad),
    /context_slices\[0\]/,
    '深度校验应拒绝非法 context_slices'
  );

  // 全部数据保持原样（未发生半更新）
  assert.equal(env.gService.getLayerList('l1').length, beforeG, '梯度数据不应被改动');
  assert.equal(env.sStore.getLayerStore('sl1')!.getList().length, beforeS, '技能数据不应被改动');
  assert.equal(env.pStore.getEntityList().length, beforeP, '永久实体不应被改动');
  // 梯度那一条内容仍是原来的
  assert.equal(env.gService.getLayerList('l1')[0]!.content, '项目A原定下周五交付');

  // 坏 permanent 条目（core_entity_store 非数组）同样被拒绝
  const bad2 = env.governance.exportMemoryBundle();
  (bad2.permanent as unknown as Record<string, unknown>).core_entity_store = 'not-array';
  assert.throws(() => env.governance.importMemoryBundle(bad2), /core_entity_store/);
  assert.equal(env.gService.getLayerList('l1').length, beforeG);
  console.log('✅ 治理测试6通过：深度校验失败被拒绝，现有数据保持不变（原子）');
}

// Q4（v0.8.1）：合法 bundle 全段更新
function testValidBundleReplacesAllSections(): void {
  const env1 = buildEnv();
  seed(env1);
  env1.gService.addMemory({ content: '另一条记忆用于第二环境校验', role: 'user' });
  const bundle = env1.governance.exportMemoryBundle();

  const env2 = buildEnv();
  env2.gService.addMemory({ content: '环境2原有记忆', role: 'user' });
  env2.governance.importMemoryBundle(bundle);

  assert.equal(env2.gService.getLayerList('l1').length, 2, '梯度应完全替换为 bundle 内容');
  assert.ok(env2.gService.getLayerList('l1').some((i) => i.content === '项目A原定下周五交付'));
  assert.ok(!env2.gService.getLayerList('l1').some((i) => i.content === '环境2原有记忆'));
  assert.equal(env2.sStore.getLayerStore('sl1')!.getList().length, 1);
  assert.equal(env2.pStore.getEntityList().length, 1);
  assert.equal(env2.cStore.size(), 1);
  console.log('✅ 治理测试7通过：合法 bundle 全段原子替换，旧数据不残留');
}

async function runGovernanceTests(): Promise<void> {
  testExportShapeAndRoundTrip();
  testInvalidBundleRejected();
  testClearMemoryRequiresConfirmAndDefaults();
  testClearMemoryIncludePermanentKeepsIdentity();
  await testExportImportFileAndBackup();
  testInvalidBundleDeepRejectedAtomically();
  testValidBundleReplacesAllSections();
  console.log('\n🎉 记忆治理 API 测试全部通过（7项）');
}

runGovernanceTests().catch((err) => {
  console.error(err);
  throw err;
});
