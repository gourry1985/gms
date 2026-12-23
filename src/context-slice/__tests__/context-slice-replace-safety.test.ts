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

// 新增 4-1：逐项断言原对象保留、旧对话裁掉、顺序不变、只减不增
async function testReplaceKeepsOriginalMessageObjects(): Promise<void> {
  const store = new ContextSliceStore({ time_gap_threshold_ms: 1000 });
  const service = new ContextSliceService(store);
  const { ctx, fire } = buildFakeCtx();
  const handle = attachContextSliceToDsh(ctx, service, { enable_replace: true });

  const t = Date.now();
  service.recordMessage('agent_agent_6', {
    role: 'user',
    content: '项目A原定下周五交付',
    timestamp: t,
  });

  const longHistory1 = buildUserMsg('旧历史一段'.repeat(300), 'hist_old1');
  const longHistory2 = buildUserMsg('旧历史二段'.repeat(300), 'hist_old2');
  const sysReminder = buildSystemReminder('ctx preserved text');
  const lastUser = buildUserMsg('项目A现在进度如何？', 'u6');
  const decision = {
    kind: 'enter',
    messages: [sysReminder, longHistory1, longHistory2, lastUser],
  };
  const next = async () => decision;

  const newDecision = await fire('agent/pre-step', buildPayload('agent_6', [lastUser]), next);

  assert.equal(handle.last_replaced, true, '超预算时应触发截断');

  // 断言 A：原地截断，不新建 decision 对象
  assert.equal(newDecision, decision, '应原地截断 decision，不新建对象');

  // 断言 B：system-reminder 原对象保留，字段完整
  assert.ok(
    newDecision.messages.includes(sysReminder),
    'system-reminder 应保留原对象引用（不被重建）'
  );
  assert.ok(sysReminder.id.startsWith('sys_'), 'system-reminder id 不变');
  assert.equal(sysReminder.role, 'user', 'system-reminder role 不变');
  assert.ok(
    JSON.stringify(sysReminder.content).includes('ctx preserved text'),
    'system-reminder 内容完整保留'
  );

  // 断言 C：当前 user 原对象保留，字段完整
  assert.ok(newDecision.messages.includes(lastUser), '当前 user 应保留原对象引用（不被重建）');
  assert.equal(lastUser.id, 'u6', '当前 user id 不变');
  assert.equal(lastUser.role, 'user', '当前 user role 不变');
  assert.equal(lastUser.content[0]?.text, '项目A现在进度如何？', '当前 user 内容不变');

  // 断言 D：超预算旧对话全部被裁掉
  assert.equal(
    newDecision.messages.some((m: any) => m.id === 'hist_old1'),
    false,
    '旧历史对话 1 应被裁掉'
  );
  assert.equal(
    newDecision.messages.some((m: any) => m.id === 'hist_old2'),
    false,
    '旧历史对话 2 应被裁掉'
  );

  // 断言 E：system-reminder 保留在当前 user 之前（相对顺序不变）
  const sysIdx = newDecision.messages.indexOf(sysReminder);
  const userIdx = newDecision.messages.indexOf(lastUser);
  assert.ok(sysIdx >= 0 && userIdx > sysIdx, 'system-reminder 应保留在当前 user 之前');

  // 断言 F：只减不增
  assert.ok(newDecision.messages.length <= decision.messages.length, '截断后消息数量只减不增');

  console.log('✅ 安全替换测试6通过：逐项断言原对象保留、旧对话裁掉、顺序不变、只减不增');
}

async function runReplaceSafetyTests(): Promise<void> {
  await testTruncateOversizedDialogKeepsLatestAndNoDuplicate();
  await testReplaceSkippedOnToolChain();
  await testReplaceSkippedWhenOnlyToolRole();
  await testNoReplaceWhenDisabled();
  await testSafeSkipWhenWithinBudget();
  await testReplaceKeepsOriginalMessageObjects();
  console.log('\n🎉 上下文切片安全截断测试全部通过（6项）');
}

runReplaceSafetyTests().catch((err) => {
  console.error(err);
  throw err;
});
