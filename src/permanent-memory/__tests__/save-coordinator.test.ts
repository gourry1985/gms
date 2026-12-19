import assert from 'node:assert/strict';
import { MemorySaveCoordinator } from '../service/save-coordinator.js';

function testScheduleTriggersSaveAfterDelay(): Promise<void> {
  return new Promise((resolve) => {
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
    setTimeout(() => {
      assert.equal(saveCount, 1, 'debounce 后应保存一次');
      coord.dispose();
      resolve();
    }, 120);
  });
}

function testMultipleScheduleCoalesced(): Promise<void> {
  return new Promise((resolve) => {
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
    setTimeout(() => {
      assert.equal(saveCount, 1, '多次 schedule 应合并为一次保存');
      coord.dispose();
      resolve();
    }, 120);
  });
}

function testDisabledDoesNotSave(): Promise<void> {
  return new Promise((resolve) => {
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
    setTimeout(() => {
      assert.equal(saveCount, 0, '禁用时 schedule 应 no-op');
      coord.dispose();
      resolve();
    }, 120);
  });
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

async function runSaveCoordinatorTests() {
  await testScheduleTriggersSaveAfterDelay();
  await testMultipleScheduleCoalesced();
  await testDisabledDoesNotSave();
  await testFlushImmediate();
  await testSaveFailureDoesNotThrow();
  console.log('\n🎉 保存协调器测试全部通过（5项）');
}

runSaveCoordinatorTests().catch((err) => {
  console.error(err);
  throw err;
});
