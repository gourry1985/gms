/// <reference types="node" />
// 最简性能/容量基线测量脚本（v0.5.0 Step 6）
// 用途：只测量当前实现状态，不做优化、不设阈值，为 v0.6.0 性能迭代提供输入基线。
// 运行：npx tsx scripts/bench-baseline.ts
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GradientMemoryStore, GradientMemoryService } from '../src/index.js';

const proc = (globalThis as { process?: { version?: string } }).process;

const WRITE_N = 500;
const SEARCH_M = 100;

interface TimingStats {
  count: number;
  total_ms: number;
  avg_ms: number;
  min_ms: number;
  max_ms: number;
  p95_ms: number;
}

function computeStats(durations: number[]): TimingStats {
  if (durations.length === 0) {
    return { count: 0, total_ms: 0, avg_ms: 0, min_ms: 0, max_ms: 0, p95_ms: 0 };
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const total = sorted.reduce((s, v) => s + v, 0);
  const avg = total / sorted.length;
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  const p95Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const p95 = sorted[p95Index]!;
  return {
    count: sorted.length,
    total_ms: Number(total.toFixed(2)),
    avg_ms: Number(avg.toFixed(4)),
    min_ms: Number(min.toFixed(4)),
    max_ms: Number(max.toFixed(4)),
    p95_ms: Number(p95.toFixed(4)),
  };
}

async function main(): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gms-bench-'));
  const dataPath = path.join(tmpDir, 'gradient-memory.data.json');

  try {
    console.log('=== GMS 性能/容量基线测量 ===');
    console.log(`Node: ${proc?.version ?? 'unknown'}`);
    console.log(`写入 N=${WRITE_N}，检索 M=${SEARCH_M}`);
    console.log('');

    const store = new GradientMemoryStore();
    store.setFilePaths(path.join(tmpDir, 'gradient-memory.config.json'), dataPath);
    const service = new GradientMemoryService(store);

    // 1. 写入阶段（同时按阈值触发 L1→L2 迁移，模拟真实运行）
    const writeDurations: number[] = [];
    const migrateDurations: number[] = [];
    let migrateCount = 0;
    let migratedTotalItems = 0;

    for (let i = 1; i <= WRITE_N; i++) {
      const t0 = performance.now();
      service.addMemory({
        content: `基准记忆第${i}条，主题是项目A交付与测试`,
        role: 'user',
        entity_tags: ['基准', '项目A', `标签${i % 10}`],
        emotion_tags: ['neutral'],
        weight: 40 + (i % 50),
      });
      writeDurations.push(performance.now() - t0);

      const usage = service.getUsage();
      if (usage.layers['l1']?.should_trigger_migration) {
        const mt0 = performance.now();
        const res = service.migrateUp();
        migrateDurations.push(performance.now() - mt0);
        migrateCount++;
        migratedTotalItems += res.migrated;
      }
    }

    const writeStats = computeStats(writeDurations);
    const migrateStats = computeStats(migrateDurations);

    console.log('--- 1. 写入阶段 ---');
    console.log(JSON.stringify(writeStats, null, 2));
    console.log('');

    console.log('--- 2. 迁移阶段（写入期间按 L1 阈值触发 migrateUp） ---');
    console.log(
      JSON.stringify(
        {
          trigger_count: migrateCount,
          migrated_items_total: migratedTotalItems,
          timing: migrateStats,
        },
        null,
        2
      )
    );
    console.log('');

    // 3. 检索阶段
    const searchDurations: number[] = [];
    const queries = ['项目A', '基准记忆', '标签1', '项目A交付', '测试'];
    let searchHitsTotal = 0;

    for (let i = 0; i < SEARCH_M; i++) {
      const query = queries[i % queries.length]!;
      const t0 = performance.now();
      const res = service.search(query);
      searchDurations.push(performance.now() - t0);
      searchHitsTotal += res.total;
    }

    const searchStats = computeStats(searchDurations);
    console.log('--- 3. 检索阶段 ---');
    console.log(
      JSON.stringify(
        {
          queries_count: SEARCH_M,
          avg_hits: Number((searchHitsTotal / SEARCH_M).toFixed(2)),
          timing: searchStats,
        },
        null,
        2
      )
    );
    console.log('');

    // 4. 容量统计
    const usage = service.getUsage();
    console.log('--- 4. 容量统计 ---');
    console.log(JSON.stringify(usage, null, 2));
    console.log('');

    // 5. 保存阶段（原子写）
    const saveStart = performance.now();
    await store.saveData();
    const saveMs = performance.now() - saveStart;
    const stat = await fs.stat(dataPath);

    console.log('--- 5. 持久化保存 ---');
    console.log(
      JSON.stringify(
        {
          save_ms: Number(saveMs.toFixed(2)),
          file_bytes: stat.size,
          file_kb: Number((stat.size / 1024).toFixed(2)),
        },
        null,
        2
      )
    );
    console.log('');
    console.log('=== 基线测量完成（仅记录当前状态，未做性能优化） ===');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  throw err;
});
