/** 尽力释放响应体资源：触发取消但不等待底层 cancel 的 Promise，避免拖住截止时间。 */
export function cancelBody(body: ReadableStream<Uint8Array> | null | undefined): void {
  if (!body) return;
  try {
    void body.cancel().catch(() => {});
  } catch {
    /* 忽略取消异常 */
  }
}

export function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => {});
  } catch {
    /* 忽略取消异常 */
  }
  // cancel 只停止读取，不会解除 reader 对响应体的锁。
  try {
    reader.releaseLock();
  } catch {
    /* 清理失败不覆盖原始异常 */
  }
}
