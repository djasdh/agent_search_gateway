/**
 * Python 子进程调用的原子服务桥接层。
 * 固定方法白名单；zod 严格校验入参，出参只投影公开字段，失败与取消使用稳定错误码。
 */

import { z } from "zod";
import { searchCapabilityCatalog } from "../capabilities/tool.js";
import type { CapabilitySearchResult } from "../capabilities/catalog.js";
import type { ObjectPlugin } from "../extensions/objects.js";
import type { FetchProviderRegistry } from "../fetch/plugins/registry.js";
import type { FetchResolveOutcome, FetchService } from "../fetch/service.js";
import type { FetchStore } from "../fetch/store.js";
import type { Logger } from "../logger.js";
import process from "node:process";
import type { InstallTarget } from "../extensions/adapter-install.js";
import {
  discoverRepository,
  type AdapterDiscoveryResult,
} from "../extensions/repository/discovery.js";
import type { AdapterInstallAck, AdapterRuntime } from "../extensions/runtime.js";
import { publicCandidate } from "../search/clean.js";
import type { SearchService, SearchServiceCall } from "../search/service-types.js";
import type { EmbeddingProvider } from "../search/embedding/provider.js";
import type { Secrets, Settings } from "../settings/index.js";
import type { SourceState } from "../sources/state.js";
import { ErrorCodes } from "../utils/errors.js";
import {
  extractSafeErrorMetadata,
  type SafeErrorMetadata,
} from "../utils/error-diagnostics.js";
import { collectSecretStrings, redactString } from "../utils/redact.js";
import { raceWithAbort, MAX_TIMER_DELAY_MS } from "../utils/timeout.js";
import { publishFile } from "./publish.js";

export const PythonBridgeErrorCodes = {
  UNKNOWN_METHOD: "PYTHON_BRIDGE_UNKNOWN_METHOD",
  INVALID_PARAMS: "PYTHON_BRIDGE_INVALID_PARAMS",
  ABORTED: "PYTHON_BRIDGE_ABORTED",
} as const;

export class PythonBridgeError extends Error {
  readonly code: string;
  readonly category?: SafeErrorMetadata["category"];
  readonly status?: number;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly upstreamCode?: string;
  readonly networkStage?: string;
  readonly stage?: string;
  readonly file?: string;
  readonly repository?: string;
  readonly adapterId?: string;
  readonly completedFiles?: number;
  readonly totalFiles?: number;
  readonly timeoutMs?: number;
  readonly elapsedMs?: number;
  readonly attempts?: number;

  constructor(
    code: string,
    message: string,
    metadata: SafeErrorMetadata = {},
  ) {
    super(message);
    this.name = "PythonBridgeError";
    this.code = code;
    Object.assign(this, metadata);
  }
}

const nonBlank = z.string("必须是字符串").refine((v) => v.trim().length > 0, "不能为空");
const positiveInt = z.int("必须是整数").min(1, "必须大于等于 1");
const listItem = nonBlank.refine((v) => !v.includes(","), "不能包含逗号");
const csvList = z
  .array(listItem, "必须是字符串数组")
  .min(1, "至少包含一项")
  .transform((items) => items.join(","));

