import assert from 'node:assert/strict';
import { DEFAULT_CONTEXT_SLICE_CONFIG } from '../context-slice.default.js';
import { validateContextSliceConfig } from '../validate-context-slice-config.js';
import { ContextSliceStore } from '../context-slice.store.js';
import type { ContextSlice, ContextSliceConfig } from '../context-slice.types.js';

function buildSlice(overrides: Partial<ContextSlice> = {}): ContextSlice {
  const now = Date.now();
  return {
    slice_id: overrides.slice_id ?? `slice_${Math.random().toString(36).slice(2, 8)}`,
    session_id: overrides.session_id ?? 'session_1',
    topic_label: overrides.topic_label ?? 'unknown',
    messages: overrides.messages ?? [
      { role: 'user', content: '第一句原文', timestamp: now - 1000 },
      { role: 'assistant', content: '第二句原文', timestamp: now },
    ],
    turn_count: overrides.turn_count ?? 2,
    char_count: overrides.char_count ?? 10,
    topic_fingerprint: overrides.topic_fingerprint ?? ['测试'],
    status: overrides.status ?? 'active',
    create_time: overrides.create_time ?? now - 1000,
    last_active_time: overrides.last_active_time ?? now,
  };
}

function testDefaultConfigValid(): void {
  assert.doesNotThrow(() => validateContextSliceConfig(DEFAULT_CONTEXT_SLICE_CONFIG));
  const store = new ContextSliceStore();
  assert.equal(store.getConfig().max_slice_turns, 20);
  assert.equal(store.getConfig().max_slice_chars, 4000);
  console.log('✅ 切片配置测试1通过：默认配置合法');
}

function testInvalidConfigs(): void {
  const bad1: ContextSliceConfig = {
    ...DEFAULT_CONTEXT_SLICE_CONFIG,
    max_slice_turns: 0,
  };
  assert.throws(() => validateContextSliceConfig(bad1), /max_slice_turns/);

  const bad2: ContextSliceConfig = {
    ...DEFAULT_CONTEXT_SLICE_CONFIG,
    similarity_threshold: 1.5,
  };
  assert.throws(() => validateContextSliceConfig(bad2), /similarity_threshold/);

  const bad3: ContextSliceConfig = {
    ...DEFAULT_CONTEXT_SLICE_CONFIG,
    max_slice_chars: 9000,
    max_window_chars: 8000,
  };
  assert.throws(() => validateContextSliceConfig(bad3), /max_slice_chars/);

  const bad4: ContextSliceConfig = {
    ...DEFAULT_CONTEXT_SLICE_CONFIG,
    max_active_slices: 60,
    max_total_slices: 50,
  };
  assert.throws(() => validateContextSliceConfig(bad4), /max_active_slices/);

  assert.throws(
    () => new ContextSliceStore({ integration_mode: 'bad' as never }),
    /不支持的集成模式|integration_mode/
  );

  console.log('✅ 切片配置测试2通过：非法配置 fail-fast 被拒绝');
}

function testStoreBasicCrud(): void {
  const store = new ContextSliceStore();
  const slice = buildSlice({ slice_id: 's1' });
  store.saveSlice(slice);

  assert.equal(store.size(), 1);
  assert.equal(store.hasSlice('s1'), true);
  assert.deepEqual(store.getSlice('s1'), slice);
  assert.equal(store.getActiveSlice('session_1')?.slice_id, 's1');
  assert.equal(store.getSlicesBySession('session_1').length, 1);

  assert.equal(store.removeSlice('s1'), true);
  assert.equal(store.hasSlice('s1'), false);
  assert.equal(store.getActiveSlice('session_1'), null);
  assert.equal(store.removeSlice('s1'), false);

  console.log('✅ 切片存储测试3通过：基础增删查与活跃索引正确');
}

function testActiveSliceSwitchAndClear(): void {
  const store = new ContextSliceStore();

  const s1 = buildSlice({ slice_id: 's1', session_id: 'sess_a', status: 'active' });
  const s2 = buildSlice({ slice_id: 's2', session_id: 'sess_a', status: 'active' });
  store.saveSlice(s1);
  assert.equal(store.getActiveSlice('sess_a')?.slice_id, 's1');

  store.saveSlice(s2);
  assert.equal(store.getActiveSlice('sess_a')?.slice_id, 's2');

  // 删除活跃切片后活跃索引清空
  store.removeSlice('s2');
  assert.equal(store.getActiveSlice('sess_a'), null);
  assert.equal(store.getSlice('s1')?.slice_id, 's1');

  store.saveSlice(buildSlice({ slice_id: 's3', session_id: 'sess_b' }));
  store.clear();
  assert.equal(store.size(), 0);
  assert.equal(store.getActiveSlice('sess_a'), null);
  assert.equal(store.getActiveSlice('sess_b'), null);

  console.log('✅ 切片存储测试4通过：活跃切片切换与清空正确');
}

function testContentStoredAsOriginalText(): void {
  const store = new ContextSliceStore();
  const original = '用户原话：下周三去杭州出差，别改我';
  const slice = buildSlice({
    slice_id: 'origin_1',
    messages: [{ role: 'user', content: original, timestamp: Date.now() }],
    turn_count: 1,
  });
  store.saveSlice(slice);

  const loaded = store.getSlice('origin_1')!;
  assert.equal(loaded.messages[0]!.content, original, '切片必须原样保存原文，不做改写');
  assert.equal(typeof loaded.messages[0]!.content, 'string');
  console.log('✅ 切片存储测试5通过：切片原文原样存储，不改写');
}

function runContextSliceStoreTests(): void {
  testDefaultConfigValid();
  testInvalidConfigs();
  testStoreBasicCrud();
  testActiveSliceSwitchAndClear();
  testContentStoredAsOriginalText();
  console.log('\n🎉 上下文切片 Store 测试全部通过（5项）');
}

runContextSliceStoreTests();

// 终端执行
// npx tsx src/context-slice/__tests__/context-slice-store.test.ts
