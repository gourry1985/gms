import type {
  BuildContextWindowOptions,
  ContextCleanupResult,
  ContextMessage,
  ContextSessionSnapshot,
  ContextSlice,
  ContextSliceSummary,
  ContextWindowResult,
  ContextWindowStats,
  RecordMessageOptions,
  RecordMessageResult,
} from './context-slice.types.js';
import { ContextSliceStore } from './context-slice.store.js';
import { extractFingerprint, jaccard } from './context-slice.utils.js';

/**
 * 上下文切片服务
 * 负责自动切分、延续判定、上下文窗口生成与只读诊断；只保存原文，不改写、不摘要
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

  private saveAndPersist(slice: ContextSlice, sessionId: string): void {
    this.store.saveSlice(slice);
    this.store.schedulePersistSession(sessionId);
  }

  private finishRecord(
    slice: ContextSlice,
    sessionId: string,
    createdNew: boolean,
    closedPrev?: string,
    timestamp?: number
  ): RecordMessageResult {
    this.saveAndPersist(slice, sessionId);
    if (timestamp !== undefined) {
      this.cleanup(timestamp, sessionId);
    }
    const result: RecordMessageResult = { slice, created_new: createdNew };
    if (closedPrev) result.closed_previous_slice_id = closedPrev;
    return result;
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

    if (options?.slice_id) {
      const existing = this.store.getSlice(options.slice_id);
      if (existing && existing.session_id === sessionId) {
        this.appendMessage(existing, msg);
        return this.finishRecord(existing, sessionId, false, undefined, msg.timestamp);
      }
    }

    const currentRaw = this.store.getActiveSlice(sessionId);
    const current = currentRaw && currentRaw.status === 'active' ? currentRaw : null;

    if (!current) {
      const slice = this.createNewSlice(sessionId, msg, options);
      this.appendMessage(slice, msg);
      return this.finishRecord(slice, sessionId, true, undefined, msg.timestamp);
    }

    if (options?.force_new_slice) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      return this.finishRecord(slice, sessionId, true, current.slice_id, msg.timestamp);
    }

    if (msg.role === 'user' && this.hasSwitchKeyword(msg.content, config.switch_keywords)) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      return this.finishRecord(slice, sessionId, true, current.slice_id, msg.timestamp);
    }

    const wouldExceedTurns = current.turn_count >= config.max_slice_turns;
    const wouldExceedChars = current.char_count + msg.content.length > config.max_slice_chars;
    if (wouldExceedTurns || wouldExceedChars) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      return this.finishRecord(slice, sessionId, true, current.slice_id, msg.timestamp);
    }

    const gap = msg.timestamp - current.last_active_time;
    if (gap > config.time_gap_threshold_ms) {
      this.closeSlice(current);
      const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
      this.appendMessage(slice, msg);
      return this.finishRecord(slice, sessionId, true, current.slice_id, msg.timestamp);
    }

    const incomingFp = options?.topic_fingerprint ?? extractFingerprint(msg.content);
    if (current.topic_fingerprint.length > 0 && incomingFp.length > 0) {
      const sim = jaccard(current.topic_fingerprint, incomingFp);
      if (sim < config.similarity_threshold) {
        this.closeSlice(current);
        const slice = this.createNewSlice(sessionId, msg, options, current.slice_id);
        this.appendMessage(slice, msg);
        return this.finishRecord(slice, sessionId, true, current.slice_id, msg.timestamp);
      }
    }

    this.appendMessage(current, msg);
    return this.finishRecord(current, sessionId, false, undefined, msg.timestamp);
  }

  /**
   * 清理超限与过期切片
   * 1) TTL 超限移除
   * 2) 单 session 活跃切片超限：关闭最久未活跃的（LRU）
   * 3) 全局切片池超限：优先移除已关闭的，再按最久未活跃移除
   */
  cleanup(now = Date.now(), sessionId?: string): ContextCleanupResult {
    const config = this.store.getConfig();
    let removed = 0;
    let closed = 0;
    const affectedSessions = new Set<string>();

    const slices = sessionId ? this.store.getSlicesBySession(sessionId) : this.store.getAllSlices();

    for (const s of [...slices]) {
      if (now - s.last_active_time > config.slice_ttl_ms) {
        if (this.store.removeSlice(s.slice_id)) {
          removed++;
          affectedSessions.add(s.session_id);
        }
      }
    }

    const activeGroups = new Map<string, ContextSlice[]>();
    for (const s of this.store.getAllSlices()) {
      if (s.status !== 'active') continue;
      if (sessionId && s.session_id !== sessionId) continue;
      const arr = activeGroups.get(s.session_id) ?? [];
      arr.push(s);
      activeGroups.set(s.session_id, arr);
    }
    for (const arr of activeGroups.values()) {
      if (arr.length <= config.max_active_slices) continue;
      arr.sort((a, b) => a.last_active_time - b.last_active_time);
      const excess = arr.length - config.max_active_slices;
      for (const s of arr.slice(0, excess)) {
        s.status = 'closed';
        this.store.saveSlice(s);
        closed++;
        affectedSessions.add(s.session_id);
      }
    }

    const remaining = this.store.getAllSlices();
    if (remaining.length > config.max_total_slices) {
      const sorted = [...remaining].sort((a, b) => {
        if (a.status !== b.status) return a.status === 'closed' ? -1 : 1;
        return a.last_active_time - b.last_active_time;
      });
      const overflow = remaining.length - config.max_total_slices;
      for (const s of sorted.slice(0, overflow)) {
        if (this.store.removeSlice(s.slice_id)) {
          removed++;
          affectedSessions.add(s.session_id);
        }
      }
    }

    for (const sid of affectedSessions) {
      if (this.store.getSlicesBySession(sid).length === 0) {
        this.store.deleteSessionFile(sid);
      } else {
        this.store.schedulePersistSession(sid);
      }
    }

    return {
      removed_slices: removed,
      closed_slices: closed,
      remaining_slices: this.store.size(),
    };
  }

  /**
   * 生成上下文窗口
   * 必选当前 active 切片；可选按需召回相关历史 closed 切片
   * 总量严格受 max_window_chars 限制，超限优先保留最近消息
   */
  buildContextWindow(sessionId: string, options?: BuildContextWindowOptions): ContextWindowResult {
    const config = this.store.getConfig();
    const maxChars = options?.max_window_chars ?? config.max_window_chars;
    const includeHistory = options?.include_history !== false;
    const maxRecalls = options?.max_recall_slices ?? config.max_recall_slices;

    const activeRaw = this.store.getActiveSlice(sessionId);
    const active = activeRaw && activeRaw.status === 'active' ? activeRaw : null;

    const emptyStats: ContextWindowStats = {
      included_slice_ids: [],
      dropped_slices: 0,
      total_messages: 0,
      total_chars: 0,
      truncated: false,
    };

    if (!active) {
      return { slice_ids: [], messages: [], total_chars: 0, stats: emptyStats };
    }

    const sessionSlices = this.store.getSlicesBySession(sessionId);
    const closedSlices = sessionSlices.filter(
      (s) => s.status === 'closed' && s.slice_id !== active.slice_id
    );

    const selectedHistory: ContextSlice[] = [];

    if (includeHistory && maxRecalls > 0 && closedSlices.length > 0) {
      let queryFp: string[] = [];
      if (options?.query) {
        queryFp = extractFingerprint(options.query);
      } else {
        queryFp = active.topic_fingerprint;
      }

      const scored = closedSlices.map((slice) => {
        let sim = 0;
        if (queryFp.length > 0 && slice.topic_fingerprint.length > 0) {
          sim = jaccard(queryFp, slice.topic_fingerprint);
        }
        const isPrev = active.prev_slice_id === slice.slice_id;
        return { slice, sim, isPrev };
      });

      const candidates = scored.filter((x) => x.isPrev || x.sim >= config.similarity_threshold);

      candidates.sort((a, b) => {
        if (a.isPrev !== b.isPrev) return a.isPrev ? -1 : 1;
        if (b.sim !== a.sim) return b.sim - a.sim;
        return b.slice.last_active_time - a.slice.last_active_time;
      });

      for (const c of candidates.slice(0, maxRecalls)) {
        selectedHistory.push(c.slice);
      }
    }

    selectedHistory.sort((a, b) => a.last_active_time - b.last_active_time);
    const allSlices: ContextSlice[] = [...selectedHistory, active];

    type Entry = { sliceId: string; message: ContextMessage };
    const entries: Entry[] = [];
    for (const s of allSlices) {
      for (const m of s.messages) {
        entries.push({ sliceId: s.slice_id, message: m });
      }
    }

    let totalChars = entries.reduce((sum, e) => sum + e.message.content.length, 0);
    let startIndex = 0;
    let truncated = false;

    while (totalChars > maxChars && startIndex < entries.length) {
      totalChars -= entries[startIndex]!.message.content.length;
      startIndex++;
      truncated = true;
    }

    const kept = entries.slice(startIndex);

    const keptSliceIds: string[] = [];
    const seenKept = new Set<string>();
    for (const e of kept) {
      if (!seenKept.has(e.sliceId)) {
        seenKept.add(e.sliceId);
        keptSliceIds.push(e.sliceId);
      }
    }

    const allSliceIds = new Set(allSlices.map((s) => s.slice_id));
    const droppedCount = [...allSliceIds].filter((id) => !seenKept.has(id)).length;

    const stats: ContextWindowStats = {
      included_slice_ids: keptSliceIds,
      dropped_slices: droppedCount,
      total_messages: kept.length,
      total_chars: totalChars,
      truncated,
    };
    stats.active_slice_id = active.slice_id;

    return {
      slice_ids: keptSliceIds,
      messages: kept.map((e) => ({ ...e.message })),
      total_chars: totalChars,
      stats,
    };
  }

  /**
   * 只读诊断快照：切片列表 + 窗口生成预览
   * 不改动任何切片或对话
   */
  getSessionSnapshot(sessionId: string, previewChars = 40): ContextSessionSnapshot {
    const config = this.store.getConfig();
    const slices = this.store
      .getSlicesBySession(sessionId)
      .slice()
      .sort((a, b) => a.create_time - b.create_time);
    const active = this.store.getActiveSlice(sessionId);

    const cut = (role: string, content: string): string =>
      `${role}: ${content.slice(0, previewChars)}${content.length > previewChars ? '…' : ''}`;

    const summaries: ContextSliceSummary[] = slices.map((s) => {
      const summary: ContextSliceSummary = {
        slice_id: s.slice_id,
        status: s.status,
        topic_label: s.topic_label,
        turn_count: s.turn_count,
        char_count: s.char_count,
        topic_fingerprint: [...s.topic_fingerprint],
        create_time: s.create_time,
        last_active_time: s.last_active_time,
        message_previews: s.messages.map((m) => cut(m.role, m.content)),
      };
      if (s.prev_slice_id) summary.prev_slice_id = s.prev_slice_id;
      return summary;
    });

    const win = this.buildContextWindow(sessionId);

    return {
      session_id: sessionId,
      persist_enabled: config.persist_enabled,
      persist_dir: config.persist_dir,
      active_slice_id: active ? active.slice_id : null,
      slices: summaries,
      window: {
        slice_ids: win.slice_ids,
        message_count: win.messages.length,
        total_chars: win.total_chars,
        truncated: win.stats.truncated,
        previews: win.messages.map((m) => cut(m.role, m.content)),
      },
    };
  }
}
