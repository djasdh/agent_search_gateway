import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Buffer } from "node:buffer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { directFetch } from "../src/fetch/direct.js";
import type { DirectFetchDeps } from "../src/fetch/direct.js";
import { deepMerge, directDeps, makeSettings, type DeepPartial } from "./helpers/settings.js";
import type { Settings } from "../src/settings/index.js";

/**
 * GBK 编码的 HTML（header 不带 charset，只在 <meta> 声明）。
 * 内容：<html><head><meta charset="gbk"><title>中文</title></head>
 * <body><p>中文测试</p></body></html>
 * 由 python3 html.encode('gbk') 预生成。
 */
const GBK_HTML_HEX =
  "3c68746d6c3e3c686561643e3c6d65746120636861727365743d2267626b223e3c7469746c653ed6d0cec43c2f7469746c653e3c2f686561643e3c626f64793e3c703ed6d0cec4b2e2cad43c2f703e3c2f626f64793e3c2f68746d6c3e";

function makeConfig(overrides: DeepPartial<Settings> = {}): DirectFetchDeps {
  const base: DeepPartial<Settings> = {
    fetch: { timeout_ms: 3000, max_bytes: 65536, block_private_ips: false },
  };
  return directDeps(makeSettings(deepMerge(base, overrides)));
}

