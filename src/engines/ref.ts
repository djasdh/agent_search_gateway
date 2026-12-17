/** 插件私有地址不做解码、大小写转换或 URL 规范化。 */
export function parseRef(ref: string): { pluginId: string; address: string } | undefined {
  if (typeof ref !== "string") return undefined;
  const at = ref.indexOf("@");
  if (at <= 0 || at === ref.length - 1) return undefined;
  return { pluginId: ref.slice(0, at), address: ref.slice(at + 1) };
}
