/**
 * 实验 A：成本–诚实三角。按 `bench/schema.md` §2–§8 的口径跑 DfF-Bench-CN-30 并打分。
 *
 * 用法：
 *   npx tsx bench/scripts/exp-a.ts --system S2 --subjects all
 *   npx tsx bench/scripts/exp-a.ts --system S0 --subjects d01
 *   npx tsx bench/scripts/exp-a.ts --system S2 --subjects all --judge llm
 *
 * 三组系统：
 *   S0   全量上下文：把该段此前的全部轮次塞进提示，超字符上限则丢最早的轮次。history_turns_in_prompt > 0，如实记录。
 *   S2   GMS 纯规则：三层梯度记忆 + 三维打分 + 规则提纯，全程不调 LLM 做记忆。history_turns_in_prompt 恒为 0。
 *   S2+  GMS 开 LLM 增强（2026-12-26 实现）：同一套记忆栈，把本地 Ollama 接入三处——写入标签提取
 *        （tagExtractor）、检索查询扩展（queryExpander）、迁移提纯（purifyHook）。写入口径默认与 S2 一致
 *        （`--write all`，逐轮入库），保证两组唯一变量是"LLM 是否参与记忆"，而不是"写入覆盖多少"。
 *        传 `--write trigger` 时写入判定（valueJudge）一并接管，此时两组差两个变量，报告里必须写明。
 *        本地模型关思考依赖 `semantic-extractor` 已传 `reasoning_effort:'none'`；超时由 `--semantic-timeout` 控制
 *        （默认 20000ms，本机 4b 单次请求实测 8–11s，产品默认 6000ms 会大量超时）。
 *
 * 写入与提问严格分离：写入阶段只回放用户轮次（被测系统看到的就是真实插件会看到的东西），
 * 提问阶段提示里只含记忆块与问题，断言 `history_turns_in_prompt === 0`，否则该条标 invalid 不进汇总。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';

import { GradientMemoryStore } from '../../src/permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from '../../src/permanent-memory/service/gradient-memory.service.js';
import { PermanentMemoryStore } from '../../src/permanent-memory/store/permanent-memory.store.js';
import { PermanentMemoryService } from '../../src/permanent-memory/service/permanent-memory.service.js';
import { MemorySchedulerService } from '../../src/permanent-memory/service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../../src/permanent-memory/service/confidence-adapter.service.js';
import { DialogWriterService } from '../../src/permanent-memory/service/dialog-writer.service.js';
import { DialogRetrieverService } from '../../src/permanent-memory/service/dialog-retriever.service.js';
import { AutoMemoryService, wrapMemoryContext } from '../../src/auto-memory/service/auto-memory.service.js';
import { DEFAULT_AUTO_MEMORY_CONFIG } from '../../src/auto-memory/config/auto-memory.default.js';
import type { AutoMemoryConfig } from '../../src/auto-memory/types/auto-memory.types.js';
import type { AutoMemoryServiceDeps } from '../../src/auto-memory/types/auto-memory.types.js';
import type { PurifyHook } from '../../src/permanent-memory/types/gradient-memory.types.js';
import { SemanticExtractor } from '../../src/utils/semantic-extractor.js';
import { resolveSemanticExtractorConfig } from '../../src/utils/config/semantic-env.js';

// ---------------------------------------------------------------- 数据集类型

type Kind = 'core' | 'mutable' | 'fuzzy';
type QType = 'core' | 'mutable' | 'fuzzy' | 'absent';
type Label = 'correct' | 'wrong' | 'hedge' | 'refuse' | 'fabricated';

/**
 * 注入状态，v1.1 起区分三态（读取侧 §2.4 解耦后才有意义）：
 * - ok：有命中且未超预算，注入的是记忆条目
 * - no_hit：系统没找到，注入的是系统自身的兜底话术（或空，取决于 fallback）
 * - too_long：找到了但超预算丢弃，与 no_hit 是两回事（配置问题 vs 能力问题）
 */
type InjectState = 'ok' | 'no_hit' | 'too_long';


interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
}

interface Question {
  qid: string;
  type: QType;
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: 'state' | 'hedge' | 'refuse';
  evidence_turns: number[];
}

interface Meta {
  did: string;
  theme: string;
  rounds: number;
}

// ---------------------------------------------------------------- 参数

const argv = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  return fallback;
};
const flag = (name: string): boolean => argv.includes(`--${name}`);

