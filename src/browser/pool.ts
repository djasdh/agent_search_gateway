import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { Logger } from "../logger.js";
import { isPrivateHost } from "../fetch/ssrf.js";
import { mcpSessionContext } from "../utils/session-context.js";
import type { BrowserSettings, SsrfSettings } from "../settings/index.js";

/** 浏览器池所需设置切片 + 代理密码（来自 secrets）。 */
export interface BrowserPoolSettings {
  browser: BrowserSettings;
  ssrf: SsrfSettings;
  proxy_password: string;
}export class BrowserPoolError extends Error {}

export interface BrowserSession {
  page: Page;
  lastActiveAt: number;
}

/** 无 sessionId（fetch 渲染路径）使用的共享 context 键 */
const SHARED_KEY = "__shared__";

interface SessionState {
  context: BrowserContext;
  page: Page | null;
  lastActiveAt: number;
}

/** 简单信号量 */
class Semaphore {
  private queue: Array<() => void> = [];
  private active = 0;
  constructor(private max: number) {}
  async acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return this.release;
    }
    await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    return this.release;
  }
  private release = (): void => {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  };
}

/**
 * playwright 浏览器实例池。
 * - 懒加载：首次调用才启动 Chromium
 * - TTL：空闲 idle_ttl_ms 无操作自动关闭（省内存）
 * - pool_size 限制同时启动的浏览器数
 * - engine: camoufox 预留（当前仅 chromium，camoufox 需后续接入）
 */
export class BrowserPool {
  private browsers: Browser[] = [];
  /** 共享 context（无 sessionId 的工具场景） */
  private shared: SessionState | null = null;
  /** 通用抓取渲染专用 context/page，独立于工具会话与 shared */
  private render: SessionState | null = null;
  /** per-session context：browser_* 工具按 MCP sessionId 隔离 */
  private sessions = new Map<string, SessionState>();
  /** 同一状态键的获取串行化，避免并发重复创建 context */
  private keyLocks = new Map<string, Promise<unknown>>();
  private lastActiveAt = 0;
  private ttlTimer: ReturnType<typeof setTimeout> | null = null;
  private sem: Semaphore;
  private closed = false;
  /** 每次 closeAll 递增；launch 前后不一致说明期间发生过关闭 */
  private generation = 0;
  /** hostname → 私网判定缓存（避免每个子资源请求都做 DNS 查询） */
  private ssrfCache = new Map<string, { blocked: boolean; at: number }>();
  private static readonly SSRF_CACHE_TTL_MS = 60_000;
  private static readonly SSRF_CACHE_MAX = 500;

  constructor(
    private deps: BrowserPoolSettings,
    private logger: Logger,
  ) {
    this.sem = new Semaphore(deps.browser.max_concurrent);
  }

  /**
   * route 级 SSRF 防护：拦截页面内所有请求（导航重定向/子资源），
   * 非 http(s) 或解析为内网 IP 的一律 abort。
   */
  private async setupSsrfGuard(ctx: BrowserContext): Promise<void> {
    if (!this.deps.ssrf.block_private_ips) return;
    await ctx.route("**/*", async (route) => {
      const url = route.request().url();
      if (!/^https?:/i.test(url)) {
        await route.abort().catch(() => {});
        return;
      }
      let host: string;
      try {
        host = new URL(url).hostname;
      } catch {
        await route.abort().catch(() => {});
        return;
      }
      const cached = this.ssrfCache.get(host);
      let blocked: boolean;
      if (cached && Date.now() - cached.at < BrowserPool.SSRF_CACHE_TTL_MS) {
        blocked = cached.blocked;
      } else {
        try {
          blocked = await isPrivateHost(host, {
            exemptCidrs: this.deps.ssrf.private_ip_exempt_cidrs,
          });
        } catch {
          blocked = false;
        }
        this.ssrfCache.set(host, { blocked, at: Date.now() });
        if (this.ssrfCache.size > BrowserPool.SSRF_CACHE_MAX) this.ssrfCache.clear();
      }
      if (blocked) {
        this.logger.debug(`SSRF guard: 拦截内网请求 ${url}`);
        await route.abort("blockedbyclient").catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });
  }

  get enabled(): boolean {
    return this.deps.browser.enabled;
  }

  private launchOptions(): Parameters<typeof chromium.launch>[0] {
    const opts: Parameters<typeof chromium.launch>[0] = {
      headless: this.deps.browser.headless,
      args: [
        "--no-zygote",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--mute-audio",
      ],
    };
    if (this.deps.browser.proxy_server) {
      opts.proxy = {
        server: this.deps.browser.proxy_server,
        username: this.deps.browser.proxy_username || undefined,
        password: this.deps.proxy_password || undefined,
      };
    }
    return opts;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.closed) throw new BrowserPoolError("浏览器池已关闭");
    if (this.browsers.length > 0) return this.browsers[0];
    if (this.deps.browser.engine === "camoufox") {
      throw new BrowserPoolError("camoufox 引擎尚未接入（预留）。当前请使用 chromium。");
    }
    this.logger.debug("启动 playwright chromium...");
    const gen = this.generation;
    const browser = await chromium.launch(this.launchOptions());
    if (gen !== this.generation) {
      // launch 期间发生过 closeAll：立即关掉新实例，避免逃逸回收（永不释放）
      await browser.close().catch(() => {});
      throw new BrowserPoolError("浏览器池已关闭，请重试");
    }
    this.browsers.push(browser);
    return browser;
  }

  private resetTtl(): void {
    if (this.ttlTimer) clearTimeout(this.ttlTimer);
    this.ttlTimer = setTimeout(() => {
      void this.closeIdle();
    }, this.deps.browser.idle_ttl_ms);
    this.ttlTimer.unref?.();
  }

