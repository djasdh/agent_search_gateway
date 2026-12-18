/**
 * searxng 存储适配器：真值是 `data/deps/searxng/settings.yml` 的 `engines[].disabled`。
 *
 * `listAll` 才联网请求 `/config`，失败统一报 BACKEND_DOWN。
 */

import { CliError, EXIT } from "../../errors.js";
import {
  hasSearxngApiKey,
  renderSearxngEngineStates,
  searxngApiKeyRequirement,
  type SearxngEngineState,
} from "../../config/searxng.js";
import {
  asObject,
  routingFor,
  routingForRef,
  searxngRoutingEngineNames,
  stringArray,
} from "../shared.js";
import { isAbortLikeError, startTimeout } from "../../../utils/timeout.js";
import type {
  EngineChange,
  EngineContext,
  EngineGroup,
  EnginePlan,
  EngineRecord,
  EngineStore,
  SearxngInstance,
} from "../types.js";

interface RemoteEngine {
  name: string;
  enabled: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function connectionError(url: string, error: unknown, timedOut: boolean): CliError {
  if (timedOut || isAbortLikeError(error)) {
    return new CliError(
      "BACKEND_DOWN",
      EXIT.FAIL,
      `无法连接 searxng（${url}/config）：请求超时 (>3000ms)`,
    );
  }
  return new CliError(
    "BACKEND_DOWN",
    EXIT.FAIL,
    `无法连接 searxng（${url}/config）：${errorMessage(error)}`,
  );
}

async function fetchConfigText(
  url: string,
  signal: AbortSignal,
  timedOut: () => boolean,
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${url}/config`, { signal });
  } catch (error) {
    throw connectionError(url, error, timedOut());
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new CliError("BACKEND_DOWN", EXIT.FAIL, `searxng /config 返回 HTTP ${res.status}`);
  }

  try {
    return await res.text();
  } catch (error) {
    throw connectionError(url, error, timedOut());
  }
}

function parseConfigPayload(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new CliError(
      "BACKEND_DOWN",
      EXIT.FAIL,
      `searxng /config 不是合法 JSON：${errorMessage(error)}`,
    );
  }
}

function parseRemoteEngine(item: unknown): RemoteEngine | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as Record<string, unknown>;
  if (typeof record.name !== "string" || !record.name) return undefined;
  return { name: record.name, enabled: record.enabled !== false };
}

function parseRemoteEngines(payload: unknown): RemoteEngine[] {
  const engines = (payload as { engines?: unknown })?.engines;
  if (!Array.isArray(engines)) return [];

  const result: RemoteEngine[] = [];
  for (const item of engines) {
    const engine = parseRemoteEngine(item);
    if (engine) result.push(engine);
  }
  return result;
}

async function fetchSearxngEngines(url: string): Promise<RemoteEngine[]> {
  const timeout = startTimeout(3000);
  try {
    const text = await fetchConfigText(url, timeout.signal, timeout.timedOut);
    const payload = parseConfigPayload(text);
    return parseRemoteEngines(payload);
  } finally {
    timeout.dispose();
  }
}

function searxngRecord(engine: SearxngEngineState, ctx: EngineContext): EngineRecord {
  const requirement = searxngApiKeyRequirement(engine);
  return {
    id: `searxng:${engine.name}`,
    group: "searxng",
    name: engine.name,
    kind: "searxng",
    enabled: engine.enabled,
    available: requirement === undefined || hasSearxngApiKey(engine),
    routing: routingFor(ctx.configPlain, engine.name),
    ...(requirement === undefined ? {} : { requires: [requirement] }),
  };
}

function remoteInstanceIds(ctx: EngineContext): Set<string> {
  const ids = new Set<string>();
  for (const instance of ctx.searxngInstances ?? []) {
    if (!instance.local) ids.add(instance.id);
  }
  return ids;
}

function remoteRoutingRefs(
  ctx: EngineContext,
  remoteIds: ReadonlySet<string>,
): string[] {
  const refs = new Set<string>();
  const policies = asObject(asObject(asObject(ctx.configPlain.search).routing).categories);
  for (const rawPolicy of Object.values(policies)) {
    const policy = asObject(rawPolicy);
    for (const key of ["resident", "rotating", "fallback", "exclude", "order"]) {
      for (const rawRef of stringArray(policy[key])) {
        const ref = rawRef.trim();
        const colon = ref.indexOf(":");
        if (colon > 0 && remoteIds.has(ref.slice(0, colon))) refs.add(ref);
      }
    }
  }
  return [...refs];
}

function remoteRoutingRecords(
  ctx: EngineContext,
  seen: Set<string>,
  result: EngineRecord[],
): void {
  const remoteIds = remoteInstanceIds(ctx);
  if (remoteIds.size === 0) return;
  for (const ref of remoteRoutingRefs(ctx, remoteIds)) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    result.push({
      id: ref,
      group: "searxng",
      name: ref,
      kind: "searxng",
      enabled: true,
      available: true,
      routing: routingForRef(ctx.configPlain, ref),
    });
  }
}

function localRecords(ctx: EngineContext): EngineRecord[] {
  const result: EngineRecord[] = [];
  const seen = new Set<string>();

  for (const engine of ctx.searxng) {
    seen.add(engine.name);
    result.push(searxngRecord(engine, ctx));
  }

  for (const name of searxngRoutingEngineNames(ctx.configPlain)) {
    if (seen.has(name)) continue;
    seen.add(name);
    result.push({
      id: `searxng:${name}`,
      group: "searxng",
      name,
      kind: "searxng",
      enabled: true,
      available: true,
      routing: routingFor(ctx.configPlain, name),
    });
  }

  remoteRoutingRecords(ctx, seen, result);
  return result;
}

function configuredInstances(ctx: EngineContext): SearxngInstance[] {
  if (ctx.searxngInstances && ctx.searxngInstances.length > 0) return ctx.searxngInstances;
  // 兼容测试注入的单一地址上下文；真实加载未配置实例时两者都不存在，绝不隐式探测默认端口。
  if (ctx.searxngUrl) return [{ id: "searxng", url: ctx.searxngUrl, local: true }];
  return [];
}

function remoteRecord(
  instance: SearxngInstance,
  engine: RemoteEngine,
  configPlain: Record<string, unknown>,
): EngineRecord {
  if (instance.local) {
    return {
      id: `searxng:${engine.name}`,
      group: "searxng",
      name: engine.name,
      kind: "searxng",
      enabled: engine.enabled,
      available: true,
      routing: routingFor(configPlain, engine.name),
      source: "default",
    };
  }
  const id = `${instance.id}:${engine.name}`;
  return {
    id,
    group: "searxng",
    name: id,
    kind: "searxng",
    enabled: engine.enabled,
    available: true,
    routing: routingForRef(configPlain, id),
    source: "default",
  };
}

function mergeRemoteEngines(
  records: EngineRecord[],
  instance: SearxngInstance,
  remote: RemoteEngine[],
  configPlain: Record<string, unknown>,
): void {
  const knownNames = new Set(
    records
      .filter((record) =>
        instance.local
          ? record.group === "searxng" && record.id === `searxng:${record.name}`
          : record.id.startsWith(`${instance.id}:`),
      )
      .map((record) => record.name),
  );
  for (const engine of remote) {
    if (knownNames.has(engine.name)) continue;
    knownNames.add(engine.name);
    records.push(remoteRecord(instance, engine, configPlain));
  }
}

export class SearxngStore implements EngineStore {
  readonly id = "searxng";
  readonly groups: readonly EngineGroup[] = ["searxng"];

  list(ctx: EngineContext): EngineRecord[] {
    return localRecords(ctx);
  }

  async listAll(ctx: EngineContext): Promise<EngineRecord[]> {
    const local: EngineRecord[] = localRecords(ctx).map((engine) => ({
      ...engine,
      source: "local" as const,
    }));
    const instances = configuredInstances(ctx);
    if (instances.length === 0) return local;

    const fetched = await Promise.all(
      instances.map(async (instance) => ({
        instance,
        remote: await fetchSearxngEngines(instance.url),
      })),
    );
    for (const { instance, remote } of fetched) {
      mergeRemoteEngines(local, instance, remote, ctx.configPlain);
    }
    return local;
  }

  plan(changes: readonly EngineChange[], ctx: EngineContext): EnginePlan {
    const own = changes.filter((change) => change.group === "searxng");
    if (own.length === 0) return { changed: [], writes: [] };
    const remote = own.find((change) => change.name.includes(":"));
    if (remote) {
      throw new CliError(
        "CONFIG_INVALID",
        EXIT.INVALID,
        `远端 SearXNG 实例引擎 ${remote.name} 不支持本地启停；请修改远端实例配置`,
        { engine: remote.name },
      );
    }

    const rendered = renderSearxngEngineStates(
      ctx.paths.searxngSettings,
      own.map((change) => ({ name: change.name, enabled: change.enabled })),
    );

    return {
      changed: rendered.changed.map((name) => `searxng:${name}`),
      writes: rendered.text === undefined ? [] : [{ path: ctx.paths.searxngSettings, text: rendered.text }],
    };
  }
}
