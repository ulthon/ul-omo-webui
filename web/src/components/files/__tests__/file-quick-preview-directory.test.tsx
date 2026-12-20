// @ts-nocheck
// 快速预览左右切换切到目录项（2026-12-20）：服务端回 not_a_file 时框内显示目录占位，弹框不关、不弹 toast、
// 不自动定位面板，左右切换不中断；头部「在面板中打开」带上目录标记（面板只进目录不读内容）。
// 环境：@happy-dom 全局注册 + createRoot/act，portal 渲染进 document.body，断言查全文档；fetch 桩按 path 分发。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FileQuickPreview } = await import("../file-quick-preview");
const { useUiStore } = await import("@/stores/ui");
const { makeQuickPreviewRequest } = await import("@/lib/file-target");
const { usePreviewHistoryStore } = await import("@/stores/preview-history");

const DIR = { target: { kind: "project", project: "/p1", path: "docs/dir" }, display: "/p1/docs/dir", preview: "text", entryId: "e1" };
const OK = { target: { kind: "project", project: "/p1", path: "docs/ok.txt" }, display: "/p1/docs/ok.txt", preview: "text", entryId: "e2" };

const originalFetch = globalThis.fetch;
const JSON_HEADERS = { "content-type": "application/json" };

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountPreview() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(FileQuickPreview));
  });
  return { root, container };
}

function byId(id: string): Element | null {
  return document.body.querySelector(`[data-testid="${id}"]`);
}

async function click(id: string) {
  const el = byId(id);
  expect(el, id).not.toBeNull();
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
}

beforeEach(() => {
  globalThis.fetch = (input: unknown) => {
    const url = typeof input === "string" ? input : input.url;
    const path = decodeURIComponent(new URL(url, "http://x").searchParams.get("path") ?? "");
    if (path === "docs/dir") {
      return Promise.resolve(new Response(JSON.stringify({ error: { code: "not_a_file", message: "不是常规文件" } }), { status: 400, headers: JSON_HEADERS }));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ project: "/p1", path, size: 2, mtimeNs: "1", truncated: false, binary: false, content: "ok content" }), { status: 200, headers: JSON_HEADERS }),
    );
  };
  useUiStore.setState({ quickPreview: null, toasts: [], fileReveal: null });
  usePreviewHistoryStore.setState({ last: null });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  useUiStore.setState({ quickPreview: null });
});

describe("预览框左右切换切到目录项", () => {
  test("切到目录：框内显示目录占位，弹框不关、不弹 toast、不自动定位面板；切回文件内容正常", async () => {
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [OK, DIR], index: 0 }, null, 1, "message", null) });
    const { root, container } = await mountPreview();
    try {
      await settle();
      expect(byId("file-quick-preview-text")?.textContent).toContain("ok content");
      await click("file-quick-preview-next");
      expect(byId("file-quick-preview-directory")).not.toBeNull();
      expect(useUiStore.getState().quickPreview).not.toBeNull();
      expect(useUiStore.getState().toasts).toEqual([]);
      expect(useUiStore.getState().fileReveal).toBeNull();
      await click("file-quick-preview-prev");
      expect(byId("file-quick-preview-text")?.textContent).toContain("ok content");
      await click("file-quick-preview-next");
      expect(byId("file-quick-preview-directory")).not.toBeNull();
      // 头部「在面板中打开」：带目录标记（面板只进目录不读内容），此时才关框
      await click("file-quick-preview-reveal");
      expect(useUiStore.getState().fileReveal?.isDirectory).toBe(true);
      expect(useUiStore.getState().fileReveal?.target).toEqual(DIR.target);
      expect(useUiStore.getState().quickPreview).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  test("先切到目录再切回文件后点「在面板中打开」：不带目录标记", async () => {
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [OK, DIR], index: 0 }, null, 1, "message", null) });
    const { root, container } = await mountPreview();
    try {
      await settle();
      await click("file-quick-preview-next");
      expect(byId("file-quick-preview-directory")).not.toBeNull();
      await click("file-quick-preview-prev");
      expect(byId("file-quick-preview-text")?.textContent).toContain("ok content");
      await click("file-quick-preview-reveal");
      expect(useUiStore.getState().fileReveal?.isDirectory).toBeUndefined();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
