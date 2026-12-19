/** 从文本提取话题指纹（中文按二元组，英文/空格分词） */
export function extractFingerprint(text: string): string[] {
  const cleaned = text.replace(/[\s，。！？、,.!?;:："'“”‘’（）()【】\[\]{}<>《》]/g, ' ').trim();
  if (!cleaned) return [];

  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    return Array.from(new Set(parts)).slice(0, 20);
  }

  const grams: string[] = [];
  for (let i = 0; i < cleaned.length - 1; i++) {
    grams.push(cleaned.slice(i, i + 2));
  }
  return Array.from(new Set(grams)).slice(0, 20);
}

/** Jaccard 相似度 */
export function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  const intersection = [...setA].filter((x) => setB.has(x)).length;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}
