import { afterEach, describe, expect, it } from "vitest";
import { parseManifest } from "../src/extensions/manifest.js";
import { createFetchService } from "../src/fetch/service.js";
import { fetchServiceDeps, makeSettings } from "./helpers/settings.js";
import { createSilentLogger } from "./helpers/logger.js";
import {
  createObjectChainRoot,
  loadObjectChainExtensions,
  removeObjectChainRoot,
  type ObjectChainRoot,
} from "./helpers/object-chain-fixture.js";

const FILE_DIGEST = "0123456789abcdef".repeat(4);
const WEB_REF = "web@https://example.com/article/1";
const FILE_REF = `file@${FILE_DIGEST}`;

interface ResolveEnv {
  env: ObjectChainRoot;
  fetchService: ReturnType<typeof createFetchService>;
}

const roots: ObjectChainRoot[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeObjectChainRoot(root);
});

function manifestWith(objects: unknown[]): string {
  return JSON.stringify({
    id: "demo-objects",
    name: "Demo Objects",
    version: "1.0.0",
    api_version: 2,
    provides: [],
    entry: "index.mjs",
    objects,
  });
}

function objectDefinition(type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type,
    schema: { type: "object" },
    ...extra,
  };
}

async function createResolveEnv(
  ids: readonly string[] = ["chain-a", "chain-b"],
): Promise<ResolveEnv> {
  const env = createObjectChainRoot(ids);
  roots.push(env);
  const loaded = await loadObjectChainExtensions(env);
  expect(loaded.errors).toEqual([]);
  const settings = makeSettings();
  const fetchService = createFetchService(
    { ...fetchServiceDeps(settings), plugins: { objects: loaded.objects } },
    createSilentLogger(),
  );
  return { env, fetchService };
}

describe("V2 manifest 与 loader 的 objects.searchable", () => {
  it("接受布尔 searchable 并在解析结果中保留", () => {
    const parsed = parseManifest(
      manifestWith([
        objectDefinition("item", { searchable: true }),
        objectDefinition("plain", { searchable: false }),
        objectDefinition("compat"),
      ]),
    );
    expect(parsed.objects).toMatchObject([
      { type: "item", searchable: true },
      { type: "plain", searchable: false },
      { type: "compat" },
    ]);
  });

  it("拒绝非布尔的 objects[].searchable", () => {
    for (const searchable of ["true", 1, null, {}, []]) {
      expect(
        () => parseManifest(manifestWith([objectDefinition("item", { searchable })])),
        JSON.stringify(searchable),
      ).toThrow(/searchable/);
    }
  });

  it("loader 保留 searchable:true 与现有对象声明，插件引擎归属 manifest.id", async () => {
    const env = createObjectChainRoot(["chain-a", "chain-b"]);
    roots.push(env);
    const loaded = await loadObjectChainExtensions(env);
    expect(loaded.errors).toEqual([]);
    const plugin = loaded.objects.get("chain-a");
    expect(plugin).toBeDefined();
    expect(plugin!.objects).toContainEqual(expect.objectContaining({ type: "item", searchable: true }));
    expect(plugin!.objects).toContainEqual(expect.objectContaining({ type: "collection", searchable: true }));
    expect(plugin!.objects).toContainEqual(expect.objectContaining({ type: "plain" }));
    const collection = plugin!.objects.find((item) => item.type === "collection");
    expect(collection?.schema).toMatchObject({
      type: "object",
      properties: {
        items: {
          type: "array",
          items: { type: "object" },
        },
      },
    });
    expect(loaded.engines.find((engine) => engine.pluginId === "chain-a")).toMatchObject({
      id: "gateway.search:chain-a",
      pluginId: "chain-a",
    });
  });
});

