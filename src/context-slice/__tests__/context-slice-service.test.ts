import assert from 'node:assert/strict';
import { ContextSliceStore } from '../context-slice.store.js';
import { ContextSliceService } from '../context-slice.service.js';
import type { ContextMessage } from '../context-slice.types.js';

function msg(
  content: string,
  ts = Date.now(),
  role: ContextMessage['role'] = 'user'
): ContextMessage {
  return { role, content, timestamp: ts };
}

function buildEnv(customConfig?: Record<string, unknown>) {
  const store = new ContextSliceStore(customConfig as never);
  const service = new ContextSliceService(store);
  return { store, service };
}

function testFirstMessageCreatesSlice() {
  const { service, store } = buildEnv();
  const r = service.recordMessage('s1', msg('你好，我叫张三'));
  assert.equal(r.created_new, true);
  assert.equal(store.getActiveSlice('s1')?.slice_id, r.slice.slice_id);
  assert.equal(r.slice.turn_count, 1);
  assert.equal(r.slice.messages.length, 1);
  console.log('✅ 切片服务测试1通过：首条消息创建活跃切片');
}

function testContinueSameTopic() {
  const { service, store } = buildEnv();
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('项目A原定下周五交付', t));
  const r2 = service.recordMessage('s1', msg('项目A的负责人是小王', t + 1000));
  assert.equal(r1.created_new, true);
  assert.equal(r2.created_new, false);
  assert.equal(r2.slice.slice_id, r1.slice.slice_id);
  assert.equal(store.getActiveSlice('s1')?.turn_count, 2);
  console.log('✅ 切片服务测试2通过：同话题且时间未超，延续当前切片');
}

function testSwitchKeywordCreatesNewSlice() {
  const { service, store } = buildEnv();
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('项目A原定下周五交付', t));
  const r2 = service.recordMessage('s1', msg('换个话题，我们聊聊旅游', t + 1000));
  assert.equal(r2.created_new, true);
  assert.notEqual(r2.slice.slice_id, r1.slice.slice_id);
  assert.equal(r1.slice.status, 'closed');
  assert.equal(r2.slice.prev_slice_id, r1.slice.slice_id);
  assert.equal(store.getActiveSlice('s1')?.slice_id, r2.slice.slice_id);
  console.log('✅ 切片服务测试3通过：命中切换词自动新开切片并记录前序引用');
}

function testForceNewSlice() {
  const { service } = buildEnv();
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('项目A原定下周五交付', t));
  const r2 = service.recordMessage('s1', msg('项目A的负责人是小王', t + 1000), {
    force_new_slice: true,
  });
  assert.equal(r1.created_new, true);
  assert.equal(r2.created_new, true);
  assert.equal(r2.closed_previous_slice_id, r1.slice.slice_id);
  console.log('✅ 切片服务测试4通过：force_new_slice 强制新开切片');
}

function testTurnCapacityTriggersNewSlice() {
  const { service } = buildEnv({ max_slice_turns: 2, max_slice_chars: 1000 });
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('项目A计划一', t));
  const r2 = service.recordMessage('s1', msg('项目A计划二', t + 1000));
  const r3 = service.recordMessage('s1', msg('项目A计划三', t + 2000));
  assert.equal(r1.created_new, true);
  assert.equal(r2.created_new, false);
  assert.equal(r3.created_new, true, '达到 max_slice_turns 后应新开');
  console.log('✅ 切片服务测试5通过：轮数上限触发新开切片');
}

function testCharCapacityTriggersNewSlice() {
  const { service } = buildEnv({ max_slice_turns: 20, max_slice_chars: 10 });
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('123456', t));
  const r2 = service.recordMessage('s1', msg('123456', t + 1000));
  assert.equal(r1.created_new, true);
  assert.equal(r2.created_new, true, '字符数超限应新开');
  console.log('✅ 切片服务测试6通过：字符数上限触发新开切片');
}

function testTimeGapCreatesNewSliceWithPrevRef() {
  const { service } = buildEnv({ time_gap_threshold_ms: 1000 });
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('项目A原定下周五交付', t));
  const r2 = service.recordMessage('s1', msg('项目A的负责人是小王', t + 5000));
  assert.equal(r2.created_new, true);
  assert.equal(r2.slice.prev_slice_id, r1.slice.slice_id);
  console.log('✅ 切片服务测试7通过：时间跨度超阈值保守新开并记录 prev_slice_id');
}

function testLowSimilarityCreatesNewSlice() {
  const { service } = buildEnv({ similarity_threshold: 0.5 });
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('项目A原定下周五交付', t));
  const r2 = service.recordMessage('s1', msg('周末去爬山和露营', t + 1000));
  assert.equal(r2.created_new, true, '相似度低于阈值应新开');
  console.log('✅ 切片服务测试8通过：低相似度新开切片');
}

function testOriginalTextAndCounts() {
  const { service } = buildEnv();
  const original = '原文不应被改写：下周三去杭州出差';
  const r = service.recordMessage('s1', msg(original));
  assert.equal(r.slice.messages[0]!.content, original);
  assert.equal(r.slice.char_count, original.length);
  assert.equal(r.slice.turn_count, 1);
  console.log('✅ 切片服务测试9通过：原文原样保存，字符数与轮数正确');
}

function testExplicitSliceIdJoin() {
  const { service, store } = buildEnv();
  const t = Date.now();
  const r1 = service.recordMessage('s1', msg('项目A一', t));
  const r2 = service.recordMessage('s1', msg('项目A二', t + 1000), {
    slice_id: r1.slice.slice_id,
  });
  assert.equal(r2.created_new, false);
  assert.equal(r2.slice.slice_id, r1.slice.slice_id);
  assert.equal(store.getSlice(r1.slice.slice_id)?.turn_count, 2);
  console.log('✅ 切片服务测试10通过：显式指定 slice_id 可加入已有切片');
}

function runContextSliceServiceTests() {
  testFirstMessageCreatesSlice();
  testContinueSameTopic();
  testSwitchKeywordCreatesNewSlice();
  testForceNewSlice();
  testTurnCapacityTriggersNewSlice();
  testCharCapacityTriggersNewSlice();
  testTimeGapCreatesNewSliceWithPrevRef();
  testLowSimilarityCreatesNewSlice();
  testOriginalTextAndCounts();
  testExplicitSliceIdJoin();
  console.log('\n🎉 上下文切片服务测试全部通过（10项）');
}

runContextSliceServiceTests();

// npx tsx src\context-slice\__tests__\context-slice-service.test.ts
