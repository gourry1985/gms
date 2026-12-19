import type { ContextMessage } from './context-slice.types.js';
import { ContextSliceService } from './context-slice.service.js';

export interface DshContextAdapterOptions {
  /** 是否把切片窗口替换回 decision.messages；默认 false，先只记录 */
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
  /** 最近一次替换是否生效（replace 关闭时恒为 false） */
  last_replaced: boolean;
  dispose: () => void;
}

/**
 * 把 DSH agent/pre-step 事件桥接到 ContextSliceService
 * 只处理有新 user 消息的 step；后续工具/生成 step 不重复记录
 * 任何异常都吞掉，绝不影响原对话流程
 */
export function attachContextSliceToDsh(
  ctx: any,
  service: ContextSliceService,
  options: DshContextAdapterOptions = {}
): DshContextAdapterHandle {
  const enableReplace = options.enable_replace === true;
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

  /** 从 DSH 消息里提取纯文本（content 可能是 string 或文本块数组） */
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

  /** 是否是 system-reminder 之类注入消息，不作为对话切片记录 */
  const isSystemReminder = (text: string): boolean => {
    const t = text.trimStart();
    return t.startsWith('<system-reminder>') || t.startsWith('<system-');
  };

  /** 尽量从 payload.agent.session 里拿到稳定的 session id */
  const resolveSessionId = (payload: any): string | null => {
    const agent = payload?.agent;
    if (!agent) return null;
    // 优先 agent.id
    if (typeof agent.id === 'string' && agent.id) return `agent_${agent.id}`;
    const session = agent.session;
    if (!session) return null;
    if (typeof session.id === 'string' && session.id) return `session_${session.id}`;
    // 退化到 header 里找
    const header = session.header;
    if (header && typeof header === 'object') {
      if (typeof header.session_id === 'string') return `session_${header.session_id}`;
      if (typeof header.id === 'string') return `session_${header.id}`;
    }
    // 再退化：从 frozenHeader 里找
    const frozenHeader = session.frozenHeader;
    if (frozenHeader && typeof frozenHeader === 'object') {
      if (typeof frozenHeader.session_id === 'string') return `session_${frozenHeader.session_id}`;
    }
    return null;
  };

  const handler = async (payload: any, next: any): Promise<any> => {
    // 无论如何都要把 decision 接力给下游
    const decision = typeof next === 'function' ? await next() : undefined;

    try {
      const payloadMsgs = payload?.messages;
      if (!Array.isArray(payloadMsgs) || payloadMsgs.length === 0) {
        // 后续 step 没有新消息，直接返回原 decision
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
        const originalMsgs = decision.messages;
        const sessionIdForWindow = sessionId;
        const win = service.buildContextWindow(sessionIdForWindow);

        if (win.messages.length > 0) {
          // 保守替换策略：保留非对话消息（system-reminder、tool 结果等），
          // 只把「老对话历史」用窗口消息替换；同时保留最后一条最新 user 消息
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

          // 最后一条对话消息是当前输入，必须保留
          const lastDialog = dialogMsgs.length > 0 ? dialogMsgs[dialogMsgs.length - 1] : null;

          const windowAsDshMsgs = win.messages.map((m) => ({
            role: m.role,
            content: [{ type: 'text', text: m.content }],
          }));

          // 新顺序：非对话消息 → 窗口消息 → 最后一条当前输入
          const newMessages: any[] = [
            ...keptNonDialog,
            ...windowAsDshMsgs,
            ...(lastDialog ? [lastDialog] : []),
          ];

          const newDecision = { ...decision, messages: newMessages };
          lastReplaced = true;
          log(`replaced messages: original=${originalMsgs.length} new=${newMessages.length}`);
          return newDecision;
        }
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
    get last_replaced() {
      return lastReplaced;
    },
    get last_session_id() {
      return lastSessionId;
    },
    dispose: () => {
      // Cordis 的 on 注册目前未返回可取消句柄；此处占位
    },
  };
}
