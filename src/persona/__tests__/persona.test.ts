import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PersonaStore } from '../store/persona.store.js';
import { PersonaService } from '../service/persona.service.js';
import { resolvePersonaEnvConfig } from '../config/persona.env.js';
import type { PersonaConfig } from '../types/persona.types.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gms-persona-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function buildEnv(customConfig?: Partial<PersonaConfig>) {
  const store = new PersonaStore(customConfig);
  const service = new PersonaService(store);
  return { store, service };
}

function testSetAndGetPersona(): void {
  const { service } = buildEnv();
  const p = service.setPersona({
    name: '小G',
    role: '助手',
    traits: ['耐心', '严谨'],
    speech_style: '口语化',
    opinion_style: '先共情再建议',
    boundaries: ['不编造', '不做医疗诊断'],
  });
  assert.ok(p.persona_id.startsWith('persona_'));
  assert.equal(p.name, '小G');
  assert.deepEqual(p.traits, ['耐心', '严谨']);
  assert.equal(p.enabled, true);
  const got = service.getPersonaById(p.persona_id);
  assert.ok(got);
  assert.equal(got!.name, '小G');
  console.log('✅ 人格测试1通过：setPersona 创建与查询');
}

function testUpdatePersona(): void {
  const { service } = buildEnv();
  const p1 = service.setPersona({ name: 'A', traits: ['t1'] });
  const p2 = service.setPersona({ persona_id: p1.persona_id, name: 'B', traits: ['t2'] });
  assert.equal(p2.persona_id, p1.persona_id);
  assert.equal(p2.name, 'B');
  assert.equal(p2.create_time, p1.create_time, '更新应保留 create_time');
  assert.ok(p2.update_time >= p1.update_time);
  console.log('✅ 人格测试2通过：更新已有 profile 保留 create_time');
}

function testSwitchAndActive(): void {
  const { service } = buildEnv();
  const p1 = service.setPersona({ name: 'A' });
  const p2 = service.setPersona({ name: 'B' });
  assert.equal(service.getActivePersona(), null, '初始无 active');
  assert.equal(service.switchPersona(p1.persona_id), true);
  assert.equal(service.getActivePersona()?.persona_id, p1.persona_id);
  assert.equal(service.switchPersona(p2.persona_id), true);
  assert.equal(service.getActivePersona()?.persona_id, p2.persona_id);
  assert.equal(service.switchPersona('not_exist'), false);
  console.log('✅ 人格测试3通过：多 profile 切换 active');
}

function testRemoveAndDisable(): void {
  const { service } = buildEnv();
  const p1 = service.setPersona({ name: 'A' });
  service.switchPersona(p1.persona_id);
  assert.equal(service.removePersona(p1.persona_id), true);
  assert.equal(service.getActivePersona(), null, '移除 active 后 active 清空');
  assert.equal(service.removePersona(p1.persona_id), false);

  const p2 = service.setPersona({ name: 'B' });
  service.switchPersona(p2.persona_id);
  service.disablePersona();
  assert.equal(service.getActivePersona(), null);
  assert.equal(service.listPersonas().length, 1);
  console.log('✅ 人格测试4通过：移除与 disable active');
}

function testGetActivePersonaContext(): void {
  const { service } = buildEnv();
  assert.equal(service.getActivePersonaContext(), null, '无 profile 返回 null');

  const p = service.setPersona({
    name: '小G',
    traits: ['耐心'],
    speech_style: '口语化',
    boundaries: ['不编造'],
  });
  assert.equal(service.getActivePersonaContext(), null, '未激活时返回 null');

  service.switchPersona(p.persona_id);
  const ctx = service.getActivePersonaContext();
  assert.ok(ctx);
  assert.equal(ctx!.name, '小G');
  assert.deepEqual(ctx!.traits, ['耐心']);
  assert.equal(ctx!.speech_style, '口语化');
  assert.deepEqual(ctx!.boundaries, ['不编造']);
  console.log('✅ 人格测试5通过：激活后返回 persona 上下文');
}

function testDisabledModule(): void {
  const { service } = buildEnv({ enabled: false });
  const p = service.setPersona({ name: '小G' });
  service.switchPersona(p.persona_id);
  assert.equal(service.getActivePersonaContext(), null, '模块关闭时返回 null');
  console.log('✅ 人格测试6通过：模块 enabled=false 时不输出 persona');
}

function testMaxPersonaCharsTruncation(): void {
  const { service } = buildEnv({ max_persona_chars: 60 });
  const p = service.setPersona({
    name: '小G',
    traits: ['特质1', '特质2'],
    speech_style: '很长的表达风格描述'.repeat(5),
    opinion_style: '很长的观点表达描述'.repeat(5),
    boundaries: ['边界1', '边界2', '边界3', '边界4'],
  });
  service.switchPersona(p.persona_id);
  const ctx = service.getActivePersonaContext();
  assert.ok(ctx, '截断后仍应有内容（至少保留 name）');
  const rendered = ['【人格设定】'];
  if (ctx!.name) rendered.push(`名称：${ctx!.name}`);
  if (ctx!.traits && ctx!.traits.length) rendered.push(`性格特质：${ctx!.traits.join('、')}`);
  if (ctx!.speech_style) rendered.push(`表达风格：${ctx!.speech_style}`);
  if (ctx!.opinion_style) rendered.push(`观点表达：${ctx!.opinion_style}`);
  if (ctx!.boundaries && ctx!.boundaries.length) {
    rendered.push('边界与禁忌：');
    for (const b of ctx!.boundaries) rendered.push(`- ${b}`);
  }
  const len = rendered.join('\n').length;
  assert.ok(len <= 60, `渲染长度 ${len} 应 <= 60`);
  console.log('✅ 人格测试7通过：max_persona_chars 截断生效');
}

