import { statSync } from "node:fs";
import { z } from "zod";

/**
 * 密钥 schema（secrets.yaml）。
 *
 * 只放敏感值，结构与 gateway.yaml 的对应路径一致；加载后是**独立对象**，
 * 不合并进 Settings，由根节点只传给真正需要它的组件。
 *
 * 环境变量优先级最高（见 applySecretEnv）。空环境变量视为未设置。
 */

const gatewaySecretsSchema = z
  .object({
    token: z.string().default(""),
  })
  .strict();

const embeddingSecretsSchema = z
  .object({
    api_key: z.string().default(""),
  })
  .strict();

const saucenaoSecretsSchema = z
  .object({
    api_key: z.string().default(""),
  })
  .strict();

const reverseImageSecretsSchema = z
  .object({
    saucenao: saucenaoSecretsSchema.default(() => saucenaoSecretsSchema.parse({})),
  })
  .strict();

const apiKeySecretsSchema = (): z.ZodObject<{ api_key: z.ZodDefault<z.ZodString> }> =>
  z
    .object({
      api_key: z.string().default(""),
    })
    .strict();

const deepseekSecretsSchema = apiKeySecretsSchema();
const exaSecretsSchema = apiKeySecretsSchema();
const tavilySecretsSchema = apiKeySecretsSchema();
const firecrawlSecretsSchema = apiKeySecretsSchema();
const zhihuSecretsSchema = apiKeySecretsSchema();

const searchSecretsSchema = z
  .object({
    reverse_image: reverseImageSecretsSchema.default(() => reverseImageSecretsSchema.parse({})),
    deepseek: deepseekSecretsSchema.default(() => deepseekSecretsSchema.parse({})),
    exa: exaSecretsSchema.default(() => exaSecretsSchema.parse({})),
    tavily: tavilySecretsSchema.default(() => tavilySecretsSchema.parse({})),
    firecrawl: firecrawlSecretsSchema.default(() => firecrawlSecretsSchema.parse({})),
    zhihu: zhihuSecretsSchema.default(() => zhihuSecretsSchema.parse({})),
  })
  .strict();

const browserSecretsSchema = z
  .object({
    proxy_password: z.string().default(""),
  })
  .strict();

/**
 * 第三方扩展密钥：`extensions.<manifest id>.<secretName>`。
 *
 * 值同样支持 `env:NAME`，由 `resolveSecretTree` 统一解析。
 */
const extensionSecretsSchema = z.record(z.string(), z.record(z.string(), z.string())).default({});

export const secretsSchema = z
  .object({
    gateway: gatewaySecretsSchema.default(() => gatewaySecretsSchema.parse({})),
    embedding: embeddingSecretsSchema.default(() => embeddingSecretsSchema.parse({})),
    search: searchSecretsSchema.default(() => searchSecretsSchema.parse({})),
    browser: browserSecretsSchema.default(() => browserSecretsSchema.parse({})),
    extensions: extensionSecretsSchema,
  })
  .strict();

export type Secrets = z.infer<typeof secretsSchema>;

/** 全空密钥：secrets.yaml 缺失时的默认值。 */
export function defaultSecrets(): Secrets {
  return secretsSchema.parse({});
}

/** 环境变量 → 密钥路径映射（顺序即覆盖顺序）。 */
const SECRET_ENV: Array<[string, (s: Secrets, v: string) => void]> = [
  ["GATEWAY_TOKEN", (s, v) => void (s.gateway.token = v)],
  ["EMBEDDING_API_KEY", (s, v) => void (s.embedding.api_key = v)],
  ["SAUCENAO_API_KEY", (s, v) => void (s.search.reverse_image.saucenao.api_key = v)],
  ["DEEPSEEK_API_KEY", (s, v) => void (s.search.deepseek.api_key = v)],
  ["EXA_API_KEY", (s, v) => void (s.search.exa.api_key = v)],
  ["TAVILY_API_KEY", (s, v) => void (s.search.tavily.api_key = v)],
  ["FIRECRAWL_API_KEY", (s, v) => void (s.search.firecrawl.api_key = v)],
  ["ZHIHU_ACCESS_SECRET", (s, v) => void (s.search.zhihu.api_key = v)],
  ["BROWSER_PROXY_PASSWORD", (s, v) => void (s.browser.proxy_password = v)],
];

/** 派生服务不应继承网关内置密钥；环境变量名在 Windows 上不区分大小写。 */
export function stripGatewaySecrets(env: NodeJS.ProcessEnv): void {
  const keys = new Set(SECRET_ENV.map(([name]) => name));
  keys.add("YOUCOM_API_KEY");
  for (const name of Object.keys(env)) {
    if (keys.has(name.toUpperCase())) delete env[name];
  }
}

const SECRET_ENV_BY_PATH = new Map<string, string>([
  ["gateway.token", "GATEWAY_TOKEN"],
  ["embedding.api_key", "EMBEDDING_API_KEY"],
  ["search.reverse_image.saucenao.api_key", "SAUCENAO_API_KEY"],
  ["search.deepseek.api_key", "DEEPSEEK_API_KEY"],
  ["search.exa.api_key", "EXA_API_KEY"],
  ["search.tavily.api_key", "TAVILY_API_KEY"],
  ["search.firecrawl.api_key", "FIRECRAWL_API_KEY"],
  ["search.zhihu.api_key", "ZHIHU_ACCESS_SECRET"],
  ["browser.proxy_password", "BROWSER_PROXY_PASSWORD"],
]);

/** 内置密钥路径 → 环境变量名；供 CLI 在未落盘密钥时判断依赖是否满足。 */
export function secretEnvNameForPath(path: readonly string[]): string | undefined {
  return SECRET_ENV_BY_PATH.get(path.join("."));
}

/** 用非空环境变量覆盖密钥（空值保持 secrets.yaml / 默认值）。 */
export function applySecretEnv(secrets: Secrets, env: NodeJS.ProcessEnv = process.env): Secrets {
  for (const [name, assign] of SECRET_ENV) {
    const value = env[name];
    if (value !== undefined && value.length > 0) assign(secrets, value);
  }
  return secrets;
}

/** secrets.yaml 权限检查：对 group/other 可读时返回警告文案。 */
export function secretsPermissionWarning(path: string): string | undefined {
  try {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return `secrets.yaml 权限过宽（${mode.toString(8)}），建议执行 chmod 600 ${path}`;
    }
  } catch {
    /* 文件不存在/不可 stat：由加载流程决定是否报错 */
  }
  return undefined;
}
