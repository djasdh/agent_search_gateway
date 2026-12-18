/**
 * G5 受控 V2 搜索插件夹具：通过正式 loadExtensions 从临时目录加载真实插件模块。
 * 插件只按控制文件返回脚本化结果并追加调用日志，不保存任何上游业务状态。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineProvider } from "../../src/engines/provider.js";
import { loadExtensions } from "../../src/extensions/loader.js";
import { createSilentLogger } from "./logger.js";

export const G5_PLUGIN_MANIFEST_ID = "g5-plugin";
export const G5_PLUGIN_SOURCE_ID = "gateway.search:g5plugin";

export type PluginFaultKind =
  | "ok"
  | "empty"
  | "rate_limited"
  | "auth"
  | "timeout"
  | "malformed";

export interface PluginScript {
  kind: PluginFaultKind;
  delayMs?: number;
}

export interface PluginCallRecord {
  query: string;
  categories: string[];
}

export interface ControlledPluginFixture {
  engineId: string;
  engines: EngineProvider[];
  setScript(query: string, script: PluginScript): void;
  callsFor(query: string): PluginCallRecord[];
  cleanup(): void;
}

function pluginModuleSource(controlPath: string, logPath: string): string {
  return [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    `const CONTROL = ${JSON.stringify(controlPath)};`,
    `const LOG = ${JSON.stringify(logPath)};`,
    "function abortError() { const err = new Error('aborted'); err.name = 'AbortError'; return err; }",
    "function wait(ms, signal) {",
    "  if (!ms || ms <= 0) return Promise.resolve();",
    "  if (signal?.aborted) return Promise.reject(abortError());",
    "  return new Promise((resolve, reject) => {",
    "    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);",
    "    const onAbort = () => { clearTimeout(timer); cleanup(); reject(abortError()); };",
    "    function cleanup() { signal?.removeEventListener('abort', onAbort); }",
    "    signal?.addEventListener('abort', onAbort, { once: true });",
    "  });",
    "}",
    "function okResult(query) {",
    "  return {",
    "    ok: true, latencyMs: 1,",
    "    results: [{ ref: `web@https://plugin.example/${query}`, text: `PluginHit:${query}`, score: 0.8 }],",
    "    display: { items: [{ title: `PluginHit:${query}`, content: 'plugin', engines: ['g5plugin'] }] },",
    "  };",
    "}",
    "function scriptResult(script, query) {",
    "  if (script.kind === 'ok') return okResult(query);",
    "  if (script.kind === 'empty') return { ok: true, latencyMs: 1, results: [], display: { items: [] } };",
    "  if (script.kind === 'rate_limited') return { ok: false, latencyMs: 1, error: { kind: 'api', status: 429, retryAfterMs: 30000, retryable: true, message: 'rate limited' } };",
    "  if (script.kind === 'auth') return { ok: false, latencyMs: 1, error: { kind: 'auth', status: 401, message: 'unauthorized' } };",
    "  if (script.kind === 'timeout') return { ok: false, latencyMs: 1, error: { kind: 'timeout', message: 'upstream timeout' } };",
    "  return { ok: true };",
    "}",
    "export const engine = {",
    "  id: 'gateway.search:g5plugin', group: 'gateway.search', name: 'g5plugin', kind: 'gateway',",
    "  displayName: 'G5 Controlled Plugin',",
    "  capabilities: () => [{ category: 'general', requiresQuery: true, recall: { mode: 'count', defaultLimit: 10, maxLimit: 20 } }],",
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    "    async search(query, options) {",
    "      appendFileSync(LOG, JSON.stringify({ query, categories: [...options.categories] }) + '\\n', 'utf8');",
    "      const control = JSON.parse(readFileSync(CONTROL, 'utf8'));",
    "      const script = control[query] ?? control.default ?? { kind: 'ok' };",
    "      await wait(script.delayMs ?? 0, options.signal);",
    "      return scriptResult(script, query);",
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");
}

function writePluginManifest(pluginDir: string): void {
  writeFileSync(
    join(pluginDir, "asg-extension.json"),
    JSON.stringify({
      id: G5_PLUGIN_MANIFEST_ID,
      name: "G5 Controlled Plugin",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id: G5_PLUGIN_SOURCE_ID, name: "G5 Controlled Plugin" }],
    }),
    "utf8",
  );
}

function readCalls(logPath: string, query: string): PluginCallRecord[] {
  const raw = readFileSync(logPath, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as PluginCallRecord)
    .filter((call) => call.query === query);
}

export async function installControlledPlugin(): Promise<ControlledPluginFixture> {
  const root = mkdtempSync(join(tmpdir(), "asg-g5-plugin-"));
  const pluginDir = join(root, "data", "extensions", G5_PLUGIN_MANIFEST_ID);
  const controlPath = join(root, "control.json");
  const logPath = join(root, "calls.jsonl");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(controlPath, "{}", "utf8");
  writeFileSync(logPath, "", "utf8");
  writePluginManifest(pluginDir);
  writeFileSync(join(pluginDir, "index.mjs"), pluginModuleSource(controlPath, logPath), "utf8");
  const control: Record<string, PluginScript> = {};
  const loaded = await loadExtensions(root, { logger: createSilentLogger() });
  if (loaded.errors.length > 0 || !loaded.engines.some((item) => item.id === G5_PLUGIN_SOURCE_ID)) {
    rmSync(root, { recursive: true, force: true });
    throw new Error(`G5 受控插件加载失败：${JSON.stringify(loaded.errors)}`);
  }
  return {
    engineId: G5_PLUGIN_SOURCE_ID,
    engines: loaded.engines,
    setScript(query: string, script: PluginScript) {
      control[query] = script;
      writeFileSync(controlPath, JSON.stringify(control), "utf8");
    },
    callsFor(query: string) {
      return readCalls(logPath, query);
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
