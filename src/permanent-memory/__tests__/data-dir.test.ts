import assert from 'node:assert/strict';
import * as path from 'node:path';
import { resolveDataDir } from '../config/data-dir.js';

function testDefaultPersistEnabled(): void {
  const r = resolveDataDir({ env: {}, homeDir: 'C:\\Users\\demo' });
  assert.equal(r.persistEnabled, true);
  assert.equal(r.source, 'default');
  assert.ok(r.dataDir.endsWith(path.join('.dsh', 'gms-data')));
  console.log('✅ 数据目录测试1通过：默认开启持久化，路径 <home>/.dsh/gms-data');
}

function testPersistDisabledByEnv(): void {
  for (const val of ['0', 'false', 'off']) {
    const r = resolveDataDir({ env: { GMS_PERSIST: val }, homeDir: '/home/demo' });
    assert.equal(r.persistEnabled, false, `GMS_PERSIST=${val} 应关闭持久化`);
  }
  console.log('✅ 数据目录测试2通过：GMS_PERSIST=0/false/off 关闭持久化');
}

function testExplicitDataDir(): void {
  const r = resolveDataDir({
    env: { GMS_DATA_DIR: '/custom/gms-data' },
    homeDir: '/home/demo',
  });
  assert.equal(r.persistEnabled, true);
  assert.equal(r.source, 'env');
  assert.equal(r.dataDir, '/custom/gms-data');
  console.log('✅ 数据目录测试3通过：GMS_DATA_DIR 覆盖默认目录');
}

function testExplicitEmptyDataDirFallsBack(): void {
  const r = resolveDataDir({
    env: { GMS_DATA_DIR: '   ' },
    homeDir: '/home/demo',
  });
  assert.equal(r.source, 'default');
  assert.ok(r.dataDir.includes('.dsh'));
  console.log('✅ 数据目录测试4通过：空白 GMS_DATA_DIR 回退默认目录');
}

function runDataDirTests() {
  testDefaultPersistEnabled();
  testPersistDisabledByEnv();
  testExplicitDataDir();
  testExplicitEmptyDataDirFallsBack();
  console.log('\n🎉 数据目录解析测试全部通过（4项）');
}

runDataDirTests();
