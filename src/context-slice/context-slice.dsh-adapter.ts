import type { ContextMessage } from './context-slice.types.js';
import { ContextSliceService } from './context-slice.service.js';

export interface DshContextAdapterOptions {
  /** 是否把切片窗口用于截断上下文；默认 false（除非 env 开启） */
  enable_replace?: boolean;
  /** 日志开关（默认 false） */
  debug?: boolean;
}

export interface DshContextAdapterHandle {
  recorded_count: number;
  last_slice_id: string | null;
  last_session_id: string | null;
  last_replaced: boolean;
  dispose: () => void;
}

/**
 * 把 DSH agent/pre-step 事件桥接到 ContextSliceService
 * - 默认只记录切片，不修改发给模型的消息
 * - enable_replace 开启时，仅在安全条件满足时，按切片窗口字符预算截断历史对话消息
 *   （原地修改 decision.messages，不新建 decision 对象，不重建消息对象，保留所有原始字段）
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

  /** 判断是否为对话消息（参与截断的消息） */
  const isDialogMessage = (m: any): boolean => {
    if (!m || typeof m !== 'object') return false;
    if (m.role !== 'user' && m.role !== 'assistant') return false;
    const text = extractText(m.content);
    if (isSystemReminder(text)) return false;
    return true;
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

      if (enableReplace && decision?.kind === 'enter' && Array.isArray(decision.messages)) {
        const originalMsgs = decision.messages as any[];

        if (hasToolChain(originalMsgs)) {
          log('replace skipped: tool chain detected in decision.messages');
          lastReplaced = false;
          return decision;
        }

        const win = service.buildContextWindow(sessionId);
        const maxChars = win.total_chars;
        if (maxChars <= 0) {
          log('replace skipped: window empty or maxChars=0');
          lastReplaced = false;
          return decision;
        }

        // 收集对话消息的下标（保持原数组顺序）
        const dialogIndices: number[] = [];
        for (let i = 0; i < originalMsgs.length; i++) {
          if (isDialogMessage(originalMsgs[i])) dialogIndices.push(i);
        }
        if (dialogIndices.length === 0) {
          log('replace skipped: no dialog messages');
          lastReplaced = false;
          return decision;
        }

        // 从后往前按字符预算保留对话消息
        let usedChars = 0;
        const keepDialogSet = new Set<number>();
        for (let i = dialogIndices.length - 1; i >= 0; i--) {
          const idx = dialogIndices[i]!;
          const msgText = extractText(originalMsgs[idx].content);
          if (keepDialogSet.size > 0 && usedChars + msgText.length > maxChars) {
            break;
          }
          keepDialogSet.add(idx);
          usedChars += msgText.length;
        }

        if (keepDialogSet.size === dialogIndices.length) {
          log('replace skipped: dialog messages already within window budget');
          lastReplaced = false;
          return decision;
        }

        const newMessages = originalMsgs.filter((_m, idx) => {
          if (isDialogMessage(originalMsgs[idx])) return keepDialogSet.has(idx);
          return true; // 保留所有非对话消息（system-reminder 等）
        });

        // 原地修改，保留原 decision 对象及其原型/不可枚举属性
        decision.messages = newMessages;
        lastReplaced = true;
        log(
          `replaced (truncate) messages: original=${originalMsgs.length} new=${newMessages.length} kept_dialog=${keepDialogSet.size}/${dialogIndices.length} chars=${usedChars}/${maxChars}`
        );
        return decision;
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
      // 占位
    },
  };
}
