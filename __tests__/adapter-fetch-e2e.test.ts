import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  addFetchAdapters,
  createAdapterE2eWorkspace,
  installedExtensionFiles,
  runCliPython,
} from "./helpers/adapter-e2e.js";
import { startSearxngLoopback } from "./helpers/stateless-loopback.js";

const HTTP_BODY = "http-backend-response";
const CLI_BODY = "cli-backend-response";

describe("Adapter V1 fetch 端到端 CLI", () => {
  it("同一宿主安装 HTTP/CLI/MCP 抓取适配器，支持自动/指定选源、失败回退与新宿主复用", { timeout: 180_000 }, async () => {
    const fixture = await startSearxngLoopback({
      respond: (record) => {
        const bodies: Record<string, string> = { POST: HTTP_BODY, PUT: CLI_BODY };
        return {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
          body: bodies[record.method] ?? "generic-backend-response",
        };
      },
    });
    const ws = await createAdapterE2eWorkspace();
    try {
      const targetUrl = `${fixture.url}/search?q=adapter-fetch-e2e`;
      const adapters = addFetchAdapters(ws, targetUrl);
      const first = await runCliPython(ws.root, ws.work, `
from asg import discover, fetch, install
HTTP_ID, CLI_ID, MCP_ID = ${JSON.stringify(adapters.http.id)}, ${JSON.stringify(adapters.cli.id)}, ${JSON.stringify(adapters.mcp.id)}
URL = ${JSON.stringify(targetUrl)}
HTTP_BODY, CLI_BODY, MCP_BODY = ${JSON.stringify(HTTP_BODY)}, ${JSON.stringify(CLI_BODY)}, ${JSON.stringify(adapters.mcp.expectedText)}
records = discover(tool="fetch", repository="local", limit=50)
by_id = {r["adapterId"]: r for r in records}
for adapter_id in (HTTP_ID, CLI_ID, MCP_ID):
    ack = install(by_id[adapter_id])
    assert ack["id"] == adapter_id and ack["availability"] == "full" and "available" not in ack, ack

def text_of(result):
    assert result.get("ok") is True, result
    return result["text"]

assert text_of(fetch(URL)) == HTTP_BODY
assert text_of(fetch(URL, source=by_id[HTTP_ID])) == HTTP_BODY
assert text_of(fetch(URL, source=CLI_ID)) == CLI_BODY
fallback = fetch(URL, source=MCP_ID)
assert text_of(fallback) == HTTP_BODY, fallback
assert fallback.get("errorCounts") == {"FIXTURE_ERROR": 1}, fallback
assert "FIXTURE_ERROR" not in fallback["text"], fallback
assert text_of(fetch(URL, source=by_id[MCP_ID])) == MCP_BODY
for target, source in [(URL, None), (URL, ack), (URL, {"tool":"search", "sourceId":HTTP_ID}),
                       ("web@" + URL, HTTP_ID), ({"ref":"web@" + URL}, HTTP_ID)]:
    try:
        fetch(target, source=source)
    except (TypeError, ValueError):
        continue
    raise AssertionError((target, source))
try:
    fetch(URL, source="nonexistent")
except RuntimeError as exc:
    assert exc.code == "FETCH_SOURCE_INVALID", exc
else:
    raise AssertionError("未知来源不能静默改用其他插件")
`);
      expect(first.status, first.stderr).toBe(0);

      for (const kind of ["http", "cli"] as const) {
        expect(installedExtensionFiles(ws.root, adapters[kind].id)).not.toContain("gateway.yaml");
      }
      expect(installedExtensionFiles(ws.root, adapters.mcp.id)).toContain("gateway.yaml");
      expect(ws.upstream.alpha.calls.filter((call) => call.name === "lookup")).toHaveLength(1);
      const methods = fixture.requests.map((record) => record.method);
      expect(methods).toEqual(["POST", "POST", "PUT", "POST"]);

      rmSync(join(ws.repoDir, "repository.json"), { force: true });
      rmSync(join(ws.repoDir, "catalog"), { recursive: true, force: true });
      const second = await runCliPython(ws.root, ws.work, `
from asg import fetch
HTTP_ID, CLI_ID = ${JSON.stringify(adapters.http.id)}, ${JSON.stringify(adapters.cli.id)}
URL = ${JSON.stringify(targetUrl)}
http = fetch(URL, source=HTTP_ID)
cli = fetch(URL, source=CLI_ID)
assert http.get("ok") is True and http["text"] == ${JSON.stringify(HTTP_BODY)}, http
assert cli.get("ok") is True and cli["text"] == ${JSON.stringify(CLI_BODY)}, cli
`);
      expect(second.status, second.stderr).toBe(0);
    } finally {
      await fixture.close();
      await ws.cleanup();
    }
  });
});
