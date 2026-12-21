import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Reporter } from "../../src/cli/output.js";
import { run as enginesRun } from "../../src/cli/commands/engines.js";
import { loadSettingsFrom } from "../../src/settings/load.js";
import { sourcePolicy, sourcePolicyOverridden } from "../../src/sources/policy.js";
import { sourceStatePath } from "../../src/sources/runtime.js";
import { createSourceState } from "../../src/sources/state.js";

const reporter = new Reporter({ json: true, jsonl: false });
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2), "utf8");
}

function makeRoot(options: { persistent?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "asg-cli-source-status-"));
  dirs.push(root);
  write(join(root, "gateway.yaml"), {
    gateway: { host: "127.0.0.1", port: 1 },
    source_state: { persistent: options.persistent ?? true },
    search: {
      tavily: { enabled: true, quota: { limit: 50, period: "daily", retry_interval: 60 } },
      firecrawl: { enabled: false },
      sources: {
        searxng: {
          type: "searxng",
          url: "http://127.0.0.1:1",
          quota: { limit: 10 },
        },
      },
    },
    fetch: {
      tavily: { enabled: true },
      firecrawl: { enabled: true, quota: { limit: 10, period: "daily", retry_interval: 120 } },
    },
  });
  write(join(root, "secrets.yaml"), {
    search: {
      exa: { api_key: "secret-exa-key" },
      tavily: { api_key: "secret-tv-key" },
      firecrawl: { api_key: "secret-fc-key" },
    },
  });
  return root;
}

interface StatusRow {
  side: "search" | "fetch";
  id: string;
  enabled: boolean;
  available: boolean;
  used: number;
  limit: number;
  unit: string;
  period: string;
  reset_at: number | null;
  retry_at?: number;
  reason?: string;
  quota_source: "default" | "override";
}

interface StatusSnapshot {
  persistent: boolean;
  shared: boolean;
  scope: "installation" | "process";
  sources: StatusRow[];
}

