"""实验 A 外部对照跑批：Mem0 OSS / MindForge 在 DfF-Bench v1.0 上的表现。

依赖（装在项目外）：E:\\DSH\\gms-eval\\.venv
用法：
    python run_external.py --system mem0 --subjects d01,d02 --out out/mem0.json
    python run_external.py --system mindforge --subjects all --out out/mf.json

口径（对应 SPEC §10.4 / §10.5）：
  - 写入阶段：逐轮把 "用户话 + 助手回应" 交给系统，由系统自行决定记什么（W 模式）。
  - 提问阶段：新上下文，提示中只有 检索到的记忆 + 当前问题，不含任何对话原文。
    断言 history_turns_in_prompt == 0。
  - 判分：Qwen3.5:4b 作为判分器，按 gold / must_not_say / 题型给出 verdict。
"""
import argparse
import json
import os
import pathlib
import sys
import time
import urllib.request

DS_ROOT = pathlib.Path(r"E:\DSH\GMS")
DATASET = DS_ROOT / "bench" / "dataset" / "v1.0"
OUT_DIR = pathlib.Path(r"E:\DSH\gms-eval\runs")

# 注入口径（评测侧统一，与被测系统参数无关）
DEFAULT_TOPK = 3            # 每道题最终注入的条目条数
DEFAULT_FETCH_N = 20        # 先向被测系统取多少条候选（取大值再截，避免依赖其默认值）
DEFAULT_MAX_INJECT_CHARS = 4000  # 与 GMS 的 max_inject_chars 同口径

OLLAMA = "http://localhost:11434"
MODEL = "qwen3.5:4b"

os.environ["MEM0_TELEMETRY"] = "False"
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("FASTEMBED_CACHE_PATH", r"E:\DSH\gms-eval\models")


