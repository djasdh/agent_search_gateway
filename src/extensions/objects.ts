/** 第三方扩展的业务对象读取运行时。
 *
 * 入口模块命名导出 `resolve(address, { version?, signal }, ctx)`，返回
 * `{ type, data, version?, links? }`。这里负责：
 * - 向插件透传其私有配置、密钥与后端（不暴露宿主凭据）；
 * - 透传取消信号，并在取消时及时终止等待；
 * - 校验返回的 type 是否在 manifest.objects 中声明、data 是否存在、version 类型；
 * - 校验 links / collection 引用记录的地址、文本、版本与已注册命名空间；
 * - 请求版本与插件返回版本不一致时抛出明确错误；
 * - 由网关补上原始 ref。
 */

import { objectRefIssue } from "../engines/ref.js";
import { abortError, raceWithAbort } from "../utils/timeout.js";
import { deepFreeze } from "./config.js";
import type { ExtensionObjectDefinition } from "./manifest.js";
import type { PluginContext, PluginPrivateContext } from "./services.js";

/** 对象读取插件可见的上下文：只含自身私有信息与授权服务，不含宿主 config/secrets/logger。 */
export type ObjectPluginContext = PluginContext;

export interface ObjectResolveOptions {
  /** 期望的对象版本；省略表示不限定版本。 */
  version?: string;
  /** 请求取消信号；网关会同时透传给插件并在中止时停止等待。 */
  signal?: AbortSignal;
}

/** 插件 resolve 实际收到的选项：signal 始终存在。 */
export interface ObjectPluginResolveOptions {
  version?: string;
  signal: AbortSignal;
}

/** 引用记录：对象或关联链接都使用同一形状，text / version 可选。 */
export interface ObjectLinkRecord {
  ref: string;
  text?: string;
  version?: string;
}

export type ObjectLinks = Record<string, ObjectLinkRecord>;

/** 插件 resolve 返回值：网关补充 ref 后再交给调用方。 */
export interface ObjectPluginResult {
  type: string;
  data: unknown;
  version?: string;
  links?: ObjectLinks;
}

export type ObjectResolveFunction = (
  address: string,
  options: ObjectPluginResolveOptions,
  ctx: ObjectPluginContext,
) => Promise<ObjectPluginResult> | ObjectPluginResult;

/** 网关补齐 ref 后的对象读取结果。 */
export interface ResolvedObject {
  ref: string;
  type: string;
  data: unknown;
  version?: string;
  links?: ObjectLinks;
}

/** 已加载的对象插件：按 manifest.id（pluginId）唯一登记。 */
export interface ObjectPlugin {
  readonly pluginId: string;
  /** manifest 展示名与说明；仅用于本地对象能力发现。 */
  readonly displayName?: string;
  readonly description?: string;
  /** 可选运行期可用性元数据；仅 V1 适配器缺依赖时显式标为 false，普通 V2 省略表示可用。 */
  readonly available?: boolean;
  readonly objects: readonly ExtensionObjectDefinition[];
  resolve(address: string, options?: ObjectResolveOptions): Promise<ResolvedObject>;
}

/** 对象读取错误；code 供服务层透传为稳定错误码。 */
export class ObjectResolveError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ObjectResolveError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveResultType(
  pluginId: string,
  raw: Record<string, unknown>,
  definitions: readonly ExtensionObjectDefinition[],
): string {
  const type = raw.type;
  if (!isNonBlankString(type)) {
    throw new ObjectResolveError(
      "OBJECT_INVALID_RESULT",
      `对象插件 ${pluginId} 的 resolve 返回缺少合法的 type`,
    );
  }
  if (!definitions.some((item) => item.type === type)) {
    const declared = definitions.map((item) => item.type).join(", ") || "（无）";
    throw new ObjectResolveError(
      "OBJECT_INVALID_RESULT",
      `对象插件 ${pluginId} 返回了未声明的对象类型 ${type}（已声明：${declared}）`,
    );
  }
  return type;
}

