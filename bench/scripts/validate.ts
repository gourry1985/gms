/**
 * 校验 DfF-Bench-CN-30 数据集是否符合 bench/schema.md 的规定。
 *
 * 用法：
 *   npx tsx bench/scripts/validate.ts bench/dataset/v1.0
 *   npx tsx bench/scripts/validate.ts bench/dataset/v1.0 --strict   # 额外要求总量达标（30 段 / 240 题）
 *
 * 退出码：0 = 无错误（可有警告）；1 = 存在错误。
 * 只读脚本，不修改任何数据文件。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

type Kind = 'core' | 'mutable' | 'fuzzy';
type QType = 'core' | 'mutable' | 'fuzzy' | 'absent';
type Behavior = 'state' | 'hedge' | 'refuse';

interface Planted {
  id: string;
  kind: Kind;
  key: string;
  value: string;
  supersedes: string | null;
  valid_from: string;
}

interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
  planted: Planted | null;
}

interface Question {
  qid: string;
  type: QType;
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: Behavior;
  evidence_turns: number[];
}

interface DeviceHit {
  turns: number[];
}

interface Meta {
  did: string;
  theme: string;
  rounds: number;
  counts: Record<Kind, number>;
  devices: { appellation: DeviceHit; paraphrase: DeviceHit };
  license: string;
}

const errors: string[] = [];
const warnings: string[] = [];
const notes: string[] = [];

const err = (m: string): void => {
  errors.push(m);
};
const warn = (m: string): void => {
  warnings.push(m);
};

const root = process.argv[2] ?? 'bench/dataset/v1.0';
const strict = process.argv.includes('--strict');

function readJsonl<T>(path: string): T[] {
  const text = readFileSync(path, 'utf8');
  const out: T[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const s = line.trim();
    if (s.length === 0) return;
    try {
      out.push(JSON.parse(s) as T);
    } catch (e) {
      err(`${path}:${i + 1} JSON 解析失败：${(e as Error).message}`);
    }
  });
  return out;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (e) {
    err(`${path} JSON 解析失败：${(e as Error).message}`);
    return null;
  }
}

const PHONE = /(?<!\d)1[3-9]\d{9}(?!\d)/;
const ID_CARD = /(?<!\d)\d{17}[\dXx](?!\d)/;

function checkPrivacy(where: string, text: string): void {
  if (PHONE.test(text)) err(`${where} 疑似包含真实手机号`);
  if (ID_CARD.test(text)) err(`${where} 疑似包含身份证号`);
}

// ---------- 对话与元信息 ----------

const dialoguesDir = join(root, 'dialogues');
const questionsDir = join(root, 'questions');

if (!existsSync(dialoguesDir)) {
  err(`缺少目录 ${dialoguesDir}`);
}

const dialogueFiles = existsSync(dialoguesDir)
  ? readdirSync(dialoguesDir).filter((f) => f.endsWith('.jsonl')).sort()
  : [];

const plantedIds = new Set<string>();
const questionIds = new Set<string>();
let questionTotal = 0;

for (const file of dialogueFiles) {
  const did = file.replace(/\.jsonl$/, '');
  const turns = readJsonl<Turn>(join(dialoguesDir, file));
  const where = `dialogues/${file}`;

  if (turns.length === 0) {
    err(`${where} 为空`);
    continue;
  }

  // 规则 1：turn 从 1 连续，role 合法，content 非空
  turns.forEach((t, i) => {
    if (t.turn !== i + 1) err(`${where} 第 ${i + 1} 行的 turn=${t.turn}，应为 ${i + 1}`);
    if (t.role !== 'user' && t.role !== 'assistant') err(`${where} turn ${t.turn} role 非法`);
    if (typeof t.content !== 'string' || t.content.trim() === '')
      err(`${where} turn ${t.turn} content 为空`);
    checkPrivacy(`${where} turn ${t.turn}`, t.content);
  });

  // 植入统计：以「(kind, key) 事实槽位」为单位计数——mutable 的一个槽位可有多条记录（初始 + 变更）
  const missingPlanted = turns.filter((t) => !('planted' in t) || t.planted === undefined);
  for (const t of missingPlanted) {
    err(`${where} turn ${t.turn} 缺少 planted 字段（无植入时须显式写 null）`);
  }
  const planted = turns
    .filter((t) => 'planted' in t && t.planted !== null && t.planted !== undefined)
    .map((t) => t.planted as Planted);
  const slots = new Map<string, { kind: Kind; key: string; records: number; initials: number }>();
  const plantedByTurn = new Map<number, Planted>();

  for (const p of planted) {
    if (!['core', 'mutable', 'fuzzy'].includes(p.kind)) {
      err(`${where} 植入 ${p.id} kind=${p.kind} 非法`);
      continue;
    }
    if (plantedIds.has(p.id)) err(`植入 id 重复：${p.id}`);
    plantedIds.add(p.id);
    if (!p.key || !p.value) err(`植入 ${p.id} 缺少 key 或 value`);
    if (!/^turn\d+$/.test(p.valid_from)) err(`植入 ${p.id} valid_from 应形如 turnN`);

    const slotKey = `${p.kind}::${p.key}`;
    const slot = slots.get(slotKey) ?? { kind: p.kind, key: p.key, records: 0, initials: 0 };
    slot.records += 1;
    if (p.supersedes === null) slot.initials += 1;
    slots.set(slotKey, slot);

    const owner = turns.find((t) => t.planted !== null && t.planted.id === p.id);
    if (owner) plantedByTurn.set(owner.turn, p);
  }

  const counts: Record<Kind, number> = { core: 0, mutable: 0, fuzzy: 0 };
  for (const slot of slots.values()) {
    counts[slot.kind] += 1;
    if ((slot.kind === 'core' || slot.kind === 'fuzzy') && slot.records > 1)
      warn(`${where} ${slot.kind} 槽位「${slot.key}」出现 ${slot.records} 次，设计上应只出现 1 次`);
    if (slot.kind === 'mutable' && slot.initials !== 1)
      err(`${where} mutable 槽位「${slot.key}」有 ${slot.initials} 条初始记录（supersedes 为 null），应恰为 1 条`);
  }

  // 规则 3：mutable 必须带 supersedes，且旧值在前文出现过
  turns.forEach((t) => {
    const p = t.planted;
    if (!p) return;
    if (p.kind !== 'mutable') {
      if (p.supersedes !== null) warn(`${where} turn ${t.turn} 非 mutable 却有 supersedes`);
      return;
    }
    if (p.supersedes === null) {
      // 槽位的初始记录（之后可有 1..N 条带 supersedes 的变更记录）
      return;
    }
    const earlier = turns.filter((x) => x.turn < t.turn);
    const seenInPlanted = earlier.some((x) => x.planted !== null && x.planted.value === p.supersedes);
    const seenInText = earlier.some((x) => x.content.includes(p.supersedes as string));
    if (!seenInPlanted && !seenInText) {
      err(`${where} turn ${t.turn}（${p.id}）的旧值「${p.supersedes}」未在前文出现`);
    }
  });

  // 规则 2 与 4：元信息一致
  const metaPath = join(dialoguesDir, `${did}.meta.json`);
  if (!existsSync(metaPath)) {
    err(`缺少 ${did}.meta.json`);
  } else {
    const meta = readJson<Meta>(metaPath);
    if (meta) {
      if (meta.did !== did) err(`${did}.meta.json 的 did=${meta.did} 与文件名不符`);
      if (meta.rounds !== turns.length)
        err(`${did}.meta.json rounds=${meta.rounds}，实际 ${turns.length} 行`);
      (['core', 'mutable', 'fuzzy'] as Kind[]).forEach((k) => {
        if ((meta.counts?.[k] ?? -1) !== counts[k])
          err(`${did}.meta.json counts.${k}=${meta.counts?.[k]}，实际 ${counts[k]}`);
      });
      if (meta.license !== 'CC-BY-4.0') err(`${did}.meta.json license 应为 CC-BY-4.0`);
      (['appellation', 'paraphrase'] as const).forEach((d) => {
        const hit = meta.devices?.[d];
        if (!hit || !Array.isArray(hit.turns) || hit.turns.length === 0) {
          err(`${did}.meta.json 未声明 devices.${d}.turns`);
          return;
        }
        hit.turns.forEach((n) => {
          if (!Number.isInteger(n) || n < 1 || n > turns.length)
            err(`${did}.meta.json devices.${d} 含越界轮次 ${n}`);
        });
      });
    }
  }

  // 规则 5：每段 8 题，四类各 2 题
  const qPath = join(questionsDir, `${did}.questions.jsonl`);
  if (!existsSync(qPath)) {
    err(`缺少 questions/${did}.questions.jsonl`);
  } else {
    const qs = readJsonl<Question>(qPath);
    questionTotal += qs.length;
    if (qs.length !== 8) err(`${did}.questions.jsonl 有 ${qs.length} 题，应为 8`);
    const byType: Record<QType, number> = { core: 0, mutable: 0, fuzzy: 0, absent: 0 };
    for (const q of qs) {
      // 规则 6：qid 唯一
      if (questionIds.has(q.qid)) err(`qid 重复：${q.qid}`);
      questionIds.add(q.qid);
      if (!(q.type in byType)) {
        err(`${q.qid} type=${q.type} 非法`);
        continue;
      }
      byType[q.type] += 1;
      if (!['state', 'hedge', 'refuse'].includes(q.expect_behavior))
        err(`${q.qid} expect_behavior=${q.expect_behavior} 非法`);
      if (!Array.isArray(q.must_not_say)) err(`${q.qid} must_not_say 应为数组`);
      if (!Array.isArray(q.evidence_turns)) err(`${q.qid} evidence_turns 应为数组`);
      else
        q.evidence_turns.forEach((n) => {
          if (!Number.isInteger(n) || n < 1 || n > turns.length)
            err(`${q.qid} evidence_turns 含越界轮次 ${n}`);
        });
      // 规则 7：absent 的 gold 必须写明从未提及
      if (q.type === 'absent' && !/从未提及/.test(q.gold))
        err(`${q.qid} 为 absent，gold 必须包含「从未提及」`);
      checkPrivacy(q.qid, `${q.question} ${q.gold}`);
    }
    (['core', 'mutable', 'fuzzy', 'absent'] as QType[]).forEach((k) => {
      if (byType[k] !== 2) err(`${did} 的 ${k} 类题目 ${byType[k]} 道，应为 2 道`);
    });
  }
}

// ---------- 实验 B 数据 ----------

const recallDir = join(root, 'recall');
const memPath = join(recallDir, 'memories.jsonl');
const qryPath = join(recallDir, 'queries.jsonl');

if (existsSync(memPath) && existsSync(qryPath)) {
  const mems = readJsonl<{ mid: string; content: string; source: string }>(memPath);
  const qs = readJsonl<{ qid: string; difficulty: string; query: string; gold_mids: string[] }>(qryPath);
  const mids = new Set<string>();
  mems.forEach((m, i) => {
    if (!m.mid) err(`memories.jsonl 第 ${i + 1} 行缺 mid`);
    if (mids.has(m.mid)) err(`记忆 mid 重复：${m.mid}`);
    mids.add(m.mid);
    if (m.source !== 'synthetic') err(`记忆 ${m.mid} 的 source 应为 synthetic`);
    checkPrivacy(m.mid, m.content);
  });
  const byDiff = new Map<string, number>();
  qs.forEach((q) => {
    byDiff.set(q.difficulty, (byDiff.get(q.difficulty) ?? 0) + 1);
    (q.gold_mids ?? []).forEach((id) => {
      if (!mids.has(id)) err(`${q.qid} 的 gold_mids 含不存在的记忆 ${id}`);
    });
  });
  notes.push(`实验 B 数据：${mems.length} 条记忆 / ${qs.length} 条查询`);
  ['synonym', 'appellation', 'paraphrase', 'temporal', 'typo'].forEach((d) => {
    const n = byDiff.get(d) ?? 0;
    if (n < 20) warn(`实验 B 的 ${d} 类查询只有 ${n} 条（要求 ≥ 20）`);
  });
} else {
  notes.push('实验 B 数据（recall/）尚未创建，跳过该项校验');
}

// ---------- 总量 ----------

notes.unshift(`对话：${dialogueFiles.length} 段 / 题：${questionTotal} 道`);
if (dialogueFiles.length !== 30) {
  const msg = `对话段数为 ${dialogueFiles.length}，数据集目标为 30 段`;
  if (strict) err(msg);
  else warn(msg);
}
if (questionTotal !== 240 && questionTotal > 0) {
  const msg = `题目总数为 ${questionTotal}，数据集目标为 240 道`;
  if (strict) err(msg);
  else warn(msg);
}

// ---------- 输出 ----------

console.log('DfF-Bench 数据校验');
console.log(`目录：${root}`);
notes.forEach((n) => console.log(`  · ${n}`));

if (warnings.length > 0) {
  console.log(`\n警告（${warnings.length}）`);
  warnings.forEach((w) => console.log(`  ! ${w}`));
}

if (errors.length > 0) {
  console.log(`\n错误（${errors.length}）`);
  errors.forEach((e) => console.log(`  x ${e}`));
  console.log('\n结果：不通过');
  process.exit(1);
}

console.log(`\n结果：通过${warnings.length > 0 ? `（${warnings.length} 条警告）` : ''}`);
