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
import type {
  AutoMemoryConfig,
  AutoMemoryQueryExpander,
  AutoMemoryQueryExpanderResult,
  AutoMemoryServiceDeps,
} from '../types/auto-memory.types.js';

interface MockExpanderState {
  calls: number;
  next: AutoMemoryQueryExpanderResult | Error;
}

function makeMockExpander(state: MockExpanderState): AutoMemoryQueryExpander {
  return {
    async expandQuery(_text: string): Promise<AutoMemoryQueryExpanderResult> {
      state.calls++;
      if (state.next instanceof Error) throw state.next;
      return state.next;
    },
  };
}

function buildEnv(opts: { config?: Partial<AutoMemoryConfig>; expanderState?: MockExpanderState }) {
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);

  const config: AutoMemoryConfig = { ...DEFAULT_AUTO_MEMORY_CONFIG, ...opts.config };

  const deps: AutoMemoryServiceDeps = {
    gradientService: gService,
    dialogWriter: writer,
    dialogRetriever: retriever,
    config,
    logger: () => {},
    onWriteSuccess: () => {},
  };
  if (opts.expanderState) {
    deps.queryExpander = makeMockExpander(opts.expanderState);
  }

  const service = new AutoMemoryService(deps);
  return { service, gService, retriever, expanderState: opts.expanderState };
}

async function testExpandDisabledByDefault(): Promise<void> {
  const state: MockExpanderState = {
    calls: 0,
    next: { core_keywords: ['x'], synonyms: ['y'], related_entities: ['z'] },
  };
  const { service } = buildEnv({ expanderState: state });

  assert.equal(service.hasLlmQueryExpander(), false, '默认 query_expand_enabled=false');

  const features = await service.expandQueryForRetrieval('测试');
  assert.equal(state.calls, 0, '未开启不应调用 expander');
  assert.equal(features, undefined);
  console.log('✅ 语义扩展测试1通过：默认关闭时不调用 expander');
}

async function testExpandNormalReturnsFeatures(): Promise<void> {
  const state: MockExpanderState = {
    calls: 0,
    next: {
      core_keywords: ['海鲜过敏'],
      synonyms: ['海鲜忌口'],
      related_entities: ['虾', '蟹'],
    },
  };
  const { service } = buildEnv({
    config: { query_expand_enabled: true },
    expanderState: state,
  });

  const features = await service.expandQueryForRetrieval('海鲜过敏不能吃什么');
  assert.equal(state.calls, 1);
  assert.ok(features);
  assert.equal(features!.raw_keyword, '海鲜过敏不能吃什么');
  assert.deepEqual(features!.core_keywords, ['海鲜过敏']);
  assert.deepEqual(features!.synonyms, ['海鲜忌口']);
  assert.deepEqual(features!.related_entities, ['虾', '蟹']);
  console.log('✅ 语义扩展测试2通过：正常返回 features 并含 raw_keyword');
}

async function testExpandDegradedEntersCooldown(): Promise<void> {
  const state: MockExpanderState = {
    calls: 0,
    next: {
      core_keywords: ['海鲜过敏'],
      synonyms: [],
      related_entities: [],
      degraded: true,
    },
  };
  const { service } = buildEnv({
    config: { query_expand_enabled: true, query_expand_cooldown_ms: 60000 },
    expanderState: state,
  });

  const f1 = await service.expandQueryForRetrieval('海鲜过敏');
  assert.equal(state.calls, 1);
  assert.equal(f1, undefined, 'degraded 时返回 undefined');
  assert.equal(service.hasLlmQueryExpander(), false, '降级后进入冷却');

  const f2 = await service.expandQueryForRetrieval('另一句');
  assert.equal(state.calls, 1, '冷却期间不再调用 expander');
  assert.equal(f2, undefined);
  console.log('✅ 语义扩展测试3通过：degraded 进入冷却，冷却期间不重复调用');
}

async function testExpandErrorEntersCooldown(): Promise<void> {
  const state: MockExpanderState = { calls: 0, next: new Error('连接失败') };
  const { service } = buildEnv({
    config: { query_expand_enabled: true },
    expanderState: state,
  });

  const f1 = await service.expandQueryForRetrieval('测试');
  assert.equal(state.calls, 1);
  assert.equal(f1, undefined);

  const f2 = await service.expandQueryForRetrieval('测试2');
  assert.equal(state.calls, 1, '异常后进入冷却');
  assert.equal(f2, undefined);
  console.log('✅ 语义扩展测试4通过：异常进入冷却');
}

