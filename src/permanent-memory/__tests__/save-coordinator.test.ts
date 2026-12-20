import assert from 'node:assert/strict';
import { MemorySaveCoordinator } from '../service/save-coordinator.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ===== 原有 5 项 =====

async function testScheduleTriggersSaveAfterDelay(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    true,
    [
      {
        name: 'mock',
        save: async () => {
          saveCount++;
        },
      },
    ],
    50
  );
  coord.schedule();
  assert.equal(saveCount, 0, '立即不保存，等待 debounce');
  await sleep(120);
  assert.equal(saveCount, 1, 'debounce 后应保存一次');
  coord.dispose();
}

async function testMultipleScheduleCoalesced(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    true,
    [
      {
        name: 'mock',
        save: async () => {
          saveCount++;
        },
      },
    ],
    50
  );
  coord.schedule();
  coord.schedule();
  coord.schedule();
  await sleep(120);
  assert.equal(saveCount, 1, '多次 schedule 应合并为一次保存');
  coord.dispose();
}

async function testDisabledDoesNotSave(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    false,
    [
      {
        name: 'mock',
        save: async () => {
          saveCount++;
        },
      },
    ],
    50
  );
  coord.schedule();
  await sleep(120);
  assert.equal(saveCount, 0, '禁用时 schedule 应 no-op');
  coord.dispose();
}

async function testFlushImmediate(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    true,
    [
      {
        name: 'mock',
        save: async () => {
          saveCount++;
        },
      },
    ],
    10000
  );
  coord.schedule();
  await coord.flush();
  assert.equal(saveCount, 1, 'flush 应立即保存');
  coord.dispose();
}

async function testSaveFailureDoesNotThrow(): Promise<void> {
  const coord = new MemorySaveCoordinator(
    true,
    [
      { name: 'ok', save: async () => {} },
      {
        name: 'fail',
        save: async () => {
          throw new Error('boom');
        },
      },
    ],
    10
  );
  coord.schedule();
  await coord.flush();
  assert.equal(coord.getLastError(), 'fail: boom');
  coord.dispose();
}

// ===== 新增 4 项并发场景（修 P0 的核心回归） =====

async function testScheduleDuringSavingDoesNotLosePending(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    true,
    [
      {
        name: 'slow',
        save: async () => {
          saveCount++;
          await sleep(50);
        },
      },
    ],
    20
  );
  coord.schedule();
  // 等第一次保存开始（debounce 20ms 后已进入 save）
  await sleep(30);
  assert.equal(saveCount, 1, '第一次保存已在进行中');
  // 保存进行中再次 schedule
  coord.schedule();
  // flush 应等待当前保存完成并确保 pending 落盘
  await coord.flush();
  assert.equal(saveCount, 2, '保存进行中 schedule，结束后应补存一次，不丢 pending');
  coord.dispose();
}

async function testFlushDuringSavingWaitsForPending(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    true,
    [
      {
        name: 'slow',
        save: async () => {
          saveCount++;
          await sleep(50);
        },
      },
    ],
    20
  );
  coord.schedule();
  await sleep(30);
  assert.equal(saveCount, 1);
  coord.schedule();
  await coord.flush();
  assert.equal(saveCount, 2, 'flush 返回时 pending 应已落盘');
  coord.dispose();
}

async function testDoubleFlushNoDuplicate(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    true,
    [
      {
        name: 'mock',
        save: async () => {
          saveCount++;
        },
      },
    ],
    10000
  );
  coord.schedule();
  await coord.flush();
  await coord.flush();
  assert.equal(saveCount, 1, '连续 flush 不应重复保存');
  coord.dispose();
}

async function testDisabledFlushNoop(): Promise<void> {
  let saveCount = 0;
  const coord = new MemorySaveCoordinator(
    false,
    [
      {
        name: 'mock',
        save: async () => {
          saveCount++;
        },
      },
    ],
    10
  );
  await coord.flush();
  assert.equal(saveCount, 0, 'disabled 时 flush 应 no-op 且不抛');
  coord.dispose();
}

async function runSaveCoordinatorTests(): Promise<void> {
  await testScheduleTriggersSaveAfterDelay();
  await testMultipleScheduleCoalesced();
  await testDisabledDoesNotSave();
  await testFlushImmediate();
  await testSaveFailureDoesNotThrow();
  await testScheduleDuringSavingDoesNotLosePending();
  await testFlushDuringSavingWaitsForPending();
  await testDoubleFlushNoDuplicate();
  await testDisabledFlushNoop();
  console.log('\n🎉 保存协调器测试全部通过（9项）');
}

runSaveCoordinatorTests().catch((err) => {
  console.error(err);
  throw err;
});
