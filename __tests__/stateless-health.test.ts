/**
 * getHealth 后端探测边界：
 * - 显式启用的 FlareSolverr 即使使用默认地址也必须真实出站，不能按地址猜测禁用；
 * - 没有配置搜索源时不得探测 SearXNG。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { getHealth } from "../src/health.js";
import { makeSettings } from "./helpers/settings.js";

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getHealth 探测边界", () => {
  it("显式启用 FlareSolverr 且地址为 http://127.0.0.1:8192 时必须真实探测", async () => {
    const settings = makeSettings({
      search: { sources: {} },
      flaresolverr: { enabled: true, url: "http://127.0.0.1:8192" },
      embedding: { enabled: false },
    });
    const probed: string[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: Parameters<typeof fetch>[0]) => {
        probed.push(requestUrl(input));
        return new Response("<html><body>ok</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      },
    );

    const report = await getHealth(
      {
        search: settings.search,
        flaresolverr: settings.flaresolverr,
        embedding: settings.embedding,
      },
      Date.now(),
    );

    expect(probed).toContain("http://127.0.0.1:8192");
    expect(probed).toHaveLength(1);
    expect(report.flaresolverr.status).toBe("up");
    expect(report.searxng).toBeUndefined();
  });

  it("无搜索源时不得探测 SearXNG", async () => {
    const settings = makeSettings({
      search: { sources: {} },
      flaresolverr: { enabled: false, url: "http://127.0.0.1:8192" },
      embedding: { enabled: false },
    });
    const probed: string[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: Parameters<typeof fetch>[0]) => {
        probed.push(requestUrl(input));
        return new Response("ok", { status: 200 });
      },
    );

    const report = await getHealth(
      {
        search: settings.search,
        flaresolverr: settings.flaresolverr,
        embedding: settings.embedding,
      },
      Date.now(),
    );

    expect(probed).toEqual([]);
    expect(report.searxng).toBeUndefined();
  });
});
