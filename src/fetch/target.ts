/**
 * MCP `fetch` / CLI `asg fetch` 的统一 target 分类。
 *
 * 只决定走普通 URL 抓取还是对象读取；URL 协议、凭据、SSRF 与重定向安全校验仍由抓取服务完成。
 * 含 `@` 的 http/https URL（路径、查询或 userinfo）优先按 URL 处理，无 scheme 且含 `@` 的 target 交给对象读取。
 */

export type FetchToolTarget =
  | { ok: true; kind: "url" | "ref"; target: string }
  | { ok: false; reason: "empty" | "invalid-url" | "unsupported-protocol"; protocol?: string };

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function classifyUrlTarget(raw: string, trimmed: string): FetchToolTarget {
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }
  const protocol = parsed.protocol;
  if (protocol !== "http:" && protocol !== "https:") {
    return { ok: false, reason: "unsupported-protocol", protocol };
  }
  return { ok: true, kind: "url", target: raw };
}

export function classifyFetchTarget(raw: string): FetchToolTarget {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  if (trimmed.startsWith("//")) return { ok: false, reason: "invalid-url" };
  if (SCHEME_RE.test(trimmed)) return classifyUrlTarget(raw, trimmed);
  if (trimmed.includes("@")) return { ok: true, kind: "ref", target: raw };
  return { ok: false, reason: "invalid-url" };
}

/** 紧凑对象文本：正文只输出一次，links 仅追加关联引用信息。 */
export function formatFetchObjectText(outcome: {
  text: string;
  links?: Readonly<Record<string, { ref: string; text?: string; version?: string }>>;
}): string {
  const entries = Object.entries(outcome.links ?? {});
  if (entries.length === 0) return outcome.text;
  const lines = entries.map(([name, link]) => {
    const detail = [link.text, link.version !== undefined ? `版本 ${link.version}` : undefined]
      .filter((item): item is string => item !== undefined && item.length > 0)
      .join("；");
    return `- ${name}: ${link.ref}${detail.length > 0 ? `（${detail}）` : ""}`;
  });
  return `${outcome.text}\n\n关联：\n${lines.join("\n")}`;
}
