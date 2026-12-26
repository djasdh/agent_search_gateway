import { z } from "zod";
import { storageAccountSchema } from "../extensions/config.js";
import { EXTENSION_ID_RE } from "../extensions/manifest.js";
import { GATEWAY_SOURCES } from "./gateway-sources.js";

/**
 * 设置 schema（唯一默认值来源）。
 *
 * 约定：字段名与 gateway.yaml **完全一致**（snake_case、嵌套结构），
 * 不再做「YAML → 扁平前缀字段」的映射。组件拿到的就是对应子树。
 *
 * 所有对象一律 strict：拼错字段、残留旧字段都会直接报错，
 * 避免配置被静默忽略（尤其是 token/api_key 这类安全相关项）。
 */

const routingRoleSchema = z.enum(["resident", "rotating", "fallback"]);

/** 原型污染防护：用户配置中的映射键与字段路径不得触碰原型链。 */
const UNSAFE_MAPPING_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const sourceIdSchema = z
  .string()
  .min(1, "源 ID 不能为空")
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "源 ID 只能包含字母、数字、点、下划线和连字符")
  .refine((value) => !UNSAFE_MAPPING_KEYS.has(value), "源 ID 不能使用原型链键名");

function isRecordObject(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

function recordKeyIssue(key: string, keySchema: z.ZodType<string>, label: string): string | undefined {
  if (UNSAFE_MAPPING_KEYS.has(key)) {
    return `${label} 的键不能使用原型链键名（__proto__/prototype/constructor）`;
  }
  const check = keySchema.safeParse(key);
  return check.success ? undefined : (check.error.issues[0]?.message ?? `${label} 键名非法`);
}

/** 配置读取结果中的映射不得包含原型链键，键名错误须指向具体字段路径。 */
function validateRecordKeys(
  raw: unknown,
  ctx: { addIssue: (issue: { code: "custom"; path: PropertyKey[]; message: string }) => void },
  keySchema: z.ZodType<string>,
  label: string,
): void {
  if (!isRecordObject(raw)) return;
  for (const key of Object.keys(raw)) {
    const message = recordKeyIssue(key, keySchema, label);
    if (message !== undefined) ctx.addIssue({ code: "custom", path: [key], message });
  }
}

function safeStringRecord(
  valueSchema: z.ZodType<string>,
  label: string,
  keySchema: z.ZodType<string> = z.string().min(1, `${label} 键名不能为空`),
) {
  return z.preprocess(
    (raw, ctx) => {
      validateRecordKeys(raw, ctx, keySchema, label);
      return raw;
    },
    z.record(z.string(), valueSchema),
  );
}

/** 字段映射路径（支持点号分隔的嵌套字段），拒绝空段与原型链段。 */
function isSafeMappingPath(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false;
  const segments = value.split(".");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment.trim() === segment &&
      !/\s/.test(segment) &&
      !UNSAFE_MAPPING_KEYS.has(segment),
  );
}

const mappingPathSchema = z
  .string()
  .min(1, "字段映射不能为空")
  .refine(isSafeMappingPath, "字段映射不能包含空段、空白或原型链键（__proto__/prototype/constructor）");

/** 仅接受显式 http/https URL；具体字段路径由外层 schema 定位。 */
const httpUrlSchema = z
  .string()
  .trim()
  .min(1, "URL 不能为空")
  .refine(
    (raw) => {
      try {
        const parsed = new URL(raw);
        return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
      } catch {
        return false;
      }
    },
    { message: "URL 必须是有效的 http/https 地址" },
  );

/** 调度分布模式：0=随机，1=严格轮询，2=顺序打满（默认）。 */
const distributionSchema = z
  .union([z.literal(0), z.literal(1), z.literal(2)], {
    error: "distribution 只能是 0（随机）、1（严格轮询）或 2（顺序打满）",
  })
  .default(2);

/**
 * 逐源配额配置。
 *
 * 所有字段都可省略且不在此补默认值：未设置字段交由来源定义处继承或解析
 * （例如 retry_interval 的默认 86400 秒由来源定义处负责），避免配置层写死
 * 而破坏跨搜索/抓取共享预算与单边覆盖语义。
 */
