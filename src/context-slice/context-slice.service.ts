import type {
  ContextMessage,
  ContextSlice,
  RecordMessageOptions,
  RecordMessageResult,
} from './context-slice.types.js';
import { ContextSliceStore } from './context-slice.store.js';

function extractFingerprint(text: string): string[] {
  const cleaned = text.replace(/[\s，。！？、,.!?;:："'“”‘’（）()【】\[\]{}<>《》]/g, ' ').trim();
  if (!cleaned) return [];

  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    return Array.from(new Set(parts)).slice(0, 20);
  }

  const grams: string[] = [];
  for (let i = 0; i < cleaned.length - 1; i++) {
    grams.push(cleaned.slice(i, i + 2));
  }
  return Array.from(new Set(grams)).slice(0, 20);
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  const intersection = [...setA].filter((x) => setB.has(x)).length;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

/**
 * 上下文切片服务
 * 负责自动切分与延续判定；只保存原文，不改写、不摘要
 */
export class ContextSliceService {
  private store: ContextSliceStore;

  constructor(store: ContextSliceStore) {
    this.store = store;
  }

  private newSliceId(): string {
    return `slice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  private hasSwitchKeyword(content: string, keywords: string[]): boolean {
    return keywords.some((k) => k && content.includes(k));
  }

  private createNewSlice(
    sessionId: string,
    message: ContextMessage,
    options: RecordMessageOptions | undefined,
    prevSliceId?: string
  ): ContextSlice {
    const now = message.timestamp ?? Date.now();
    const slice: ContextSlice = {
      slice_id: this.newSliceId(),
      session_id: sessionId,
      topic_label: options?.topic_label ?? 'unknown',
      messages: [],
      turn_count: 0,
      char_count: 0,
      topic_fingerprint: options?.topic_fingerprint ?? extractFingerprint(message.content),
      status: 'active',
      create_time: now,
      last_active_time: now,
      ...(prevSliceId ? { prev_slice_id: prevSliceId } : {}),
    };
    return slice;
  }

  private appendMessage(slice: ContextSlice, message: ContextMessage): void {
    slice.messages.push(message);
    slice.turn_count += 1;
    slice.char_count += message.content.length;
    slice.last_active_time = message.timestamp ?? Date.now();
  }

  private closeSlice(slice: ContextSlice): void {
    slice.status = 'closed';
    this.store.saveSlice(slice);
  }

  /**
   * 记录一条对话消息，按规则决定延续当前切片或新开切片
   */
  recordMessage(
    sessionId: string,
    message: ContextMessage,
    options?: RecordMessageOptions
  ): RecordMessageResult {
    const config = this.store.getConfig();
    const msg: ContextMessage = {
      ...message,
      timestamp: message.timestamp ?? Date.now(),
    };

    // 1. 显式指定 slice_id
    if (options?.slice_id) {
      const existing = this.store.getSlice(options.slice_id);
      if (existing && existing.session_id === sessionId) {
        this.appendMessage(existing, msg);
        this.store.saveSlice(existing);
        return { slice: existing, created_new: false };
      }
    }

    const current = this.store.getActiveSlice(sessionId);

    // 2. 无活跃切片，直接新开
    if (!current) {
      const slice = this.createNewSlice(sessionId, msg, options);
      this.appendMessage(slice, msg);
      this.store.saveSlice(slice);
      return { slice, created_new: true };
    }

    // 3. 显式强制新开
    if (options?.force_new_slice) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      this.store.saveSlice(slice);
      return {
        slice,
        created_new: true,
        closed_previous_slice_id: current.slice_id,
      };
    }

    // 4. 命中话题切换词（仅对 user 消息判断）
    if (msg.role === 'user' && this.hasSwitchKeyword(msg.content, config.switch_keywords)) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      this.store.saveSlice(slice);
      return {
        slice,
        created_new: true,
        closed_previous_slice_id: current.slice_id,
      };
    }

    // 5. 容量触发：轮数或字符数超限
    const wouldExceedTurns = current.turn_count >= config.max_slice_turns;
    const wouldExceedChars = current.char_count + msg.content.length > config.max_slice_chars;
    if (wouldExceedTurns || wouldExceedChars) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      this.store.saveSlice(slice);
      return {
        slice,
        created_new: true,
        closed_previous_slice_id: current.slice_id,
      };
    }

    // 6. 时间跨度超阈值：默认保守新开，并记录 prev_slice_id
    const gap = msg.timestamp - current.last_active_time;
    if (gap > config.time_gap_threshold_ms) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      this.store.saveSlice(slice);
      return {
        slice,
        created_new: true,
        closed_previous_slice_id: current.slice_id,
      };
    }

    // 7. 相似度判断：双方 fingerprint 都非空时才判断，低于阈值则新开
    const incomingFp = options?.topic_fingerprint ?? extractFingerprint(msg.content);
    if (current.topic_fingerprint.length > 0 && incomingFp.length > 0) {
      const sim = jaccard(current.topic_fingerprint, incomingFp);
      if (sim < config.similarity_threshold) {
        this.closeSlice(current);
        const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
        this.appendMessage(slice, msg);
        this.store.saveSlice(slice);
        return {
          slice,
          created_new: true,
          closed_previous_slice_id: current.slice_id,
        };
      }
    }

    // 8. 默认延续当前切片
    this.appendMessage(current, msg);
    this.store.saveSlice(current);
    return { slice: current, created_new: false };
  }
}