const searchVariant = nonBlank;
const referenceSchema = z.strictObject({ ref: nonBlank, version: nonBlank.optional() });
const resolveSchema = z.strictObject({
  ref: nonBlank,
  version: nonBlank.optional(),
  offset: z.int("必须是整数").min(0, "不能小于 0").optional(),
  max_chars: z.int("必须是整数").min(1, "必须大于等于 1").max(200000, "不能超过 200000").optional(),
});
const searchSchema = z.strictObject({
  query: nonBlank,
  engines: csvList.optional(),
  categories: csvList.optional(),
  limit: positiveInt.optional(),
  language: z.string("必须是字符串").optional(),
  safesearch: z.enum(["0", "1", "2"]).optional(),
  min_score: z.number("必须是数字").min(0, "不能小于 0").max(1, "不能超过 1").optional(),
  recall_limit: z.int("必须是整数").min(1, "必须大于等于 1").max(1000, "不能超过 1000").optional(),
  fanout: z.int("必须是整数").min(1, "必须大于等于 1").max(4, "不能超过 4").optional(),
  match: z.enum(["fuzzy"]).optional(),
  variants: z.array(searchVariant, "必须是字符串数组").max(3, "最多包含 3 项").optional(),
  scope: referenceSchema.optional(),
  page: positiveInt.optional(),
  timeout_ms: positiveInt.max(MAX_TIMER_DELAY_MS, "不能超过 2147483647").optional(),
});
const fetchSchema = z.strictObject({
  url: nonBlank,
  source: nonBlank.optional(),
  offset: z.int("必须是整数").min(0, "不能小于 0").optional(),
  max_chars: z.int("必须是整数").min(1, "必须大于等于 1").max(200000, "不能超过 200000").optional(),
  render: z.enum(["auto", "always", "never"]).optional(),
});
const discoverSchema = z.strictObject({
  query: z.string("必须是字符串").max(256, "不能超过 256 个字符").optional(),
  tool: z.enum(["search", "fetch", "object"]).optional(),
  match: z.enum(["regex", "exact", "fuzzy"]).optional(),
  limit: positiveInt.max(50, "不能超过 50").optional(),
  page: positiveInt.optional(),
  repository: z.union([z.boolean(), nonBlank]).optional(),
  group_by: z.enum(["adapter"]).optional(),
});
const installRecordSchema = z.object({
  repository: nonBlank,
  adapterId: nonBlank,
  packageSha256: nonBlank,
});
const installSchema = z.strictObject({
  target: z.union([nonBlank, installRecordSchema]),
});
const publishSchema = z.strictObject({ path: nonBlank });

type Handler = (params: unknown, signal: AbortSignal) => Promise<unknown>;

function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue?.path.join(".") || "params";
  throw new PythonBridgeError(
    PythonBridgeErrorCodes.INVALID_PARAMS,
    `参数无效：${where} ${issue?.message ?? ""}`.trim(),
  );
}

/** 统一处理后端失败结果：优先沿用后端错误码，缺失时使用稳定兜底码。 */
function checkOutcome<T extends { ok: boolean; code?: string; text: string }>(
  outcome: T,
  fallback: string,
): T {
  if (outcome.ok) return outcome;
  throw new PythonBridgeError(
    outcome.code ?? fallback,
    outcome.text,
    extractSafeErrorMetadata(outcome),
  );
}

function searchListHint(key: "engines" | "categories", value: string): string {
  const fallback = key === "engines" ? "exa" : "general";
  const items = value.split(",").map((item) => item.trim()).filter(Boolean);
  const example = items.length > 0 ? items : [fallback];
  return `${key} 必须是字符串数组，例如 ${key}=${JSON.stringify(example)}`;
}

/** 对常见误用给出明确替代示例：num_results 指向 limit，字符串来源提示数组写法。 */
function validateSearchHints(raw: unknown): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
  const hints = raw as Record<string, unknown>;
  if ("num_results" in hints) {
    throw new PythonBridgeError(
      PythonBridgeErrorCodes.INVALID_PARAMS,
      "参数无效：search 不接受 num_results，请改用 limit（例如 limit=3）",
    );
  }
  if (typeof hints.engines === "string") {
    throw new PythonBridgeError(
      PythonBridgeErrorCodes.INVALID_PARAMS,
      `参数无效：${searchListHint("engines", hints.engines)}`,
    );
  }
  if (typeof hints.categories === "string") {
    throw new PythonBridgeError(
      PythonBridgeErrorCodes.INVALID_PARAMS,
      `参数无效：${searchListHint("categories", hints.categories)}`,
    );
  }
}

/** 校验 search 参数：显式 page 仅用于按搜索 ID 翻页，拒绝同时传入其它搜索参数。 */
function parseSearchParams(raw: unknown): z.infer<typeof searchSchema> {
  validateSearchHints(raw);
  const input = parseParams(searchSchema, raw);
  if (input.page !== undefined) {
    const extra = (
      [
        "engines",
        "categories",
        "limit",
        "language",
        "safesearch",
        "min_score",
        "recall_limit",
        "fanout",
        "match",
        "variants",
        "scope",
        "timeout_ms",
      ] as const
    ).filter((key) => input[key] !== undefined);
    if (extra.length > 0) {
      throw new PythonBridgeError(
        PythonBridgeErrorCodes.INVALID_PARAMS,
        `参数无效：显式 page 时只接受 query 与 page，不能同时提供 ${extra.join("、")}`,
      );
    }
  }
  return input;
}

