import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { DEFAULT_PERMANENT_MEMORY } from '../config/permanent-memory.default.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gms-perm-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// 测试1：saveToFile 原子写，无临时文件残留
async function testAtomicSave() {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'permanent-memory.json');
    const store = new PermanentMemoryStore({ storage_file_path: filePath });

    store.updateIdentityConfig({ persona_name: '原子写助手' });
    store.setEntityList([
      {
        entity_id: 'e_1',
        entity_type: '人物',
        entity_name: '用户',
        content: '用户住在上海',
        source_confirm_flag: true,
        confirm_context: '确认',
        create_time: 1,
        update_time: 1,
      },
    ]);

    await store.saveToFile();

    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.identity_config.persona_name, '原子写助手');
    assert.equal(parsed.core_entity_store.length, 1);

    const files = await fs.readdir(dir);
    assert.equal(
      files.filter((f) => f.includes('.tmp-')).length,
      0,
      '原子写完成后不应残留临时文件'
    );
  });
  console.log('✅ 永久持久化测试1通过：原子写正确，无临时文件残留');
}

// 测试2：并发 saveToFile 串行化，不交错损坏
async function testConcurrentSave() {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'permanent-memory.json');
    const store = new PermanentMemoryStore({ storage_file_path: filePath });
    store.updateIdentityConfig({ persona_name: '并发写助手' });

    await Promise.all([store.saveToFile(), store.saveToFile(), store.saveToFile()]);

    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.identity_config.persona_name, '并发写助手');

    const files = await fs.readdir(dir);
    assert.equal(files.filter((f) => f.includes('.tmp-')).length, 0);
  });
  console.log('✅ 永久持久化测试2通过：并发 saveToFile 串行化，不交错损坏');
}

// 测试3：loadFromFile 清洗无效实体/规则与重复 ID，并回退缺失的身份字段
async function testLoadSanitize() {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'permanent-memory.json');
    await fs.writeFile(
      filePath,
      JSON.stringify({
        identity_config: {
          persona_name: '清洗测试助手',
        },
        core_entity_store: [
          {
            entity_id: 'ok_1',
            entity_type: '人物',
            entity_name: '用户',
            content: '有效实体1',
            source_confirm_flag: true,
            confirm_context: '确认',
            create_time: 1,
            update_time: 1,
          },
          {
            entity_id: 'ok_1',
            entity_type: '人物',
            entity_name: '用户',
            content: '重复ID实体',
            source_confirm_flag: true,
            confirm_context: '确认',
            create_time: 2,
            update_time: 2,
          },
          { entity_id: 'bad_1', entity_type: '人物' },
        ],
        core_ability_store: [],
        metacognition_rule_store: [
          {
            rule_id: 'r1',
            rule_category: '原则',
            rule_content: '有效规则1',
            rule_priority: 10,
            effective_status: true,
            update_time: 1,
          },
          {
            rule_id: 'r1',
            rule_category: '原则',
            rule_content: '重复规则',
            rule_priority: 10,
            effective_status: true,
            update_time: 2,
          },
        ],
      }),
      'utf-8'
    );

    const store = new PermanentMemoryStore({ storage_file_path: filePath });
    await store.loadFromFile();

    const identity = store.getIdentityConfig();
    assert.equal(identity.persona_name, '清洗测试助手');
    assert.equal(
      identity.speech_style,
      DEFAULT_PERMANENT_MEMORY.identity_config.speech_style,
      '缺失的身份字段应回退默认'
    );

    const entities = store.getEntityList();
    assert.equal(entities.length, 1);
    assert.equal(entities[0]!.entity_id, 'ok_1');
    assert.equal(entities[0]!.content, '有效实体1', '重复实体保留首次出现');

    const rules = store.getData().metacognition_rule_store;
    assert.equal(rules.length, 1);
    assert.equal(rules[0]!.rule_content, '有效规则1', '重复规则保留首次出现');
  });
  console.log('✅ 永久持久化测试3通过：加载清洗无效条目、去重并回退默认身份字段');
}

// 测试4：顶层不是对象时抛错且匹配加载失败语义
async function testInvalidTopLevelThrows() {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'permanent-memory.json');
    await fs.writeFile(filePath, JSON.stringify([1, 2, 3]), 'utf-8');

    const store = new PermanentMemoryStore({ storage_file_path: filePath });
    await assert.rejects(() => store.loadFromFile(), /加载失败/);
  });
  console.log('✅ 永久持久化测试4通过：顶层结构非法时拒绝加载');
}

async function runPermanentPersistenceTests() {
  await testAtomicSave();
  await testConcurrentSave();
  await testLoadSanitize();
  await testInvalidTopLevelThrows();
  console.log('\n🎉 永久 Store 持久化可靠性测试全部通过（4项）');
}

runPermanentPersistenceTests().catch((err) => {
  console.error(err);
  throw err;
});