function assertResultData(
  pluginId: string,
  raw: Record<string, unknown>,
  type: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(raw, "data") || raw.data === undefined) {
    throw new ObjectResolveError(
      "OBJECT_INVALID_RESULT",
      `对象插件 ${pluginId} 的 resolve 返回缺少 data（类型 ${type}）`,
    );
  }
}

function readResultVersion(
  pluginId: string,
  raw: Record<string, unknown>,
): string | undefined {
  const value = raw.version;
  if (value === undefined) return undefined;
  if (!isNonBlankString(value)) {
    throw new ObjectResolveError(
      "OBJECT_INVALID_RESULT",
      `对象插件 ${pluginId} 的 resolve 返回的 version 必须是非空字符串`,
    );
  }
  return value;
}

function assertMatchingVersion(
  ref: string,
  requestedVersion: string | undefined,
  version: string | undefined,
): void {
  if (requestedVersion === undefined || version === requestedVersion) return;
  const actual = version === undefined ? "未提供版本" : `"${version}"`;
  throw new ObjectResolveError(
    "OBJECT_VERSION_MISMATCH",
    `对象 ${ref} 请求版本 "${requestedVersion}" 无法匹配：插件返回 ${actual}`,
  );
}

function invalidResult(pluginId: string, detail: string): never {
  throw new ObjectResolveError(
    "OBJECT_INVALID_RESULT",
    `对象插件 ${pluginId} 的 resolve 返回非法：${detail}`,
  );
}

function validateReferenceRef(
  pluginId: string,
  value: unknown,
  label: string,
  objectPlugins: ReadonlyMap<string, unknown>,
): string {
  if (!isNonBlankString(value)) invalidResult(pluginId, `${label}.ref 必须是非空字符串`);
  const issue = objectRefIssue(value, objectPlugins);
  if (!issue) return value;
  if (issue.kind === "unregistered") {
    invalidResult(pluginId, `${label}.ref 指向未注册命名空间：${issue.pluginId}`);
  }
  invalidResult(pluginId, `${label}.ref 不是合法引用：${value}`);
}

function optionalReferenceText(
  pluginId: string,
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") invalidResult(pluginId, `${label} 必须是字符串`);
  return value;
}

function optionalReferenceVersion(
  pluginId: string,
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonBlankString(value)) invalidResult(pluginId, `${label} 必须是非空字符串`);
  return value;
}

