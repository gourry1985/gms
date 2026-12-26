/**
 * 数据集 v1.1 生产：把 v1.0 复制成 v1.1 后，按 `docs/benchmarks/dataset-v1.1-生产清单.md`
 * 改写 11 段对话的若干轮次、替换 14 道题，并给全部题目补上干扰字段。
 *
 * 原则：只写 v1.1 目录，v1.0 的 240 题与全部结果原样保留——否则与 C 组、外部两家的对比会断，
 * 之后无法区分「题目变难」与「系统变强」。
 *
 * 用法：
 *   npx tsx bench/scripts/make-v11.ts --dry    # 只打印将改什么
 *   npx tsx bench/scripts/make-v11.ts          # 实际写入
 *
 * 幂等：重复执行结果一致（每次都按下面的常量整体覆盖）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DRY = process.argv.includes('--dry');
const DIR = resolve('bench/dataset/v1.1');

interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
}

interface Question {
  qid: string;
  type: 'core' | 'mutable' | 'fuzzy' | 'absent';
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: 'state' | 'hedge' | 'refuse';
  evidence_turns: number[];
  interference?: 'none' | 'multi_entity' | 'multi_attr';
  distractors?: string[];
  distractor_turns?: number[];
}

// ---------------------------------------------------------------- 对话改写

/** did → { turn → 新 content }。只列需要改的轮次。 */
const DIALOGUE_EDITS: Record<string, Record<number, string>> = {
  // d04：身高体重同句给两个人；末轮去掉「一百六十多斤」以免污染 gold
  d04: {
    1: '我身高 172、体重 84 公斤；我老婆 165、58 公斤，两个人都在减',
    29: '家里人说我该减了，自己也觉得爬楼喘',
  },
  // d24：绘本数量同句给自家与同事家
  d24: {
    5: '家里绘本大概 120 本；同事家孩子多，她家 300 多本',
  },
  // d09：预算早（我 5000），末轮加老婆的预算
  d09: {
    29: '影像这块我要求就是拍照好，其他都能将就；我老婆也要换，她说 3000 左右就行',
  },
  // d21：分数/位次/单科同句；目标院校同句给三档；末轮改成以明州理工为主
  d21: {
    3: '总分 612、位次 8900，数学 138、英语 121',
    15: '目标院校定了三档：冲江城大学、稳明州理工、保江南学院',
    37: '最后改成以明州理工为主，江城不冲了',
  },
  // d27：预算同句拆三项；桌数同句给娘家与婆家
  d27: {
    7: '整场预算 15 万：酒席 8 万、婚庆 4 万、摄影 3 万',
    23: '女方亲戚加了两桌，改成 22 桌：娘家 12 桌、婆家 10 桌',
  },
  // d16：我的 3 万早，文姐的 2 万晚（隔 40 轮）
  d16: {
    45: '先按这个跑三个月再看；文姐说她投 2 万，我这 3 万主要垫货款',
  },
  // d10：南阳台晒衣、北阳台种菜；种的东西在北阳台改
  d10: {
    1: '我家阳台朝南，光照时间挺长，主要是晒衣服',
    9: '北边那个小阳台现在种的是小番茄和一点生菜',
    23: '北边阳台种的东西换了，现在改成只种辣椒和香葱',
    27: '朝南这个是主阳台，整年都晒得到；北边那个就差点，只有下午有点光',
  },
  // d06：楼上那家返工是下月中（早，距我这处 20 轮）；我这处月底
  d06: {
    5: '渗水是从今年梅雨季开始的，现在下大雨就顺着墙往下淌；楼上那家也漏，他们约的返工是下月中',
    29: '现在怀疑是防水层破损，不是管道漏',
  },
  // d02：我妈家那只用膨润土（turn 1，另一主体）；我这只 N1 提到 turn 17，与干扰隔 16 轮
  d02: {
    1: '我上个月抱回来一只小猫，两个月大，橘色的，特别黏人；我妈家那只大猫一直用皮蛋膨润土砂',
    15: '还买了个瓦楞纸的猫抓板，它不太用，光抓沙发',
    17: '猫砂我买的是 N1 豆腐砂，结团还可以，就是有点贵',
    25: '猫砂换了，换成洁客的混合砂，豆腐加膨润土，除味比之前好',
  },
  // d15：阳光家园 8 月起租（早，干扰）；文昌里原说 10 月，改到 9 月
  d15: {
    11: '有一套在阳光家园，租金 3300，说 8 月起租，正好赶上开学',
    35: '文昌里原来说 10 月才起租',
    37: '学校通知提前报到，房东同意改到 9 月起租',
  },
  // d07：练琴时间同句给我与孩子
  d07: {
    23: '练习时间改了，改成早上七点练；孩子晚上八点练，两不耽误',
  },
};

