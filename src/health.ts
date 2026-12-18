import type { EmbeddingSettings, FlaresolverrSettings, SearxngSettings } from "./settings/index.js";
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
  searxng: BackendProbe;
  flaresolverr: BackendProbe;
  embedding?: { status: "up" | "down"; model?: string; dim?: number };
}

/** 健康检查只关心各后端地址与 embedding 开关。 */
export interface HealthSettings {
  searxng: SearxngSettings;
  flaresolverr: FlaresolverrSettings;
  embedding: EmbeddingSettings;
}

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

export async function getHealth(
  deps: HealthSettings,
  startedAt: number,
  semantic?: SemanticHealth,
): Promise<HealthReport> {
  const [searxng, flaresolverr] = await Promise.all([
    probe(deps.searxng.url),
    probe(deps.flaresolverr.url),
  ]);
  const report: HealthReport = {
    gateway: {
      version: GATEWAY_VERSION,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    },
    searxng,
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
