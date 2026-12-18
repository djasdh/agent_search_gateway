import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { Logger } from "../logger.js";
import { mcpSessionContext } from "../utils/session-context.js";
import type { BrowserSettings, SsrfSettings } from "../settings/index.js";
import { abortError, raceWithAbort, refreshDeadline } from "../utils/timeout.js";
import { BrowserRequestGuard, type UrlBlockReason } from "./request-guard.js";

/** 浏览器池所需设置切片 + 代理密码（来自 secrets）。 */
export interface BrowserPoolSettings {
  browser: BrowserSettings;
  ssrf: SsrfSettings;
  proxy_password: string;
}

export class BrowserPoolError extends Error {}

export interface BrowserSession {
  page: Page;
  lastActiveAt: number;
}

/** 隔离渲染会话：独占全新 context，close() 幂等关闭并释放池并发额度。 */
export interface BrowserIsolatedSession extends BrowserSession {
  close(): Promise<void>;
}

interface SemaphoreWaiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** 隔离 context 的最长回收等待：关闭挂起时也不能阻塞后续渲染。 */
const ISOLATED_CLOSE_TIMEOUT_MS = 500;

interface SessionState {
  context: BrowserContext;
  page: Page | null;
  lastActiveAt: number;
}

/** 简单信号量 */
class Semaphore {
  private queue: SemaphoreWaiter[] = [];
  private active = 0;
  constructor(private max: number) {}
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw abortError();
    if (this.active < this.max) {
      this.active++;
      return this.release;
    }
    return await new Promise<() => void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(abortError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }
  private release = (): void => {
    this.active--;
    const next = this.queue.shift();
    if (!next) return;
    if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
    this.active++;
    next.resolve(this.release);
  };
}

/** 限时等待关闭操作，避免 close 挂起拖住渲染串行链、取消响应或池回收。 */
async function closeBounded(action: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(action).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ISOLATED_CLOSE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closeContextBounded(context: BrowserContext): Promise<void> {
  await closeBounded(() => context.close());
}

/** 有信号时复用 raceWithAbort 等待资源创建；无信号时直接等待。 */
function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return signal ? raceWithAbort(promise, signal) : promise;
}

