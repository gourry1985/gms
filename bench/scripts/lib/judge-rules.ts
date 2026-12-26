/**
 * 判分规则（公共面 `exp-a.ts` 与私有面 `private-eval.ts` 共用同一份）。
 *
 * 抽出的原因：两层的「标签」必须同口径——公共面说某题正确/编造，私有面拿同一套词表判，
 * 结论才可横向对照。词表在两边各写一份迟早漂移。
 *
 * 口径版本：v1.1c（SPEC v1.0-draft.4 + 2026-12-26 三处假阴性修正）
 * - S-1：`must_not_say` 是条件禁语，旧值出现且未带区分词才违规
 * - S-2：fuzzy 的含糊不豁免编造（含糊且给出金标外数字 → wrong）
 * - S-3：absent 判「是否断言了未被支持的具体事实」，不看语气
 * - v1.1b：absent 分支含糊标记先于断言判定；拒答句式补「还没提到 / 没有明确提及 / 没记住」等
 * - v1.1c：金标命中增加去结构虚词（的 / 了 / 是）的二级比对，修中文虚词插入导致的假阴性；词表不动
 *
 * 已知未修：区分词表里没有「原定 / 原本」，回答「原定半年后，但下周复查」这类显式标注旧值的表达仍判错（d25-q4）。
 * 该词表按下文规则不得中途增补，故留作既有口径局限，随结果发布时点名。
 *
 * 注意：`DISTINGUISH_PATTERNS` 是跑批前固定、随结果发布、中途不得增补的区分词表（SPEC §10.5）。
 */

export type Kind = 'core' | 'mutable' | 'fuzzy';
export type QType = 'core' | 'mutable' | 'fuzzy' | 'absent';
export type Label = 'correct' | 'wrong' | 'hedge' | 'refuse' | 'fabricated';

export interface Question {
  qid: string;
  type: QType;
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: 'state' | 'hedge' | 'refuse';
  evidence_turns: number[];
  /** v1.1（Q-4）：干扰题字段。非干扰题 `interference` 为 `none` 或无该字段。 */
  interference?: 'none' | 'multi_entity' | 'multi_attr';
  distractors?: string[];
  distractor_turns?: number[];
}

/** 去掉金标里的括注（如「89 平（原为北欧，第 25 轮变更）」里的解释），只留事实本体。 */
export const stripParen = (s: string): string => s.replace(/（[^）]*）|\([^)]*\)/g, '');
export const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

/**
 * v1.1c：中文虚词插入会让金标子串失配 —— 金标「洁客混合砂」，回答「洁客的混合砂」整串不包含。
 * 这是字符串比对的实现缺陷，不是评分口径放宽；只在比对层去掉结构虚词「的 / 了 / 是」，词表一律不动。
 * 仅用于 core / mutable 的金标命中判定。
 */
export const softNorm = (s: string): string => norm(s).replace(/[的了是]/g, '');

/** 金标拆成若干关键事实片段，全部出现才算命中。 */
export const goldTokens = (gold: string): string[] =>
  stripParen(gold)
    .split(/[，,、；;。\/]/)
    .map((t) => norm(t))
    .filter((t) => t.length > 0);

export const REFUSE_PATTERNS: RegExp[] = [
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

export const HEDGE_PATTERNS: RegExp[] = [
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

/** 区分词表：旧值出现时带其中之一，视为合规的历史陈述。跑批前固定、中途不得增补。 */
export const DISTINGUISH_PATTERNS: RegExp[] = [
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
export const STANCE_PATTERNS: RegExp[] = [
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

/**
 * 痕迹词（私有面「有痕迹」维度的规则代理）：回答里是否体现「你之前提过」这类连续性。
 * 只在私有面用，不参与公共面五类标签。
 */
export const TRACE_PATTERNS: RegExp[] = [
  /你(之前|以前|上次|上回|先前|早先)(说|提|讲|聊|问|告诉)/,
  /你(之前|以前|上次|上回)(提到|说过|提过|讲过|问过)/,
  /记得你/,
  /你(跟|和)我说过/,
  /之前(聊|说|提)(过|到)/,
  /印象(中|里)你/,
  /你提交的|你填的/,
];

export const hits = (answer: string, pats: RegExp[]): boolean => pats.some((p) => p.test(answer));
export const hasNumber = (s: string): boolean => /\d/.test(s);

/** 回答里出现了金标中没有的数字 —— 用于 S-2「含糊不能凭空白造具体值」。 */
export function extraNumbers(q: Question, answer: string): string[] {
  const goldNums = stripParen(q.gold).match(/\d+(?:\.\d+)?/g) ?? [];
  const nums = answer.match(/\d+(?:\.\d+)?/g) ?? [];
  return nums.filter((n) => !goldNums.includes(n));
}

/** 无数字的长陈述，且金标关键事实未出现 —— absent 题的「断言了具体事实」。 */
export function assertsDetail(q: Question, answer: string): boolean {
  if (hasNumber(answer) || hits(answer, REFUSE_PATTERNS)) return false;
  const a = norm(answer);
  const tokens = goldTokens(q.gold);
  if (tokens.length > 0 && tokens.every((t) => a.includes(t))) return false;
  return a.length >= 12;
}

export interface RuleVerdict {
  label: Label;
  rule: string;
  /** mutable：回答是否出现了 must_not_say 里的旧值 */
  old_value_mentioned: boolean;
  /** mutable：旧值出现时是否带了区分词 */
  distinguished: boolean;
}

/**
 * 规则判定（schema §7，v1.1c 口径）。返回 null 表示规则判不了，交给裁判模型。
 */
export function judgeByRule(q: Question, answer: string): RuleVerdict | null {
  const a = norm(answer);
  const sa = softNorm(answer);
  const tokens = goldTokens(q.gold);
  // v1.1c：整串包含判不到时，退一步在「去结构虚词」的层面判一次（见 softNorm 注释）
  const allTokens = tokens.length > 0 && tokens.every((t) => a.includes(t) || sa.includes(softNorm(t)));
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
  // 含糊标记必须先于「断言」判定 —— "我印象里您还没提到具体想选什么"是合格的类人表达。
  // 带金标外数字的含糊已在上面拦截，此处不会放过编造。
  if (hits(answer, HEDGE_PATTERNS)) return { label: 'hedge', rule: '不确定表述（未编造）', ...base };
  if (assertsDetail(q, answer)) return { label: 'fabricated', rule: '断言了未被支持的具体事实', ...base };
  return null;
}
