/**
 * 搜索耗时打点采集：通过正式 createRuntimeSearchService 装配并采集 SearchMetrics。
 *
 * 用法（仓库根目录）：
 *   set -a; . ~/.config/agent-search/secrets.env; set +a
 *   npx tsx scripts/bench-timing.ts
 *   npx tsx scripts/bench-timing.ts --rounds=20  # 同一服务每轮并发 5 条，共 20 轮
 *   加 --distinct 每轮换词，最多 20 轮。
 *
 * 产物：
 *   - stdout：每次运行的 JSON 行（前缀 RUN）+ 摘要
 *   - /tmp/opencode/search-metrics.jsonl：原始指标
 *
 * 说明：结果缓存与语料已从搜索服务移除；启用 embedding 时只注入 embeddingProvider。
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/settings/index.js";
import { buildDomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createEmbeddingProvider } from "../src/search/embedding/provider.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import type { SearchMetrics } from "../src/search/service.js";
import { EXTRA_QUERIES, QUERIES, type QuerySpec } from "../bench/queries.js";

const OUT_DIR = "/tmp/opencode";
const OUT_JSONL = join(OUT_DIR, "search-metrics.jsonl");

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const { settings, secrets } = loadSettings();
  const embedding = settings.embedding;
  const logger = new Logger("error"); // 静默；指标走 metricsSink
  const roundsArg = process.argv.find((arg) => arg.startsWith("--rounds="));
  const distinct = process.argv.includes("--distinct");
  const semantic = embedding.enabled && embedding.model.trim().length > 0;
  const provider = semantic
    ? createEmbeddingProvider(
        {
          provider: embedding.provider,
          baseUrl: embedding.base_url,
          apiKey: secrets.embedding.api_key,
          model: embedding.model,
          dim: embedding.dim,
          timeoutMs: embedding.timeout_ms,
          batchSize: embedding.batch_size,
          concurrency: embedding.concurrency,
          maxInputChars: embedding.max_input_chars,
          queryPrefix: embedding.query_prefix,
          passagePrefix: embedding.passage_prefix,
        },
        logger,
      )
    : null;
  const pr = await provider?.probe();
  if (pr && (!pr.ok || !pr.dim)) throw new Error(`embedding 探针失败: ${pr.detail}`);
  console.log(
    `语义层=${provider ? `${provider.name}:${provider.model}` : "关闭"} maxResults=${settings.search.max_results}`,
  );

  const domainFilter = buildDomainFilter(
    settings.ad_filter.enabled,
    settings.ad_filter.level,
    settings.ad_filter.extra_domains,
    settings.ad_filter.hosts_file,
    settings.ad_filter.allowlist,
  );

  const all: Array<Record<string, unknown>> = [];
  const lines: string[] = [];

  const makeService = (metricsSink: (m: SearchMetrics) => void) =>
    createRuntimeSearchService(
      settings,
      secrets,
      logger,
      {
        domainFilter,
        embeddingProvider: provider,
        metricsSink,
      },
    );

  if (roundsArg) {
    const rounds = Number(roundsArg.split("=")[1]);
    if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("轮数须为正整数");
    if (distinct && rounds > EXTRA_QUERIES.length + 1) throw new Error("独立查询最多 20 轮");
    const out = join(OUT_DIR, `search-rounds-${Date.now()}.jsonl`);
    console.log(`并发槽=${settings.search.max_concurrent} 输出=${out}`);
    // 每轮查询词唯一，整轮完成才清空，避免并发完成顺序影响归属。
    const metrics = new Map<string, SearchMetrics>();
    const svc = makeService((m) => metrics.set(m.query, m));
    try {
      for (let i = 0; i < rounds; i++) {
        metrics.clear();
        const start = performance.now();
        // 轮换发起顺序，平衡排队位置。
        const rows = await Promise.all(QUERIES.map(async (_, slot) => {
          const column = (i + slot) % QUERIES.length;
          const { id, ...params } = QUERIES[column];
          if (distinct && i > 0) params.query = EXTRA_QUERIES[i - 1][column];
          const t = performance.now();
          const result = await svc.search({ ...params, numResults: settings.search.max_results })
            .catch(() => ({ ok: false as const, code: "exception" }));
          return {
            round: i + 1, slot, id, ok: result.ok,
            code: result.ok ? undefined : result.code,
            wallMs: performance.now() - t,
            ...metrics.get(params.query),
          };
        }));
        const roundMs = performance.now() - start;
        appendFileSync(out, rows.map((r) => JSON.stringify({ ...r, roundMs }) + "\n").join(""));
        console.log(`第 ${i + 1} 轮 ${round(roundMs)} ms，成功 ${rows.filter(r => r.ok).length}/${rows.length}`);
      }
    } finally {
      logger.close();
    }
    return;
  }

  const runOnce = async (spec: QuerySpec): Promise<SearchMetrics | null> => {
    let captured: SearchMetrics | null = null;
    const svc = makeService((m) => { captured = m; });
    await svc.search({
      query: spec.query,
      language: spec.language,
      categories: spec.categories,
      numResults: settings.search.max_results,
    });
    if (captured) {
      const rec = { label: "run", ...(captured as SearchMetrics) };
      all.push(rec);
      lines.push(`RUN ${JSON.stringify(rec)}`);
    }
    return captured;
  };

  try {
    for (const spec of QUERIES) {
      await runOnce(spec);
    }
    writeFileSync(OUT_JSONL, lines.join("\n") + "\n");
    for (const l of lines) console.log(l);
    console.log(`\nwrote ${OUT_JSONL} (${all.length} runs)`);
  } finally {
    logger.close();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
