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
  AutoMemoryServiceDeps,
  AutoMemoryValueJudge,
  AutoMemoryValueJudgeResult,
} from '../types/auto-memory.types.js';

interface MockJudgeState {
  calls: number;
  next: AutoMemoryValueJudgeResult | Error;
}

function makeMockJudge(state: MockJudgeState): AutoMemoryValueJudge {
  return {
    async judgeMemoryValue(_text: string): Promise<AutoMemoryValueJudgeResult> {
      state.calls++;
      if (state.next instanceof Error) throw state.next;
      return state.next;
    },
  };
}

function buildEnv(opts: { config?: Partial<AutoMemoryConfig>; judgeState?: MockJudgeState }) {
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
  if (opts.judgeState) {
    deps.valueJudge = makeMockJudge(opts.judgeState);
  }

  const service = new AutoMemoryService(deps);

  return { service, gService, judgeState: opts.judgeState };
}

async function testJudgeDisabledByDefault(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: { keep: false, reason: 'x' } };
  const { service, gService } = buildEnv({ judgeState: state });

  assert.equal(service.hasLlmJudge(), false, '默认 llm_judge_enabled=false');

  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content: '我是产品经理',
  });
  assert.equal(state.calls, 0, '未开启判定不应调用 valueJudge');
  assert.equal(res.write.written, true, '走原 DialogWriter 规则应写入');
  assert.equal(gService.getUsage().total_count, before + 1);
  console.log('✅ LLM 判定测试1通过：默认关闭时 valueJudge 不被调用，行为与 v0.7.0 一致');
}

async function testJudgeKeepTrueThenDialogWriterAllows(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: { keep: true, reason: '含事实信息' } };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true },
    judgeState: state,
  });

  const before = gService.getUsage().total_count;
  const preJudge = await service.judgeWriteValue('我是产品经理');
  assert.equal(state.calls, 1);
  assert.equal(preJudge.keep, true);

  const res = service.processUserMessage({
    session_id: 's1',
    content: '我是产品经理',
    pre_write_judge: preJudge,
  });
  assert.equal(res.write.written, true, 'LLM keep=true + DialogWriter 命中 → 写入');
  assert.equal(gService.getUsage().total_count, before + 1);
  console.log('✅ LLM 判定测试2通过：keep=true 后继续走 DialogWriter 规则并写入');
}

async function testJudgeKeepTrueButDialogWriterFilters(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: { keep: true, reason: 'ok' } };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true },
    judgeState: state,
  });

  const before = gService.getUsage().total_count;
  const preJudge = await service.judgeWriteValue('好的');
  assert.equal(preJudge.keep, true);

  const res = service.processUserMessage({
    session_id: 's1',
    content: '好的',
    pre_write_judge: preJudge,
  });
  assert.equal(res.write.written, false);
  assert.equal(
    res.write.reason,
    'exclude_filtered',
    'LLM keep=true 但命中排除词 → exclude_filtered'
  );
  assert.equal(gService.getUsage().total_count, before, '不应写入');
  console.log('✅ LLM 判定测试3通过：keep=true 但没有绕过排除词 → reason=exclude_filtered');
}

async function testJudgeKeepFalseDirectlyFilters(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: { keep: false, reason: '无信息量' } };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true },
    judgeState: state,
  });

  const before = gService.getUsage().total_count;
  const preJudge = await service.judgeWriteValue('我是产品经理');
  assert.equal(preJudge.keep, false);

  const res = service.processUserMessage({
    session_id: 's1',
    content: '我是产品经理',
    pre_write_judge: preJudge,
  });
  assert.equal(res.write.written, false);
  assert.equal(res.write.reason, 'llm_filtered', 'LLM keep=false → 直接过滤');
  assert.equal(gService.getUsage().total_count, before, '不应写入');
  console.log('✅ LLM 判定测试4通过：keep=false 直接过滤，reason=llm_filtered');
}

async function testJudgeDegradedEntersCooldown(): Promise<void> {
  const state: MockJudgeState = {
    calls: 0,
    next: { keep: true, reason: 'fallback: 超时', degraded: true },
  };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true, llm_judge_cooldown_ms: 60000 },
    judgeState: state,
  });

  const preJudge1 = await service.judgeWriteValue('我是产品经理');
  assert.equal(state.calls, 1);
  assert.equal(preJudge1.keep, true, 'degraded 视为 keep=true');
  assert.ok(preJudge1.reason.startsWith('degraded:'));

  assert.equal(service.hasLlmJudge(), false, '冷却中 hasLlmJudge 应为 false');
  const preJudge2 = await service.judgeWriteValue('又一句');
  assert.equal(state.calls, 1, '冷却中不应再调 valueJudge');
  assert.equal(preJudge2.keep, true);
  assert.equal(preJudge2.reason, 'judge_cooldown');

  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content: '我是产品经理',
    pre_write_judge: preJudge2,
  });
  assert.equal(res.write.written, true, '冷却中视为 keep=true，走原规则写入');
  assert.equal(gService.getUsage().total_count, before + 1);
  console.log('✅ LLM 判定测试5通过：degraded 进入冷却，冷却期间走原规则');
}

