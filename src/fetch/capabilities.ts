import type { FetchCapability } from "./plugins/types.js";

export const BUILTIN_FETCH_SOURCE_ID = "builtin:web";

/** 通用 URL 抓取按响应内容分派，能力名不是 fetch 的调用参数。 */
export const builtinFetchCapabilities: readonly FetchCapability[] = [
  {
    name: "html",
    description: "提取网页正文并转换为 Markdown，支持浏览器渲染动态页面",
    aliases: ["阅读网页", "网页正文", "Markdown"],
  },
  {
    name: "text",
    description: "读取 URL 返回的纯文本、JSON、CSV 或 XML",
    aliases: ["纯文本", "JSON", "CSV", "XML"],
  },
  {
    name: "pdf",
    description: "提取 PDF 文档的文本层；没有可提取的正文时保存文件",
    aliases: ["读取 PDF", "PDF 正文"],
  },
  {
    name: "binary",
    description: "下载图片等二进制文件，返回本地路径和下载链接",
    aliases: ["下载文件", "保存图片"],
  },
];
