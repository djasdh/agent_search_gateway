/**
 * 黑盒基线夹具：一个最小的 V2 gateway.search 插件。
 *
 * 只通过 EngineProvider 契约与宿主交互，不 import 网关内部模块。
 * 输出故意只包含配置是否可见/密钥是否存在，不返回具体密钥值。
 */

const hasCategory = (categories, name) =>
  String(categories ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .some((item) => item === name.toLowerCase());

export const engine = {
  id: "gateway.search:bbdemo",
  group: "gateway.search",
  name: "bbdemo",
  kind: "gateway",
  displayName: "BB Demo Search",
  capabilities: () => [
    { category: "bbdemo", own: true, requiresQuery: true },
    { category: "bbdemo_hot", own: true, requiresQuery: false },
  ],
  available: () => true,
  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
  requiresV2: ["secret:token"],
  runtime: {
    kind: "search",
    search: async (query, options, ctx) => {
      const categories = Array.isArray(options.categories) ? options.categories : [];
      const hot = hasCategory(categories.join(","), "bbdemo_hot");
      const limit = options.recallLimit ?? 10;
      const url = `https://bbdemo.example/${hot ? "hot" : "search"}`;
      const title = `${ctx.pluginConfig?.prefix ?? "demo"} ${hot ? "热榜" : "结果"}`;
      const content = [
        `query=${query}`,
        `hot=${hot}`,
        `limit=${limit}`,
        `prefix=${ctx.pluginConfig?.prefix ?? "none"}`,
        `secret=${ctx.pluginSecrets?.token ? "present" : "absent"}`,
      ].join(" ");
      return {
        ok: true,
        latencyMs: 1,
        results: [
          {
            ref: `web@${url}`,
            text: `${title} ${content}`,
            score: 0.88,
          },
        ],
        display: {
          items: [{ title, content, engines: ["bbdemo"] }],
        },
      };
    },
  },
};
