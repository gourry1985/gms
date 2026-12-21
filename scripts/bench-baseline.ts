/// <reference types="node" />
// 性能/容量基线测量脚本（v0.6.0 扩展版）
// 用法：
//   npx tsx scripts/bench-baseline.ts
//   npx tsx scripts/bench-baseline.ts --sizes=1000,5000,10000
// 说明：只测量当前实现状态，不做优化；静默业务 console.debug 以避免输出爆炸。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GradientMemoryStore, GradientMemoryService } from '../src/index.js';

const proc = (
  globalThis as {
    process?: {
      version?: string;
      argv?: string[];
      memoryUsage?: () => NodeJS.MemoryUsage;
    };
  }
).process;

function parseSizes(argv: string[]): number[] {
  const sizes: number[] = [];
  for (const arg of argv) {
    if (arg.startsWith('--sizes=')) {
      const raw = arg.slice('--sizes='.length);
      for (const part of raw.split(',')) {
        const n = Number(part.trim());
        if (Number.isInteger(n) && n > 0) sizes.push(n);
      }
    }
  }
  return sizes.length > 0 ? sizes : [500];
}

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

interface BenchResult {
  size: number;
  write: TimingStats;
  migrate: {
    trigger_count: number;
    migrated_items_total: number;
    timing: TimingStats;
  };
  search: {
    queries_count: number;
    avg_hits: number;
    timing: TimingStats;
  };
  save: { save_ms: number; file_bytes: number; file_kb: number };
  load: { load_ms: number; loaded_count: number };
  memory: {
    heap_used_before_mb: number;
    heap_used_after_write_mb: number;
    heap_delta_mb: number;
  };
  capacity: ReturnType<GradientMemoryService['getUsage']>;
}

async function runOneSize(size: number, searchCount: number): Promise<BenchResult> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `gms-bench-${size}-`));
  const dataPath = path.join(tmpDir, 'gradient-memory.data.json');
  const configPath = path.join(tmpDir, 'gradient-memory.config.json');

  const heapBefore = proc?.memoryUsage ? proc.memoryUsage().heapUsed : 0;

  const store = new GradientMemoryStore();
  store.setFilePaths(configPath, dataPath);
  const service = new GradientMemoryService(store);

  // 1. 写入 + 同步迁移
  const writeDurations: number[] = [];
  const migrateDurations: number[] = [];
  let migrateCount = 0;
  let migratedTotalItems = 0;

  for (let i = 1; i <= size; i++) {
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

  const heapAfterWrite = proc?.memoryUsage ? proc.memoryUsage().heapUsed : 0;

  // 2. 检索
  const searchDurations: number[] = [];
  const queries = ['项目A', '基准记忆', '标签1', '项目A交付', '测试'];
  let searchHitsTotal = 0;

  for (let i = 0; i < searchCount; i++) {
    const query = queries[i % queries.length]!;
    const t0 = performance.now();
    const res = service.search(query);
    searchDurations.push(performance.now() - t0);
    searchHitsTotal += res.total;
  }

  // 3. 保存
  const saveStart = performance.now();
  await store.saveData();
  const saveMs = performance.now() - saveStart;
  const stat = await fs.stat(dataPath);

  // 4. 加载到新 store
  const loadStart = performance.now();
  const store2 = new GradientMemoryStore();
  store2.setFilePaths(configPath, dataPath);
  await store2.loadConfig();
  await store2.loadData();
  const loadMs = performance.now() - loadStart;

  let loadedCount = 0;
  for (const layer of store2.getConfig().layers) {
    loadedCount += store2.getLayerStore(layer.layer_id)?.getList().length ?? 0;
  }

  const capacity = service.getUsage();

  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});

  return {
    size,
    write: computeStats(writeDurations),
    migrate: {
      trigger_count: migrateCount,
      migrated_items_total: migratedTotalItems,
      timing: computeStats(migrateDurations),
    },
    search: {
      queries_count: searchCount,
      avg_hits: Number((searchHitsTotal / searchCount).toFixed(2)),
      timing: computeStats(searchDurations),
    },
    save: {
      save_ms: Number(saveMs.toFixed(2)),
      file_bytes: stat.size,
      file_kb: Number((stat.size / 1024).toFixed(2)),
    },
    load: {
      load_ms: Number(loadMs.toFixed(2)),
      loaded_count: loadedCount,
    },
    memory: {
      heap_used_before_mb: Number((heapBefore / 1024 / 1024).toFixed(2)),
      heap_used_after_write_mb: Number((heapAfterWrite / 1024 / 1024).toFixed(2)),
      heap_delta_mb: Number(((heapAfterWrite - heapBefore) / 1024 / 1024).toFixed(2)),
    },
    capacity,
  };
}

async function main(): Promise<void> {
  const sizes = parseSizes(proc?.argv?.slice(2) ?? []);
  const searchCount = 100;
  const originalDebug = console.debug;
  // 静默业务 console.debug，避免基准输出被刷屏
  console.debug = () => {};

  try {
    console.log('=== GMS 性能/容量基线测量（v0.6.0 扩展版）===');
    console.log(`Node: ${proc?.version ?? 'unknown'}`);
    console.log(`规模列表: ${sizes.join(', ')}；检索次数: ${searchCount}`);
    console.log('');

    const results: BenchResult[] = [];
    for (const size of sizes) {
      console.log(`--- 开始测量 size=${size} ---`);
      const res = await runOneSize(size, searchCount);
      results.push(res);
      console.log(JSON.stringify(res, null, 2));
      console.log(`--- 完成测量 size=${size} ---`);
      console.log('');
    }

    console.log('=== 汇总 ===');
    for (const r of results) {
      console.log(
        `size=${r.size}: write_avg=${r.write.avg_ms}ms, search_avg=${r.search.timing.avg_ms}ms, save=${r.save.save_ms}ms/${r.save.file_kb}KB, load=${r.load.load_ms}ms/${r.load.loaded_count}条, heap_delta=${r.memory.heap_delta_mb}MB`
      );
    }
    console.log('=== 基线测量完成（仅记录当前状态，未做性能优化） ===');
  } finally {
    console.debug = originalDebug;
  }
}

main().catch((err) => {
  console.error(err);
  throw err;
});