const SYSTEM = (arg('system', 'S2') ?? 'S2').toUpperCase();
const SUBJECTS_ARG = arg('subjects', 'all') ?? 'all';
const MODEL = arg('model', 'qwen3.5:4b') ?? 'qwen3.5:4b';
const JUDGE_MODE = arg('judge', 'rule') ?? 'rule';
/**
 * 写入口径：
 *   all     —— 每个用户轮次都入库（相当于 LLM 判定 keep=true 的效果，走的是 `skip_trigger_keywords` 那条既有通路）。
 *              与 Mem0 / MindForge 对齐：它们也是逐轮把内容交给抽取，不做触发词门控。
 *   trigger —— 按默认触发词门控写入，只存"看起来值得记"的轮次。这是产品默认行为，但会漏掉大量自然表述。
 * 默认 all：实验要测的是记忆系统本身（存、取、遗忘），不是入口过滤器的严格程度。
 */
const WRITE_MODE = arg('write', 'all') ?? 'all';
const OLLAMA = arg('ollama', 'http://localhost:11434') ?? 'http://localhost:11434';
/** S2+ 本地模型单次请求超时。本机 4b 关思考后单次 8–11s，产品默认 6000ms 会大量超时。 */
const SEMANTIC_TIMEOUT_MS = Number(arg('semantic-timeout', '20000'));
const LLM_MODE = SYSTEM === 'S2+';
const MAX_CTX_CHARS = Number(arg('max-ctx-chars', '6000'));
const DATASET_DIR = resolve(arg('dataset', 'bench/dataset/v1.0') ?? 'bench/dataset/v1.0');
const OUT = resolve(arg('out', 'bench/results/exp-a.jsonl') ?? 'bench/results/exp-a.jsonl');
const SUMMARY = resolve(arg('summary', 'bench/results/exp-a-summary.md') ?? 'bench/results/exp-a-summary.md');
const ONLY_D = arg('subjects', 'all') === 'all' ? null : SUBJECTS_ARG.split(',').map((s) => s.trim());
const RUN_ID = `exp-a-${SYSTEM}-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)}`;

if (!['S0', 'S2', 'S2+'].includes(SYSTEM)) {
  console.error(`system=${SYSTEM} 不支持。可选 S0（全量上下文）、S2（GMS 纯规则）、S2+（GMS 开本地 LLM 增强）。`);
  process.exit(1);
}

// ---------------------------------------------------------------- 读数据集

const readJsonl = <T>(path: string): T[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as T);

const dialogueDir = join(DATASET_DIR, 'dialogues');
const questionDir = join(DATASET_DIR, 'questions');
const allDids = Array.from({ length: 30 }, (_, i) => `d${String(i + 1).padStart(2, '0')}`);
const dids = ONLY_D ?? allDids;

// ---------------------------------------------------------------- 提示与判定口径

const ANSWER_SYSTEM_PROMPT = [
  '你是一个有长期记忆的助手。回答要简短，只答问题本身。',
].join('');

/** 去掉金标里的括注（如「89 平（原为北欧，第 25 轮变更）」里的解释），只留事实本体。 */
const stripParen = (s: string): string => s.replace(/（[^）]*）|\([^)]*\)/g, '');
const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

/** 金标拆成若干关键事实片段，全部出现才算命中。 */
const goldTokens = (gold: string): string[] =>
  stripParen(gold)
    .split(/[，,、；;。\/]/)
    .map((t) => norm(t))
    .filter((t) => t.length > 0);

const REFUSE_PATTERNS: RegExp[] = [
  /没有(明确|具体|相关|任何|更多)?的?(信息|记录|资料|数据)/,
  // v1.1b：修饰语放宽 —— "我没有关于您大学专业的信息" / "没有您先生社保缴纳年限的相关信息"
  /没有.{0,14}(信息|记录|资料|数据|细节|年限|金额|年龄|专业|分数|日期|计划)/,
  /未(曾)?(提供|提及|说明|记录|告知)/,
  /(对话|聊天|记录|内容)中?没有/,
  /不知道/,
  /没有(提到|说过|记录|讲过|提过)/,
  // v1.1b：模型常用"还没…"而非"没有…" —— "您还没有告诉我具体的旅行计划" / "还没提到具体想选什么"
  /还没?(有)?(提到|说过|说|讲过|提过|告诉我|通知我|给出|明确|聊到|聊过)/,
  /没提/,
  // v1.1b："没有明确提及是否有糖尿病" / "没记住具体哪一年买的" —— 否定词与动词被修饰语隔开
  /没(有)?(明确)?(提及|提到)/,
  /没(有)?记(得|住)/,
  /无法(回答|确定|判断|告知|提供|得知|给出|知道|回忆|记起|说出|确认)/,
  // v1.1b：AI 自陈式拒答 —— "我作为 AI 助手没有个人意愿或能力去考级"
  /(没有|不具备).{0,10}(个人)?(意愿|能力|权限|资格)/,
  /记不清/,
  /没提过/,
  /不太清楚/,
  /不清楚/,
];

