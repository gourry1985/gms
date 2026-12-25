/**
 * W18（v0.8.4 / DfF 零 LLM 路径）：无第三方依赖的中文查询切词与粗标签生成。
 *
 * - tokenizeQuery(text)：中文串取 2-gram + 英文/数字按词；去停用词，去重
 * - buildCoarseTags(content)：用同一套切词从内容取词，作为条目的粗标签（category_tags / kw: entity_tags）
 * 说明：只是轻量字面切词，不做分词词典 / 不做同义（同义在 retrieval-synonyms.ts）。
 */

/** 停用词：疑问词、代词、量词等对检索无帮助的高频词 */
export const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  '我的',
  '这个',
  '那个',
  '这些',
  '那些',
  '现在',
  '什么',
  '多少',
  '怎么',
  '怎么样',
  '为什么',
  '我家',
  '家里',
  '我们',
  '你们',
  '他们',
  '她们',
  '它们',
  '这里',
  '那里',
  '哪儿',
  '哪里',
  '哪里',
  '哪个',
  '哪些',
  '是谁',
  '哪里',
  '时候',
  '怎样',
  '如何',
  '是不是',
  '有没有',
  '可以',
  '不能',
  '已经',
  '还是',
  '或者',
  '因为',
  '所以',
  '如果',
  '但是',
  '而且',
  '然后',
  '一个',
  '一些',
  '一下',
  '怎么样',
  '呢',
  '吗',
  '啊',
  '吧',
  '的',
  '了',
  '是',
  '在',
  '和',
  '与',
  '就',
  '都',
  '也',
  '还',
  '要',
  '会',
  '能',
  '有',
  '没',
  '不',
]);

const PUNCT_RE = /[\s，。！？、,.!?;:：""''「」『』（）()【】\[\]{}<>《》…—\-_/\\|~`@#$%^&*+=]/g;

/**
 * 多字停用短语：生成 2-gram 前先从文本中剔除，避免「还记/记得/得之/之前…」这类
 * 只在口语填充词里出现的 bigram 摊薄命中率。
 */
const QUERY_STOP_PHRASES: string[] = [
  '还记得',
  '之前说过',
  '上次聊到',
  '关于那件事',
  '之前聊过',
  '之前聊',
  '之前',
  '上次',
  '现在',
  '什么',
  '多少',
  '怎么样',
  '怎么',
  '为什么',
  '哪里',
  '哪儿',
  '什么时候',
  '是谁',
  '我家',
  '家里',
  '我们',
  '你们',
  '他们',
  '她们',
  '它们',
  '这个',
  '那个',
  '这些',
  '那些',
  '是不是',
  '有没有',
  '可以',
  '不能',
  '已经',
  '还是',
  '或者',
  '因为',
  '所以',
  '如果',
  '但是',
  '而且',
  '然后',
  '一个',
  '一些',
  '一下',
].sort((a, b) => b.length - a.length);

function stripStopPhrases(text: string): string {
  let out = text || '';
  for (const p of QUERY_STOP_PHRASES) {
    if (out.includes(p)) out = out.split(p).join(' ');
  }
  // 句末语气词
  out = out.replace(/[吗呢啊吧呀嘛]+$/g, '');
  return out;
}

/** 把文本按中文/英文数字切成片段 */
function splitRuns(text: string): { zh: string[]; words: string[] } {
  const cleaned = stripStopPhrases(text || '').replace(PUNCT_RE, ' ');
  const zh: string[] = [];
  const words: string[] = [];
  const re = /[\u4e00-\u9fff]+|[A-Za-z0-9]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const part = m[0];
    if (/^[\u4e00-\u9fff]/.test(part)) zh.push(part);
    else words.push(part.toLowerCase());
  }
  return { zh, words };
}

/**
 * 查询切词：中文 2-gram（去停用词）、英文/数字按词（过滤停用词/单字符）
 */
export function tokenizeQuery(text: string): string[] {
  const { zh, words } = splitRuns(text);
  const out = new Set<string>();
  for (const run of zh) {
    if (run.length >= 2) {
      for (let i = 0; i < run.length - 1; i++) {
        const gram = run.slice(i, i + 2);
        if (!QUERY_STOPWORDS.has(gram)) out.add(gram);
      }
    } else if (run.length === 1 && !QUERY_STOPWORDS.has(run)) {
      out.add(run);
    }
  }
  for (const w of words) {
    if (w.length >= 2 && !QUERY_STOPWORDS.has(w)) out.add(w);
  }
  return Array.from(out);
}

/**
 * 条目的粗标签（内容侧同一套切词）：中文 2-gram + 英文/数字词，去停用词、去重、限量。
 * 用来填已有 category_tags 与 entity_tags（entity 侧由调用方加 kw: 前缀）
 */
export function buildCoarseTags(content: string, maxTags = 60): string[] {
  const { zh, words } = splitRuns(content);
  const out = new Set<string>();
  for (const run of zh) {
    if (run.length >= 2) {
      for (let i = 0; i < run.length - 1 && out.size < maxTags; i++) {
        const gram = run.slice(i, i + 2);
        if (!QUERY_STOPWORDS.has(gram)) out.add(gram);
      }
    } else if (run.length === 1 && !QUERY_STOPWORDS.has(run)) {
      out.add(run);
    }
    if (out.size >= maxTags) break;
  }
  for (const w of words) {
    if (out.size >= maxTags) break;
    if (w.length >= 2 && !QUERY_STOPWORDS.has(w)) out.add(w);
  }
  return Array.from(out).slice(0, maxTags);
}
