/**
 * Q2（v0.8.1）：硬容量与并发重入测试
 *
 * 复现审查报告场景：两层、L1 max=5、L2 max=10；异步迁移在途（deferred purify 慢）时连续写入，
 * 迁移锁在途期间的新触发不能被丢弃（pendingRetrigger 补发），最终容量应回落到上限内。
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';

function buildTwoLayerConfig(): typeof DEFAULT_GRADIENT_CONFIG {
  const cfg = structuredClone(DEFAULT_GRADIENT_CONFIG);
  cfg.migration.enable_auto_trigger = true;
  cfg.layers = [
    {
      ...cfg.layers[0]!,
      layer_id: 'l1',
      max_count: 5,
      trigger_threshold: 0.8,
      stop_threshold: 0.7,
      upper_layer: 'l2',
      lower_layer: null,
    },
    {
      ...cfg.layers[1]!,
      layer_id: 'l2',
      max_count: 10,
      upper_layer: null,
      lower_layer: 'l1',
    },
  ];
  return cfg;
}

async function testConcurrentWritesDuringInFlightMigration(): Promise<void> {
  const cfg = buildTwoLayerConfig();
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  // 受控的 deferred purify：第一次调用时挂起，直到我们手动 resolve
  const gate: { resolve: null | (() => void) } = { resolve: null };
  service.setDefaultPurifyHook(async (item) => {
    if (gate.resolve === null) {
      await new Promise<void>((r) => {
        gate.resolve = r;
      });
    }
    return { content: item.content };
  });

  // 写入 5 条触发阈值(0.8*5=4) → 异步迁移启动，purify 挂起（在途）
  for (let i = 1; i <= 5; i++) {
    service.addMemory({ content: `并发记忆${i}`, role: 'user', weight: i * 10 });
  }

  // 在迁移在途期间继续写入（这些会落在 pendingRetrigger）
  for (let i = 6; i <= 15; i++) {
    service.addMemory({ content: `并发记忆${i}`, role: 'user', weight: i * 10 });
  }

  // 此时应看到 l1 已超 max_count（迁移被 purify 挂起）
  const duringCount = store.getLayerStore('l1')!.getList().length;
  assert.ok(duringCount > 5, `在途期间 L1 可短暂超限（实际 ${duringCount}），说明确实处于并发窗口`);

  // 让微任务运行：异步迁移进入 purify 调用并挂起在 gate 上
  await new Promise((r) => setTimeout(r, 10));

  // 放行 purify，让迁移完成并触发补发
  assert.ok(gate.resolve !== null, 'deferred purify 应已被调用');
  gate.resolve!();
  await new Promise((r) => setTimeout(r, 80));

  const l1 = store.getLayerStore('l1')!.getList().length;
  const l2 = store.getLayerStore('l2')!.getList().length;
  assert.ok(l1 <= 5, `最终 L1 应回落到硬上限内（实际 ${l1}）`);
  assert.ok(l2 <= 10, `最终 L2 应不超过上限（实际 ${l2}）`);
  assert.ok(l1 + l2 <= 15, `总量应不超过总容量 15（实际 ${l1 + l2}）`);
  console.log(
    '✅ Q2 并发容量测试1通过：在途期间连续写入最终回落到容量上限内（pendingRetrigger 补发生效）'
  );
}

async function testHardCapAtCommitWithoutInFlightLock(): Promise<void> {
  // 关闭自动触发时不应发生自动迁移（原有行为不变）；开启且同步超限时写入提交点守卫生效
  const cfg = buildTwoLayerConfig();
  const store = new GradientMemoryStore(cfg);
  const service = new GradientMemoryService(store);

  for (let i = 1; i <= 12; i++) {
    service.addMemory({ content: `快速写入${i}`, role: 'user', weight: i * 10 });
  }
  await new Promise((r) => setTimeout(r, 60));
  const l1 = store.getLayerStore('l1')!.getList().length;
  const l2 = store.getLayerStore('l2')!.getList().length;
  assert.ok(l1 <= 5, `连续同步写入后 L1 应 ≤ 5（实际 ${l1}）`);
  assert.ok(l2 <= 10, `L2 应 ≤ 10（实际 ${l2}）`);
  console.log('✅ Q2 并发容量测试2通过：连续同步写入后容量不变量成立');
}

async function run(): Promise<void> {
  await testConcurrentWritesDuringInFlightMigration();
  await testHardCapAtCommitWithoutInFlightLock();
  console.log('\n🎉 Q2 硬容量并发测试全部通过（2项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
