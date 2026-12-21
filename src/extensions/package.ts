/** 适配器包（Adapter Repository Protocol V1）的元数据解析与完整性校验。
 *
 * 所有摘要均按原始字节计算；这里不重新格式化 JSON/YAML，也不触碰包外文件。
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { parseAdapterBindings } from "./bindings.js";
import { GATEWAY_VERSION } from "../version.js";
import {
  EXTENSION_VERSION_RE,
  parseManifest,
  type ExtensionManifest,
} from "./manifest.js";
import { isValidAdapterId } from "./repository/origin.js";
import { AdapterError, type CatalogEntry } from "./repository/index.js";

export const ADAPTER_META_FILE = "adapter.json";
export const RECEIPT_FILE = ".installation.json";
const SHA256_RE = /^[0-9a-f]{64}$/;

export const sha256Schema = z
  .string()
  .regex(SHA256_RE, "必须是 64 位小写十六进制");

export function isValidSha256(value: string): boolean {
  return sha256Schema.safeParse(value).success;
}

const nonEmptyStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "必须是非空字符串");
const uniqueStringListSchema = z
  .array(nonEmptyStringSchema)
  .refine((items) => new Set(items).size === items.length, "不允许重复值");

const adapterRequiresSchema = z.strictObject({
  commands: uniqueStringListSchema,
  credentials: uniqueStringListSchema,
});

export type AdapterRequires = z.infer<typeof adapterRequiresSchema>;

const adapterFilesSchema = z.strictObject({
  "asg-extension.json": sha256Schema,
  "index.mjs": sha256Schema,
  "gateway.yaml": sha256Schema.optional(),
});

const adapterMetadataSchema = z.strictObject({
  schema_version: z.literal(1),
  id: z.string().refine((value) => isValidAdapterId(value), "id 不合法"),
  version: z.string().regex(EXTENSION_VERSION_RE, "version 不合法"),
  kind: z.literal("extension"),
  gateway_min: z.string(),
  requires: adapterRequiresSchema,
  files: adapterFilesSchema,
});

export type AdapterMetadata = z.infer<typeof adapterMetadataSchema>;
type FileDigests = AdapterMetadata["files"];
export type InstallFileName = keyof FileDigests;
export type InstallFileContents = { [Name in keyof FileDigests]: Uint8Array };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatZodIssue(issue: z.core.$ZodIssue): string {
  const at = issue.path.length > 0 ? issue.path.map(String).join(".") : "(根)";
  return `${at}: ${issue.message}`;
}

export function formatZodIssues(error: z.ZodError): string {
  return error.issues.map(formatZodIssue).join("；");
}

function schemaError(label: string, error: z.ZodError): AdapterError {
  return new AdapterError(
    "ADAPTER_INTEGRITY_FAILED",
    `${label} 校验失败：${formatZodIssues(error)}`,
  );
}

function decodeUtf8(raw: Uint8Array, label: string, code: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new AdapterError(code, `${label} 不是合法 UTF-8`);
  }
}

function parseJson(raw: Uint8Array, label: string, code: string): unknown {
  const text = decodeUtf8(raw, label, code);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AdapterError(code, `${label} 不是合法 JSON：${reason}`);
  }
}

function parseSemVer(value: string): { core: number[]; pre: string[] } | null {
  if (!EXTENSION_VERSION_RE.test(value)) return null;
  const dash = value.indexOf("-");
  const main = dash === -1 ? value : value.slice(0, dash);
  const pre = dash === -1 ? [] : value.slice(dash + 1).split(".");
  const core = main.split(".").map((part) => Number(part));
  if (core.some((part) => !Number.isSafeInteger(part))) return null;
  return { core, pre };
}

function compareIdentifier(left: string, right: string): number {
  const leftNum = /^\d+$/.test(left);
  const rightNum = /^\d+$/.test(right);
  if (leftNum && rightNum) return Number(left) - Number(right);
  if (leftNum !== rightNum) return leftNum ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) {
    return right.length - left.length;
  }
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const diff = compareIdentifier(left[index]!, right[index]!);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

/** SemVer 2.0.0 优先级比较：a > b 返回正数。 */
function compareSemVer(left: string, right: string): number {
  const a = parseSemVer(left);
  const b = parseSemVer(right);
  if (!a || !b) return 0;
  for (let index = 0; index < 3; index += 1) {
    const diff = a.core[index]! - b.core[index]!;
    if (diff !== 0) return diff;
  }
  return comparePrerelease(a.pre, b.pre);
}

