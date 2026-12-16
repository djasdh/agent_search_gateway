/**
 * 搜索耗时打点采集：在服务层直接调用 createSearchService，采集 SearchMetrics。
 *
 * 用法（仓库根目录）：
 *   set -a; . ~/.config/agent-search/secrets.env; set +a
 *   npx tsx scripts/bench-timing.ts
 *   npx tsx scripts/bench-timing.ts --rounds=20  # 同一服务每轮并发 5 条，共 20 轮
 *   加 --distinct 每轮换词并保留配置中的缓存，最多 20 轮。
 *
 * 产物：
 *   - stdout：每次运行的 JSON 行（前缀 RUN）+ 摘要
 *   - /tmp/opencode/search-metrics.jsonl：原始指标
 *
 * 说明：为测「搜索路径」本身，结果缓存 TTL 置 -1（等价禁用）；
 * 冷/热语料分别用独立临时 sqlite-vec 库，避免受线上 data/corpus/corpus.db 影响。
 */
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/settings/index.js";
import { buildDomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createEmbeddingProvider } from "../src/search/embedding/provider.js";
import { createCorpusStore } from "../src/search/embedding/store.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";

const OUT_DIR = "/tmp/opencode";
const OUT_JSONL = join(OUT_DIR, "search-metrics.jsonl");

interface QuerySpec {
  id: string;
  query: string;
  language?: string;
  categories?: string;
}

const QUERIES: QuerySpec[] = [
  { id: "zh-quantum", query: "量子计算最新突破", language: "zh-CN" },
  { id: "zh-python-csv", query: "Python 读取 CSV 文件的几种方法", language: "zh-CN" },
  { id: "en-react", query: "React server components explained", language: "en" },
  { id: "en-sqlitevec", query: "sqlite-vec knn vector search performance", language: "en" },
  { id: "news-nvidia", query: "NVIDIA latest earnings", language: "en", categories: "news" },
];

