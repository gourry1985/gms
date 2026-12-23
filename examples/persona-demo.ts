// 人格/情感记忆示例：多 profile、切换、Prompt 段渲染、独立持久化语义演示
// 纯内存运行，不依赖 DSH 或外部服务
// 运行方式：npx tsx examples/persona-demo.ts
import {
  PersonaStore,
  PersonaService,
  GradientMemoryStore,
  GradientMemoryService,
  PermanentMemoryStore,
  PermanentMemoryService,
  MemoryContextBuilder,
} from '../src/index.js';

function main() {
  // 1. 人格独立模块（这里不落盘；落盘需 persist_enabled: true + persist_dir）
  const personaStore = new PersonaStore();
  const personaService = new PersonaService(personaStore);

  // 2. 设定两套人格 profile（多套并存，显式切换 active）
  const workPersona = personaService.setPersona({
    name: '工程助手',
    role: '技术协作',
    traits: ['严谨', '简洁', '直接'],
    speech_style: '少寒暄，先给结论，再给要点',
    opinion_style: '观点明确，附理由与风险',
    boundaries: ['不编造事实', '不确定时明确说明'],
  });

  const warmPersona = personaService.setPersona({
    name: '日常助手',
    role: '陪伴交流',
    traits: ['耐心', '温和'],
    speech_style: '口语化、轻松',
    opinion_style: '先共情，再给建议',
    boundaries: ['不评判用户', '不主动打探隐私'],
  });

  console.log('1) 已创建人格 profile:', [workPersona.persona_id, warmPersona.persona_id]);
  console.log('   当前 active:', personaService.getActivePersona()?.name ?? '无');

  // 3. 接入记忆上下文编排：有 active persona 时输出【人格设定】段，无则省略
  const gService = new GradientMemoryService(new GradientMemoryStore());
  const pService = new PermanentMemoryService(new PermanentMemoryStore());
  const builder = new MemoryContextBuilder(pService, gService, personaService);

  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });

  // 未激活时：无人格段
  const res1 = builder.build({ query: '项目A什么时候交付' });
  console.log('\n2) 未激活 persona 时包含【人格设定】:', res1.prompt.includes('【人格设定】'));

  // 切换到工程助手
  personaService.switchPersona(workPersona.persona_id);
  const res2 = builder.build({ query: '项目A什么时候交付' });
  console.log('3) 激活工程助手后 Prompt:\n' + res2.prompt);

  // 切换到日常助手
  personaService.switchPersona(warmPersona.persona_id);
  const res3 = builder.build({ query: '项目A什么时候交付' });
  console.log(
    '\n4) 切换到日常助手后【人格设定】段:\n' +
      (res3.prompt.split('\n\n').find((s) => s.startsWith('【人格设定】')) ?? '无')
  );

  // 5. 清除 active：后续不再输出人格段
  personaService.disablePersona();
  const res4 = builder.build({ query: '项目A什么时候交付' });
  console.log('\n5) 清除 active 后包含【人格设定】:', res4.prompt.includes('【人格设定】'));
}

main();
