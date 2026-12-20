// @ts-nocheck
// 快速预览遇到不存在的文本文件（2026-12-18）：错误文案在预览框内显示，弹框不关、不弹 toast，
// 左右切换照常（切到存在的文件内容正常显示，切回来错误框还在）。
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
const { t } = await import("@/i18n/i18n");
const { usePreviewHistoryStore } = await import("@/stores/preview-history");

const GONE = { target: { kind: "project", project: "/p1", path: "docs/gone.md" }, display: "/p1/docs/gone.md", preview: "text", entryId: "e1" };
const LOCKED = { target: { kind: "project", project: "/p1", path: "docs/locked.md" }, display: "/p1/docs/locked.md", preview: "text", entryId: "e2" };
const OK = { target: { kind: "project", project: "/p1", path: "docs/ok.txt" }, display: "/p1/docs/ok.txt", preview: "text", entryId: "e3" };

const fetchCalls: string[] = [];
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

function errorBox(): Element | null {
  return document.body.querySelector('[data-testid="file-quick-preview-error"]');
}

function textBody(): Element | null {
  return document.body.querySelector('[data-testid="file-quick-preview-text"]');
}

beforeEach(() => {
  fetchCalls.length = 0;
  globalThis.fetch = (input: unknown) => {
    const url = typeof input === "string" ? input : input.url;
    fetchCalls.push(url);
    const path = decodeURIComponent(new URL(url, "http://x").searchParams.get("path") ?? "");
    if (path === "docs/gone.md") {
      return Promise.resolve(new Response(JSON.stringify({ error: { code: "not_found", message: "路径不存在" } }), { status: 404, headers: JSON_HEADERS }));
    }
    if (path === "docs/locked.md") {
      return Promise.resolve(new Response(JSON.stringify({ error: { code: "path_escape", message: "出界" } }), { status: 403, headers: JSON_HEADERS }));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ project: "/p1", path, size: 2, mtimeNs: "1", truncated: false, binary: false, content: "ok content" }), { status: 200, headers: JSON_HEADERS }),
    );
  };
  useUiStore.setState({ quickPreview: null, toasts: [] });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  useUiStore.setState({ quickPreview: null });
});

