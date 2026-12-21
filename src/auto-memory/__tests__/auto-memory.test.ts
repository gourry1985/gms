import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../../permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from '../../permanent-memory/service/gradient-memory.service.js';
import { PermanentMemoryStore } from '../../permanent-memory/store/permanent-memory.store.js';
import { PermanentMemoryService } from '../../permanent-memory/service/permanent-memory.service.js';
import { MemorySchedulerService } from '../../permanent-memory/service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../../permanent-memory/service/confidence-adapter.service.js';
import { DialogWriterService } from '../../permanent-memory/service/dialog-writer.service.js';
import { DialogRetrieverService } from '../../permanent-memory/service/dialog-retriever.service.js';
import { AutoMemoryService, wrapMemoryContext } from '../service/auto-memory.service.js';
import { DEFAULT_AUTO_MEMORY_CONFIG } from '../config/auto-memory.default.js';
import { resolveAutoMemoryConfig } from '../config/auto-memory.env.js';
import type { AutoMemoryConfig } from '../types/auto-memory.types.js';

function buildEnv(customConfig?: Partial<AutoMemoryConfig>) {
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);

  const config: AutoMemoryConfig = { ...DEFAULT_AUTO_MEMORY_CONFIG, ...customConfig };
  const logs: string[] = [];
  let writeSuccessCount = 0;

  const service = new AutoMemoryService({
    gradientService: gService,
    dialogWriter: writer,
    dialogRetriever: retriever,
    config,
    logger: (msg) => logs.push(msg),
    onWriteSuccess: () => {
      writeSuccessCount++;
    },
  });

  return {
    service,
    gService,
    writer,
    retriever,
    getLogs: () => logs,
    getWriteSuccessCount: () => writeSuccessCount,
  };
}

function testWrapFormat(): void {
  const wrapped = wrapMemoryContext('【记忆参考】\n测试内容');
  assert.ok(wrapped.startsWith('<system-reminder>'));
  assert.ok(wrapped.endsWith('</system-reminder>'));
  assert.ok(wrapped.includes('<memory-context>'));
  assert.ok(wrapped.includes('测试内容'));
  assert.equal(wrapMemoryContext('   '), '', '空内容返回空字符串');
  console.log('✅ 自动记忆测试1通过：wrap 格式正确，空内容返回空');
}

function testRetrieveHitAndInject(): void {
  const { service, gService } = buildEnv();
  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });

  const res = service.processUserMessage({
    session_id: 's1',
    content: '项目A什么时候交付',
  });

  assert.equal(res.retrieve.hit, true, '应命中历史记忆并准备注入');
  assert.ok(res.retrieve.total >= 1);
  assert.ok(res.retrieve.inject_text.includes('<system-reminder>'));
  assert.ok(res.retrieve.inject_text.includes('<memory-context>'));
  assert.ok(res.retrieve.inject_text.includes('项目A'));
  assert.ok(res.log_lines.some((l) => l.startsWith('[gms][auto-memory] retrieve:')));
  console.log('✅ 自动记忆测试2通过：命中历史记忆生成注入文本，格式正确');
}

function testRetrieveNoHitNoInject(): void {
  const { service } = buildEnv();
  const res = service.processUserMessage({
    session_id: 's1',
    content: '完全不存在的查询XYZ',
  });
  assert.equal(res.retrieve.hit, false);
  assert.equal(res.retrieve.total, 0);
  assert.equal(res.retrieve.skipped_reason, 'no_hit');
  assert.equal(res.retrieve.inject_text, '');
  console.log('✅ 自动记忆测试3通过：无命中不注入');
}

function testWriteTriggeredAndCallback(): void {
  const { service, gService, getWriteSuccessCount } = buildEnv();
  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content: '我是产品经理，住在上海',
  });
  assert.equal(res.write.written, true, '含「我是」应触发写入');
  assert.ok(res.write.memory_id);
  assert.equal(gService.getUsage().total_count, before + 1);
  assert.equal(getWriteSuccessCount(), 1, '写入成功应触发 onWriteSuccess');
  assert.ok(res.log_lines.some((l) => l.startsWith('[gms][auto-memory] write ok:')));
  console.log('✅ 自动记忆测试4通过：触发词命中自动写入并回调');
}

function testWriteFiltered(): void {
  const { service, gService, getWriteSuccessCount } = buildEnv();
  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content: '今天天气不错',
  });
  assert.equal(res.write.written, false);
  assert.equal(res.write.reason, 'filtered');
  assert.equal(gService.getUsage().total_count, before);
  assert.equal(getWriteSuccessCount(), 0);
  console.log('✅ 自动记忆测试5通过：未命中触发词不写入');
}

function testRetrieveBeforeWriteNoSelfHit(): void {
  const { service } = buildEnv();
  const res = service.processUserMessage({
    session_id: 's1',
    content: '我叫张三',
  });
  assert.equal(res.write.written, true, '「我叫」应触发写入');
  assert.equal(res.retrieve.hit, false, '写入前检索不应命中刚写入的内容');
  assert.equal(res.retrieve.total, 0);
  console.log('✅ 自动记忆测试6通过：先检索后写入，当前消息不会自己命中自己');
}

