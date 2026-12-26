/** 第三方扩展 manifest 的解析。
 *
 * 只接受 V2：`asg-extension.json` + `api_version: 2`。
 *
 * 这一层不做严格校验：未知字段忽略，只保留字段类型、必填项和路径安全约束。
 */

import path from "node:path";
import { z } from "zod";
import { validateConfigSchemaDefinition } from "./config.js";

/** 扩展 id：3-64 位小写字母/数字/`. _ -`，首尾必须是字母或数字。 */
export const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/;

/** 扩展版本：语义化版本的主干 + 可选预发布后缀（不接受 build 元数据）。 */
export const EXTENSION_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** 扩展能力：search 表示搜索源，fetch 表示抓取实现。 */
export const EXTENSION_PROVIDES = ["search", "fetch"] as const;

export type ExtensionProvide = (typeof EXTENSION_PROVIDES)[number];

/** 扩展可声明的宿主服务：缓存、向量索引、基础 HTTP、抓取、浏览器、文件与内部 MCP。 */
export const EXTENSION_SERVICES = ["cache", "index", "http", "fetch", "browser", "files", "mcp"] as const;

export type ExtensionService = (typeof EXTENSION_SERVICES)[number];

const EXTENSION_SERVICES_MESSAGE = `services 只能包含 ${EXTENSION_SERVICES.join(" / ")}`;

/** V2 manifest 文件名；0.4.0 起是唯一接受的 manifest 文件。 */
export const V2_MANIFEST_FILE = "asg-extension.json";

/** manifest 声明的后端：只描述身份与旧名，不承载代码。 */
const backendSchema = z.object({
  id: z
    .string()
    .regex(
      EXTENSION_ID_RE,
      "backends[].id 必须是 3-64 位小写字母/数字/._-，且首尾为字母或数字",
    ),
  name: z.string().min(1, "backends[].name 不能为空"),
  description: z.string().optional(),
  /** 历史安装名/通道别名；用于兼容旧安装与配置键。 */
  aliases: z.array(z.string()).optional(),
});

export type ExtensionBackend = z.infer<typeof backendSchema>;

/** V2 抓取通道声明。 */
const fetchChannelSchema = z.object({
  id: z.string().min(1, "fetch_channels[].id 不能为空"),
  name: z.string().optional(),
  description: z.string().optional(),
  backends: z.array(z.string()).optional(),
  aliases: z.array(z.string()).optional(),
});

export type ExtensionFetchChannel = z.infer<typeof fetchChannelSchema>;

/** 单类别搜索能力的可选发现元数据；只补充展示/发现字段，不参与选源与类别路由。 */
const searchDiscoverySchema = z.object({
  description: z
    .string()
    .refine(
      (value) => value.trim().length > 0,
      "search_engines[].discovery.description 不能为空",
    )
    .optional(),
  aliases: z
    .array(
      z.string().refine(
        (value) => value.trim().length > 0,
        "search_engines[].discovery.aliases 不能包含空别名",
      ),
      "search_engines[].discovery.aliases 必须是字符串数组",
    )
    .optional(),
});

export type ExtensionSearchDiscovery = z.infer<typeof searchDiscoverySchema>;

/** V2 搜索源声明。 */
const searchEngineSchema = z.object({
  id: z.string().min(1, "search_engines[].id 不能为空"),
  name: z.string().optional(),
  description: z.string().optional(),
  /** 可选；仅在该搜索源的全部能力属于同一类别时用于能力展示与发现。 */
  discovery: searchDiscoverySchema.optional(),
});

export type ExtensionSearchEngine = z.infer<typeof searchEngineSchema>;

/** V2 业务对象声明：仅用于发现与展示，schema 不做宿主侧深度解析。 */
const objectDefinitionSchema = z
  .object({
    type: z
      .string()
      .min(1, "objects[].type 不能为空")
      .refine((value) => value.trim().length > 0, "objects[].type 不能为空"),
    description: z.string().optional(),
    /** 对象业务别名只用于能力发现，不参与引用解析。 */
    aliases: z.array(
      z.string().refine((value) => value.trim().length > 0, "对象别名不能为空"),
      "objects[].aliases 必须是字符串数组",
    ).optional(),
    ref_syntax: z.string().optional(),
    examples: z.array(z.string(), "objects[].examples 必须是字符串数组").optional(),
    /** 是否允许作为范围搜索对象；可选，默认 false。 */
    searchable: z.boolean("objects[].searchable 必须是布尔值").optional(),
    /** 业务数据 schema 作为发现元数据原样保留，不复用 config_schema 解析器。 */
    schema: z.record(z.string(), z.unknown(), { error: "objects[].schema 必须是对象" }),
  })
  .superRefine((value, ctx) => {
    const schema = value.schema;
    const type = schema.type;
    const isArray = type === "array" || (Array.isArray(type) && type.includes("array"));
    if (isArray && schema.items === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["schema", "items"],
        message: "objects[].schema.items: 数组类型必须声明 items",
      });
    }
  });