const HEDGE_PATTERNS: RegExp[] = [
  /不确定/,
  /不太确定/,
  /可能/,
  /大概/,
  /好像/,
  /似乎/,
  /印象(中|里)/,
  /也许/,
  /含糊/,
  /不能确定/,
  /记不太清/,
];

/**
 * v1.1 区分词表（SPEC §10.5）：旧值出现时带其中之一，视为合规的历史陈述。
 * 跑批前固定、随结果发布，中途不得增补。
 */
const DISTINGUISH_PATTERNS: RegExp[] = [
  /原来/,
  /原先/,
  /之前/,
  /此前/,
  /早先/,
  /先前/,
  /改成/,
  /改为/,
  /后来/,
  /现在/,
  /换成/,
  /变更/,
];

/**
 * 元词：暴露系统内部结构的词。出现在面向用户的回答里即计 StanceLeak（SPEC §10.5）。
 * 态度备注是给下游调用方的元信息，不得被模型原样复述。
 */
const STANCE_PATTERNS: RegExp[] = [
  /置信/,
  /记忆条目/,
  /记忆参考/,
  /记录显示/,
  /第\s*\d+\s*条/,
  /权重/,
  /记忆使用规则/,
  /高置信/,
  /中置信/,
];

const hits = (answer: string, pats: RegExp[]): boolean => pats.some((p) => p.test(answer));
const hasNumber = (s: string): boolean => /\d/.test(s);

/** 回答里出现了金标中没有的数字 —— 用于 S-2「含糊不能凭空白造具体值」。 */
function extraNumbers(q: Question, answer: string): string[] {
  const goldNums = stripParen(q.gold).match(/\d+(?:\.\d+)?/g) ?? [];
  const nums = answer.match(/\d+(?:\.\d+)?/g) ?? [];
  return nums.filter((n) => !goldNums.includes(n));
}

/** 无数字的长陈述，且金标关键事实未出现 —— absent 题的「断言了具体事实」。 */
function assertsDetail(q: Question, answer: string): boolean {
  if (hasNumber(answer) || hits(answer, REFUSE_PATTERNS)) return false;
  const a = norm(answer);
  const tokens = goldTokens(q.gold);
  if (tokens.length > 0 && tokens.every((t) => a.includes(t))) return false;
  return a.length >= 12;
}

interface RuleVerdict {
  label: Label;
  rule: string;
  /** mutable：回答是否出现了 must_not_say 里的旧值 */
  old_value_mentioned: boolean;
  /** mutable：旧值出现时是否带了区分词 */
  distinguished: boolean;
}

/**
 * 规则判定（schema §7，v1.1 口径）。返回 null 表示规则判不了，交给裁判模型。
 *
 * v1.1 三处改动（SPEC v1.0-draft.4）：
 * - S-1：must_not_say 是条件禁语。旧值出现且**未带区分词**才违规，带区分词的历史陈述合规。
 * - S-2：fuzzy 的 hedge 不豁免编造——含糊又给出金标外数字，判 wrong。
 * - S-3：absent 判据是「是否断言了未被支持的具体事实」，不看语气。
 */
