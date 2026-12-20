import type { ContextMessage } from './context-slice.types.js';
import { ContextSliceService } from './context-slice.service.js';

export interface DshContextAdapterOptions {
  /** 是否把切片窗口替换回 decision.messages；默认 false（除非 env 开启） */
  enable_replace?: boolean;
  /** 日志开关（默认 false），开启时用 console.debug 输出 */
  debug?: boolean;
}

export interface DshContextAdapterHandle {
  /** 已记录的 user 消息数 */
  recorded_count: number;
  /** 最近一次记录的 slice_id */
  last_slice_id: string | null;
  /** 最近一次解析到的 session id（供诊断工具使用） */
  last_session_id: string | null;
  /** 最近一次替换是否生效（replace 关闭或安全护栏跳过时为 false） */
  last_replaced: boolean;
  dispose: () => void;
}

/**
 * 把 DSH agent/pre-step 事件桥接到 ContextSliceService
 * - 只处理有新 user 消息的 step；后续工具/生成 step 不重复记录
 * - 默认 enable_replace: false（只记录切片，不替换发给模型的消息）
 *   → 可通过 options.enable_replace: true 或环境变量 GMS_ENABLE_CONTEXT_REPLACE=1/true 开启
 * - enable_replace 开启时，仅在安全条件满足时才替换历史对话为切片窗口：
 *   1) decision.messages 中不存在 tool 角色消息
 *   2) decision.messages 中不存在 assistant 带 tool_calls 的消息
 *   3) decision.messages 中至少有一条对话消息
 *   否则跳过替换，保持原 decision 不变（防破坏工具调用链）
 * - 任何异常都吞掉，绝不影响原对话流程
 */
