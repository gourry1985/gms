/**
 * P18 私有面材料导出（handoff 2026-12-26-eval-adaptation-readside §2.1）
 *
 * 薄 CLI 包住 DialogRetrieverService.getContext：按 exp-a 的同一套 GMS 栈与同一段对话回放口径
 * （写入阶段只回放 user 轮次，默认 --write all 与 exp-a 一致），再对指定题取一次检索并输出
 * 注入材料原文（与 exp-a 写入 memory_context_sha256 的字符串相同：wrapMemoryContext 包裹后的 material_raw）。
 *
 * 用法：
 *   npx tsx scripts/export-material.ts --system S2 --did d01 --qid d01-q1 --out <path>
 *   npx tsx scripts/export-material.ts --system S2+ --did d01 --qid d01-q1 --out <path> --ollama http://localhost:11434
 *
 * 说明：
 * - 逻辑零改动：不修改 src 检索、注入文案或配置默认值；仅调用现有服务。
 * - S2 纯规则，离线可复现；S2+ 会按 exp-a 同口径经 Ollama 做标签提取/查询扩展/迁移提纯（需要 Ollama 与模型）。
 * - 输出 JSON 至少含 material_raw / material_sha256 / empty_injection / inject_state(ok|no_hit|too_long) /
 *   items / injected_chars / config_snapshot / git_commit。
 * - 读取侧 §2.4：getContext 传 force:true, fallback:true —— 强制检索且无命中时保留 GMS 自身兜底话术；
 *   无命中时 material_raw 为兜底文本，inject_state='no_hit'（empty_injection=false）；有命中但超预算 →
 *   inject_state='too_long'（material_raw 记空串，与 exp-a 一致）；有命中且未超预算 → 'ok'。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GradientMemoryStore } from '../src/permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from '../src/permanent-memory/service/gradient-memory.service.js';
import { PermanentMemoryStore } from '../src/permanent-memory/store/permanent-memory.store.js';
import { PermanentMemoryService } from '../src/permanent-memory/service/permanent-memory.service.js';
import { MemorySchedulerService } from '../src/permanent-memory/service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../src/permanent-memory/service/confidence-adapter.service.js';
import { DialogWriterService } from '../src/permanent-memory/service/dialog-writer.service.js';
import { DialogRetrieverService } from '../src/permanent-memory/service/dialog-retriever.service.js';
import {
  AutoMemoryService,
  wrapMemoryContext,
} from '../src/auto-memory/service/auto-memory.service.js';
import { DEFAULT_AUTO_MEMORY_CONFIG } from '../src/auto-memory/config/auto-memory.default.js';
import type {
  AutoMemoryConfig,
  AutoMemoryServiceDeps,
} from '../src/auto-memory/types/auto-memory.types.js';
import type { PurifyHook } from '../src/permanent-memory/types/gradient-memory.types.js';
import { SemanticExtractor } from '../src/utils/semantic-extractor.js';
import { resolveSemanticExtractorConfig } from '../src/utils/config/semantic-env.js';

interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
}
interface Question {
  qid: string;
  type: string;
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: string;
  evidence_turns: number[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const argv = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  return fallback;
};
const flag = (name: string): boolean => argv.includes(`--${name}`);

if (flag('help') || argv.length === 0) {
  console.log(
    [
      '用法: npx tsx scripts/export-material.ts --system S2|S2+ --did d01 --qid d01-q1 --out <path>',
      '可选: --dataset <dir>(默认 bench/dataset/v1.0) --write all|trigger(默认 all) --ollama <url>(默认 http://localhost:11434)',
      '      --model <name>(默认 qwen3.5:4b) --semantic-timeout <ms>(默认 20000)',
    ].join('\n')
  );
  process.exit(0);
}

const SYSTEM = (arg('system') ?? '').toUpperCase();
if (SYSTEM !== 'S2' && SYSTEM !== 'S2+') {
  console.error(
    `--system 只支持 S2 或 S2+（S0 为全量上下文，不由 GMS 导出）；收到: ${arg('system') ?? '(空)'}`
  );
  process.exit(2);
}
const DID = arg('did') ?? '';
if (!/^d\d{2}$/.test(DID)) {
  console.error(`--did 需形如 d01；收到: ${DID || '(空)'}`);
  process.exit(2);
}
const QID = arg('qid') ?? '';
if (!QID) {
  console.error('--qid 必填（数据集 questions 文件中的 qid，如 d01-q1）');
  process.exit(2);
}
const WRITE_MODE = (arg('write', 'all') ?? 'all').toLowerCase();
if (WRITE_MODE !== 'all' && WRITE_MODE !== 'trigger') {
  console.error(`--write 只支持 all 或 trigger；收到: ${WRITE_MODE}`);
  process.exit(2);
}
const OLLAMA = arg('ollama', 'http://localhost:11434') ?? 'http://localhost:11434';
const MODEL = arg('model', 'qwen3.5:4b') ?? 'qwen3.5:4b';
const SEMANTIC_TIMEOUT_MS = Number(arg('semantic-timeout', '20000'));
const DATASET_ARG = arg('dataset', 'bench/dataset/v1.0') ?? 'bench/dataset/v1.0';
const DATASET_DIR = isAbsolute(DATASET_ARG) ? DATASET_ARG : resolve(REPO_ROOT, DATASET_ARG);
const OUT_ARG = arg('out');
const OUT_PATH = OUT_ARG ? (isAbsolute(OUT_ARG) ? OUT_ARG : resolve(process.cwd(), OUT_ARG)) : null;
const LLM_MODE = SYSTEM === 'S2+';

function readJsonl<T>(path: string): T[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as T);
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function gitHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** 与 exp-a buildGmsStack 保持同一套栈与写入/检索口径（逻辑不改，只复用） */
function buildGmsStack(withLlm: boolean) {
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);

  const autoConfig: AutoMemoryConfig = {
    ...DEFAULT_AUTO_MEMORY_CONFIG,
    ...(withLlm
      ? {
          query_expand_enabled: true,
          llm_judge_enabled: WRITE_MODE !== 'all',
          llm_judge_cooldown_ms: 0,
          query_expand_cooldown_ms: 0,
        }
      : {}),
  };
  const logLines: string[] = [];
  const deps: AutoMemoryServiceDeps = {
    gradientService: gService,
    dialogWriter: writer,
    dialogRetriever: retriever,
    config: autoConfig,
    logger: (msg: string) => {
      logLines.push(msg);
    },
  };
  if (withLlm) {
    const resolved = resolveSemanticExtractorConfig({
      GMS_SEMANTIC_EXTRACT: '1',
      GMS_SEMANTIC_BASE_URL: `${OLLAMA}/v1`,
      GMS_SEMANTIC_MODEL: MODEL,
      GMS_SEMANTIC_TIMEOUT_MS: String(SEMANTIC_TIMEOUT_MS),
    });
    const extractor = new SemanticExtractor(resolved.config);
    deps.valueJudge = extractor;
    deps.queryExpander = extractor;
    deps.tagExtractor = extractor;
    const purifyHook: PurifyHook = async (item, rules) => {
      if (!rules) return null;
      try {
        const res = await extractor.purifyMemory(item, rules);
        gService.recordLlmMetric('migrate_purify', res !== null);
        return res ?? null;
      } catch (e) {
        gService.recordLlmMetric('migrate_purify', false);
        throw e;
      }
    };
    gService.setDefaultPurifyHook(purifyHook);
  }
  const service = new AutoMemoryService(deps);
  const gConfig = gService.getConfig() as unknown as Record<string, any>;
  const snapshot = {
    system: SYSTEM,
    write_mode: WRITE_MODE,
    model: LLM_MODE ? MODEL : null,
    ollama: LLM_MODE ? OLLAMA : null,
    recall_top_n: gConfig.recall_top_n ?? null,
    default_recall_top_n: gConfig.scheduler?.default_recall_top_n ?? null,
    default_recall_count: gConfig.dialog_retriever?.default_recall_count ?? null,
    max_inject_chars: autoConfig.max_inject_chars,
    entity_group_k: gConfig.scheduler?.entity_group_k ?? null,
    min_relevance_score: gConfig.min_relevance_score ?? null,
    match_thresholds: (gConfig.layers ?? []).map((l: any) => ({
      layer_id: l.layer_id,
      match_threshold: l.match_threshold,
    })),
    match_dim_weights: gConfig.layers?.[0]?.match_dim_weights ?? null,
    match_dedup_enable: gConfig.layers?.[0]?.match_dedup_enable ?? null,
    confidence_medium_prefixes: gConfig.confidence?.medium_prefixes ?? null,
    dialog_writer_trigger_mode: gConfig.dialog_writer?.trigger_mode ?? null,
    query_expand_enabled: autoConfig.query_expand_enabled,
    auto_memory_config: {
      max_inject_chars: autoConfig.max_inject_chars,
      query_expand_enabled: autoConfig.query_expand_enabled,
      llm_judge_enabled: autoConfig.llm_judge_enabled,
    },
    semantic_timeout_ms: LLM_MODE ? SEMANTIC_TIMEOUT_MS : null,
  };
  return { service, gService, retriever, autoConfig, logLines, snapshot };
}

