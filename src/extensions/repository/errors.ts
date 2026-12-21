/** 静态适配器仓库消费层的稳定错误与取消工具。 */

import { abortError, isAbortLikeError } from "../../utils/timeout.js";

/** 仓库/适配器消费错误：对外只暴露稳定错误码与脱敏说明。 */
export class AdapterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AdapterError";
    this.code = code;
  }
}

export const REPOSITORY_NOT_FOUND = "REPOSITORY_NOT_FOUND";
export const REPOSITORY_UNAVAILABLE = "REPOSITORY_UNAVAILABLE";
export const REPOSITORY_INVALID = "REPOSITORY_INVALID";
export const ADAPTER_NOT_FOUND = "ADAPTER_NOT_FOUND";
export const ADAPTER_INTEGRITY_FAILED = "ADAPTER_INTEGRITY_FAILED";

export function fail(code: string, message: string): never {
  throw new AdapterError(code, message);
}

export function failInvalid(message: string): never {
  return fail(REPOSITORY_INVALID, message);
}

export function failUnavailable(message: string): never {
  return fail(REPOSITORY_UNAVAILABLE, message);
}

export function failIntegrity(message: string): never {
  return fail(ADAPTER_INTEGRITY_FAILED, message);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) failInvalid(`${label} 包含未知字段 "${key}"`);
  }
}

/** 信号已中止时按现有取消语义抛出，不包装为 ADAPTER_*。 */
export function assertActive(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason as { name?: unknown } | undefined;
  throw abortError(reason?.name === "TimeoutError");
}

/** 识别取消/超时异常；调用方应原样传播，不能改写成仓库或适配器错误。 */
export function isCancellation(error: unknown): boolean {
  return isAbortLikeError(error) || (error instanceof Error && error.name === "AbortError");
}

export function safeWarn(warn: ((message: string) => void) | undefined, message: string): void {
  if (!warn) return;
  try {
    warn(message);
  } catch {
    /* 告警回调失败不得影响仓库读取结果 */
  }
}
