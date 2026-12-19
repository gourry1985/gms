/// <reference types="node" />
// 本地上下文切片阅读工具（人类可读文本，不是裸 JSON）
// 用法：
//   npx tsx scripts/read-context-slices.ts
//   npx tsx scripts/read-context-slices.ts data/context-slices
//   npx tsx scripts/read-context-slices.ts data/context-slices/xxx.json
//   npx tsx scripts/read-context-slices.ts --session agent_xxx
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { formatSessionTranscript } from '../src/context-slice/context-slice.formatter.js';

const proc = (
  globalThis as { process?: { argv?: string[]; cwd?: () => string } }
).process;
const cwd = typeof proc?.cwd === 'function' ? proc.cwd() : '.';
const argv: string[] = Array.isArray(proc?.argv) ? proc.argv.slice(2) : [];

let target = '';
let sessionFilter = '';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--session' && argv[i + 1]) {
    sessionFilter = argv[++i]!;
  } else if (!a.startsWith('-') && !target) {
    target = a;
  }
}

const resolved = path.resolve(cwd, target || './data/context-slices');

async function collectFiles(p: string): Promise<string[]> {
  const stat = await fs.stat(p).catch(() => null);
  if (!stat) return [];
  if (stat.isFile()) return p.endsWith('.json') ? [p] : [];
  const files = await fs.readdir(p);
  return files.filter((f: string) => f.endsWith('.json')).map((f: string) => path.join(p, f));
}

async function main(): Promise<void> {
  const files = await collectFiles(resolved);
  if (files.length === 0) {
    console.log(`未找到上下文切片文件：${resolved}`);
    return;
  }

  for (const file of files) {
    try {
      const raw = await fs.readFile(file, 'utf-8');
      const data = JSON.parse(raw) as {
        session_id?: string;
        active_slice_id?: string | null;
        slices?: unknown[];
      };
      if (!data || typeof data !== 'object' || !Array.isArray(data.slices)) {
        console.log(`跳过无法识别的文件：${file}`);
        continue;
      }
      if (sessionFilter && data.session_id !== sessionFilter) continue;

      console.log(
        formatSessionTranscript({
          session_id: data.session_id ?? path.basename(file, '.json'),
          active_slice_id: data.active_slice_id ?? null,
          slices: data.slices as never,
        })
      );
      console.log('='.repeat(60));
    } catch (e) {
      console.log(`读取失败 ${file}: ${(e as Error).message}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
});