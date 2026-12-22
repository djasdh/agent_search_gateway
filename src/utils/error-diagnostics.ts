/** 跨桥接/对象读取交付的安全错误诊断字段：仅白名单类型与有界文本，不含原始响应体或凭据。 */

import { isSourceErrorCategory, type SourceErrorCategory } from "../search/source-error.js";
import { redactString } from "./redact.js";

export interface SafeErrorMetadata {
  category?: SourceErrorCategory;
  status?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  upstreamCode?: string;
  networkStage?: string;
  stage?: string;
  file?: string;
  repository?: string;
  adapterId?: string;
  completedFiles?: number;
  totalFiles?: number;
  timeoutMs?: number;
  elapsedMs?: number;
  attempts?: number;
}

const UPSTREAM_CODE_RE = /^[A-Za-z0-9._:\-\[\]]{1,64}$/;
const STAGE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const LABEL_RE = /^[A-Za-z0-9._:/\-]{1,128}$/;

function validStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function validBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function validNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    ? value
    : undefined;
}

function validPositiveInt(value: unknown): number | undefined {
  const n = validNonNegativeInt(value);
  return n !== undefined && n >= 1 ? n : undefined;
}

function validCategory(value: unknown): SourceErrorCategory | undefined {
  return isSourceErrorCategory(value) ? value : undefined;
}

function validUpstreamCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactString(value.trim(), []);
  return UPSTREAM_CODE_RE.test(redacted) ? redacted : undefined;
}

function validStage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactString(value.trim(), []);
  return STAGE_RE.test(redacted) ? redacted : undefined;
}

function validLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactString(value.trim(), []);
  return redacted !== "" && !redacted.includes("..") && LABEL_RE.test(redacted)
    ? redacted
    : undefined;
}

function safeText(value: unknown, maxLength = 128): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactString(value, [])
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (redacted === "") return undefined;
  return redacted.length > maxLength ? redacted.slice(0, maxLength) : redacted;
}

function readField(source: unknown, key: string): unknown {
  if ((typeof source !== "object" || source === null) && typeof source !== "function") {
    return undefined;
  }
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function setIfDefined<K extends keyof SafeErrorMetadata>(
  out: SafeErrorMetadata,
  key: K,
  value: SafeErrorMetadata[K],
): void {
  if (value !== undefined) out[key] = value;
}

/** 从错误或失败结果对象中只提取通过类型/格式校验的诊断字段。 */
export function extractSafeErrorMetadata(source: unknown): SafeErrorMetadata {
  const out: SafeErrorMetadata = {};
  setIfDefined(out, "category", validCategory(readField(source, "category")));
  setIfDefined(out, "status", validStatus(readField(source, "status")));
  setIfDefined(out, "retryable", validBool(readField(source, "retryable")));
  setIfDefined(out, "retryAfterMs", validNonNegativeInt(readField(source, "retryAfterMs")));
  setIfDefined(out, "upstreamCode", validUpstreamCode(readField(source, "upstreamCode")));
  setIfDefined(out, "networkStage", validStage(readField(source, "networkStage")));
  setIfDefined(out, "stage", safeText(readField(source, "stage")));
  setIfDefined(out, "file", validLabel(readField(source, "file")));
  setIfDefined(out, "repository", validLabel(readField(source, "repository")));
  setIfDefined(out, "adapterId", validLabel(readField(source, "adapterId")));
  setIfDefined(out, "completedFiles", validNonNegativeInt(readField(source, "completedFiles")));
  setIfDefined(out, "totalFiles", validNonNegativeInt(readField(source, "totalFiles")));
  setIfDefined(out, "timeoutMs", validNonNegativeInt(readField(source, "timeoutMs")));
  setIfDefined(out, "elapsedMs", validNonNegativeInt(readField(source, "elapsedMs")));
  setIfDefined(out, "attempts", validPositiveInt(readField(source, "attempts")));
  return out;
}
