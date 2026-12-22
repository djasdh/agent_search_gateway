import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../src/fetch/html2md.js";

describe("htmlToMarkdown", () => {
  it("提取 title", () => {
    const r = htmlToMarkdown("<html><head><title>  Page Title </title></head><body><p>hi</p></body></html>", {
      structural: "clean",
      baseUrl: "https://example.com",
      maxOutputChars: 10000,
    });
    expect(r.title).toBe("Page Title");
  });

  it("head 里的内联脚本不进正文（clean/full 都不进）", () => {
    const html =
      '<html><head><title>T</title><script>var x = "head-script";</script></head>' +
      "<body><article><p>正文</p></article></body></html>";
    for (const structural of ["clean", "full"] as const) {
      const r = htmlToMarkdown(html, { structural, baseUrl: "https://e.com", maxOutputChars: 10000 });
      expect(r.markdown).not.toContain("head-script");
      expect(r.markdown).toContain("正文");
    }
  });

  it("clean 模式移除 nav/footer/script/style/广告容器", () => {
    const html = `
      <html><body>
        <nav>navigation</nav>
        <footer>footer</footer>
        <div class="ad-banner">ad</div>
        <script>evil()</script>
        <style>.x{}</style>
        <article><h1>Content</h1><p>real text</p></article>
      </body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).not.toContain("navigation");
    expect(r.markdown).not.toContain("footer");
    expect(r.markdown).not.toContain("ad");
    expect(r.markdown).not.toContain("evil");
    expect(r.markdown).toContain("Content");
    expect(r.markdown).toContain("real text");
  });

  it("full 模式保留 nav/footer", () => {
    const html = `<html><body><nav>nav text</nav><p>body</p><footer>foot</footer></body></html>`;
    const r = htmlToMarkdown(html, { structural: "full", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).toContain("nav text");
    expect(r.markdown).toContain("foot");
  });

  it("相对 URL 转绝对", () => {
    const html = `<html><body><a href="/about">about</a><img src="img.png"></body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://example.com/docs/", maxOutputChars: 10000 });
    expect(r.markdown).toContain("https://example.com/about"); // 根相对 → 域根
    expect(r.markdown).toContain("https://example.com/docs/img.png"); // 相对 → 相对 base 目录
  });

  it("保留链接/代码块/标题层级", () => {
    const html = `<html><body><h1>H1</h1><pre><code>const x = 1</code></pre><a href="https://x.com">link</a></body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).toContain("# H1");
    expect(r.markdown).toContain("```");
    expect(r.markdown).toContain("[link](https://x.com/)");
  });

  it("超长内容截断", () => {
    const long = "<html><body>" + "<p>word</p>".repeat(5000) + "</body></html>";
    const r = htmlToMarkdown(long, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 200 });
    expect(r.markdown.length).toBeLessThanOrEqual(220);
    expect(r.markdown).toContain("内容已截断");
  });

  it("丢弃 data: URI 图片", () => {
    const html = `<html><body><p>正文</p><img src="data:image/png;base64,${"A".repeat(1000)}"><img src="https://e.com/a.png"></body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).not.toContain("data:image");
    expect(r.markdown).toContain("https://e.com/a.png");
  });

  it("data: URI 图片可由 resolveImage 换成落盘链接", () => {
    const html = `<html><body><img alt="chart" src="data:image/png;base64,AAAA"></body></html>`;
    const r = htmlToMarkdown(html, {
      structural: "clean",
      baseUrl: "https://e.com",
      maxOutputChars: 10000,
      resolveImage: (src) => (src.startsWith("data:image/png") ? "http://127.0.0.1:3000/files/abc" : undefined),
    });
    expect(r.markdown).toContain("![chart](http://127.0.0.1:3000/files/abc)");
    expect(r.markdown).not.toContain("data:image");
  });

  it("clean 不删除 html 根节点（Wikipedia 的 class 命中 [class*='menu']）", () => {
    // 复刻 https://en.wikipedia.org/wiki/HTTP：根节点 class 含 "main-menu"，正文在 article 里
    const html = `<html class="vector-feature-main-menu-pinned-disabled"><head><title>HTTP</title></head><body><article><p>超文本传输协议是一种应用层协议。</p></article></body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://en.wikipedia.org/wiki/HTTP", maxOutputChars: 10000 });
    expect(r.markdown).toContain("超文本传输协议");
    expect(r.contentChars).toBeGreaterThan(0);
  });

  it("clean 仍删除 body 内的 nav", () => {
    const html = `<html><body><nav>menu</nav><article><p>正文</p></article></body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).not.toContain("menu");
    expect(r.markdown).toContain("正文");
    expect(r.contentChars).toBe(2);
  });

  it("clean 误清空时回退到 full（正文容器 class 命中噪音选择器）", () => {
    const html = `<html><body><div class="menu-wrapper"><article><p>正文</p></article></div></body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).toContain("正文");
    expect(r.contentChars).toBe(2);
  });

  it("真正空页仍返回空正文（不靠 full 兜底误报）", () => {
    const emptyBody = htmlToMarkdown(`<html><body><div id="app"></div></body></html>`, {
      structural: "clean",
      baseUrl: "https://e.com",
      maxOutputChars: 10000,
    });
    expect(emptyBody.markdown).toBe("");
    expect(emptyBody.contentChars).toBe(0);

    // 纯 JS 空壳：body 里只有 script，full 兜底不应把脚本源码当正文
    const jsShell = htmlToMarkdown(`<html><body><script>var app = {}</script></body></html>`, {
      structural: "clean",
      baseUrl: "https://e.com",
      maxOutputChars: 10000,
    });
    expect(jsShell.contentChars).toBe(0);
  });

  it("contentChars 统计截断前的正文（不含图片/标题）", () => {
    const html = `<html><head><title>标题</title></head><body><p>正文内容</p><img src="data:image/png;base64,${"A".repeat(5000)}"></body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 2 });
    expect(r.contentChars).toBe(4);
    expect(r.markdown.length).toBeLessThan(20);
  });

  it("clean 优先取 MDN 风格 main 正文，不带上侧栏导航", () => {
    const html = `<!doctype html>
      <html lang="en">
      <head><title>AbortSignal.timeout() - Web APIs | MDN</title></head>
      <body>
        <div class="reference-layout">
          <div class="reference-layout__left">
            <a href="/en-US/docs/Web/API">Web APIs</a>
            <ul>
              <li><a href="/en-US/docs/Web/API/AbortSignal">AbortSignal</a></li>
              <li><a href="/en-US/docs/Web/API/AbortController">AbortController</a></li>
            </ul>
            <span>语言切换：English / 中文</span>
          </div>
          <main id="content" class="main-page-content" role="main">
            <h1>AbortSignal.timeout()</h1>
            <p>The <code>AbortSignal.timeout()</code> static method returns an <code>AbortSignal</code> that aborts after a timeout.</p>
            <h2>Examples</h2>
            <p>See the <a href="/en-US/docs/Web/API/AbortSignal/timeout_static#examples">examples</a> for details.</p>
          </main>
        </div>
        <footer>footer text</footer>
      </body>
      </html>`;
    const r = htmlToMarkdown(html, {
      structural: "clean",
      baseUrl: "https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static",
      maxOutputChars: 10000,
    });
    expect(r.title).toBe("AbortSignal.timeout() - Web APIs | MDN");
    expect(r.markdown).toContain("# AbortSignal.timeout()");
    expect(r.markdown).toContain("static method returns");
    expect(r.markdown).toContain("## Examples");
    expect(r.markdown).toContain(
      "[examples](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static#examples)",
    );
    expect(r.markdown).not.toContain("AbortController");
    expect(r.markdown).not.toContain("语言切换");
    expect(r.contentChars).toBeGreaterThan(0);
  });

  it("clean 的 main 为空时回退既有正文逻辑", () => {
    const html = `
      <html><body>
        <main>   </main>
        <div class="page-body">
          <h1>真实标题</h1>
          <p>真实正文</p>
          <a href="/next">下一页</a>
        </div>
      </body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).toContain("# 真实标题");
    expect(r.markdown).toContain("真实正文");
    expect(r.markdown).toContain("[下一页](https://e.com/next)");
  });

  it("clean 的 role=main 优先于外围 article，空 main 时回退到 article", () => {
    const roleHtml = `
      <html><body>
        <div class="layout-nav"><a href="/docs">侧栏文档</a></div>
        <div role="main"><h1>角色正文</h1><p>主要内容</p></div>
        <article><h2>外围卡片</h2><p>相关内容</p></article>
      </body></html>`;
    const roleResult = htmlToMarkdown(roleHtml, {
      structural: "clean",
      baseUrl: "https://e.com",
      maxOutputChars: 10000,
    });
    expect(roleResult.markdown).toContain("# 角色正文");
    expect(roleResult.markdown).toContain("主要内容");
    expect(roleResult.markdown).not.toContain("侧栏文档");
    expect(roleResult.markdown).not.toContain("外围卡片");

    const articleHtml = `
      <html><body>
        <main></main>
        <div class="page-body"><p>正文在 article 外</p></div>
        <article><h2>文章标题</h2><p>文章正文</p></article>
      </body></html>`;
    const articleResult = htmlToMarkdown(articleHtml, {
      structural: "clean",
      baseUrl: "https://e.com",
      maxOutputChars: 10000,
    });
    expect(articleResult.markdown).toContain("## 文章标题");
    expect(articleResult.markdown).toContain("文章正文");
    expect(articleResult.markdown).not.toContain("正文在 article 外");
  });

  it("clean 保留多个 article 列表及其标题与链接", () => {
    const html = `
      <html><body>
        <div class="reference-layout__left"><a href="/archive">归档侧栏</a></div>
        <section class="listing">
          <article><h2>第一篇</h2><p>摘要一</p><a href="/posts/1">阅读一</a></article>
          <article><h2>第二篇</h2><p>摘要二</p><a href="/posts/2">阅读二</a></article>
        </section>
      </body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).toContain("## 第一篇");
    expect(r.markdown).toContain("## 第二篇");
    expect(r.markdown).toContain("摘要一");
    expect(r.markdown).toContain("摘要二");
    expect(r.markdown).toContain("[阅读一](https://e.com/posts/1)");
    expect(r.markdown).toContain("[阅读二](https://e.com/posts/2)");
    expect(r.markdown).not.toContain("归档侧栏");
  });

  it("clean 在无 main/article 时保留原有正文提取", () => {
    const html = `
      <html><body>
        <div class="content"><h1>普通页面</h1><p>普通正文</p><a href="/more">更多</a></div>
      </body></html>`;
    const r = htmlToMarkdown(html, { structural: "clean", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).toContain("# 普通页面");
    expect(r.markdown).toContain("普通正文");
    expect(r.markdown).toContain("[更多](https://e.com/more)");
  });

  it("full 模式保持完整结构，不裁剪到 main/article", () => {
    const html = `
      <html><head><title>Full Page</title></head><body>
        <div class="reference-layout__left"><a href="/docs">侧栏导航</a></div>
        <main><h1>主区域标题</h1><p>主区域正文</p></main>
        <article><h2>文章区</h2><p>文章正文</p></article>
      </body></html>`;
    const r = htmlToMarkdown(html, { structural: "full", baseUrl: "https://e.com", maxOutputChars: 10000 });
    expect(r.markdown).toContain("侧栏导航");
    expect(r.markdown).toContain("# 主区域标题");
    expect(r.markdown).toContain("主区域正文");
    expect(r.markdown).toContain("## 文章区");
    expect(r.markdown).toContain("文章正文");
  });
});
