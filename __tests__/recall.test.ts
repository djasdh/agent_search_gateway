import { describe, expect, it } from "vitest";
import type { RecallCapability } from "../src/engines/provider.js";
import { resolveSourceRecall } from "../src/search/recall.js";

describe("resolveSourceRecall", () => {
  it("未声明能力时按 count、可调处理：显式值 > 网关默认值", () => {
    expect(resolveSourceRecall(undefined, 12, 8)).toBe(12);
    expect(resolveSourceRecall(undefined, undefined, 8)).toBe(8);
  });

  it("count 模式遵守显式值 > 声明默认值 > 网关默认值的顺序", () => {
    const capability: RecallCapability = { mode: "count", defaultLimit: 20, adjustable: true };
    expect(resolveSourceRecall(capability, 12, 8)).toBe(12);
    expect(resolveSourceRecall(capability, undefined, 8)).toBe(20);
    expect(resolveSourceRecall({ mode: "count" }, undefined, 8)).toBe(8);
  });

  it("count 模式受 maxLimit 限制（显式值、声明默认与网关默认）", () => {
    const capability: RecallCapability = { mode: "count", defaultLimit: 20, maxLimit: 10 };
    expect(resolveSourceRecall(capability, 25, 8)).toBe(10);
    expect(resolveSourceRecall(capability, undefined, 8)).toBe(10);
    expect(resolveSourceRecall({ mode: "count", maxLimit: 5 }, undefined, 8)).toBe(5);
    expect(resolveSourceRecall({ mode: "count", maxLimit: 5 }, 2, 8)).toBe(2);
  });

  it("adjustable:false 时显式值不覆盖源默认配置", () => {
    const fixed: RecallCapability = { mode: "count", defaultLimit: 15, maxLimit: 20, adjustable: false };
    expect(resolveSourceRecall(fixed, 5, 8)).toBe(15);
    expect(resolveSourceRecall({ mode: "count", adjustable: false }, 5, 8)).toBe(8);
    expect(resolveSourceRecall({ mode: "count", adjustable: false, maxLimit: 4 }, 5, 8)).toBe(4);
  });

  it("source 模式不传召回数", () => {
    expect(resolveSourceRecall({ mode: "source" }, 12, 8)).toBeUndefined();
    expect(resolveSourceRecall({ mode: "source" }, undefined, 8)).toBeUndefined();
  });

  it("page 模式仅传显式目标，不使用网关默认值且不触发翻页", () => {
    expect(resolveSourceRecall({ mode: "page" }, 7, 8)).toBe(7);
    expect(resolveSourceRecall({ mode: "page" }, undefined, 8)).toBeUndefined();
  });

  it("归一化非正数/非有限召回值", () => {
    expect(resolveSourceRecall({ mode: "count", defaultLimit: 10 }, 7.9, 8)).toBe(7);
    expect(resolveSourceRecall({ mode: "count", defaultLimit: 10 }, 0, 8)).toBe(10);
    expect(resolveSourceRecall({ mode: "count", defaultLimit: 10 }, Number.NaN, 8)).toBe(10);
    expect(resolveSourceRecall({ mode: "page" }, 0, 8)).toBeUndefined();
  });
});
