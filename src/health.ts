import type {
  ConfiguredSource,
  EmbeddingSettings,
  FlaresolverrSettings,
  SearchSettings,
} from "./settings/index.js";
import { startTimeout } from "./utils/timeout.js";
import { GATEWAY_VERSION } from "./version.js";

export interface BackendProbe {
  status: "up" | "down";
  latencyMs: number;
  error?: string;
}

export interface SemanticHealth {
  embeddingUp: boolean;
  model?: string;
  dim?: number;
}

export interface HealthReport {
  gateway: { version: string; uptimeSec: number };
  /** 仅在显式配置了 SearXNG 实例时出现；未配置时不探测。 */
  searxng?: BackendProbe;
  flaresolverr: BackendProbe;
  embedding?: { status: "up" | "down"; model?: string; dim?: number };
}

/** 健康检查只关心显式配置的搜索源与后端开关。 */
export interface HealthSettings {
  search?: Pick<SearchSettings, "sources">;
  flaresolverr: FlaresolverrSettings;
  embedding: EmbeddingSettings;
}

type SearxngSource = Extract<ConfiguredSource, { type: "searxng" }>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCauseCode(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  if (!cause || typeof cause !== "object") return "";
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

function formatProbeError(err: unknown): string {
  const message = errorMessage(err);
  const code = errorCauseCode(err);
  return code ? `${message} (${code})` : message;
}

async function probe(url: string, timeoutMs = 3000): Promise<BackendProbe> {
  const timeout = startTimeout(timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch(url, {
      signal: timeout.signal,
      redirect: "manual",
    });
    const latencyMs = Date.now() - start;
    await res.body?.cancel().catch(() => {});
    if (res.ok) return { status: "up", latencyMs };
    return { status: "down", latencyMs, error: `HTTP ${res.status}` };
  } catch (err) {
    const latencyMs = Date.now() - start;
    return { status: "down", latencyMs, error: formatProbeError(err) };
  } finally {
    timeout.dispose();
  }
}

function searxngSources(deps: HealthSettings): Array<[string, SearxngSource]> {
  const sources = deps.search?.sources ?? {};
  const configured: Array<[string, SearxngSource]> = [];
  for (const [id, source] of Object.entries(sources)) {
    if (source.type === "searxng") configured.push([id, source]);
  }
  return configured;
}

function probeFlareSolverr(deps: HealthSettings): Promise<BackendProbe> {
  if (!deps.flaresolverr.enabled) {
    return Promise.resolve({ status: "down", latencyMs: 0, error: "已禁用" });
  }
  return probe(deps.flaresolverr.url);
}

async function probeSearxng(deps: HealthSettings): Promise<BackendProbe | undefined> {
  const sources = searxngSources(deps);
  if (sources.length === 0) return undefined;
  const results = await Promise.all(
    sources.map(async ([id, source]) => ({ id, result: await probe(source.url) })),
  );
  if (results.length === 1) return results[0]!.result;
  const failed = results.filter((item) => item.result.status !== "up");
  if (failed.length === 0) {
    return { status: "up", latencyMs: Math.max(...results.map((item) => item.result.latencyMs)) };
  }
  const detail = failed
    .map((item) => `${item.id}: ${item.result.error ?? "down"}`)
    .join("; ");
  return {
    status: "down",
    latencyMs: Math.max(...results.map((item) => item.result.latencyMs)),
    error: detail || "down",
  };
}

export async function getHealth(
  deps: HealthSettings,
  startedAt: number,
  semantic?: SemanticHealth,
): Promise<HealthReport> {
  const [searxng, flaresolverr] = await Promise.all([
    probeSearxng(deps),
    probeFlareSolverr(deps),
  ]);
  const report: HealthReport = {
    gateway: {
      version: GATEWAY_VERSION,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    },
    ...(searxng ? { searxng } : {}),
    flaresolverr,
  };
  if (deps.embedding.enabled) {
    report.embedding = {
      status: semantic?.embeddingUp ? "up" : "down",
      model: semantic?.model,
      dim: semantic?.dim,
    };
  }
  return report;
}