const sourceQuotaSchema = z
  .object({
    /** >=0 为次数上限；-1 表示明确不限。 */
    limit: z
      .number()
      .int("quota.limit 必须是整数")
      .refine((value) => value === -1 || value >= 0, "quota.limit 必须 >= 0，或 -1 表示明确不限")
      .optional(),
    period: z.enum(["daily", "monthly", "once"]).optional(),
    /** 重试间隔（正整数秒）。 */
    retry_interval: z.number().int().positive("quota.retry_interval 必须是正整数秒").optional(),
  })
  .strict();

/** 源运行状态持久化配置。 */
const sourceStateSchema = z
  .object({
    persistent: z.boolean().default(true),
  })
  .strict();

const sourceMetadataSchema = {
  display_name: z.string().trim().min(1, "display_name 不能为空").optional(),
  description: z.string().trim().min(1, "description 不能为空").optional(),
  aliases: z
    .array(z.string().trim().min(1, "aliases 不能包含空项"))
    .refine((items) => new Set(items).size === items.length, "aliases 不能包含重复项")
    .optional(),
};

export const searxngSourceSchema = z
  .object({
    type: z.literal("searxng"),
    /** 可选显式选择字段；实例的正式标识仍是 search.sources.<id> 的键。 */
    id: sourceIdSchema.optional(),
    url: httpUrlSchema,
    timeout_ms: z.number().int().positive().default(5000),
    quota: sourceQuotaSchema.optional(),
    ...sourceMetadataSchema,
  })
  .strict();

const mcpHeadersSchema = safeStringRecord(
  z.string(),
  "transport.headers",
  z
    .string()
    .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, "HTTP header 名称非法")
    .refine((value) => !UNSAFE_MAPPING_KEYS.has(value), "HTTP header 名称不能使用原型链键名"),
);

const mcpEnvSchema = safeStringRecord(
  z.string(),
  "transport.env",
  z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "环境变量名称非法")
    .refine((value) => !UNSAFE_MAPPING_KEYS.has(value), "环境变量名称不能使用原型链键名"),
);

const mcpHttpTransportSchema = z
  .object({
    type: z.literal("http"),
    url: httpUrlSchema,
    headers: mcpHeadersSchema.optional(),
  })
  .strict();

const mcpStdioTransportSchema = z
  .object({
    type: z.literal("stdio"),
    command: z.string().trim().min(1, "stdio.command 不能为空"),
    args: z.array(z.string()).optional(),
    env: mcpEnvSchema.optional(),
  })
  .strict();

export const mcpTransportSchema = z.discriminatedUnion("type", [
  mcpHttpTransportSchema,
  mcpStdioTransportSchema,
]);

const mcpInputMappingSchema = z
  .object({
    query: mappingPathSchema,
    limit: mappingPathSchema.optional(),
  })
  .strict();

const mcpOutputMappingSchema = z
  .object({
    items: mappingPathSchema,
    ref: mappingPathSchema,
    text: mappingPathSchema,
    score: mappingPathSchema.optional(),
    billing: mappingPathSchema.optional(),
  })
  .strict();

/** MCP 连接与工具绑定：普通搜索源与 adapter_only 来源共用。 */
const mcpConnectionShape = {
  transport: mcpTransportSchema,
  tool: z.string().trim().min(1, "tool 不能为空"),
  timeout_ms: z.number().int().positive().optional(),
};

export const mcpSearchSourceSchema = z
  .object({
    type: z.literal("mcp"),
    /** 可选显式选择字段；实例的正式标识仍是 search.sources.<id> 的键。 */
    id: sourceIdSchema.optional(),
    ...mcpConnectionShape,
    quota: sourceQuotaSchema.optional(),
    categories: z
      .array(z.string().trim().min(1, "categories 不能包含空项"))
      .min(1, "categories 至少需要一个类别")
      .refine((items) => new Set(items).size === items.length, "categories 不能包含重复项"),
    input: mcpInputMappingSchema,
    output: mcpOutputMappingSchema,
    ...sourceMetadataSchema,
  })
  .strict();

/** 仅供插件 ctx.mcp.call 使用的 MCP 来源：不进入搜索目录，只保留连接与工具绑定。 */
export const mcpAdapterOnlySourceSchema = z
  .object({
    type: z.literal("mcp"),
    adapter_only: z.literal(true),
    ...mcpConnectionShape,
  })
  .strict();

export const mcpSourceSchema = z.union([
  mcpSearchSourceSchema,
  mcpAdapterOnlySourceSchema,
]);

export const configuredSourceSchema = z.union([
  searxngSourceSchema,
  mcpSourceSchema,
]);

