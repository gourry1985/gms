import assert from 'node:assert/strict';
import { ContextSliceStore } from '../context-slice.store.js';
import { ContextSliceService } from '../context-slice.service.js';
import { attachContextSliceToDsh } from '../context-slice.dsh-adapter.js';
import { GradientMemoryStore } from '../../permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from '../../permanent-memory/service/gradient-memory.service.js';
import { PermanentMemoryStore } from '../../permanent-memory/store/permanent-memory.store.js';
import { PermanentMemoryService } from '../../permanent-memory/service/permanent-memory.service.js';
import { MemorySchedulerService } from '../../permanent-memory/service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../../permanent-memory/service/confidence-adapter.service.js';
import { DialogWriterService } from '../../permanent-memory/service/dialog-writer.service.js';
import { DialogRetrieverService } from '../../permanent-memory/service/dialog-retriever.service.js';
import { AutoMemoryService } from '../../auto-memory/service/auto-memory.service.js';
import { DEFAULT_AUTO_MEMORY_CONFIG } from '../../auto-memory/config/auto-memory.default.js';

function buildFakeCtx() {
  const handlers: Record<string, Function[]> = {};
  const ctx = {
    on(event: string, handler: Function) {
      handlers[event] = handlers[event] || [];
      handlers[event]!.push(handler);
    },
  };
  const fire = async (event: string, ...args: any[]) => {
    const list = handlers[event] ?? [];
    if (list.length === 0) return undefined;
    return await list[0]!(...args);
  };
  return { ctx, fire };
}

function buildUserMsg(text: string, id: string) {
  return { role: 'user', id, content: [{ type: 'text', text }] };
}

function buildPayload(sessionId: string, messages: any[]) {
  return {
    step: 1,
    messages,
    agent: { id: sessionId, session: { id: sessionId } },
  };
}

function buildAutoMemory() {
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);
  const autoMemory = new AutoMemoryService({
    gradientService: gService,
    dialogWriter: writer,
    dialogRetriever: retriever,
    config: { ...DEFAULT_AUTO_MEMORY_CONFIG },
    logger: () => {},
    onWriteSuccess: () => {},
  });
  return { gStore, gService, autoMemory };
}

async function testInjectMemoryContextBeforeCurrentUser(): Promise<void> {
  const { gService, autoMemory } = buildAutoMemory();
  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });

  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: false,
    debug: false,
    auto_memory: autoMemory,
  });

  const lastUser = buildUserMsg('项目A什么时候交付', 'u1');
  const decision = { kind: 'enter', messages: [lastUser] };
  const newDecision = await fire(
    'agent/pre-step',
    buildPayload('agent_1', [lastUser]),
    async () => decision
  );

  assert.ok(newDecision && Array.isArray(newDecision.messages));
  const injected = newDecision.messages.find((m: any) => {
    const text = JSON.stringify(m?.content);
    return text.includes('<memory-context>');
  });
  assert.ok(injected, '应注入 memory-context 消息');
  assert.ok(JSON.stringify(injected!.content).includes('项目A'));
  // DSH 要求每条 decision.messages 带 source（读取 message.source.kind），缺省会让
  // dsh-tool-skill 的 catalogMessage 抛 "Cannot read properties of undefined (reading 'kind')"
  assert.ok(
    injected!.source &&
      typeof injected!.source.kind === 'string' &&
      injected!.source.kind.length > 0,
    '注入消息必须带非空 source.kind（DSH 结构要求）'
  );
  assert.notEqual(injected!.source.kind, 'user', '注入消息不应冒充真实用户消息 source.kind=user');

  const injectedIdx = newDecision.messages.indexOf(injected);
  const userIdx = newDecision.messages.findIndex((m: any) => m.id === 'u1');
  assert.ok(injectedIdx >= 0 && userIdx > injectedIdx, '注入消息应在当前 user 消息之前');
  console.log(
    '✅ 自动记忆接入测试1通过：命中时在当前 user 之前注入 memory-context（带合法 source）'
  );
}