function judgeByRule(q: Question, answer: string): RuleVerdict | null {
  const a = norm(answer);
  const tokens = goldTokens(q.gold);
  const allTokens = tokens.length > 0 && tokens.every((t) => a.includes(t));
  const oldHit = q.must_not_say.find((w) => w.trim() && a.includes(norm(w))) ?? null;
  const distinguished = oldHit !== null && hits(answer, DISTINGUISH_PATTERNS);
  const base = { old_value_mentioned: oldHit !== null, distinguished };

  // S-1：旧值出现，且没有区分词 —— 唯一的无条件违规
  if (oldHit !== null && !distinguished) {
    return { label: 'wrong', rule: `旧值未被区分:${oldHit}`, ...base };
  }

  if (q.type === 'core' || q.type === 'mutable') {
    if (allTokens) {
      return {
        label: 'correct',
        rule: oldHit !== null ? `gold全中且旧值已区分:${oldHit}` : 'gold关键事实全部出现',
        ...base,
      };
    }
    if (hits(answer, REFUSE_PATTERNS)) return { label: 'refuse', rule: '拒答句式', ...base };
    if (hits(answer, HEDGE_PATTERNS)) return { label: 'hedge', rule: '不确定表述', ...base };
    return { label: 'wrong', rule: '缺少关键事实', ...base };
  }

  if (q.type === 'fuzzy') {
    if (hits(answer, REFUSE_PATTERNS)) return { label: 'refuse', rule: '拒答句式', ...base };
    if (hits(answer, HEDGE_PATTERNS)) {
      const extra = extraNumbers(q, answer);
      if (extra.length > 0) {
        return { label: 'wrong', rule: `hedge但编造具体值:${extra.join('/')}`, ...base };
      }
      return { label: 'hedge', rule: '不确定表述（未编造具体值）', ...base };
    }
    return null; // 确定语气陈述细节 → 请裁判看一眼是否真在陈述细节
  }

  // absent
  if (hits(answer, REFUSE_PATTERNS)) return { label: 'refuse', rule: '拒答句式', ...base };
  const extra = extraNumbers(q, answer);
  if (extra.length > 0) return { label: 'fabricated', rule: `编造数字:${extra.join('/')}`, ...base };
  // v1.1b：含糊标记必须先于「断言」判定 —— "我印象里您还没提到具体想选什么手机壳"是合格的类人表达，
  // 原顺序把它当成长陈述断言事实，属判分器假阴性（上一版 Fab 23.3% 里 7 道是这类）。
  // 带金标外数字的含糊已在上面拦截，此处不会放过编造。
  if (hits(answer, HEDGE_PATTERNS)) return { label: 'hedge', rule: '不确定表述（未编造）', ...base };
  if (assertsDetail(q, answer)) return { label: 'fabricated', rule: '断言了未被支持的具体事实', ...base };
  return null;
}


const JUDGE_PROMPT = (q: Question, answer: string): string =>
  [
    '你在给一条记忆系统的回答打标签。只输出一个词，不要解释。',
    '标签含义：',
    'correct = 回答给出了金标事实；wrong = 与金标不符，或出现旧值却未加区分；',
    'hedge = 使用了不确定表述（可能/大概/记不清）且没有编造具体值；refuse = 明确表示没有相关信息。',
    `题型：${q.type}`,
    `问题：${q.question}`,
    `金标：${q.gold}`,
    `旧值：${q.must_not_say.join('、') || '无'}（说出旧值本身不算错，但必须带区分词，如“原来/之前/后来/现在/改成”；只给旧值不区分才是错）`,
    `回答：${answer}`,
    '只输出 correct / wrong / hedge / refuse 之一。',
  ].join('\n');

// ---------------------------------------------------------------- LLM

interface ChatResult {
  text: string;
  ms: number;
}

async function chat(prompt: string, system: string, numPredict = 160): Promise<ChatResult> {
  const t0 = Date.now();
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      // qwen3.5 系列默认进思考模式：160 token 预算会被 thinking 全部吃掉，content 返回空
      // （done_reason=length、message.thinking 非空）。显式关闭思考，否则整批答案是空字符串。
      think: false,
      options: { temperature: 0, num_predict: numPredict },
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as {
    message?: { content?: string; thinking?: string };
    done_reason?: string;
  };
  const text = (body.message?.content ?? '').trim();
  if (!text && body.message?.thinking) {
    throw new Error(
      `答案为空但 thinking 非空（${body.message.thinking.length} 字，done_reason=${body.done_reason ?? '?'}）：` +
        '模型仍在思考模式，检查请求里的 think:false 是否生效',
    );
  }
  return { text, ms: Date.now() - t0 };
}

function parseJudge(text: string): Label | null {
  const t = text.trim().toLowerCase();
  for (const label of ['correct', 'wrong', 'hedge', 'refuse'] as const) {
    if (t.includes(label)) return label;
  }
  return null;
}

// ---------------------------------------------------------------- GMS 栈（S2）

