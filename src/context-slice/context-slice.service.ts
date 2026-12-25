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
  SemanticFeatureProvider,
} from './context-slice.types.js';
import { ContextSliceStore } from './context-slice.store.js';
import { extractFingerprint, jaccard } from './context-slice.utils.js';

/**
 * 上下文切片服务
 * 负责自动切分、延续判定、上下文窗口生成与只读诊断；只保存原文，不改写、不摘要
 */
export class ContextSliceService {
  private store: ContextSliceStore;
  /** 可选（v0.8.2）：语义特征提供者，由宿主注入（如 DSH 的 llmExtractor）；默认 null */
  private semanticProvider: SemanticFeatureProvider | null = null;

  constructor(store: ContextSliceStore) {
    this.store = store;
  }

  /**
   * 注入语义特征提供者（v0.8.2）
   * - 兼容 SemanticExtractor.expandQuery 的结构（core_keywords/synonyms/related_entities/degraded）
   * - 传 null 清除；未注入或关闭 semantic_features_enabled 时不参与（默认零依赖行为）
   */
  setSemanticFeatureProvider(provider: SemanticFeatureProvider | null): void {
    this.semanticProvider = provider;
  }

  getSemanticFeatureProvider(): SemanticFeatureProvider | null {
    return this.semanticProvider;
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
      // v0.8.2：语义扩展的额外指纹词并入 query 指纹（去重、小写归一）
      if (options?.extra_fingerprint && options.extra_fingerprint.length > 0) {
        const merged = new Set(queryFp.map((w) => w.toLowerCase()));
        for (const w of options.extra_fingerprint) {
          const t = (w || '').trim().toLowerCase();
          if (t) merged.add(t);
        }
        queryFp = Array.from(merged);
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

    /**
     * v0.8.2 保守同源合并：
     * merge_similar_slices=true 时，把 selectedHistory（closed 切片）中指纹高重叠（jaccard ≥
     * merge_similarity_threshold，默认 0.8）且 last_active_time 接近（≤ merge_time_gap_ms，
     * 默认 time_gap_threshold_ms）的切片合并为一个逻辑窗口块（消息按时间合并排序）。
     * 不动存储、不删切片；仅在窗口结果里体现。
     */
    type WindowBlock = { slice: ContextSlice; ids: string[]; merged: boolean };
    const blocks: WindowBlock[] = [];
    const mergeEnabled = config.merge_similar_slices === true;
    if (mergeEnabled) {
      const simThr = config.merge_similarity_threshold ?? 0.8;
      const gapMs = config.merge_time_gap_ms ?? config.time_gap_threshold_ms;
      const used = new Set<number>();
      for (let i = 0; i < selectedHistory.length; i++) {
        if (used.has(i)) continue;
        const group = [selectedHistory[i]!];
        used.add(i);
        for (let j = i + 1; j < selectedHistory.length; j++) {
          if (used.has(j)) continue;
          const a = group[group.length - 1]!;
          const b = selectedHistory[j]!;
          const sim = jaccard(a.topic_fingerprint, b.topic_fingerprint);
          const gap = Math.abs(a.last_active_time - b.last_active_time);
          if (sim >= simThr && gap <= gapMs) {
            group.push(b);
            used.add(j);
          }
        }
        if (group.length === 1) {
          blocks.push({ slice: group[0]!, ids: [group[0]!.slice_id], merged: false });
        } else {
          const msgs = group
            .flatMap((s) => s.messages)
            .slice()
            .sort((x, y) => x.timestamp - y.timestamp);
          const totalTurn = group.reduce((n, s) => n + s.turn_count, 0);
          const totalChar = group.reduce((n, s) => n + s.char_count, 0);
          const mergedSlice: ContextSlice = {
            ...group[0]!,
            messages: msgs,
            turn_count: totalTurn,
            char_count: totalChar,
            last_active_time: Math.max(...group.map((s) => s.last_active_time)),
          };
          blocks.push({
            slice: mergedSlice,
            ids: group.map((s) => s.slice_id),
            merged: true,
          });
        }
      }
    } else {
      for (const s of selectedHistory) blocks.push({ slice: s, ids: [s.slice_id], merged: false });
    }
    blocks.push({ slice: active, ids: [active.slice_id], merged: false });

    type Entry = { blockIndex: number; sliceId: string; message: ContextMessage };
    const entries: Entry[] = [];
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi]!;
      for (const m of b.slice.messages) {
        entries.push({ blockIndex: bi, sliceId: b.slice.slice_id, message: m });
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

    // 被保留（至少一条消息在 kept 内）的逻辑块 → 展开其原切片 ids
    const keptBlockIdx = new Set<number>();
    for (const e of kept) keptBlockIdx.add(e.blockIndex);
    const keptSliceIds: string[] = [];
    const seenKept = new Set<string>();
    const allSliceIds = new Set<string>();
    let droppedCount = 0;
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi]!;
      for (const id of b.ids) allSliceIds.add(id);
      if (keptBlockIdx.has(bi)) {
        for (const id of b.ids) {
          if (!seenKept.has(id)) {
            seenKept.add(id);
            keptSliceIds.push(id);
          }
        }
      } else {
        droppedCount++;
      }
    }

