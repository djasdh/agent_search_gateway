import { lookup } from "node:dns/promises";

const PRIVATE_CIDRS = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "0.0.0.0/8",
  "100.64.0.0/10",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

/**
 * 默认豁免段：Clash/类似代理的 fake-ip 区间，连接后由 TUN 转发到真实出站，不触达内网。
 * 注意：命中豁免段的**主机名**不提供域名维度保证——在 fake-ip 环境里所有域名
 * （含 127.0.0.1.nip.io 这类编码 IP 的域名）都会解析到同一区间，因此主机名侧
 * 的内嵌 IPv4 / 回环域名检测在 DNS 之前独立执行，不依赖这里的解析结果。
 */
export const DEFAULT_EXEMPT_CIDRS = [
  "198.18.0.0/15",
  "fdfe:dcba:9876::/64",
];

/**
 * 归一化 hostname：URL.hostname 对 IPv6 字面量会**保留方括号**
 * （new URL("http://[::1]/").hostname === "[::1]"），带括号的主机名
 * DNS 解析必然失败，会让"解析失败按非私有"的兜底放行。统一剥离，
 * 顺带去掉 FQDN 尾点并转小写。
 */
export function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

function hexPairToDotted(hiHex: string, loHex: string): string {
  const hi = parseInt(hiHex, 16);
  const lo = parseInt(loHex, 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * 把 IPv4-mapped IPv6 归一化为点分 IPv4：::ffff:127.0.0.1 / ::ffff:7f00:1 /
 * 0:0:0:0:0:ffff:7f00:1。否则这类地址既不匹配任何 IPv4 段（含点段过不了
 * hex 校验），也不匹配 ::1，会被判为非私有。
 */
export function unwrapV4Mapped(ip: string): string {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (hex) return hexPairToDotted(hex[1], hex[2]);
  // 全写形式：0:0:0:0:0:ffff:aabb:ccdd（URL 通常会压缩成 ::ffff:xxxx:xxxx，但别依赖）
  const full = /^(?:0{1,4}:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (full) return hexPairToDotted(full[1], full[2]);
  return ip;
}

function parseIpv4(ip: string): bigint | null {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return null;
  return (
    (BigInt(parts[0]) << 24n) |
    (BigInt(parts[1]) << 16n) |
    (BigInt(parts[2]) << 8n) |
    BigInt(parts[3])
  );
}

function groupsToBigInt(groups: string[]): bigint | null {
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

function parseIpv6(ip: string): bigint | null {
  const addr = ip.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const groups = addr.split("::");
  const left = groups[0] ? groups[0].split(":") : [];
  const right = groups.length > 1 && groups[1] ? groups[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const full = [...left, ...Array(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  return groupsToBigInt(full);
}

function ipToBigInt(ip: string): bigint | null {
  // 支持 IPv4 和 IPv6
  if (ip.includes(".") && !ip.includes(":")) return parseIpv4(ip);
  if (ip.includes(":")) return parseIpv6(ip);
  return null;
}

function parseCidrBits(bitsStr: string): number | null {
  const bits = Number(bitsStr);
  if (Number.isNaN(bits) || bits < 0 || bits > 128) return null;
  return bits;
}

function isV4Address(ip: string): boolean {
  return ip.includes(".") && !ip.includes(":");
}

function cidrMask(bits: number, maxBits: number, netIsV4: boolean): bigint {
  if (bits === 0) return 0n;
  const fullMask = BigInt(netIsV4 ? "0xffffffff" : "0xffffffffffffffffffffffffffffffff");
  return (BigInt("0xffffffffffffffffffffffffffffffff") << BigInt(maxBits - bits)) & fullMask;
}

function ipInCidr(ip: string, cidr: string): boolean {
  const [net, bitsStr] = cidr.split("/");
  const bits = parseCidrBits(bitsStr);
  if (bits === null) return false;
  const addr = ipToBigInt(ip);
  const netAddr = ipToBigInt(net);
  if (addr === null || netAddr === null) return false;

  // 地址族一致性：IPv6 地址只跟 IPv6 网段比，IPv4 同理。
  // 否则 128 位 IPv6 数值与 32 位 IPv4 mask 跨族位运算会误命中
  // （实测公网 240d:c010::… 会撞上 0.0.0.0/8）。
  const ipIsV4 = isV4Address(ip);
  const netIsV4 = isV4Address(net);
  if (ipIsV4 !== netIsV4) return false;

  const maxBits = netIsV4 ? 32 : 128;
  if (bits > maxBits) return false;

  const mask = cidrMask(bits, maxBits, netIsV4);
  return (addr & mask) === (netAddr & mask);
}

export function isPrivateIp(ip: string, exemptCidrs: string[] = []): boolean {
  const normalized = unwrapV4Mapped(ip.replace(/^\[|\]$/g, "").split("%")[0]);
  if (normalized === "::1") return true;
  // 命中豁免段视为非私有（如 Clash fake-ip）
  if (exemptCidrs.some((cidr) => ipInCidr(normalized, cidr))) return false;
  return PRIVATE_CIDRS.some((cidr) => ipInCidr(normalized, cidr));
}

/** IPv4 / IPv6 字面量判定（不含域名）。 */
function isIpLiteral(host: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  return host.includes(":") && /^[0-9a-f:.]+$/.test(host);
}

/** 已知回环 / 通配解析到 127.0.0.1 的域名后缀（含其子域）。 */
const LOOPBACK_DOMAIN_SUFFIXES = ["localtest.me", "lvh.me", "vcap.me", "local.gd"];

function isLoopbackDomain(host: string): boolean {
  return LOOPBACK_DOMAIN_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * 提取域名中内嵌的 IPv4 候选：点分（127.0.0.1.nip.io）或连字符
 * （127-0-0-1.nip.io）。只接受**连续 4 段**十进制且每段 0-255，
 * 避免把 1.2.3.4.5 这类长串误当 IP。
 */
function embeddedIpv4Candidates(host: string): string[] {
  const candidates: string[] = [];
  let run: number[] = [];
  const flushRun = () => {
    if (run.length === 4) candidates.push(run.join("."));
    run = [];
  };
  for (const token of host.split(/[.-]/)) {
    if (/^\d{1,3}$/.test(token)) {
      const n = Number(token);
      if (n <= 255) {
        run.push(n);
        continue;
      }
      flushRun();
      continue;
    }
    flushRun();
  }
  flushRun();
  return candidates;
}

function isLocalhostName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost");
}

function hasPrivateEmbeddedIpv4(host: string, exemptCidrs: string[]): boolean {
  return embeddedIpv4Candidates(host).some((ip) => isPrivateIp(ip, exemptCidrs));
}

async function resolvesToPrivateIp(host: string, exemptCidrs: string[]): Promise<boolean> {
  try {
    const records = await lookup(host, { all: true });
    return records.some((r) => isPrivateIp(r.address, exemptCidrs));
  } catch {
    // 解析失败仍放行：纯域名在请求阶段同样会解析失败，不构成 SSRF 通道；
    // 真正的绕过入口（IP 字面量）已在上方直接判定。
    return false;
  }
}

/** 解析 hostname 的所有 A/AAAA 记录，任一为私网 IP 即视为私有（SSRF 防护）。 */
export async function isPrivateHost(
  hostname: string,
  opts: { exemptCidrs?: string[] } = {},
): Promise<boolean> {
  const exemptCidrs = opts.exemptCidrs ?? DEFAULT_EXEMPT_CIDRS;
  // URL.hostname 对 IPv6 字面量保留方括号（"[::1]"），先归一化再判断/解析
  const host = normalizeHostname(hostname);
  if (isLocalhostName(host)) return true;
  // IP 字面量直接判定，不走 DNS：否则带括号/带点段的形式会让 lookup 抛错，
  // 落进下面的 catch 被当成"非私有"放行
  if (isIpLiteral(host)) return isPrivateIp(host, exemptCidrs);
  // 已知回环域名（localtest.me 等）直接判私有，避免依赖 DNS 结果
  if (isLoopbackDomain(host)) return true;
  // 主机名侧的内嵌 IPv4 检测：Clash fake-ip 下所有域名（含 127.0.0.1.nip.io）
  // 都解析到豁免段，只看 DNS 结果等于放行，因此先按字面编码判一次
  if (hasPrivateEmbeddedIpv4(host, exemptCidrs)) return true;
  return resolvesToPrivateIp(host, exemptCidrs);
}

export interface UrlCheckResult {
  ok: boolean;
  /** 拒绝原因：invalid_url | protocol | private_ip */
  reason?: "invalid_url" | "protocol" | "private_ip";
}

/**
 * 校验一个 http(s) URL 是否允许访问（协议 + 非内网）。
 * 供浏览器渲染 / FlareSolverr 等「独立解析并访问」的链路使用，
 * 与 directFetch 的 checkUrlAllowed 语义一致。
 * enabled=false 时仅做协议检查（对应配置 fetch.block_private_ips=false）。
 */
export async function assertPublicHttpUrl(
  urlStr: string,
  opts: { exemptCidrs: string[]; enabled: boolean },
): Promise<UrlCheckResult> {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "protocol" };
  }
  if (!opts.enabled) return { ok: true };
  let privateHost = false;
  try {
    privateHost = await isPrivateHost(url.hostname, { exemptCidrs: opts.exemptCidrs });
  } catch {
    /* 解析失败按非私有处理 */
  }
  if (privateHost) {
    return { ok: false, reason: "private_ip" };
  }
  return { ok: true };
}