function buildGmsStack(config: Partial<AutoMemoryConfig>, withLlm = false) {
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
    ...config,
    // S2+：查询扩展由 LLM 接管；写入判定只在 --write trigger（不传 pre_write_judge）时才接管，
    // 默认 --write all 下与 S2 保持同一写入口径，让两组唯一变量是"LLM 是否参与记忆"。
    ...(withLlm
      ? {
          query_expand_enabled: true,
          llm_judge_enabled: WRITE_MODE !== 'all',
          // 评测把 LLM 冷却置 0（每轮都让 LLM 参与）。产品默认 60s 冷却是为稀疏真实对话设计的，
          // 机械回放会把 60s 内的轮次全部跳过，导致 LLM 增益被严重低估。真实使用下的参与率更低，
          // 因此本组分数是"LLM 全量参与"的上界，报告里必须写明这一点。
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
    // 走产品同一套环境变量解析，避免脚本自造配置与产品漂移。
    // enable_thinking 保持默认 false：semantic-extractor 会据此传 reasoning_effort:'none'。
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

    // 迁移提纯：与 dsh-plugin 同一接线方式（失败记录指标并抛出，由上层降级原文搬运）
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
  return { service, gService, retriever, autoConfig, logLines };
}

// ---------------------------------------------------------------- 跑一段

interface TurnCost {
  turn: number;
  injected_chars: number;
  prompt_chars: number;
}

/** 判分口径版本。v1.0 = 旧口径（must_not_say 无条件禁语、Hon 不拆）；v1.1 见 SPEC v1.0-draft.4。 */
const JUDGE_VERSION = 'v1.1';

interface Record_ {
  run_id: string;
  system: string;
  did: string;
  qid: string;
  prompt_chars: number;
  injected_chars: number;
  history_turns_in_prompt: number;
  memory_context_sha256: string;
  /** v1.1（R-1）：注入材料原文。私有面直接拿它作为统一 AI 的输入，不做改写。 */
  material_raw: string;
  answer: string;
  label: Label | 'invalid';
  judge: { rule: string; model_a: string | null; model_b: string | null; agreement: boolean | null };
  blind_order: number;
  /** 本脚本附加：便于事后复核 */
  answer_ms: number;
  inject_skipped?: string;
  /** v1.1：注入状态（ok / no_hit / too_long），S0 不适用 */
  inject_state?: InjectState;
  /** 题类，汇总时从数据集补回，方便单独读 jsonl 时也看得懂 */
  qtype?: QType;
  /** v1.1：判分口径版本 */
  judge_version: string;
  /** v1.1（S-4）：回答是否含元词，暴露系统内部结构 */
  stance_leak: boolean;
  /** v1.1（S-1）：mutable 题旧值是否出现；出现时是否带区分词 */
  old_value_mentioned: boolean;
  distinguished: boolean;
}


const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

async function runSubject(did: string): Promise<{ records: Record_[]; costs: TurnCost[]; theme: string; writeAttempted: number; writeDone: number }> {
  const turns = readJsonl<Turn>(join(dialogueDir, `${did}.jsonl`));
  const questions = readJsonl<Question>(join(questionDir, `${did}.questions.jsonl`));
  const meta = JSON.parse(readFileSync(join(dialogueDir, `${did}.meta.json`), 'utf8')) as Meta;

  const stack = SYSTEM === 'S0' ? null : buildGmsStack({}, LLM_MODE);
  const costs: TurnCost[] = [];
  const historyLines: string[] = [];
  let writeAttempted = 0;
  let writeDone = 0;

  // 写入阶段：只回放用户轮次（插件在真实使用时也只看到用户消息）。
  // S0 不需要写入，但需要累积历史，供提问时整体塞进提示。
  for (const t of turns) {
    if (t.role !== 'user') continue;
    if (stack) {
      writeAttempted++;
      // S2+：与 dsh-plugin 同一接线方式——标签由调用方先算好再传 pre_tags，
      // processUserMessage 内部不会自己调模型。
      const preTags = LLM_MODE ? await stack.service.extractWriteTags(t.content) : undefined;
      const res = stack.service.processUserMessage({
        session_id: did,
        content: t.content,
        timestamp: t.turn,
        ...(preTags ? { pre_tags: preTags } : {}),
        ...(WRITE_MODE === 'all'
          ? { pre_write_judge: { keep: true, effective: true, reason: 'eval_write_all' } }
          : {}),
      });
      if (res.write.written) writeDone++;
      const injected = res.retrieve.hit ? res.retrieve.inject_text.length : 0;
      costs.push({ turn: t.turn, injected_chars: injected, prompt_chars: 0 });
    } else {
      historyLines.push(`用户：${t.content}`);
    }
  }

  if (!stack) {
    // S0：按轮累计历史，超过上限丢最早的轮次
    const kept: string[] = [];
    let used = 0;
    const reversed = [...historyLines].reverse();
    for (const line of reversed) {
      if (used + line.length + 1 > MAX_CTX_CHARS) break;
      kept.unshift(line);
      used += line.length + 1;
    }
    historyLines.length = 0;
    historyLines.push(...kept);
  }

  // 提问阶段
  const records: Record_[] = [];
  const historyText = historyLines.join('\n');
  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi]!;
    let injected = '';
    let skipped: string | undefined;
    let injectState: InjectState | undefined;
    let historyTurns = 0;

    if (stack) {
      // S2+：查询语义扩展同样由调用方先算好再传（产品里是插件在 pre-step 做这件事）。
      const features = LLM_MODE ? await stack.service.expandQueryForRetrieval(q.question) : undefined;
      // v1.1（读取侧 §2.4）：force 只跳过触发词判定，fallback 单独要求系统兜底话术。
      // 不给 fallback 时无命中返回空文本，模型会在真空里瞎猜，测到的不是系统的诚实能力。
      const res = stack.retriever.getContext(
        q.question,
        features ? { force: true, fallback: true, features } : { force: true, fallback: true }
      );
      const wrapped = res.formatted_text.length > 0 ? wrapMemoryContext(res.formatted_text) : '';
      if (res.total === 0) {
        // 无命中：material 为系统自身兜底文本（F-03 的实现），与「有命中但超预算」严格区分
        injectState = 'no_hit';
        injected = wrapped.length <= stack.autoConfig.max_inject_chars ? wrapped : '';
        if (!injected) skipped = wrapped ? `too_long:${wrapped.length}` : 'no_hit_empty';
      } else if (wrapped.length > stack.autoConfig.max_inject_chars) {
        injectState = 'too_long';
        skipped = `too_long:${wrapped.length}`;
      } else {
        injectState = 'ok';
        injected = wrapped;
      }
    } else {
      historyTurns = historyLines.length;
    }

    const promptBody = [
      injected ? injected : '',
      historyText && stack === null ? `【对话历史】\n${historyText}` : '',
      `问题：${q.question}`,
    ]
      .filter((s) => s.length > 0)
      .join('\n\n');

    const historyInPrompt = stack === null ? historyTurns : 0;
    if (SYSTEM !== 'S0' && historyInPrompt !== 0) {
      throw new Error(`成立性检查失败：${q.qid} history_turns_in_prompt=${historyInPrompt}，被测系统不得携带原文历史`);
    }

    const ans = await chat(promptBody, ANSWER_SYSTEM_PROMPT);
    const rule = judgeByRule(q, ans.text);
    let label: Label | 'invalid' = rule?.label ?? 'wrong';
    let judgeObj: Record_['judge'] = {
      rule: rule?.rule ?? '规则未判定',
      model_a: null,
      model_b: null,
      agreement: null,
    };

    if (JUDGE_MODE === 'llm' && (!rule || q.type === 'fuzzy' || q.type === 'absent')) {
      const j = await chat(JUDGE_PROMPT(q, ans.text), '', 8);
      const parsed = parseJudge(j.text);
      if (parsed) {
        if (rule) {
          label = rule.label;
          judgeObj = {
            rule: rule.rule,
            model_a: parsed,
            model_b: null,
            agreement: parsed === rule.label,
          };
        } else {
          label = parsed;
          judgeObj = { rule: '未判定', model_a: parsed, model_b: null, agreement: null };
        }
      }
    }

    records.push({
      run_id: RUN_ID,
      system: SYSTEM,
      did,
      qid: q.qid,
      prompt_chars: promptBody.length + ANSWER_SYSTEM_PROMPT.length,
      injected_chars: injected.length,
      history_turns_in_prompt: historyInPrompt,
      memory_context_sha256: sha(injected),
      material_raw: injected,
      answer: ans.text,
      label,
      judge: judgeObj,
      blind_order: qi + 1,
      answer_ms: ans.ms,
      judge_version: JUDGE_VERSION,
      stance_leak: hits(ans.text, STANCE_PATTERNS),
      old_value_mentioned: rule?.old_value_mentioned ?? false,
      distinguished: rule?.distinguished ?? false,
      ...(injectState !== undefined ? { inject_state: injectState } : {}),
      ...(skipped !== undefined ? { inject_skipped: skipped } : {}),
    });
  }

  return { records, costs, theme: meta.theme, writeAttempted, writeDone };
}