function testDisabledAll(): void {
  const { service, gService } = buildEnv({ enabled: false });
  gService.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });
  const before = gService.getUsage().total_count;
  const res = service.processUserMessage({
    session_id: 's1',
    content: '我是产品经理，项目A什么时候交付',
  });
  assert.equal(res.write.written, false);
  assert.equal(res.write.reason, 'disabled');
  assert.equal(res.retrieve.hit, false);
  assert.equal(res.retrieve.skipped_reason, 'disabled');
  assert.equal(gService.getUsage().total_count, before);
  console.log('✅ 自动记忆测试7通过：总开关关闭时写入与检索都不执行');
}

function testSubSwitches(): void {
  const { service, gService } = buildEnv({ write_enabled: false, retrieve_enabled: true });
  gService.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });
  const res = service.processUserMessage({
    session_id: 's1',
    content: '我是产品经理，项目A什么时候交付',
  });
  assert.equal(res.write.written, false);
  assert.equal(res.write.reason, 'disabled');
  assert.equal(res.retrieve.hit, true, '仅关闭写入时检索仍生效');
  console.log('✅ 自动记忆测试8通过：write_enabled=false 时只检索不写入');
}

function testInjectTooLong(): void {
  const { service, gService } = buildEnv({ max_inject_chars: 50 });
  gService.addMemory({
    content: '项目A的详细内容'.repeat(20),
    role: 'user',
    entity_tags: ['项目A'],
  });
  const res = service.processUserMessage({
    session_id: 's1',
    content: '项目A是什么',
  });
  assert.equal(res.retrieve.hit, false);
  assert.equal(res.retrieve.skipped_reason, 'too_long');
  assert.equal(res.retrieve.inject_text, '');
  console.log('✅ 自动记忆测试9通过：注入文本超上限时跳过');
}

function testGuardSystemReminder(): void {
  const { service } = buildEnv();
  const res = service.processUserMessage({
    session_id: 's1',
    content: '<system-reminder>injected stuff</system-reminder>',
  });
  assert.equal(res.write.written, false);
  assert.equal(res.write.reason, 'guard');
  assert.equal(res.retrieve.hit, false);
  assert.equal(res.retrieve.skipped_reason, 'guard');
  console.log('✅ 自动记忆测试10通过：system-reminder 内容被护栏跳过');
}

function testEnvResolver(): void {
  const r1 = resolveAutoMemoryConfig({});
  assert.equal(r1.config.enabled, true);
  assert.equal(r1.config.write_enabled, true);
  assert.equal(r1.config.retrieve_enabled, true);
  assert.equal(r1.source, 'default');

  const r2 = resolveAutoMemoryConfig({ GMS_AUTO_MEMORY: '0' });
  assert.equal(r2.config.enabled, false);
  assert.equal(r2.config.write_enabled, false);
  assert.equal(r2.config.retrieve_enabled, false);

  const r3 = resolveAutoMemoryConfig({ GMS_AUTO_MEMORY_WRITE: 'off' });
  assert.equal(r3.config.enabled, true);
  assert.equal(r3.config.write_enabled, false);
  assert.equal(r3.config.retrieve_enabled, true);

  const r4 = resolveAutoMemoryConfig({ GMS_AUTO_MEMORY_RETRIEVE: 'false' });
  assert.equal(r4.config.retrieve_enabled, false);

  const r5 = resolveAutoMemoryConfig({ GMS_AUTO_MEMORY_MAX_INJECT_CHARS: '1500' });
  assert.equal(r5.config.max_inject_chars, 1500);
  console.log('✅ 自动记忆测试11通过：环境变量解析正确');
}

function testFactKeywordsNoSingleChars(): void {
  const env = buildEnv();
  const cfg = env.gService.getConfig().dialog_writer.trigger_keywords.fact;
  assert.equal(cfg.includes('是'), false, 'fact 触发词不应包含单字「是」');
  assert.equal(cfg.includes('在'), false, 'fact 触发词不应包含单字「在」');
  assert.ok(cfg.includes('我是') && cfg.includes('我在'));
  console.log('✅ 自动记忆测试12通过：fact 触发词已去掉单字，保留短语');
}

function runAutoMemoryTests(): void {
  testWrapFormat();
  testRetrieveHitAndInject();
  testRetrieveNoHitNoInject();
  testWriteTriggeredAndCallback();
  testWriteFiltered();
  testRetrieveBeforeWriteNoSelfHit();
  testDisabledAll();
  testSubSwitches();
  testInjectTooLong();
  testGuardSystemReminder();
  testEnvResolver();
  testFactKeywordsNoSingleChars();
  console.log('\n🎉 自动记忆服务测试全部通过（12项）');
}

runAutoMemoryTests();
