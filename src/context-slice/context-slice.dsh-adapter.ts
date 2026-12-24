import type { ContextMessage } from './context-slice.types.js';
import { ContextSliceService } from './context-slice.service.js';
import type { AutoMemoryService } from '../auto-memory/service/auto-memory.service.js';

export interface DshContextAdapterOptions {
  /** 是否用切片窗口做安全截断替换；默认 false（除非环境变量开启） */
  enable_replace?: boolean;
  /** 调试日志开关（默认 false） */
  debug?: boolean;
  /** 自动记忆服务（可选）；传入后对新 user 消息执行自动写入与自动检索注入 */
  auto_memory?: AutoMemoryService;
}

export interface DshContextAdapterHandle {
  recorded_count: number;
  last_slice_id: string | null;
  last_session_id: string | null;
  last_replaced: boolean;
  dispose: () => void;
}

/**
 * 把 DSH agent/pre-step 事件桥接到上下文切片 + 自动记忆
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
  const autoMemory = options.auto_memory;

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

  /**
   * Q7（v0.8.1）：可信来源判定 —— 同时检查结构化来源标记（GMS 自己注入的 memory-context 带
   * `source.kind === 'gms-memory-context'`）与文本前缀兜底（兼容其它 system-reminder 注入）。
   * 仅靠文本前缀不足以作为可信来源判断；但没有 source 的旧式消息仍需前缀兜底。
   */
  const isTrustedSystemMessage = (m: any, text: string): boolean => {
    if (m && typeof m === 'object' && m.source && m.source.kind === 'gms-memory-context') {
      return true;
    }
    return isSystemReminder(text);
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

  const isDialogMessage = (m: any): boolean => {
    if (!m || typeof m !== 'object') return false;
    if (m.role !== 'user' && m.role !== 'assistant') return false;
    const text = extractText(m.content);
    if (isTrustedSystemMessage(m, text)) return false;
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

      // 1. 记录切片（跳过 system-reminder / 注入消息）
      for (const raw of payloadMsgs) {
        if (!raw || typeof raw !== 'object') continue;
        const role = raw.role;
        if (role !== 'user' && role !== 'assistant') continue;

        const text = extractText(raw.content);
        if (!text.trim()) continue;
        if (isTrustedSystemMessage(raw, text)) continue;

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

      // 2. 自动记忆（仅 user 消息；AutoMemoryService 内部先检索后写入）
      // v0.8.0：若 LLM 增强开启，先预计算写入判定与检索语义扩展特征
      const injectedTexts: string[] = [];
      if (autoMemory) {
        for (const raw of payloadMsgs) {
          if (!raw || typeof raw !== 'object') continue;
          if (raw.role !== 'user') continue;
          const text = extractText(raw.content);
          if (!text.trim() || isTrustedSystemMessage(raw, text)) continue;
          try {
            const preJudge = await autoMemory.judgeWriteValue(text);
            const preFeatures = await autoMemory.expandQueryForRetrieval(text);
            const preTags = await autoMemory.extractWriteTags(text);
            const res = autoMemory.processUserMessage({
              session_id: sessionId,
              content: text,
              ...(typeof raw.timestamp === 'number' ? { timestamp: raw.timestamp } : {}),
              pre_write_judge: preJudge,
              ...(preFeatures ? { pre_retrieve_features: preFeatures } : {}),
              ...(preTags.entity_tags.length > 0 ||
              preTags.category_tags.length > 0 ||
              preTags.emotion_tags.length > 0
                ? { pre_tags: preTags }
                : {}),
            });
            if (res.retrieve.hit && res.retrieve.inject_text) {
              injectedTexts.push(res.retrieve.inject_text);
              log(`auto-memory retrieve hit: chars=${res.retrieve.inject_text.length}`);
            }
          } catch (e) {
            log(`auto-memory error: ${(e as Error).message}`);
          }
        }
      }

      // 3. 注入 memory-context 到 decision.messages（当前 user 消息之前）
      if (
        injectedTexts.length > 0 &&
        decision?.kind === 'enter' &&
        Array.isArray(decision.messages)
      ) {
        const alreadyInjected = decision.messages.some((m: any) => {
          const t = extractText(m?.content);
          return t.includes('<memory-context>');
        });
        if (!alreadyInjected) {
          let insertIndex = decision.messages.length;
          for (let i = decision.messages.length - 1; i >= 0; i--) {
            if (isDialogMessage(decision.messages[i])) {
              insertIndex = i;
              break;
            }
          }
          for (const text of injectedTexts) {
            decision.messages.splice(insertIndex, 0, {
              role: 'user',
              id: `gms_mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              content: [{ type: 'text', text }],
              // DSH 要求每条消息带 source（读取 message.source.kind）；缺省会导致
              // dsh-tool-skill 的 catalogMessage 抛 Cannot read properties of undefined (reading 'kind')。
              // 用自定义 kind 标明这是 GMS 注入的记忆上下文，不冒充真实用户消息（kind:'user'）。
              source: { kind: 'gms-memory-context' },
            });
            insertIndex++;
          }
          log(`auto-memory injected: count=${injectedTexts.length}`);
        } else {
          log('auto-memory skip inject: already injected');
        }
      }

      // 4. 历史截断替换（enable_replace，默认关闭）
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

        const dialogIndices: number[] = [];
        for (let i = 0; i < originalMsgs.length; i++) {
          if (isDialogMessage(originalMsgs[i])) dialogIndices.push(i);
        }
        if (dialogIndices.length === 0) {
          log('replace skipped: no dialog messages');
          lastReplaced = false;
          return decision;
        }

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
          return true;
        });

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