async function testJudgeErrorEntersCooldown(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: new Error('连接失败') };
  const { service } = buildEnv({
    config: { llm_judge_enabled: true },
    judgeState: state,
  });

  const preJudge1 = await service.judgeWriteValue('内容');
  assert.equal(state.calls, 1);
  assert.equal(preJudge1.keep, true);
  assert.ok(preJudge1.reason.startsWith('error:'));

  const preJudge2 = await service.judgeWriteValue('内容2');
  assert.equal(state.calls, 1, '异常后进入冷却，不再调 valueJudge');
  assert.equal(preJudge2.reason, 'judge_cooldown');
  console.log('✅ LLM 判定测试6通过：异常进入冷却');
}

async function testJudgeDisabledReturnsDefault(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: { keep: false, reason: 'x' } };
  const { service } = buildEnv({
    config: { llm_judge_enabled: false },
    judgeState: state,
  });
  const preJudge = await service.judgeWriteValue('内容');
  assert.equal(preJudge.keep, true);
  assert.equal(preJudge.reason, 'judge_disabled');
  assert.equal(state.calls, 0, '关闭时不调 valueJudge');
  console.log('✅ LLM 判定测试7通过：llm_judge_enabled=false 直接返回 keep=true');
}

async function testNoProviderReturnsDefault(): Promise<void> {
  const { service } = buildEnv({
    config: { llm_judge_enabled: true },
    // 不传 judgeState → valueJudge 为 undefined
  });
  const preJudge = await service.judgeWriteValue('内容');
  assert.equal(preJudge.keep, true);
  assert.equal(preJudge.reason, 'judge_disabled');
  console.log('✅ LLM 判定测试8通过：未提供 valueJudge 时返回 keep=true');
}

// ---------- v0.8.1 Step 2：LLM 判定收口 ----------

// 测试9：LLM 有效 keep=true → 绕过 trigger_keywords（内容不含触发词也能写入）
async function testJudgeEffectiveKeepTrueBypassesTrigger(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: { keep: true, reason: '含约定信息' } };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true },
    judgeState: state,
  });
  const content = '你关注一下 plan 的 roadmap'; // 不含任何触发词
  const preJudge = await service.judgeWriteValue(content);
  assert.equal(preJudge.keep, true);
  assert.equal(preJudge.effective, true, '有效判定应带 effective=true');

  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content,
    pre_write_judge: preJudge,
  });
  assert.equal(res.write.written, true, 'LLM 有效 keep=true 应绕过触发词并写入');
  assert.equal(gService.getUsage().total_count, before + 1);
  console.log('✅ LLM 判定测试9通过：有效 keep=true 绕过 trigger_keywords（无触发词也能写入）');
}

// 测试10：降级/冷却的 keep=true 不绕过触发词（仍走原规则 → trigger_filtered）
async function testJudgeDegradedKeepTrueDoesNotBypassTrigger(): Promise<void> {
  const state: MockJudgeState = {
    calls: 0,
    next: { keep: true, reason: 'degraded', degraded: true },
  };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true },
    judgeState: state,
  });
  const content = '你关注一下 plan 的 roadmap';
  const preJudge = await service.judgeWriteValue(content);
  assert.equal(preJudge.keep, true);
  assert.notEqual(preJudge.effective, true, '降级结果不应标 effective');

  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content,
    pre_write_judge: preJudge,
  });
  // W18：score 模式下不绕过触发词 = 仍走低权重写入（权重 70×0.7=49），而不是 keep=true 的 skip 路径
  assert.equal(res.write.written, true, '降级后走原规则（score 模式：未命中触发词也低权重写入）');
  const item = gService.getMemoryById(res.write.memory_id!)!;
  assert.equal(item.weight, 49, '未绕过触发词：权重按未命中打折为 49，而非 keep=true 的 70');
  assert.equal(gService.getUsage().total_count, before + 1);
  console.log('✅ LLM 判定测试10通过：降级 keep=true 不绕过触发词（走 score 新规则低权重写入）');
}

// 测试11：LLM 有效 keep=true 但仍被 exclude_keywords 拦（exclude 始终生效）
async function testJudgeEffectiveKeepTrueStillExcluded(): Promise<void> {
  const state: MockJudgeState = { calls: 0, next: { keep: true, reason: 'x' } };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true },
    judgeState: state,
  });
  const preJudge = await service.judgeWriteValue('你好呀');
  assert.equal(preJudge.effective, true);
  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content: '你好呀',
    pre_write_judge: preJudge,
  });
  assert.equal(res.write.written, false, 'exclude_keywords 仍应拦截');
  assert.equal(res.write.reason, 'exclude_filtered');
  assert.equal(gService.getUsage().total_count, before);
  console.log('✅ LLM 判定测试11通过：有效 keep=true 仍受 exclude_keywords 约束');
}

async function runTests(): Promise<void> {
  await testJudgeDisabledByDefault();
  await testJudgeKeepTrueThenDialogWriterAllows();
  await testJudgeKeepTrueButDialogWriterFilters();
  await testJudgeKeepFalseDirectlyFilters();
  await testJudgeDegradedEntersCooldown();
  await testJudgeErrorEntersCooldown();
  await testJudgeDisabledReturnsDefault();
  await testNoProviderReturnsDefault();
  await testJudgeEffectiveKeepTrueBypassesTrigger();
  await testJudgeDegradedKeepTrueDoesNotBypassTrigger();
  await testJudgeEffectiveKeepTrueStillExcluded();
  console.log('\n🎉 AutoMemory LLM 判定测试全部通过（11项）');
}

runTests().catch((err) => {
  console.error(err);
  throw err;
});
