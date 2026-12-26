/** 仓库声明、目录索引与缓存条目的严格 zod schema 校验。 */

import { z } from "zod";
import { isValidExtensionVersion } from "../manifest.js";
import { failInvalid } from "./errors.js";
import { isValidAdapterId } from "./origin.js";
import type { CatalogEntry } from "./types.js";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

const nonEmptyString = z.string().refine((value) => value.trim().length > 0, "必须是非空字符串");
const versionString = z.string().refine(
  (value) => isValidExtensionVersion(value) && SEMVER_RE.test(value),
  "必须是合法语义化版本（兼容网关版本规则）",
);
const adapterIdSchema = z.string().refine(
  (value) => isValidAdapterId(value),
  "不符合 V2 ID 规则或使用保留命名空间",
);
const packageShaSchema = z.string().regex(/^[0-9a-f]{64}$/, "必须是 64 位小写十六进制");
const stringListSchema = z.array(nonEmptyString);
const uniqueStringListSchema = stringListSchema.refine(
  (items) => new Set(items).size === items.length,
  "不能包含重复值",
);

const requiresSchema = z.strictObject({
  commands: uniqueStringListSchema,
  credentials: uniqueStringListSchema,
});

const searchCapabilitySchema = z.strictObject({
  tool: z.literal("search"),
  sourceId: nonEmptyString,
  capability: z.strictObject({
    category: nonEmptyString,
    requiresQuery: z.boolean(),
    description: z.string().optional(),
    aliases: stringListSchema.optional(),
    examples: stringListSchema.optional(),
  }),
});

const fetchCapabilitySchema = z.strictObject({
  tool: z.literal("fetch"),
  sourceId: nonEmptyString,
  capability: z.strictObject({
    name: nonEmptyString,
    description: z.string().optional(),
    aliases: stringListSchema.optional(),
    examples: stringListSchema.optional(),
  }),
});

const objectCapabilitySchema = z.strictObject({
  tool: z.literal("object"),
  sourceId: nonEmptyString,
  capability: z.strictObject({
    type: nonEmptyString,
    searchable: z.boolean(),
    description: z.string().optional(),
    aliases: stringListSchema.optional(),
    refSyntax: z.string().optional(),
    examples: stringListSchema.optional(),
  }),
});

const capabilitySchema = z.discriminatedUnion("tool", [
  searchCapabilitySchema,
  fetchCapabilitySchema,
  objectCapabilitySchema,
]);

const catalogEntryBaseSchema = z.strictObject({
  adapterId: adapterIdSchema,
  platforms: stringListSchema,
  domain: nonEmptyString.optional(),
  repo: nonEmptyString.optional(),
  url: nonEmptyString.optional(),
  objects: stringListSchema,
  status: z.enum(["passed", "partial", "failed", "untested"]),
  version: versionString,
  name: nonEmptyString,
  description: z.string().optional(),
  aliases: stringListSchema.optional(),
  gatewayMin: versionString,
  packageSha256: packageShaSchema,
  requires: requiresSchema,
  capabilities: z.array(capabilitySchema).min(1, "必须是非空数组"),
});

const catalogEntrySchema = catalogEntryBaseSchema.superRefine((entry, ctx) => {
  entry.capabilities.forEach((capability, index) => {
    if (capability.tool === "object" && capability.sourceId !== entry.adapterId) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", index, "sourceId"],
        message: `object 能力的 sourceId 必须等于 adapterId "${entry.adapterId}"`,
      });
    }
  });
});

const catalogSchema = z.array(catalogEntrySchema).superRefine((entries, ctx) => {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    if (seen.has(entry.adapterId)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "adapterId"],
        message: `adapterId 重复："${entry.adapterId}"`,
      });
    }
    seen.add(entry.adapterId);
  });
});

const repositoryDocumentSchema = z.strictObject({
  schema_version: z.literal(1),
  name: nonEmptyString,
  description: z.string().optional(),
  catalog: z.literal("catalog/index.json"),
});

export type RepositoryDocument = z.infer<typeof repositoryDocumentSchema>;

function schemaFailure(error: z.ZodError, label: string): never {
  const details = error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(根)";
      return `${path}: ${issue.message}`;
    })
    .join("；");
  return failInvalid(`${label} 校验失败：${details}`);
}

function parseSchema<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) return schemaFailure(result.error, label);
  return result.data;
}

export function parseCatalogEntries(raw: unknown, label: string = "catalog"): CatalogEntry[] {
  return parseSchema(catalogSchema, raw, label);
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return failInvalid(`${label} 不是合法 UTF-8 文本`);
  }
}

export function parseJsonBytes(bytes: Uint8Array, label: string): unknown {
  const text = decodeUtf8(bytes, label);
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failInvalid(`${label} 不是合法 JSON：${reason}`);
  }
}

export function parseCatalogBytes(
  bytes: Uint8Array,
  label: string = "catalog/index.json",
): CatalogEntry[] {
  return parseCatalogEntries(parseJsonBytes(bytes, label), label);
}

export function parseRepositoryDocumentBytes(bytes: Uint8Array): RepositoryDocument {
  return parseSchema(
    repositoryDocumentSchema,
    parseJsonBytes(bytes, "repository.json"),
    "repository.json",
  );
}
