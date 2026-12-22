/** 统一错误码：返回给 agent 的 text 以 [CODE] 前缀开头，便于程序化判断重试/放弃。 */

export const ErrorCodes = {
  // search
  SEARCH_TIMEOUT: "SEARCH_TIMEOUT",
  SEARCH_UPSTREAM: "SEARCH_UPSTREAM",
  /** 搜索源需要登录/鉴权失效：不可自动恢复，应按提示登录后重试。 */
  SEARCH_AUTH_REQUIRED: "SEARCH_AUTH_REQUIRED",
  SEARCH_INVALID: "SEARCH_INVALID",
  SEARCH_PAGE_NOT_FOUND: "SEARCH_PAGE_NOT_FOUND",
  SEARCH_PAGE_OUT_OF_RANGE: "SEARCH_PAGE_OUT_OF_RANGE",
  SEARCH_PAGE_STORAGE: "SEARCH_PAGE_STORAGE",
  // fetch
  FETCH_TIMEOUT: "FETCH_TIMEOUT",
  FETCH_BLOCKED: "FETCH_BLOCKED",
  /** 保留：早期"只支持网页"时代的错误；现在非 HTML 会按类型分派，不再产生。 */
  FETCH_NOT_HTML: "FETCH_NOT_HTML",
  /** 产物无法处理（如插件返回不可识别内容）。 */
  FETCH_UNSUPPORTED_TYPE: "FETCH_UNSUPPORTED_TYPE",
  /** 文件超过 fetch.max_download_bytes 上限。 */
  FETCH_TOO_LARGE: "FETCH_TOO_LARGE",
  FETCH_RENDER_FAIL: "FETCH_RENDER_FAIL",
  /** 目标站返回非 2xx（4xx/5xx/304/重定向超限）；429 可稍后重试，其余通常不可重试。 */
  FETCH_HTTP_STATUS: "FETCH_HTTP_STATUS",
  FETCH_NETWORK: "FETCH_NETWORK",
  FETCH_INVALID_URL: "FETCH_INVALID_URL",
  FETCH_SOURCE_INVALID: "FETCH_SOURCE_INVALID",
  /** 对象引用不接受 URL 抓取参数（max_chars / render / source），或试图覆盖 web@ 内置路由。 */
  FETCH_PARAM_INVALID: "FETCH_PARAM_INVALID",
  // publish (Python 本地产物发布)
  PUBLISH_NOT_FOUND: "PUBLISH_NOT_FOUND",
  PUBLISH_OUTSIDE_CWD: "PUBLISH_OUTSIDE_CWD",
  PUBLISH_NOT_REGULAR_FILE: "PUBLISH_NOT_REGULAR_FILE",
  PUBLISH_TOO_LARGE: "PUBLISH_TOO_LARGE",
  PUBLISH_FAILED: "PUBLISH_FAILED",
  // browser
  BROWSER_UNAVAILABLE: "BROWSER_UNAVAILABLE",
  BROWSER_ERROR: "BROWSER_ERROR",
} as const;

/** 给错误文本加 [CODE] 前缀（仅当没有前缀时）。插件可传自定义错误码。 */
export function withCode(code: string, text: string): string {
  if (text.startsWith("[")) return text;
  return `[${code}] ${text}`;
}
