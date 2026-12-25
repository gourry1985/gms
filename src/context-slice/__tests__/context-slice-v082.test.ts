/**
 * v0.8.2 测试：语义特征注入（可选、默认关、降级） + 保守同源合并（默认关）
 */
import assert from 'node:assert/strict';
import { ContextSliceStore } from '../context-slice.store.js';
import { ContextSliceService } from '../context-slice.service.js';
import type { ContextMessage, SemanticFeatureProvider } from '../context-slice.types.js';

function msg(content: string, ts: number): ContextMessage {
  return { role: 'user', content, timestamp: ts };
}

function buildEnv(customConfig?: Record<string, unknown>) {
  const store = new ContextSliceStore(customConfig as never);
  const service = new ContextSliceService(store);
  return { store, service };
}

// 造两段切片：第一段已关闭（closed），第二段 active（同 session，中间超时触发新开）
function seedTwoSlices(service: ContextSliceService, t: number): void {
  service.recordMessage('s1', msg('项目A原定下周五交付', t));
  // 超时触发新开切片（time_gap_threshold_ms 小）
  service.recordMessage('s1', msg('今天天气怎么样呀', t + 10000));
}

async function testSemanticExpandRecallsSynonymSlice(): Promise<void> {
  const t = Date.now();
  // 第一段切片指纹：'项目A原定下周五交付'；active 指纹：'今天天气怎么样呀'
  // query '交付时间' 与第一段字面重叠很低，但语义 provider 返回 '项目A' 等同义词后可召回
  const { service } = buildEnv({
    time_gap_threshold_ms: 1000,
    semantic_features_enabled: true,
    similarity_threshold: 0.1,
  });
  const provider: SemanticFeatureProvider = {
    async expandQuery() {
      return { core_keywords: ['项目A', '交付'], synonyms: ['下周五'], related_entities: [] };
    },
  };
  service.setSemanticFeatureProvider(provider);
  seedTwoSlices(service, t);

  const win = await service.buildContextWindowAsync('s1', { query: '交付时间' });
  assert.ok(win.slice_ids.length >= 2, '语义扩展同义词（项目A/交付/下周五）应让历史切片被召回');
  assert.ok(
    win.messages.some((m) => m.content.includes('项目A原定下周五交付')),
    '历史切片消息应进入窗口'
  );
  console.log('✅ v0.8.2 语义注入测试1通过：语义同义词扩展后历史切片被召回');
}

async function testSemanticDisabledFallsBackToLiteral(): Promise<void> {
  const t = Date.now();
  const { service } = buildEnv({ time_gap_threshold_ms: 1000 }); // semantic_features_enabled 默认 false
  service.setSemanticFeatureProvider({
    async expandQuery() {
      return { core_keywords: ['项目A'], synonyms: ['交付'], related_entities: [] };
    },
  });
  seedTwoSlices(service, t);

  const win = await service.buildContextWindowAsync('s1', { query: '交付时间' });
  const activeOnly = service.buildContextWindow('s1', { query: '交付时间' });
  assert.deepEqual(win.slice_ids, activeOnly.slice_ids, '关闭时 async 路径应与同步字面一致');
  console.log('✅ v0.8.2 语义注入测试2通过：semantic_features_enabled=false 时与字面路径一致');
}

async function testSemanticProviderErrorDegrades(): Promise<void> {
  const t = Date.now();
  const { service } = buildEnv({
    time_gap_threshold_ms: 1000,
    semantic_features_enabled: true,
    similarity_threshold: 0.1,
  });
  service.setSemanticFeatureProvider({
    async expandQuery() {
      throw new Error('boom');
    },
  });
  seedTwoSlices(service, t);
  const win = await service.buildContextWindowAsync('s1', { query: '交付时间' });
  const literal = service.buildContextWindow('s1', { query: '交付时间' });
  assert.deepEqual(win.slice_ids, literal.slice_ids, 'provider 抛错应降级为字面指纹');
  console.log('✅ v0.8.2 语义注入测试3通过：provider 抛错降级字面指纹');
}

