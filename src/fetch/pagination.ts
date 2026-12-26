/**
 * fetch 文本分页：按 Unicode 码点切段，偏移从 0 开始，段长按码点计数。
 *
 * 只负责纯切片与偏移元数据；调用方先拿到完整可续读文本（受 max_bytes 限制），
 * 再在这里统一截取，避免不同渲染/缓存路径按 max_chars 预截断或重复截断。
 */

/** 取全文时传入 html2md / 文本转换 / PDF 抽取的“无上限”值（仍受 max_bytes 约束）。 */
export const FULL_TEXT_LIMIT = Number.MAX_SAFE_INTEGER;

export interface TextPage {
  /** 从 offset 起最多 maxChars 个码点的切片；越界时为空串。 */
  text: string;
  /** 下一段起点；没有更多内容时为 null。 */
  nextOffset: number | null;
  /** 是否因为 maxChars 截掉了本段之后的本地内容。 */
  truncated: boolean;
}

/** 规范化 offset：非有限数/负数按 0，有限数向下取整并限制在安全整数内。 */
export function normalizeOffset(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

function codePointWidth(text: string, index: number): number {
  const code = text.charCodeAt(index);
  if (code < 0xd800 || code > 0xdbff || index + 1 >= text.length) return 1;
  const low = text.charCodeAt(index + 1);
  return low >= 0xdc00 && low <= 0xdfff ? 2 : 1;
}

/** 把 UTF-16 索引推进 count 个码点；返回新索引（不越界）。 */
function advanceCodePoints(text: string, index: number, count: number): number {
  let cursor = index;
  let seen = 0;
  while (cursor < text.length && seen < count) {
    cursor += codePointWidth(text, cursor);
    seen += 1;
  }
  return cursor;
}

/** 按 Unicode 码点切片；offset 与 maxChars 均以码点计。maxChars 必须为正整数。 */
export function sliceTextPage(text: string, offsetInput: number | undefined, maxChars: number): TextPage {
  const offset = normalizeOffset(offsetInput);
  const start = advanceCodePoints(text, 0, offset);
  if (start >= text.length) return { text: "", nextOffset: null, truncated: false };
  const end = advanceCodePoints(text, start, maxChars);
  const slice = text.slice(start, end);
  const more = end < text.length;
  return {
    text: slice,
    nextOffset: more ? offset + countCodePoints(slice) : null,
    truncated: more,
  };
}

/** 统计字符串的 Unicode 码点数（孤立代理项按 1 个码点计）。 */
export function countCodePoints(text: string): number {
  let count = 0;
  let index = 0;
  while (index < text.length) {
    index += codePointWidth(text, index);
    count += 1;
  }
  return count;
}