const configuredSourcesSchema = z
  .preprocess(
    (raw, ctx) => {
      validateRecordKeys(raw, ctx, sourceIdSchema, "search.sources");
      return raw;
    },
    z.record(z.string(), configuredSourceSchema),
  )
  .default({});

/** 类别路由策略（M-04）：只引用源标识，不保存组件实例/凭据/健康状态/候选结果。 */
const categoryRoutingPolicySchema = z
  .object({
    mode: z.enum(["auto", "explicit"]).default("auto"),
    default_role: routingRoleSchema.optional(),
    resident: z.array(z.string()).default([]),
    rotating: z.array(z.string()).default([]),
    fallback: z.array(z.string()).default([]),
    exclude: z.array(z.string()).default([]),
    order: z.array(z.string()).default([]),
    fanout: z.number().int().min(1).max(8).optional(),
  })
  .strict();

const searchRoutingSchema = z
  .object({
    default_role: routingRoleSchema.default("rotating"),
    /** 轮换/调度分布：0 随机，1 严格轮询，2 顺序打满。 */
    distribution: distributionSchema,
    categories: z.record(z.string(), categoryRoutingPolicySchema).default({}),
  })
  .strict();

export const gatewaySchema = z
  .object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().positive().max(65535).default(3000),
  })
  .strict();

export const loggingSchema = z
  .object({
    level: z.enum(["debug", "info", "warn", "error"]).default("info"),
    file: z.string().default(""),
  })
  .strict();

export const flaresolverrSchema = z
  .object({
    url: z.string().url().default("http://127.0.0.1:8192"),
    enabled: z.boolean().default(true),
    timeout_ms: z.number().int().positive().default(60000),
    max_concurrent: z.number().int().positive().max(16).default(2),
    trigger_status: z.array(z.number().int().positive()).default([403, 405, 429]),
    fallback_on_empty: z.boolean().default(true),
  })
  .strict();

const publishSchema = z
  .object({
    enabled: z.boolean().default(true),
    endpoint: z.string().url().default("https://uguu.se/upload?output=json"),
    timeout_ms: z.number().int().positive().default(20000),
  })
  .strict();

const saucenaoSchema = z
  .object({
    url: z.string().url().default("https://saucenao.com"),
    timeout_ms: z.number().int().positive().default(15000),
    max_results: z.number().int().positive().max(20).default(8),
    minsim: z.number().min(0).max(100).default(30),
    quota: sourceQuotaSchema.optional(),
  })
  .strict();

const baiduReverseSchema = z
  .object({
    enabled: z.boolean().default(true),
    url: z.string().url().default("https://graph.baidu.com"),
    timeout_ms: z.number().int().positive().default(15000),
    max_results: z.number().int().positive().max(30).default(8),
    quota: sourceQuotaSchema.optional(),
  })
  .strict();

const reverseImageSchema = z
  .object({
    enabled: z.boolean().default(true),
    category: z.string().default("search_by_image"),
    // 内置源与反向图搜插件共用该清单：允许任意非空插件源名，由注册表在运行期匹配 provider。
    sources: z
      .array(
        z
          .string()
          .refine((value) => value.trim().length > 0, "reverse_image.sources 源名不能为空"),
      )
      .default([...GATEWAY_SOURCES]),
    tracemoe_url: z.string().url().default("https://api.trace.moe"),
    tracemoe_timeout_ms: z.number().int().positive().default(15000),
    tracemoe_max_results: z.number().int().positive().max(20).default(8),
    /** trace.moe 沿用扁平字段命名，与 tracemoe_url/tracemoe_timeout_ms 保持一致。 */
    tracemoe_quota: sourceQuotaSchema.optional(),
    /** 本地图片（image_path）读取上限；multipart 直传与图床发布共用。 */
    local_max_bytes: z.number().int().positive().default(5242880),
    publish: publishSchema.default(() => publishSchema.parse({})),
    saucenao: saucenaoSchema.default(() => saucenaoSchema.parse({})),
    baidu: baiduReverseSchema.default(() => baiduReverseSchema.parse({})),
  })
  .strict();

const searchDeepseekApiSchema = z
  .object({
    base_url: z.string().url().default("https://api.deepseek.com/v1/tools"),
    need_content: z.boolean().default(false),
    localization: z.string().default(""),
    timeout_ms: z.number().int().positive().default(20000),
  })
  .strict();