/** 组装正式 search 参数：严格 schema 已白名单，并映射到 SearchParams 字段名。 */
function toSearchParams(
  input: z.infer<typeof searchSchema>,
  signal: AbortSignal,
) {
  const { limit, timeout_ms, safesearch, min_score, recall_limit, ...params } = input;
  return {
    ...params,
    ...(limit !== undefined ? { numResults: limit } : {}),
    ...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
    ...(safesearch !== undefined ? { safeSearch: safesearch } : {}),
    ...(min_score !== undefined ? { minScore: min_score } : {}),
    ...(recall_limit !== undefined ? { recallLimit: recall_limit } : {}),
    signal,
  };
}

export interface GatewayPythonServices {
  semantic?: { provider: EmbeddingProvider | null };
  searchService: Pick<SearchService, "search">;
  fetchService: Pick<FetchService, "fetch" | "resolve">;
  fetchStore: FetchStore;
  extensions: {
    registry: Pick<FetchProviderRegistry, "list">;
    objects: ReadonlyMap<string, ObjectPlugin>;
    adapters: AdapterRuntime;
  };
  /** 与网关共享的来源状态；本地发现按同一配额/冷却状态计算可用性。 */
  sourceState?: SourceState;
}

export interface GatewayPythonBridgeOptions {
  settings: Settings;
  secrets: Secrets;
  logger: Logger;
  services: GatewayPythonServices;
  cwd: string;
  root?: string;
  /** 安装/仓库告警出口；缺省写入 logger.warn 并脱敏。 */
  warn?: (message: string) => void;
}

function projectInstallTarget(
  target: string | z.infer<typeof installRecordSchema>,
): InstallTarget {
  if (typeof target === "string") return target;
  return {
    repository: target.repository,
    adapterId: target.adapterId,
    packageSha256: target.packageSha256,
  };
}

function loggerWarn(logger: Logger, secrets: Secrets): (message: string) => void {
  const secretValues = collectSecretStrings(secrets);
  return (message) => {
    logger.warn(redactString(message, secretValues));
  };
}

/** 基于已装配的网关服务创建 Python 桥接，HTTP 与本地宿主共用。 */
export function createGatewayPythonBridge(options: GatewayPythonBridgeOptions) {
  const { settings, secrets, logger, services, cwd } = options;
  const root = options.root ?? process.cwd();
  const adapters = services.extensions.adapters;
  const warn = options.warn ?? loggerWarn(logger, secrets);
  return createPythonBridge({
    search: (params) => services.searchService.search(params),
    fetch: (params) => services.fetchService.fetch(params),
    resolve: (ref, params) => services.fetchService.resolve(ref, params),
    discover: async (params, signal) => {
      const { repository, ...local } = params;
      const embeddingProvider = settings.embedding.discovery ? services.semantic?.provider ?? null : null;
      if (repository === undefined || repository === false) {
        return (
          await searchCapabilityCatalog({
            embeddingProvider,
            signal,
            settings,
            secrets,
            logger,
            fetchProviders: services.extensions.registry.list(),
            objectPlugins: services.extensions.objects,
            ...(services.sourceState ? { sourceState: services.sourceState } : {}),
            ...local,
          })
        ).structuredContent;
      }
      return discoverRepository(
        root,
        { repository, ...local },
        adapters.loaded,
        signal,
        warn,
        embeddingProvider,
      );
    },
    install: (target, signal) => adapters.install(target, signal, warn),
    publish: (path, signal) =>
      publishFile(services.fetchStore, cwd, path, settings.fetch.max_bytes, signal),
  });
}

type PythonBridgeCall = (
  method: string,
  params: unknown,
  signal: AbortSignal,
) => Promise<unknown>;

function createBridgeExecutor(handlers: ReadonlyMap<string, Handler>): PythonBridgeCall {
  return async (method, params, signal) => {
    if (signal.aborted) {
      throw new PythonBridgeError(PythonBridgeErrorCodes.ABORTED, "调用已取消");
    }
    const handler = handlers.get(method);
    if (!handler) {
      throw new PythonBridgeError(
        PythonBridgeErrorCodes.UNKNOWN_METHOD,
        `未知方法：${method}`,
      );
    }
    try {
      return await raceWithAbort(handler(params, signal), signal);
    } catch (error) {
      if (signal.aborted) {
        throw new PythonBridgeError(PythonBridgeErrorCodes.ABORTED, "调用已取消");
      }
      throw error;
    }
  };
}

function parseDiscoverInput(raw: unknown): z.infer<typeof discoverSchema> {
  const input = parseParams(discoverSchema, raw);
  if (input.group_by !== undefined && (input.repository === undefined || input.repository === false)) {
    throw new PythonBridgeError(
      PythonBridgeErrorCodes.INVALID_PARAMS,
      "参数无效：group_by='adapter' 仅支持 repository 查询（repository=True 或仓库名）",
    );
  }
  return input;
}

