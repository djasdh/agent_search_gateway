import { describe, expect, it } from "vitest";
import { fixedOrder, rotatedOrder, shuffledOrder } from "../src/sources/distribution.js";

describe("source distribution 纯排列", () => {
  it("固定顺序与轮转返回新数组且不修改输入", () => {
    const items = ["a", "b", "c"];
    const fixed = fixedOrder(items);
    expect(fixed).toEqual(items);
    expect(fixed).not.toBe(items);
    expect(rotatedOrder(items, 0)).toEqual(["a", "b", "c"]);
    expect(rotatedOrder(items, 1)).toEqual(["b", "c", "a"]);
    expect(rotatedOrder(items, 4)).toEqual(["b", "c", "a"]);
    expect(rotatedOrder(items, -1)).toEqual(["c", "a", "b"]);
    expect(rotatedOrder(items, 3)).toEqual(["a", "b", "c"]);
    expect(rotatedOrder([], 3)).toEqual([]);
    expect(rotatedOrder(["only"], 9)).toEqual(["only"]);
    expect(items).toEqual(["a", "b", "c"]);
  });

  it("随机排列无重复且覆盖所有次序，可注入确定性随机源", () => {
    const items = ["a", "b", "c"];
    const seen = new Set<string>();
    let shuffled = shuffledOrder(items);
    for (let round = 0; round < 600; round += 1) {
      shuffled = shuffledOrder(items);
      expect(shuffled).toHaveLength(items.length);
      expect(new Set(shuffled)).toEqual(new Set(items));
      seen.add(shuffled.join(""));
    }
    expect(shuffled).not.toBe(items);
    expect(items).toEqual(["a", "b", "c"]);
    expect(seen.size).toBe(6);

    const picks = [0, 0];
    expect(shuffledOrder(items, () => picks.shift()!)).toEqual(["b", "c", "a"]);
  });

  it("随机下标越界时拒绝并保留输入", () => {
    const items = ["a", "b"];
    expect(() => shuffledOrder(items, () => 9)).toThrow(/越界/);
    expect(items).toEqual(["a", "b"]);
  });
});