const searchDeepseekHarnessSchema = z
  .object({
    base_url: z.string().url().default("https://api.deepseek.com/anthropic/v1"),
    model: z.string().min(1).default("deepseek-flash"),
    max_tokens: z.number().int().positive().default(4096),
    api_version: z.string().min(1).default("2023-06-01"),
    timeout_ms: z.number().int().positive().default(60000),
  })
  .strict();

/**
 * DeepSeek 通用上游（默认关闭）。
 *
 * - raw：调用 Search API，官方分只用于源内排序；
 * - harness：Messages + `deepseek_web_search`，无原始分。
 */
const searchDeepseekSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(["raw", "harness"]).default("raw"),
    limit: z.number().int().positive().max(50).default(10),
    quota: sourceQuotaSchema.optional(),
    api: searchDeepseekApiSchema.default(() => searchDeepseekApiSchema.parse({})),
    harness: searchDeepseekHarnessSchema.default(() => searchDeepseekHarnessSchema.parse({})),
  })
  .strict();

/** 原生商业搜索源（直连，不经过 SearXNG；默认关闭）。 */
const nativeSearchSourceSchema = z
  .object({
    enabled: z.boolean().default(false),
    limit: z.number().int().positive().max(100).default(10),
    timeout_ms: z.number().int().positive().default(15000),
    quota: sourceQuotaSchema.optional(),
  })
  .strict();

/** 知乎开放平台：站内与全网两个可独立调度入口共享组件与计费账户。 */
const searchZhihuSchema = z
  .object({
    timeout_ms: z.number().int().positive().default(15000),
    quota: sourceQuotaSchema.optional(),
    site: z
      .object({
        enabled: z.boolean().default(false),
        limit: z.number().int().positive().max(10).default(10),
      })
      .strict()
      .default(() => ({ enabled: false, limit: 10 })),
    web: z
      .object({
        enabled: z.boolean().default(false),
        limit: z.number().int().positive().max(20).default(20),
      })
      .strict()
      .default(() => ({ enabled: false, limit: 20 })),
  })
  .strict();

export const searchSchema = z
  .object({
    max_results: z.number().int().positive().max(50).default(10),
    // limit 的单一上限：agent 请求超过即按此截断（不报错），末尾附加说明
    max_results_cap: z.number().int().positive().max(1000).default(50),
    // 仅供未声明默认数量的计数型源使用，独立于最终输出上限。
    recall_limit: z.number().int().positive().max(1000).default(10),
    max_result_chars: z.number().int().positive().default(500),
    max_concurrent: z.number().int().positive().max(16).default(2),
    /** 单源并发上限（与请求并发 max_concurrent 分开计数/排队）。 */
    source_max_concurrent: z.number().int().positive().max(32).default(2),
    /** 按源覆盖并发上限；键为源 id（或账户/短名），缺省回退 source_max_concurrent。 */
    source_concurrency: z.record(z.string(), z.number().int().positive().max(32)).default({}),
    /** 请求级统一时间预算（全局排队/源队列/上游/轮换/兜底共享）。 */
    request_timeout_ms: z.number().int().positive().default(60000),
    /** 搜索源实例：按实例 ID 注册，协议差异由对应适配器解释。默认不注册、不探测任何源。 */
    sources: configuredSourcesSchema,
    /** 类别路由策略。 */
    routing: searchRoutingSchema.default(() => searchRoutingSchema.parse({})),
    fanout_default: z.number().int().min(1).max(8).default(1),
    // 类别感知超时（ADR-0008 / ADR-0013）：science 等类别的引擎更慢
    category_timeout_ms: z.record(z.string(), z.number().int().positive()).default({}),
    reverse_image: reverseImageSchema.default(() => reverseImageSchema.parse({})),
    deepseek: searchDeepseekSchema.default(() => searchDeepseekSchema.parse({})),
    exa: nativeSearchSourceSchema.default(() => nativeSearchSourceSchema.parse({})),
    tavily: nativeSearchSourceSchema.default(() => nativeSearchSourceSchema.parse({})),
    firecrawl: nativeSearchSourceSchema.default(() => nativeSearchSourceSchema.parse({})),
    zhihu: searchZhihuSchema.default(() => searchZhihuSchema.parse({})),
  })
  .strict();

const diversitySchema = z
  .object({
    enabled: z.boolean().default(false),
    mmr_lambda: z.number().min(0).max(1).default(0.7),
    max_per_domain: z.number().int().positive().default(3),
  })
  .strict();

