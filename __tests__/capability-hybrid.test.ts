import Fuse from "fuse.js";
import { describe, expect, it, vi } from "vitest";
import {
  discoverCapabilities,
  matchCapabilityCandidates,
  matchCapabilityCandidatesAsync,
  type CapabilityMatchCandidate,
} from "../src/capabilities/catalog.js";
import type { ObjectPlugin } from "../src/extensions/objects.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";

function candidate(id: string, ...fields: string[]): CapabilityMatchCandidate {
  const sourceId = `gateway.search:${id}`;
  return {
    capKey: "general",
    fields: [sourceId, "general", ...fields],
    item: {
      tool: "search", sourceId, available: true, displayName: id,
      capability: { category: "general", requiresQuery: true },
    },
  };
}

/** 只给含「航班」的文档和查询同向向量。 */
function provider(): EmbeddingProvider {
  return {
    name: "fixture", model: "fixture", dim: vi.fn(), probe: vi.fn(),
    embed: vi.fn<EmbeddingProvider["embed"]>(async (texts, kind) => ({
      ok: true, dim: 2,
      vectors: texts.map((text) => Float32Array.from(kind === "query" || text.includes("航班") ? [1, 0] : [0, 1])),
    })),
  };
}

describe("能力目录混合检索", () => {
  it("中英文业务问句支持跨字段召回，单个常见双字、缺失关键词和短词容错不污染结果", () => {
    const rows = [
      candidate("github", "代码仓库", "搜索", "release", "history"),
      candidate("news", "搜索新闻", "history"),
      candidate("weather", "天气预报", "股票查询"),
    ];
    const lookup = (query: string) => matchCapabilityCandidates(rows, { query }).results;
    expect(lookup("帮我搜索代码仓库")).toEqual([rows[0].item]);
    expect(lookup("仓库搜索")).toEqual([rows[0].item]);
    expect(lookup("the history of geology")).toEqual([]);
    expect(lookup("the history of release")).toEqual([rows[0].item]);
    expect(lookup("git")).toEqual([rows[0].item]);
    expect(lookup("搜索 不存在词")).toEqual([]);
    expect(lookup("我要搜索蜂蜜价格")).toEqual([]);
  });

  it("长问句中少量高区分度词可召回，泛用动作和高频背景词不能单独召回", () => {
    const rows = [
      candidate("coast", "海岸潮汐", "查询站点"),
      candidate("fish", "海岸渔场"),
      candidate("birds", "一份林地候鸟名录", "在线"),
    ];
    const lookup = (query: string) => matchCapabilityCandidates(rows, { query }).results;
    expect(lookup("帮我看看明天下午几点适合观赏潮汐")).toEqual([rows[0].item]);
    expect(lookup("请查询附近的共享单车")).toEqual([]);
    expect(lookup("帮我画出海岸建筑的轮廓")).toEqual([]);
    expect(lookup("找一份招标公告")).toEqual([]);
    expect(lookup("查一下谁还在线")).toEqual([rows[2].item]);
  });

  it("本地对象别名参与双字匹配，输出裁剪并与插件数据隔离", async () => {
    const aliases = ["股票", ...Array<string>(10).fill("甲".repeat(512))];
    const plugin: ObjectPlugin = {
      pluginId: "finance", resolve: vi.fn(),
      objects: [{ type: "ticker", aliases, description: "行情", schema: {} }],
    };
    const found = await discoverCapabilities({ objectPlugins: new Map([[plugin.pluginId, plugin]]) }, {
      query: "股票行情", tool: "object",
    });
    expect(found.total).toBe(1);
    expect(found.results[0].capability.aliases).toHaveLength(10);
    expect(found.results[0].capability.aliases?.[1]).toHaveLength(500);
    expect(aliases[1]).toHaveLength(512);
    expect(plugin.resolve).not.toHaveBeenCalled();
  });

  it("大目录不因长描述中的单个双字片段命中，保留独立业务标签", () => {
    const rows = Array.from({ length: 60 }, (_, i) => candidate(`provider${i}`, `记录 ${i}`));
    const news = candidate("ocean", "海洋观测站的水位变动历史与海拔高度记录", "潮汐");
    rows.push(news);
    expect(matchCapabilityCandidates(rows, { query: "按高度整理行李箱" }).total).toBe(0);
    expect(matchCapabilityCandidates(rows, { query: "明天潮汐是什么时间" }).results).toEqual([news.item]);
  });

  it("索引按字段内容复用，注册顺序和状态改变不会沿用上次的候选，元数据改变会失效", () => {
    const index = vi.spyOn(Fuse.prototype, "setCollection");
    try {
      const a = candidate("first", "增量测试", "沙漠");
      const b = candidate("second", "增量测试", "雨林");
      const first = matchCapabilityCandidates([a, b], { query: "沙漠" });
      expect(first.results).toEqual([a.item]);
      const changed = structuredClone([b, a]);
      changed[0].item.available = false;
      const second = matchCapabilityCandidates(changed, { query: "雨林" });
      expect(second.results).toEqual([changed[0].item]);
      expect(index).toHaveBeenCalledTimes(1);
      changed[0].fields.pop();
      expect(matchCapabilityCandidates(changed, { query: "雨林" }).total).toBe(0);
      expect(index).toHaveBeenCalledTimes(2);
    } finally {
      index.mockRestore();
    }
  });

  it("空查询、限定标识、完整源、能力名、exact 和 regex 不请求语义，精确源不被可用镜像挤掉", async () => {
    const embeddingProvider = provider();
    const rows = [candidate("abc"), candidate("abc_mirror"), candidate("abd")];
    rows[0].item.available = false;
    const lookup = (query: string, match?: "exact" | "regex") =>
      matchCapabilityCandidatesAsync(rows, { query, match, embeddingProvider });
    expect((await lookup(" ")).total).toBe(3);
    expect((await lookup("gateway.search:ＡＢＣ")).results).toEqual([rows[0].item, rows[1].item]);
    expect((await lookup("gateway.search:abc:general")).results).toEqual([rows[0].item]);
    expect((await lookup("general")).total).toBe(3);
    expect((await lookup("abc", "exact")).total).toBe(0);
    expect((await lookup("abc$", "regex")).total).toBe(1);
    expect(embeddingProvider.embed).not.toHaveBeenCalled();
  });

  it("语义可单独召回，也能把多路共同命中的结果排在纯词法命中前，去重后再截断", async () => {
    const embeddingProvider = provider();
    const a = candidate("a", "时刻表");
    const b = candidate("b", "时刻表", "航班");
    const rows = [a, b, b];
    const options = { query: "时刻表", limit: 1, embeddingProvider };
    const firstPage = { page: 1, page_size: 1, total_pages: 2, total: 2 };
    expect(matchCapabilityCandidates(rows, options)).toEqual({ ...firstPage, results: [a.item] });
    expect(embeddingProvider.embed).not.toHaveBeenCalled();
    expect(await matchCapabilityCandidatesAsync(rows, options)).toEqual({ ...firstPage, results: [b.item] });
    expect(await matchCapabilityCandidatesAsync(rows, { ...options, page: 2 })).toEqual({ ...firstPage, page: 2, results: [a.item] });
    const input = { builtinFetch: [{ name: "rail", description: "列车" }, { name: "air", description: "航班" }] };
    const result = await discoverCapabilities(input, { query: "飞机起降时间", embeddingProvider });
    expect(result.total).toBe(1);
    expect(result.results[0].capability).toMatchObject({ name: "air" });
  });

  it("语义服务不可用时保留词法结果，调用方取消时终止发现", async () => {
    const embeddingProvider = provider();
    const rows = [candidate("code", "开源项目", "仓库")];
    const options = { query: "项目仓库", embeddingProvider };
    vi.mocked(embeddingProvider.embed).mockRejectedValue(new Error("离线"));
    expect(await matchCapabilityCandidatesAsync(rows, options)).toEqual({ page: 1, page_size: 10, total_pages: 1, total: 1, results: [rows[0].item] });
    const controller = new AbortController();
    vi.mocked(embeddingProvider.embed).mockImplementation(() => new Promise(() => {}));
    const pending = matchCapabilityCandidatesAsync(rows, { ...options, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
