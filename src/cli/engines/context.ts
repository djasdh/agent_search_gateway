/**
 * 引擎命令的只读加载上下文：gateway.yaml / secrets.yaml / searxng settings.yml。
 *
 * 只加载一次，供所有 EngineStore 共用；store 自身不再碰磁盘读取（写入仍由 catalog 落盘）。
 */

import { existsSync } from "node:fs";
import { CliError, EXIT } from "../errors.js";
import { rootPaths as resolveRootPaths } from "../root.js";
import { documentToPlain, readYamlDocument } from "../config/gateway.js";
import { readSearxngEngines } from "../config/searxng.js";
import type { EngineContext, SearxngInstance } from "./types.js";

export { rootPaths } from "../root.js";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 只读 search.sources 中显式配置的 SearXNG 实例；不提供默认地址，也不探测网络。 */
function readSearxngInstances(configPlain: Record<string, unknown>): SearxngInstance[] {
  const search = asRecord(configPlain.search);
  const sources = asRecord(search.sources);
  const instances: SearxngInstance[] = [];
  for (const [id, raw] of Object.entries(sources)) {
    const source = asRecord(raw);
    if (source.type !== "searxng") continue;
    if (typeof source.url !== "string" || !source.url.trim()) continue;
    instances.push({
      id,
      url: source.url.replace(/\/+$/, ""),
      local: id === "searxng",
    });
  }
  return instances;
}

/** 加载引擎读写所需的全部源数据；gateway.yaml 缺失视为未安装。 */
export function loadEngineContext(root: string): EngineContext {
  const paths = resolveRootPaths(root);
  if (!existsSync(paths.config)) {
    throw new CliError("NOT_INSTALLED", EXIT.MISSING, `未找到 gateway.yaml：${paths.config}`);
  }

  const config = readYamlDocument(paths.config);
  const configPlain = documentToPlain(config.doc);
  const secretsDoc = readYamlDocument(paths.secrets);
  const searxngInstances = readSearxngInstances(configPlain);
  const local = searxngInstances.find((instance) => instance.local);
  const first = local ?? searxngInstances[0];

  return {
    paths,
    config,
    configPlain,
    secrets: documentToPlain(secretsDoc.doc),
    searxng: readSearxngEngines(paths.searxngSettings),
    ...(first ? { searxngUrl: first.url } : {}),
    searxngInstances,
  };
}