const authoritySchema = z
  .object({
    enabled: z.boolean().default(false),
    weight: z.number().nonnegative().default(1.0),
  })
  .strict();

export const rerankSchema = z
  .object({
    enabled: z.boolean().default(true),
    engine_boost: z.record(z.string(), z.number().nonnegative()).default({}),
    diversity: diversitySchema.default(() => diversitySchema.parse({})),
    authority: authoritySchema.default(() => authoritySchema.parse({})),
  })
  .strict();

export const adFilterSchema = z
  .object({
    enabled: z.boolean().default(true),
    level: z.enum(["off", "ads", "ads+tracking", "full"]).default("ads"),
    extra_domains: z.array(z.string()).default([]),
    hosts_file: z.string().default("data/adblock/hosts"),
    allowlist: z.array(z.string()).default([]),
    auto_update: z.boolean().default(true),
    auto_update_interval_ms: z.number().int().positive().default(86400000),
  })
  .strict();

/** 原生抓取源（直连官方接口，默认关闭；凭据复用 secrets.search.<厂商>.api_key）。 */
const nativeFetchSourceSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().positive().default(5000),
    quota: sourceQuotaSchema.optional(),
  })
  .strict();

export const fetchSchema = z
  .object({
    /** 抓取源分布：0 随机，1 严格轮询，2 顺序打满。 */
    distribution: distributionSchema,
    timeout_ms: z.number().int().positive().default(15000),
    max_bytes: z.number().int().positive().default(5242880),
    user_agent: z.string().default(""),
    block_private_ips: z.boolean().default(true),
    private_ip_exempt_cidrs: z
      .array(z.string())
      .default(["198.18.0.0/15", "fdfe:dcba:9876::/64"]),
    structural: z.enum(["clean", "full"]).default("clean"),
    max_output_chars: z.number().int().positive().default(20000),
    cache_ttl_ms: z.number().int().positive().default(600000),
    cache_max_entries: z.number().int().positive().default(200),
    // 非文本产物（PDF/图片/二进制）落盘：见 gateway.yaml.example
    max_download_bytes: z.number().int().positive().default(1073741824),
    download_dir: z.string().default("data/downloads"),
    download_ttl_ms: z.number().int().positive().default(604800000),
    download_max_total_bytes: z.number().int().positive().default(4294967296),
    files_route: z.boolean().default(true),
    tavily: nativeFetchSourceSchema.default(() => nativeFetchSourceSchema.parse({})),
    firecrawl: nativeFetchSourceSchema.default(() => nativeFetchSourceSchema.parse({})),
  })
  .strict();

/** 第三方插件持久缓存库的全局配额；数据库固定为 data/plugin-cache.sqlite。 */
export const pluginCacheSchema = z
  .object({
    enabled: z.boolean().default(true),
    max_bytes: z.int().positive().default(67108864),
    max_entries: z.int().positive().default(10000),
  })
  .strict();

/** 第三方插件向量索引的独立总开关；数据库固定为 data/plugin-index.sqlite。 */
export const pluginIndexSchema = z
  .object({
    enabled: z.boolean().default(false),
  })
  .strict();

const screenshotSchema = z
  .object({
    enabled: z.boolean().default(true),
    max_size: z.number().int().positive().default(512),
    image_type: z.enum(["jpeg", "png"]).default("jpeg"),
  })
  .strict();

export const browserSchema = z
  .object({
    enabled: z.boolean().default(true),
    headless: z.boolean().default(true),
    pool_size: z.number().int().positive().max(4).default(1),
    idle_ttl_ms: z.number().int().positive().default(360000),
    timeout_ms: z.number().int().positive().default(30000),
    max_concurrent: z.number().int().positive().max(8).default(2),
    engine: z.enum(["chromium", "camoufox"]).default("chromium"),
    proxy_server: z.string().default(""),
    proxy_username: z.string().default(""),
    wait_for_selector: z.string().default(""),
    screenshot: screenshotSchema.default(() => screenshotSchema.parse({})),
  })
  .strict();

export const embeddingSchema = z
  .object({
    enabled: z.boolean().default(false),
    discovery: z.boolean().optional(),
    provider: z.enum(["openai", "ollama"]).default("openai"),
    base_url: z.string().default("http://127.0.0.1:11434/v1"),
    model: z.string().default(""),
    dim: z.number().int().nonnegative().default(0),
    timeout_ms: z.number().int().positive().default(5000),
    batch_size: z.number().int().positive().default(32),
    concurrency: z.number().int().positive().max(8).default(4),
    max_input_chars: z.number().int().positive().default(2000),
    query_prefix: z.string().default(""),
    passage_prefix: z.string().default(""),
  })
  .strict();

