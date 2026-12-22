/**
 * 插件运行时诊断边界：只针对当前插件已解析的私有密钥做定向脱敏。
 *
 * 失败结果仅擦除白名单诊断字段中的真实密钥，保留错误分类、status、自定义 code、
 * 无关数据与所有成功业务数据；抛错复制后再脱敏，不原地改写插件对象。
 */

import type { Logger } from "../logger.js";
import { collectSecretStrings, redactString } from "../utils/redact.js";
import type { PluginPrivateContext } from "./services.js";

type LogLevel = "debug" | "info" | "warn" | "error";

const ERROR_TEXT_FIELDS = [
  "message",
  "name",
  "code",
  "upstreamCode",
  "errorCode",
  "status",
  "stack",
  "networkStage",
  "stage",
  "file",
  "repository",
  "adapterId",
] as const;
const SEARCH_FAILURE_FIELDS = ["message", "upstreamCode"] as const;
const FETCH_FAILURE_FIELDS = ["errorMessage", "errorCode", "finalUrl"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 只收集本插件自己的实际私有密钥值，不混入宿主或其他插件凭据。 */
export function pluginSecretValues(context: PluginPrivateContext): string[] {
  return collectSecretStrings(context.pluginSecrets ?? {});
}

function forwardLogMethod(
  logger: Logger,
  level: LogLevel,
  secretValues: readonly string[],
): (message: string) => void {
  return (message: string) => {
    const emit = logger[level];
    if (typeof emit !== "function") return;
    const text = typeof message === "string" ? message : String(message);
    emit.call(logger, redactString(text, secretValues));
  };
}

/** 搜索端插件 logger：只暴露转发方法，脱敏私有密钥，且不能关闭或篡改宿主 logger。 */
export function pluginLogger(logger: Logger, secretValues: readonly string[]): Logger;
export function pluginLogger(
  logger: Logger | undefined,
  secretValues: readonly string[],
): Logger | undefined;
export function pluginLogger(
  logger: Logger | undefined,
  secretValues: readonly string[],
): Logger | undefined {
  if (!logger) return undefined;
  return {
    debug: forwardLogMethod(logger, "debug", secretValues),
    info: forwardLogMethod(logger, "info", secretValues),
    warn: forwardLogMethod(logger, "warn", secretValues),
    error: forwardLogMethod(logger, "error", secretValues),
    close: () => {},
  } as unknown as Logger;
}

function redactedFieldPatch(
  record: Record<string, unknown>,
  fields: readonly string[],
  secretValues: readonly string[],
): Record<string, string> {
  const patch: Record<string, string> = {};
  for (const key of fields) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const redacted = redactString(value, secretValues);
    if (redacted !== value) patch[key] = redacted;
  }
  return patch;
}

function cloneErrorWithOverrides(
  error: object,
  overrides: Record<string, string>,
): object {
  const clone = Object.create(Object.getPrototypeOf(error)) as object;
  const descriptors = Object.getOwnPropertyDescriptors(error);
  for (const [key, value] of Object.entries(overrides)) {
    const existing = descriptors[key];
    descriptors[key] = {
      configurable: true,
      enumerable: existing ? existing.enumerable : key !== "stack",
      writable: true,
      value,
    };
  }
  Object.defineProperties(clone, descriptors);
  return clone;
}

/** 插件抛错脱敏：复制对象保留原型、name、code、status 等原有字段，不修改插件对象。 */
export function redactPluginError(error: unknown, secretValues: readonly string[]): unknown {
  if (typeof error === "string") return redactString(error, secretValues);
  if (error === null || typeof error !== "object") return error;
  const overrides = redactedFieldPatch(
    error as Record<string, unknown>,
    ERROR_TEXT_FIELDS,
    secretValues,
  );
  if (Object.keys(overrides).length === 0) return error;
  return cloneErrorWithOverrides(error, overrides);
}

/** 搜索失败仅脱敏 error.message / error.upstreamCode；成功结果与无关字段保持原样。 */
export function redactSearchFailure<T>(result: T, secretValues: readonly string[]): T {
  if (!isRecord(result) || result.ok === true) return result;
  if (!isRecord(result.error)) return result;
  const patch = redactedFieldPatch(result.error, SEARCH_FAILURE_FIELDS, secretValues);
  if (Object.keys(patch).length === 0) return result;
  return { ...result, error: { ...result.error, ...patch } } as T;
}

/** fetch 失败仅脱敏 errorMessage / errorCode / finalUrl；成功结果与其它字段保持原样。 */
export function redactFetchFailure<T>(result: T, secretValues: readonly string[]): T {
  if (!isRecord(result) || result.ok === true) return result;
  const patch = redactedFieldPatch(result, FETCH_FAILURE_FIELDS, secretValues);
  if (Object.keys(patch).length === 0) return result;
  return { ...result, ...patch } as T;
}
