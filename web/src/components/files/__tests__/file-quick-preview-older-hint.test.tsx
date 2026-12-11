// @ts-nocheck
// 快速预览的「更早的消息未加载」提示小图标（2026-12-11）：会话范围且还有更早的没加载时出现，
// 悬停文案取自词典（同款一致）；勾回「只看本消息」、没有更早的、或没有会话上下文（笔记附件）时不出现。
// 环境：@happy-dom 全局注册 + createRoot/act，portal 渲染进 document.body，断言查全文档。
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
const { useMessagesStore } = await import("@/stores/messages");
const { collectSessionPreviewItems } = await import("@/lib/quick-preview-scope");
const { makeQuickPreviewRequest } = await import("@/lib/file-target");
const { t } = await import("@/i18n/i18n");

const SID = "s-preview-hint";
const PROJECT = "/p1";

const fetchCalls: string[] = [];
const originalFetch = globalThis.fetch;

function entry(id: string, parentId: string | null, text: string) {
  return { type: "message", id, parentId, timestamp: "2026-12-11T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text }] } };
}

function load(entries: unknown[], paging: { hasMore: boolean; oldestId: string | null }) {
  useMessagesStore.getState().setEntries(SID, entries, null, entries[entries.length - 1].id, paging);
}

/** 打开会话范围的预览（图片路径，预览体不发文本读取） */
function openSessionPreview() {
  const items = collectSessionPreviewItems(SID, PROJECT);
  const req = makeQuickPreviewRequest({ items: [items[0]], index: 0 }, { items, index: 0 }, 1, "session", { sessionId: SID, project: PROJECT });
  useUiStore.setState({ quickPreview: req });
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

function hint(): Element | null {
  return document.body.querySelector('[data-testid="file-quick-preview-older-unloaded"]');
}

beforeEach(() => {
  fetchCalls.length = 0;
  globalThis.fetch = (input: unknown) => {
    fetchCalls.push(typeof input === "string" ? input : input.url);
    return Promise.resolve(
      new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404, headers: { "content-type": "application/json" } }),
    );
  };
  localStorage.clear();
  load([entry("e1", "e0", "看 /p1/assets/a.png"), entry("e2", "e1", "再看 /p1/assets/b.png")], { hasMore: true, oldestId: "e1" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  useUiStore.setState({ quickPreview: null });
});

describe("预览弹框的「更早的消息未加载」提示", () => {
  test("会话范围且还有更早的没加载：出现提示小图标，悬停文案与词典一致；全程不发请求", async () => {
    openSessionPreview();
    const { root, container } = await mountPreview();
    try {
      const el = hint();
      expect(el).not.toBeNull();
      expect(el.getAttribute("title")).toBe(t("filePath.preview.olderUnloadedHint"));
      expect(el.getAttribute("aria-label")).toBe(t("filePath.preview.olderUnloadedHint"));
      expect(fetchCalls.filter((url) => url.includes("/messages"))).toEqual([]);
      expect(document.body.querySelector('[data-testid="file-quick-preview"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("勾回「只看本消息」提示消失，再取消又出现", async () => {
    openSessionPreview();
    const { root, container } = await mountPreview();
    try {
      expect(hint()).not.toBeNull();
      await act(async () => {
        useUiStore.getState().setQuickPreviewScope("message");
      });
      expect(hint()).toBeNull();
      await act(async () => {
        useUiStore.getState().setQuickPreviewScope("session");
      });
      expect(hint()).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("更早的都加载完了（hasMore 变 false）：提示消失", async () => {
    openSessionPreview();
    const { root, container } = await mountPreview();
    try {
      expect(hint()).not.toBeNull();
      await act(async () => {
        useMessagesStore.getState().prependEntries(SID, [entry("e0", null, "最早 /p1/assets/z.png")], { hasMore: false, oldestId: "e0" });
      });
      expect(hint()).toBeNull();
      // 预览开着时窗口变了：会话组跟着刷新（三条），当前条目仍对齐在原先那一条上（a.png 排到第 2）
      expect(document.body.querySelector('[data-testid="file-quick-preview-counter"]').textContent.trim()).toBe("2 / 3");
      expect(document.body.querySelector('[data-testid="file-quick-preview-name"]').textContent.trim()).toBe("a.png");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("没有会话上下文（笔记附件预览）：不出提示", async () => {
    useUiStore.getState().openQuickPreview({ target: { kind: "absolute", path: "/data/a.png" }, display: "/data/a.png", preview: "image" });
    const { root, container } = await mountPreview();
    try {
      expect(document.body.querySelector('[data-testid="file-quick-preview"]')).not.toBeNull();
      expect(hint()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("预览没打开：什么都不渲染", async () => {
    useUiStore.setState({ quickPreview: null });
    const { root, container } = await mountPreview();
    try {
      expect(document.body.querySelector('[data-testid="file-quick-preview"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