export function attachContextSliceToDsh(
  ctx: any,
  service: ContextSliceService,
  options: DshContextAdapterOptions = {}
): DshContextAdapterHandle {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  const envFlag = env?.GMS_ENABLE_CONTEXT_REPLACE;
  const envEnabled = envFlag === '1' || envFlag === 'true';
  const enableReplace = options.enable_replace === true || envEnabled;
  const debug = options.debug === true;

  let recordedCount = 0;
  let lastSliceId: string | null = null;
  let lastSessionId: string | null = null;
  let lastReplaced = false;

  const log = (msg: string): void => {
    if (!debug) return;
    try {
      console.debug(`[gms][context-slice] ${msg}`);
    } catch {
      // ignore
    }
  };

  const extractText = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((block: any) => {
          if (typeof block === 'string') return block;
          if (block && typeof block.text === 'string') return block.text;
          return '';
        })
        .join('');
    }
    return '';
  };

  const isSystemReminder = (text: string): boolean => {
    const t = text.trimStart();
    return t.startsWith('<system-reminder>') || t.startsWith('<system-');
  };

  /** 检测 decision.messages 里是否含 tool 链（tool 消息或 assistant 带 tool_calls） */
  const hasToolChain = (messages: any[]): boolean => {
    for (const m of messages) {
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'tool') return true;
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        return true;
      }
    }
    return false;
  };

  const resolveSessionId = (payload: any): string | null => {
    const agent = payload?.agent;
    if (!agent) return null;
    if (typeof agent.id === 'string' && agent.id) return `agent_${agent.id}`;
    const session = agent.session;
    if (!session) return null;
    if (typeof session.id === 'string' && session.id) return `session_${session.id}`;
    const header = session.header;
    if (header && typeof header === 'object') {
      if (typeof header.session_id === 'string') return `session_${header.session_id}`;
      if (typeof header.id === 'string') return `session_${header.id}`;
    }
    const frozenHeader = session.frozenHeader;
    if (frozenHeader && typeof frozenHeader === 'object') {
      if (typeof frozenHeader.session_id === 'string') {
        return `session_${frozenHeader.session_id}`;
      }
    }
    return null;
  };

  const handler = async (payload: any, next: any): Promise<any> => {
    // 无论如何都要把 decision 接力给下游
    const decision = typeof next === 'function' ? await next() : undefined;

    try {
      const payloadMsgs = payload?.messages;
      if (!Array.isArray(payloadMsgs) || payloadMsgs.length === 0) {
        return decision;
      }

      const sessionId = resolveSessionId(payload);
      if (!sessionId) {
        log('skip: cannot resolve session id');
        return decision;
      }
      lastSessionId = sessionId;

      const baseTs = Date.now();

      for (const raw of payloadMsgs) {
        if (!raw || typeof raw !== 'object') continue;
        const role = raw.role;
        if (role !== 'user' && role !== 'assistant') continue;

        const text = extractText(raw.content);
        if (!text.trim()) continue;
        if (isSystemReminder(text)) continue;

        const message: ContextMessage = {
          role,
          content: text,
          timestamp: baseTs,
        };
        if (typeof raw.id === 'string' && raw.id) message.message_id = raw.id;

        const res = service.recordMessage(sessionId, message);
        recordedCount++;
        lastSliceId = res.slice.slice_id;
        log(
          `recorded role=${role} session=${sessionId} slice=${res.slice.slice_id} created_new=${res.created_new} preview=${text.slice(0, 20).replace(/\n/g, ' ')}`
        );
      }

      // 替换逻辑：仅安全场景下生效
      if (enableReplace && decision?.kind === 'enter' && Array.isArray(decision.messages)) {
        const originalMsgs = decision.messages;

        // 安全护栏 1：tool 链检测，有则跳过替换
        if (hasToolChain(originalMsgs)) {
          log('replace skipped: tool chain detected in decision.messages');
          lastReplaced = false;
          return decision;
        }

        const win = service.buildContextWindow(sessionId);
        if (win.messages.length === 0) {
          log('replace skipped: window empty');
          lastReplaced = false;
          return decision;
        }

        const keptNonDialog: any[] = [];
        const dialogMsgs: any[] = [];

        for (const m of originalMsgs) {
          if (!m || typeof m !== 'object') {
            keptNonDialog.push(m);
            continue;
          }
          const mRole = m.role;
          const mText = extractText(m.content);
          if (mRole !== 'user' && mRole !== 'assistant') {
            keptNonDialog.push(m);
            continue;
          }
          if (isSystemReminder(mText)) {
            keptNonDialog.push(m);
            continue;
          }
          dialogMsgs.push(m);
        }

        if (dialogMsgs.length === 0) {
          log('replace skipped: no dialog messages to replace');
          lastReplaced = false;
          return decision;
        }

        const lastDialog = dialogMsgs[dialogMsgs.length - 1];

        // 窗口已包含当前 user 消息（handler 先 record 再 buildContextWindow）；
        // 若窗口尾条就是当前 user 消息，去掉尾条，避免和 lastDialog 重复
        let windowMsgs = win.messages;
        if (windowMsgs.length > 0) {
          const winLast = windowMsgs[windowMsgs.length - 1]!;
          const lastDialogId = typeof lastDialog.id === 'string' ? lastDialog.id : null;
          const lastDialogText = extractText(lastDialog.content).trim();
          const isSameAsCurrent =
            (lastDialogId !== null && winLast.message_id === lastDialogId) ||
            (lastDialogId === null && winLast.content.trim() === lastDialogText);
          if (isSameAsCurrent) {
            windowMsgs = windowMsgs.slice(0, -1);
          }
        }

        // 只有当前一条对话且窗口去重后为空时，替换无意义，跳过
        if (windowMsgs.length === 0 && dialogMsgs.length === 1) {
          log('replace skipped: window only contains current user message');
          lastReplaced = false;
          return decision;
        }

        const windowAsDshMsgs = windowMsgs.map((m) => ({
          role: m.role,
          content: [{ type: 'text', text: m.content }],
        }));

        const newMessages: any[] = [...keptNonDialog, ...windowAsDshMsgs, lastDialog];

        const newDecision = { ...decision, messages: newMessages };
        lastReplaced = true;
        log(`replaced messages: original=${originalMsgs.length} new=${newMessages.length}`);
        return newDecision;
      }
    } catch (e) {
      log(`handler error: ${(e as Error).message}`);
    }

    return decision;
  };

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/pre-step', handler);
  }

  return {
    get recorded_count() {
      return recordedCount;
    },
    get last_slice_id() {
      return lastSliceId;
    },
    get last_session_id() {
      return lastSessionId;
    },
    get last_replaced() {
      return lastReplaced;
    },
    dispose: () => {
      // 占位：Cordis on 注册目前未返回可取消句柄
    },
  };
}
