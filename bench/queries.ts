/**
 * 5×20 标准查询集（从 scripts/bench-timing.ts 提取为共享模块）。
 *
 * 第 1 轮使用 QUERIES 的 5 条基础查询；后续 19 轮按列替换为 EXTRA_QUERIES，
 * 每列沿用首轮的语言与类别（2 条中文通用、2 条英文通用、1 条英文新闻）。
 * 脚本与测试设施都从这里取查询，避免维护两份数据集。
 */

import { sha256Hex } from "./util.js";

export interface QuerySpec {
  id: string;
  query: string;
  language?: string;
  categories?: string;
}

export const QUERIES: QuerySpec[] = [
  { id: "zh-quantum", query: "量子计算最新突破", language: "zh-CN" },
  { id: "zh-python-csv", query: "Python 读取 CSV 文件的几种方法", language: "zh-CN" },
  { id: "en-react", query: "React server components explained", language: "en" },
  { id: "en-sqlitevec", query: "sqlite-vec knn vector search performance", language: "en" },
  { id: "news-nvidia", query: "NVIDIA latest earnings", language: "en", categories: "news" },
];

export const EXTRA_QUERIES = [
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
] as const;

export const STANDARD_ROUNDS = EXTRA_QUERIES.length + 1;
export const QUERIES_PER_ROUND = QUERIES.length;
export const STANDARD_DATASET_VERSION = "timing-5x20-v1";

export interface DatasetQuery extends QuerySpec {
  /** 本次运行内的稳定请求标识（round/slot 轮换后仍唯一可核对）。 */
  requestId: string;
  round: number;
  slot: number;
  column: number;
  columnId: string;
  queryId: string;
}

export interface BenchmarkDataset {
  version: string;
  rounds: number;
  queriesPerRound: number;
  queries: DatasetQuery[];
  digest: string;
}

function validateStandardRounds(rounds: number): void {
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > STANDARD_ROUNDS) {
    throw new Error(`轮数须为 1..${STANDARD_ROUNDS} 的整数`);
  }
}

function buildDatasetQuery(roundIndex: number, slot: number): DatasetQuery {
  const column = (roundIndex + slot) % QUERIES_PER_ROUND;
  const base = QUERIES[column]!;
  const query = roundIndex === 0 ? base.query : EXTRA_QUERIES[roundIndex - 1]![column]!;
  const queryId = `${base.id}#${roundIndex + 1}`;
  return {
    id: base.id,
    queryId,
    requestId: `${queryId}@slot${slot}`,
    round: roundIndex + 1,
    slot,
    column,
    columnId: base.id,
    query,
    ...(base.language !== undefined ? { language: base.language } : {}),
    ...(base.categories !== undefined ? { categories: base.categories } : {}),
  };
}

function buildStandardQueries(rounds: number): DatasetQuery[] {
  const queries: DatasetQuery[] = [];
  for (let r = 0; r < rounds; r++) {
    for (let slot = 0; slot < QUERIES_PER_ROUND; slot++) {
      queries.push(buildDatasetQuery(r, slot));
    }
  }
  return queries;
}

function standardDatasetDigest(
  version: string,
  rounds: number,
  queries: readonly DatasetQuery[],
): string {
  return sha256Hex(
    JSON.stringify({
      version,
      rounds,
      queriesPerRound: QUERIES_PER_ROUND,
      queries: queries.map((q) => ({
        requestId: q.requestId,
        queryId: q.queryId,
        round: q.round,
        slot: q.slot,
        column: q.column,
        query: q.query,
        language: q.language ?? "",
        categories: q.categories ?? "",
      })),
    }),
  );
}

export function buildStandardDataset(rounds = STANDARD_ROUNDS): BenchmarkDataset {
  validateStandardRounds(rounds);
  const queries = buildStandardQueries(rounds);
  const version = rounds === STANDARD_ROUNDS ? STANDARD_DATASET_VERSION : `${STANDARD_DATASET_VERSION}:${rounds}rounds`;
  const digest = standardDatasetDigest(version, rounds, queries);
  return { version, rounds, queriesPerRound: QUERIES_PER_ROUND, queries, digest };
}

/** 单源诊断只记录查询摘要，不把完整查询词写进清单/记录。 */
export function singleQueryDataset(query: string): BenchmarkDataset {
  const digest = sha256Hex(JSON.stringify({ version: "single-query-v1", query }));
  return { version: "single-query-v1", rounds: 1, queriesPerRound: 1, queries: [], digest };
}

export function queryDigest(query: string): string {
  return sha256Hex(query);
}

export function categoryKey(categories: string | undefined): string {
  const parts = (categories ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c.length > 0);
  if (parts.length === 0) return "general";
  return [...new Set(parts)].sort().join("+");
}