function repositoryDiscoverInput(
  raw: unknown,
): { repository: true | string; local: Omit<z.infer<typeof discoverSchema>, "repository"> } {
  const input = parseDiscoverInput(raw);
  const { repository, ...local } = input;
  if (repository === undefined || repository === false) {
    throw new PythonBridgeError(
      PythonBridgeErrorCodes.INVALID_PARAMS,
      "参数无效：repository 必须是 true 或仓库名",
    );
  }
  return { repository, local };
}

/** 冷启动仅仓库发现使用的只读桥接：复用 discover 校验、取消与错误码投影。 */
export function createReadOnlyRepositoryBridge(
  root: string,
  warn?: (message: string) => void,
): PythonBridgeCall {
  const handlers = new Map<string, Handler>([
    ["discover", async (raw, signal) => {
      const { repository, local } = repositoryDiscoverInput(raw);
      return await discoverRepository(
        root,
        { repository, ...local },
        undefined,
        signal,
        warn,
      );
    }],
  ]);
  return createBridgeExecutor(handlers);
}

/** 创建固定方法表的桥接函数；任意其它方法名在触碰后端前拒绝。 */
export function createPythonBridge(deps: {
  search: SearchServiceCall;
  fetch: FetchService["fetch"];
  resolve: FetchService["resolve"];
  discover(
    params: z.infer<typeof discoverSchema>,
    signal?: AbortSignal,
  ): Promise<CapabilitySearchResult | AdapterDiscoveryResult>;
  install?: (target: InstallTarget, signal: AbortSignal) => Promise<AdapterInstallAck>;
  publish: (path: string, signal: AbortSignal) => Promise<unknown>;
}): PythonBridgeCall {
  const handlers = new Map<string, Handler>([
    ["search", async (raw, signal) => {
      const outcome = checkOutcome(
        await deps.search(toSearchParams(parseSearchParams(raw), signal)),
        ErrorCodes.SEARCH_UPSTREAM,
      );
      const results = (outcome.results ?? []).map(publicCandidate);
      if (outcome.pagination) {
        const warnings = Array.isArray(outcome.warnings) && outcome.warnings.length > 0
          ? outcome.warnings
          : undefined;
        return {
          ...outcome.pagination,
          ...(outcome.partial !== undefined ? { partial: outcome.partial } : {}),
          ...(warnings !== undefined ? { warnings } : {}),
          results,
        };
      }
      return results;
    }],
    ["fetch", async (raw, signal) => {
      const { max_chars, ...params } = parseParams(fetchSchema, raw);
      return checkOutcome(
        await deps.fetch({
          ...params,
          ...(max_chars !== undefined ? { maxChars: max_chars } : {}),
          signal,
        }),
        ErrorCodes.FETCH_NETWORK,
      );
    }],
    ["resolve", async (raw, signal): Promise<FetchResolveOutcome> => {
      const { ref, version, offset, max_chars } = parseParams(resolveSchema, raw);
      if (!ref.startsWith("web@") && (offset !== undefined || max_chars !== undefined)) {
        throw new PythonBridgeError(
          PythonBridgeErrorCodes.INVALID_PARAMS,
          "参数无效：offset / max_chars 仅支持 web@ 引用",
        );
      }
      const outcome = checkOutcome(
        await deps.resolve(ref, {
          ...(version !== undefined ? { version } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(max_chars !== undefined ? { maxChars: max_chars } : {}),
          signal,
        }),
        "OBJECT_RESOLVE_FAILED",
      );
      return outcome;
    }],
    ["discover", async (raw, signal) => {
      const input = parseDiscoverInput(raw);
      const repository = input.repository;
      return repository === undefined || repository === false
        ? await deps.discover(input)
        : await deps.discover(input, signal);
    }],
    ["install", async (raw, signal) => {
      const { target } = parseParams(installSchema, raw);
      if (!deps.install) {
        throw new PythonBridgeError(PythonBridgeErrorCodes.UNKNOWN_METHOD, "未配置 install 处理");
      }
      return deps.install(projectInstallTarget(target), signal);
    }],
    ["publish", async (raw, signal) => {
      const { path } = parseParams(publishSchema, raw);
      return deps.publish(path, signal);
    }],
  ]);
  return createBridgeExecutor(handlers);
}
