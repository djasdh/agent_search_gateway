import test from "node:test";
import assert from "node:assert/strict";
import { fetch as plugin } from "../index.mjs";

/** 注入的简洁 HTTP 服务 stub：记录调用并返回/抛出 handler 的结果。 */
function stubHttp(handler) {
  const calls = [];
  return {
    calls,
    http: {
      async request(url, options) {
        calls.push({ url, options });
        return handler(url, options);
      },
    },
  };
}

function assertNoSecret(result, secret) {
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
}

test("只接管 example.com", () => {
  assert.equal(plugin.match(new URL("https://example.com/a")), true);
  assert.equal(plugin.match(new URL("https://sub.example.com/a")), true);
  assert.equal(plugin.match(new URL("https://example.org/a")), false);
});

test("元数据钩子与配置字段可用", () => {
  assert.equal(plugin.enabled(), true);
  assert.equal(plugin.enabled({ pluginConfig: { enabled: false } }), false);
  assert.equal(plugin.available(), true);
  assert.equal(plugin.description, "示例抓取扩展：接管 example.com 页面抓取");
  assert.equal(plugin.capabilities[0].name, "html");
  assert.equal(plugin.capabilities[0].aliases[0], "示例页面");
  assert.equal(plugin.channels[0].id, "example:http");
  assert.deepEqual(plugin.channels[0].capabilities, ["html"]);
});

test("通过 ctx.http 请求并传递 header、timeout 与 signal", async () => {
  const controller = new AbortController();
  const { http, calls } = stubHttp(
    () =>
      new Response("<html><body>真实响应</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  );
  const result = await plugin.fetch(new URL("https://example.com/a?q=1"), {
    pluginConfig: { timeout_ms: 5000, user_agent: "custom-agent/1.0" },
    pluginSecrets: { cookie: "session=secret-cookie" },
    http,
    signal: controller.signal,
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.html, "<html><body>真实响应</body></html>");
  assert.equal(result.finalUrl, "https://example.com/a?q=1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.com/a?q=1");
  assert.equal(calls[0].options.timeoutMs, 5000);
  assert.equal(calls[0].options.signal, controller.signal);
  const headers = new Headers(calls[0].options.headers);
  assert.equal(headers.get("user-agent"), "custom-agent/1.0");
  assert.equal(headers.get("cookie"), "session=secret-cookie");
});

test("缺省配置使用默认 timeout 与 User-Agent", async () => {
  const { http, calls } = stubHttp(() => new Response("ok"));
  const result = await plugin.fetch(new URL("https://example.com/"), { http });

  assert.equal(result.ok, true);
  assert.equal(calls[0].options.timeoutMs, 15000);
  assert.equal(new Headers(calls[0].options.headers).get("user-agent"), "asg-example-fetch/0.1");
});

test("禁用时不发请求", async () => {
  const { http, calls } = stubHttp(() => new Response("unused"));
  const result = await plugin.fetch(new URL("https://example.com/"), {
    pluginConfig: { enabled: false },
    http,
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "EXAMPLE_DISABLED");
  assert.equal(calls.length, 0);
});

test("非 2xx 不泄漏 Cookie 与 URL 凭据", async () => {
  const { http } = stubHttp(() => new Response("forbidden", { status: 403 }));
  const result = await plugin.fetch(
    new URL("https://alice:url-secret@example.com/private"),
    { pluginSecrets: { cookie: "cookie-secret" }, http },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.errorCode, "EXAMPLE_HTTP");
  assert.equal(result.errorMessage, "example.com 返回 HTTP 403");
  assert.equal(result.finalUrl, "https://example.com/private");
  assertNoSecret(result, "cookie-secret|alice|url-secret|forbidden");
});

test("取消、超时与普通错误不泄漏凭据", async () => {
  const cookie = "super-secret-cookie";
  const makeCtx = (error, extra = {}) => {
    const stub = stubHttp(() => Promise.reject(error));
    return { ...extra, pluginConfig: { timeout_ms: 3000 }, pluginSecrets: { cookie }, http: stub.http };
  };

  const aborted = await plugin.fetch(
    new URL("https://example.com/"),
    makeCtx(Object.assign(new Error(`abort ${cookie}`), { name: "AbortError" })),
  );
  assert.equal(aborted.ok, false);
  assert.equal(aborted.errorCode, "EXAMPLE_ABORTED");
  assertNoSecret(aborted, cookie);

  const timedOut = await plugin.fetch(
    new URL("https://example.com/"),
    makeCtx(Object.assign(new Error(`timeout ${cookie}`), { name: "TimeoutError" })),
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.errorCode, "EXAMPLE_TIMEOUT");
  assertNoSecret(timedOut, cookie);

  const failed = await plugin.fetch(
    new URL("https://example.com/"),
    makeCtx(new Error(`boom ${cookie}`)),
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, "EXAMPLE_NETWORK");
  assert.equal(failed.errorMessage, "请求失败（网络或服务异常）");
  assertNoSecret(failed, cookie);

  const controller = new AbortController();
  controller.abort();
  const stub = stubHttp(() => new Response("unused"));
  const preAborted = await plugin.fetch(new URL("https://example.com/"), {
    pluginSecrets: { cookie },
    http: stub.http,
    signal: controller.signal,
  });
  assert.equal(preAborted.ok, false);
  assert.equal(preAborted.errorCode, "EXAMPLE_ABORTED");
  assert.equal(stub.calls.length, 0);
  assertNoSecret(preAborted, cookie);
});

test("缺少 http 服务时给出清晰稳定提示且不泄漏凭据", async () => {
  const result = await plugin.fetch(new URL("https://example.com/"), {
    pluginSecrets: { cookie: "cookie-secret" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "EXAMPLE_HTTP_UNAVAILABLE");
  assert.match(result.errorMessage, /services/);
  assert.match(result.errorMessage, /ctx\.http/);
  assertNoSecret(result, "cookie-secret");
});
