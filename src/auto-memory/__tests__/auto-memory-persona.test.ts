import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../../permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from '../../permanent-memory/service/gradient-memory.service.js';
import { PermanentMemoryStore } from '../../permanent-memory/store/permanent-memory.store.js';
import { PermanentMemoryService } from '../../permanent-memory/service/permanent-memory.service.js';
import { MemorySchedulerService } from '../../permanent-memory/service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../../permanent-memory/service/confidence-adapter.service.js';
import { DialogWriterService } from '../../permanent-memory/service/dialog-writer.service.js';
import { DialogRetrieverService } from '../../permanent-memory/service/dialog-retriever.service.js';
import { AutoMemoryService } from '../service/auto-memory.service.js';
import { DEFAULT_AUTO_MEMORY_CONFIG } from '../config/auto-memory.default.js';
import { PersonaStore } from '../../persona/store/persona.store.js';
import { PersonaService } from '../../persona/service/persona.service.js';

function buildEnv(personaAutoInject: boolean, maxInjectChars?: number) {
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);

  const personaStore = new PersonaStore({ enabled: true, auto_inject: personaAutoInject });
  const personaService = new PersonaService(personaStore);

  const config = { ...DEFAULT_AUTO_MEMORY_CONFIG };
  if (maxInjectChars !== undefined) config.max_inject_chars = maxInjectChars;

  const autoMemory = new AutoMemoryService({
    gradientService: gService,
    dialogWriter: writer,
    dialogRetriever: retriever,
    config,
    logger: () => {},
    onWriteSuccess: () => {},
    personaProvider: personaService,
    persona_auto_inject: personaAutoInject,
  });

  return { autoMemory, gService, personaService };
}

function testPersonaAutoInjectOn(): void {
  const { autoMemory, gService, personaService } = buildEnv(true);
  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });
  const p = personaService.setPersona({
    name: '小G',
    traits: ['耐心'],
    speech_style: '口语化',
  });
  personaService.switchPersona(p.persona_id);

  const res = autoMemory.processUserMessage({
    session_id: 's1',
    content: '项目A什么时候交付',
  });
  assert.equal(res.retrieve.hit, true);
  assert.ok(res.retrieve.inject_text.includes('【人格设定】'), '应包含人格段');
  assert.ok(res.retrieve.inject_text.includes('名称：小G'));
  assert.ok(res.retrieve.inject_text.includes('<memory-context>'));
  const personaIdx = res.retrieve.inject_text.indexOf('【人格设定】');
  const memIdx = res.retrieve.inject_text.indexOf('<memory-context>');
  assert.ok(personaIdx >= 0 && memIdx > personaIdx, '人格段应在 memory-context 之前');
  console.log('✅ persona 自动注入测试1通过：开启 persona_auto_inject 时人格段在记忆上下文前');
}

function testPersonaAutoInjectOff(): void {
  const { autoMemory, gService, personaService } = buildEnv(false);
  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });
  const p = personaService.setPersona({ name: '小G' });
  personaService.switchPersona(p.persona_id);

  const res = autoMemory.processUserMessage({
    session_id: 's1',
    content: '项目A什么时候交付',
  });
  assert.equal(res.retrieve.hit, true);
  assert.equal(res.retrieve.inject_text.includes('【人格设定】'), false);
  console.log('✅ persona 自动注入测试2通过：persona_auto_inject=false 时不附加人格段');
}

function testNoActivePersonaNoInject(): void {
  const { autoMemory, gService } = buildEnv(true);
  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });
  const res = autoMemory.processUserMessage({
    session_id: 's1',
    content: '项目A什么时候交付',
  });
  assert.equal(res.retrieve.hit, true);
  assert.equal(res.retrieve.inject_text.includes('【人格设定】'), false);
  console.log('✅ persona 自动注入测试3通过：无 active persona 时不附加人格段');
}

function testLongPersonaFallsBackToMemoryOnly(): void {
  // 注入上限 600：无人格的记忆注入（约 380 字符）可通过；带人格会超限 → 回退为不带人格
  const { autoMemory, gService, personaService } = buildEnv(true, 600);
  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });
  // persona 渲染约 1000 字符（<= max_persona_chars 1200，不会被 persona 自身截断）
  const p = personaService.setPersona({
    name: '超长人格',
    speech_style: '很长的描述'.repeat(200),
  });
  personaService.switchPersona(p.persona_id);

  const res = autoMemory.processUserMessage({
    session_id: 's1',
    content: '项目A什么时候交付',
  });
  assert.equal(res.retrieve.hit, true);
  assert.equal(res.retrieve.inject_text.includes('【人格设定】'), false, '超长时回退为不带人格');
  assert.ok(res.retrieve.inject_text.includes('<memory-context>'));
  console.log('✅ persona 自动注入测试4通过：带人格超长时回退为不带人格的注入文本');
}

function runPersonaAutoMemoryTests(): void {
  testPersonaAutoInjectOn();
  testPersonaAutoInjectOff();
  testNoActivePersonaNoInject();
  testLongPersonaFallsBackToMemoryOnly();
  console.log('\n🎉 自动记忆人格注入测试全部通过（4项）');
}

runPersonaAutoMemoryTests();
