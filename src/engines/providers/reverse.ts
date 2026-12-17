import { buffer } from "node:stream/consumers";
import { extractImageUrl } from "../../search/reverse-image.js";
import type { ImageInput, SourceCall } from "../../search/sources.js";
import type { EngineProviderContext, GatewaySearchResult } from "../provider.js";
import { webSearchResult } from "../web.js";

/** 仅内置反图客户端使用字节或 URL；注册表和调度器只传查询字符串。 */
export async function searchReverse(
  query: string,
  ctx: EngineProviderContext,
  search: (input: ImageInput) => Promise<SourceCall>,
): Promise<GatewaySearchResult> {
  const started = Date.now();
  let input: ImageInput;
  if (query.startsWith("file@")) {
    const file = ctx.files?.get(query);
    const stream = file && ctx.files?.openReadStream(query);
    if (!file || !stream) {
      return { ok: false, error: { kind: "invalid", message: "图片引用不可用" }, latencyMs: 0 };
    }
    input = { kind: "bytes", bytes: await buffer(stream), filename: file.name, mime: file.contentType };
  } else {
    const url = extractImageUrl(query);
    if (!url) return { ok: false, error: { kind: "invalid", message: "缺少图片地址" }, latencyMs: 0 };
    input = { kind: "url", url };
  }

  const result = await search(input);
  if (result.ok) return webSearchResult(result.results, result.latencyMs);
  const { kind, message, status } = result.error;
  return {
    ok: false,
    error: {
      kind: kind === "http" ? "api" : kind === "invalid_json" ? "invalid" : kind,
      message,
      status,
      retryable: kind === "timeout" || kind === "network",
    },
    latencyMs: Date.now() - started,
  };
}