const V1_RC_BASELINE = "0.7.0";
const V1_RC_GATEWAY_RE = /^0\.7\.0-rc\.[1-9]\d*$/;

/**
 * V1 协议基线特例：仅当网关自身为本轮 0.7.0-rc.N 发行候选，
 * 且包精确声明 gateway_min 为稳定 0.7.0 时视为兼容。
 * 不剥离其他预发布后缀，也不改变真实网关版本与 SemVer 比较器。
 */
function isV1ReleaseCandidateBaseline(gatewayMin: string, gatewayVersion: string): boolean {
  return gatewayMin === V1_RC_BASELINE && V1_RC_GATEWAY_RE.test(gatewayVersion);
}

function assertGatewayCompatible(gatewayMin: string): void {
  if (!parseSemVer(gatewayMin)) {
    throw new AdapterError(
      "ADAPTER_INCOMPATIBLE",
      `adapter.json 的 gateway_min 不是合法语义化版本：${gatewayMin}`,
    );
  }
  if (
    compareSemVer(gatewayMin, GATEWAY_VERSION) > 0 &&
    !isV1ReleaseCandidateBaseline(gatewayMin, GATEWAY_VERSION)
  ) {
    throw new AdapterError(
      "ADAPTER_INCOMPATIBLE",
      `适配器要求网关版本 >= ${gatewayMin}，当前为 ${GATEWAY_VERSION}`,
    );
  }
}

function assertCompatibleMeta(record: Record<string, unknown>): void {
  if (record.schema_version !== 1) {
    throw new AdapterError(
      "ADAPTER_INCOMPATIBLE",
      `adapter.json schema_version 不受支持：${String(record.schema_version)}`,
    );
  }
  if (record.kind !== "extension") {
    throw new AdapterError(
      "ADAPTER_INCOMPATIBLE",
      `adapter.json kind 不受支持：${String(record.kind)}`,
    );
  }
}

/** 解析 adapter.json 原始字节；检查 schema/kind/gateway_min 兼容性与字段契约。 */
function parseAdapterMetadata(raw: Uint8Array): AdapterMetadata {
  const record = parseJson(raw, ADAPTER_META_FILE, "ADAPTER_INTEGRITY_FAILED");
  if (!isPlainRecord(record)) {
    throw new AdapterError("ADAPTER_INTEGRITY_FAILED", `${ADAPTER_META_FILE} 顶层必须是对象`);
  }
  assertCompatibleMeta(record);
  const parsed = adapterMetadataSchema.safeParse(record);
  if (!parsed.success) throw schemaError(ADAPTER_META_FILE, parsed.error);
  assertGatewayCompatible(parsed.data.gateway_min);
  return parsed.data;
}

function verifyFileDigest(
  name: string,
  bytes: Uint8Array,
  expected: string,
): void {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `${name} 摘要不符：期望 ${expected}，实际 ${actual}`,
    );
  }
}

export function manifestUsesMcp(manifest: ExtensionManifest): boolean {
  return manifest.services?.includes("mcp") === true;
}

/** 解析安装文件 asg-extension.json 并校验其身份、入口与 V1 约束。 */
function parsePackageManifest(
  raw: Uint8Array,
  expectedId: string,
  expectedVersion: string,
): ExtensionManifest {
  const text = decodeUtf8(raw, "asg-extension.json", "ADAPTER_INTEGRITY_FAILED");
  let manifest: ExtensionManifest;
  try {
    manifest = parseManifest(text, "asg-extension.json");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AdapterError("ADAPTER_INTEGRITY_FAILED", `asg-extension.json 校验失败：${reason}`);
  }
  if (!isValidAdapterId(manifest.id) || manifest.id !== expectedId) {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `manifest id ${manifest.id} 与适配器 ID ${expectedId} 不一致`,
    );
  }
  if (manifest.version !== expectedVersion) {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `manifest version ${manifest.version} 与包版本 ${expectedVersion} 不一致`,
    );
  }
  if (manifest.entry !== "index.mjs") {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `manifest entry 必须固定为 index.mjs，实际为 ${manifest.entry}`,
    );
  }
  return manifest;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameRequires(left: AdapterRequires, right: AdapterRequires): boolean {
  return (
    sameStringSet(left.commands, right.commands) &&
    sameStringSet(left.credentials, right.credentials)
  );
}