describe("CLI 来源状态（asg engines status）", () => {
  it("复用源目录/原生抓取源同时展示搜索与抓取两侧状态，覆盖反图与配置实例，不泄漏账户/密钥", async () => {
    const root = makeRoot();
    const fixedNow = Date.now();
    const loaded = loadSettingsFrom(
      join(root, "gateway.yaml"),
      join(root, "secrets.yaml"),
      {},
    );
    const state = createSourceState({ path: sourceStatePath(root), now: () => fixedNow });
    try {
      const searchPolicy = sourcePolicy(
        loaded.settings,
        loaded.secrets,
        "search",
        "gateway.search:tavily",
      );
      state.reserve(searchPolicy)?.({ used: 2 });

      const fetchPolicy = sourcePolicy(
        loaded.settings,
        loaded.secrets,
        "fetch",
        "native:firecrawl",
      );
      state.reserve(fetchPolicy)?.({ exhausted: true, retryAfterMs: 60_000 });
    } finally {
      state.close();
    }

    const result = await enginesRun({ root, reporter, rest: ["status"] });
    const snapshot = result.data as StatusSnapshot;
    expect(snapshot).toMatchObject({
      persistent: true,
      shared: true,
      scope: "installation",
    });
    const rows = snapshot.sources;
    const byKey = new Map(rows.map((row) => [`${row.side}:${row.id}`, row]));

    const tavilySearch = byKey.get("search:gateway.search:tavily");
    expect(tavilySearch).toMatchObject({
      enabled: true,
      available: true,
      used: 2,
      limit: 50,
      unit: "credits",
      period: "daily",
      quota_source: "override",
    });
    expect(tavilySearch).not.toHaveProperty("override");
    expect(tavilySearch?.reset_at).toBeGreaterThan(fixedNow);

    expect(byKey.get("fetch:native:tavily")).toMatchObject({
      enabled: true,
      available: true,
      used: 2,
      limit: 50,
      unit: "credits",
      quota_source: "override",
    });

    const firecrawl = byKey.get("fetch:native:firecrawl");
    expect(firecrawl).toMatchObject({
      enabled: true,
      available: false,
      used: 1,
      limit: 10,
      unit: "credits",
      reason: "quota_exhausted",
      quota_source: "override",
    });
    expect(firecrawl?.retry_at).toBe(fixedNow + 60_000);

    expect(byKey.get("search:gateway.search:exa")).toMatchObject({
      enabled: false,
      available: false,
      limit: 10,
      unit: "usd",
      period: "monthly",
      quota_source: "default",
    });
    expect(byKey.get("search:gateway.reverse_image:tracemoe")).toMatchObject({
      enabled: true,
      unit: "requests",
      quota_source: "default",
    });
    expect(byKey.get("search:searxng")).toMatchObject({
      side: "search",
      limit: 10,
      unit: "requests",
      quota_source: "override",
    });
    expect(byKey.has("fetch:builtin:web")).toBe(false);

    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain("secret-tv-key");
    expect(serialized).not.toContain("secret-fc-key");
    expect(serialized).not.toMatch(/tavily:[0-9a-f]{64}/);
    expect(serialized).not.toContain("account");
    expect(result.human).toContain("gateway.search:tavily");
    expect(result.human).toContain("native:firecrawl");
    expect(result.human).toContain("credits");
    expect(result.human).not.toContain("secret-tv-key");
  });

  it("persistent=false 明确标记当前进程状态，不读取其他宿主用量且不创建状态库", async () => {
    const root = makeRoot({ persistent: false });
    const result = await enginesRun({ root, reporter, rest: ["status"] });
    const snapshot = result.data as StatusSnapshot;
    expect(snapshot).toMatchObject({
      persistent: false,
      shared: false,
      scope: "process",
    });
    expect(snapshot.sources.every((row) => row.used === 0)).toBe(true);
    expect(result.human).toContain("当前 CLI 进程");
    expect(result.human).toContain("不与其他宿主共享");
    expect(existsSync(sourceStatePath(root))).toBe(false);
  });

  it("显式配置的值等于默认值时仍标记为 override", async () => {
    const root = mkdtempSync(join(tmpdir(), "asg-cli-source-default-value-"));
    dirs.push(root);
    write(join(root, "gateway.yaml"), {
      gateway: { host: "127.0.0.1", port: 1 },
      search: {
        tavily: {
          enabled: true,
          quota: { limit: 1000, period: "monthly", retry_interval: 86_400 },
        },
      },
    });
    write(join(root, "secrets.yaml"), {
      search: { tavily: { api_key: "secret-tv-key" } },
    });
    const result = await enginesRun({ root, reporter, rest: ["status"] });
    const rows = (result.data as StatusSnapshot).sources;
    expect(
      rows.find((row) => row.side === "search" && row.id === "gateway.search:tavily"),
    ).toMatchObject({ quota_source: "override", limit: 1000, period: "monthly" });
    expect(
      rows.find((row) => row.side === "fetch" && row.id === "native:tavily"),
    ).toMatchObject({ quota_source: "override" });
  });

  it("未配置 quota 的配置源/扩展源不算覆盖，另一侧仅配置 retry_interval 不影响本侧", () => {
    const unconfigured = {
      search: { sources: { web: { type: "searxng" } } },
    };
    expect(sourcePolicyOverridden(unconfigured, "search", "web")).toBe(false);
    expect(sourcePolicyOverridden(unconfigured, "search", "gateway.search:ext")).toBe(false);

    const searchRetryOnly = {
      search: { tavily: { quota: { retry_interval: 60 } } },
    };
    expect(sourcePolicyOverridden(searchRetryOnly, "search", "gateway.search:tavily")).toBe(true);
    expect(sourcePolicyOverridden(searchRetryOnly, "fetch", "native:tavily")).toBe(false);

    const fetchRetryOnly = {
      fetch: { tavily: { quota: { retry_interval: 120 } } },
    };
    expect(sourcePolicyOverridden(fetchRetryOnly, "search", "gateway.search:tavily")).toBe(false);
    expect(sourcePolicyOverridden(fetchRetryOnly, "fetch", "native:tavily")).toBe(true);
  });

  it("状态库损坏时明确报错，不伪装成已用 0", async () => {
    const root = makeRoot();
    write(sourceStatePath(root), "not a sqlite database");
    await expect(enginesRun({ root, reporter, rest: ["status"] })).rejects.toMatchObject({
      code: "UNEXPECTED",
      exitCode: 1,
      message: expect.stringMatching(/读取来源状态失败/),
    });
  });
});
