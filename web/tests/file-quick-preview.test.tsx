// 快速预览层单测（2026-12-01 聊天路径预览）：ui store openQuickPreview → 模态渲染档位
// （音频 inline 地址 / 项目外徽标 / 文本拉取与截断提示 / 目录转面板定位 / Esc 与按钮关闭）。
// api 层走 fetch 桩（同 files-page.test.tsx 口径）。
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createElement } = await import("react");
const { FileQuickPreview } = await import("@/components/files/file-quick-preview");
const { useUiStore } = await import("@/stores/ui");

const ORIGINAL_FETCH = globalThis.fetch;
const fetched: string[] = [];

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

let fileResponse: unknown = { path: "a.md", real: "/p/a.md", size: 5, truncated: false, binary: false, content: "hello" };

beforeEach(() => {
  fetched.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    if (url.includes("/api/fs/file")) return okJson(fileResponse);
    return okJson({ ok: true });
  }) as typeof fetch;
  useUiStore.setState({ quickPreview: null, fileReveal: null, notifications: [] });
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  document.body.innerHTML = "";
});

async function mount(): Promise<ReturnType<typeof createRoot>> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(FileQuickPreview));
  });
  return root;
}

async function open(req: { target: { kind: "project"; project: string; path: string } | { kind: "absolute"; path: string }; display: string; preview: "image" | "audio" | "video" | "pdf" | "text" }): Promise<void> {
  await act(async () => {
    useUiStore.getState().openQuickPreview(req);
  });
}

async function waitFor(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !pred(); i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  if (!pred()) throw new Error(`timeout: ${what}`);
}

const q = (sel: string): Element | null => document.querySelector(sel);

describe("FileQuickPreview", () => {
  test("关闭态不渲染；打开后全屏模态 + 项目外徽标 + 音频 inline 地址（绝对路径走 abs/raw）", async () => {
    const root = await mount();
    try {
      expect(q("[data-testid='file-quick-preview']")).toBeNull();
      await open({ target: { kind: "absolute", path: "/tmp/outside/clip.mp3" }, display: "/tmp/outside/clip.mp3", preview: "audio" });
      expect(q("[data-testid='file-quick-preview']")).not.toBeNull();
      expect(q("[data-testid='file-quick-preview-outside']")?.textContent).toContain("项目外");
      expect(q("[data-testid='file-quick-preview-path']")?.textContent).toBe("/tmp/outside/clip.mp3");
      const audio = q("[data-testid='file-quick-preview-audio']");
      expect(audio?.getAttribute("src")).toBe(`/api/fs/abs/raw?path=${encodeURIComponent("/tmp/outside/clip.mp3")}&inline=1`);
      expect((q("[data-testid='file-quick-preview-download']") as HTMLAnchorElement | null)?.getAttribute("href")).toBe(
        `/api/fs/abs/raw?path=${encodeURIComponent("/tmp/outside/clip.mp3")}`,
      );
      // 媒体档位不读文本接口
      expect(fetched.length).toBe(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("项目内视频走 download?inline=1，无项目外徽标", async () => {
    const root = await mount();
    try {
      await open({ target: { kind: "project", project: "/p", path: "v/demo.webm" }, display: "v/demo.webm", preview: "video" });
      expect(q("[data-testid='file-quick-preview-outside']")).toBeNull();
      expect(q("[data-testid='file-quick-preview-video']")?.getAttribute("src")).toBe(
        `/api/fs/download?project=${encodeURIComponent("/p")}&path=${encodeURIComponent("v/demo.webm")}&inline=1`,
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("文本档位：拉 /api/fs/file 渲染内容；截断时提示；二进制给占位", async () => {
    const root = await mount();
    try {
      await open({ target: { kind: "project", project: "/p", path: "a.md" }, display: "a.md", preview: "text" });
      await waitFor(() => q("[data-testid='file-quick-preview-text']") !== null, "text");
      expect(fetched[0]).toContain(`/api/fs/file?project=${encodeURIComponent("/p")}&path=a.md`);
      expect(q("[data-testid='file-quick-preview-text']")?.textContent).toContain("hello");
      expect(q("[data-testid='file-quick-preview-truncated']")).toBeNull();

      fileResponse = { path: "big.md", real: "/p/big.md", size: 3 * 1024 * 1024, truncated: true, binary: false, content: "abc" };
      await open({ target: { kind: "project", project: "/p", path: "big.md" }, display: "big.md", preview: "text" });
      await waitFor(() => q("[data-testid='file-quick-preview-truncated']") !== null, "truncated notice");

      fileResponse = { path: "blob.bin", real: "/p/blob.bin", size: 9, truncated: false, binary: true, content: null };
      await open({ target: { kind: "project", project: "/p", path: "blob.bin" }, display: "blob.bin", preview: "text" });
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("二进制"), "binary placeholder");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("目录（not_a_file）→ 提示并转面板定位后关闭；不存在（not_found）→ 提示后关闭", async () => {
    const root = await mount();
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { code: "not_a_file", message: "dir" } }), { status: 400, headers: { "content-type": "application/json" } })) as typeof fetch;
      await open({ target: { kind: "project", project: "/p", path: "docs" }, display: "docs", preview: "text" });
      await waitFor(() => useUiStore.getState().fileReveal !== null, "reveal issued");
      expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p", path: "docs" });
      expect(useUiStore.getState().quickPreview).toBeNull();
      expect(useUiStore.getState().notifications.some((n) => n.text.includes("目录"))).toBe(true);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { code: "not_found", message: "x" } }), { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
      await open({ target: { kind: "absolute", path: "/nope/x.txt" }, display: "/nope/x.txt", preview: "text" });
      await waitFor(() => useUiStore.getState().quickPreview === null, "closed on 404");
      expect(useUiStore.getState().notifications.some((n) => n.text.includes("/nope/x.txt"))).toBe(true);
      expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p", path: "docs" });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("Esc 关闭；「在面板中打开」发定位并关闭", async () => {
    const root = await mount();
    try {
      await open({ target: { kind: "project", project: "/p", path: "i.png" }, display: "i.png", preview: "image" });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      expect(useUiStore.getState().quickPreview).toBeNull();
      expect(q("[data-testid='file-quick-preview']")).toBeNull();

      await open({ target: { kind: "project", project: "/p", path: "i.png" }, display: "i.png", preview: "image" });
      await act(async () => {
        (q("[data-testid='file-quick-preview-reveal']") as HTMLElement).click();
      });
      expect(useUiStore.getState().quickPreview).toBeNull();
      expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p", path: "i.png" });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