function validateReferenceRecord(
  pluginId: string,
  value: unknown,
  label: string,
  objectPlugins: ReadonlyMap<string, unknown>,
): ObjectLinkRecord {
  if (!isRecord(value)) invalidResult(pluginId, `${label} 必须是引用记录对象`);
  const ref = validateReferenceRef(pluginId, value.ref, label, objectPlugins);
  const text = optionalReferenceText(pluginId, value.text, `${label}.text`);
  const version = optionalReferenceVersion(pluginId, value.version, `${label}.version`);
  return {
    ref,
    ...(text !== undefined ? { text } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}

function normalizeLinks(
  pluginId: string,
  rawLinks: unknown,
  objectPlugins: ReadonlyMap<string, unknown>,
): ObjectLinks | undefined {
  if (rawLinks === undefined) return undefined;
  if (!isRecord(rawLinks)) invalidResult(pluginId, "links 必须是引用记录映射对象");
  const entries: Array<[string, ObjectLinkRecord]> = [];
  for (const [key, value] of Object.entries(rawLinks)) {
    if (!isNonBlankString(key)) invalidResult(pluginId, "links 的关系名必须是非空字符串");
    entries.push([key, validateReferenceRecord(pluginId, value, `links.${key}`, objectPlugins)]);
  }
  return Object.fromEntries(entries);
}

function validateCollectionData(
  pluginId: string,
  type: string,
  data: unknown,
  objectPlugins: ReadonlyMap<string, unknown>,
): void {
  if (type !== "collection") return;
  if (!isRecord(data)) invalidResult(pluginId, "collection 对象的 data 必须是含 items 数组的对象");
  if (!Array.isArray(data.items)) {
    invalidResult(pluginId, "collection 对象的 data.items 必须是引用记录数组");
  }
  data.items.forEach((item, index) => {
    validateReferenceRecord(pluginId, item, `data.items[${index}]`, objectPlugins);
  });
}

/** 校验并归一化插件返回值，补上原始 ref。 */
export function normalizeObjectResult(params: {
  pluginId: string;
  ref: string;
  definitions: readonly ExtensionObjectDefinition[];
  raw: unknown;
  requestedVersion?: string;
  objectPlugins?: ReadonlyMap<string, unknown>;
}): ResolvedObject {
  const { pluginId, ref, definitions, raw, requestedVersion } = params;
  const objectPlugins = params.objectPlugins ?? new Map<string, unknown>([[pluginId, true]]);
  if (!isRecord(raw)) {
    throw new ObjectResolveError(
      "OBJECT_INVALID_RESULT",
      `对象插件 ${pluginId} 的 resolve 必须返回 { type, data, version?, links? } 对象`,
    );
  }
  const type = resolveResultType(pluginId, raw, definitions);
  assertResultData(pluginId, raw, type);
  validateCollectionData(pluginId, type, raw.data, objectPlugins);
  const links = normalizeLinks(pluginId, raw.links, objectPlugins);
  const version = readResultVersion(pluginId, raw);
  assertMatchingVersion(ref, requestedVersion, version);
  return {
    ref,
    type,
    data: raw.data,
    ...(version !== undefined ? { version } : {}),
    ...(links !== undefined ? { links } : {}),
  };
}

function assertObjectAddress(pluginId: string, address: string): void {
  if (typeof address !== "string" || address.length === 0 || address.includes("\0")) {
    throw new ObjectResolveError(
      "OBJECT_INVALID_REF",
      `对象插件 ${pluginId} 的地址必须是非空字符串`,
    );
  }
}

async function invokeRawResolve(
  rawResolve: ObjectResolveFunction,
  address: string,
  version: string | undefined,
  signal: AbortSignal,
  frozenContext: PluginPrivateContext,
): Promise<unknown> {
  const pluginOptions: ObjectPluginResolveOptions = {
    ...(version !== undefined ? { version } : {}),
    signal,
  };
  try {
    return await raceWithAbort(
      Promise.resolve().then(() => {
        if (signal.aborted) throw abortError();
        return rawResolve(address, pluginOptions, { ...frozenContext });
      }),
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw abortError();
    throw error;
  }
}

/** 创建 loader 使用的对象插件包装器：隔离上下文、校验结果、补 ref。 */
export function createObjectPlugin(params: {
  pluginId: string;
  displayName?: string;
  description?: string;
  available?: boolean;
  definitions: readonly ExtensionObjectDefinition[];
  resolve: ObjectResolveFunction;
  context: PluginPrivateContext;
  objectPlugins?: ReadonlyMap<string, unknown>;
}): ObjectPlugin {
  const { pluginId, displayName, description, available, definitions, resolve: rawResolve, context } = params;
  const objectPlugins = params.objectPlugins ?? new Map<string, unknown>([[pluginId, true]]);
  if (typeof rawResolve !== "function") {
    throw new Error("对象插件缺少 resolve 函数");
  }
  const declared = deepFreeze(
    definitions.map((item) => ({
      ...item,
      ...(item.aliases ? { aliases: [...item.aliases] } : {}),
      ...(item.examples ? { examples: [...item.examples] } : {}),
    })),
  );
  const frozenContext = deepFreeze({ ...context });

  return {
    pluginId,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(available !== undefined ? { available } : {}),
    objects: declared,
    async resolve(address: string, options: ObjectResolveOptions = {}): Promise<ResolvedObject> {
      assertObjectAddress(pluginId, address);
      const ref = `${pluginId}@${address}`;
      const signal = options.signal ?? new AbortController().signal;
      if (signal.aborted) throw abortError();
      const raw = await invokeRawResolve(
        rawResolve,
        address,
        options.version,
        signal,
        frozenContext,
      );
      return normalizeObjectResult({
        pluginId,
        ref,
        definitions: declared,
        raw,
        requestedVersion: options.version,
        objectPlugins,
      });
    },
  };
}