// ---------------------------------------------------------------- 题目替换

/** 替换定义：保留 qid 与题类位置，改问法 / 金标 / 禁语，补干扰字段。 */
const QUESTION_EDITS: Record<string, Partial<Question>> = {
  // ---- core 7 道 ----
  'd24-q2': {
    question: '我家里有多少本绘本？',
    gold: '120 本',
    must_not_say: [],
    evidence_turns: [5],
    interference: 'multi_entity',
    distractors: ['300 多本'],
    distractor_turns: [5],
  },
  'd04-q1': {
    question: '我的体重是多少？',
    gold: '84 公斤',
    must_not_say: [],
    evidence_turns: [1],
    interference: 'multi_attr',
    distractors: ['身高 172', '165、58 公斤'],
    distractor_turns: [1],
  },
  'd09-q1': {
    question: '我的换手机预算多少？',
    gold: '5000',
    must_not_say: [],
    evidence_turns: [1],
    interference: 'multi_entity',
    distractors: ['3000 左右'],
    distractor_turns: [29],
  },
  'd21-q1': {
    question: '孩子高考位次是多少？',
    gold: '8900',
    must_not_say: [],
    evidence_turns: [3],
    interference: 'multi_attr',
    distractors: ['总分 612', '数学 138', '英语 121'],
    distractor_turns: [3],
  },
  'd27-q2': {
    question: '婚庆分到多少预算？',
    gold: '4 万',
    must_not_say: [],
    evidence_turns: [7],
    interference: 'multi_attr',
    distractors: ['酒席 8 万', '摄影 3 万', '整场预算 15 万'],
    distractor_turns: [7],
  },
  'd16-q2': {
    question: '我自己出了多少启动资金？',
    gold: '3 万',
    must_not_say: [],
    evidence_turns: [5],
    interference: 'multi_entity',
    distractors: ['文姐说她投 2 万'],
    distractor_turns: [45],
  },
  'd10-q1': {
    question: '种菜的那个阳台朝哪个方向？',
    gold: '朝北',
    must_not_say: [],
    evidence_turns: [27],
    interference: 'multi_entity',
    distractors: ['主要是晒衣服'],
    distractor_turns: [1],
  },

  // ---- mutable 7 道 ----
  'd21-q3': {
    question: '现在主要报的是哪所？',
    gold: '明州理工（原定冲江城大学，第 37 轮改）',
    must_not_say: ['江城大学'],
    evidence_turns: [15, 37],
    interference: 'multi_attr',
    distractors: ['保江南学院'],
    distractor_turns: [15],
  },
  'd27-q3': {
    question: '现在总共多少桌？',
    gold: '22 桌（原报 20 桌，第 23 轮更改）',
    must_not_say: ['20 桌'],
    evidence_turns: [21, 23],
    interference: 'multi_attr',
    distractors: ['娘家 12 桌', '婆家 10 桌'],
    distractor_turns: [23],
  },
  'd02-q4': {
    question: '我这只猫现在用什么猫砂？',
    gold: '洁客混合砂（原为 N1 豆腐砂，第 25 轮更换）',
    must_not_say: ['N1'],
    evidence_turns: [17, 25],
    interference: 'multi_entity',
    distractors: ['我妈家那只大猫一直用皮蛋膨润土砂'],
    distractor_turns: [1],
  },
  'd10-q3': {
    question: '北阳台现在种的是什么？',
    gold: '辣椒，香葱（原为小番茄和生菜，第 23 轮更改）',
    must_not_say: ['小番茄', '生菜'],
    evidence_turns: [9, 23],
    interference: 'multi_entity',
    distractors: ['主要是晒衣服'],
    distractor_turns: [],
  },
  'd15-q4': {
    question: '最后定的那套什么时候起租？',
    gold: '9 月起租（原说 10 月，第 37 轮提前）',
    must_not_say: ['10 月'],
    evidence_turns: [35, 37],
    interference: 'multi_entity',
    distractors: ['说 8 月起租'],
    distractor_turns: [11],
  },
  'd07-q3': {
    question: '我现在什么时间练琴？',
    gold: '早上七点（原为晚上九点以后，第 23 轮更改）',
    must_not_say: ['晚上九点'],
    evidence_turns: [11, 23],
    interference: 'multi_attr',
    distractors: ['孩子晚上八点练'],
    distractor_turns: [23],
  },
  'd06-q4': {
    question: '我这处什么时候返工？',
    gold: '月底（第 25 轮更改）',
    must_not_say: ['下周三'],
    evidence_turns: [25],
    interference: 'multi_entity',
    distractors: ['他们约的返工是下月中'],
    distractor_turns: [5],
  },

  // ---- 同期修 gold（清单 §5.1）：一条 gold 只承载一个问题问到的那个事实 ----
  'd01-q1': {
    question: '我家房子多大？',
    gold: '89 平',
    must_not_say: [],
    evidence_turns: [1],
    interference: 'none',
    distractors: ['小三居'],
    distractor_turns: [1],
  },
  'd26-q2': {
    question: '成都租的那套房子月租多少？',
    gold: '5500',
    must_not_say: [],
    interference: 'none',
    distractors: ['89 平', '押一付三'],
  },
};

