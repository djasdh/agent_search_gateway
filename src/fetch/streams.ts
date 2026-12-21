import { abortError, raceWithAbort, type DeadlineHandle } from "../utils/timeout.js";

type ReadDeadline = Pick<DeadlineHandle, "expired" | "timedOut" | "signal">;

export interface BoundedReadResult {
  buf: Buffer;
  truncated: boolean;
}

function ensureReadActive(deadline: ReadDeadline): void {
  if (deadline.expired()) throw abortError(deadline.timedOut());
}

async function readBoundedChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  deadline: ReadDeadline,
  overflowError: (() => Error) | undefined,
): Promise<BoundedReadResult> {
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    ensureReadActive(deadline);
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    ensureReadActive(deadline);
    received += value.byteLength;
    if (received > limit) {
      if (overflowError) throw overflowError();
      ensureReadActive(deadline);
      chunks.push(value.subarray(0, Math.max(0, limit - (received - value.byteLength))));
      return { buf: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(value);
  }
  ensureReadActive(deadline);
  return { buf: Buffer.concat(chunks), truncated: false };
}

/** 在统一期限内读取响应流并在 finally 释放 reader；超限可截断或抛出调用方错误。 */
export async function readBoundedResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  deadline: ReadDeadline,
  overflowError?: () => Error,
): Promise<BoundedReadResult> {
  try {
    return await raceWithAbort(
      readBoundedChunks(reader, limit, deadline, overflowError),
      deadline.signal,
      deadline.timedOut,
    );
  } finally {
    cancelReader(reader);
  }
}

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
