import assert from 'node:assert/strict';
import { ContextSliceStore } from '../context-slice.store.js';
import { ContextSliceService } from '../context-slice.service.js';
import type { ContextMessage } from '../context-slice.types.js';

function msg(content: string, ts: number, role: ContextMessage['role'] = 'user'): ContextMessage {
  return { role, content, timestamp: ts };
}

function testSnapshotSlicesAndWindow(): void {
  const store = new ContextSliceStore({ time_gap_threshold_ms: 1000 });
  const service = new ContextSliceService(store);
  const t = Date.now();

  service.recordMessage('s1', msg('项目A原定下周五交付', t));
  service.recordMessage('s1', msg('项目A负责人是小王', t + 1000));
  // 超时新开，prev 指向旧切片
  service.recordMessage('s1', msg('项目A现在改下周四交付', t + 10000));

  const snap = service.getSessionSnapshot('s1');
  assert.equal(snap.session_id, 's1');
  assert.equal(snap.slices.length, 2, '应有两个切片');
  assert.equal(snap.slices[0]!.status, 'closed');
  assert.equal(snap.slices[1]!.status, 'active');
  assert.equal(snap.slices[1]!.prev_slice_id, snap.slices[0]!.slice_id);
  assert.equal(snap.active_slice_id, snap.slices[1]!.slice_id);
  assert.ok(snap.slices[0]!.message_previews[0]!.startsWith('user: 项目A原定下周五交付'));
  assert.equal(snap.window.slice_ids.length, 2, '窗口应包含 prev + active');
  assert.equal(snap.window.message_count, 3);
  assert.equal(snap.window.truncated, false);
  console.log('✅ 诊断快照测试1通过：切片摘要与窗口预览正确');
}

function testSnapshotPreviewTruncation(): void {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const long = '这是一段很长的内容'.repeat(10);
  service.recordMessage('s2', msg(long, Date.now()));

  const snap = service.getSessionSnapshot('s2', 10);
  assert.ok(snap.slices[0]!.message_previews[0]!.endsWith('…'), '预览应按 previewChars 截断');
  assert.ok(snap.slices[0]!.message_previews[0]!.length < long.length);
  console.log('✅ 诊断快照测试2通过：消息预览按字符截断');
}

function testSnapshotUnknownSession(): void {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const snap = service.getSessionSnapshot('no_such');
  assert.equal(snap.slices.length, 0);
  assert.equal(snap.active_slice_id, null);
  assert.equal(snap.window.message_count, 0);
  console.log('✅ 诊断快照测试3通过：未知会话返回空快照');
}

function runInspectTests(): void {
  testSnapshotSlicesAndWindow();
  testSnapshotPreviewTruncation();
  testSnapshotUnknownSession();
  console.log('\n🎉 上下文切片诊断快照测试全部通过（3项）');
}

runInspectTests();