function manifestObjectTypes(manifest: ExtensionManifest): string[] {
  return (manifest.objects ?? []).map((item) => item.type);
}

function requireIntegrity(condition: boolean, message: string): void {
  if (!condition) throw new AdapterError("ADAPTER_INTEGRITY_FAILED", message);
}

/** 目录索引与包内元数据/manifest 的一致性校验；不一致按完整性失败。 */
export function validateCatalogIdentity(
  entry: CatalogEntry,
  meta: AdapterMetadata,
  manifest: ExtensionManifest,
): void {
  requireIntegrity(entry.name === manifest.name, "目录索引 name 与 manifest 不一致");
  requireIntegrity(
    entry.gatewayMin === meta.gateway_min,
    "目录索引 gatewayMin 与 adapter.json 不一致",
  );
  requireIntegrity(
    sameRequires(entry.requires, meta.requires),
    "目录索引 requires 与 adapter.json 不一致",
  );
  requireIntegrity(
    sameStringSet(entry.objects, manifestObjectTypes(manifest)),
    "目录索引 objects 与 manifest 不一致",
  );
}

/** 校验私有 gateway.yaml 的文本形态；绑定解析由 bindings 模块完成具体约束。 */
function validatePrivateConfig(raw: Uint8Array, manifest: ExtensionManifest): void {
  const text = decodeUtf8(raw, "gateway.yaml", "ADAPTER_CONFIG_INVALID");
  try {
    parseAdapterBindings(text, manifest);
  } catch (error) {
    if (error instanceof AdapterError && error.code === "ADAPTER_CONFIG_INVALID") throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new AdapterError("ADAPTER_CONFIG_INVALID", `gateway.yaml 校验失败：${reason}`);
  }
}

/** 校验 adapter.json 原始字节摘要、schema 身份与版本；不含安装文件读取。 */
export function validateAdapterMetadata(
  raw: Uint8Array,
  expectedPackageSha256: string,
  expectedId: string,
  expectedVersion: string,
): AdapterMetadata {
  verifyFileDigest(ADAPTER_META_FILE, raw, expectedPackageSha256);
  const meta = parseAdapterMetadata(raw);
  requireIntegrity(
    meta.id === expectedId,
    `adapter.json id ${meta.id} 与期望 ${expectedId} 不一致`,
  );
  requireIntegrity(
    meta.version === expectedVersion,
    `adapter.json version ${meta.version} 与期望 ${expectedVersion} 不一致`,
  );
  return meta;
}

/**
 * 按 adapter.json 声明读取并校验安装文件，预检与安装重读共用。
 * 非 MCP 只读取 asg-extension.json 与 index.mjs，不请求 gateway.yaml。
 */
export async function readValidatedInstallFiles(
  meta: AdapterMetadata,
  readFile: (name: InstallFileName) => Promise<Uint8Array>,
): Promise<{ manifest: ExtensionManifest; files: InstallFileContents }> {
  const manifestRaw = await readFile("asg-extension.json");
  verifyFileDigest("asg-extension.json", manifestRaw, meta.files["asg-extension.json"]);
  const manifest = parsePackageManifest(manifestRaw, meta.id, meta.version);
  const gatewayHash = meta.files["gateway.yaml"];
  requireIntegrity(
    manifestUsesMcp(manifest) === (gatewayHash !== undefined),
    "仅当 manifest.services 包含 mcp 时，adapter.json 的 files 必须声明 gateway.yaml",
  );
  const entryRaw = await readFile("index.mjs");
  verifyFileDigest("index.mjs", entryRaw, meta.files["index.mjs"]);
  const files: InstallFileContents = { "asg-extension.json": manifestRaw, "index.mjs": entryRaw };
  if (gatewayHash !== undefined) {
    const gatewayRaw = await readFile("gateway.yaml");
    verifyFileDigest("gateway.yaml", gatewayRaw, gatewayHash);
    validatePrivateConfig(gatewayRaw, manifest);
    files["gateway.yaml"] = gatewayRaw;
  }
  return { manifest, files };
}
