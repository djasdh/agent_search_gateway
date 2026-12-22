/** 静态适配器仓库消费层的稳定错误与取消工具。 */

import { abortError, isAbortLikeError } from "../../utils/timeout.js";

export interface AdapterErrorOptions {
  retryable?: boolean;
  repository?: string;
  adapterId?: string;
  stage?: string;
  file?: string;
  completedFiles?: number;
  totalFiles?: number;
  timeoutMs?: number;
  elapsedMs?: number;
  attempts?: number;
}

/** 仓库/适配器消费错误：对外只暴露稳定错误码与脱敏说明。 */
export class AdapterError extends Error {
  readonly code: string;
  readonly retryable?: boolean;
  readonly repository?: string;
  readonly adapterId?: string;
  readonly stage?: string;
  readonly file?: string;
  readonly completedFiles?: number;
  readonly totalFiles?: number;
  readonly timeoutMs?: number;
  readonly elapsedMs?: number;
  readonly attempts?: number;
  readonly details: Readonly<Record<string, string | number | boolean>>;

  constructor(code: string, message: string, options: AdapterErrorOptions = {}) {
    super(message);
    this.name = "AdapterError";
    this.code = code;
    this.retryable = options.retryable;
    this.repository = options.repository;
    this.adapterId = options.adapterId;
    this.stage = options.stage;
    this.file = options.file;
    this.completedFiles = options.completedFiles;
    this.totalFiles = options.totalFiles;
    this.timeoutMs = options.timeoutMs;
    this.elapsedMs = options.elapsedMs;
    this.attempts = options.attempts;
    this.details = buildDetails(options);
  }
}

function buildDetails(
  options: AdapterErrorOptions,
): Readonly<Record<string, string | number | boolean>> {
  const details: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) details[key] = value as string | number | boolean;
  }
  return details;
}

export const REPOSITORY_NOT_FOUND = "REPOSITORY_NOT_FOUND";
export const REPOSITORY_UNAVAILABLE = "REPOSITORY_UNAVAILABLE";
export const REPOSITORY_INVALID = "REPOSITORY_INVALID";
export const ADAPTER_NOT_FOUND = "ADAPTER_NOT_FOUND";
export const ADAPTER_INTEGRITY_FAILED = "ADAPTER_INTEGRITY_FAILED";

export function fail(
  code: string,
  message: string,
  options: AdapterErrorOptions = {},
): never {
  throw new AdapterError(code, message, options);
}

export function failInvalid(message: string, options: AdapterErrorOptions = {}): never {
  return fail(REPOSITORY_INVALID, message, options);
}

export function failUnavailable(message: string, options: AdapterErrorOptions = {}): never {
  return fail(REPOSITORY_UNAVAILABLE, message, options);
}

export function failIntegrity(message: string, options: AdapterErrorOptions = {}): never {
  return fail(ADAPTER_INTEGRITY_FAILED, message, options);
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