const directRoutes: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
  "/html": (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><head><title>T</title></head><body><p>你好</p></body></html>");
  },
  "/redirect": (_req, res) => {
    res.writeHead(302, { Location: "/html" });
    res.end();
  },
  "/pdf": (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/pdf" });
    res.end("%PDF-1.4 fake");
  },
  "/plain": (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("纯文本");
  },
  "/no-type": (_req, res) => {
    // 服务端不声明 Content-Type
    res.writeHead(200);
    res.end("没有 content-type 的纯文本");
  },
  "/octet-text": (_req, res) => {
    // 错误声明为 octet-stream，但实际是文本
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end("octet-stream 但其实是文本");
  },
  "/png": (_req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
  },
  "/bigbin": (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end(Buffer.alloc(4096, 1));
  },
  "/declared-big": (_req, res) => {
    // 声明超大 Content-Length 但只发少量字节且不结束：验证预检不读 body、不阻塞
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": "999999999" });
    res.write(Buffer.alloc(64, 1));
  },
  "/large": (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>" + "x".repeat(200000) + "</body></html>");
  },
  "/error": (_req, res) => {
    res.writeHead(500, { "Content-Type": "text/html" });
    res.end("<html>error</html>");
  },
  "/not-found": (_req, res) => {
    res.writeHead(404, { "Content-Type": "text/html" });
    res.end("<html>not found</html>");
  },
  "/not-modified": (_req, res) => {
    res.writeHead(304);
    res.end();
  },
  "/empty-204": (_req, res) => {
    res.writeHead(204);
    res.end();
  },
  "/gbk": (_req, res) => {
    // header 不带 charset，只在 <meta> 声明 GBK（老中文站常见）
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(Buffer.from(GBK_HTML_HEX, "hex"));
  },
  "/ua": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<html><body>UA=${req.headers["user-agent"] ?? "none"}</body></html>`);
  },
};

const notFoundDirectRoute = (_req: IncomingMessage, res: ServerResponse): void => {
  res.writeHead(404);
  res.end();
};

function handleDirectRequest(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const handler = directRoutes[url.pathname] ?? notFoundDirectRoute;
  handler(req, res);
}

let server: ReturnType<typeof createHttpServer>;
let base = "";

beforeAll(async () => {
  server = createHttpServer(handleDirectRequest);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

describe("directFetch", () => {
  it("抓取 HTML 成功（含中文）", async () => {
    const r = await directFetch(makeConfig(), `${base}/html`);
    expect(r.ok).toBe(true);
    expect(r.html).toContain("你好");
    expect(r.finalUrl).toBe(`${base}/html`);
  });

  it("header 无 charset 时用 <meta charset> 探测解码（GBK 老站）", async () => {
    const r = await directFetch(makeConfig(), `${base}/gbk`);
    expect(r.ok).toBe(true);
    expect(r.html).toContain("中文测试");
    expect(r.html).toContain("<title>中文</title>");
  });

  it("跟随重定向", async () => {
    const r = await directFetch(makeConfig(), `${base}/redirect`);
    expect(r.ok).toBe(true);
    expect(r.finalUrl).toBe(`${base}/html`);
  });

  it("PDF 内容按 binary 返回（不再报 not_html）", async () => {
    const r = await directFetch(makeConfig(), `${base}/pdf`);
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("binary");
    expect(r.contentType).toBe("application/pdf");
    expect(r.bytes?.length).toBeGreaterThan(0);
  });

  it("text/plain 按 text 返回", async () => {
    const r = await directFetch(makeConfig(), `${base}/plain`);
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("text");
    expect(r.text).toBe("纯文本");
  });

  it("无 Content-Type 的文本响应靠嗅探按 text 返回", async () => {
    const r = await directFetch(makeConfig(), `${base}/no-type`);
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("text");
    expect(r.text).toBe("没有 content-type 的纯文本");
  });

  it("误标 application/octet-stream 的文本按 text 返回，保留原 Content-Type", async () => {
    const r = await directFetch(makeConfig(), `${base}/octet-text`);
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("text");
    expect(r.text).toBe("octet-stream 但其实是文本");
    expect(r.contentType).toBe("application/octet-stream");
  });

  it("image/png 不嗅探，仍按 binary 返回", async () => {
    const r = await directFetch(makeConfig(), `${base}/png`);
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("binary");
    expect(r.contentType).toBe("image/png");
    expect(r.text).toBeUndefined();
    expect(r.bytes?.length).toBe(12);
  });

  it("二进制超 max_download_bytes 返回 too_large", async () => {
    const r = await directFetch(makeConfig({ fetch: { max_download_bytes: 1024 } }), `${base}/bigbin`);
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("too_large");
  });

  it("Content-Length 预检：超上限立即返回，不等 body 也不阻塞", async () => {
    const cfg = makeConfig({ fetch: { max_download_bytes: 1024, timeout_ms: 3000 } });
    const t0 = Date.now();
    const r = await directFetch(cfg, `${base}/declared-big`);
    const cost = Date.now() - t0;

    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("too_large");
    expect(r.errorMessage).toContain("超过上限");
    // 未走预检的话会一直等 body，直到 fetchTimeoutMs(3000ms) 才超时
    expect(cost).toBeLessThan(1000);
  });

  it("超限文案按量级显示（1.0KB）", async () => {
    const r = await directFetch(makeConfig({ fetch: { max_download_bytes: 1024 } }), `${base}/bigbin`);
    expect(r.ok).toBe(false);
    expect(r.errorMessage).toContain("1.0KB");
  });

  it("HTTP 错误返回 http", async () => {
    const r = await directFetch(makeConfig(), `${base}/error`);
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("http");
    expect(r.status).toBe(500);
  });

  it("404 返回 http", async () => {
    const r = await directFetch(makeConfig(), `${base}/not-found`);
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("http");
    expect(r.status).toBe(404);
  });

  it("304 走 http 分支，不报“重定向无 location”", async () => {
    const r = await directFetch(makeConfig(), `${base}/not-modified`);
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("http");
    expect(r.status).toBe(304);
    expect(r.errorMessage).toContain("304");
    expect(r.errorMessage).not.toContain("重定向无 location");
  });

  it("204 返回成功空响应", async () => {
    const r = await directFetch(makeConfig(), `${base}/empty-204`);
    expect(r.ok).toBe(true);
    expect(r.status).toBe(204);
    expect(r.kind).toBe("text");
    expect(r.text).toBe("");
  });

  it("超大响应截断并标记 truncated", async () => {
    const r = await directFetch(makeConfig(), `${base}/large`);
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(true);
    expect((r.html ?? "").length).toBeLessThanOrEqual(65536);
  });

  it("非法 URL 返回 invalid_url", async () => {
    const r = await directFetch(makeConfig(), "not a url");
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("invalid_url");
  });

  it("非 http/https 协议拒绝", async () => {
    const r = await directFetch(makeConfig(), "file:///etc/passwd");
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("invalid_url");
  });

  it("含凭据的 URL 拒绝且不回显密码", async () => {
    const r = await directFetch(makeConfig(), "https://user:sekret123@example.com/");
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("invalid_url");
    expect(r.errorMessage).toContain("URL 不允许包含用户名或密码");
    expect(r.errorMessage).not.toContain("sekret123");
    // 只回显 hostname + pathname，便于定位目标
    expect(r.errorMessage).toContain("example.com/");
  });

  it("自定义 User-Agent 生效", async () => {
    const r = await directFetch(makeConfig({ fetch: { user_agent: "CustomAgent/1.0" } }), `${base}/ua`);
    expect(r.ok).toBe(true);
    expect(r.html).toContain("CustomAgent/1.0");
  });

  it("SSRF：block_private_ips=true 时拒绝内网 hostname", async () => {
    const cfg = makeConfig({ fetch: { block_private_ips: true } });
    const r = await directFetch(cfg, "http://localhost:1/");
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("blocked_private_ip");
  });

  it("SSRF：重定向到内网地址被拒绝（绕过防护）", async () => {
    // 公网 URL → 302 → 内网 URL（如云 metadata），必须被拦截
    const cfg = makeConfig({ fetch: { block_private_ips: true, timeout_ms: 2000 } });
    const r = await directFetch(cfg, `${base}/redirect`);
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("blocked_private_ip");
  });

  it("SSRF：重定向到非 http/https 协议被拒绝", async () => {
    // location: file:///etc/passwd —— 重定向目标协议也要校验
    const fileServer = createHttpServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(302, { Location: "file:///etc/passwd" });
      res.end();
    });
    await new Promise<void>((r) => fileServer.listen(0, "127.0.0.1", r));
    const fileBase = `http://127.0.0.1:${(fileServer.address() as AddressInfo).port}`;
    try {
      const r = await directFetch(makeConfig(), `${fileBase}/x`);
      expect(r.ok).toBe(false);
      expect(r.errorKind).toBe("invalid_url");
    } finally {
      fileServer.close();
    }
  });
});