/** 刷新惰性期限后再检查取消，避免同步跨越期限仍继续创建浏览器资源。 */
function refreshAndCheckAbort(signal?: AbortSignal): void {
  if (!signal) return;
  refreshDeadline(signal);
  if (signal.aborted) throw abortError();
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
  /** 并发首次启动只发起一次 chromium.launch。 */
  private launching: Promise<Browser> | null = null;
  /** 活跃隔离渲染会话的回收函数；closeAll 一并收回，避免迟到 context 泄漏。 */
  private isolatedClosers = new Set<() => Promise<void>>();
  /** 活跃隔离会话计数：存续期间不得被 idle_ttl 当成空闲关闭浏览器 */
  private activeIsolated = 0;
  private guard: BrowserRequestGuard;

  constructor(
    private deps: BrowserPoolSettings,
    private logger: Logger,
  ) {
    this.sem = new Semaphore(deps.browser.max_concurrent);
    this.guard = new BrowserRequestGuard(deps.ssrf, logger);
  }

  /** 与安全守卫共享的文档导航拦截原因（仅用于稳定错误码）。 */
  blockedReason(page: Page): UrlBlockReason | undefined {
    return this.guard.blockedReason(page);
  }

  clearBlockedReason(page: Page): void {
    this.guard.clearBlockedReason(page);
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
    if (this.browsers.length > 0) return this.browsers[0]!;
    if (this.deps.browser.engine === "camoufox") {
      throw new BrowserPoolError("camoufox 引擎尚未接入（预留）。当前请使用 chromium。");
    }
    if (!this.launching) {
      const attempt = this.launchBrowser().finally(() => {
        // 只有仍是当前启动尝试时才清空，避免旧尝试的回调覆盖关闭后新建的尝试。
        if (this.launching === attempt) this.launching = null;
      });
      this.launching = attempt;
    }
    return await this.launching;
  }

  private async launchBrowser(): Promise<Browser> {
    this.logger.debug("启动 playwright chromium...");
    const gen = this.generation;
    const browser = await chromium.launch(this.launchOptions());
    if (gen !== this.generation) {
      // launch 期间发生过 closeAll：立即关掉新实例，避免逃逸回收（永不释放）
      await closeBounded(() => browser.close());
      throw new BrowserPoolError("浏览器池已关闭，请重试");
    }
    this.browsers.push(browser);
    // 即使启动完成后首个请求已被取消，也要安排空闲回收，避免浏览器实例永久残留。
    this.lastActiveAt = Date.now();
    this.resetTtl();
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
    if (this.activeIsolated > 0) {
      this.resetTtl();
      return;
    }
    const idle = Date.now() - this.lastActiveAt >= this.deps.browser.idle_ttl_ms;
    if (!idle) {
      this.resetTtl();
      return;
    }
    this.logger.debug("浏览器空闲超时，关闭实例...");
    await this.closeAll();
  }

  /** 创建新 context（含逐跳请求守卫）；屏蔽 service worker，防止其绕过拦截。 */
  private async newContext(): Promise<BrowserContext> {
    const browser = await this.ensureBrowser();
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      serviceWorkers: "block",
    });
    try {
      await this.guard.setupContext(ctx);
      return ctx;
    } catch (error) {
      await closeBounded(() => ctx.close());
      throw error;
    }
  }

  private async createPageAbortable(
    context: BrowserContext,
    signal?: AbortSignal,
  ): Promise<Page> {
    const creation = context.newPage();
    try {
      return await raceWithSignal(creation, signal);
    } catch (error) {
      if (signal?.aborted) {
        void creation.then((late) => closeBounded(() => late.close()), () => {});
      }
      throw error;
    }
  }

  /** 新建 context；中止时提前拒绝并回收迟到的 context。 */
  private async createContextAbortable(
    browser: Browser,
    signal?: AbortSignal,
  ): Promise<BrowserContext> {
    const creation = browser.newContext({
      viewport: { width: 1280, height: 720 },
      serviceWorkers: "block",
    });
    try {
      return await raceWithSignal(creation, signal);
    } catch (error) {
      if (signal?.aborted) {
        void creation.then((late) => closeContextBounded(late), () => {});
      }
      throw error;
    }
  }

  private assertIsolatedAlive(signal: AbortSignal | undefined, gen: number): void {
    refreshAndCheckAbort(signal);
    if (gen !== this.generation || this.closed) {
      throw new BrowserPoolError("浏览器池已关闭，请重试");
    }
  }

  /** 安装上下文守卫与 page 级 CDP 逐跳拦截；中止或池关闭时拒绝。 */
  private async prepareIsolatedPage(
    context: BrowserContext,
    signal: AbortSignal | undefined,
    gen: number,
  ): Promise<Page> {
    this.assertIsolatedAlive(signal, gen);
    await raceWithSignal(
      this.guard.setupContext(context, { blockWebSockets: true }),
      signal,
    );
    this.assertIsolatedAlive(signal, gen);
    const page = await this.createPageAbortable(context, signal);
    try {
      await raceWithSignal(this.guard.guardPage(context, page), signal);
    } catch (error) {
      await closeBounded(() => page.close());
      throw error;
    }
    this.assertIsolatedAlive(signal, gen);
    return page;
  }

  /** 在既有浏览器上新建隔离 context/page；失败或中止时关闭 context 并释放额度。 */
  private async createIsolatedState(
    signal: AbortSignal | undefined,
    release: () => void,
  ): Promise<SessionState & { page: Page }> {
    const gen = this.generation;
    let context: BrowserContext | undefined;
    try {
      this.assertIsolatedAlive(signal, gen);
      const browser = await raceWithSignal(this.ensureBrowser(), signal);
      this.assertIsolatedAlive(signal, gen);
      context = await this.createContextAbortable(browser, signal);
      const page = await this.prepareIsolatedPage(context, signal, gen);
      return { context, page, lastActiveAt: 0 };
    } catch (error) {
      if (context) await closeContextBounded(context);
      release();
      throw error;
    }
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
      await this.guard.guardPage(context, page);
      return { context, page, lastActiveAt: 0 };
    } catch (err) {
      await closeBounded(() => context.close());
      throw err;
    }
  }

  private async reuseContextPage(current: SessionState): Promise<Page | null> {
    if (!current.context.isClosed()) {
      try {
        const page = await current.context.newPage();
        await this.guard.guardPage(current.context, page);
        current.page = page;
        return page;
      } catch {
        this.logger.debug("上下文重建页面失败，关闭旧 context");
        await closeBounded(() => current.context.close());
        return null;
      }
    }
    // context 已关闭：清理旧引用并重建
    await closeBounded(() => current.context.close());
    return null;
  }

  private async ensureLivePage(
    current: SessionState | null | undefined,
    set: (state: SessionState | null) => void,
  ): Promise<{ state: SessionState; page: Page }> {
    if (current && this.pageUsable(current)) {
      return { state: current, page: current.page };
    }
    if (current) {
      const page = await this.reuseContextPage(current);
      if (page) return { state: current, page };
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
   * 获取一次性的隔离渲染会话：复用浏览器实例，但每次新建独立 context/page，
   * 不与共享渲染页、工具会话或其它插件共享 cookie / 存储。
   * 调用方必须 close()（含取消/失败路径）；close 幂等并限时回收。
   */
  async acquireIsolatedSession(options: { signal?: AbortSignal } = {}): Promise<BrowserIsolatedSession> {
    const signal = options.signal;
    refreshAndCheckAbort(signal);
    const release = await this.sem.acquire(signal);
    const gen = this.generation;
    // createIsolatedState 失败/中止时自行关闭 context 并释放额度。
    const state = await this.createIsolatedState(signal, release);
    try {
      this.assertIsolatedAlive(signal, gen);
    } catch (error) {
      await closeContextBounded(state.context);
      release();
      throw error;
    }
    const session = this.touch(state);
    this.activeIsolated += 1;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (closing) return closing;
      this.isolatedClosers.delete(close);
      closing = (async () => {
        try {
          await closeContextBounded(state.context);
        } finally {
          this.finishIsolated();
          release();
        }
      })();
      return closing;
    };
    this.isolatedClosers.add(close);
    return { ...session, close };
  }

  private finishIsolated(): void {
    this.activeIsolated -= 1;
    this.lastActiveAt = Date.now();
    if (!this.closed && this.browsers.length > 0) this.resetTtl();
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
      await closeBounded(() => state.context.close());
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    this.generation += 1;
    // 进行中的旧启动不再代表当前代浏览器；新请求可立即发起新启动。
    this.launching = null;
    if (this.ttlTimer) clearTimeout(this.ttlTimer);
    this.ttlTimer = null;
    const closers = [...this.isolatedClosers];
    this.isolatedClosers.clear();
    await Promise.all(closers.map((close) => close().catch(() => {})));
    for (const b of this.browsers) {
      await closeBounded(() => b.close());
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
