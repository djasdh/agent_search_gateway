/** 统一的超时控制：setTimeout + AbortController；调用方在 finally 中 dispose()。 */
export function isAbortLikeError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function startTimeout(timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const delay = Number.isFinite(timeoutMs) ? Math.max(1, Math.ceil(timeoutMs)) : 1;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, delay);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => clearTimeout(timer),
  };
}
