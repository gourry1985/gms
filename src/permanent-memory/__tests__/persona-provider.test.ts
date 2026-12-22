import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemoryContextBuilder } from '../service/memory-context.builder.js';
import type {
  PermanentContextProvider,
  PermanentPersonaContext,
  PersonaContextProvider,
} from '../service/memory-context.builder.js';
import { PersonaStore } from '../../persona/store/persona.store.js';
import { PersonaService } from '../../persona/service/persona.service.js';

function buildService(): GradientMemoryService {
  return new GradientMemoryService(new GradientMemoryStore());
}

function providerWithoutPersona(): PermanentContextProvider {
  return {
    buildDialogContext() {
      return {
        identity: '测试助手',
        rules: ['规则一'],
        matched_entities: [],
      };
    },
  };
}

function providerWithPersona(persona: PermanentPersonaContext): PermanentContextProvider {
  return {
    buildDialogContext() {
      return {
        identity: '测试助手',
        rules: ['规则一'],
        matched_entities: [],
        persona,
      };
    },
  };
}

function mockPersonaProvider(persona: PermanentPersonaContext | null): PersonaContextProvider {
  return {
    getActivePersonaContext() {
      return persona;
    },
  };
}

function testNoPersonaProviderUnchanged(): void {
  const builder = new MemoryContextBuilder(providerWithoutPersona(), buildService());
  const res = builder.build({ query: '你好' });
  assert.ok(res.prompt.includes('【永久记忆 · 基底恒定（最高优先级）】'));
  assert.equal(res.prompt.includes('【人格设定】'), false, '未传 personaProvider 时无人格段');
  console.log('✅ personaProvider 测试1通过：未传 personaProvider 时行为不变');
}

function testPersonaProviderProvidesSection(): void {
  const persona: PermanentPersonaContext = {
    name: '小G',
    traits: ['耐心', '严谨'],
    speech_style: '口语化',
    boundaries: ['不编造'],
  };
  const builder = new MemoryContextBuilder(
    providerWithoutPersona(),
    buildService(),
    mockPersonaProvider(persona)
  );
  const res = builder.build({ query: '你好' });

  assert.ok(res.prompt.includes('【人格设定】'), '应从 personaProvider 输出人格段');
  assert.ok(res.prompt.includes('名称：小G'));
  assert.ok(res.prompt.includes('性格特质：耐心、严谨'));
  assert.ok(res.prompt.includes('表达风格：口语化'));
  assert.ok(res.prompt.includes('- 不编造'));
  assert.ok(res.permanent.persona, '结果中应回填 permanent.persona');
  assert.equal(res.permanent.persona!.name, '小G');

  const permIdx = res.prompt.indexOf('【永久记忆 · 基底恒定（最高优先级）】');
  const personaIdx = res.prompt.indexOf('【人格设定】');
  assert.ok(permIdx >= 0 && personaIdx > permIdx, '人格段应在永久基底之后');
  console.log('✅ personaProvider 测试2通过：personaProvider 提供内容时渲染人格段，顺序正确');
}

function testPersonaProviderNullOmits(): void {
  const builder = new MemoryContextBuilder(
    providerWithoutPersona(),
    buildService(),
    mockPersonaProvider(null)
  );
  const res = builder.build({ query: '你好' });
  assert.equal(res.prompt.includes('【人格设定】'), false);
  assert.equal(res.permanent.persona, undefined);
  console.log('✅ personaProvider 测试3通过：provider 返回 null 时不输出人格段');
}

function testPermanentPersonaTakesPrecedence(): void {
  const permanentPersona: PermanentPersonaContext = { name: '来自永久记忆的人格' };
  const providerPersona: PermanentPersonaContext = { name: '来自 personaProvider 的人格' };
  const builder = new MemoryContextBuilder(
    providerWithPersona(permanentPersona),
    buildService(),
    mockPersonaProvider(providerPersona)
  );
  const res = builder.build({ query: '你好' });
  assert.ok(res.prompt.includes('名称：来自永久记忆的人格'));
  assert.equal(
    res.prompt.includes('来自 personaProvider 的人格'),
    false,
    '永久记忆已提供 persona 时不应被覆盖'
  );
  console.log('✅ personaProvider 测试4通过：permanent.persona 优先于 personaProvider');
}

function testEmptyProviderPersonaOmitted(): void {
  const builder = new MemoryContextBuilder(
    providerWithoutPersona(),
    buildService(),
    mockPersonaProvider({ name: '   ', traits: [], boundaries: [] })
  );
  const res = builder.build({ query: '你好' });
  assert.equal(res.prompt.includes('【人格设定】'), false, '空内容 persona 应省略');
  console.log('✅ personaProvider 测试5通过：provider 返回空 persona 时省略');
}

function testPersonaServiceIntegration(): void {
  const pStore = new PersonaStore();
  const pService = new PersonaService(pStore);
  const p = pService.setPersona({
    name: '真实人格',
    traits: ['理性'],
    speech_style: '简洁',
  });

  // 未激活：无人格段
  const builder1 = new MemoryContextBuilder(providerWithoutPersona(), buildService(), pService);
  const res1 = builder1.build({ query: '你好' });
  assert.equal(res1.prompt.includes('【人格设定】'), false, '未激活时无人格段');

  // 激活后：有人格段
  pService.switchPersona(p.persona_id);
  const res2 = builder1.build({ query: '你好' });
  assert.ok(res2.prompt.includes('【人格设定】'));
  assert.ok(res2.prompt.includes('名称：真实人格'));
  assert.ok(res2.prompt.includes('性格特质：理性'));
  assert.ok(res2.prompt.includes('表达风格：简洁'));
  console.log('✅ personaProvider 测试6通过：PersonaService 直接作为 provider 正常接入');
}

function testProviderThrowsIgnored(): void {
  const throwingProvider: PersonaContextProvider = {
    getActivePersonaContext() {
      throw new Error('provider failure');
    },
  };
  const builder = new MemoryContextBuilder(
    providerWithoutPersona(),
    buildService(),
    throwingProvider
  );
  const res = builder.build({ query: '你好' });
  assert.ok(
    res.prompt.includes('【永久记忆 · 基底恒定（最高优先级）】'),
    'provider 异常不应影响构建'
  );
  assert.equal(res.prompt.includes('【人格设定】'), false);
  console.log('✅ personaProvider 测试7通过：provider 异常被忽略，不影响构建');
}

function runPersonaProviderTests(): void {
  testNoPersonaProviderUnchanged();
  testPersonaProviderProvidesSection();
  testPersonaProviderNullOmits();
  testPermanentPersonaTakesPrecedence();
  testEmptyProviderPersonaOmitted();
  testPersonaServiceIntegration();
  testProviderThrowsIgnored();
  console.log('\n🎉 MemoryContextBuilder 接入 persona provider 测试全部通过（7项）');
}

runPersonaProviderTests();
