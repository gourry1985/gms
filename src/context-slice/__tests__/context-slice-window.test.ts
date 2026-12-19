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

function testWindowOnlyActive(): void {
  const { service } = buildEnv();
  const t = Date.now();
  service.recordMessage('s1', msg('项目A原定下周五交付', t));
  service.recordMessage('s1', msg('项目A的负责人是小王', t + 1000));

  const win = service.buildContextWindow('s1');
  assert.equal(win.messages.length, 2);
  assert.equal(win.slice_ids.length, 1);
  assert.equal(win.messages[0]!.content, '项目A原定下周五交付');
  assert.equal(win.messages[1]!.content, '项目A的负责人是小王');
  assert.equal(win.total_chars, '项目A原定下周五交付'.length + '项目A的负责人是小王'.length);
  console.log('✅ 窗口测试1通过：无历史时仅返回当前活跃切片原文');
}

function testWindowIncludeHistoryByQuery(): void {
  const { service } = buildEnv({ time_gap_threshold_ms: 1000 });
  const t = Date.now();

  // 第一段：项目A话题，时间早
  service.recordMessage('s1', msg('项目A原定下周五交付', t));
  service.recordMessage('s1', msg('项目A的负责人是小王', t + 1000));

  // 超时自动新开第二段（同一话题）
  service.recordMessage('s1', msg('项目A改为下周四交付', t + 10000));

  const win = service.buildContextWindow('s1', { query: '项目A交付' });
  assert.ok(win.messages.length >= 3, '应召回历史切片 + 当前切片消息');
  assert.equal(win.messages[0]!.content, '项目A原定下周五交付', '历史消息应在前');
  assert.equal(win.messages[win.messages.length - 1]!.content, '项目A改为下周四交付');
  assert.equal(win.slice_ids.length, 2);
  console.log('✅ 窗口测试2通过：按 query 召回相关历史切片，按时间顺序拼接');
}

function testWindowIncludeHistoryByPrevRef(): void {
  const { service } = buildEnv({ time_gap_threshold_ms: 1000 });
  const t = Date.now();
  service.recordMessage('s1', msg('项目A原定下周五交付', t));
  // 超时后新开，prev_slice_id 记录前一个
  service.recordMessage('s1', msg('项目A的负责人是小王', t + 10000));

  const win = service.buildContextWindow('s1');
  assert.equal(win.slice_ids.length, 2, 'prev_slice_id 对应切片应被召回');
  assert.equal(win.messages.length, 2);
  console.log('✅ 窗口测试3通过：prev_slice_id 对应历史切片被优先召回');
}

function testWindowNoHistoryWhenDisabled(): void {
  const { service } = buildEnv({ time_gap_threshold_ms: 1000 });
  const t = Date.now();
  service.recordMessage('s1', msg('项目A原定下周五交付', t));
  service.recordMessage('s1', msg('项目A的负责人是小王', t + 10000));

  const win = service.buildContextWindow('s1', { include_history: false });
  assert.equal(win.slice_ids.length, 1);
  assert.equal(win.messages.length, 1);
  console.log('✅ 窗口测试4通过：include_history=false 只返回当前活跃切片');
}

function testWindowTruncateByMaxChars(): void {
  const { service } = buildEnv();
  const t = Date.now();
  service.recordMessage('s1', msg('第一条消息内容很长很长', t));
  service.recordMessage('s1', msg('第二条消息内容也很长', t + 1000));
  service.recordMessage('s1', msg('第三条最新消息', t + 2000));

  const win = service.buildContextWindow('s1', { max_window_chars: 15 });
  assert.ok(win.total_chars <= 15, '总字符应受 max_window_chars 限制');
  assert.equal(win.messages[win.messages.length - 1]!.content, '第三条最新消息', '应保留最近消息');
  assert.equal(win.stats.truncated, true);
  console.log('✅ 窗口测试5通过：超 max_window_chars 裁剪最早消息，保留最近消息');
}

function testWindowMaxRecallLimit(): void {
  const { service } = buildEnv({ time_gap_threshold_ms: 1000 });
  const t = Date.now();
  // 制造 3 个历史切片
  service.recordMessage('s1', msg('项目A第一次讨论', t));
  service.recordMessage('s1', msg('项目A第二次讨论', t + 5000));
  service.recordMessage('s1', msg('项目A第三次讨论', t + 10000));
  service.recordMessage('s1', msg('项目A第四次讨论', t + 15000));

  const win = service.buildContextWindow('s1', { max_recall_slices: 1, query: '项目A' });
  // active + 最多 1 个历史
  assert.ok(win.slice_ids.length <= 2, '召回历史切片数不超过 max_recall_slices');
  console.log('✅ 窗口测试6通过：max_recall_slices 限制历史切片召回数量');
}

function testWindowIrrelevantHistoryExcluded(): void {
  const { service } = buildEnv({ time_gap_threshold_ms: 1000 });
  const t = Date.now();
  service.recordMessage('s1', msg('周末去爬山和露营', t));
  service.recordMessage('s1', msg('项目A原定下周五交付', t + 10000));

  const win = service.buildContextWindow('s1', { query: '项目A交付' });
  // 历史切片是爬山，与项目A无关；prev 切片（爬山）被新开时的 prev_slice_id 引用了
  // 因为时间超阈值，新切片的 prev_slice_id 指向上一个。根据规则，prev 优先召回。
  // 但如果没有 prev，纯相似度应排除不相关历史。
  // 这里为了验证纯相似度，手动清掉 prev_slice_id 再测一次。
  const active = service['store'].getActiveSlice('s1')!;
  active.prev_slice_id = undefined as never;
  service['store'].saveSlice(active);

  const win2 = service.buildContextWindow('s1', { query: '项目A交付' });
  assert.equal(win2.slice_ids.length, 1, '不相关历史切片不应被召回');
  console.log('✅ 窗口测试7通过：无 prev 引用时，不相关历史切片不被召回');
}

function testWindowNoActiveReturnsEmpty(): void {
  const { service } = buildEnv();
  const win = service.buildContextWindow('no_such_session');
  assert.equal(win.messages.length, 0);
  assert.equal(win.total_chars, 0);
  assert.equal(win.stats.truncated, false);
  console.log('✅ 窗口测试8通过：无活跃切片时返回空窗口');
}

function runContextSliceWindowTests(): void {
  testWindowOnlyActive();
  testWindowIncludeHistoryByQuery();
  testWindowIncludeHistoryByPrevRef();
  testWindowNoHistoryWhenDisabled();
  testWindowTruncateByMaxChars();
  testWindowMaxRecallLimit();
  testWindowIrrelevantHistoryExcluded();
  testWindowNoActiveReturnsEmpty();
  console.log('\n🎉 上下文窗口生成测试全部通过（8项）');
}

runContextSliceWindowTests();