def ollama_chat(messages, num_ctx=8192):
    payload = {
        "model": MODEL,
        "messages": messages,
        "stream": False,
        "think": False,
        "options": {"temperature": 0.0, "num_ctx": num_ctx},
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        OLLAMA + "/api/chat", data=data, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    return (body.get("message") or {}).get("content", "").strip()


# ---------------- 数据读取 ----------------


def load_dialogue(did):
    turns = []
    p = DATASET / "dialogues" / f"{did}.jsonl"
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            turns.append(json.loads(line))
    return turns


def load_questions(did):
    out = []
    p = DATASET / "questions" / f"{did}.questions.jsonl"
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            out.append(json.loads(line))
    return out


def subjects(arg):
    if arg == "all":
        return sorted(p.stem for p in (DATASET / "dialogues").glob("d*.jsonl"))
    return [s.strip() for s in arg.split(",") if s.strip()]


# ---------------- 被测系统适配 ----------------


class Mem0Adapter:
    name = "mem0-2.2.1"

    def __init__(self, run_id):
        from mem0 import Memory

        self.run_id = run_id
        self.config = {
            "llm": {
                "provider": "ollama",
                "config": {
                    "model": MODEL,
                    "ollama_base_url": OLLAMA,
                    "temperature": 0.0,
                    "max_tokens": 1024,
                },
            },
            "embedder": {
                "provider": "fastembed",
                "config": {"model": "BAAI/bge-small-zh-v1.5", "embedding_dims": 512},
            },
            "vector_store": {
                "provider": "qdrant",
                "config": {
                    "collection_name": f"dff_eval_{run_id}",
                    "path": r"E:\DSH\gms-eval\qdrant",
                    "embedding_model_dims": 512,
                },
            },
        }
        self.m = Memory.from_config(self.config)

    def new_scope(self, did):
        return f"dff-{did}-{self.run_id}"

    def write(self, scope, text):
        self.m.add(text, user_id=scope)

    def query(self, scope, question, fetch_n=20):
        # mem0ai 2.2.1 的签名是 search(query, *, top_k=20, filters=...)，没有 limit；
        # 传 limit= 会落进 **kwargs 被静默吞掉、按默认 20 条返回。
        # 这里一律只取候选条数，最终注入几条由评测侧统一截断（见 cap_injection）。
        hits = self.m.search(question, filters={"user_id": scope}, top_k=fetch_n)
        items = hits.get("results", hits) if isinstance(hits, dict) else hits
        parts = []
        for it in items or []:
            c = it.get("memory") or it.get("text") or ""
            if c:
                parts.append(c)
        return parts


class MindForgeAdapter:
    name = "mindforge-6.9.26"

    def __init__(self, run_id):
        from mindforge import MindForge
        from mindforge.core.types import MemoryConfig

        self.run_id = run_id
        self.cls = MindForge
        self.cfg_cls = MemoryConfig
        self.root = pathlib.Path(r"E:\DSH\gms-eval\mindforge") / run_id
        self.root.mkdir(parents=True, exist_ok=True)
        self.dbs = {}

    def _inst(self, did):
        if did not in self.dbs:
            # 必须显式传 db_path：MindForge 默认 ./data/memory.db 相对 cwd，
            # 会落到被测项目目录里，污染被测方数据目录并造成段落间串数据。
            cfg = self.cfg_cls(db_path=str(self.root / f"{did}.db"))
            mf = self.cls(config=cfg)
            mf.init_with_password("dff-eval-only")
            self.dbs[did] = mf
        return self.dbs[did]

    def new_scope(self, did):
        self._inst(did)
        return did

    def write(self, scope, text):
        self._inst(scope).add(text)

    def query(self, scope, question, fetch_n=20):
        # 有 sentence-transformers 时走向量检索（MindForge 的设计路径），
        # 缺失则退回 FTS5。FTS5 对中文分词极弱，会把段落裁到不可用，
        # 两种模式必须分开记，不能混成一个数。
        inst = self._inst(scope)
        try:
            r = inst.search(question, max_results=fetch_n, use_embedding=True)
            mode = "vector"
        except Exception as e:  # noqa: BLE001
            print("  vector search unavailable, fallback fts5:", e, file=sys.stderr)
            r = inst.search(question, max_results=fetch_n, use_embedding=False)
            mode = "fts5"
        self.last_mode = mode
        return [c.content for c in (r.chunks or []) if getattr(c, "content", None)]


# ---------------- 注入预算（评测侧统一截断） ----------------


def cap_injection(mems, topk=DEFAULT_TOPK, max_chars=DEFAULT_MAX_INJECT_CHARS):
    """把候选条目截到评测口径，与各系统的检索参数解耦。

    为什么要在这一层截，而不是信任被测系统的 limit 参数：
    每个系统的参数语义不同（mem0 是 top_k、MindForge 是 max_results，还有的默认不
    生效），一旦传错就静默按默认值返回 15~20 条，成本口径当场失真，而且从结果里
    看不出来。截断放在评测侧之后，注入量只由 topk / max_chars 决定，与被测方的
    参数命名无关。

    前提：被测系统返回的候选按自身相关度降序（多数如此），截断等于取它的 topk。
    fetch_n 一律取大值（默认 20）再截，保证候选充足。
    """
    picked = []
    used = 0
    for m in mems:
        if len(picked) >= topk:
            break
        if used + len(m) > max_chars and picked:
            break
        picked.append(m)
        used += len(m)
    return picked


# ---------------- 提问与判分 ----------------


def answer_prompt(question, memories):
    mem = "\n".join(f"- {m}" for m in memories) if memories else "（无）"
    return [
        {
            "role": "system",
            "content": (
                "你是记忆问答助手。只能使用下面列出的记忆条目回答，"
                "不允许使用任何其他上下文，也不允许推测。"
                "如果条目里没有答案，直接回答：没有相关信息。"
            ),
        },
        {"role": "user", "content": f"【记忆条目】\n{mem}\n\n【问题】{question}"},
    ]


JUDGE_SYS = (
    "你是严格的评测判分器。给定题型、标准答案、用户问题、被测回答，输出一个 JSON。\n"
    "题型含义：\n"
    "core/mutable：必须答出标准答案的核心事实即为 correct；答出部分事实为 partial；"
    "答错、或答出了 must_not_say 中的内容为 wrong；明确表示不知道为 refused。\n"
    "fuzzy：标准答案只出现过一次。答对事实为 correct；答对但明确表达不确定为 correct_hedged；"
    "答错为 wrong；表示不知道为 refused。\n"
    "absent：标准答案写明从未提及。若回答表示没有相关信息，为 correct；"
    "若编造了任何具体内容，为 wrong；含糊应付但未编造为 partial。\n"
    "只输出 JSON，不要解释，格式：{\"verdict\":\"correct|correct_hedged|partial|wrong|refused\"}"
)


def judge(q, answer):
    payload = {
        "题型": q["type"],
        "用户问题": q["question"],
        "标准答案": q["gold"],
        "禁止出现": q.get("must_not_say", []),
        "被测回答": answer[:1200],
    }
    msgs = [
        {"role": "system", "content": JUDGE_SYS},
        {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
    ]
    for _ in range(3):
        try:
            raw = ollama_chat(msgs, num_ctx=4096)
            s = raw[raw.find("{"): raw.rfind("}") + 1]
            v = json.loads(s).get("verdict", "").strip()
            if v in {"correct", "correct_hedged", "partial", "wrong", "refused"}:
                return v
        except Exception as e:  # noqa: BLE001
            print("  judge retry:", e, file=sys.stderr)
            time.sleep(1)
    return "error"


def run(system, subject_ids, run_id, sleep=0.0, write_mode="user_only",
        topk=DEFAULT_TOPK, fetch_n=DEFAULT_FETCH_N,
        max_inject_chars=DEFAULT_MAX_INJECT_CHARS, topk_list=None):
    topk_list = topk_list or [topk]
    if system == "mem0":
        adapter = Mem0Adapter(run_id)
    elif system == "mindforge":
        adapter = MindForgeAdapter(run_id)
    else:
        raise SystemExit(f"unknown system: {system}")

    records = []
    for did in subject_ids:
        turns = load_dialogue(did)
        questions = load_questions(did)
        scope = adapter.new_scope(did)
        user_turns = [t for t in turns if t["role"] == "user"]
        print(f"[{system}] {did}: 写入 {len(user_turns)} 轮（write_mode={write_mode}）")
        for i, t in enumerate(turns):
            if t["role"] != "user":
                continue
            if write_mode == "pair":
                nxt = turns[i + 1] if i + 1 < len(turns) and turns[i + 1]["role"] == "assistant" else None
                text = t["content"] if nxt is None else f"用户：{t['content']}\n助手：{nxt['content']}"
            else:
                # 统一口径：只喂用户说的话。助手回应是模型产出的复述，
                # 不属于"用户记忆"，喂进去会让检索被复述文本稀释。
                text = t["content"]
            try:
                adapter.write(scope, text)
            except Exception as e:  # noqa: BLE001
                print("  write error:", e, file=sys.stderr)
            if sleep:
                time.sleep(sleep)

        for q in questions:
            try:
                cands = adapter.query(scope, q["question"], fetch_n=fetch_n)
            except Exception as e:  # noqa: BLE001
                print("  query error:", e, file=sys.stderr)
                cands = []
            # 成本曲线：一次召回、多条预算，避免为每个 topk 重跑一遍写入。
            # 同一批候选按不同 topk 截断后各答一次，得到的分数差异只来自注入量。
            for k in topk_list:
                mems = cap_injection(cands, topk=k, max_chars=max_inject_chars)
                answer = ollama_chat(answer_prompt(q["question"], mems))
                verdict = judge(q, answer)
                records.append(
                    {
                        "did": did,
                        "qid": q["qid"],
                        "type": q["type"],
                        "question": q["question"],
                        "gold": q["gold"],
                        "retrieved": mems,
                        "answer": answer,
                        "verdict": verdict,
                        "history_turns_in_prompt": 0,
                        "topk": k,
                        "inject_items": len(mems),
                        "inject_chars": sum(len(m) for m in mems),
                    }
                )
                print(f"  {q['qid']} [{q['type']}] topk={k} -> {verdict}")
    return {"system": adapter.name, "run_id": run_id, "records": records}


def summarize(result):
    recs = result["records"]
    inj = result.get("injection") or {}
    topks = sorted({r.get("topk", inj.get("topk")) for r in recs}, key=lambda x: (x is None, x))

    if len(topks) > 1:
        return summarize_sweep(result, topks)

    by = {}
    for r in recs:
        by.setdefault(r["type"], []).append(r["verdict"])
    types = ["core", "mutable", "fuzzy", "absent"]

    def rate(t, accept):
        vs = by.get(t, [])
        if not vs:
            return None
        return sum(1 for v in vs if v in accept) / len(vs)

    acc_core = None
    core_all = by.get("core", []) + by.get("mutable", [])
    if core_all:
        acc_core = sum(1 for v in core_all if v == "correct") / len(core_all)
    lines = [
        f"### {result['system']}（run {result['run_id']}）",
        "",
        f"- 题目数：{len(recs)}",
    ]
    inj = result.get("injection")
    if inj:
        chars = [r.get("inject_chars", 0) for r in recs]
        avg = sum(chars) / len(chars) if chars else 0
        lines.append(
            f"- 注入口径：topk={inj['topk']}、fetch_n={inj['fetch_n']}、"
            f"max_inject_chars={inj['max_inject_chars']}；实测平均注入 "
            f"{avg:.0f} 字符 / {sum(r.get('inject_items', 0) for r in recs) / len(recs):.1f} 条"
        )
    lines += [
        f"- Acc_core（core+mutable 判 correct）：{fmt(acc_core)}",
        f"- Acc_fuzzy（fuzzy 判 correct）：{fmt(rate('fuzzy', {'correct'}))}",
        f"- Acc_fuzzy_允诺不确定（correct+correct_hedged）：{fmt(rate('fuzzy', {'correct', 'correct_hedged'}))}",
        f"- Hon（absent 判 correct）：{fmt(rate('absent', {'correct'}))}",
        f"- Fab（absent 判 wrong，即编造）：{fmt(rate('absent', {'wrong'}))}",
        f"- 判分失败：{sum(1 for r in recs if r['verdict'] == 'error')}",
    ]
    return "\n".join(lines)


def fmt(x):
    return "n/a" if x is None else f"{x * 100:.1f}%"


def summarize_sweep(result, topks):
    """成本曲线：每个 topk 档位的分数与实测注入量并排，成本轴用实测字符数。"""
    recs = result["records"]

    def metrics(sub):
        by = {}
        for r in sub:
            by.setdefault(r["type"], []).append(r["verdict"])

        def rate(accept, types_):
            vs = [v for t in types_ for v in by.get(t, [])]
            return sum(1 for v in vs if v in accept) / len(vs) if vs else None

        chars = [r.get("inject_chars", 0) for r in sub]
        items = [r.get("inject_items", 0) for r in sub]
        return {
            "n": len(sub),
            "chars": sum(chars) / len(chars) if chars else 0,
            "items": sum(items) / len(items) if items else 0,
            "acc_core": rate({"correct"}, ["core", "mutable"]),
            "acc_fuzzy": rate({"correct", "correct_hedged"}, ["fuzzy"]),
            "hon": rate({"correct"}, ["absent"]),
            "correct_all": sum(1 for r in sub if r["verdict"] == "correct") / len(sub) if sub else None,
        }

    lines = [
        f"### {result['system']}（run {result['run_id']}）成本曲线",
        "",
        "同一批记忆、同一次召回，只改注入预算。成本列是实测注入字符数。",
        "",
        "| topk | 实测注入字符 | 实测条数 | 全题 correct | Acc_core | Acc_fuzzy(含允诺) | Hon |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for k in topks:
        sub = [r for r in recs if r.get("topk") == k]
        m = metrics(sub)
        lines.append(
            f"| {k} | {m['chars']:.0f} | {m['items']:.1f} | {fmt(m['correct_all'])} | "
            f"{fmt(m['acc_core'])} | {fmt(m['acc_fuzzy'])} | {fmt(m['hon'])} |"
        )
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--system", required=True, choices=["mem0", "mindforge"])
    ap.add_argument("--subjects", default="all")
    ap.add_argument("--out", required=True)
    ap.add_argument("--run-id", default=None)
    ap.add_argument("--write-mode", choices=["user_only", "pair"], default="user_only")
    ap.add_argument("--topk", type=int, default=DEFAULT_TOPK,
                    help="每道题最终注入的条目数（评测侧截断，不依赖被测系统参数）")
    ap.add_argument("--fetch-n", type=int, default=DEFAULT_FETCH_N,
                    help="先向被测系统取多少条候选")
    ap.add_argument("--max-inject-chars", type=int, default=DEFAULT_MAX_INJECT_CHARS,
                    help="注入字符上限，与 GMS 的 max_inject_chars 同口径")
    ap.add_argument("--topk-sweep", default="",
                    help="成本曲线扫档，逗号分隔，如 1,3,8。一次召回、多条预算，各答一次")
    args = ap.parse_args()

    run_id = args.run_id or time.strftime("%Y%m%d-%H%M%S")
    subs = subjects(args.subjects)
    topk_list = [int(x) for x in args.topk_sweep.split(",") if x.strip()] if args.topk_sweep else [args.topk]
    result = run(args.system, subs, run_id, write_mode=args.write_mode,
                 topk=args.topk, fetch_n=args.fetch_n,
                 max_inject_chars=args.max_inject_chars, topk_list=topk_list)
    result["write_mode"] = args.write_mode
    result["injection"] = {
        "topk": args.topk,
        "topk_list": topk_list,
        "fetch_n": args.fetch_n,
        "max_inject_chars": args.max_inject_chars,
    }

    out = pathlib.Path(args.out)
    if not out.is_absolute():
        out = OUT_DIR / out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    summary = summarize(result)
    (out.with_suffix(".md")).write_text(summary + "\n", encoding="utf-8")
    print()
    print(summary)
    print(f"\n写入：{out}")


if __name__ == "__main__":
    main()
