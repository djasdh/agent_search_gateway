import type { BrowserPoolSettings } from "../../src/browser/pool.js";
import type { BrowserToolSettings } from "../../src/browser/tools.js";
import type { FlareSolverrSettingsDeps } from "../../src/fetch/flaresolverr.js";
import type { DirectFetchDeps } from "../../src/fetch/direct.js";
import type { FetchServiceDeps } from "../../src/fetch/service.js";
import type { HealthSettings } from "../../src/health.js";
import type { SearchSettingsDeps } from "../../src/search/service.js";
import { searchServiceDepsFromSettings } from "../../src/search/runtime-service.js";
import {
  defaultSecrets,
  defaultSettings,
  ssrfOf,
  type Secrets,
  type Settings,
} from "../../src/settings/index.js";
import { NATIVE_CATEGORIES } from "../../src/search/categories.js";

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<unknown> ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K];
};

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 深度合并；数组整体替换，不按下标合并。 */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return base;
  if (Array.isArray(base) || Array.isArray(patch)) return patch as T;
  if (isPlainObject(base) && isPlainObject(patch)) {
    const out: PlainObject = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      out[key] = deepMerge((base as PlainObject)[key], value);
    }
    return out as T;
  }
  return patch as T;
}

/** 基于真实默认值构造 Settings（测试与运行时共用同一份默认值）。 */
export function makeSettings(overrides: DeepPartial<Settings> = {}): Settings {
  // 测试夹具默认关闭来源状态持久化，避免进程 cwd 指向仓库时写 data/source-state.sqlite。
  // 需要验证持久化的用例应显式传入 source_state.persistent=true，并配合独立临时根。
  const defaults = defaultSettings();
  defaults.source_state = { persistent: false };
  return deepMerge(defaults, overrides);
}

export function makeSecrets(overrides: DeepPartial<Secrets> = {}): Secrets {
  return deepMerge(defaultSecrets(), overrides);
}

export function browserPoolDeps(
  settings: Settings,
  secrets: Secrets = makeSecrets(),
): BrowserPoolSettings {
  return {
    browser: settings.browser,
    ssrf: ssrfOf(settings.fetch),
    proxy_password: secrets.browser.proxy_password,
  };
}

export function browserToolDeps(settings: Settings): BrowserToolSettings {
  return { browser: settings.browser, ssrf: ssrfOf(settings.fetch) };
}

export function directDeps(settings: Settings): DirectFetchDeps {
  return { fetch: settings.fetch };
}

export function fetchServiceDeps(settings: Settings): FetchServiceDeps {
  return {
    fetch: settings.fetch,
    flaresolverr: settings.flaresolverr,
    browser: settings.browser,
    files_base_url: filesBaseUrl(settings),
    plugins: {},
  };
}

export function flareSolverrDeps(settings: Settings): FlareSolverrSettingsDeps {
  return { flaresolverr: settings.flaresolverr, ssrf: ssrfOf(settings.fetch) };
}

export function searchServiceDeps(
  settings: Settings,
  secrets: Secrets = makeSecrets(),
): SearchSettingsDeps {
  return searchServiceDepsFromSettings(settings, secrets);
}

export function healthDeps(settings: Settings): HealthSettings {
  return {
    search: { sources: settings.search.sources },
    flaresolverr: settings.flaresolverr,
    embedding: settings.embedding,
  };
}

type WebRole = "resident" | "rotating" | "fallback";

interface MutableCategoryPolicy {
  resident?: string[];
  rotating?: string[];
  fallback?: string[];
  exclude?: string[];
  [key: string]: unknown;
}

interface MutableSearchSettings {
  sources?: Record<string, { type: "searxng"; url: string; timeout_ms: number }>;
  routing: { categories: Record<string, MutableCategoryPolicy> };
  reverse_image?: { category?: string };
}

const WEB_ROLE_FIELDS = ["resident", "rotating", "fallback", "exclude"] as const;

function isWebRef(value: string, id: string): boolean {
  return value === id || value.startsWith(`${id}:`);
}

function hasWebRef(policy: MutableCategoryPolicy, id: string): boolean {
  return WEB_ROLE_FIELDS.some((field) => policy[field]?.some((value) => isWebRef(value, id)));
}

function removeWebRef(policy: MutableCategoryPolicy, id: string): void {
  for (const field of WEB_ROLE_FIELDS) {
    const values = policy[field];
    if (!values) continue;
    policy[field] = values.filter((value) => !isWebRef(value, id));
  }
}

function webCategoryNames(search: MutableSearchSettings): string[] {
  const names = new Set<string>(NATIVE_CATEGORIES.map((item) => item.name));
  const reverseCategory = search.reverse_image?.category;
  if (reverseCategory) names.add(reverseCategory);
  for (const category of Object.keys(search.routing.categories ?? {})) names.add(category);
  return [...names].filter((name) => typeof name === "string" && name.length > 0);
}

function ensureWebRole(
  categories: Record<string, MutableCategoryPolicy>,
  category: string,
  role: WebRole,
  id: string,
): void {
  const policy = categories[category] ?? {};
  categories[category] = policy;
  if (hasWebRef(policy, id)) return;
  const list = policy[role] ?? [];
  list.push(id);
  policy[role] = list;
}

function registerWebSource(search: MutableSearchSettings, id: string): void {
  search.sources ??= {};
  search.sources[id] ??= { type: "searxng", url: "http://127.0.0.1:8888", timeout_ms: 5000 };
}

function removeWebSource(search: MutableSearchSettings, id: string): void {
  if (search.sources) delete search.sources[id];
  for (const policy of Object.values(search.routing.categories ?? {})) removeWebRef(policy, id);
}

function applyWebRole(search: MutableSearchSettings, role: WebRole, id: string): void {
  registerWebSource(search, id);
  search.routing.categories ??= {};
  for (const category of webCategoryNames(search)) {
    ensureWebRole(search.routing.categories, category, role, id);
  }
}

/**
 * 为测试在 search.sources 中注册 SearXNG 实例，并把实例配置到所需类别的路由角色。
 * 已有实例配置（如自定义 url/timeout_ms）保持不变；exclude 时直接删除实例。
 */
export function configureWeb(
  settings: Settings,
  role: "resident" | "rotating" | "fallback" | "exclude" = "fallback",
  id = "searxng",
): void {
  const search = settings.search as unknown as MutableSearchSettings;
  if (role === "exclude") {
    removeWebSource(search, id);
    return;
  }
  applyWebRole(search, role, id);
}

export function filesBaseUrl(settings: Settings): string {
  const { host, port } = settings.gateway;
  const h = host === "0.0.0.0" || host === "::" || host === "" ? "127.0.0.1" : host;
  return `http://${h}:${port}`;
}
