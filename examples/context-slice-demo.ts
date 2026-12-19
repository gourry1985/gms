// 上下文切片本地演示：自动切分 / 延续 / 窗口生成 / 诊断快照
// 纯内存运行，不依赖 DSH 或外部服务
// 运行方式：npx tsx examples/context-slice-demo.ts
import { ContextSliceStore } from '../src/context-slice/context-slice.store.js';
import { ContextSliceService } from '../src/context-slice/context-slice.service.js';

function main() {
  // 小阈值便于演示：1 小时即视为时间跨度超限
  const store = new ContextSliceStore({ time_gap_threshold_ms: 60 * 60 * 1000 });
  const service = new ContextSliceService(store);

  const t0 = Date.now();
  const min = 60 * 1000;

  // 1. 同话题连续对话 → 延续同一活跃切片
  service.recordMessage('demo_session', {
    role: 'user',
    content: '项目A原定下周五交付',
    timestamp: t0,
  });
  service.recordMessage('demo_session', {
    role: 'assistant',
    content: '收到，项目A下周五交付',
    timestamp: t0 + min,
  });
  service.recordMessage('demo_session', {
    role: 'user',
    content: '项目A负责人是小王',
    timestamp: t0 + 2 * min,
  });

  // 2. 命中切换词 → 新开切片
  service.recordMessage('demo_session', {
    role: 'user',
    content: '换个话题，周末想去爬山',
    timestamp: t0 + 3 * min,
  });

  // 3. 超过时间阈值 → 保守新开，并记录 prev_slice_id
  service.recordMessage('demo_session', {
    role: 'user',
    content: '爬山需要准备什么装备',
    timestamp: t0 + 3 * 60 * min,
  });

  // 4. 打印诊断快照：切片列表 + 窗口预览
  const snap = service.getSessionSnapshot('demo_session');
  console.log('=== 会话切片诊断快照 ===');
  console.log(JSON.stringify(snap, null, 2));

  // 5. 单独调用窗口生成（例如替换模式开启时发给模型的上下文）
  const win = service.buildContextWindow('demo_session');
  console.log('\n=== 当前窗口消息 ===');
  for (const m of win.messages) {
    console.log(`- [${m.role}] ${m.content}`);
  }
  console.log(`\n总字符数: ${win.total_chars}，截断: ${win.stats.truncated}`);
}

main();
