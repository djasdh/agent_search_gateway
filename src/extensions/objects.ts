/** 第三方扩展的业务对象读取运行时。
 *
 * 入口模块命名导出 `resolve(address, { version?, signal }, ctx)`，返回
 * `{ type, data, version? }`。这里负责：
 * - 向插件透传其私有配置、密钥与后端（不暴露宿主凭据）；
 * - 透传取消信号，并在取消时及时终止等待；
 * - 校验返回的 type 是否在 manifest.objects 中声明、data 是否存在、version 类型；
 * - 请求版本与插件返回版本不一致时抛出明确错误；
 * - 由网关补上原始 ref。
 */

import { abortError, raceWithAbort } from "../utils/timeout.js";
import { deepFreeze } from "./config.js";
import type { ExtensionObjectDefinition } from "./manifest.js";
import type { PluginBackends } from "./paths.js";

/** 对象读取插件可见的上下文：只含自身私有信息，不含宿主 config/secrets/logger。 */
export interface ObjectPluginContext {
  /** 插件私有配置（extensions.<manifest id>.config，已补默认值并冻结）。 */
  pluginConfig?: Readonly<Record<string, unknown>>;
  /** 插件私有密钥（extensions.<manifest id>.<name>，已解析 env:，空值不注入）。 */
  pluginSecrets?: Record<string, string>;
  /** 插件自己安装的后端；manifest 未声明 backends 时不注入。 */
  pluginBackends?: PluginBackends;
}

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

/** 插件 resolve 返回值：网关补充 ref 后再交给调用方。 */
export interface ObjectPluginResult {
  type: string;
  data: unknown;
  version?: string;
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
}

/** 已加载的对象插件：按 manifest.id（pluginId）唯一登记。 */
export interface ObjectPlugin {
  readonly pluginId: string;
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

/** 校验并归一化插件返回值，补上原始 ref。 */
export function normalizeObjectResult(params: {
  pluginId: string;
  ref: string;
  definitions: readonly ExtensionObjectDefinition[];
  raw: unknown;
  requestedVersion?: string;
}): ResolvedObject {
  const { pluginId, ref, definitions, raw, requestedVersion } = params;
  if (!isRecord(raw)) {
    throw new ObjectResolveError(
      "OBJECT_INVALID_RESULT",
      `对象插件 ${pluginId} 的 resolve 必须返回 { type, data, version? } 对象`,
    );
  }

  const type = raw.type;
  if (typeof type !== "string" || type.trim().length === 0) {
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

  if (!Object.prototype.hasOwnProperty.call(raw, "data") || raw.data === undefined) {
    throw new ObjectResolveError(
      "OBJECT_INVALID_RESULT",
      `对象插件 ${pluginId} 的 resolve 返回缺少 data（类型 ${type}）`,
    );
  }

  let version: string | undefined;
  if (raw.version !== undefined) {
    if (typeof raw.version !== "string" || raw.version.trim().length === 0) {
      throw new ObjectResolveError(
        "OBJECT_INVALID_RESULT",
        `对象插件 ${pluginId} 的 resolve 返回的 version 必须是非空字符串`,
      );
    }
    version = raw.version;
  }

  if (requestedVersion !== undefined && version !== requestedVersion) {
    const actual = version === undefined ? "未提供版本" : `"${version}"`;
    throw new ObjectResolveError(
      "OBJECT_VERSION_MISMATCH",
      `对象 ${ref} 请求版本 "${requestedVersion}" 无法匹配：插件返回 ${actual}`,
    );
  }

  return {
    ref,
    type,
    data: raw.data,
    ...(version !== undefined ? { version } : {}),
  };
}

/** 创建 loader 使用的对象插件包装器：隔离上下文、校验结果、补 ref。 */
export function createObjectPlugin(params: {
  pluginId: string;
  definitions: readonly ExtensionObjectDefinition[];
  resolve: ObjectResolveFunction;
  context: ObjectPluginContext;
}): ObjectPlugin {
  const { pluginId, definitions, resolve: rawResolve, context } = params;
  if (typeof rawResolve !== "function") {
    throw new Error("对象插件缺少 resolve 函数");
  }
  const declared = deepFreeze(
    definitions.map((item) => ({
      ...item,
      ...(item.examples ? { examples: [...item.examples] } : {}),
    })),
  );
  const frozenContext = deepFreeze({ ...context });

  return {
    pluginId,
    objects: declared,
    async resolve(address: string, options: ObjectResolveOptions = {}): Promise<ResolvedObject> {
      if (typeof address !== "string" || address.length === 0 || address.includes("\0")) {
        throw new ObjectResolveError("OBJECT_INVALID_REF", `对象插件 ${pluginId} 的地址必须是非空字符串`);
      }
      const ref = `${pluginId}@${address}`;
      const signal = options.signal ?? new AbortController().signal;
      if (signal.aborted) throw abortError();
      const pluginOptions: ObjectPluginResolveOptions = {
        ...(options.version !== undefined ? { version: options.version } : {}),
        signal,
      };
      let raw: unknown;
      try {
        raw = await raceWithAbort(
          Promise.resolve().then(() => rawResolve(address, pluginOptions, { ...frozenContext })),
          signal,
        );
      } catch (error) {
        if (signal.aborted) throw abortError();
        throw error;
      }
      return normalizeObjectResult({
        pluginId,
        ref,
        definitions: declared,
        raw,
        requestedVersion: options.version,
      });
    },
  };
}
