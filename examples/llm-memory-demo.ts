// LLM 参与类人记忆示例：写入判定 + 迁移提纯 + 检索语义扩展（可选，本地 Ollama）
// 运行方式：npx tsx examples/llm-memory-demo.ts
// 说明：本机没有 Ollama 时，SemanticExtractor 会按内置降级策略工作（judge→keep=true，purify→null，expand→degraded）
//      纯内存运行；不依赖 DSH
import {
  AutoMemoryService,
  DEFAULT_AUTO_MEMORY_CONFIG,
  DEFAULT_SEMANTIC_CONFIG,
  DialogWriterService,
  DialogRetrieverService,
  GradientMemoryStore,
  GradientMemoryService,
  LocalModelBootstrapResult, // 仅类型；若未导出则删除此行
  PermanentMemoryStore,
  PermanentMemoryService,
  MemorySchedulerService,
  ConfidenceAdapterService,
  SemanticExtractor,
  ensureLocalModel,
} from '../src/index.js';

async function main() {
  // 1. 可选：本地模型引导（若你本机 Ollama 没开，会自动尝试拉起）
  const bootstrap = await ensureLocalModel({
    base_url: DEFAULT_SEMANTIC_CONFIG.base_url,
    enabled: true,
    probe_timeout_ms: 1000,
    ready_timeout_ms: 15000,
  });
  console.log('1) 本地模型引导:', bootstrap.status, `elapsed=${bootstrap.elapsed_ms}ms`);

  // 2. 记忆服务链
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const confidenceAdapter = new ConfidenceAdapterService(gService);
  const dialogWriter = new DialogWriterService(gService);
  const dialogRetriever = new DialogRetrieverService(gService, scheduler, confidenceAdapter);

  // 3. SemanticExtractor + AutoMemoryService（注入 valueJudge / queryExpander / tagExtractor）
  const extractor = new SemanticExtractor({
    ...DEFAULT_SEMANTIC_CONFIG,
    timeout_ms: 15000, // 冷启动放宽；DSH 侧同样走 GMS_SEMANTIC_TIMEOUT_MS 覆盖
  });

  const autoMemory = new AutoMemoryService({
    gradientService: gService,
    dialogWriter,
    dialogRetriever,
    config: {
      ...DEFAULT_AUTO_MEMORY_CONFIG,
      llm_judge_enabled: true,
      query_expand_enabled: true,
    },
    valueJudge: extractor,
    queryExpander: extractor,
    tagExtractor: extractor,
    logger: (msg) => console.debug(msg),
  });

  // 4. 模拟两句对话
  for (const content of ['嗯', '我叫张三，住在杭州，喜欢打羽毛球']) {
    const preJudge = await autoMemory.judgeWriteValue(content);
    const preFeatures = await autoMemory.expandQueryForRetrieval(content);
    const preTags = await autoMemory.extractWriteTags(content);
    const res = autoMemory.processUserMessage({
      session_id: 'demo_session',
      content,
      pre_write_judge: preJudge,
      ...(preFeatures ? { pre_retrieve_features: preFeatures } : {}),
      ...(preTags ? { pre_tags: preTags } : {}),
    });
    console.log(`\n4) 输入: ${content}`);
    console.log('   write:', res.write, 'retrieve.hit:', res.retrieve.hit);
  }

  // 5. 查看入库条目的标签（LLM 补标签后 entity_tags 非空）
  const l1 = gStore.getLayerStore('l1')!.getList();
  console.log('\n5) L1 条目与标签:');
  for (const item of l1) {
    console.log(
      `   - ${item.content} | entity=${JSON.stringify(item.entity_tags)} | emotion=${JSON.stringify(item.emotion_tags)}`
    );
  }
}

main().catch((err) => {
  console.error(err);
  throw err;
});