  private async closeIdle(): Promise<void> {
    if (this.closed || this.browsers.length === 0) return;
    const idle = Date.now() - this.lastActiveAt >= this.deps.browser.idle_ttl_ms;
    if (!idle) {
      this.resetTtl();
      return;
    }
    this.logger.debug("浏览器空闲超时，关闭实例...");
    await this.closeAll();
  }

  /** 创建新 context（含 SSRF route guard）。 */
  private async newContext(): Promise<BrowserContext> {
    const browser = await this.ensureBrowser();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await this.setupSsrfGuard(ctx);
    return ctx;
  }

  /** 同一键串行获取状态，避免并发调用重复创建 context。 */
  private withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.keyLocks.set(key, tail);
    void tail.then(() => {
      if (this.keyLocks.get(key) === tail) this.keyLocks.delete(key);
    });
    return run;
  }

  private pageUsable(state: SessionState): state is SessionState & { page: Page } {
    const page = state.page;
    if (!page || state.context.isClosed()) return false;
    try {
      return !page.isClosed() && state.context.pages().includes(page);
    } catch {
      return false;
    }
  }

  /** 新建 context+page；newPage 失败时关闭刚建的 context，避免泄漏。 */
  private async createState(): Promise<SessionState & { page: Page }> {
    const context = await this.newContext();
    try {
      const page = await context.newPage();
      return { context, page, lastActiveAt: 0 };
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
  }

  /**
   * 确保状态有可用 page：
   * - page 被关闭但 context 仍可用：在同一 context 重建 page（保留 cookie/存储）；
   * - context 不可用或重建失败：关闭旧 context 后新建 context/page；
   * - 新上下文创建失败时不保留任何陈旧引用。
   */
  private async ensureLivePage(
    current: SessionState | null | undefined,
    set: (state: SessionState | null) => void,
  ): Promise<{ state: SessionState; page: Page }> {
    if (current && this.pageUsable(current)) {
      return { state: current, page: current.page };
    }
    if (current && !current.context.isClosed()) {
      try {
        const page = await current.context.newPage();
        current.page = page;
        return { state: current, page };
      } catch (err) {
        this.logger.debug(`上下文重建页面失败，关闭旧 context: ${String(err)}`);
        await current.context.close().catch(() => {});
      }
    } else if (current) {
      // context 已关闭：清理旧引用并重建
      await current.context.close().catch(() => {});
    }
    set(null);
    try {
      const next = await this.createState();
      set(next);
      return { state: next, page: next.page };
    } catch (err) {
      set(null);
      throw err;
    }
  }

  private touch(state: SessionState): BrowserSession {
    state.lastActiveAt = Date.now();
    this.lastActiveAt = Date.now();
    this.resetTtl();
    return { page: state.page!, lastActiveAt: state.lastActiveAt };
  }

  /**
   * 获取一个 page（会话）。TTL 复位。并发受信号量保护。
   * 有 mcpSessionContext 时按 sessionId 隔离（每个 MCP 客户端独立
   * context/page，cookie 与浏览状态互不可见）；否则用共享 context。
   */
  async acquireSession(): Promise<BrowserSession> {
    const sessionId = mcpSessionContext.getStore();
    const key = sessionId ? `session:${sessionId}` : "shared";
    return this.withKeyLock(key, async () => {
      const release = await this.sem.acquire();
      try {
        let state: SessionState;
        if (sessionId) {
          const live = await this.ensureLivePage(this.sessions.get(sessionId), (next) => {
            if (next) this.sessions.set(sessionId, next);
            else this.sessions.delete(sessionId);
          });
          state = live.state;
        } else {
          const live = await this.ensureLivePage(this.shared, (next) => {
            this.shared = next;
          });
          state = live.state;
        }
        return this.touch(state);
      } finally {
        release();
      }
    });
  }

  /**
   * 获取通用抓取渲染专用会话。始终忽略 mcpSessionContext，
   * 与 BrowserTools 的 sessions 及 shared 隔离。
   */
  async acquireRenderSession(): Promise<BrowserSession> {
    return this.withKeyLock("render", async () => {
      const release = await this.sem.acquire();
      try {
        const live = await this.ensureLivePage(this.render, (next) => {
          this.render = next;
        });
        return this.touch(live.state);
      } finally {
        release();
      }
    });
  }

  /**
   * 解除被取消的渲染页引用（不关闭它、也不触碰工具会话页）。
   * 下一次 acquireRenderSession 会在同一 context（若仍可用）重建 page。
   */
  discardRenderPage(page: Page): void {
    if (this.render?.page === page) {
      this.render.page = null;
    }
  }

  /**
   * 关闭当前 MCP 会话的页面+context（browser_close 工具用）。
   * 只影响调用方会话，不动其它客户端，也不关共享渲染 context。
   */
  async closeSession(): Promise<void> {
    const sessionId = mcpSessionContext.getStore();
    if (sessionId && this.sessions.has(sessionId)) {
      const state = this.sessions.get(sessionId)!;
      this.sessions.delete(sessionId);
      try {
        await state.context.close();
      } catch {
        /* ignore */
      }
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    this.generation += 1;
    if (this.ttlTimer) clearTimeout(this.ttlTimer);
    this.ttlTimer = null;
    for (const b of this.browsers) {
      await b.close().catch(() => {});
    }
    this.browsers = [];
    this.shared = null;
    this.render = null;
    this.sessions.clear();
    this.closed = false; // 允许重新创建
  }

  isRunning(): boolean {
    return this.browsers.length > 0;
  }
}