async function testPersistenceRoundTrip(): Promise<void> {
  await withTempDir(async (dir) => {
    const store = new PersonaStore({ persist_enabled: true, persist_dir: dir });
    await store.loadFromDisk();
    const service = new PersonaService(store);
    const p = service.setPersona({ name: '小G', traits: ['耐心'] });
    service.switchPersona(p.persona_id);
    await store.flush();

    const filePath = path.join(dir, 'persona.json');
    const raw = await fs.readFile(filePath, 'utf-8');
    const data = JSON.parse(raw);
    assert.equal(data.version, 1);
    assert.equal(data.active_persona_id, p.persona_id);
    assert.equal(data.profiles.length, 1);
    assert.equal(data.profiles[0].name, '小G');

    const files = await fs.readdir(dir);
    assert.equal(files.filter((f) => f.includes('.tmp-')).length, 0);

    const store2 = new PersonaStore({ persist_enabled: true, persist_dir: dir });
    await store2.loadFromDisk();
    const service2 = new PersonaService(store2);
    assert.equal(service2.getActivePersona()?.name, '小G');
    assert.deepEqual(service2.getActivePersona()?.traits, ['耐心']);
  });
  console.log('✅ 人格测试8通过：原子落盘与加载恢复正确');
}

async function testLoadSkipsInvalid(): Promise<void> {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'persona.json');
    await fs.writeFile(filePath, '{broken', 'utf-8');
    const store = new PersonaStore({ persist_enabled: true, persist_dir: dir });
    await store.loadFromDisk();
    assert.equal(store.size(), 0, '损坏文件应被忽略，不崩溃');

    const data = {
      version: 1,
      active_persona_id: 'p1',
      profiles: [
        {
          persona_id: 'p1',
          name: 'A',
          traits: [],
          boundaries: [],
          create_time: 1,
          update_time: 1,
          enabled: true,
        },
        {
          persona_id: 'p1',
          name: 'A2',
          traits: [],
          boundaries: [],
          create_time: 2,
          update_time: 2,
          enabled: true,
        },
        { persona_id: 'p2', name: '', traits: [], boundaries: [] },
        { persona_id: '', name: 'C' },
      ],
    };
    await fs.writeFile(filePath, JSON.stringify(data), 'utf-8');
    const store2 = new PersonaStore({ persist_enabled: true, persist_dir: dir });
    await store2.loadFromDisk();
    assert.equal(store2.size(), 1, '重复与无效 profile 应被清洗');
    assert.equal(store2.getProfile('p1')?.name, 'A', '重复 id 保留首次');
    assert.equal(store2.getActiveProfile()?.persona_id, 'p1');
  });
  console.log('✅ 人格测试9通过：加载清洗无效/重复 profile');
}

function testEnvResolver(): void {
  const r1 = resolvePersonaEnvConfig({});
  assert.equal(r1.enabled, true);
  assert.equal(r1.auto_inject, false);
  assert.equal(r1.source, 'default');

  const r2 = resolvePersonaEnvConfig({ GMS_PERSONA: '0' });
  assert.equal(r2.enabled, false);

  const r3 = resolvePersonaEnvConfig({ GMS_PERSONA_AUTO_INJECT: '1' });
  assert.equal(r3.auto_inject, true);
  assert.equal(r3.enabled, true);

  const r4 = resolvePersonaEnvConfig({ GMS_PERSONA: 'off', GMS_PERSONA_AUTO_INJECT: 'true' });
  assert.equal(r4.enabled, false);
  assert.equal(r4.auto_inject, true);
  console.log('✅ 人格测试10通过：环境变量解析正确');
}

function testStatus(): void {
  const { service } = buildEnv({ auto_inject: true });
  const p = service.setPersona({ name: 'A' });
  service.switchPersona(p.persona_id);
  const status = service.getStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.active_persona_id, p.persona_id);
  assert.equal(status.profile_count, 1);
  assert.equal(status.auto_inject, true);
  console.log('✅ 人格测试11通过：status 返回正确');
}

async function runPersonaTests(): Promise<void> {
  testSetAndGetPersona();
  testUpdatePersona();
  testSwitchAndActive();
  testRemoveAndDisable();
  testGetActivePersonaContext();
  testDisabledModule();
  testMaxPersonaCharsTruncation();
  await testPersistenceRoundTrip();
  await testLoadSkipsInvalid();
  testEnvResolver();
  testStatus();
  console.log('\n🎉 人格/情感记忆测试全部通过（11项）');
}

runPersonaTests().catch((err) => {
  console.error(err);
  throw err;
});