async function main(): Promise<void> {
  const turnsPath = join(DATASET_DIR, 'dialogues', `${DID}.jsonl`);
  const questionsPath = join(DATASET_DIR, 'questions', `${DID}.questions.jsonl`);
  if (!existsSync(turnsPath)) {
    console.error(`找不到对话数据: ${turnsPath}`);
    process.exit(2);
  }
  const turns = readJsonl<Turn>(turnsPath);
  const questions = existsSync(questionsPath) ? readJsonl<Question>(questionsPath) : [];
  const question = questions.find((q) => q.qid === QID);
  if (!question) {
    console.error(
      `找不到 qid=${QID}（${questionsPath}）。可用 qid: ${questions.map((q) => q.qid).join(', ') || '(无)'}`
    );
    process.exit(2);
  }

  const stack = buildGmsStack(LLM_MODE);

  // 写入阶段：与 exp-a runSubject 相同，只回放 user 轮次（S2 无 LLM；S2+ 先提取写标签再按 write 口径写入）
  for (const t of turns) {
    if (t.role !== 'user') continue;
    const preTags = LLM_MODE ? await stack.service.extractWriteTags(t.content) : undefined;
    await stack.service.processUserMessage({
      session_id: DID,
      content: t.content,
      timestamp: t.turn,
      ...(preTags ? { pre_tags: preTags } : {}),
      ...(WRITE_MODE === 'all'
        ? { pre_write_judge: { keep: true, effective: true, reason: 'eval_write_all' } }
        : {}),
    });
  }

  // 提问阶段：与 exp-a 相同：S2+ 先语义扩展 features 再 getContext；再 wrapMemoryContext 得到 material_raw
  // eval 读取侧 §2.4：强制检索 + 要求系统自身兜底话术（fallback:true），两者与 force 解耦。
  const features = LLM_MODE
    ? await stack.service.expandQueryForRetrieval(question.question)
    : undefined;
  const res = stack.retriever.getContext(
    question.question,
    features ? { force: true, fallback: true, features } : { force: true, fallback: true }
  );
  const wrapped = res.formatted_text ? wrapMemoryContext(res.formatted_text) : '';
  let materialRaw = wrapped;
  let injectState: 'ok' | 'no_hit' | 'too_long' = 'ok';
  let skipped: string | undefined;
  if (res.total === 0) {
    // 无命中：fallback:true 时 wrapped 是系统兜底文本；仍以 no_hit 标明“系统没找到”，与 ok（有命中）区分。
    injectState = 'no_hit';
  } else if (wrapped.length > stack.autoConfig.max_inject_chars) {
    // 有命中但超预算：exp-a 同口径 material_raw 记空串（不注入），并以 too_long 区分。
    injectState = 'too_long';
    skipped = `too_long:${wrapped.length}`;
    materialRaw = '';
  } else if (!wrapped) {
    injectState = 'no_hit';
  }
  const materialSha256 = sha256(materialRaw);
  const output = {
    system: SYSTEM,
    did: DID,
    qid: QID,
    question: question.question,
    material_raw: materialRaw,
    material_sha256: materialSha256,
    empty_injection: materialRaw.length === 0,
    inject_state: injectState,
    items: res.total,
    injected_chars: materialRaw.length,
    ...(skipped ? { inject_skipped: skipped } : {}),
    config_snapshot: { ...stack.snapshot, fallback: true },
    git_commit: gitHead(),
  };
  const text = JSON.stringify(output, null, 2) + '\n';
  if (OUT_PATH) {
    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, text, 'utf8');
    console.log(
      `export-material ${SYSTEM} ${DID} ${QID}: items=${res.total} chars=${materialRaw.length} sha256=${materialSha256} -> ${OUT_PATH}`
    );
  } else {
    process.stdout.write(text);
  }
}

main().catch((err) => {
  console.error('[export-material] 失败:', err);
  process.exit(1);
});