async function testSemanticDegradedFlagIgnored(): Promise<void> {
  const t = Date.now();
  const { service } = buildEnv({
    time_gap_threshold_ms: 1000,
    semantic_features_enabled: true,
    similarity_threshold: 0.1,
  });
  service.setSemanticFeatureProvider({
    async expandQuery() {
      return { core_keywords: ['项目A'], synonyms: ['交付'], degraded: true };
    },
  });
  seedTwoSlices(service, t);
  const win = await service.buildContextWindowAsync('s1', { query: '交付时间' });
  const literal = service.buildContextWindow('s1', { query: '交付时间' });
  assert.deepEqual(win.slice_ids, literal.slice_ids, 'degraded 结果应忽略并回退字面');
  console.log('✅ v0.8.2 语义注入测试4通过：degraded 结果被忽略');
}

function testMergeSimilarClosedSlices(): void {
  const t = Date.now();
  // merge 默认关闭：先验证关闭时不合并（两个高相似 closed 切片各自保留）
  // 直接构造 store 中的两个 closed 切片 + 一个 active
  const { store, service } = buildEnv({
    time_gap_threshold_ms: 1000,
    merge_similar_slices: true,
    merge_similarity_threshold: 0.8,
    merge_time_gap_ms: 60000,
    similarity_threshold: 0.1,
  });
  // 用 store 直接放 3 个切片（2 个 closed 高相似 + 1 active）
  const mk = (
    id: string,
    msgs: string[],
    status: 'active' | 'closed',
    fp: string[],
    time: number
  ) => ({
    slice_id: id,
    session_id: 's1',
    topic_label: 'unknown',
    messages: msgs.map((c, i) => ({ role: 'user' as const, content: c, timestamp: time + i })),
    turn_count: msgs.length,
    char_count: msgs.join('').length,
    topic_fingerprint: fp,
    status,
    create_time: time,
    last_active_time: time,
  });
  const fp = ['项目a', '交付', '下周五', '负责人', '小王'];
  store.saveSlice(mk('c1', ['项目A原定下周五交付'], 'closed', fp, t));
  store.saveSlice(mk('c2', ['项目A负责人是小王'], 'closed', fp, t + 10000));
  store.saveSlice(mk('a1', ['项目A现在进展如何'], 'active', ['项目a', '进展'], t + 20000));
  // active slice 需要 activeBySession 正确设置：saveSlice 对 active 的注册基于 session_id
  const win = service.buildContextWindow('s1', {
    query: '项目a 交付 下周五 负责人 小王',
  });
  assert.ok(
    win.stats.merged_slice_ids && win.stats.merged_slice_ids.length >= 2,
    '应记录被合并的原切片 ids'
  );
  assert.ok(win.messages.length >= 3, '合并后消息应齐全');
  console.log(
    '✅ v0.8.2 同源合并测试1通过：开启后高重叠 closed 切片被合并（merged_slice_ids 记录）'
  );
}

function testMergeDisabledByDefault(): void {
  const t = Date.now();
  const { store, service } = buildEnv({ time_gap_threshold_ms: 1000, similarity_threshold: 0.1 });
  const mk = (
    id: string,
    msgs: string[],
    status: 'active' | 'closed',
    fp: string[],
    time: number
  ) => ({
    slice_id: id,
    session_id: 's1',
    topic_label: 'unknown',
    messages: msgs.map((c, i) => ({ role: 'user' as const, content: c, timestamp: time + i })),
    turn_count: msgs.length,
    char_count: msgs.join('').length,
    topic_fingerprint: fp,
    status,
    create_time: time,
    last_active_time: time,
  });
  const fp = ['项目a', '交付', '下周五', '负责人', '小王'];
  store.saveSlice(mk('c1', ['项目A原定下周五交付'], 'closed', fp, t));
  store.saveSlice(mk('c2', ['项目A负责人是小王'], 'closed', fp, t + 10000));
  store.saveSlice(mk('a1', ['项目A现在进展如何'], 'active', ['项目a', '进展'], t + 20000));
  const win = service.buildContextWindow('s1', {
    query: '项目a 交付 下周五 负责人 小王',
  });
  assert.equal(win.stats.merged_slice_ids, undefined, '默认关闭时不做同源合并');
  console.log('✅ v0.8.2 同源合并测试2通过：默认关闭不做合并');
}

async function run(): Promise<void> {
  await testSemanticExpandRecallsSynonymSlice();
  await testSemanticDisabledFallsBackToLiteral();
  await testSemanticProviderErrorDegrades();
  await testSemanticDegradedFlagIgnored();
  testMergeSimilarClosedSlices();
  testMergeDisabledByDefault();
  console.log('\n🎉 v0.8.2 上下文切片测试全部通过（6项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
