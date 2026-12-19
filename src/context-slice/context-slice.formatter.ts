import type { ContextSlice } from './context-slice.types.js';

export interface SessionFileData {
  session_id: string;
  active_slice_id?: string | null;
  slices: ContextSlice[];
}

const ROLE_LABEL: Record<string, string> = {
  user: '用户',
  assistant: '助手',
  system: '系统',
  tool: '工具',
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 把会话切片数据渲染成人类可读的对话记录（不是 JSON）
 */
export function formatSessionTranscript(data: SessionFileData): string {
  const lines: string[] = [];
  lines.push(`【会话】${data.session_id}`);
  lines.push(`活跃切片: ${data.active_slice_id ?? '无'}`);
  lines.push('');

  const slices = [...(data.slices ?? [])].sort((a, b) => a.create_time - b.create_time);
  slices.forEach((slice, idx) => {
    lines.push(
      `── 切片 ${idx + 1}: ${slice.slice_id} [${slice.status === 'active' ? '活跃' : '已关闭'}] ──`
    );
    lines.push(
      `轮数: ${slice.turn_count}  字符数: ${slice.char_count}  话题: ${slice.topic_label}`
    );
    if (slice.prev_slice_id) {
      lines.push(`上一片: ${slice.prev_slice_id}`);
    }
    lines.push(`时间: ${formatTime(slice.create_time)} ~ ${formatTime(slice.last_active_time)}`);
    for (const m of slice.messages) {
      lines.push(`[${formatTime(m.timestamp)}] ${ROLE_LABEL[m.role] ?? m.role}: ${m.content}`);
    }
    lines.push('');
  });

  return lines.join('\n');
}
