import { appendFileSync } from "node:fs";

function log(ctx, entry) {
  const logPath = ctx?.pluginConfig?.logPath;
  if (typeof logPath === "string") {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  }
}

const FILE_DIGEST = "0123456789abcdef".repeat(4);
const WEB_REF = "web@https://example.com/article/1";
const FILE_REF = `file@${FILE_DIGEST}`;
const badLink = (ref) => () => ({ type: "item", data: {}, links: { target: { ref } } });
const badCollectionItem = (ref) => () => ({
  type: "collection",
  data: { items: [{ ref }] },
});

const CASES = {
  collection: () => ({
    type: "collection",
    version: "v1",
    data: {
      items: [
        { ref: "chain-a@item=1", text: "Item one", version: "v7" },
        { ref: "chain-a@item=2", text: "Item two" },
      ],
    },
    links: {
      next: { ref: "chain-a@collection-page2", text: "Next page", version: "v1" },
      prev: { ref: "chain-a@collection-page1", text: "Previous page" },
      related: { ref: "chain-b@item=1", text: "Related in B", version: "v9" },
    },
  }),
  "collection-page2": () => ({
    type: "collection",
    version: "v1",
    data: { items: [{ ref: "chain-a@item=2", text: "Item two" }] },
    links: { prev: { ref: "chain-a@collection", text: "Back", version: "v1" } },
  }),
  "empty-collection": () => ({ type: "collection", data: { items: [] } }),
  "item=1": () => ({ type: "item", data: { id: "1", marker: "item-one" }, version: "v7" }),
  "item=2": () => ({ type: "item", data: { id: "2" }, version: "v7" }),
  plain: () => ({ type: "plain", data: { value: 1, nested: { ok: true } } }),
  "linked-item": () => ({
    type: "item",
    version: "v2",
    data: { id: "linked" },
    links: { author: { ref: "chain-a@item=1", text: "Author", version: "v7" } },
  }),
  "link-other": () => ({
    type: "item",
    data: { id: "other" },
    links: { target: { ref: "chain-b@item=1", text: "B item", version: "v9" } },
  }),
  "link-web-file": () => ({
    type: "item",
    data: { id: "linked-web-file" },
    links: {
      page: { ref: WEB_REF, text: "Web page" },
      attachment: { ref: FILE_REF, text: "File", version: "file-v1" },
    },
  }),
  "collection-web-file": () => ({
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
  }),
  "bad-links": () => ({ type: "item", data: {}, links: [] }),
  "bad-links-record": () => ({ type: "item", data: {}, links: { next: "nope" } }),
  "link-invalid-ref": () => ({
    type: "item",
    data: {},
    links: { target: { ref: "missing-at" } },
  }),
  "link-nul": () => ({
    type: "item",
    data: {},
    links: { target: { ref: "chain-a@bad\u0000address" } },
  }),
  "link-unknown-namespace": () => ({
    type: "item",
    data: {},
    links: { target: { ref: "ghost@item=1" } },
  }),
  "link-bad-version": () => ({
    type: "item",
    data: {},
    links: { target: { ref: "chain-a@item=1", version: "" } },
  }),
  "link-bad-text": () => ({
    type: "item",
    data: {},
    links: { target: { ref: "chain-a@item=1", text: 123 } },
  }),
  "link-web-invalid-url": badLink("web@not-a-url"),
  "link-web-non-public": badLink("web@ftp://example.com/a"),
  "link-web-credentials": badLink("web@https://user:pass@example.com/a"),
  "link-file-short": badLink("file@abc123"),
  "link-file-nonhex": badLink(`file@${"g".repeat(64)}`),
  "link-file-uppercase": badLink(`file@${"A".repeat(64)}`),
  "link-empty-address": badLink("chain-a@"),
  "link-empty-ref": badLink(""),
  "link-web-empty": badLink("web@"),
  "link-file-empty": badLink("file@"),
  "bad-collection-item-web-invalid-url": badCollectionItem("web@not-a-url"),
  "bad-collection-item-web-non-public": badCollectionItem("web@ftp://example.com/a"),
  "bad-collection-item-web-credentials": badCollectionItem("web@https://user:pass@example.com/a"),
  "bad-collection-item-file-short": badCollectionItem("file@abc123"),
  "bad-collection-item-file-nonhex": badCollectionItem(`file@${"g".repeat(64)}`),
  "bad-collection-item-file-uppercase": badCollectionItem(`file@${"A".repeat(64)}`),
  "bad-collection-item-empty-address": badCollectionItem("chain-a@"),
  "bad-collection-item-empty-ref": badCollectionItem(""),
  "bad-collection-item-web-empty": badCollectionItem("web@"),
  "bad-collection-item-file-empty": badCollectionItem("file@"),
  "bad-collection-item-nul": badCollectionItem("chain-a@bad\u0000address"),
  "bad-collection-not-object": () => ({ type: "collection", data: null }),
  "bad-collection-missing-items": () => ({ type: "collection", data: {} }),
  "bad-collection-items-not-array": () => ({
    type: "collection",
    data: { items: "nope" },
  }),
  "bad-collection-item-shape": () => ({
    type: "collection",
    data: { items: [{ text: "no ref" }] },
  }),
  "bad-collection-item-ref": () => ({
    type: "collection",
    data: { items: [{ ref: "missing-at" }] },
  }),
  "bad-collection-item-namespace": () => ({
    type: "collection",
    data: { items: [{ ref: "ghost@item=1" }] },
  }),
  "bad-collection-item-version": () => ({
    type: "collection",
    data: { items: [{ ref: "chain-a@item=1", version: "" }] },
  }),
};

export async function resolve(address, options, ctx) {
  log(ctx, {
    stage: "resolve",
    plugin: "chain-a",
    address,
    version: options.version ?? null,
    hasSignal: options.signal instanceof AbortSignal,
  });
  const factory = CASES[address];
  if (factory) return factory();
  return {
    type: "item",
    data: { address, requestedVersion: options.version ?? null },
  };
}

export const engine = {
  id: "gateway.search:chain-a",
  group: "gateway.search",
  name: "chain-a",
  kind: "gateway",
  displayName: "Chain A Search",
  capabilities: () => [
    { category: "general", requiresQuery: true },
    { category: "chain_a_scope", own: true, requiresQuery: false },
  ],
  available: () => true,
  enabled: () => true,
  runtime: {
    kind: "search",
    async search(query, options, ctx) {
      log(ctx, {
        stage: "search",
        plugin: "chain-a",
        query,
        categories: [...options.categories],
        scope: options.scope ?? null,
        hasScope: Object.prototype.hasOwnProperty.call(options, "scope"),
        optionsKeys: Object.keys(options).sort(),
      });
      if (query === "many") {
        const results = [1, 2, 3, 4, 5].map((index) => ({
          ref: `chain-a@item=${index}`,
          text: `Hit ${index} line`,
        }));
        return { ok: true, latencyMs: 1, results };
      }
      return {
        ok: true,
        latencyMs: 1,
        results: [{ ref: "chain-a@item=1", text: `Hit:${query}` }],
      };
    },
  },
};
