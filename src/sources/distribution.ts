import { randomInt } from "node:crypto";

/** 返回 [0, upperExclusive) 内整数的随机源；测试可注入确定性实现。 */
export type RandomIndex = (upperExclusive: number) => number;

const secureRandomIndex: RandomIndex = (upperExclusive) => randomInt(upperExclusive);

/** 固定顺序：返回浅拷贝，避免调用方修改共享列表。 */
export function fixedOrder<T>(items: readonly T[]): T[] {
  return [...items];
}

/** 循环轮转：offset 可为任意整数，按列表长度归一到 [0, n)。 */
export function rotatedOrder<T>(items: readonly T[], offset: number): T[] {
  const length = items.length;
  if (length <= 1) return [...items];
  const normalized = ((Math.trunc(offset) % length) + length) % length;
  if (normalized === 0) return [...items];
  return [...items.slice(normalized), ...items.slice(0, normalized)];
}

/** 无偏 Fisher–Yates 洗牌：等概率无重复地返回输入的全排列。 */
export function shuffledOrder<T>(items: readonly T[], nextIndex: RandomIndex = secureRandomIndex): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = nextIndex(i + 1);
    if (!Number.isInteger(j) || j < 0 || j > i) {
      throw new RangeError(`随机下标越界：${String(j)}`);
    }
    const current = result[i]!;
    result[i] = result[j]!;
    result[j] = current;
  }
  return result;
}
