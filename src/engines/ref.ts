export interface ParsedRef {
  pluginId: string;
  address: string;
}

export type InvalidRefReason = "format" | "nul";

/** 仅按首个 `@` 分隔；私有地址保持原样，不做解码、大小写转换或 URL 规范化。 */
function splitRef(ref: string): ParsedRef | undefined {
  if (typeof ref !== "string") return undefined;
  const at = ref.indexOf("@");
  if (at <= 0 || at === ref.length - 1) return undefined;
  return { pluginId: ref.slice(0, at), address: ref.slice(at + 1) };
}

/** 第三方对象私有地址不能包含 NUL；web@ / file@ 保留各自既有特例。 */
function hasForbiddenNul(parsed: ParsedRef): boolean {
  if (parsed.pluginId === "web" || parsed.pluginId === "file") return false;
  return parsed.address.includes("\0");
}

export function invalidRefReason(ref: string): InvalidRefReason | undefined {
  const parsed = splitRef(ref);
  if (!parsed) return "format";
  return hasForbiddenNul(parsed) ? "nul" : undefined;
}

/** 与对象读取入口一致的无效引用提示。 */
export function invalidRefMessage(ref: string): string | undefined {
  const reason = invalidRefReason(ref);
  if (reason === "format") return `无效的对象引用：${ref}`;
  if (reason === "nul") return "无效的对象地址：address 不能包含 NUL";
  return undefined;
}

export function parseRef(ref: string): ParsedRef | undefined {
  const parsed = splitRef(ref);
  if (!parsed || hasForbiddenNul(parsed)) return undefined;
  return parsed;
}

/** 完整对象引用校验结果；供搜索候选、索引与对象 links/collection 共用。 */
export type ObjectRefIssueKind =
  | "format"
  | "nul"
  | "web-url"
  | "web-public"
  | "file-digest"
  | "unregistered";

export interface ObjectRefIssue {
  kind: ObjectRefIssueKind;
  pluginId?: string;
}

function webRefIssue(address: string): ObjectRefIssue | undefined {
  if (!URL.canParse(address)) return { kind: "web-url" };
  const url = new URL(address);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    return { kind: "web-public" };
  }
  return undefined;
}

function fileRefIssue(address: string): ObjectRefIssue | undefined {
  return /^[0-9a-f]{64}$/.test(address) ? undefined : { kind: "file-digest" };
}

export function objectRefIssue(
  ref: string,
  objectPlugins?: ReadonlyMap<string, unknown>,
): ObjectRefIssue | undefined {
  const parsed = parseRef(ref);
  if (!parsed) {
    return { kind: invalidRefReason(ref) === "nul" ? "nul" : "format" };
  }
  if (parsed.pluginId === "web") return webRefIssue(parsed.address);
  if (parsed.pluginId === "file") return fileRefIssue(parsed.address);
  if (!objectPlugins?.has(parsed.pluginId)) {
    return { kind: "unregistered", pluginId: parsed.pluginId };
  }
  return undefined;
}
