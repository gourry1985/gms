import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gms-config-migration-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// 测试1：旧配置含单字触发词，加载后自动清理，保留多字词，输出 warn
async function testLegacySingleCharTriggerKeywordsRemoved(): Promise<void> {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'gradient-memory.config.json');
    const dataPath = path.join(dir, 'gradient-memory.data.json');

    const legacyConfig = {
      dialog_writer: {
        trigger_keywords: {
          fact: ['是', '在', '我是'],
          event: ['明天', '下周', '约定'],
          confirm: ['没错', '对的'],
        },
        exclude_keywords: {
          greeting: ['你好'],
          emotion: ['好烦'],
          trivial: ['嗯'],
        },
        duplicate_window_ms: 86400000,
      },
      dialog_retriever: {
        trigger_keywords: {
          question: ['什么', '哪里'],
          recall: ['还记得', '之前说过'],
          confirm: ['是吗', '对不对'],
        },
        exclude_keywords: {
          statement: ['我觉得'],
          greeting: ['你好'],
          command: ['忘记'],
        },
        default_recall_count: 5,
      },
    };

    await fs.writeFile(configPath, JSON.stringify(legacyConfig), 'utf-8');

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    const originalWarn = console.warn;
    const warnLines: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };

    try {
      await store.loadConfig();
    } finally {
      console.warn = originalWarn;
    }

    const fact = store.getConfig().dialog_writer.trigger_keywords.fact;
    assert.deepEqual(fact, ['我是'], '单字触发词应被移除，只保留多字短语');
    assert.ok(
      warnLines.some((l) => l.includes('[GradientMemory] 已从旧配置中移除单字触发词')),
      '应输出清理 warn 日志'
    );
    assert.ok(
      warnLines.some((l) => l.includes('dialog_writer.trigger_keywords.fact')),
      'warn 日志应标明被清理的字段路径'
    );

    // 不含单字的数组保持不变
    assert.deepEqual(store.getConfig().dialog_writer.trigger_keywords.event, [
      '明天',
      '下周',
      '约定',
    ]);
    assert.deepEqual(store.getConfig().dialog_writer.trigger_keywords.confirm, ['没错', '对的']);
    assert.deepEqual(store.getConfig().dialog_retriever.trigger_keywords.question, [
      '什么',
      '哪里',
    ]);
    assert.deepEqual(store.getConfig().dialog_retriever.trigger_keywords.recall, [
      '还记得',
      '之前说过',
    ]);
    assert.deepEqual(store.getConfig().dialog_retriever.trigger_keywords.confirm, [
      '是吗',
      '对不对',
    ]);

    console.log('✅ 配置迁移测试1通过：旧配置单字触发词被移除，多字短语保留');
  });
}

// 测试2：全部触发词都是单字时，清理后为空数组，不回退默认值
async function testAllSingleCharBecomesEmptyArray(): Promise<void> {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'gradient-memory.config.json');
    const dataPath = path.join(dir, 'gradient-memory.data.json');

    const legacyConfig = {
      dialog_writer: {
        trigger_keywords: {
          fact: ['是', '在'],
          event: [],
          confirm: [],
        },
        exclude_keywords: {
          greeting: [],
          emotion: [],
          trivial: [],
        },
        duplicate_window_ms: 86400000,
      },
    };

    await fs.writeFile(configPath, JSON.stringify(legacyConfig), 'utf-8');

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    await store.loadConfig();

    const fact = store.getConfig().dialog_writer.trigger_keywords.fact;
    assert.deepEqual(fact, [], '全部单字被移除后应为空数组，不回退默认值');
    console.log('✅ 配置迁移测试2通过：全部单字被移除后保留空数组，不回退默认');
  });
}

// 测试3：新配置不含单字时，不输出清理 warn，配置不变
async function testModernConfigNoWarn(): Promise<void> {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'gradient-memory.config.json');
    const dataPath = path.join(dir, 'gradient-memory.data.json');

    const modernConfig = {
      dialog_writer: {
        trigger_keywords: {
          fact: ['我是', '我叫'],
          event: ['明天', '下周'],
          confirm: ['没错'],
        },
      },
    };

    await fs.writeFile(configPath, JSON.stringify(modernConfig), 'utf-8');

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    const originalWarn = console.warn;
    const warnLines: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };

    try {
      await store.loadConfig();
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(
      warnLines.some((l) => l.includes('已从旧配置中移除单字触发词')),
      false,
      '新配置不含单字时不应输出清理 warn'
    );
    assert.deepEqual(store.getConfig().dialog_writer.trigger_keywords.fact, ['我是', '我叫']);
    console.log('✅ 配置迁移测试3通过：新配置无误报，配置不变');
  });
}