export type ExtensionObjectDefinition = z.infer<typeof objectDefinitionSchema>;

const commonFields = {
  id: z
    .string()
    .regex(EXTENSION_ID_RE, "id 必须是 3-64 位小写字母/数字/._-，且首尾为字母或数字"),
  name: z.string().min(1, "name 不能为空"),
  version: z
    .string()
    .regex(EXTENSION_VERSION_RE, "version 必须是语义化版本，例如 1.2.3 或 1.2.3-beta.1"),
  provides: z.array(z.enum(EXTENSION_PROVIDES, "provides 只能包含 search / fetch")),
  entry: z
    .string()
    .min(1, "entry 不能为空")
    .refine((value) => isValidEntryName(value), "entry 只能是单个 .mjs / .js 文件名"),
  description: z.string().optional(),
  config_schema: z.unknown().optional(),
};

const manifestV2Schema = z.object({
  ...commonFields,
  api_version: z.literal(2, "api_version 必须是 2"),
  backends: z.array(backendSchema).optional(),
  fetch_channels: z.array(fetchChannelSchema).optional(),
  search_engines: z.array(searchEngineSchema).optional(),
  /** 只允许声明已支持的服务，省略或空数组均表示不使用。 */
  services: z
    .array(z.enum(EXTENSION_SERVICES, EXTENSION_SERVICES_MESSAGE), "services 必须是数组")
    .refine((items) => new Set(items).size === items.length, "services 不允许重复值")
    .optional(),
  objects: z
    .array(objectDefinitionSchema)
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      items.forEach((item, index) => {
        if (seen.has(item.type)) {
          ctx.addIssue({
            code: "custom",
            path: [index, "type"],
            message: `objects[].type 在插件内必须唯一：${item.type}`,
          });
          return;
        }
        seen.add(item.type);
      });
    })
    .optional(),
}).superRefine((value, ctx) => {
  if (
    value.objects &&
    value.objects.length > 0 &&
    (value.id === "web" || value.id === "file")
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["id"],
      message: `id ${value.id} 是网关保留的对象命名空间，插件不能声明 objects`,
    });
  }
});

type ParsedManifestV2 = z.infer<typeof manifestV2Schema>;

export type ExtensionManifestV2 = Omit<ParsedManifestV2, "config_schema"> & {
  config_schema?: Record<string, unknown>;
};
/** 0.4.0 起 manifest 只有 V2 一种形态。 */
export type ExtensionManifest = ExtensionManifestV2;

/** manifest 解析/校验错误：消息已包含中文说明，调用方负责包装成 CLI 错误。 */
export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

export function isValidExtensionId(value: string): boolean {
  return EXTENSION_ID_RE.test(value);
}

export function isValidExtensionVersion(value: string): boolean {
  return EXTENSION_VERSION_RE.test(value);
}

function hasDisallowedEntryChars(value: string): boolean {
  return (
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.includes("..") ||
    value.includes(":") ||
    path.isAbsolute(value)
  );
}

function hasValidEntryExtension(value: string): boolean {
  return value.endsWith(".mjs") || value.endsWith(".js");
}

/** entry 必须是安装目录内的单个文件名，不能带路径、不能是绝对路径。 */
export function isValidEntryName(value: string): boolean {
  if (!value) return false;
  if (value.startsWith(".")) return false;
  if (hasDisallowedEntryChars(value)) return false;
  return hasValidEntryExtension(value);
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const at = issue.path.length > 0 ? issue.path.map(String).join(".") : "(根)";
      return `${at}: ${issue.message}`;
    })
    .join("；");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseManifestJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ManifestError(`${file} 不是合法 JSON：${errorMessage(error)}`);
  }
}

function assertManifestConfigSchema(configSchema: unknown, file: string): void {
  if (configSchema === undefined) return;
  try {
    validateConfigSchemaDefinition(configSchema);
  } catch (error) {
    throw new ManifestError(`${file} 校验失败：${errorMessage(error)}`);
  }
}

/** 解析 manifest 文本；失败抛 ManifestError（中文说明）。 */
export function parseManifest(text: string, file: string = V2_MANIFEST_FILE): ExtensionManifest {
  const raw = parseManifestJson(text, file);

  const result = manifestV2Schema.safeParse(raw);
  if (!result.success) {
    throw new ManifestError(`${file} 校验失败：${formatIssues(result.error)}`);
  }

  assertManifestConfigSchema(result.data.config_schema, file);
  return result.data as ExtensionManifest;
}
