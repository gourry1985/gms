/**
 * v0.8.1 Step 3：LLM 调用/降级可观测指标 + 自动记忆今日轻量统计
 */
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
  AutoMemoryServiceDeps,
  AutoMemoryValueJudge,
  AutoMemoryValueJudgeResult,
} from '../types/auto-memory.types.js';

function buildEnv(opts: {
  config?: Partial<AutoMemoryConfig>;
  judge?: (text: string) => Promise<AutoMemoryValueJudgeResult>;
  expander?: (text: string) => Promise<{
    core_keywords: string[];
    synonyms: string[];
    related_entities: string[];
    degraded?: boolean;
  }>;
}) {
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);
  const config: AutoMemoryConfig = {
    ...DEFAULT_AUTO_MEMORY_CONFIG,
    ...opts.config,
  };
  const deps: AutoMemoryServiceDeps = {
    gradientService: gService,
    dialogWriter: writer,
    dialogRetriever: retriever,
    config,
    logger: () => {},
    onWriteSuccess: () => {},
  };
  if (opts.judge) {
    deps.valueJudge = {
      judgeMemoryValue: opts.judge,
    } as AutoMemoryValueJudge;
  }
  if (opts.expander) {
    deps.queryExpander = {
      expandQuery: opts.expander,
    } as AutoMemoryQueryExpander;
  }
  const service = new AutoMemoryService(deps);
  return { service, gService };
}

async function testLlmMetricsCounted(): Promise<void> {
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true, query_expand_enabled: true },
    judge: async () => ({ keep: true, reason: 'ok' }),
    expander: async () => ({ core_keywords: ['a'], synonyms: [], related_entities: [] }),
  });

  // 成功调用
  await service.judgeWriteValue('我叫张三');
  let ops = gService.getMetrics().operations;
  assert.equal(ops.llm_calls, 1, 'llm_calls 应计数 1');
  assert.equal(ops.llm_fallbacks, 0, '成功不应计 fallback');
  assert.equal(ops.llm_write_judge_calls, 1);
  assert.equal(ops.llm_write_judge_fallbacks, 0);

  // degraded（进入冷却后不再调用，先手动重置冷却不好做，用新 env）
  const env2 = buildEnv({
    config: { llm_judge_enabled: true },
    judge: async () => ({ keep: true, reason: 'timeout', degraded: true }),
  });
  await env2.service.judgeWriteValue('我叫张三');
  let ops2 = env2.gService.getMetrics().operations;
  assert.equal(ops2.llm_calls, 1);
  assert.equal(ops2.llm_fallbacks, 1, 'degraded 应计 fallback');
  assert.equal(ops2.llm_write_judge_fallbacks, 1);

  // throw
  const env3 = buildEnv({
    config: { llm_judge_enabled: true },
    judge: async () => {
      throw new Error('boom');
    },
  });
  await env3.service.judgeWriteValue('我叫张三');
  let ops3 = env3.gService.getMetrics().operations;
  assert.equal(ops3.llm_calls, 1);
  assert.equal(ops3.llm_fallbacks, 1, '抛错应计 fallback');

  // search_expand 成功计数
  const f = await service.expandQueryForRetrieval('我叫张三');
  assert.ok(f);
  ops = gService.getMetrics().operations;
  assert.equal(ops.llm_search_expand_calls, 1, 'expand 应计 search_expand calls');
  console.log('✅ Step3 测试1通过：llm_calls/llm_fallbacks 按类别正确计数');
}

async function testDailyStats(): Promise<void> {
  let judgeResult: AutoMemoryValueJudgeResult = { keep: true, reason: 'ok' };
  const { service, gService } = buildEnv({
    config: { llm_judge_enabled: true },
    judge: async () => judgeResult,
  });

  // 1) 正常写入一条（触发词命中 + effective keep=true）
  const pre1 = await service.judgeWriteValue('我叫张三');
  const r1 = service.processUserMessage({
    session_id: 's1',
    content: '我叫张三',
    pre_write_judge: pre1,
  });
  assert.equal(r1.write.written, true);

  // 2) LLM 判 false → llm_filtered
  judgeResult = { keep: false, reason: '无价值' };
  const pre2 = await service.judgeWriteValue('今天天气不错');
  const r2 = service.processUserMessage({
    session_id: 's1',
    content: '今天天气不错',
    pre_write_judge: pre2,
  });
  assert.equal(r2.write.reason, 'llm_filtered');

  // 3) 未命中触发词且没有有效 LLM 判定（没传 pre_write_judge）→ rule_filtered
  const r3 = service.processUserMessage({ session_id: 's1', content: '随便写点文字内容' });
  assert.equal(r3.write.reason, 'trigger_filtered');

  const stats = service.getStats();
  assert.equal(stats.writes_today, 1, 'writes_today 应为 1');
  assert.equal(stats.llm_filtered_today, 1, 'llm_filtered_today 应为 1');
  assert.equal(stats.rule_filtered_today, 1, 'rule_filtered_today 应为 1');
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(stats.date), 'date 应为 YYYY-MM-DD 本地日期');
  console.log('✅ Step3 测试2通过：今日轻量统计 writes/llm_filtered/rule_filtered 正确累计');
  void gService;
}

async function run(): Promise<void> {
  await testLlmMetricsCounted();
  await testDailyStats();
  console.log('\n🎉 Step3 LLM 指标与今日统计测试全部通过（2项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
