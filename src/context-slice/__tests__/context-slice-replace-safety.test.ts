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

function buildAssistantMsg(text: string, id: string) {
  return { role: 'assistant', id, content: [{ type: 'text', text }] };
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

// 测试1：纯对话场景 replace 生效，当前 user 消息不重复，system-reminder 保留
async function testReplacePlainDialogNoDuplicate(): Promise<void> {
  const store = new ContextSliceStore({ time_gap_threshold_ms: 1000 });
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  const t = Date.now();
  // 历史两条（同话题、未超时）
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

  const sysReminder = buildSystemReminder('ctx');
  const lastUser = buildUserMsg('项目A现在进度如何？', 'u1');
  const decision = {
    kind: 'enter',
    messages: [sysReminder, lastUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_1', [lastUser]), next);

  assert.equal(handle.last_replaced, true, '纯对话场景应触发 replace');
  assert.ok(
    newDecision.messages.some((m: any) => JSON.stringify(m.content).includes('system-reminder')),
    'system-reminder 应保留'
  );

  // 当前 user 消息以原对象保留且只出现一次
  const u1Count = newDecision.messages.filter((m: any) => m.id === 'u1').length;
  assert.equal(u1Count, 1, '当前 user 消息不应重复');

  // 历史对话被窗口消息替换（窗口含刚才 record 的 2 条 + 当前 u1，去重后保留 2 条历史）
  const dialogMessages = newDecision.messages.filter(
    (m: any) => m.role === 'user' || m.role === 'assistant'
  );
  assert.ok(dialogMessages.length >= 2, '替换后应含历史 + 当前 user 消息');
  assert.ok(
    JSON.stringify(newDecision.messages).includes('项目A原定下周五交付'),
    '历史对话应由窗口提供'
  );

  console.log('✅ 安全替换测试1通过：纯对话场景 replace 生效，不重复当前 user 消息');
}

// 测试2：tool 链存在时跳过 replace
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

  assert.equal(handle.last_replaced, false, 'tool 链存在时应跳过 replace');
  assert.equal(newDecision, decision, '应返回原 decision（不修改）');
  console.log('✅ 安全替换测试2通过：tool 链存在时跳过 replace，返回原 decision');
}

// 测试3：仅 tool 角色消息也跳过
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
  console.log('✅ 安全替换测试3通过：存在 role=tool 消息时跳过 replace');
}

// 测试4：enable_replace=false 时不替换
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

// 测试5：单条对话（窗口去重后仅剩当前 user）跳过 replace
async function testReplaceSkippedOnSingleMessageWindow(): Promise<void> {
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

  assert.equal(handle.last_replaced, false, '单条对话窗口去重后为空，替换无意义，应跳过');
  assert.equal(newDecision, decision);
  console.log('✅ 安全替换测试5通过：单条对话时跳过 replace，避免无意义替换');
}

async function runReplaceSafetyTests(): Promise<void> {
  await testReplacePlainDialogNoDuplicate();
  await testReplaceSkippedOnToolChain();
  await testReplaceSkippedWhenOnlyToolRole();
  await testNoReplaceWhenDisabled();
  await testReplaceSkippedOnSingleMessageWindow();
  console.log('\n🎉 上下文切片安全替换测试全部通过（5项）');
}

runReplaceSafetyTests().catch((err) => {
  console.error(err);
  throw err;
});