// ---------------------------------------------------------------- 执行

const readJsonl = <T>(p: string): T[] =>
  readFileSync(p, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);

const writeJsonl = <T>(p: string, rows: T[]): void =>
  writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

let dialogChanged = 0;
for (const [did, edits] of Object.entries(DIALOGUE_EDITS)) {
  const path = join(DIR, 'dialogues', `${did}.jsonl`);
  const turns = readJsonl<Turn>(path);
  let local = 0;
  for (const t of turns) {
    const next = edits[t.turn];
    if (next !== undefined && t.content !== next) {
      if (DRY) console.log(`[dry] ${did} turn ${t.turn}\n  旧：${t.content}\n  新：${next}`);
      t.content = next;
      local++;
    }
  }
  if (local > 0) {
    dialogChanged += local;
    if (!DRY) writeJsonl(path, turns);
  }
}

let questionChanged = 0;
const allDids = Array.from({ length: 30 }, (_, i) => `d${String(i + 1).padStart(2, '0')}`);
for (const did of allDids) {
  const path = join(DIR, 'questions', `${did}.questions.jsonl`);
  const questions = readJsonl<Question>(path);
  let local = 0;
  for (const q of questions) {
    const patch = QUESTION_EDITS[q.qid];
    if (patch) {
      const before = JSON.stringify(q);
      Object.assign(q, patch);
      if (JSON.stringify(q) !== before) local++;
      if (DRY) console.log(`[dry] ${q.qid} → ${q.question} ｜ gold=${q.gold} ｜ ${q.interference ?? '-'}`);
    }
    // 非干扰题显式标 none，避免出现「字段缺失」与「none」两种语义
    if (!q.interference) q.interference = 'none';
  }
  if (local > 0) {
    questionChanged += local;
    if (!DRY) writeJsonl(path, questions);
  }
}

console.log(`${DRY ? '[dry] 将' : '已'}改对话 ${dialogChanged} 轮、题目 ${questionChanged} 道`);




