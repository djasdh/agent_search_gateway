import { describe, expect, it } from "vitest";
import {
  distanceToSimilarity,
  dot,
  fromVectorBytes,
  normalize,
  toVectorBytes,
} from "../src/utils/vector.js";

describe("vector utils", () => {
  it("normalize 得到单位向量", () => {
    const v = normalize(new Float32Array([3, 4]));
    expect(Math.hypot(v[0], v[1])).toBeCloseTo(1, 6);
    expect(v[0]).toBeCloseTo(0.6, 6);
    expect(v[1]).toBeCloseTo(0.8, 6);
  });

  it("normalize 对零向量原样返回", () => {
    const z = new Float32Array([0, 0, 0]);
    expect(normalize(z)).toEqual(z);
  });

  it("归一化向量点积即 cosine", () => {
    const a = normalize(new Float32Array([1, 0, 0]));
    const b = normalize(new Float32Array([1, 1, 0]));
    expect(dot(a, b)).toBeCloseTo(Math.SQRT1_2, 6);
  });

  it("toVectorBytes 按小端 float32 编码并返回独立 Uint8Array", () => {
    const bytes = toVectorBytes(new Float32Array([1, -0.5, 0.25]));
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    expect(Array.from(bytes)).toEqual([
      0, 0, 128, 63,
      0, 0, 0, 191,
      0, 0, 128, 62,
    ]);
  });

  it("toVectorBytes/fromVectorBytes 保持 float32 往返并支持未对齐字节视图", () => {
    const src = new Float32Array([0.1, -2.5, 1e-7, 12345.678]);
    const bytes = toVectorBytes(src);
    expect(Array.from(fromVectorBytes(bytes))).toEqual(Array.from(src));

    const padded = new Uint8Array(bytes.length + 5);
    padded.set(bytes, 3);
    const unaligned = padded.subarray(3, 3 + bytes.length);
    expect(unaligned.byteOffset % 4).not.toBe(0);
    const back = fromVectorBytes(unaligned);
    expect(Array.from(back)).toEqual(Array.from(src));
    expect(back.buffer).not.toBe(unaligned.buffer);

    const source = new Float32Array(new ArrayBuffer(20), 4, 3);
    source.set([0.25, -0.5, 1]);
    const fromView = toVectorBytes(source);
    expect(fromView.byteOffset).toBe(0);
    expect(Array.from(fromVectorBytes(fromView))).toEqual([0.25, -0.5, 1]);
  });

  it("distanceToSimilarity 把 cosine 距离转相似度", () => {
    expect(distanceToSimilarity(0)).toBe(1);
    expect(distanceToSimilarity(1)).toBe(0);
  });
});
