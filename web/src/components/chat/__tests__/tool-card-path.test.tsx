// @ts-nocheck
// 工具卡片头部的路径接入预览（2026-12-18）：read/write/edit/multi_edit/ls 的 path 参数渲染成可点 + 可悬停的
// role=link 元素（data-testid=tool-card-path、带 data-file-path）；glob/grep 等头部不是路径的不接。
// 服务端渲染（renderToStaticMarkup）形态：悬停小窗的 Trigger 只渲染触发元素本身，Portal 内容不进标记。
import { describe, expect, test, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { createElement } = await import("react");
const { ToolCard } = await import("../tool-card");
const { useMessagesStore } = await import("@/stores/messages");

const SID = "qa-tool-card-path";

function render(name: string, args: unknown): string {
  return renderToStaticMarkup(createElement(ToolCard, { sessionId: SID, toolCallId: "tc-path", name, args, live: false }));
}

afterEach(() => {
  useMessagesStore.getState().clearSession(SID);
});

describe("工具卡片路径可点", () => {
  test("read / write / edit / ls：path 渲染为 role=link", () => {
    for (const name of ["read", "write", "edit", "multi_edit", "ls"]) {
      const html = render(name, { path: "web/src/lib/api.ts" });
      expect(html).toContain('data-testid="tool-card-path"');
      expect(html).toContain('role="link"');
      expect(html).toContain('data-file-path="web/src/lib/api.ts"');
      expect(html).toContain(">web/src/lib/api.ts</span>");
    }
  });

  test("glob / grep / bash：头部不是路径，不接链接", () => {
    const grep = render("grep", { pattern: "foo", path: "src" });
    expect(grep).not.toContain('data-testid="tool-card-path"');
    const bash = render("bash", { command: "cat /etc/hosts" });
    expect(bash).not.toContain('data-testid="tool-card-path"');
  });

  test("read 缺 path 或 path 为空：按原摘要兜底，不接链接", () => {
    expect(render("read", {})).not.toContain('data-testid="tool-card-path"');
    expect(render("read", { path: "  " })).not.toContain('data-testid="tool-card-path"');
  });

  test("单段文件名也认（裸文本正则不认的形态）", () => {
    const html = render("read", { path: "package.json" });
    expect(html).toContain('data-testid="tool-card-path"');
    expect(html).toContain('data-file-path="package.json"');
  });
});
