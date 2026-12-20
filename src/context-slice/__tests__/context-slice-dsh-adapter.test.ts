import assert from 'node:assert/strict';
import { ContextSliceStore } from '../context-slice.store.js';
import { ContextSliceService } from '../context-slice.service.js';
import { attachContextSliceToDsh } from '../context-slice.dsh-adapter.js';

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
  return {
    role: 'user',
    id,
    content: [{ type: 'text', text }],
  };
}

function buildSystemReminder(text: string) {
  return {
    role: 'user',
    id: `sys_${Math.random().toString(36).slice(2, 8)}`,
    content: [{ type: 'text', text: `<system-reminder>\n${text}` }],
  };
}

function buildPayload(sessionId: string, messages: any[]) {
  return {
    step: 1,
    messages,
    agent: {
      id: sessionId,
      session: { id: sessionId },
    },
  };
}

async function testAdapterRecordsOnlyDialogMessages(): Promise<void> {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: false });

  const decision = { kind: 'enter', messages: [] };
  const next = async () => decision;

  await fire(
    'agent/pre-step',
    buildPayload('agent_1', [
      buildSystemReminder('session header'),
      buildUserMsg('项目A原定下周五交付', 'u1'),
    ]),
    next
  );

  assert.equal(handle.recorded_count, 1, '只应记录 1 条真实对话消息，跳过 system-reminder');
  const active = store.getActiveSlice('agent_agent_1');
  assert.ok(active, '应创建活跃切片');
  assert.equal(active!.messages[0]!.content, '项目A原定下周五交付');
  assert.equal(handle.last_replaced, false, 'enable_replace=false 时不替换');
  console.log('✅ 适配器测试1通过：只记录对话消息，跳过 system-reminder，不替换');
}

async function testAdapterSkipsEmptyPayloadMessages(): Promise<void> {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service);

  const decision = { kind: 'enter', messages: [] };
  const next = async () => decision;

  await fire(
    'agent/pre-step',
    { step: 2, messages: [], agent: { id: 'agent_1', session: { id: 'agent_1' } } },
    next
  );
  assert.equal(handle.recorded_count, 0, '空 messages 不应记录');
  console.log('✅ 适配器测试2通过：后续 step 空 messages 不重复记录');
}

async function testAdapterReplaceTruncatesOversizedDialog(): Promise<void> {
  const store = new ContextSliceStore({ time_gap_threshold_ms: 1000 });
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  // 预置切片窗口历史（字符数很小，窗口预算会较小）
  const t = Date.now();
  service.recordMessage('agent_agent_2', {
    role: 'user',
    content: '项目A原定下周五交付',
    timestamp: t,
  });
  service.recordMessage('agent_agent_2', {
    role: 'user',
    content: '项目A负责人小王',
    timestamp: t + 1000,
  });

  // decision.messages 里塞一条超过窗口预算的长历史对话，触发截断
  const longHistory = buildUserMsg('历史内容'.repeat(500), 'hist_long');
  const sysReminder = buildSystemReminder('ctx');
  const latestUser = buildUserMsg('项目A现在进度怎样？', 'u2');
  const decision = {
    kind: 'enter',
    messages: [sysReminder, longHistory, latestUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_2', [latestUser]), next);

  assert.ok(newDecision && Array.isArray(newDecision.messages), '应返回 decision');
  assert.ok(
    newDecision.messages.some(
      (m: any) =>
        typeof m.content === 'object' && JSON.stringify(m.content).includes('system-reminder')
    ),
    'system-reminder 应保留'
  );
  assert.ok(
    newDecision.messages.some((m: any) => m.id === 'u2'),
    '最新 user 消息应保留'
  );
  assert.equal(
    newDecision.messages.some((m: any) => m.id === 'hist_long'),
    false,
    '超预算的长历史对话应被截掉'
  );
  assert.equal(handle.last_replaced, true, '超预算时应触发安全截断');
  console.log('✅ 适配器测试3通过：超窗口预算时安全截断，保留 system-reminder 与最新 user');
}

async function testAdapterSafeSkipWhenNoTruncationNeeded(): Promise<void> {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  const sysReminder = buildSystemReminder('ctx');
  const latestUser = buildUserMsg('项目A进度？', 'u3');
  const decision = {
    kind: 'enter',
    messages: [sysReminder, latestUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_3', [latestUser]), next);

  assert.equal(handle.last_replaced, false, '未超预算时应安全跳过，不改消息');
  assert.equal(newDecision.messages.length, 2);
  console.log('✅ 适配器测试4通过：未超预算时安全跳过，不修改 decision');
}

async function runAdapterTests(): Promise<void> {
  await testAdapterRecordsOnlyDialogMessages();
  await testAdapterSkipsEmptyPayloadMessages();
  await testAdapterReplaceTruncatesOversizedDialog();
  await testAdapterSafeSkipWhenNoTruncationNeeded();
  console.log('\n🎉 DSH 上下文适配器测试全部通过（4项）');
}

runAdapterTests().catch((err) => {
  console.error(err);
  throw err;
});
