import assert from 'node:assert/strict';
import { loadSafe } from '../service/load-safe.js';

async function testLoadSafeSuccess(): Promise<void> {
  const res = await loadSafe('test-source', async () => 42);
  assert.equal(res.ok, true);
  assert.equal(res.label, 'test-source');
  assert.equal(res.value, 42);
  assert.equal(res.error, undefined);
  console.log('✅ 加载测试1通过：成功返回 ok=true 与 value');
}

async function testLoadSafeFailure(): Promise<void> {
  const res = await loadSafe('bad-source', async () => {
    throw new Error('损坏的 JSON');
  });
  assert.equal(res.ok, false);
  assert.equal(res.label, 'bad-source');
  assert.ok(res.error?.includes('损坏的 JSON'));
  assert.equal(res.value, undefined);
  console.log('✅ 加载测试2通过：失败返回 ok=false 与 error，不抛错');
}

async function testLoadSafeDoesNotAffectOtherSources(): Promise<void> {
  const a = await loadSafe('ok', async () => 'a');
  const b = await loadSafe('fail', async () => {
    throw new Error('boom');
  });
  const c = await loadSafe('ok2', async () => 'c');
  assert.equal(a.ok, true);
  assert.equal(b.ok, false);
  assert.equal(c.ok, true);
  console.log('✅ 加载测试3通过：单个数据源失败不影响其他数据源');
}

async function runLoadSafeTests(): Promise<void> {
  await testLoadSafeSuccess();
  await testLoadSafeFailure();
  await testLoadSafeDoesNotAffectOtherSources();
  console.log('\n🎉 加载安全封装测试全部通过（3项）');
}

runLoadSafeTests().catch((err) => {
  console.error(err);
  throw err;
});