async function testExpandDisabledReturnsUndefined(): Promise<void> {
  const state: MockExpanderState = {
    calls: 0,
    next: { core_keywords: ['x'], synonyms: ['y'], related_entities: [] },
  };
  const { service } = buildEnv({
    config: { query_expand_enabled: false },
    expanderState: state,
  });
  const f = await service.expandQueryForRetrieval('测试');
  assert.equal(f, undefined);
  assert.equal(state.calls, 0);
  console.log('✅ 语义扩展测试5通过：query_expand_enabled=false 不调用 expander');
}

async function testNoExpanderReturnsUndefined(): Promise<void> {
  const { service } = buildEnv({
    config: { query_expand_enabled: true },
  });
  const f = await service.expandQueryForRetrieval('测试');
  assert.equal(f, undefined);
  console.log('✅ 语义扩展测试6通过：未提供 queryExpander 时返回 undefined');
}

async function testProcessUserMessagePassesFeaturesToRetriever(): Promise<void> {
  const { service, gService, retriever } = buildEnv({
    config: { query_expand_enabled: true },
    expanderState: {
      calls: 1,
      next: {
        core_keywords: ['海鲜过敏'],
        synonyms: ['海鲜忌口'],
        related_entities: [],
      },
    },
  });

  gService.addMemory({
    content: '用户对海鲜过敏',
    role: 'user',
    entity_tags: ['海鲜过敏'],
  });

  // 捕获 dialogRetriever.getContext 的调用参数
  const captured: Array<{ options?: unknown }> = [];
  const origGetContext = retriever.getContext.bind(retriever);
  retriever.getContext = ((input: string, options?: unknown) => {
    captured.push({ options });
    return origGetContext(input, options as never);
  }) as typeof retriever.getContext;

  const features = await service.expandQueryForRetrieval('海鲜过敏不能吃什么');
  assert.ok(features);

  const res = service.processUserMessage({
    session_id: 's1',
    content: '海鲜过敏不能吃什么',
    pre_retrieve_features: features,
  });
  assert.equal(captured.length, 1);
  const passedOptions = captured[0]!.options as { force: boolean; features?: unknown };
  assert.equal(passedOptions.force, true);
  assert.ok(passedOptions.features, 'pre_retrieve_features 应被传入 dialogRetriever');
  console.log('✅ 语义扩展测试7通过：pre_retrieve_features 透传进 dialogRetriever.getContext');
}

async function testProcessUserMessageWithoutFeatures(): Promise<void> {
  const { service, gService, retriever } = buildEnv({
    config: { query_expand_enabled: true },
    expanderState: {
      calls: 0,
      next: { core_keywords: ['x'], synonyms: [], related_entities: [] },
    },
  });

  gService.addMemory({
    content: '用户对海鲜过敏',
    role: 'user',
    entity_tags: ['海鲜过敏'],
  });

  const captured: Array<{ options?: unknown }> = [];
  const origGetContext = retriever.getContext.bind(retriever);
  retriever.getContext = ((input: string, options?: unknown) => {
    captured.push({ options });
    return origGetContext(input, options as never);
  }) as typeof retriever.getContext;

  // 不传 pre_retrieve_features，走原路径
  service.processUserMessage({
    session_id: 's1',
    content: '海鲜过敏',
  });
  assert.equal(captured.length, 1);
  const passedOptions = captured[0]!.options as { force: boolean; features?: unknown };
  assert.equal(passedOptions.force, true);
  assert.equal(passedOptions.features, undefined, '未传 pre_retrieve_features 时无 features');
  console.log('✅ 语义扩展测试8通过：未传 pre_retrieve_features 时行为与 v0.7.0 一致');
}

async function runTests(): Promise<void> {
  await testExpandDisabledByDefault();
  await testExpandNormalReturnsFeatures();
  await testExpandDegradedEntersCooldown();
  await testExpandErrorEntersCooldown();
  await testExpandDisabledReturnsUndefined();
  await testNoExpanderReturnsUndefined();
  await testProcessUserMessagePassesFeaturesToRetriever();
  await testProcessUserMessageWithoutFeatures();
  console.log('\n🎉 AutoMemory LLM 语义扩展测试全部通过（8项）');
}

runTests().catch((err) => {
  console.error(err);
  throw err;
});
