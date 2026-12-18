import type { EmbedKind, EmbedResult } from "../../src/search/embedding/types.js";
import type { EmbeddingProvider } from "../../src/search/embedding/provider.js";
import { normalize } from "../../src/utils/vector.js";

/** 确定性假 embedding：向量由文本字符派生，记录每次调用便于断言。 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly name = "fake";
  readonly model = "fake-model";
  /** 每次 embed 的入参，用于断言「只调用一次 / 复用未重复调用」。 */
  calls: string[][] = [];
  probeCalls = 0;

  constructor(
    private d = 4,
    private fail = false,
  ) {}

  async dim(): Promise<number> {
    return this.d;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<EmbedResult> {
    void kind;
    if (this.fail) {
      return { ok: false, error: { kind: "network", message: "fake embedding down" } };
    }
    this.calls.push([...texts]);
    return { ok: true, vectors: texts.map((t) => this.vecFor(t)), dim: this.d };
  }

  async probe(): Promise<{ ok: boolean; dim?: number; detail?: string }> {
    this.probeCalls += 1;
    return this.fail ? { ok: false, detail: "fake down" } : { ok: true, dim: this.d };
  }

  /** 文本 → 归一化向量（同一文本恒定）。 */
  vecFor(text: string): Float32Array {
    const v = new Float32Array(this.d);
    for (let i = 0; i < text.length; i++) v[i % this.d] += text.charCodeAt(i) + 1;
    if (v.every((x) => x === 0)) v[0] = 1;
    return normalize(v);
  }
}
