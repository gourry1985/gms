import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gms-store-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// 测试1：saveData 原子写，写入后文件内容完整且临时文件不残留
async function testAtomicSave() {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'config.json');
    const dataPath = path.join(dir, 'data.json');
    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    const l1 = store.getLayerStore('l1')!;
    l1.addItem({
      content: '原子写测试',
      role: 'user',
      entity_tags: ['测试'],
      category_tags: [],
      emotion_tags: ['neutral'],
      weight: 60,
    });

    await store.saveData();

    const raw = await fs.readFile(dataPath, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, Array<{ content: string }>>;
    assert.equal(parsed.l1?.[0]?.content, '原子写测试');

    const files = await fs.readdir(dir);
    const tmpFiles = files.filter((f) => f.includes('.tmp-'));
    assert.equal(tmpFiles.length, 0, '原子写后不应残留临时文件');
  });
  console.log('✅ 持久化测试1通过：原子写正确，无临时文件残留');
}

// 测试2：并发 saveData 串行化，不交错损坏，最终内容一致
async function testConcurrentSave() {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'config.json');
    const dataPath = path.join(dir, 'data.json');
    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    const l1 = store.getLayerStore('l1')!;
    l1.addItem({
      content: '并发写测试',
      role: 'user',
      entity_tags: ['并发'],
      category_tags: [],
      emotion_tags: [],
      weight: 70,
    });

    await Promise.all([store.saveData(), store.saveData(), store.saveData()]);

    const raw = await fs.readFile(dataPath, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, Array<{ content: string }>>;
    assert.equal(parsed.l1?.length, 1);
    assert.equal(parsed.l1?.[0]?.content, '并发写测试');

    const files = await fs.readdir(dir);
    assert.equal(
      files.filter((f) => f.includes('.tmp-')).length,
      0,
      '并发写完成后不应残留临时文件'
    );
  });
  console.log('✅ 持久化测试2通过：并发 saveData 串行化，不交错损坏');
}

// 测试3：loadData 跳过无效条目与重复 ID，不整库崩溃
async function testLoadDataSanitize() {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'config.json');
    const dataPath = path.join(dir, 'data.json');
    await fs.writeFile(
      dataPath,
      JSON.stringify({
        l1: [
          {
            memory_id: 'ok_1',
            content: '有效条目1',
            role: 'user',
            entity_tags: ['a'],
            category_tags: [],
            emotion_tags: [],
            weight: 50,
            create_time: 1,
            update_time: 1,
          },
          {
            memory_id: 'ok_1',
            content: '重复ID条目',
            role: 'user',
            entity_tags: [],
            category_tags: [],
            emotion_tags: [],
            weight: 60,
            create_time: 2,
            update_time: 2,
          },
          { memory_id: 'bad_missing_content', role: 'user', weight: 50 },
          {
            memory_id: 'ok_2',
            content: '有效条目2',
            role: 'assistant',
            entity_tags: [],
            category_tags: [],
            emotion_tags: [],
            weight: 150,
            create_time: 3,
            update_time: 3,
          },
        ],
        unknown_layer: [{ memory_id: 'x', content: 'c', role: 'user', weight: 1 }],
        l2: 'not-an-array',
      }),
      'utf-8'
    );

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);
    await store.loadData();

    const l1List = store.getLayerStore('l1')!.getList();
    assert.equal(l1List.length, 2, '只应保留 2 条有效且不重复的条目');
    assert.equal(l1List[0]!.memory_id, 'ok_1');
    assert.equal(l1List[0]!.content, '有效条目1', '重复 ID 应保留首次出现');
    assert.equal(l1List[1]!.memory_id, 'ok_2');
    assert.equal(l1List[1]!.weight, 100, '超界权重应被截断到 [0,100]');
    assert.equal(store.getLayerStore('l2')!.getList().length, 0, '非数组层级应按空处理');
  });
  console.log('✅ 持久化测试3通过：loadData 过滤无效条目、去重并截断权重');
}

// 测试4：数据文件顶层不是对象时抛错
async function testLoadDataInvalidTopLevel() {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'config.json');
    const dataPath = path.join(dir, 'data.json');
    await fs.writeFile(dataPath, JSON.stringify([1, 2, 3]), 'utf-8');

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    await assert.rejects(() => store.loadData(), /顶层结构必须为对象/);
  });
  console.log('✅ 持久化测试4通过：非法顶层结构被拒绝');
}

async function runStorePersistenceTests() {
  await testAtomicSave();
  await testConcurrentSave();
  await testLoadDataSanitize();
  await testLoadDataInvalidTopLevel();
  console.log('\n🎉 梯度 Store 持久化可靠性测试全部通过（4项）');
}

runStorePersistenceTests().catch((err) => {
  console.error(err);
  throw err;
});
