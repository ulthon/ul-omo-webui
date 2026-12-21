// @ts-nocheck
// 悬停小窗内容（2026-12-19）：按 stat 结果分流——目录一句话、不存在一句话、文本拉前 32KB 显示前 40 行（带
// maxBytes 参数）、图片直接给 inline 地址、PDF 只列类型。悬停触发与翻转到上方在真浏览器验证，这里直渲染
// HoverCardBody。环境：@happy-dom 全局注册 + createRoot/act，fetch 桩按 path 分发 stat / file。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { HoverCardBody } = await import("../path-hover-card");
const { resetInlineBusts } = await import("@/lib/preview-inline-bust");
const { t } = await import("@/i18n/i18n");

const calls: string[] = [];
const originalFetch = globalThis.fetch;
let root = null;
let container = null;

async function renderBody(props) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(HoverCardBody, props));
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function stubFetch(input) {
  const url = typeof input === "string" ? input : input.url;
  calls.push(url);
  const u = new URL(url, "http://x");
  const path = decodeURIComponent(u.searchParams.get("path") ?? "");
  const headers = { "content-type": "application/json" };
  if (url.includes("/api/fs/abs/stat")) {
    const kind = path.endsWith("/dir") ? "directory" : path.endsWith("/missing") ? "missing" : "file";
    if (kind === "missing") return Promise.resolve(new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404, headers }));
    return Promise.resolve(new Response(JSON.stringify({ path, real: path, kind, size: 12, mtimeNs: "1" }), { status: 200, headers }));
  }
  return Promise.resolve(
    new Response(JSON.stringify({ project: "/p1", path, size: 2, mtimeNs: "1", truncated: false, binary: false, content: "line1\nline2\nline3" }), { status: 200, headers }),
  );
}

beforeEach(() => {
  calls.length = 0;
  globalThis.fetch = stubFetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  resetInlineBusts();
  if (root) {
    await act(async () => root.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe("悬停小窗内容", () => {
  test("文本文件：stat 后拉前 32KB（maxBytes 参数）显示内容，头部有大小与“点击打开”", async () => {
    await renderBody({ target: { kind: "project", project: "/p1", path: "docs/a.txt" }, display: "/p1/docs/a.txt", preview: "text" });
    expect(calls.map((u) => decodeURIComponent(u))).toEqual(["/api/fs/abs/stat?path=/p1/docs/a.txt", "/api/fs/file?project=/p1&path=docs/a.txt&maxBytes=32768"]);
    const text = container.querySelector('[data-testid="path-hover-text"]');
    expect(text?.textContent).toContain("line2");
    expect(container.textContent).toContain("12 B");
  });

  test("目录：一句话，不拉内容；不存在：路径不可访问文案", async () => {
    await renderBody({ target: { kind: "absolute", path: "/x/dir" }, display: "/x/dir", preview: "text" });
    expect(container.querySelector('[data-testid="path-hover-note"]')?.textContent).toContain("目录");
    await act(async () => root.unmount());
    container.remove();
    await renderBody({ target: { kind: "absolute", path: "/x/missing" }, display: "/x/missing", preview: "text" });
    expect(container.querySelector('[data-testid="path-hover-note"]')?.textContent).toContain("/x/missing");
    expect(calls.filter((u) => u.includes("/api/fs/abs/file"))).toEqual([]);
  });

  test("图片：直接给 inline 地址（平时不带参数）不发文本请求；小窗刷新钮给该文件换新参数；PDF：只列类型", async () => {
    const { api } = await import("@/lib/api");
    const urlSpy = vi.spyOn(api, "fsDownloadUrl");
    await renderBody({ target: { kind: "project", project: "/p1", path: "docs/a.png" }, display: "/p1/docs/a.png", preview: "image" });
    expect(urlSpy).toHaveBeenLastCalledWith("/p1", "docs/a.png", { inline: true, bust: undefined });
    await act(async () => {
      container.querySelector('[data-testid="path-hover-reload"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(urlSpy).toHaveBeenLastCalledWith("/p1", "docs/a.png", { inline: true, bust: expect.stringMatching(/^[0-9]+$/) });
    urlSpy.mockRestore();
    // happy-dom 加载不了真图：img onError 后显示“无法解码”占位，这里断言不发文本请求与占位存在
    expect(calls.map((u) => decodeURIComponent(u))).toEqual(["/api/fs/abs/stat?path=/p1/docs/a.png"]);
    expect(container.querySelector('[data-testid="path-hover-note"]')?.textContent).toContain(t("filePath.preview.decode"));
    await act(async () => root.unmount());
    container.remove();
    await renderBody({ target: { kind: "absolute", path: "/x/a.pdf" }, display: "/x/a.pdf", preview: "pdf" });
    expect(container.querySelector('[data-testid="path-hover-meta"]')?.textContent).toContain("PDF");
  });
});
