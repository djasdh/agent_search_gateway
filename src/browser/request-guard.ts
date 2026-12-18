import type { BrowserContext, CDPSession, Page, Request, Route } from "playwright";
import type { Logger } from "../logger.js";
import { isPrivateHost } from "../fetch/ssrf.js";
import type { SsrfSettings } from "../settings/index.js";

/** 请求被浏览器安全守卫拦截的原因。 */
export type UrlBlockReason = "invalid_url" | "private_ip";

const SSRF_CACHE_TTL_MS = 60_000;
const SSRF_CACHE_MAX = 500;

/** 日志只允许输出 origin，避免暴露路径、查询串或 URL 用户凭据。 */
export function safeOrigin(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin && origin !== "null" ? origin : "非法 URL";
  } catch {
    return "非法 URL";
  }
}

interface PausedRequestEvent {
  requestId: string;
  request: { url: string };
  resourceType?: string;
}

/**
 * 浏览器请求守卫。
 *
 * Playwright 官方文档明确说明：route handler 对一次请求及其重定向只会调用一次，
 * 浏览器自行跟随后续跳转。因此 context.route 仅作为首跳与弹窗兜底，真正的逐跳
 * 校验通过 CDP Fetch 域在每个 page 上完成（重定向每一跳都会再次触发 requestPaused）。
 */
export class BrowserRequestGuard {
  /** hostname → 私网判定缓存（避免每个子资源请求都做 DNS 查询） */
  private ssrfCache = new Map<string, { blocked: boolean; at: number }>();
  /** 每个 page 的守卫安装 Promise，避免并发重复挂 CDP 会话 */
  private pageGuards = new WeakMap<Page, Promise<void>>();
  /** 最近一次被拦截的文档导航原因，用于向渲染结果映射稳定错误码 */
  private blockedReasons = new WeakMap<Page, UrlBlockReason>();

  constructor(
    private ssrf: SsrfSettings,
    private logger: Logger,
  ) {}

  /** 安装上下文级兜底路由与页面守卫监听；仅隔离渲染额外禁用 WebSocket。 */
  async setupContext(
    context: BrowserContext,
    options: { blockWebSockets?: boolean } = {},
  ): Promise<void> {
    if (typeof context.route === "function") {
      await context.route("**/*", (route) => this.handleRoute(context, route));
    }
    if (options.blockWebSockets && typeof context.routeWebSocket === "function") {
      await context.routeWebSocket("**/*", async (ws) => {
        await ws.close({ code: 1008, reason: "blocked by security policy" }).catch(() => {});
      });
    }
    if (typeof context.on === "function") {
      context.on("page", (page) => {
        void this.guardPage(context, page).catch(() => {});
      });
    }
  }

  /** 为 page 安装 CDP Fetch 拦截；同一 page 复用已有安装结果。 */
  guardPage(context: BrowserContext, page: Page): Promise<void> {
    if (typeof context.newCDPSession !== "function") return Promise.resolve();
    const existing = this.pageGuards.get(page);
    if (existing) return existing;
    const pending = this.attachPage(context, page);
    this.pageGuards.set(page, pending);
    void pending.catch(() => {
      if (this.pageGuards.get(page) === pending) this.pageGuards.delete(page);
    });
    return pending;
  }

  blockedReason(page: Page): UrlBlockReason | undefined {
    return this.blockedReasons.get(page);
  }

  clearBlockedReason(page: Page): void {
    this.blockedReasons.delete(page);
  }

  private async attachPage(context: BrowserContext, page: Page): Promise<void> {
    const session = await context.newCDPSession(page);
    session.on("Fetch.requestPaused", (event) => {
      void this.handlePaused(session, page, event);
    });
    await session.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });
  }

  private async handlePaused(
    session: CDPSession,
    page: Page,
    event: PausedRequestEvent,
  ): Promise<void> {
    const reason = await this.checkUrl(event.request.url);
    if (reason) {
      this.noteBlocked(page, reason, event.request.url, event.resourceType);
      await this.failRequest(session, event.requestId);
      return;
    }
    await session.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
  }

  private async failRequest(session: CDPSession, requestId: string): Promise<void> {
    await session
      .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
      .catch(() => {});
  }

  private async handleRoute(context: BrowserContext, route: Route): Promise<void> {
    const request = route.request();
    const page = this.pageOfRequest(request);
    try {
      // 弹窗首个请求可能早于 page 事件安装 CDP 守卫：先装好再放行，后续重定向才逐跳可拦。
      if (page) await this.guardPage(context, page);
      const reason = await this.checkUrl(request.url());
      if (reason) {
        if (page) this.noteBlocked(page, reason, request.url(), request.resourceType());
        await route.abort("blockedbyclient").catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    } catch {
      await route.abort("blockedbyclient").catch(() => {});
    }
  }

  private pageOfRequest(request: Request): Page | null {
    try {
      return request.frame().page();
    } catch {
      return null;
    }
  }

  private noteBlocked(
    page: Page,
    reason: UrlBlockReason,
    url: string,
    resourceType: string | undefined,
  ): void {
    if (reason === "private_ip") {
      this.logger.debug(`SSRF guard: 拦截内网请求 ${safeOrigin(url)}`);
    }
    const isDocument = (resourceType ?? "").toLowerCase() === "document";
    if (isDocument) this.blockedReasons.set(page, reason);
  }

  private async checkUrl(url: string): Promise<UrlBlockReason | null> {
    const target = this.parseAllowedTarget(url);
    if (!target) return "invalid_url";
    if (!this.ssrf.block_private_ips) return null;
    return (await this.isBlockedHost(target.hostname)) ? "private_ip" : null;
  }

  private parseAllowedTarget(url: string): { hostname: string } | null {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.username !== "" || parsed.password !== "") return null;
      return { hostname: parsed.hostname };
    } catch {
      return null;
    }
  }

  private async isBlockedHost(host: string): Promise<boolean> {
    const cached = this.ssrfCache.get(host);
    if (cached && Date.now() - cached.at < SSRF_CACHE_TTL_MS) {
      return cached.blocked;
    }
    let blocked = false;
    try {
      blocked = await isPrivateHost(host, {
        exemptCidrs: this.ssrf.private_ip_exempt_cidrs,
      });
    } catch {
      blocked = false;
    }
    this.ssrfCache.set(host, { blocked, at: Date.now() });
    if (this.ssrfCache.size > SSRF_CACHE_MAX) this.ssrfCache.clear();
    return blocked;
  }
}
