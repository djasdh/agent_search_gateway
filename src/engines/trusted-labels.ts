/** 适配器私有可信来源通道：仅用于同进程内把真实引擎标签交给执行器。 */

import type { GatewaySearchResult } from "./provider.js";

const labelsByResult = new WeakMap<object, string[][]>();

/** 由适配器在返回结果前登记真实子引擎标签；不通过展示字段回读。 */
export function registerEngineLabels(
  result: GatewaySearchResult,
  labels: string[][],
): void {
  labelsByResult.set(
    result,
    labels.map((row) => row.filter((label): label is string => typeof label === "string")),
  );
}

/** 执行器在结果校验前读取当前原始结果的可信标签副本。 */
export function engineLabelsFor(
  result: GatewaySearchResult,
): string[][] | undefined {
  const labels = labelsByResult.get(result);
  return labels?.map((row) => [...row]);
}
