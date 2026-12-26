/** 只缓存公开检索字段的索引；文档下标始终映射回本次请求的候选和可用状态。 */
import Fuse from "fuse.js";

const K1 = 1.2, B = 0.75, RRF_K = 60;
const MAX_INDEXES = 8, MAX_CACHE_CHARS = 1_000_000;
const QUESTION_WORDS = new Set([
  "a", "an", "the", "for", "of", "in", "to", "by", "how", "i", "can", "do", "my", "me", "please",
]);
const GENERIC_WORDS = new Set([
  "查询", "查找", "搜索", "检索", "获取", "读取", "查看", "显示", "返回", "提供", "支持", "使用", "操作",
  "设置", "创建", "更新", "删除", "修改", "管理", "添加", "生成", "相关", "关于", "这个", "一个", "还有",
]);
const FUNCTION_WORD = /[的了是把我你这那吗呢]|在$|^[一两几每][个位份条篇张本只家种次段件套组页项幅首名]/u;

interface LexicalIndex {
  fuse: Fuse<{ fields: string[] }>;
  labels: Set<string>[];
  frequencies: Map<string, number>[];
  idf: Map<string, number>;
  rareIdf: number;
  lengthPenalty: number[];
}

const indexes = new Map<string, LexicalIndex>();
let cachedChars = 0;

/** 连续汉字按码点切重叠双字，英文按词切分，不跨字段、标点或脚本拼接。 */
function tokens(text: string): string[] {
  const result: string[] = [];
  for (const [word] of text.matchAll(/\p{Script=Han}+|[\p{Script=Latin}\p{N}]+/gu)) {
    if (!/^\p{Script=Han}/u.test(word)) {
      result.push(word);
      continue;
    }
    const chars = Array.from(word);
    for (let i = 1; i < chars.length; i++) result.push(chars[i - 1]! + chars[i]!);
  }
  return result;
}

function inverseDocumentFrequency(size: number, count: number): number {
  return Math.log1p((size - count + 0.5) / (count + 0.5));
}

function buildIndex(fields: string[][]): LexicalIndex {
  const documents = fields.map((row) => ({ fields: [...new Set(row)] }));
  const fuse = new Fuse(documents, {
    keys: ["fields"], useTokenSearch: true, tokenMatch: "all", ignoreLocation: true,
    threshold: 0.34,
  });
  const df = new Map<string, number>();
  const lengths: number[] = [];
  const frequencies = documents.map((doc) => {
    const tf = new Map<string, number>();
    const words = tokens(doc.fields.join("\n"));
    for (const term of words) tf.set(term, (tf.get(term) ?? 0) + 1);
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    lengths.push(words.length);
    return tf;
  });
  const idf = new Map<string, number>();
  for (const [term, count] of df) {
    idf.set(term, inverseDocumentFrequency(documents.length, count));
  }
  const rareIdf = inverseDocumentFrequency(documents.length, Math.max(1, documents.length * 0.05));
  const average = lengths.reduce((sum, length) => sum + length, 0) / lengths.length || 1;
  const lengthPenalty = lengths.map((length) => K1 * (1 - B + B * length / average));
  const labels = documents.map(doc => new Set(doc.fields.filter(field => field.length <= 24)));
  return { fuse, frequencies, idf, rareIdf, lengthPenalty, labels };
}

/** 目录每次都会重新投影，按字段内容而非数组身份复用；大目录只在本次调用中持有。 */
function indexFor(fields: string[][]): LexicalIndex {
  const key = JSON.stringify(fields);
  const cached = indexes.get(key);
  if (cached) {
    indexes.delete(key);
    indexes.set(key, cached);
    return cached;
  }
  const index = buildIndex(fields);
  if (key.length > MAX_CACHE_CHARS) return index;
  while (indexes.size >= MAX_INDEXES || cachedChars + key.length > MAX_CACHE_CHARS) {
    const oldest = indexes.keys().next().value!;
    indexes.delete(oldest);
    cachedChars -= oldest.length;
  }
  indexes.set(key, index);
  cachedChars += key.length;
  return index;
}

/** 短关键词按空白求交集，连续汉字可跨字段、乱序命中。 */
function covers(group: string[], tf: Map<string, number>): boolean {
  if (group.length >= 3 && group.every((term) => /^\p{Script=Han}/u.test(term))) {
    return group.filter((term) => tf.has(term)).length >= 2;
  }
  return group.length > 0 && group.every((term) => tf.has(term));
}

// 大目录中的偶然双字重叠很常见，单独命中时要求短标签或有区分度的英文实体。
function isAnchor(index: LexicalIndex, id: number, term: string): boolean {
  if (index.idf.get(term)! < index.rareIdf) return false;
  return index.frequencies.length < 50 || index.labels[id]!.has(term) || /^[a-z][a-z0-9]{2,}$/u.test(term);
}

/** 单词证据必须有区分度；常见词至少需要两个相互印证。小目录允许唯一出现的词。 */
function matchesSentence(index: LexicalIndex, anchors: string[], id: number): boolean {
  const tf = index.frequencies[id]!;
  let count = 0;
  for (const term of anchors) {
    if (!tf.has(term)) continue;
    if (++count >= 2 || isAnchor(index, id, term)) return true;
  }
  return false;
}

function bm25Ranks(index: LexicalIndex, terms: string[]): number[] {
  const sentence = terms.some((term) => /\p{Script=Han}{6}/u.test(term)) || terms.length >= 6;
  const groups = terms.filter((term) => !QUESTION_WORDS.has(term)).map((term) => [...new Set(tokens(term))]);
  // 问句中的实体、时间等常不在能力说明里。只按目录已知词打分，虚词边界和泛用动作不能单独召回。
  const words = [...new Set(groups.flat())].filter((term) =>
    index.idf.has(term) && !(sentence && FUNCTION_WORD.test(term)),
  );
  const anchors = words.filter((term) => !GENERIC_WORDS.has(term));
  if (!words.length) return [];
  const matches: { id: number; score: number }[] = [];
  index.frequencies.forEach((tf, id) => {
    const matched = sentence ? matchesSentence(index, anchors, id) : groups.every((group) => covers(group, tf));
    if (!matched) return;
    let score = 0;
    for (const term of words) {
      const frequency = tf.get(term);
      if (frequency) score += index.idf.get(term)! * frequency * (K1 + 1) / (frequency + index.lengthPenalty[id]!);
    }
    matches.push({ id, score });
  });
  matches.sort((a, b) => b.score - a.score);
  const cutoff = sentence ? (matches[0]?.score ?? 0) * 0.35 : 0;
  return matches.filter((hit) => hit.score >= cutoff).map((hit) => hit.id);
}

export function lexicalRanks(query: string, fields: string[][]): number[][] {
  const index = indexFor(fields);
  const terms = [...new Set(query.split(/\s+/u).filter(Boolean))];
  // 三字符缩写容错一位会把 git 匹配到所有 gateway 来源；短英文词要求至少出现原串。
  const short = terms.filter((term) => /^[a-z0-9]{1,3}$/u.test(term));
  const fuzzy = index.fuse.search(terms.join(" "))
    .filter(({ item }) => short.every((term) => item.fields.some((field) => field.includes(term))))
    .map((hit) => hit.refIndex);
  return [fuzzy, bm25Ranks(index, terms)];
}

/** 各路分数的量纲不同，只累计从 1 开始的倒数排名。 */
export function reciprocalRankFusion(rankings: number[][]): Map<number, number> {
  const scores = new Map<number, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, offset) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + offset + 1));
    });
  }
  return scores;
}
