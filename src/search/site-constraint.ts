import type { CleanedResult } from "./clean.js";

/** 请求 query 中可识别的 `site:` 主机名约束。 */
export interface SiteConstraint {
  domains: string[];
  /** 形如 site:... 但主机语法无法识别的原始 token（原样用于显式提示）。 */
  invalidTokens: string[];
}

export interface SiteConstraintFilterResult {
  results: CleanedResult[];
  filteredCount: number;
}

const SITE_PREFIX = "site:";
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const BRACKETED_HOST_PATTERN = /^\[[^\]]+\]$/;
const FORBIDDEN_DOMAIN_CHARS = /[/\\@*?#]/;

function validLabels(host: string): boolean {
  if (IPV4_PATTERN.test(host)) return true;
  return host.split(".").every((label) => LABEL_PATTERN.test(label));
}

function hasPortSyntax(raw: string): boolean {
  if (!raw.includes(":")) return false;
  // 只允许方括号 IPv6 自带冒号；裸域名后的 :port / 尾部空端口都不是域名字法。
  return !BRACKETED_HOST_PATTERN.test(raw);
}

function allowedDomainChars(raw: string): boolean {
  if (raw.length === 0 || hasPortSyntax(raw)) return false;
  return !FORBIDDEN_DOMAIN_CHARS.test(raw) && !raw.includes("://");
}

function hasUnsupportedUrlPart(parsed: URL): boolean {
  if (parsed.username || parsed.password || parsed.port) return true;
  return parsed.pathname !== "/" || Boolean(parsed.search) || Boolean(parsed.hash);
}

function normalizedSiteHost(parsed: URL): string | undefined {
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return undefined;
  if (host.startsWith("[")) return host;
  return validLabels(host) ? host : undefined;
}

/** 只接受裸主机名（可带尾点）；协议、路径、通配符、凭据、端口等显式判为无法识别。 */
function parseSiteDomain(raw: string): string | undefined {
  if (!allowedDomainChars(raw)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(`http://${raw}`);
  } catch {
    return undefined;
  }
  if (hasUnsupportedUrlPart(parsed)) return undefined;
  return normalizedSiteHost(parsed);
}

/** 从 query 空白分词中提取 `site:` 约束；多个可识别域名按任一匹配。 */
export function parseSiteConstraint(query: string): SiteConstraint {
  const domains: string[] = [];
  const invalidTokens: string[] = [];
  for (const token of query.split(/\s+/)) {
    if (!token || token.slice(0, SITE_PREFIX.length).toLowerCase() !== SITE_PREFIX) continue;
    const raw = token.slice(SITE_PREFIX.length);
    const domain = parseSiteDomain(raw);
    if (domain === undefined) {
      invalidTokens.push(token);
      continue;
    }
    if (!domains.includes(domain)) domains.push(domain);
  }
  return { domains, invalidTokens };
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

function hostMatchesDomain(host: string, domain: string): boolean {
  const normalizedHost = normalizeHost(host);
  const normalizedDomain = normalizeHost(domain);
  if (!normalizedHost || !normalizedDomain) return false;
  return (
    normalizedHost === normalizedDomain ||
    normalizedHost.endsWith(`.${normalizedDomain}`)
  );
}

/** 仅按实际 HTTP(S) URL 主机名校验；子域名计入，形似域名或其它对象不算。 */
export function urlMatchesDomain(url: string | undefined, domain: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return hostMatchesDomain(parsed.hostname, domain);
  } catch {
    return false;
  }
}

/** 无有效域名时不改动候选；有约束时过滤站外/无 URL 候选。 */
export function filterBySiteConstraint(
  results: readonly CleanedResult[],
  constraint: SiteConstraint,
): SiteConstraintFilterResult {
  if (constraint.domains.length === 0) return { results: [...results], filteredCount: 0 };
  const kept = results.filter((item) =>
    constraint.domains.some((domain) => urlMatchesDomain(item.url, domain)),
  );
  return { results: kept, filteredCount: results.length - kept.length };
}
