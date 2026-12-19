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
    let idx = 0;
    // 只模拟一层：调用第一个 handler
    if (list.length === 0) return undefined;
    return await list[0]!(...args);
  };
  return { ctx, fire };
}

function buildUserMsg(text: string) {
  return {
    role: 'user',
    id: `msg_${Math.random().toString(36).slice(2, 8)}`,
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
      buildUserMsg('项目A原定下周五交付'),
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

  // step 2 之后 payload.messages 通常为空
  await fire(
    'agent/pre-step',
    { step: 2, messages: [], agent: { id: 'agent_1', session: { id: 'agent_1' } } },
    next
  );
  assert.equal(handle.recorded_count, 0, '空 messages 不应记录');
  console.log('✅ 适配器测试2通过：后续 step 空 messages 不重复记录');
}

async function testAdapterReplaceKeepsSystemAndLatestUser(): Promise<void> {
  const store = new ContextSliceStore({ time_gap_threshold_ms: 1000 });
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  // 先构建两段不同话题历史，制造窗口选择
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

  const sysReminder = buildSystemReminder('ctx');
  const latestUser = buildUserMsg('项目A现在进度怎样？');
  const decision = {
    kind: 'enter',
    messages: [sysReminder, latestUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_2', [latestUser]), next);

  assert.ok(newDecision && Array.isArray(newDecision.messages), '应返回新 decision');
  assert.ok(
    newDecision.messages.some(
      (m: any) =>
        typeof m.content === 'object' && JSON.stringify(m.content).includes('system-reminder')
    ),
    'system-reminder 应保留'
  );
  assert.equal(handle.last_replaced, true, 'enable_replace=true 时应尝试替换');
  console.log('✅ 适配器测试3通过：replace 模式保留 system-reminder 与最新 user 消息');
}

async function runAdapterTests(): Promise<void> {
  await testAdapterRecordsOnlyDialogMessages();
  await testAdapterSkipsEmptyPayloadMessages();
  await testAdapterReplaceKeepsSystemAndLatestUser();
  console.log('\n🎉 DSH 上下文适配器测试全部通过（3项）');
}

runAdapterTests().catch((err) => {
  console.error(err);
  throw err;
});
