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
  routing: () => ["category:bbdemo", "category:bbdemo_hot"],
  available: () => true,
  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
  requires: ["secret:token"],
  runtime: {
    kind: "search",
    plan: (categories) => {
      if (hasCategory(categories, "bbdemo_hot")) return { hot: true };
      if (hasCategory(categories, "bbdemo")) return { hot: false };
      return undefined;
    },
    search: async (query, options, ctx) => ({
      ok: true,
      latencyMs: 1,
      results: [
        {
          url: `https://bbdemo.example/${options.hot ? "hot" : "search"}`,
          title: `${ctx.pluginConfig?.prefix ?? "demo"} ${options.hot ? "热榜" : "结果"}`,
          content: [
            `query=${query}`,
            `hot=${Boolean(options.hot)}`,
            `limit=${options.limit}`,
            `prefix=${ctx.pluginConfig?.prefix ?? "none"}`,
            `secret=${ctx.pluginSecrets?.token ? "present" : "absent"}`,
          ].join(" "),
          engine: "bbdemo",
          score: 0.88,
        },
      ],
    }),
  },
};
