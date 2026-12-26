import { describe, expect, it } from "vitest";
import {
  isValidEntryName,
  isValidExtensionId,
  isValidExtensionVersion,
  parseManifest,
} from "../../src/extensions/manifest.js";

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "demo-fetch",
    name: "Demo Fetch",
    version: "1.2.3",
    api_version: 2,
    provides: ["fetch"],
    entry: "index.mjs",
    ...overrides,
  });
}

describe("插件 manifest", () => {
  it("接受最小 manifest 与可选 description", () => {
    const parsed = parseManifest(manifest({ description: "示例插件" }));
    expect(parsed).toEqual({
      id: "demo-fetch",
      name: "Demo Fetch",
      version: "1.2.3",
      api_version: 2,
      provides: ["fetch"],
      entry: "index.mjs",
      description: "示例插件",
    });
  });

  it("接受 search、fetch 或两者，并保留声明顺序", () => {
    expect(parseManifest(manifest({ provides: ["search"] })).provides).toEqual(["search"]);
    expect(parseManifest(manifest({ provides: ["search", "fetch"] })).provides).toEqual([
      "search",
      "fetch",
    ]);
  });

  it("拒绝非法 JSON，并给出中文说明", () => {
    expect(() => parseManifest("{")).toThrow(/不是合法 JSON/);
  });

  it("校验 id 规则", () => {
    for (const id of ["ab", "ABC", "-abc", "abc-", ".abc", "a".repeat(65), "中文"]) {
      expect(() => parseManifest(manifest({ id })), id).toThrow(/id 必须/);
    }
    expect(isValidExtensionId("abc")).toBe(true);
    expect(isValidExtensionId("a.b_c-1")).toBe(true);
  });

  it("校验 name 与 version", () => {
    expect(() => parseManifest(manifest({ name: "" }))).toThrow(/name/);
    expect(() => parseManifest(manifest({ version: "1.2" }))).toThrow(/version/);
    expect(() => parseManifest(manifest({ version: "v1.2.3" }))).toThrow(/version/);
    expect(isValidExtensionVersion("1.2.3-beta.1")).toBe(true);
  });

  it("只接受 api_version 2", () => {
    expect(parseManifest(manifest()).api_version).toBe(2);
    for (const apiVersion of [1, 3, "2", undefined]) {
      expect(
        () => parseManifest(manifest({ api_version: apiVersion })),
        String(apiVersion),
      ).toThrow(/asg-extension\.json.*api_version.*2/);
    }
  });

  it("api_version 错误只提示 V2 清单，不提示旧清单或旧版本号", () => {
    let message = "";
    try {
      parseManifest(manifest({ api_version: 1 }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("asg-extension.json");
    expect(message).not.toMatch(/0\.4\.0|0\.2\.x|V1|asg-plugin\.json/);
  });

  it("provides 只接受 search/fetch", () => {
    expect(parseManifest(manifest({ provides: [] })).provides).toEqual([]);
    expect(parseManifest(manifest({ provides: ["fetch", "fetch"] })).provides).toEqual([
      "fetch",
      "fetch",
    ]);
    expect(() => parseManifest(manifest({ provides: ["other"] }))).toThrow(/provides/);
  });

  it("services 可以缺省、留空或声明全部六种服务", () => {
    expect(parseManifest(manifest())).not.toHaveProperty("services");
    expect(parseManifest(manifest({ services: [] })).services).toEqual([]);
    for (const services of [
      ["cache"],
      ["index"],
      ["http"],
      ["fetch"],
      ["browser"],
      ["files"],
      ["cache", "index", "http", "fetch", "browser", "files"],
    ]) {
      expect(parseManifest(manifest({ services })).services).toEqual(services);
    }
  });

  it("services 拒绝未知值、非数组与重复值", () => {
    for (const services of [["other"], ["cache", "other"], "cache", {}, null, [1]]) {
      expect(
        () => parseManifest(manifest({ services })),
        JSON.stringify(services),
      ).toThrow(/services/);
    }
    for (const services of [
      ["cache", "cache"],
      ["index", "index"],
      ["http", "fetch", "browser", "files", "index", "cache", "files"],
    ]) {
      expect(
        () => parseManifest(manifest({ services })),
        JSON.stringify(services),
      ).toThrow(/services.*重复/);
    }
  });

  it("entry 只能是单个 .mjs/.js 文件名", () => {
    for (const entry of [
      "dist/index.mjs",
      "../index.mjs",
      "/index.mjs",
      "index.txt",
      "C:\\index.mjs",
      "C:index.js",
      "index..mjs",
      ".mjs",
    ]) {
      expect(() => parseManifest(manifest({ entry })), entry).toThrow(/entry/);
    }
    expect(isValidEntryName("index.js")).toBe(true);
    expect(isValidEntryName("x.y.mjs")).toBe(true);
    expect(isValidEntryName("index_mjs.js")).toBe(true);
  });
});

describe("插件 manifest 的 backends", () => {
  const backend = {
    id: "demo-api",
    name: "Demo API",
    description: "示例后端",
    aliases: ["demo_old", "demo-old"],
  };

  it("合法 backends 通过并原样保留", () => {
    const parsed = parseManifest(manifest({ backends: [backend] }));
    expect(parsed.backends).toEqual([backend]);
  });

  it("没有 backends 时不产生该字段", () => {
    expect(parseManifest(manifest())).not.toHaveProperty("backends");
  });

  it("校验 backend id 规则", () => {
    for (const id of ["ab", "ABC", "-abc", "abc-", ".abc", "a".repeat(65), "中文"]) {
      expect(
        () => parseManifest(manifest({ backends: [{ ...backend, id }] })),
        id,
      ).toThrow(/backends\[\]\.id|重复 id/);
    }
  });

  it("校验 backend name 必填", () => {
    expect(() =>
      parseManifest(manifest({ backends: [{ id: "demo-api", name: "" }] })),
    ).toThrow(/backends\[\]\.name/);
  });

});

describe("插件 manifest 的 fetch_channels 与 search_engines", () => {
  it("原样保留通道和搜索源", () => {
    const parsed = parseManifest(
      manifest({
        fetch_channels: [
          {
            id: "example:cli",
            name: "Example CLI",
            description: "示例通道",
            backends: ["demo-api"],
            aliases: ["example"],
          },
        ],
        search_engines: [
          {
            id: "gateway.search:example",
            name: "Example Search",
            description: "示例搜索源",
          },
        ],
      }),
    );
    expect(parsed.fetch_channels).toHaveLength(1);
    expect(parsed.search_engines).toHaveLength(1);
  });
});

describe("插件 manifest 的 search_engines discovery", () => {
  it("接受可选 discovery 的 description 与 aliases 并原样保留", () => {
    const engines = [
      {
        id: "gateway.search:demo",
        discovery: { description: "单类别能力说明", aliases: ["演示", "demo"] },
      },
      { id: "gateway.search:other" },
    ];
    const parsed = parseManifest(manifest({ provides: ["search"], search_engines: engines }));
    expect(parsed.search_engines).toEqual(engines);
  });

  it("拒绝非法 discovery 结构与空白字段", () => {
    const cases: Array<[string, unknown]> = [
      ["非对象", "x"],
      ["null", null],
      ["数组", []],
      ["空描述", { description: "   " }],
      ["非字符串描述", { description: 1 }],
      ["非数组别名", { aliases: "演示" }],
      ["别名含空白", { aliases: ["演示", " "] }],
      ["别名含非字符串", { aliases: ["演示", 2] }],
    ];
    for (const [label, discovery] of cases) {
      expect(
        () =>
          parseManifest(
            manifest({
              provides: ["search"],
              search_engines: [{ id: "gateway.search:demo", discovery }],
            }),
          ),
        label,
      ).toThrow(/search_engines\.0\.discovery/);
    }
  });
});

describe("插件 manifest 的 objects", () => {
  const object = {
    type: "video.comment",
    description: "视频评论集合",
    aliases: ["评论区", "video replies"],
    ref_syntax: "demo@video.comment={video_id}",
    examples: ["demo@video.comment=12345"],
    schema: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, content: { type: "string" } },
        required: ["id", "content"],
      },
    },
  };

  it("接受 objects 并保留声明与业务 schema（provides 可为空）", () => {
    const parsed = parseManifest(
      manifest({ id: "demo-objects", provides: [], objects: [object] }),
    );
    expect(parsed.provides).toEqual([]);
    expect(parsed.objects).toEqual([object]);
  });

  it("没有 objects 时解析结果不含该字段", () => {
    expect(parseManifest(manifest())).not.toHaveProperty("objects");
  });

  it("拒绝非数组、非字符串或空白的对象别名", () => {
    for (const aliases of ["评论区", null, ["评论区", 42], ["  "]]) {
      expect(() => parseManifest(manifest({ objects: [{ ...object, aliases }] })))
        .toThrow(/objects\.0\.aliases/);
    }
  });

  it("description / aliases / ref_syntax / examples 可选，schema 必填且必须为对象", () => {
    const minimal = { type: "note", schema: { type: "object" } };
    expect(parseManifest(manifest({ objects: [minimal] })).objects).toEqual([minimal]);
    for (const schema of [undefined, null, [], "object"]) {
      expect(
        () => parseManifest(manifest({ objects: [{ type: "note", ...(schema === undefined ? {} : { schema }) }] })),
        String(schema),
      ).toThrow(/schema|必填|required/);
    }
  });

  it("array 类型 schema 必须声明 items，但内容不按 config_schema 校验", () => {
    expect(() =>
      parseManifest(manifest({ objects: [{ type: "list", schema: { type: "array" } }] })),
    ).toThrow(/items/);

    const arbitrary = {
      type: "array",
      items: { $ref: "#/definitions/item", pattern: "^x" },
      oneOf: [{ type: "string" }, { type: "number" }],
    };
    expect(
      parseManifest(manifest({ objects: [{ type: "list", schema: arbitrary }] })).objects?.[0]?.schema,
    ).toEqual(arbitrary);
  });

  it("拒绝空 type 与插件内重复 type", () => {
    for (const type of ["", "   "]) {
      expect(
        () => parseManifest(manifest({ objects: [{ type, schema: { type: "object" } }] })),
        JSON.stringify(type),
      ).toThrow(/type/);
    }
    expect(() =>
      parseManifest(
        manifest({
          objects: [
            { type: "note", schema: { type: "object" } },
            { type: "note", schema: { type: "object" } },
          ],
        }),
      ),
    ).toThrow(/唯一/);
  });

  it("拒绝 web / file 占用网关保留对象命名空间", () => {
    for (const id of ["web", "file"]) {
      expect(() =>
        parseManifest(
          manifest({ id, objects: [{ type: "note", schema: { type: "object" } }] }),
        ),
      ).toThrow(/保留/);
    }
  });
});