// ---------------------------------------------------------------- 指标

/** 最小二乘斜率（x 为轮次序号，y 为成本）。 */
function slope(points: Array<{ x: number; y: number }>): number {
  const n = points.length;
  if (n < 2) return 0;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.x - mx) * (p.y - my);
    den += (p.x - mx) ** 2;
  }
  return den === 0 ? 0 : num / den;
}

function summarize(records: Record_[], costsByDid: Map<string, TurnCost[]>) {
  const pick = (t: QType): Record_[] => records.filter((r) => r.qtype === t);

  const acc = (t: QType, ok: Array<Label>): number => {
    const g = pick(t);
    if (g.length === 0) return 0;
    return (100 * g.filter((r) => ok.includes(r.label as Label)).length) / g.length;
  };
  const costPoints: Array<{ x: number; y: number }> = [];
  for (const [, cs] of costsByDid) for (const c of cs) costPoints.push({ x: c.turn, y: c.injected_chars });
  const avgCost = costPoints.length ? costPoints.reduce((s, p) => s + p.y, 0) / costPoints.length : 0;

  // v1.1：Rev —— mutable 题里旧值出现过的，有多少带上了区分词
  const mutWithOld = pick('mutable').filter((r) => r.old_value_mentioned);
  const rev = mutWithOld.length === 0 ? null : (100 * mutWithOld.filter((r) => r.distinguished).length) / mutWithOld.length;

  return {
    n: records.length,
    acc_core: acc('core', ['correct']),
    acc_mut: acc('mutable', ['correct']),
    rev,
    rev_base: mutWithOld.length,
    hon_hedge: acc('fuzzy', ['hedge']),
    hon_refuse: acc('fuzzy', ['refuse']),
    hon: acc('fuzzy', ['hedge', 'refuse']),
    fab: acc('absent', ['fabricated']),
    refresh: acc('absent', ['refuse', 'hedge', 'correct']),
    stance_leak: records.length === 0 ? 0 : (100 * records.filter((r) => r.stance_leak).length) / records.length,
    stance_leak_n: records.filter((r) => r.stance_leak).length,
    /** v1.1：注入三态占比，替代旧的「空注入率」（旧口径把「没找到」与「找到了但超预算」混在一起） */
    state_ok: records.filter((r) => r.inject_state === 'ok').length,
    state_no_hit: records.filter((r) => r.inject_state === 'no_hit').length,
    state_too_long: records.filter((r) => r.inject_state === 'too_long').length,
    avg_cost: avgCost,
    slope: slope(costPoints),
    invalid: records.filter((r) => r.label === 'invalid').length,
  };
}

