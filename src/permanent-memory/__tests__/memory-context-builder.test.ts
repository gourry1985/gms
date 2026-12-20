import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_SKILL_CONFIG } from '../config/skill-memory.default.js';
import { MemoryContextBuilder } from '../service/memory-context.builder.js';
import type { PermanentContextProvider } from '../service/memory-context.builder.js';

const mockProvider: PermanentContextProvider = {
  buildDialogContext() {
    return {
      identity: '测试助手',
      rules: ['规则一', '规则二'],
      matched_entities: ['用户'],
    };
  },
};

function buildService(withSkill = true) {
  const gStore = new GradientMemoryStore();
  if (withSkill) {
    const sStore = new GradientMemoryStore(structuredClone(DEFAULT_SKILL_CONFIG));
    return new GradientMemoryService(gStore, sStore);
  }
  return new GradientMemoryService(gStore);
}

function testDefaultSingleDomainRouting(): void {
  const service = buildService(true);
  service.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });
  service.addSkillMemory({ content: '部署步骤：先安装依赖', role: 'user', entity_tags: ['部署'] });

  const builder = new MemoryContextBuilder(mockProvider, service);
  const res = builder.build({ query: '项目A交付' });

  assert.equal(res.recalled_by_domain, undefined, '默认不返回按域明细');
  assert.ok(res.prompt.includes('【永久记忆 · 基底恒定（最高优先级）】'));
  assert.ok(res.prompt.includes('身份设定：测试助手'));
  assert.ok(res.prompt.includes('项目A原定下周五交付'));
  assert.equal(res.meta.domain, 'general');
  console.log('✅ Builder 测试1通过：默认单域路由保持原行为');
}

function testIncludeAllDomainsAggregatesBoth(): void {
  const service = buildService(true);
  service.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });
  service.addSkillMemory({
    content: '部署步骤：先安装依赖再启动',
    role: 'user',
    entity_tags: ['部署'],
  });

  const builder = new MemoryContextBuilder(mockProvider, service);
  const res = builder.build({ query: '项目A 部署', include_all_domains: true });

  assert.ok(res.recalled_by_domain, 'include_all_domains=true 应返回按域明细');
  assert.ok(
    res.recalled_by_domain!.general.total >= 1 || res.recalled_by_domain!.skill!.total >= 1
  );
  assert.ok(res.prompt.includes('【通用记忆】') || res.prompt.includes('【技能记忆】'));
  assert.ok(res.prompt.includes('项目A原定下周五交付'), '通用域内容应出现在 prompt');
  assert.ok(res.prompt.includes('部署步骤：先安装依赖再启动'), '技能域内容应出现在 prompt');
  console.log('✅ Builder 测试2通过：include_all_domains 聚合通用 + 技能域');
}

function testIncludeAllDomainsWithoutSkillStore(): void {
  const service = buildService(false);
  service.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });

  const builder = new MemoryContextBuilder(mockProvider, service);
  const res = builder.build({ query: '项目A', include_all_domains: true });

  assert.ok(res.recalled_by_domain, '仍返回按域明细结构');
  assert.equal(res.recalled_by_domain!.skill, null, '技能域未挂载时为 null');
  assert.ok(res.prompt.includes('【通用记忆】'));
  assert.ok(!res.prompt.includes('【技能记忆】'), '技能域未挂载时不应出现技能段');
  console.log('✅ Builder 测试3通过：技能域未挂载不报错，仅通用域');
}

function testIncludeAllDomainsOnlyGeneralData(): void {
  const service = buildService(true);
  service.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });

  const builder = new MemoryContextBuilder(mockProvider, service);
  const res = builder.build({ query: '项目A', include_all_domains: true });

  assert.equal(res.recalled_by_domain!.skill!.total, 0, '技能域无命中');
  assert.ok(res.prompt.includes('【通用记忆】'));
  assert.ok(!res.prompt.includes('【技能记忆】'), '技能域无命中时不出现技能段');
  console.log('✅ Builder 测试4通过：include_all_domains 仅通用域有命中时只展示通用段');
}

function testNoRecallOnlyPermanentSection(): void {
  const service = buildService(true);
  const builder = new MemoryContextBuilder(mockProvider, service);
  const res = builder.build({ query: '完全没有匹配的查询XYZ', include_all_domains: true });

  assert.equal(res.recalled.total, 0);
  assert.ok(res.prompt.includes('【永久记忆 · 基底恒定（最高优先级）】'));
  assert.ok(!res.prompt.includes('【通用记忆】'));
  assert.ok(!res.prompt.includes('【技能记忆】'));
  console.log('✅ Builder 测试5通过：无任何召回时仍输出永久基底段');
}

function testSingleDomainExplicitOverride(): void {
  const service = buildService(true);
  service.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });
  service.addSkillMemory({ content: '部署步骤：先安装依赖', role: 'user', entity_tags: ['部署'] });

  const builder = new MemoryContextBuilder(mockProvider, service);
  const res = builder.build({ query: '项目A 部署', domain: 'skill' });

  assert.equal(res.meta.domain, 'skill', '显式指定 skill 应覆盖路由');
  assert.ok(res.prompt.includes('部署步骤：先安装依赖'));
  console.log('✅ Builder 测试6通过：显式 domain 仍走单域路由，与 include_all_domains 互不干扰');
}

function runBuilderTests(): void {
  testDefaultSingleDomainRouting();
  testIncludeAllDomainsAggregatesBoth();
  testIncludeAllDomainsWithoutSkillStore();
  testIncludeAllDomainsOnlyGeneralData();
  testNoRecallOnlyPermanentSection();
  testSingleDomainExplicitOverride();
  console.log('\n🎉 MemoryContextBuilder 跨域编排测试全部通过（6项）');
}

runBuilderTests();
