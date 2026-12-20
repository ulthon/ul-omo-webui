// @ts-nocheck
// 聊天路径链接点击先 stat 再开（2026-12-18）：文件开预览（本消息组按 DOM 收集）、目录直接定位、不存在 toast；
// 悬停小窗本身的行为在真浏览器验证，这里只测点击通路。环境：@happy-dom + createRoot/act，sessions store 用
// vi.mock 给固定项目与会话，fetch 桩按 path 分发 stat 结果。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/stores/sessions", () => ({
  useActiveProject: () => "/p1",
  useSessionsStore: (sel: (s: { selectedId: string | null }) => unknown) => sel({ selectedId: "s-links" }),
}));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FilePathLink } = await import("../file-path-link");
const { useUiStore } = await import("@/stores/ui");
const { t } = await import("@/i18n/i18n");
const { usePreviewHistoryStore } = await import("@/stores/preview-history");

const fetchCalls: string[] = [];
const originalFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function click(raw: string) {
  const el = container.querySelector(`[data-testid="file-path-link"][data-file-path="${raw}"]`);
  expect(el).not.toBeNull();
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
}

beforeEach(async () => {
  fetchCalls.length = 0;
  globalThis.fetch = (input: unknown) => {
    const url = typeof input === "string" ? input : input.url;
    fetchCalls.push(url);
    const path = decodeURIComponent(new URL(url, "http://x").searchParams.get("path") ?? "");
    const headers = { "content-type": "application/json" };
    if (path.endsWith("/gone.md")) {
      return Promise.resolve(new Response(JSON.stringify({ error: { code: "not_found", message: "no" } }), { status: 404, headers }));
    }
    // 目录名带字母扩展名（archive.md 是目录）：字面像文件，stat 说是目录
    const kind = /\/(dir|archive\.md)\/?$/.test(path) ? "directory" : "file";
    return Promise.resolve(new Response(JSON.stringify({ path, real: path, kind, size: 3, mtimeNs: "1" }), { status: 200, headers }));
  };
  useUiStore.setState({ quickPreview: null, fileReveal: null, toasts: [] });
  container = document.createElement("div");
  container.className = "md-body";
  container.setAttribute("data-entry-key", "e1");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        "p",
        null,
        createElement(FilePathLink, { raw: "/p1/docs/a.md" }),
        " ",
        createElement(FilePathLink, { raw: "/p1/docs/dir/" }),
        " ",
        createElement(FilePathLink, { raw: "/p1/docs/archive.md" }),
        " ",
        createElement(FilePathLink, { raw: "/p1/docs/gone.md" }),
      ),
    );
  });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  useUiStore.setState({ quickPreview: null, fileReveal: null, toasts: [] });
  if (root) {
    await act(async () => root.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe("聊天路径链接点击先 stat", () => {
  test("stat 说是文件：开预览，本消息组按 DOM 收集（带图标的链接），游标在被点的链接上", async () => {
    await click("/p1/docs/a.md");
    expect(fetchCalls.map((u) => decodeURIComponent(u))).toEqual(["/api/fs/abs/stat?path=/p1/docs/a.md"]);
    const req = useUiStore.getState().quickPreview;
    expect(req).not.toBeNull();
    expect(req.items.map((it) => it.display)).toEqual(["/p1/docs/a.md", "/p1/docs/archive.md", "/p1/docs/gone.md"]);
    expect(req.index).toBe(0);
    expect(useUiStore.getState().fileReveal).toBeNull();
    expect(useUiStore.getState().toasts).toEqual([]);
  });

  test("带尾斜杠的目录：不弹预览，直接定位", async () => {
    await click("/p1/docs/dir/");
    expect(useUiStore.getState().quickPreview).toBeNull();
    expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p1", path: "docs/dir/" });
  });

  test("目录名带扩展名（字面像文件、带预览图标）：stat 说是目录，直接定位不弹预览", async () => {
    const link = container.querySelector('[data-file-path="/p1/docs/archive.md"]');
    expect(link?.parentElement?.querySelector("[data-preview-kind]")).not.toBeNull();
    await click("/p1/docs/archive.md");
    expect(useUiStore.getState().quickPreview).toBeNull();
    expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p1", path: "docs/archive.md" });
  });

  test("不存在：toast 提示，不开预览不定位；再点同一链接 60 秒内不再 stat", async () => {
    await click("/p1/docs/gone.md");
    expect(useUiStore.getState().quickPreview).toBeNull();
    expect(useUiStore.getState().fileReveal).toBeNull();
    expect(useUiStore.getState().toasts.map((it) => it.text)).toEqual([t("filePath.preview.notFound", { path: "/p1/docs/gone.md" })]);
    await click("/p1/docs/gone.md");
    expect(fetchCalls).toHaveLength(1);
  });

  test("链接后面的面板图标：不 stat 直接定位到文件面板", async () => {
    const link = container.querySelector('[data-file-path="/p1/docs/a.md"]');
    const btn = link.parentElement.querySelector('[data-testid="file-path-open-panel"]');
    expect(btn).not.toBeNull();
    await act(async () => {
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(fetchCalls).toEqual([]);
    expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p1", path: "docs/a.md" });
    expect(useUiStore.getState().quickPreview).toBeNull();
  });

  test("看过的链接（预览框里记过）：加底色并标 data-viewed，悬停提示带“已看过”；没看过的没有", async () => {
    const a = container.querySelector('[data-file-path="/p1/docs/a.md"]');
    expect(a.getAttribute("data-viewed")).toBeNull();
    expect(a.className).not.toContain("bg-primary/10");
    await act(async () => {
      usePreviewHistoryStore.getState().record("s-links", { target: { kind: "project", project: "/p1", path: "docs/a.md" }, display: "/p1/docs/a.md", preview: "text" });
    });
    await settle();
    const marked = container.querySelector('[data-file-path="/p1/docs/a.md"]');
    expect(marked.getAttribute("data-viewed")).toBe("1");
    expect(marked.className).toContain("bg-primary/10");
    expect(marked.getAttribute("title")).toContain(t("filePath.link.viewed"));
    expect(container.querySelector('[data-file-path="/p1/docs/dir/"]').getAttribute("data-viewed")).toBeNull();
  });
});