    const mergedSliceIds: string[] = [];
    for (let bi = 0; bi < blocks.length; bi++) {
      if (keptBlockIdx.has(bi) && blocks[bi]!.merged) mergedSliceIds.push(...blocks[bi]!.ids);
    }

    const stats: ContextWindowStats = {
      included_slice_ids: keptSliceIds,
      dropped_slices: droppedCount,
      total_messages: kept.length,
      total_chars: totalChars,
      truncated,
    };
    stats.active_slice_id = active.slice_id;
    if (mergedSliceIds.length > 0) stats.merged_slice_ids = mergedSliceIds;

    return {
      slice_ids: keptSliceIds,
      messages: kept.map((e) => ({ ...e.message })),
      total_chars: totalChars,
      stats,
    };
  }

  /**
   * v0.8.2：带语义扩展的上下文窗口生成（async 便捷入口）
   * - 仅当 config.semantic_features_enabled === true 且已注入 semanticProvider 时调用
   *   provider.expandQuery(query)，把 core_keywords / synonyms / related_entities 并入
   *   extra_fingerprint 交给 buildContextWindow 的相似度打分；
   * - provider 抛错 / 返回 degraded / 结果为空 → 退回原字面指纹，不阻塞也不报错；
   * - 结果与同步 buildContextWindow 的返回结构一致。
   */
  async buildContextWindowAsync(
    sessionId: string,
    options?: BuildContextWindowOptions
  ): Promise<ContextWindowResult> {
    const config = this.store.getConfig();
    let extra: string[] | undefined = options?.extra_fingerprint;

    if (config.semantic_features_enabled === true && this.semanticProvider) {
      const active = this.store.getActiveSlice(sessionId);
      const queryText = options?.query ?? active?.topic_fingerprint.join(' ') ?? '';
      if (queryText.trim()) {
        try {
          const res = await this.semanticProvider.expandQuery(queryText);
          if (res && res.degraded !== true) {
            const words = [
              ...(res.core_keywords ?? []),
              ...(res.synonyms ?? []),
              ...(res.related_entities ?? []),
            ]
              .map((w) => (w || '').trim().toLowerCase())
              .filter(Boolean);
            if (words.length > 0) {
              extra = Array.from(new Set([...(extra ?? []), ...words]));
            }
          }
        } catch {
          // 语义扩展失败 → 降级为字面（不传 extra_fingerprint）
        }
      }
    }

    return this.buildContextWindow(sessionId, {
      ...options,
      ...(extra && extra.length > 0 ? { extra_fingerprint: extra } : {}),
    });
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
