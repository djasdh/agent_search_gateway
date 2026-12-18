import { refreshDeadline } from "../utils/timeout.js";

/** 普通调用绑定请求信号；共享加载内按当前异步上下文取得任务信号。 */
export type ServiceSignal = AbortSignal | (() => AbortSignal);

export function currentSignal(source: ServiceSignal): AbortSignal {
  const signal = typeof source === "function" ? source() : source;
  refreshDeadline(signal);
  return signal;
}