const COLD_REPS = 2;
// 每列沿用首轮的语言和类别，避免更换查询后改变流量比例。
const EXTRA_QUERIES = [
  ["钙钛矿太阳能电池效率", "Python 合并多个 Excel 文件", "Vue composition API examples", "PostgreSQL index tuning", "AMD quarterly results"],
  ["可控核聚变研究进展", "Python 异步任务取消", "Svelte stores tutorial", "Redis persistence options", "Microsoft cloud revenue"],
  ["火星探测任务进展", "Python 列表去重保序", "Angular signals guide", "DuckDB parquet performance", "Apple product launches"],
  ["深海探测器工作原理", "Python 解析 JSON 数据", "Next.js route handlers", "MySQL slow query log", "Tesla delivery numbers"],
  ["固态电池量产进展", "Python 绘制折线图", "CSS container queries", "MongoDB aggregation pipeline", "Alphabet earnings"],
  ["引力波探测最新发现", "Python 读取 YAML 配置", "WebGPU browser support", "ClickHouse query optimization", "TSMC chip production"],
  ["脑机接口临床研究", "Python 虚拟环境管理", "React suspense examples", "SQLite WAL mode", "Amazon cloud investment"],
  ["高温超导研究进展", "Python 时间戳转换", "TypeScript generics tutorial", "Kafka consumer lag", "SpaceX satellite launch"],
  ["月球样品研究成果", "Python 日志文件轮转", "WebAssembly memory model", "Elasticsearch vector search", "NASA moon mission"],
  ["海上风力发电技术", "Python 生成 PDF 文档", "Node.js event loop", "Cassandra partition keys", "Intel semiconductor news"],
  ["碳捕集技术应用", "Python 读取大文件", "Vite build configuration", "Postgres vacuum settings", "Meta AI infrastructure"],
  ["水稻育种技术进展", "Python 字典排序", "JavaScript structured clone", "RocksDB write amplification", "Samsung memory chips"],
  ["低轨卫星通信原理", "Python 单元测试入门", "Service worker caching", "Grafana dashboard examples", "Disney streaming earnings"],
  ["光量子芯片研究", "Python 正则表达式分组", "HTML dialog accessibility", "Prometheus histogram quantile", "Netflix quarterly results"],
  ["地热能开发利用", "Python 图片批量缩放", "Browser rendering pipeline", "RabbitMQ message ordering", "Oracle data centers"],
  ["海水淡化技术成本", "Python 解压 zip 文件", "React hydration errors", "Pandas dataframe indexing", "Toyota electric vehicles"],
  ["韦布望远镜最新发现", "Python 命令行参数解析", "Docker compose networking", "Apache Spark shuffle tuning", "Boeing aircraft deliveries"],
  ["可降解塑料研究进展", "Python 计算文件哈希", "Rust async traits", "Kubernetes storage classes", "Qualcomm earnings"],
  ["氢燃料电池工作原理", "Python 处理缺失值", "Go context cancellation", "Linux filesystem benchmarks", "Sony gaming revenue"],
];
const HOT_WARMUP = 1;
const HOT_REPS = 3;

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
  const semantic = !roundsArg || (embedding.enabled && settings.corpus.enabled);
  const provider = semantic ? createEmbeddingProvider(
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
  ) : null;
  const pr = await provider?.probe();
  if (pr && (!pr.ok || !pr.dim)) throw new Error(`embedding 探针失败: ${pr.detail}`);
  const dim = pr?.dim ?? 0;
  const namespace = provider ? `${provider.name}:${provider.model}@${dim}` : "关闭";
  console.log(`语义层=${namespace} maxResults=${settings.search.max_results}`);

  const domainFilter = buildDomainFilter(
    settings.ad_filter.enabled,
    settings.ad_filter.level,
    settings.ad_filter.extra_domains,
    settings.ad_filter.hosts_file,
    settings.ad_filter.allowlist,
  );
  // 禁用结果缓存：TTL=-1 → 每次 get 必过期（测搜索路径本身）
  const benchSearch = distinct ? settings.search : { ...settings.search, cache_ttl_ms: -1 };

  const tmpRoot = mkdtempSync(join(OUT_DIR, "searchbench-"));
  const all: Array<Record<string, unknown>> = [];
  const lines: string[] = [];

  const makeCorpus = (name: string) => {
    const dir = join(tmpRoot, name);
    mkdirSync(dir, { recursive: true });
    return createCorpusStore(
      { path: join(dir, "corpus.db"), namespace, dim, ttlMs: settings.corpus.ttl_ms },
      logger,
    );
  };

  const makeService = (
    corpus: ReturnType<typeof makeCorpus> | null,
    metricsSink: (m: SearchMetrics) => void,
  ) =>
    createSearchService(
      {
        search: benchSearch,
        rerank: settings.rerank,
        searxng: settings.searxng,
        saucenao_api_key: secrets.search.reverse_image.saucenao.api_key,
        deepseek_api_key: secrets.search.deepseek.api_key,
      },
      domainFilter,
      logger,
      {
        embeddingProvider: provider,
        corpus,
        recallK: settings.corpus.recall_k,
        metricsSink,
      },
    );

  if (roundsArg) {
    const rounds = Number(roundsArg.split("=")[1]);
    if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("轮数须为正整数");
    if (distinct && rounds > EXTRA_QUERIES.length + 1) throw new Error("独立查询最多 20 轮");
    const corpus = provider ? makeCorpus("shared") : null;
    if (provider && !corpus) throw new Error("语料库初始化失败");
    const out = join(OUT_DIR, `search-rounds-${Date.now()}.jsonl`);
    console.log(`并发槽=${benchSearch.max_concurrent} 输出=${out}`);
    // 每轮查询词唯一，整轮完成才清空，避免并发完成顺序影响归属。
    const metrics = new Map<string, SearchMetrics>();
    const svc = makeService(corpus, (m) => metrics.set(m.query, m));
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
      corpus?.close();
      rmSync(tmpRoot, { recursive: true, force: true });
      logger.close();
    }
    return;
  }

  const runOnce = async (
    corpus: NonNullable<ReturnType<typeof makeCorpus>>,
    spec: QuerySpec,
    label: string,
  ): Promise<SearchMetrics | null> => {
    let captured: SearchMetrics | null = null;
    const svc = makeService(corpus, (m) => { captured = m; });
    await svc.search({
      query: spec.query,
      language: spec.language,
      categories: spec.categories,
      numResults: settings.search.max_results,
    });
    if (captured) {
      const rec = { label, ...(captured as SearchMetrics) };
      all.push(rec);
      lines.push(`RUN ${JSON.stringify(rec)}`);
    }
    return captured;
  };

  for (const spec of QUERIES) {
    // ---- 冷语料：每个 rep 一个全新空库 ----
    for (let r = 0; r < COLD_REPS; r++) {
      const corpus = makeCorpus(`cold-${spec.id}-${r}`);
      if (!corpus) throw new Error("语料库初始化失败");
      await runOnce(corpus, spec, "cold");
      corpus.close();
    }
    // ---- 热语料：预跑一次填充，再计 3 次 ----
    const hot = makeCorpus(`hot-${spec.id}`);
    if (!hot) throw new Error("语料库初始化失败");
    for (let w = 0; w < HOT_WARMUP; w++) await runOnce(hot, spec, "hot-warmup");
    for (let r = 0; r < HOT_REPS; r++) await runOnce(hot, spec, "hot");
    hot.close();
  }

  writeFileSync(OUT_JSONL, lines.join("\n") + "\n");
  for (const l of lines) console.log(l);
  console.log(`\nwrote ${OUT_JSONL} (${all.length} runs)`);
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  logger.close();
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