describe("插件 manifest 的 config_schema", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["base_url"],
    properties: {
      enabled: { type: "boolean", default: true, description: "总开关" },
      base_url: { type: "string", description: "上游根地址" },
      limit: { type: "integer", default: 10, minimum: 1, maximum: 50 },
      retry: {
        type: "object",
        additionalProperties: false,
        properties: {
          times: { type: "integer", default: 2 },
        },
        default: {},
      },
    },
  };

  it("没有 config_schema 时解析结果不含该字段", () => {
    const parsed = parseManifest(manifest());
    expect(parsed).not.toHaveProperty("config_schema");
    expect(parsed).toEqual({
      id: "demo-fetch",
      name: "Demo Fetch",
      version: "1.2.3",
      api_version: 2,
      provides: ["fetch"],
      entry: "index.mjs",
    });
  });

  it("保留合法的 config_schema", () => {
    const parsed = parseManifest(manifest({ config_schema: schema }));
    expect(parsed.config_schema).toEqual(schema);
  });

  it("拒绝未知关键字（$ref / pattern），并带路径", () => {
    const withRef = {
      type: "object",
      properties: { a: { $ref: "#/definitions/x" } },
    };
    expect(() => parseManifest(manifest({ config_schema: withRef }))).toThrow(
      /config_schema\.properties\.a\.\$ref/,
    );

    const withPattern = {
      type: "object",
      properties: { base_url: { type: "string", pattern: "^https://" } },
    };
    expect(() => parseManifest(manifest({ config_schema: withPattern }))).toThrow(
      /config_schema\.properties\.base_url\.pattern/,
    );
  });

  it("拒绝根节点不是 object", () => {
    expect(() =>
      parseManifest(manifest({ config_schema: { type: "string", properties: {} } })),
    ).toThrow(/根节点 type 必须是 "object"/);
    expect(() => parseManifest(manifest({ config_schema: "nope" }))).toThrow(
      /config_schema.*必须是对象/,
    );
  });

  it("拒绝 required 引用不存在的字段", () => {
    expect(() =>
      parseManifest(
        manifest({
          config_schema: {
            type: "object",
            required: ["missing"],
            properties: { base_url: { type: "string" } },
          },
        }),
      ),
    ).toThrow(/missing.*未在 properties 中声明/);
  });

  it("拒绝 properties 放在非 object、items 放在非 array", () => {
    expect(() =>
      parseManifest(
        manifest({
          config_schema: {
            type: "object",
            properties: { a: { type: "string", properties: {} } },
          },
        }),
      ),
    ).toThrow(/properties.*只有 type 为 object/);

    expect(() =>
      parseManifest(
        manifest({
          config_schema: {
            type: "object",
            properties: { a: { type: "string", items: { type: "string" } } },
          },
        }),
      ),
    ).toThrow(/items.*只有 type 为 array/);
  });

  it("拒绝超过深度与节点上限", () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 8; i += 1) {
      deep = { type: "object", properties: { child: deep } };
    }
    expect(() => parseManifest(manifest({ config_schema: deep }))).toThrow(
      /深度不能超过 8 层/,
    );

    const wide = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 300 }, (_, index) => [`f${index}`, { type: "string" }]),
      ),
    };
    expect(() => parseManifest(manifest({ config_schema: wide }))).toThrow(
      /节点总数不能超过 256/,
    );
  });
});
