// 聊天路径链接化渲染回归（2026-12-01 聊天路径预览）：renderMarkdownCached 输出渲染为静态 HTML 后
// 结构断言：裸文本路径/反引号路径/markdown 链接路径 → <a data-file-path> 链接 + 常显图标按钮
// （媒体/文本有图标，目录/无扩展名无图标）；代码块内不链接化；http 链接照旧 target=_blank。
import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderMarkdownCached } from "@/components/chat/markdown";

function html(text: string): string {
  return renderToStaticMarkup(createElement("div", null, renderMarkdownCached(text)));
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("markdown 路径链接化", () => {
  test("裸文本路径 → 链接 + 文本快速查看图标；目录 → 只有链接", () => {
    const out = html("改了 web/src/x.ts 和 src/ 两处");
    expect(count(out, 'data-file-path="web/src/x.ts"')).toBe(1);
    expect(count(out, 'data-file-path="src/"')).toBe(1);
    expect(count(out, 'data-testid="file-path-preview"')).toBe(1);
    expect(out).toContain('data-preview-kind="text"');
    // 原文其余字符保留
    expect(out).toContain("改了");
    expect(out).toContain("两处");
  });

  test("媒体类型 → 预览眼睛图标（图片/音频/视频/PDF 各一）", () => {
    const out = html("图 a.png 不足：看 img/pic.png、audio/clip.mp3、video/v.webm、docs/d.pdf");
    expect(count(out, 'data-testid="file-path-preview"')).toBe(4);
    expect(out).toContain('data-preview-kind="image"');
    expect(out).toContain('data-preview-kind="audio"');
    expect(out).toContain('data-preview-kind="video"');
    expect(out).toContain('data-preview-kind="pdf"');
    expect(out).not.toContain('data-file-path="a.png"');
  });

  test("反引号路径 → 链接（高精度通道）；代码块内不链接化", () => {
    const out = html("见 `server/src/index.ts` 与 `/data/x/y.mp4`\n\n```\nweb/src/x.ts\n```");
    expect(count(out, 'data-file-path="server/src/index.ts"')).toBe(1);
    expect(count(out, 'data-file-path="/data/x/y.mp4"')).toBe(1);
    expect(count(out, 'data-testid="file-path-preview"')).toBe(2);
    // 代码块：<pre> 内仍是 <code> 纯文本，无链接
    expect(out).toMatch(/<pre[^>]*>[\s\S]*web\/src\/x\.ts[\s\S]*<\/pre>/);
    expect(count(out, 'data-file-path="web/src/x.ts"')).toBe(0);
  });

  test("markdown 链接 href 是路径 → 路径链接（标签保留）；http 链接照旧新标签页", () => {
    const out = html("[配置](docs/config.md) 与 [官网](https://example.com/x.png)");
    expect(count(out, 'data-file-path="docs/config.md"')).toBe(1);
    expect(out).toContain(">配置</a>");
    expect(out).toContain('href="https://example.com/x.png" target="_blank"');
    expect(out).not.toContain('data-file-path="https://example.com/x.png"');
  });

  test("列表项内嵌套段落同样链接化；and/or 不认", () => {
    const out = html("- 修改 a/b.txt\n- and/or 说明");
    expect(count(out, 'data-file-path="a/b.txt"')).toBe(1);
    expect(out).not.toContain("data-file-path=\"and/or\"");
  });

  test("句尾标点不进链接；全角标点包夹正常", () => {
    const out = html("已更新 web/src/x.ts。另外见「docs/guide.md」");
    expect(count(out, 'data-file-path="web/src/x.ts"')).toBe(1);
    expect(out).not.toContain('data-file-path="web/src/x.ts。"');
    expect(count(out, 'data-file-path="docs/guide.md"')).toBe(1);
  });
});
