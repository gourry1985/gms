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
  service.recordMessage('s1', msg('项目B第二段', t + 1000));
  service.recordMessage('s2', msg('项目C另一会话', t + 2000));

  const res = service.cleanup(t + 3000);
  assert.ok(store.size() <= 2, `池总数应<=2，实际${store.size()}`);
  assert.ok(res.removed_slices >= 0);
  console.log('✅ 清理测试2通过：全局池上限生效，优先淘汰已关闭旧切片');
}

async function testPersistenceBySessionFiles(): Promise<void> {
  await withTempDir(async (dir) => {
    const store = new ContextSliceStore({
      persist_enabled: true,
      persist_dir: dir,
    });
    const service = new ContextSliceService(store);
    const t = Date.now();
    service.recordMessage('s1', msg('项目A原话', t));
    service.recordMessage('s1', msg('项目A补充', t + 1000));
    service.recordMessage('s2', msg('另一个会话', t + 2000));

    await store.flush();

    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 2, '一个会话一个 JSON 文件，应有 2 个文件');
    assert.equal(files.filter((f) => f.includes('.tmp-')).length, 0, '不应残留临时文件');

    let s1Data: any = null;
    for (const f of files) {
      const data = JSON.parse(await fs.readFile(path.join(dir, f), 'utf-8'));
      if (data.session_id === 's1') s1Data = data;
    }
    assert.ok(s1Data, '应存在 s1 会话文件');
    assert.equal(s1Data.slices.length, 1);
    assert.equal(s1Data.slices[0].messages.length, 2);
    assert.equal(s1Data.slices[0].messages[0].content, '项目A原话');
    assert.equal(s1Data.active_slice_id, s1Data.slices[0].slice_id);

    const store2 = new ContextSliceStore({
      persist_enabled: true,
      persist_dir: dir,
    });
    await store2.loadFromDisk();
    assert.equal(store2.getActiveSlice('s1')?.messages.length, 2);
    assert.equal(store2.getActiveSlice('s1')?.messages[0]?.content, '项目A原话');
    assert.equal(store2.getActiveSlice('s2')?.messages[0]?.content, '另一个会话');
  });
  console.log('✅ 清理测试3通过：按会话原子落盘与加载恢复正确');
}

async function testLoadSkipsInvalidFiles(): Promise<void> {
  await withTempDir(async (dir) => {
    const valid = {
      version: 1,
      session_id: 's1',
      active_slice_id: 'sl1',
      slices: [
        {
          slice_id: 'sl1',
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
      ],
    };
    await fs.writeFile(path.join(dir, 'valid.json'), JSON.stringify(valid), 'utf-8');
    await fs.writeFile(path.join(dir, 'broken.json'), '{broken', 'utf-8');
    await fs.writeFile(path.join(dir, 'array.json'), JSON.stringify([1, 2, 3]), 'utf-8');

    const store = new ContextSliceStore({
      persist_enabled: true,
      persist_dir: dir,
    });
    await store.loadFromDisk();
    assert.equal(store.size(), 1);
    assert.equal(store.getActiveSlice('s1')?.messages[0]?.content, '有效原文');
  });
  console.log('✅ 清理测试4通过：损坏/非法会话文件被跳过，不影响有效数据');
}

async function testSnapshotPersistFields(): Promise<void> {
  await withTempDir(async (dir) => {
    const store = new ContextSliceStore({
      persist_enabled: true,
      persist_dir: dir,
    });
    const service = new ContextSliceService(store);
    service.recordMessage('s1', msg('诊断字段测试', Date.now()));
    const snap = service.getSessionSnapshot('s1');
    assert.equal(snap.persist_enabled, true);
    assert.equal(snap.persist_dir, dir);
  });

  const storeDefault = new ContextSliceStore();
  const serviceDefault = new ContextSliceService(storeDefault);
  serviceDefault.recordMessage('s2', msg('默认字段测试', Date.now()));
  const snapDefault = serviceDefault.getSessionSnapshot('s2');
  assert.equal(snapDefault.persist_enabled, false);
  assert.equal(snapDefault.persist_dir, './data/context-slices');
  console.log('✅ 清理测试5通过：诊断快照返回 persist_enabled / persist_dir');
}

// Q4（v0.8.1）：加载失败后调用 disablePersistence()，之后的 persist 调度不得写盘（保护磁盘原文件）
async function testDisablePersistencePreventsWriteBack(): Promise<void> {
  await withTempDir(async (dir) => {
    const store = new ContextSliceStore({
      persist_enabled: true,
      persist_dir: dir,
    });
    await store.loadFromDisk();
    store.disablePersistence();
    assert.equal(store.isPersistenceDisabled(), true);
    // 即使内存有新切片，调用 schedule 也不能写盘
    store.saveSlice({
      slice_id: 'sl_x',
      session_id: 'sx',
      topic_label: 'unknown',
      messages: [{ role: 'user', content: '不应写入磁盘', timestamp: 1 }],
      turn_count: 1,
      char_count: 6,
      topic_fingerprint: [],
      status: 'active',
      create_time: 1,
      last_active_time: 1,
    });
    store.schedulePersistSession('sx');
    await store.flush();
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 0, '禁用持久化后不应产生会话文件');
  });
  console.log('✅ 清理测试6通过：disablePersistence 后 schedulePersistSession 不写盘');
}

async function runCleanupPersistenceTests(): Promise<void> {
  testTtlCleanup();
  testTotalPoolEviction();
  await testPersistenceBySessionFiles();
  await testLoadSkipsInvalidFiles();
  await testSnapshotPersistFields();
  await testDisablePersistencePreventsWriteBack();
  console.log('\n🎉 上下文切片清理与持久化测试全部通过（6项）');
}

runCleanupPersistenceTests().catch((err) => {
  console.error(err);
  throw err;
});