/**
 * 第三方扩展的网关配置（routing/quota 按完整 engineId 索引；config/storage_account 按 manifest id 索引）。
 *
 * config 段由插件 manifest 的 config_schema 校验，网关这里只要求它是对象；
 * storage_account 用于插件缓存、向量索引与文件授权的账户作用域隔离，不进入 config/secret/routing/quota。
 */
const extensionRoutingSchema = z
  .object({
    category: z.string().optional(),
    hot_category: z.string().optional(),
  })
  .strict();

export const mcpSourcesSchema = z
  .array(sourceIdSchema, "mcp_sources 必须是源 ID 字符串数组")
  .refine((items) => new Set(items).size === items.length, "mcp_sources 不能包含重复项");

/** 用户对适配器私有 MCP 来源的传输覆盖：只为声明的来源完整替换 transport。 */
const extensionBindingsSchema = z.preprocess(
  (raw, ctx) => {
    validateRecordKeys(raw, ctx, sourceIdSchema, "extensions.bindings");
    return raw;
  },
  z.record(
    z.string(),
    z
      .object({
        transport: mcpTransportSchema,
      })
      .strict(),
  ),
);

const extensionSchema = z
  .object({
    routing: extensionRoutingSchema.default(() => extensionRoutingSchema.parse({})),
    /** 第三方搜索扩展逐源配额，键为完整 engineId（与 routing 同惯例）。 */
    quota: sourceQuotaSchema.optional(),
    config: z.record(z.string(), z.unknown()).default(() => ({})),
    storage_account: storageAccountSchema.optional(),
    mcp_sources: mcpSourcesSchema.optional(),
    bindings: extensionBindingsSchema.optional(),
  })
  .strict();

export const extensionsSchema = z
  .record(z.string(), extensionSchema)
  .superRefine((entries, ctx) => {
    for (const [key, entry] of Object.entries(entries)) {
      if (entry.storage_account === undefined || EXTENSION_ID_RE.test(key)) continue;
      ctx.addIssue({
        code: "custom",
        path: [key, "storage_account"],
        message:
          "storage_account 只能写在 extensions.<manifest id> 项上，不能放在 engineId 项上",
      });
    }
  })
  .default({});

export const settingsSchema = z
  .object({
    gateway: gatewaySchema.default(() => gatewaySchema.parse({})),
    logging: loggingSchema.default(() => loggingSchema.parse({})),
    flaresolverr: flaresolverrSchema.default(() => flaresolverrSchema.parse({})),
    source_state: sourceStateSchema.default(() => sourceStateSchema.parse({})),
    search: searchSchema.default(() => searchSchema.parse({})),
    rerank: rerankSchema.default(() => rerankSchema.parse({})),
    ad_filter: adFilterSchema.default(() => adFilterSchema.parse({})),
    fetch: fetchSchema.default(() => fetchSchema.parse({})),
    browser: browserSchema.default(() => browserSchema.parse({})),
    embedding: embeddingSchema.default(() => embeddingSchema.parse({})),
    plugin_cache: pluginCacheSchema.default(() => pluginCacheSchema.parse({})),
    plugin_index: pluginIndexSchema.default(() => pluginIndexSchema.parse({})),
    extensions: extensionsSchema,
  })
  .strict()
  .superRefine((settings, ctx) => {
    // 搜索与抓取同厂商共享预算：limit/period 单边配置生效，两边冲突明确拒绝；retry_interval 可独立。
    for (const vendor of ["tavily", "firecrawl"] as const) {
      for (const field of ["limit", "period"] as const) {
        const searchValue = settings.search[vendor].quota?.[field];
        const fetchValue = settings.fetch[vendor].quota?.[field];
        if ([searchValue, fetchValue].includes(undefined) || searchValue === fetchValue) continue;
        ctx.addIssue({
          code: "custom",
          path: ["fetch", vendor, "quota", field],
          message: `fetch.${vendor}.quota.${field}=${fetchValue} 与 search.${vendor}.quota.${field}=${searchValue} 冲突：搜索与抓取共用同厂商预算，limit/period 只能两边一致或仅在一侧配置；retry_interval 可独立配置`,
        });
      }
    }
  });