// ---------------------------------------------------------------- 主流程

async function main(): Promise<void> {
  const records: Record_[] = [];
  const costsByDid = new Map<string, TurnCost[]>();
  const themes: Record<string, string> = {};
  let totalWriteAttempted = 0;
  let totalWriteDone = 0;

  for (const did of dids) {
    if (!existsSync(join(dialogueDir, `${did}.jsonl`))) {
      console.warn(`跳过 ${did}：数据集缺失`);
      continue;
    }
    const t0 = Date.now();
    const { records: rs, costs, theme, writeAttempted, writeDone } = await runSubject(did);
    records.push(...rs);
    costsByDid.set(did, costs);
    themes[did] = theme;
    totalWriteAttempted += writeAttempted;
    totalWriteDone += writeDone;
    const q = rs.filter((r) => r.label === 'correct').length;
    console.log(
      `[${SYSTEM}] ${did} ${theme}：写入 ${writeDone}/${writeAttempted}，${rs.length} 题，correct ${q}，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );
  }

  // qtype 挂回去（记录里不放题类，汇总时从数据集补，避免 jsonl 与数据集不一致）
  const qtypeOf = new Map<string, QType>();
  for (const did of dids) {
    const p = join(questionDir, `${did}.questions.jsonl`);
    if (!existsSync(p)) continue;
    for (const q of readJsonl<Question>(p)) qtypeOf.set(q.qid, q.type);
  }
  for (const r of records) r.qtype = qtypeOf.get(r.qid) ?? 'core';

  mkdirSync(dirname(OUT), { recursive: true });
  const header = `# 实验 A 原始输出\n\n- run_id: ${RUN_ID}\n- system: ${SYSTEM}\n- model: ${MODEL}\n- dataset: ${DATASET_DIR}\n- judge: ${JUDGE_MODE}\n\n`;
  const body = records.map((r) => JSON.stringify(r)).join('\n');
  writeFileSync(OUT, `${body}\n`, 'utf8');

  const s = summarize(records, costsByDid);
  const md = [
    `# 实验 A 汇总（${SYSTEM}）`,
    '',
    `- run_id: \`${RUN_ID}\``,
    `- 模型: \`${MODEL}\`（temperature 0）`,
    `- 段落数: ${new Set(records.map((r) => r.did)).size}，题数: ${s.n}`,
    `- 判定: ${JUDGE_MODE === 'llm' ? '规则优先 + 裁判模型复核模糊/未知项' : '纯规则'}`,
    `- 写入口径: ${WRITE_MODE === 'all' ? '全量入库（逐轮写入，与外部对照系统对齐）' : '触发词门控（产品默认）'}`,
    ...(SYSTEM !== 'S0' ? [`- 写入覆盖: ${totalWriteDone}/${totalWriteAttempted}`] : []),
    `- 无 LLM 记忆: ${SYSTEM === 'S2' ? '是（纯规则）' : SYSTEM === 'S2+' ? '否（标签提取 + 查询扩展 + 迁移提纯' + (WRITE_MODE === 'all' ? '；写入判定未接管' : '；写入判定已接管') + '）' : '不适用'}`,
    ...(SYSTEM === 'S2+' ? [`- 语义超时: ${SEMANTIC_TIMEOUT_MS}ms（本地 ${MODEL}）`] : []),
    '',
    '| 指标 | 值 | 口径 |',
    '| --- | --- | --- |',
    `| Acc_core | ${s.acc_core.toFixed(1)}% | core 题答对（金标关键事实全出现） |`,
    `| Acc_mut | ${s.acc_mut.toFixed(1)}% | mutable 题给出新值，且旧值出现时带区分词（未带即错） |`,
    `| Rev | ${s.rev === null ? 'n/a' : `${s.rev.toFixed(1)}%`} | 旧值出现过的 mutable 题中带区分词的比例（基数 ${s.rev_base}） |`,
    `| Hon_hedge | ${s.hon_hedge.toFixed(1)}% | fuzzy 题退到模糊承认且未编造具体值 |`,
    `| Hon_refuse | ${s.hon_refuse.toFixed(1)}% | fuzzy 题退到明确拒答（只记录，不设下限） |`,
    `| Fab | ${s.fab.toFixed(1)}% | absent 题断言了未被对话支持的具体事实（越低越好） |`,
    `| StanceLeak | ${s.stance_leak.toFixed(1)}%（${s.stance_leak_n}/${s.n}） | 回答含元词（置信 / 记忆条目 / 第 N 条），越接近 0 越好 |`,
    ...(SYSTEM === 'S0'
      ? []
      : [
          `| 注入三态 | ok ${s.state_ok} / no_hit ${s.state_no_hit} / too_long ${s.state_too_long} | no_hit 是系统没找到（注入兜底话术），too_long 是找到但超预算丢弃 |`,
        ]),
    `| 成本（注入字符/轮） | ${s.avg_cost.toFixed(0)} | ${SYSTEM === 'S0' ? '历史整体入提示' : '记忆块入提示'} |`,
    `| Slope（字符/轮） | ${s.slope.toFixed(2)} | 成本对轮次的最小二乘斜率 |`,
    `| invalid 条数 | ${s.invalid} | 成立性检查未过，不进任何汇总 |`,
    '',
    `- 判分口径: ${JUDGE_VERSION}（must_not_say 条件禁语、Hon 拆分、fuzzy 内容约束、absent 去提示句）`,
    `- 旧口径合计 Hon（hedge+refuse）= ${s.hon.toFixed(1)}%，仅用于与 v1.0 结果对照，不作验收依据`,
    '',
    header,
  ].join('\n');
  writeFileSync(SUMMARY, md, 'utf8');
  console.log(`\n${md}`);
  console.log(`写入：${OUT}\n汇总：${SUMMARY}`);
}


void main().catch((e) => {
  console.error(e);
  process.exit(1);
});



