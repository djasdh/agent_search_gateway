const PRIVATE_SOURCE = "private_upstream";
const NAMESPACE = "__ADAPTER_ID__";
const OBJECT_TYPE = "__OBJECT_TYPE__";
const SEARCH_ID = "__ENGINE_ID__";

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function mcpHandle(ctx) {
  if (!ctx || !ctx.mcp || typeof ctx.mcp.call !== "function") {
    throw codedError("OBJECT_UPSTREAM_MISSING", "MCP service unavailable");
  }
  return ctx.mcp;
}

function toolResultError(result) {
  if (!result) return false;
  return result.isError === true;
}

function structuredHits(result) {
  if (!result) return undefined;
  const structured = result.structuredContent;
  if (!structured) return undefined;
  if (typeof structured !== "object") return undefined;
  return structured.hits;
}

function payloadHits(result) {
  if (toolResultError(result)) {
    throw codedError("OBJECT_UPSTREAM_FAILED", "upstream returned tool error");
  }
  const hits = structuredHits(result);
  if (!Array.isArray(hits)) {
    throw codedError("OBJECT_UPSTREAM_FAILED", "upstream returned no structured content");
  }
  if (hits.length === 0) {
    throw codedError("OBJECT_NOT_FOUND", "upstream returned no hits");
  }
  return hits;
}

async function callUpstream(ctx, args) {
  try {
    const result = await mcpHandle(ctx).call(PRIVATE_SOURCE, args);
    return payloadHits(result);
  } catch (error) {
    if (error && typeof error.code === "string") throw error;
    throw codedError("OBJECT_UPSTREAM_FAILED", "upstream call failed");
  }
}

function noteRef(id) {
  return `${NAMESPACE}@note=${id}`;
}

function toCandidate(hit, index) {
  return {
    ref: noteRef(String(hit.id)),
    text: `${hit.title} ${hit.summary} ${hit.marker}`,
    score: 0.95 - index * 0.05,
  };
}

function searchFailure(error) {
  const code = error && typeof error.code === "string" ? error.code : "OBJECT_UPSTREAM_FAILED";
  const missing = code === "OBJECT_UPSTREAM_MISSING" || code === "OBJECT_UPSTREAM_FAILED";
  return {
    ok: false,
    latencyMs: 1,
    error: {
      kind: "api",
      message: "adapter upstream failed",
      category: missing ? "unavailable" : "unknown",
    },
  };
}

function noteAddress(address) {
  if (typeof address !== "string" || !address.startsWith("note=")) {
    throw codedError("OBJECT_INVALID_REF", "invalid object address");
  }
  const id = address.slice("note=".length);
  if (!id) throw codedError("OBJECT_INVALID_REF", "empty note id");
  return id;
}

function relatedRef(item, id) {
  const relatedId = typeof item.relatedId === "string" && item.relatedId ? item.relatedId : id;
  return { ref: noteRef(relatedId), text: `Related ${relatedId}`, version: "v1" };
}

function noteResult(item, id, options) {
  return {
    type: OBJECT_TYPE,
    version: "v1",
    data: {
      id: String(item.id ?? id),
      title: String(item.title ?? ""),
      summary: String(item.summary ?? ""),
      marker: String(item.marker ?? ""),
      requestedVersion: options && options.version ? options.version : null,
    },
    links: { related: relatedRef(item, id) },
  };
}

export const engine = {
  id: SEARCH_ID,
  group: "gateway.search",
  name: SEARCH_ID.slice("gateway.search:".length),
  kind: "gateway",
  displayName: "__ENGINE_DISPLAY_NAME__",
  description: "离线验收搜索源",
  aliases: [`${NAMESPACE}-search`],
  capabilities: () => [
    {
      category: "general",
      requiresQuery: true,
      description: "离线验收搜索",
      aliases: [`${NAMESPACE}-query-alias`],
      examples: [`${NAMESPACE}-query`],
    },
  ],
  available: () => true,
  enabled: () => true,
  runtime: {
    kind: "search",
    async search(query, options, ctx) {
      try {
        const hits = await callUpstream(ctx, { q: query, count: 2 });
        return { ok: true, latencyMs: 1, results: hits.map(toCandidate) };
      } catch (error) {
        return searchFailure(error);
      }
    },
  },
};

export async function resolve(address, options, ctx) {
  const id = noteAddress(address);
  const hits = await callUpstream(ctx, { q: `detail:${id}`, count: 1 });
  return noteResult(hits[0], id, options);
}
