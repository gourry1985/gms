import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';
import { DEFAULT_PERMANENT_MEMORY } from '../config/permanent-memory.default.js';

// 测试用例1：默认配置内存加载正常
function testDefaultLoad() {
  const store = new PermanentMemoryStore();
  const data = store.getData();
  assert.equal(data.identity_config.persona_name, '仿生记忆助手');
  assert.equal(data.metacognition_rule_store.length, 8);
  assert.equal(data.core_entity_store.length, 0);
  console.log('✅ 测试1通过：默认配置内存加载正常');
}

// 测试用例2：未确认实体写入被拦截（基底恒定原则校验）
function testUnconfirmedEntityRejected() {
  const store = new PermanentMemoryStore({ strict_confirm_mode: true });
  const service = new PermanentMemoryService(store);

  const badEntity: CoreEntity = {
    entity_id: 'test_001',
    entity_type: '测试',
    entity_name: '测试实体',
    content: '未经确认的内容',
    source_confirm_flag: false,
    confirm_context: '',
    create_time: Date.now(),
    update_time: Date.now(),
  };

  assert.throws(() => service.addEntity(badEntity), /未经用户显式确认/);
  assert.equal(store.getEntityList().length, 0);
  console.log('✅ 测试2通过：未确认实体写入被拦截');
}

// 测试用例3：已确认实体写入成功
function testConfirmedEntityAdded() {
  const store = new PermanentMemoryStore();
  const service = new PermanentMemoryService(store);

  const goodEntity: CoreEntity = {
    entity_id: 'test_002',
    entity_type: '人物信息',
    entity_name: '用户称呼',
    content: '用户希望被称呼为老周',
    source_confirm_flag: true,
    confirm_context: '用户明确确认',
    create_time: Date.now(),
    update_time: Date.now(),
  };

  service.addEntity(goodEntity);
  assert.equal(store.getEntityList().length, 1);
  console.log('✅ 测试3通过：已确认实体写入成功');
}

// 测试用例4：关键词检索命中（纯代码实现，无AI）
function testKeywordSearch() {
  const store = new PermanentMemoryStore();
  const service = new PermanentMemoryService(store);

  const entity: CoreEntity = {
    entity_id: 'test_003',
    entity_type: '饮食禁忌',
    entity_name: '海鲜过敏',
    content: '用户对海鲜类食物过敏',
    source_confirm_flag: true,
    confirm_context: '用户确认',
    create_time: Date.now(),
    update_time: Date.now(),
  };
  service.addEntity(entity);

  const result = service.searchEntities('海鲜');
  assert.equal(result.length, 1);
  assert.equal(result[0]!.entity_name, '海鲜过敏');

  const noResult = service.searchEntities('坚果');
  assert.equal(noResult.length, 0);
  console.log('✅ 测试4通过：关键词检索逻辑正常');
}

// 测试用例5：修改实体自动留痕
function testUpdateKeepHistory() {
  const store = new PermanentMemoryStore({ enable_history: true });
  const service = new PermanentMemoryService(store);

  const entity: CoreEntity = {
    entity_id: 'test_004',
    entity_type: '测试',
    entity_name: '测试修改',
    content: '初始内容',
    source_confirm_flag: true,
    confirm_context: '测试',
    create_time: Date.now(),
    update_time: Date.now(),
  };
  service.addEntity(entity);
  service.updateEntity('test_004', '修改后内容', 'dialog_confirm');

  const updated = store.getEntityList().find((e) => e.entity_id === 'test_004')!;

  assert.equal(updated.content, '修改后内容');
  assert.ok(updated.history);
  assert.equal(updated.history!.length, 1);
  assert.equal(updated.history![0]!.content_snapshot, '初始内容');
  console.log('✅ 测试5通过：修改实体自动留存历史版本');
}

// 测试用例6.1：文件不存在时，自动生成默认配置文件
async function testAutoCreateDefaultFile() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perm-mem-test-'));
  const testFile = path.join(tempDir, 'permanent-memory.json');

  const store = new PermanentMemoryStore({ storage_file_path: testFile });

  // 加载前文件不存在
  const fileExistsBefore = await fs
    .access(testFile)
    .then(() => true)
    .catch(() => false);
  assert.equal(fileExistsBefore, false, '加载前文件应不存在');

  // 执行加载，内部自动生成文件
  await store.loadFromFile();

  // 加载后文件已生成
  const fileExistsAfter = await fs
    .access(testFile)
    .then(() => true)
    .catch(() => false);
  assert.equal(fileExistsAfter, true, '加载后文件应已生成');

  // 文件内容与默认配置一致
  const raw = await fs.readFile(testFile, 'utf-8');
  const fileData = JSON.parse(raw);
  assert.equal(
    fileData.identity_config.persona_name,
    DEFAULT_PERMANENT_MEMORY.identity_config.persona_name
  );
  assert.equal(fileData.metacognition_rule_store.length, 8);

  // 内存数据与文件一致
  assert.equal(store.getIdentityConfig().persona_name, '仿生记忆助手');

  await fs.rm(tempDir, { recursive: true });
  console.log('✅ 测试6.1通过：文件不存在时自动生成默认配置');
}

// 测试用例6.2：文件已存在时，以磁盘文件为准，不覆盖
async function testRespectExistingFile() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perm-mem-test-'));
  const testFile = path.join(tempDir, 'permanent-memory.json');

  // 预先写入一份自定义数据
  const customData = structuredClone(DEFAULT_PERMANENT_MEMORY);
  customData.identity_config.persona_name = '自定义助手';
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(testFile, JSON.stringify(customData, null, 2));

  const store = new PermanentMemoryStore({ storage_file_path: testFile });
  await store.loadFromFile();

  // 必须读取到磁盘上的自定义值，而不是内置默认值
  assert.equal(store.getIdentityConfig().persona_name, '自定义助手');

  await fs.rm(tempDir, { recursive: true });
  console.log('✅ 测试6.2通过：已有文件时以磁盘内容为准，不覆盖');
}

// 测试用例6.3：文件损坏时，抛出错误，不自动覆盖
async function testCorruptedFileThrows() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perm-mem-test-'));
  const testFile = path.join(tempDir, 'permanent-memory.json');

  // 写入损坏的JSON
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(testFile, '这不是合法的JSON {{{');

  const store = new PermanentMemoryStore({ storage_file_path: testFile });

  // 必须抛出错误，不能静默回退默认值（防止误覆盖用户数据）
  await assert.rejects(() => store.loadFromFile(), /加载失败/);

  await fs.rm(tempDir, { recursive: true });
  console.log('✅ 测试6.3通过：文件损坏时抛出错误，不自动覆盖');
}

// 执行所有测试
async function runAllTests() {
  testDefaultLoad();
  testUnconfirmedEntityRejected();
  testConfirmedEntityAdded();
  testKeywordSearch();
  testUpdateKeepHistory();
  await testAutoCreateDefaultFile();
  await testRespectExistingFile();
  await testCorruptedFileThrows();
  console.log('\n🎉 全部离线测试通过');
}

runAllTests();

// 终端执行命令
// npx tsx src/permanent-memory/__tests__/permanent-memory.test.ts
