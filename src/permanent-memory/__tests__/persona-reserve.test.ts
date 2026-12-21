import assert from 'node:assert/strict';
import { MemoryContextBuilder } from '../service/memory-context.builder.js';
import type {
  PermanentContextProvider,
  PermanentPersonaContext,
} from '../service/memory-context.builder.js';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';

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

function testNoPersonaOmitsSection(): void {
  const builder = new MemoryContextBuilder(providerWithoutPersona(), buildService());
  const res = builder.build({ query: '你好' });
  assert.ok(res.prompt.includes('【永久记忆 · 基底恒定（最高优先级）】'));
  assert.equal(res.prompt.includes('【人格设定】'), false, '未提供 persona 时不出现人格设定段');
  console.log('✅ 人格预留测试1通过：无 persona 时 Prompt 不含人格设定段');
}

function testPersonaRendersSection(): void {
  const persona: PermanentPersonaContext = {
    name: '小G',
    traits: ['耐心', '严谨'],
    speech_style: '口语化、简短',
    opinion_style: '先共情再给建议',
    boundaries: ['不编造事实', '不做医疗诊断'],
  };
  const builder = new MemoryContextBuilder(providerWithPersona(persona), buildService());
  const res = builder.build({ query: '你好' });
  assert.ok(res.prompt.includes('【人格设定】'));
  assert.ok(res.prompt.includes('名称：小G'));
  assert.ok(res.prompt.includes('性格特质：耐心、严谨'));
  assert.ok(res.prompt.includes('表达风格：口语化、简短'));
  assert.ok(res.prompt.includes('观点表达：先共情再给建议'));
  assert.ok(res.prompt.includes('- 不编造事实'));
  assert.ok(res.prompt.includes('- 不做医疗诊断'));

  // 段落顺序：永久基底 → 人格设定
  const permIdx = res.prompt.indexOf('【永久记忆 · 基底恒定（最高优先级）】');
  const personaIdx = res.prompt.indexOf('【人格设定】');
  assert.ok(permIdx >= 0 && personaIdx > permIdx, '人格设定段应在永久基底之后');

  // 结果结构里也带上 persona
  assert.ok(res.permanent.persona);
  assert.equal(res.permanent.persona!.name, '小G');
  console.log('✅ 人格预留测试2通过：提供 persona 时正确渲染人格设定段，位于永久基底之后');
}

function testEmptyPersonaOmitted(): void {
  const builder = new MemoryContextBuilder(
    providerWithPersona({ name: '', traits: [], boundaries: [] }),
    buildService()
  );
  const res = builder.build({ query: '你好' });
  assert.equal(res.prompt.includes('【人格设定】'), false, '空 persona 不输出人格段');
  console.log('✅ 人格预留测试3通过：空 persona 自动省略人格设定段');
}

function runPersonaReserveTests(): void {
  testNoPersonaOmitsSection();
  testPersonaRendersSection();
  testEmptyPersonaOmitted();
  console.log('\n🎉 人格记忆结构预留测试全部通过（3项）');
}

runPersonaReserveTests();