describe("预览框内的「路径不存在」", () => {
  test("不存在的文本文件：文案在框内显示，弹框不关、不弹 toast", async () => {
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [GONE, OK], index: 0 }, null, 1, "message", null) });
    const { root, container } = await mountPreview();
    try {
      await settle();
      await act(async () => {});
      expect(errorBox()?.textContent).toContain(t("filePath.preview.notFound", { path: "/p1/docs/gone.md" }));
      expect(useUiStore.getState().quickPreview).not.toBeNull();
      expect(useUiStore.getState().quickPreview.index).toBe(0);
      expect(useUiStore.getState().toasts).toEqual([]);
      expect(textBody()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("左右切换不中断：切到存在的文件显示内容，再切回来错误框还在", async () => {
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [GONE, OK], index: 0 }, null, 1, "message", null) });
    const { root, container } = await mountPreview();
    try {
      await settle();
      expect(errorBox()).not.toBeNull();
      await act(async () => {
        useUiStore.getState().shiftQuickPreview(1);
      });
      await settle();
      await act(async () => {});
      expect(errorBox()).toBeNull();
      expect(textBody()?.textContent).toContain("ok content");
      expect(useUiStore.getState().quickPreview?.index).toBe(1);
      await act(async () => {
        useUiStore.getState().shiftQuickPreview(-1);
      });
      await settle();
      await act(async () => {});
      expect(errorBox()).not.toBeNull();
      expect(useUiStore.getState().quickPreview?.index).toBe(0);
      expect(useUiStore.getState().toasts).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("没有权限（403）同样在框内显示对应文案", async () => {
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [LOCKED], index: 0 }, null, 1, "message", null) });
    const { root, container } = await mountPreview();
    try {
      await settle();
      await act(async () => {});
      expect(errorBox()?.textContent).toContain(t("filePath.preview.forbidden"));
      expect(useUiStore.getState().quickPreview).not.toBeNull();
      expect(useUiStore.getState().toasts).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("只看正文勾选项：固定显示；勾上后左右切换跳过工具条目、计数只算正文；停在工具条目上时左右键跳到最近正文；与右栏开关互不影响", async () => {
    usePreviewHistoryStore.setState({ previewTextOnly: false, textOnly: false });
    const A = { ...OK, display: "/p1/docs/a.txt", target: { kind: "project", project: "/p1", path: "docs/a.txt" }, source: "text" };
    const B = { ...OK, display: "/p1/docs/b.txt", target: { kind: "project", project: "/p1", path: "docs/b.txt" }, source: "read" };
    const C = { ...OK, display: "/p1/docs/c.txt", target: { kind: "project", project: "/p1", path: "docs/c.txt" }, source: "text" };
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [A, B, C], index: 0 }, null, 1, "message", { sessionId: "s-hist", project: "/p1" }) });
    const { root, container } = await mountPreview();
    const counter = () => document.body.querySelector('[data-testid="file-quick-preview-counter"]')?.textContent;
    const box = () => document.body.querySelector('[data-testid="file-quick-preview-text-only"] input');
    try {
      await settle();
      expect(box()).not.toBeNull();
      expect(box().checked).toBe(false);
      expect(box().disabled).toBe(false);
      expect(counter()).toBe("1 / 3");
      await act(async () => {
        useUiStore.getState().shiftQuickPreview(1);
      });
      await settle();
      expect(counter()).toBe("2 / 3");
      // 停在工具条目上：勾选项照常可勾
      expect(box().disabled).toBe(false);
      // 勾上：计数显示 – / 正文数；右键跳到后面的正文 C，左键跳回 A（跳过 B）
      await act(async () => {
        box().click();
      });
      await settle();
      expect(box().checked).toBe(true);
      expect(counter()).toBe("– / 2");
      expect(usePreviewHistoryStore.getState().previewTextOnly).toBe(true);
      expect(usePreviewHistoryStore.getState().textOnly).toBe(false);
      await act(async () => {
        document.body.querySelector('[data-testid="file-quick-preview-next"]')?.click();
      });
      await settle();
      expect(useUiStore.getState().quickPreview.index).toBe(2);
      expect(counter()).toBe("2 / 2");
      await act(async () => {
        document.body.querySelector('[data-testid="file-quick-preview-prev"]')?.click();
      });
      await settle();
      expect(useUiStore.getState().quickPreview.index).toBe(0);
      expect(counter()).toBe("1 / 2");
      expect(document.body.querySelector('[data-testid="file-quick-preview-prev"]')?.disabled).toBe(true);
      await act(async () => {
        document.body.querySelector('[data-testid="file-quick-preview-next"]')?.click();
      });
      await settle();
      expect(useUiStore.getState().quickPreview.index).toBe(2);
      expect(counter()).toBe("2 / 2");
      expect(document.body.querySelector('[data-testid="file-quick-preview-next"]')?.disabled).toBe(true);
      // 取消勾选：回到全序列计数，右栏开关不受影响
      await act(async () => {
        box().click();
      });
      await settle();
      expect(box().checked).toBe(false);
      expect(counter()).toBe("3 / 3");
      expect(usePreviewHistoryStore.getState().textOnly).toBe(false);
    } finally {
      usePreviewHistoryStore.setState({ previewTextOnly: false });
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("带会话打开：打开与左右切换都记“上次看到”（按会话）；不带会话（笔记附件）不记", async () => {
    usePreviewHistoryStore.setState({ bySession: {} });
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [OK, GONE], index: 0 }, null, 1, "message", { sessionId: "s-hist", project: "/p1" }) });
    const { root, container } = await mountPreview();
    try {
      await settle();
      expect(usePreviewHistoryStore.getState().bySession["s-hist"]?.last?.display).toBe("/p1/docs/ok.txt");
      await act(async () => {
        useUiStore.getState().shiftQuickPreview(1);
      });
      await settle();
      expect(usePreviewHistoryStore.getState().bySession["s-hist"]?.last?.display).toBe("/p1/docs/gone.md");
      expect(usePreviewHistoryStore.getState().bySession["s-hist"]?.viewed).toEqual(["p|/p1|docs/gone.md", "p|/p1|docs/ok.txt"]);
      // 换成不带会话的请求（笔记附件等）：不记
      await act(async () => {
        useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [OK], index: 0 }, null, 2, "message", null) });
      });
      await settle();
      expect(usePreviewHistoryStore.getState().bySession["s-hist"]?.last?.display).toBe("/p1/docs/gone.md");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
