/**
 * 向量工具。
 *
 * 约定：向量在落库与比较前做 L2 归一化，此时点积即 cosine。
 * 之所以不依赖 vec0 的 cosine 度量做归一化，是为了让「复用未命中」和
 * 「跨实现比较」在任何后端下都一致。
 */

/** L2 归一化；零向量或非法范数原样返回（避免除零）。 */
export function normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  if (norm === 0 || !Number.isFinite(norm)) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

/** 点积。对已归一化向量即为 cosine。 */
export function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/**
 * 转为 sqlite-vec 可绑定的小端 float32 字节；返回独立的 Uint8Array（byteOffset 为 0），
 * 避免把带偏移视图或原生缓冲边界暴露给驱动。
 */
export function toVectorBytes(vec: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vec.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vec.length; i++) view.setFloat32(i * 4, vec[i], true);
  return bytes;
}

/** 还原 vec0 读出的小端 float32 字节；支持带任意 byteOffset 的未对齐视图。 */
export function fromVectorBytes(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) {
    throw new RangeError(`向量字节长度必须为 4 的倍数：${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vec = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < vec.length; i++) vec[i] = view.getFloat32(i * 4, true);
  return vec;
}

/** vec0 cosine 距离 → 相似度（越大越相似）。 */
export function distanceToSimilarity(distance: number): number {
  return 1 - distance;
}