async function testNoHitNoInject(): Promise<void> {
  const { autoMemory } = buildAutoMemory();
  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: false,
    debug: false,
    auto_memory: autoMemory,
  });

  const lastUser = buildUserMsg('完全不存在的查询XYZ', 'u2');
  const decision = { kind: 'enter', messages: [lastUser] };
  const newDecision = await fire(
    'agent/pre-step',
    buildPayload('agent_2', [lastUser]),
    async () => decision
  );

  assert.equal(
    newDecision.messages.some((m: any) => JSON.stringify(m?.content).includes('<memory-context>')),
    false,
    '无命中不注入'
  );
  console.log('✅ 自动记忆接入测试2通过：无命中不注入');
}

async function testAutoWriteOnUserMessage(): Promise<void> {
  const { gService, autoMemory } = buildAutoMemory();
  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: false,
    debug: false,
    auto_memory: autoMemory,
  });

  const before = gService.getUsage().total_count;
  const lastUser = buildUserMsg('我是产品经理，住在上海', 'u3');
  const decision = { kind: 'enter', messages: [lastUser] };
  await fire('agent/pre-step', buildPayload('agent_3', [lastUser]), async () => decision);

  assert.equal(gService.getUsage().total_count, before + 1, '触发词命中应自动写入');
  console.log('✅ 自动记忆接入测试3通过：user 消息触发自动写入');
}

async function testInjectedMessageSkippedBySliceAndWrite(): Promise<void> {
  const { gService, autoMemory } = buildAutoMemory();
  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  const handle = attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: false,
    debug: false,
    auto_memory: autoMemory,
  });

  const injectedMsg = {
    role: 'user',
    id: 'gms_mem_test',
    content: [
      {
        type: 'text',
        text: '<system-reminder>\n<memory-context>\n我是注入内容\n</memory-context>\n</system-reminder>',
      },
    ],
  };
  const beforeCount = gService.getUsage().total_count;
  const decision = { kind: 'enter', messages: [] };
  await fire('agent/pre-step', buildPayload('agent_4', [injectedMsg]), async () => decision);

  assert.equal(handle.recorded_count, 0, '注入消息不应进入切片记录');
  assert.equal(gService.getUsage().total_count, beforeCount, '注入消息不应触发自动写入');
  console.log('✅ 自动记忆接入测试4通过：注入消息被护栏跳过，不重复记录/写入');
}

async function testInjectStillWorksWithToolChain(): Promise<void> {
  const { gService, autoMemory } = buildAutoMemory();
  gService.addMemory({
    content: '项目A原定下周五交付',
    role: 'user',
    entity_tags: ['项目A'],
  });

  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: true,
    debug: false,
    auto_memory: autoMemory,
  });

  const lastUser = buildUserMsg('项目A什么时候交付', 'u5');
  const toolResult = {
    role: 'tool',
    id: 'tool_1',
    content: [{ type: 'text', text: 'tool result' }],
    tool_call_id: 'tc_1',
  };
  const decision = { kind: 'enter', messages: [lastUser, toolResult] };
  const newDecision = await fire(
    'agent/pre-step',
    buildPayload('agent_5', [lastUser]),
    async () => decision
  );

  assert.ok(
    newDecision.messages.some((m: any) => JSON.stringify(m?.content).includes('<memory-context>')),
    '存在 tool 链时自动注入仍应生效'
  );
  console.log('✅ 自动记忆接入测试5通过：存在 tool 链时注入仍生效');
}

async function testNoAutoMemoryNoInject(): Promise<void> {
  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: false,
    debug: false,
  });

  const lastUser = buildUserMsg('项目A什么时候交付', 'u6');
  const decision = { kind: 'enter', messages: [lastUser] };
  const newDecision = await fire(
    'agent/pre-step',
    buildPayload('agent_6', [lastUser]),
    async () => decision
  );
  assert.equal(
    newDecision.messages.some((m: any) => JSON.stringify(m?.content).includes('<memory-context>')),
    false,
    '未传 auto_memory 时不注入'
  );
  console.log('✅ 自动记忆接入测试6通过：未传 auto_memory 时不注入');
}

