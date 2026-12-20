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
  return { role: 'user', id, content: [{ type: 'text', text }] };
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
    agent: { id: sessionId, session: { id: sessionId } },
  };
}

async function testTruncateOversizedDialogKeepsLatestAndNoDuplicate(): Promise<void> {
  const store = new ContextSliceStore({ time_gap_threshold_ms: 1000 });
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  const t = Date.now();
  service.recordMessage('agent_agent_1', {
    role: 'user',
    content: '项目A原定下周五交付',
    timestamp: t,
  });
  service.recordMessage('agent_agent_1', {
    role: 'assistant',
    content: '收到，项目A下周五交付',
    timestamp: t + 1000,
  });

  const longHistory = buildUserMsg('旧历史'.repeat(500), 'hist_old');
  const sysReminder = buildSystemReminder('ctx');
  const lastUser = buildUserMsg('项目A现在进度如何？', 'u1');
  const decision = {
    kind: 'enter',
    messages: [sysReminder, longHistory, lastUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_1', [lastUser]), next);

  assert.equal(handle.last_replaced, true, '对话总字符超窗口预算时应触发安全截断');
  assert.ok(
    newDecision.messages.some((m: any) => JSON.stringify(m.content).includes('system-reminder')),
    'system-reminder 应保留'
  );
  const u1Count = newDecision.messages.filter((m: any) => m.id === 'u1').length;
  assert.equal(u1Count, 1, '当前 user 消息不应重复');
  assert.equal(
    newDecision.messages.some((m: any) => m.id === 'hist_old'),
    false,
    '超预算的旧历史对话应被截掉'
  );
  console.log('✅ 安全替换测试1通过：超预算时安全截断，保留当前 user 且不重复');
}

async function testReplaceSkippedOnToolChain(): Promise<void> {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  const lastUser = buildUserMsg('继续', 'u2');
  const assistantWithTool = {
    role: 'assistant',
    id: 'asst_tool_1',
    content: [{ type: 'text', text: '' }],
    tool_calls: [{ id: 'tc_1', name: 'search', arguments: '{}' }],
  };
  const toolResult = {
    role: 'tool',
    id: 'tool_1',
    content: [{ type: 'text', text: 'search result' }],
    tool_call_id: 'tc_1',
  };
  const decision = {
    kind: 'enter',
    messages: [lastUser, assistantWithTool, toolResult],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_2', [lastUser]), next);

  assert.equal(handle.last_replaced, false, 'tool 链存在时应跳过截断');
  assert.equal(newDecision, decision, '应返回原 decision（不修改）');
  console.log('✅ 安全替换测试2通过：tool 链存在时跳过，返回原 decision');
}

async function testReplaceSkippedWhenOnlyToolRole(): Promise<void> {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  const lastUser = buildUserMsg('继续', 'u3');
  const toolResult = {
    role: 'tool',
    id: 'tool_3',
    content: [{ type: 'text', text: 'result' }],
    tool_call_id: 'tc_3',
  };
  const decision = {
    kind: 'enter',
    messages: [lastUser, toolResult],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_3', [lastUser]), next);

  assert.equal(handle.last_replaced, false, '存在 tool 消息时应跳过');
  assert.equal(newDecision, decision);
  console.log('✅ 安全替换测试3通过：存在 role=tool 消息时跳过');
}

async function testNoReplaceWhenDisabled(): Promise<void> {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: false });

  const t = Date.now();
  service.recordMessage('agent_agent_4', {
    role: 'user',
    content: '项目A原定下周五交付',
    timestamp: t,
  });

  const lastUser = buildUserMsg('项目A进度？', 'u4');
  const decision = {
    kind: 'enter',
    messages: [lastUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_4', [lastUser]), next);

  assert.equal(handle.last_replaced, false, '关闭时不替换');
  assert.equal(newDecision, decision, '原 decision 保持不变');
  console.log('✅ 安全替换测试4通过：enable_replace=false 时不替换');
}

async function testSafeSkipWhenWithinBudget(): Promise<void> {
  const store = new ContextSliceStore();
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  const lastUser = buildUserMsg('第一条消息', 'u5');
  const decision = {
    kind: 'enter',
    messages: [lastUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_5', [lastUser]), next);

  assert.equal(handle.last_replaced, false, '未超预算时安全跳过');
  assert.equal(newDecision, decision);
  console.log('✅ 安全替换测试5通过：未超预算时安全跳过，不修改 decision');
}

async function runReplaceSafetyTests(): Promise<void> {
  await testTruncateOversizedDialogKeepsLatestAndNoDuplicate();
  await testReplaceSkippedOnToolChain();
  await testReplaceSkippedWhenOnlyToolRole();
  await testNoReplaceWhenDisabled();
  await testSafeSkipWhenWithinBudget();
  console.log('\n🎉 上下文切片安全截断测试全部通过（5项）');
}

runReplaceSafetyTests().catch((err) => {
  console.error(err);
  throw err;
});