// 测试4：旧配置含单字触发词 + enable_auto_trigger=false → 迁移为 true + warn
async function testLegacyConfigMigratesAutoTrigger(): Promise<void> {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'gradient-memory.config.json');
    const dataPath = path.join(dir, 'gradient-memory.data.json');

    const legacyConfig = {
      dialog_writer: {
        trigger_keywords: {
          fact: ['是', '在', '我是'],
          event: ['明天'],
          confirm: ['没错'],
        },
        exclude_keywords: { greeting: [], emotion: [], trivial: [] },
        duplicate_window_ms: 86400000,
      },
      migration: {
        enable_auto_trigger: false,
      },
    };

    await fs.writeFile(configPath, JSON.stringify(legacyConfig), 'utf-8');

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    const originalWarn = console.warn;
    const warnLines: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };

    try {
      await store.loadConfig();
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(
      store.getConfig().migration.enable_auto_trigger,
      true,
      '旧配置（含旧单字触发词）的 enable_auto_trigger=false 应被迁为 true'
    );
    assert.ok(
      warnLines.some((l) => l.includes('旧配置迁移: migration.enable_auto_trigger false → true')),
      '应输出旧配置迁移 warn'
    );

    console.log('✅ 配置迁移测试4通过：旧配置 enable_auto_trigger=false 迁为 true');
  });
}

// 测试5：旧配置含单字触发词，但 migration.enable_auto_trigger 缺失（走默认 true）→ 不输出迁移 warn
async function testLegacyConfigNoMigrationWhenDefaultTrue(): Promise<void> {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'gradient-memory.config.json');
    const dataPath = path.join(dir, 'gradient-memory.data.json');

    const legacyConfig = {
      dialog_writer: {
        trigger_keywords: {
          fact: ['是', '在', '我是'],
          event: [],
          confirm: [],
        },
        exclude_keywords: { greeting: [], emotion: [], trivial: [] },
        duplicate_window_ms: 86400000,
      },
    };

    await fs.writeFile(configPath, JSON.stringify(legacyConfig), 'utf-8');

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    const originalWarn = console.warn;
    const warnLines: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };

    try {
      await store.loadConfig();
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(
      store.getConfig().migration.enable_auto_trigger,
      true,
      'enable_auto_trigger 缺失时走默认 true'
    );
    assert.equal(
      warnLines.some((l) => l.includes('旧配置迁移: migration.enable_auto_trigger')),
      false,
      '默认已为 true 时不应输出迁移 warn'
    );

    console.log('✅ 配置迁移测试5通过：enable_auto_trigger 缺失走默认 true，不输出迁移 warn');
  });
}

// 测试6：新配置（无单字触发词）+ enable_auto_trigger=false → 保留 false（视为用户显式关闭）
async function testModernConfigExplicitFalsePreserved(): Promise<void> {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'gradient-memory.config.json');
    const dataPath = path.join(dir, 'gradient-memory.data.json');

    const modernConfig = {
      dialog_writer: {
        trigger_keywords: {
          fact: ['我是', '我叫'],
          event: ['明天'],
          confirm: ['没错'],
        },
        exclude_keywords: { greeting: [], emotion: [], trivial: [] },
        duplicate_window_ms: 86400000,
      },
      migration: {
        enable_auto_trigger: false,
      },
    };

    await fs.writeFile(configPath, JSON.stringify(modernConfig), 'utf-8');

    const store = new GradientMemoryStore();
    store.setFilePaths(configPath, dataPath);

    const originalWarn = console.warn;
    const warnLines: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };

    try {
      await store.loadConfig();
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(
      store.getConfig().migration.enable_auto_trigger,
      false,
      '新配置（无旧单字触发词）的 enable_auto_trigger=false 应保留，视为用户显式关闭'
    );
    assert.equal(
      warnLines.some((l) => l.includes('旧配置迁移: migration.enable_auto_trigger')),
      false,
      '新配置不应输出旧配置迁移 warn'
    );

    console.log('✅ 配置迁移测试6通过：新配置显式 false 被保留（用户显式关闭生效）');
  });
}

async function runConfigMigrationTests(): Promise<void> {
  await testLegacySingleCharTriggerKeywordsRemoved();
  await testAllSingleCharBecomesEmptyArray();
  await testModernConfigNoWarn();
  await testLegacyConfigMigratesAutoTrigger();
  await testLegacyConfigNoMigrationWhenDefaultTrue();
  await testModernConfigExplicitFalsePreserved();
  console.log('\n🎉 旧配置触发词迁移测试全部通过（6项）');
}

runConfigMigrationTests().catch((err) => {
  console.error(err);
  throw err;
});