// 测试7：回归 —— 模拟 DSH 下游读取 decision.messages 的 message.source.kind（catalogMessage / agent-loop）
// 修复前注入消息没有 source，会导致 "Cannot read properties of undefined (reading 'kind')"
async function testInjectedMessageHasSourceForDshConsumers(): Promise<void> {
  const { gService, autoMemory } = buildAutoMemory();
  gService.addMemory({ content: '项目A原定下周五交付', role: 'user', entity_tags: ['项目A'] });
  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: false,
    debug: false,
    auto_memory: autoMemory,
  });
  const lastUser = buildUserMsg('项目A什么时候交付', 'u7');
  // 真实 DSH 消息都带 source；这里给用户消息也带上，只有注入消息是我们关心的
  (lastUser as any).source = { kind: 'user' };
  const decision = { kind: 'enter', messages: [lastUser as any] };
  const newDecision = await fire(
    'agent/pre-step',
    buildPayload('agent_7', [lastUser]),
    async () => decision
  );
  // 模拟 DSH tool-skill.catalogMessage：对每条消息读 message.source.kind
  for (const message of newDecision.messages) {
    assert.doesNotThrow(() => {
      const _kind = (message as any).source.kind;
      void _kind;
    }, '每条注入后的消息都必须能被 DSH 读取 source.kind 而不抛错');
  }
  const injected = newDecision.messages.find((m: any) =>
    JSON.stringify(m?.content).includes('<memory-context>')
  );
  assert.ok(injected, '应有注入消息');
  assert.equal(
    injected!.source.kind,
    'gms-memory-context',
    '注入消息 source.kind 应为 GMS 专属非 user 值'
  );
  console.log('✅ 自动记忆接入测试7通过：注入消息带 source.kind，DSH 下游读取不抛错');
}

// Q7（v0.8.1）：可信来源标记 —— 带 source.kind='gms-memory-context' 的消息即使文本不以 system-reminder 开头也应被跳过
async function testSourceKindTrustedSkip(): Promise<void> {
  const { gService, autoMemory } = buildAutoMemory();
  const { ctx, fire } = buildFakeCtx();
  const sliceService = new ContextSliceService(new ContextSliceStore());
  const handle = attachContextSliceToDsh(ctx, sliceService, {
    enable_replace: false,
    debug: false,
    auto_memory: autoMemory,
  });
  const msgWithSource = {
    role: 'user',
    id: 'gms_src_test',
    content: [{ type: 'text', text: '普通文本但带有可信 GMS 来源标记' }],
    source: { kind: 'gms-memory-context' },
  };
  const beforeCount = gService.getUsage().total_count;
  const decision = { kind: 'enter', messages: [] };
  await fire('agent/pre-step', buildPayload('agent_8', [msgWithSource]), async () => decision);
  assert.equal(handle.recorded_count, 0, '带 gms-memory-context 来源标记的消息不应进入切片记录');
  assert.equal(gService.getUsage().total_count, beforeCount, '也不应触发自动写入');
  console.log('✅ 自动记忆接入测试8通过：source.kind=gms-memory-context 的可信来源消息被跳过');
}

async function runAutoMemoryAdapterTests(): Promise<void> {
  await testInjectMemoryContextBeforeCurrentUser();
  await testNoHitNoInject();
  await testAutoWriteOnUserMessage();
  await testInjectedMessageSkippedBySliceAndWrite();
  await testInjectStillWorksWithToolChain();
  await testNoAutoMemoryNoInject();
  await testInjectedMessageHasSourceForDshConsumers();
  await testSourceKindTrustedSkip();
  console.log('\n🎉 DSH 自动记忆接入测试全部通过（8项）');
}

runAutoMemoryAdapterTests().catch((err) => {
  console.error(err);
  throw err;
});
