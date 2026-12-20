// 多域记忆闭环示例：通用域 + 技能域 + 跨域按 ID 操作 + 跨域上下文 + 治理 API
// 纯内存运行，不依赖 DSH 或外部服务
// 运行方式：npx tsx examples/multi-domain-persistence.ts
import {
  GradientMemoryStore,
  GradientMemoryService,
  PermanentMemoryStore,
  PermanentMemoryService,
  DEFAULT_SKILL_CONFIG,
  MemoryContextBuilder,
  MemoryGovernanceService,
} from '../src/index.js';

function main() {
  // 1. 初始化：通用域 + 技能域 + 永久域
  const gStore = new GradientMemoryStore();
  const sStore = new GradientMemoryStore(structuredClone(DEFAULT_SKILL_CONFIG));
  const pStore = new PermanentMemoryStore();
  const service = new GradientMemoryService(gStore, sStore);
  const permanentService = new PermanentMemoryService(pStore);

  permanentService.addEntity({
    entity_id: 'e_user',
    entity_type: 'person',
    entity_name: '用户',
    content: '用户是产品经理，常住上海',
    source_confirm_flag: true,
    confirm_context: '用户明确确认',
    create_time: Date.now(),
    update_time: Date.now(),
  });

  // 2. 写入：通用域 + 技能域
  const generalId = service.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A', '交付'],
  });
  const skillContent = '部署步骤：先安装依赖，再配置环境变量，最后启动服务';
  const skillId = service.addSkillMemory({
    content: skillContent,
    role: 'user',
    entity_tags: ['部署'],
  });
  console.log('1) 写入完成:', { generalId, skillId });

  // 3. 跨域按 ID 操作（无需传 domain）
  const adjustRes = service.adjustMemory({
    memory_id: skillId,
    old_content: skillContent,
    new_content: '补充：启动前需检查端口占用',
    weight_delta: 10,
  });
  console.log('2) 按技能域 ID 调整:', adjustRes.status);
  console.log('   调整后内容:', service.getMemoryById(skillId)?.content);

  // 4. 跨域记忆上下文（永久基底 + 通用 + 技能）
  const builder = new MemoryContextBuilder(permanentService, service);
  const ctx = builder.build({ query: '项目A 部署', include_all_domains: true });
  console.log('\n3) 跨域记忆上下文 Prompt:\n' + ctx.prompt);

  // 5. 文件级治理：导出 → 清空 → 导入（内存包往返）
  const governance = new MemoryGovernanceService({
    gradientStore: gStore,
    skillStore: sStore,
    permanentStore: pStore,
  });
  const bundle = governance.exportMemoryBundle();
  console.log(
    '\n4) 导出记忆包: format=' +
      bundle.format +
      '，gradient.l1=' +
      (bundle.gradient.l1?.length ?? 0) +
      ' 条，skill.sl1=' +
      (bundle.skill?.sl1?.length ?? 0) +
      ' 条'
  );

  const clearRes = governance.clearMemoryData({
    confirm: true,
    include_permanent: false,
  });
  console.log('5) 清空（保留永久实体）:', clearRes);

  const importRes = governance.importMemoryBundle(bundle);
  console.log('6) 重新导入:', importRes);
  console.log('   导入后通用域 L1 条数:', service.getLayerList('l1').length);
  console.log(
    '   导入后技能域 SL1 条数:',
    service.getSkillService()?.getLayerList('sl1').length ?? 0
  );

  // 6. 遗忘（跨域按 ID）
  const forgotten = service.forgetMemory(generalId);
  console.log('\n7) 遗忘通用域记忆:', forgotten);
}

main();
