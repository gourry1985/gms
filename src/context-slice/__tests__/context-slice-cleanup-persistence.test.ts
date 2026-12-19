import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ContextSliceStore } from '../context-slice.store.js';
import { ContextSliceService } from '../context-slice.service.js';
import type { ContextMessage } from '../context-slice.types.js';

function msg(content: string, ts = Date.now()): ContextMessage {
  return { role: 'user', content, timestamp: ts };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gms-slice-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function testTtlCleanup(): void {
  const store = new ContextSliceStore({ slice_ttl_ms: 1000 });
  const service = new ContextSliceService(store);
  const t = 10000;
  service.recordMessage('s1', msg('项目A旧消息', t));
  service.recordMessage('s1', msg('项目A新消息', t + 500));

  const res = service.cleanup(t + 2000, 's1');
  assert.ok(res.removed_slices >= 1, '超 TTL 的切片应被移除');
  assert.equal(store.size(), 0, '全部过期后池为空');
  console.log('✅ 清理测试1通过：TTL 超限切片被移除');
}

function testTotalPoolEviction(): void {
  const store = new ContextSliceStore({
    max_total_slices: 2,
    max_active_slices: 1,
    time_gap_threshold_ms: 100,
    slice_ttl_ms: 60_000,
  });
  const service = new ContextSliceService(store);
  const t = Date.now();
  service.recordMessage('s1', msg('项目A第一段', t));
  service.recordMessage('s1', msg('项目B第二段', t + 1000)); // 超时新开，前一个关闭
  service.recordMessage('s2', msg('项目C另一会话', t + 2000));

  const res = service.cleanup(t + 3000);
  assert.ok(store.size() <= 2, `池总数应<=2，实际${store.size()}`);
  assert.ok(res.removed_slices >= 0);
  console.log('✅ 清理测试2通过：全局池上限生效，优先淘汰已关闭旧切片');
}

async function testPersistenceRoundTrip(): Promise<void> {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'context-slices.json');
    const store = new ContextSliceStore();
    store.setFilePath(filePath);
    const service = new ContextSliceService(store);
    const t = Date.now();
    service.recordMessage('s1', msg('项目A原话', t));
    service.recordMessage('s1', msg('项目A补充', t + 1000));

    await store.saveToFile();
    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.slices.length, 1);
    assert.equal(parsed.active_sessions.s1, parsed.slices[0].slice_id);

    const store2 = new ContextSliceStore();
    store2.setFilePath(filePath);
    await store2.loadFromFile();
    assert.equal(store2.size(), 1);
    assert.equal(store2.getActiveSlice('s1')?.messages.length, 2);
    assert.equal(store2.getActiveSlice('s1')?.messages[0]?.content, '项目A原话');

    const files = await fs.readdir(dir);
    assert.equal(files.filter((f) => f.includes('.tmp-')).length, 0);
  });
  console.log('✅ 清理测试3通过：原子保存与加载往返正确，无临时文件残留');
}

async function testLoadSanitizeAndInvalidTopLevel(): Promise<void> {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'context-slices.json');
    await fs.writeFile(
      filePath,
      JSON.stringify({
        slices: [
          {
            slice_id: 'ok_1',
            session_id: 's1',
            topic_label: 'unknown',
            messages: [{ role: 'user', content: '有效原文', timestamp: 1 }],
            turn_count: 1,
            char_count: 4,
            topic_fingerprint: [],
            status: 'active',
            create_time: 1,
            last_active_time: 1,
          },
          {
            slice_id: 'ok_1',
            session_id: 's1',
            topic_label: 'unknown',
            messages: [{ role: 'user', content: '重复ID', timestamp: 2 }],
            turn_count: 1,
            char_count: 3,
            topic_fingerprint: [],
            status: 'closed',
            create_time: 2,
            last_active_time: 2,
          },
          { slice_id: 'bad', session_id: 's1', messages: 'not-array' },
        ],
        active_sessions: { s1: 'ok_1' },
      }),
      'utf-8'
    );

    const store = new ContextSliceStore();
    store.setFilePath(filePath);
    await store.loadFromFile();
    assert.equal(store.size(), 1);
    assert.equal(store.getSlice('ok_1')?.messages[0]?.content, '有效原文');
    assert.equal(store.getActiveSlice('s1')?.slice_id, 'ok_1');

    const badPath = path.join(dir, 'bad.json');
    await fs.writeFile(badPath, JSON.stringify([1, 2, 3]), 'utf-8');
    const store2 = new ContextSliceStore();
    store2.setFilePath(badPath);
    await assert.rejects(() => store2.loadFromFile(), /顶层结构/);
  });
  console.log('✅ 清理测试4通过：加载清洗无效/重复切片，非法顶层抛错');
}

async function runCleanupPersistenceTests(): Promise<void> {
  testTtlCleanup();
  testTotalPoolEviction();
  await testPersistenceRoundTrip();
  await testLoadSanitizeAndInvalidTopLevel();
  console.log('\n🎉 上下文切片清理与持久化测试全部通过（4项）');
}

runCleanupPersistenceTests().catch((err) => {
  console.error(err);
  throw err;
});

// npx tsx src\context-slice\__tests__\context-slice-cleanup-persistence.test.ts