describe("对象 resolve 端到端：links 与 collection 引用链", () => {
  it("返回可选顶层 links，type=collection 的 data.items 为引用记录数组，并可继续解析分页与条目", async () => {
    const { fetchService } = await createResolveEnv();
    const resolved = await fetchService.resolve("chain-a@collection");
    expect(resolved).toMatchObject({
      ok: true,
      ref: "chain-a@collection",
      type: "collection",
      version: "v1",
    });
    expect(resolved.data).toEqual({
      items: [
        { ref: "chain-a@item=1", text: "Item one", version: "v7" },
        { ref: "chain-a@item=2", text: "Item two" },
      ],
    });
    expect(resolved.links).toMatchObject({
      next: { ref: "chain-a@collection-page2", text: "Next page", version: "v1" },
      prev: { ref: "chain-a@collection-page1", text: "Previous page" },
      related: { ref: "chain-b@item=1", text: "Related in B", version: "v9" },
    });

    const next = await fetchService.resolve(resolved.links!.next!.ref, {
      version: resolved.links!.next!.version,
    });
    expect(next).toMatchObject({ ok: true, ref: "chain-a@collection-page2", type: "collection", version: "v1" });
    expect(next.links).toMatchObject({ prev: { ref: "chain-a@collection" } });

    const related = await fetchService.resolve(resolved.links!.related!.ref, {
      version: resolved.links!.related!.version,
    });
    expect(related).toMatchObject({
      ok: true,
      ref: "chain-b@item=1",
      type: "item",
      version: "v9",
      data: { id: "1", owner: "chain-b" },
    });

    const item = await fetchService.resolve("chain-a@item=1", { version: "v7" });
    expect(item).toMatchObject({
      ok: true,
      ref: "chain-a@item=1",
      type: "item",
      version: "v7",
      data: { id: "1", marker: "item-one" },
    });
  });

  it("允许跨已注册插件的 links 引用，并保留空集合", async () => {
    const { fetchService } = await createResolveEnv();
    const cross = await fetchService.resolve("chain-a@link-other");
    expect(cross).toMatchObject({
      ok: true,
      links: { target: { ref: "chain-b@item=1", text: "B item", version: "v9" } },
    });
    expect(await fetchService.resolve("chain-a@empty-collection")).toMatchObject({
      ok: true,
      type: "collection",
      data: { items: [] },
    });
  });

  it("允许 links 与 collection items 中合法的 web@ URL 和 file@ 摘要", async () => {
    const { fetchService } = await createResolveEnv();
    expect(FILE_DIGEST).toMatch(/^[0-9a-f]{64}$/);
    expect(await fetchService.resolve("chain-a@link-web-file")).toMatchObject({
      ok: true,
      ref: "chain-a@link-web-file",
      type: "item",
      links: {
        page: { ref: WEB_REF, text: "Web page" },
        attachment: { ref: FILE_REF, text: "File", version: "file-v1" },
      },
    });
    expect(await fetchService.resolve("chain-a@collection-web-file")).toMatchObject({
      ok: true,
      ref: "chain-a@collection-web-file",
      type: "collection",
      version: "v2",
      data: {
        items: [
          { ref: WEB_REF, text: "Web item" },
          { ref: FILE_REF, text: "File item", version: "file-v1" },
        ],
      },
      links: {
        next: { ref: "web@https://example.com/next?page=2", text: "Next web page" },
        attachment: { ref: FILE_REF, text: "Attachment", version: "file-v1" },
      },
    });
  });

  it("兼容未返回 links 及未声明 searchable 的现有对象", async () => {
    const { fetchService } = await createResolveEnv();
    const plain = await fetchService.resolve("chain-a@plain");
    expect(plain).toMatchObject({
      ok: true,
      ref: "chain-a@plain",
      type: "plain",
      data: { value: 1, nested: { ok: true } },
    });
    expect(plain).not.toHaveProperty("links");

    const linked = await fetchService.resolve("chain-a@linked-item");
    expect(linked).toMatchObject({
      ok: true,
      ref: "chain-a@linked-item",
      type: "item",
      version: "v2",
      data: { id: "linked" },
      links: { author: { ref: "chain-a@item=1", text: "Author", version: "v7" } },
    });
  });

  it("校验非法地址、未注册命名空间与版本不符", async () => {
    const { fetchService } = await createResolveEnv();
    const cases: Array<[string, string, string]> = [
      ["格式非法", "missing-at", "OBJECT_INVALID_REF"],
      ["地址为空", "chain-a@", "OBJECT_INVALID_REF"],
      ["地址含 NUL", "chain-a@bad\u0000address", "OBJECT_INVALID_REF"],
      ["未注册命名空间", "ghost@item=1", "OBJECT_NOT_FOUND"],
    ];
    for (const [label, ref, code] of cases) {
      expect(await fetchService.resolve(ref), label).toMatchObject({ ok: false, ref, code });
    }
    expect(await fetchService.resolve("chain-a@item=1", { version: "v8" })).toMatchObject({
      ok: false,
      ref: "chain-a@item=1",
      code: "OBJECT_VERSION_MISMATCH",
    });
  });

  it("拒绝无效集合：data/items 形状与引用记录非法", async () => {
    const { fetchService } = await createResolveEnv();
    const invalid = [
      "bad-collection-not-object",
      "bad-collection-missing-items",
      "bad-collection-items-not-array",
      "bad-collection-item-shape",
      "bad-collection-item-ref",
      "bad-collection-item-namespace",
      "bad-collection-item-version",
      "bad-collection-item-web-invalid-url",
      "bad-collection-item-web-non-public",
      "bad-collection-item-web-credentials",
      "bad-collection-item-file-short",
      "bad-collection-item-file-nonhex",
      "bad-collection-item-file-uppercase",
      "bad-collection-item-empty-address",
      "bad-collection-item-empty-ref",
      "bad-collection-item-web-empty",
      "bad-collection-item-file-empty",
      "bad-collection-item-nul",
    ];
    for (const address of invalid) {
      const ref = `chain-a@${address}`;
      expect(await fetchService.resolve(ref), address).toMatchObject({
        ok: false,
        ref,
        code: "OBJECT_INVALID_RESULT",
      });
    }
  });

  it("拒绝非法 links 记录，并拒绝指向未注册命名空间的 links", async () => {
    const { fetchService } = await createResolveEnv();
    const invalid = [
      "bad-links",
      "bad-links-record",
      "link-invalid-ref",
      "link-nul",
      "link-unknown-namespace",
      "link-bad-version",
      "link-bad-text",
      "link-web-invalid-url",
      "link-web-non-public",
      "link-web-credentials",
      "link-file-short",
      "link-file-nonhex",
      "link-file-uppercase",
      "link-empty-address",
      "link-empty-ref",
      "link-web-empty",
      "link-file-empty",
    ];
    for (const address of invalid) {
      const ref = `chain-a@${address}`;
      expect(await fetchService.resolve(ref), address).toMatchObject({
        ok: false,
        ref,
        code: "OBJECT_INVALID_RESULT",
      });
    }

    const isolated = await createResolveEnv(["chain-a"]);
    expect(await isolated.fetchService.resolve("chain-a@link-other")).toMatchObject({
      ok: false,
      ref: "chain-a@link-other",
      code: "OBJECT_INVALID_RESULT",
    });
  });
});
