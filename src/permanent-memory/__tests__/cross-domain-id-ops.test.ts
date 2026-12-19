import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_SKILL_CONFIG } from '../config/skill-memory.default.js';

function buildService() {
  const gStore = new GradientMemoryStore();
  const sStore = new GradientMemoryStore(structuredClone(DEFAULT_SKILL_CONFIG));
  const service = new GradientMemoryService(gStore, sStore);
  return { service, gStore, sStore };
}

function testGetMemoryByIdAcrossDomains() {
  const { service } = buildService();
  const generalId = service.addMemory({ content: '通用域测试内容', role: 'user' });
  const skillId = service.addSkillMemory({
    content: '部署步骤：安装依赖后启动服务',
    role: 'user',
    entity_tags: ['部署'],
  });

  assert.ok(generalId.startsWith('mem_l1_'));
  assert.ok(skillId.startsWith('skill_sl1_'));
  assert.equal(service.getMemoryById(generalId)?.content, '通用域测试内容');
  assert.equal(service.getMemoryById(skillId)?.content, '部署步骤：安装依赖后启动服务');
  assert.equal(service.getMemoryById('not_exist_id'), null);
  console.log('✅ 跨域测试1通过：getMemoryById 可同时查找通用域与技能域');
}

function testAdjustMemoryBySkillId() {
  const { service } = buildService();
  const content = '部署步骤：安装依赖后启动服务';
  const skillId = service.addSkillMemory({ content, role: 'user' });

  const res = service.adjustMemory({
    memory_id: skillId,
    old_content: content,
    new_content: '补充：需要先配置环境变量',
    weight_delta: 10,
  });
  assert.equal(res.status, 'success', `调整技能域记忆应成功，实际: ${JSON.stringify(res)}`);
  const updated = service.getMemoryById(skillId)!;
  assert.ok(updated.content.includes('补充：需要先配置环境变量'));
  assert.ok(updated.weight >= 70);
  console.log('✅ 跨域测试2通过：adjustMemory 按技能域 ID 正常更新');
}

function testBoostWeightBySkillId() {
  const { service } = buildService();
  const skillId = service.addSkillMemory({ content: '技能域权重加固测试内容', role: 'user' });
  const before = service.getMemoryById(skillId)!.weight;
  service.boostMemoryWeight(skillId);
  const after = service.getMemoryById(skillId)!.weight;
  assert.equal(after, Math.min(100, before + 10));
  console.log('✅ 跨域测试3通过：boostMemoryWeight 按技能域 ID 正常加固');
}

function testBoostMemoryBySkillId() {
  const { service, sStore } = buildService();
  const content = '技能域加固：先备份再升级';
  const skillId = service.addSkillMemory({ content, role: 'user' });

  const res = service.boostMemory({
    memory_id: skillId,
    new_content: '补充：升级后需验证版本号',
    entity_tags: ['升级'],
  });
  assert.equal(res.status, 'success', `技能域 boostMemory 应成功，实际: ${JSON.stringify(res)}`);
  assert.ok(res.new_memory_id);
  assert.equal(service.getMemoryById(skillId), null, '旧技能记忆应被合并删除');
  const kept = service.getMemoryById(res.new_memory_id!);
  assert.ok(kept);
  assert.ok(kept!.content.includes('技能域加固：先备份再升级'));
  assert.ok(kept!.content.includes('补充：升级后需验证版本号'));
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 1);
  console.log('✅ 跨域测试4通过：boostMemory 按技能域 ID 写新并合并删旧');
}

function testForgetMemoryBySkillId() {
  const { service, sStore } = buildService();
  const skillId = service.addSkillMemory({ content: '待遗忘技能记忆', role: 'user' });

  assert.equal(service.forgetMemory(skillId), true);
  assert.equal(service.getMemoryById(skillId), null);
  assert.equal(sStore.getLayerStore('sl1')!.getList().length, 0);
  assert.equal(service.forgetMemory(skillId), false);
  console.log('✅ 跨域测试5通过：forgetMemory 按技能域 ID 正常删除');
}

function testMissingIdAcrossDomains() {
  const { service } = buildService();
  const adj = service.adjustMemory({ memory_id: 'missing_id', weight_delta: 10 });
  assert.equal(adj.status, 'failed');
  const boost = service.boostMemory({ memory_id: 'missing_id', new_content: 'x' });
  assert.equal(boost.status, 'failed');
  assert.equal(service.forgetMemory('missing_id'), false);
  console.log('✅ 跨域测试6通过：不存在的 ID 跨域操作返回失败，不抛错');
}

function testGeneralDomainUnaffected() {
  const { service } = buildService();
  const generalId = service.addMemory({ content: '通用域正常内容', role: 'user' });
  const res = service.adjustMemory({
    memory_id: generalId,
    old_content: '通用域正常内容',
    new_content: '追加内容',
    weight_delta: 10,
  });
  assert.equal(res.status, 'success');
  assert.ok(service.getMemoryById(generalId)!.content.includes('追加内容'));
  assert.equal(service.forgetMemory(generalId), true);
  console.log('✅ 跨域测试7通过：通用域按 ID 操作保持正常');
}

function runCrossDomainTests() {
  testGetMemoryByIdAcrossDomains();
  testAdjustMemoryBySkillId();
  testBoostWeightBySkillId();
  testBoostMemoryBySkillId();
  testForgetMemoryBySkillId();
  testMissingIdAcrossDomains();
  testGeneralDomainUnaffected();
  console.log('\n🎉 跨域按 ID 操作测试全部通过（7项）');
}

runCrossDomainTests();
