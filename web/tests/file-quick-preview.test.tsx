// 快速预览层单测（2026-12-01 聊天路径预览；2026-12-02 升级）：ui store openQuickPreview → 模态渲染档位
// （音频 inline 地址 / 项目外徽标 / 文本拉取与截断提示 / 目录占位与手动转面板定位 / Esc 与按钮关闭）；
// 源码与预览页签（html 沙箱 iframe、markdown 渲染、svg 图片 + 源码）；加载失败的探测、诊断日志与文案细分；
// 埋点 data-track 齐全。api 层走 fetch 桩（同 files-page.test.tsx 口径）。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createElement } = await import("react");
const { FileQuickPreview } = await import("@/components/files/file-quick-preview");
const { resetInlineBusts } = await import("@/lib/preview-inline-bust");
const { useUiStore } = await import("@/stores/ui");
const { diag } = await import("@/lib/diag");

const ORIGINAL_FETCH = globalThis.fetch;
const fetched: string[] = [];
type Res = { status: number; body?: unknown; headers?: Record<string, string> };
let routes: Array<{ match: (url: string) => boolean; res: Res | (() => Res) }> = [];

function json(payload: unknown, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Response {
  return new Response(JSON.stringify(payload), { status, headers });
}

beforeEach(() => {
  fetched.length = 0;
  routes = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    const hit = routes.find((r) => r.match(url));
    if (!hit) return json({ ok: true });
    const res = typeof hit.res === "function" ? hit.res() : hit.res;
    if (res.body === undefined) return new Response(null, { status: res.status, headers: res.headers });
    return json(res.body, res.status, res.headers);
  }) as typeof fetch;
  useUiStore.setState({ quickPreview: null, fileReveal: null, notifications: [] });
  // 诊断环形缓冲只增不减，用例内只看末尾新增条目
  diagMark = diag.entries().length;
});

let diagMark = 0;
const newDiag = () => diag.entries().slice(diagMark);

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  document.body.innerHTML = "";
  resetInlineBusts();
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

type Target = { kind: "project"; project: string; path: string } | { kind: "absolute"; path: string };
async function open(target: Target, display: string, preview: "image" | "audio" | "video" | "pdf" | "text"): Promise<void> {
  await act(async () => {
    useUiStore.getState().openQuickPreview({ target, display, preview });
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
  test("关闭态不渲染；打开后全屏模态 + 项目外徽标 + 音频 inline 地址（绝对路径走 abs/raw）+ 四个埋点按钮", async () => {
    const root = await mount();
    try {
      expect(q("[data-testid='file-quick-preview']")).toBeNull();
      await open({ kind: "absolute", path: "/tmp/outside/clip.mp3" }, "/tmp/outside/clip.mp3", "audio");
      expect(q("[data-testid='file-quick-preview']")).not.toBeNull();
      expect(q("[data-testid='file-quick-preview-outside']")?.textContent).toContain("项目外");
      expect(q("[data-testid='file-quick-preview-path']")?.getAttribute("data-display")).toBe("/tmp/outside/clip.mp3");
      expect(q("[data-testid='file-quick-preview-audio']")?.getAttribute("src")).toBe(`/api/fs/abs/raw?path=${encodeURIComponent("/tmp/outside/clip.mp3")}&inline=1`);
      expect((q("[data-testid='file-quick-preview-download']") as HTMLAnchorElement | null)?.getAttribute("href")).toBe(`/api/fs/abs/raw?path=${encodeURIComponent("/tmp/outside/clip.mp3")}`);
      for (const track of ["download", "open-in-panel", "copy-path", "reload", "close"]) {
        expect(document.querySelector(`[data-track='file-preview.${track}']`), track).not.toBeNull();
      }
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
      await open({ kind: "project", project: "/p", path: "v/demo.webm" }, "v/demo.webm", "video");
      expect(q("[data-testid='file-quick-preview-outside']")).toBeNull();
      expect(q("[data-testid='file-quick-preview-video']")?.getAttribute("src")).toBe(`/api/fs/download?project=${encodeURIComponent("/p")}&path=${encodeURIComponent("v/demo.webm")}&inline=1`);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("防页内缓存（2026-12-21）：内联地址平时不带参数（同地址吃页内缓存）；点刷新才给该文件换新参数，之后再打开沿用；文本重拉", async () => {
    // 时间戳严格递增：同毫秒内连点也能断言地址变了
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => ++now);
    const root = await mount();
    try {
      // 用视频档位取地址：happy-dom 不会真去加载媒体元素，img 则会在 act 内出错换成失败文案
      const clip = { kind: "project", project: "/p", path: "shots/a.mp4" } as const;
      const plain = `/api/fs/download?project=${encodeURIComponent("/p")}&path=${encodeURIComponent("shots/a.mp4")}&inline=1`;
      await open(clip, "shots/a.mp4", "video");
      const src1 = q("[data-testid='file-quick-preview-video']")?.getAttribute("src");
      expect(src1).toBe(plain);
      // 关掉再打开：同地址（浏览器直接用页内缓存）
      await act(async () => {
        useUiStore.getState().closeQuickPreview();
      });
      await open(clip, "shots/a.mp4", "video");
      expect(q("[data-testid='file-quick-preview-video']")?.getAttribute("src")).toBe(plain);
      // 点刷新：该文件换新参数
      await act(async () => {
        q("[data-testid='file-quick-preview-reload']")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const src2 = q("[data-testid='file-quick-preview-video']")?.getAttribute("src") ?? "";
      expect(src2).toMatch(/^\/api\/fs\/download\?.*&inline=1&_=[0-9]+$/);
      // 再关掉再打开：沿用刷新后的地址（新地址也只下载一次）
      await act(async () => {
        useUiStore.getState().closeQuickPreview();
      });
      await open(clip, "shots/a.mp4", "video");
      expect(q("[data-testid='file-quick-preview-video']")?.getAttribute("src")).toBe(src2);
      // 文本：刷新重拉一次，内容照常渲染
      routes.push({
        match: (u) => u.includes("/api/fs/file?"),
        res: { status: 200, body: { project: "/p", path: "notes/a.txt", size: 9, mtimeNs: "1", truncated: false, binary: false, content: "v2 content" } },
      });
      await open({ kind: "project", project: "/p", path: "notes/a.txt" }, "notes/a.txt", "text");
      await waitFor(() => q("[data-testid='file-quick-preview-text']") !== null, "text");
      const textCalls = () => fetched.filter((u) => u.includes("/api/fs/file?")).length;
      expect(textCalls()).toBe(1);
      await act(async () => {
        q("[data-testid='file-quick-preview-reload']")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await waitFor(() => textCalls() === 2, "refetch after reload");
      expect(q("[data-testid='file-quick-preview-text']")?.textContent).toContain("v2 content");
    } finally {
      nowSpy.mockRestore();
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("纯文本：拉 /api/fs/file 渲染源码；截断提示；二进制占位", async () => {
    const root = await mount();
    try {
      routes.push({ match: (u) => u.includes("/api/fs/file?") && u.includes("a.md"), res: { status: 200, body: { path: "a.md", real: "/p/a.md", size: 5, truncated: false, binary: false, content: "# 标题\n\n正文 hello" } } });
      routes.push({ match: (u) => u.includes("/api/fs/file?") && u.includes("big.md"), res: { status: 200, body: { path: "big.md", real: "/p/big.md", size: 3 * 1024 * 1024, truncated: true, binary: false, content: "abc" } } });
      routes.push({ match: (u) => u.includes("/api/fs/file?") && u.includes("blob.bin"), res: { status: 200, body: { path: "blob.bin", real: "/p/blob.bin", size: 9, truncated: false, binary: true, content: null } } });

      await open({ kind: "project", project: "/p", path: "a.md" }, "a.md", "text");
      await waitFor(() => q("[data-testid='file-quick-preview-markdown'] h1") !== null, "rendered markdown");
      expect(fetched[0]).toContain(`/api/fs/file?project=${encodeURIComponent("/p")}&path=a.md`);
      // markdown 属于可渲染类型：默认预览页渲染出标题；切到源码页显示原文
      expect(q("[data-testid='file-quick-preview-sourceview']")?.getAttribute("data-mode")).toBe("markdown");
      expect(q("[data-testid='file-quick-preview-markdown'] h1")?.textContent).toBe("标题");
      expect(newDiag().some((e) => e.mod === "filePath" && e.ev === "preview" && e.f?.detail === "ok")).toBe(true);
      await act(async () => {
        (q("[data-testid='file-quick-preview-tab-source']") as HTMLElement).click();
      });
      await waitFor(() => q("[data-testid='file-quick-preview-text']")?.textContent?.includes("hello") ?? false, "source tab");

      await open({ kind: "project", project: "/p", path: "big.md" }, "big.md", "text");
      await waitFor(() => q("[data-testid='file-quick-preview-truncated']") !== null, "truncated notice");

      await open({ kind: "project", project: "/p", path: "blob.bin" }, "blob.bin", "text");
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("二进制"), "binary placeholder");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("html：默认预览页是沙箱 iframe（allow-scripts、无 same-origin）srcDoc 为文件内容；切源码页显示高亮文本", async () => {
    const root = await mount();
    try {
      routes.push({ match: (u) => u.includes("/api/fs/abs/file?"), res: { status: 200, body: { path: "/x/a.html", real: "/x/a.html", size: 60, truncated: false, binary: false, content: "<!doctype html><h1>你好</h1><script>alert(1)</script>" } } });
      await open({ kind: "absolute", path: "/x/a.html" }, "/x/a.html", "text");
      await waitFor(() => q("[data-testid='file-quick-preview-html']") !== null, "html iframe");
      const iframe = q("[data-testid='file-quick-preview-html']") as HTMLIFrameElement;
      expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
      expect(iframe.getAttribute("srcdoc")).toContain("<h1>你好</h1>");
      expect(q("[data-testid='file-quick-preview-sourceview']")?.getAttribute("data-mode")).toBe("html");
      expect(q("[data-testid='file-quick-preview-text']")).toBeNull();
      await act(async () => {
        (q("[data-testid='file-quick-preview-tab-source']") as HTMLElement).click();
      });
      await waitFor(() => q("[data-testid='file-quick-preview-text']") !== null, "source tab");
      expect(q("[data-testid='file-quick-preview-text']")?.textContent).toContain("alert(1)");
      expect(q("[data-testid='file-quick-preview-html']")).toBeNull();
      expect(document.querySelectorAll("[data-track='file-preview.tab']").length).toBe(2);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("svg：预览页是图片（走 inline 字节流），源码页是 svg 文本", async () => {
    const root = await mount();
    try {
      routes.push({ match: (u) => u.includes("/api/fs/abs/file?"), res: { status: 200, body: { path: "/x/a.svg", real: "/x/a.svg", size: 40, truncated: false, binary: false, content: "<svg xmlns=\"http://www.w3.org/2000/svg\"/>" } } });
      await open({ kind: "absolute", path: "/x/a.svg" }, "/x/a.svg", "image");
      await waitFor(() => q("[data-testid='file-quick-preview-image']") !== null, "svg image");
      expect(q("[data-testid='file-quick-preview-image']")?.getAttribute("src")).toContain("/api/fs/abs/raw?");
      expect(q("[data-testid='file-quick-preview-sourceview']")?.getAttribute("data-mode")).toBe("svg");
      await act(async () => {
        (q("[data-testid='file-quick-preview-tab-source']") as HTMLElement).click();
      });
      await waitFor(() => q("[data-testid='file-quick-preview-text']") !== null, "svg source");
      expect(q("[data-testid='file-quick-preview-text']")?.textContent).toContain("<svg");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("图片加载失败：探测 404 → 文案“路径不存在”+ warn 日志（含状态码、不含路径全文）+ 统计条目 failed", async () => {
    const root = await mount();
    try {
      const png = "/root/media-samples/images/missing.png";
      routes.push({ match: (u) => u.includes("/api/fs/abs/raw?") && u.includes("missing.png"), res: { status: 404, headers: { "content-type": "application/json" } } });
      await open({ kind: "absolute", path: png }, png, "image");
      await waitFor(() => q("[data-testid='file-quick-preview-error']") !== null, "error state");
      // happy-dom 的 <img> 不发请求也不触发 onerror，这里直接驱动：模拟 onError 事件
      const img = q("[data-testid='file-quick-preview-image']") as HTMLImageElement | null;
      if (img) {
        await act(async () => {
          img.dispatchEvent(new Event("error"));
        });
      }
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("路径不存在"), "not found copy");
      const warn = newDiag().find((e) => e.mod === "filePath" && e.ev === "preview_failed");
      expect(warn?.f).toMatchObject({ reason: "not_found", status: 404, stage: "media", kind: "image", ext: "png", outside: true });
      expect(JSON.stringify(warn?.f ?? {})).not.toContain("missing.png");
      expect(newDiag().some((e) => e.ev === "preview" && e.f?.track === "filePath.preview" && e.f?.detail === "failed")).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("图片加载失败：探测 200 非图片 → 文案“浏览器无法解码”；探测抛错 → “网络中断”", async () => {
    const root = await mount();
    try {
      routes.push({ match: (u) => u.includes("/api/fs/download?") && u.includes("weird"), res: { status: 200, headers: { "content-type": "text/plain", "content-range": "bytes 0-0/10" } } });
      await open({ kind: "project", project: "/p", path: "weird.png" }, "weird.png", "image");
      await act(async () => {
        q("[data-testid='file-quick-preview-image']")?.dispatchEvent(new Event("error"));
      });
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("无法解码"), "decode copy");

      routes.length = 0;
      routes.push({ match: () => true, res: () => { throw new TypeError("Failed to fetch"); } });
      await open({ kind: "project", project: "/p", path: "net.png" }, "net.png", "image");
      await act(async () => {
        q("[data-testid='file-quick-preview-image']")?.dispatchEvent(new Event("error"));
      });
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("网络"), "network copy");
      expect(newDiag().filter((e) => e.ev === "preview_failed").map((e) => e.f?.reason)).toEqual(expect.arrayContaining(["decode", "network"]));
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("PDF：探测不是 200/pdf → 不嵌 iframe，按原因给文案", async () => {
    const root = await mount();
    try {
      routes.push({ match: (u) => u.includes("/api/fs/abs/raw?"), res: { status: 404, headers: { "content-type": "application/json" } } });
      await open({ kind: "absolute", path: "/x/none.pdf" }, "/x/none.pdf", "pdf");
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("路径不存在"), "pdf not found");
      expect(q("[data-testid='file-quick-preview-pdf']")).toBeNull();
      routes.length = 0;
      routes.push({ match: (u) => u.includes("/api/fs/abs/raw?"), res: { status: 200, headers: { "content-type": "application/pdf", "content-range": "bytes 0-0/100" } } });
      await open({ kind: "absolute", path: "/x/ok.pdf" }, "/x/ok.pdf", "pdf");
      await waitFor(() => q("[data-testid='file-quick-preview-pdf']") !== null, "pdf iframe");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("文本拉取：目录（not_a_file）→ 框内目录占位、不关闭不弹提示不自动定位，点「在面板中打开」才带目录标记定位并关闭（2026-12-20）；不存在 → 框内提示、不关闭不弹 toast（2026-12-18）；服务端 500 → 带错误码文案", async () => {
    const root = await mount();
    try {
      routes.push({ match: (u) => u.includes("/api/fs/file?") && u.includes("docs"), res: { status: 400, body: { error: { code: "not_a_file", message: "dir" } } } });
      await open({ kind: "project", project: "/p", path: "docs" }, "docs", "text");
      await waitFor(() => q("[data-testid='file-quick-preview-directory']") !== null, "directory placeholder");
      expect(useUiStore.getState().quickPreview).not.toBeNull();
      expect(useUiStore.getState().fileReveal).toBeNull();
      expect(useUiStore.getState().notifications.some((n) => n.text.includes("目录"))).toBe(false);
      (q("[data-testid='file-quick-preview-reveal']") as HTMLElement).click();
      await waitFor(() => useUiStore.getState().fileReveal !== null, "reveal issued");
      expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p", path: "docs" });
      expect(useUiStore.getState().fileReveal?.isDirectory).toBe(true);
      expect(useUiStore.getState().quickPreview).toBeNull();

      const notificationsBefore = useUiStore.getState().notifications.length;
      routes.length = 0;
      routes.push({ match: (u) => u.includes("/api/fs/abs/file?") && u.includes("nope"), res: { status: 404, body: { error: { code: "not_found", message: "x" } } } });
      await open({ kind: "absolute", path: "/nope/x.txt" }, "/nope/x.txt", "text");
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("/nope/x.txt"), "not found copy in box");
      expect(useUiStore.getState().quickPreview).not.toBeNull();
      expect(useUiStore.getState().notifications.length).toBe(notificationsBefore);

      routes.length = 0;
      routes.push({ match: (u) => u.includes("/api/fs/abs/file?") && u.includes("boom"), res: { status: 500, body: { error: { code: "internal", message: "boom" } } } });
      await open({ kind: "absolute", path: "/x/boom.txt" }, "/x/boom.txt", "text");
      await waitFor(() => (q("[data-testid='file-quick-preview-error']")?.textContent ?? "").includes("internal"), "server error copy");
      expect(newDiag().some((e) => e.ev === "preview_failed" && e.f?.reason === "server_error" && e.f?.status === 500)).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("Esc 关闭；「在面板中打开」发定位并关闭", async () => {
    const root = await mount();
    try {
      await open({ kind: "project", project: "/p", path: "i.png" }, "i.png", "image");
      expect(q("[data-testid='file-quick-preview-prev']")).toBeNull();
      expect(q("[data-testid='file-quick-preview-counter']")).toBeNull();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      expect(useUiStore.getState().quickPreview).toBeNull();
      expect(q("[data-testid='file-quick-preview']")).toBeNull();

      await open({ kind: "project", project: "/p", path: "i.png" }, "i.png", "image");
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

  test("成组切换：列表 + 索引打开，计数、上一个/下一个到头置灰、键盘左右键，切换后路径与内容重挂载", async () => {
    const root = await mount();
    try {
      const items = [
        { target: { kind: "absolute" as const, path: "/x/a.png" }, display: "/x/a.png", preview: "image" as const },
        { target: { kind: "absolute" as const, path: "/x/b.png" }, display: "/x/b.png", preview: "image" as const },
        { target: { kind: "absolute" as const, path: "/x/c.png" }, display: "/x/c.png", preview: "image" as const },
      ];
      await act(async () => {
        useUiStore.getState().openQuickPreview(items, 1);
      });
      expect(q("[data-testid='file-quick-preview-counter']")?.textContent?.replace(/\s+/g, " ")).toBe("2 / 3");
      expect((q("[data-testid='file-quick-preview-prev']") as HTMLButtonElement).disabled).toBe(false);
      expect((q("[data-testid='file-quick-preview-next']") as HTMLButtonElement).disabled).toBe(false);
      expect(q("[data-testid='file-quick-preview-path']")?.getAttribute("data-display")).toBe("/x/b.png");
      expect(document.querySelectorAll("[data-track='file-preview.nav']").length).toBe(2);
      await act(async () => {
        (q("[data-testid='file-quick-preview-next']") as HTMLElement).click();
      });
      expect(q("[data-testid='file-quick-preview-path']")?.getAttribute("data-display")).toBe("/x/c.png");
      expect((q("[data-testid='file-quick-preview-next']") as HTMLButtonElement).disabled).toBe(true);
      // 到头再点不变
      await act(async () => {
        (q("[data-testid='file-quick-preview-next']") as HTMLElement).click();
      });
      expect(useUiStore.getState().quickPreview?.index).toBe(2);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
      });
      expect(useUiStore.getState().quickPreview?.index).toBe(1);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
      });
      expect(useUiStore.getState().quickPreview?.index).toBe(0);
      expect((q("[data-testid='file-quick-preview-prev']") as HTMLButtonElement).disabled).toBe(true);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      });
      expect(useUiStore.getState().quickPreview?.index).toBe(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("图片缩放（ZoomableImage 直测，happy-dom 不解码图片）：工具条七钮、放大改比例、旋转改变换、复位、键盘 + 0 r", async () => {
    const { ZoomableImage } = await import("@/components/files/zoomable-image");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(ZoomableImage, { src: "data:image/png;base64,iVBORw0KGgo=", alt: "a" }));
      });
      const viewport = container.querySelector("[data-testid='file-quick-preview-image-viewport']");
      expect(viewport).not.toBeNull();
      const toolbar = container.querySelector("[data-testid='file-quick-preview-image-toolbar']") as HTMLElement;
      expect(toolbar.querySelectorAll("button").length).toBe(6);
      expect(Array.from(toolbar.querySelectorAll("[data-track='file-preview.zoom']")).map((b) => b.getAttribute("data-track-detail"))).toEqual([
        "out",
        "in",
        "actual",
        "rotate-left",
        "rotate-right",
        "reset",
      ]);
      const pct = () => container.querySelector("[data-testid='file-quick-preview-image-zoom-pct']")?.textContent;
      const transform = () => (container.querySelector("[data-testid='file-quick-preview-image']") as HTMLElement).style.transform;
      expect(pct()).toBe("100%");
      await act(async () => {
        (toolbar.querySelector("[data-track-detail='in']") as HTMLElement).click();
      });
      expect(pct()).toBe("125%");
      await act(async () => {
        (toolbar.querySelector("[data-track-detail='out']") as HTMLElement).click();
      });
      expect(pct()).toBe("100%");
      await act(async () => {
        (toolbar.querySelector("[data-track-detail='rotate-right']") as HTMLElement).click();
      });
      expect(transform()).toContain("rotate(90deg)");
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "+" }));
      });
      expect(pct()).toBe("125%");
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "0" }));
      });
      expect(pct()).toBe("100%");
      expect(transform()).toContain("rotate(0deg)");
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
      });
      expect(transform()).toContain("rotate(90deg)");
      await act(async () => {
        (toolbar.querySelector("[data-track-detail='reset']") as HTMLElement).click();
      });
      expect(transform()).toContain("rotate(0deg)");
      // 倍率下限 50%：连点缩小不会更低
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          (toolbar.querySelector("[data-track-detail='out']") as HTMLElement).click();
        });
      }
      expect(pct()).toBe("50%");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("切换范围：两会话组不同才渲染“只看本消息”复选框，取消后按会话组切、计数变、再勾回去对齐当前条目；单范围时不渲染", async () => {
    localStorage.clear();
    const items = (names: string[]) =>
      names.map((n) => ({ target: { kind: "absolute" as const, path: `/x/${n}` }, display: `/x/${n}`, preview: "image" as const, entryId: "m1" }));
    const root = await mount();
    try {
      await act(async () => {
        useUiStore.getState().openQuickPreviewGroups({ items: items(["a.png"]), index: 0 }, { items: items(["a.png", "b.png", "c.png"]), index: 0 });
      });
      const scopeLabel = () => q("[data-testid='file-quick-preview-scope']");
      expect(scopeLabel()).not.toBeNull();
      expect((scopeLabel()!.querySelector("input") as HTMLInputElement).checked).toBe(true);
      // 本消息组只有一项：计数与切换钮不渲染
      expect(q("[data-testid='file-quick-preview-counter']")).toBeNull();
      await act(async () => {
        (scopeLabel()!.querySelector("input") as HTMLInputElement).click();
      });
      expect((scopeLabel()!.querySelector("input") as HTMLInputElement).checked).toBe(false);
      expect(q("[data-testid='file-quick-preview-counter']")?.textContent?.replace(/\s+/g, " ")).toBe("1 / 3");
      expect(useUiStore.getState().quickPreview?.scope).toBe("session");
      await act(async () => {
        (q("[data-testid='file-quick-preview-next']") as HTMLElement).click();
      });
      expect(q("[data-testid='file-quick-preview-path']")?.getAttribute("data-display")).toBe("/x/b.png");
      await act(async () => {
        (scopeLabel()!.querySelector("input") as HTMLInputElement).click();
      });
      // b.png 不在本消息组里 → 夹到唯一一项
      expect(q("[data-testid='file-quick-preview-counter']")).toBeNull();
      expect(q("[data-testid='file-quick-preview-path']")?.getAttribute("data-display")).toBe("/x/a.png");

      // 两组暂时一样（更早的消息还没翻进来）也渲染：会话范围随时可能变长
      await act(async () => {
        useUiStore.getState().openQuickPreviewGroups({ items: items(["a.png"]), index: 0 }, { items: items(["a.png"]), index: 0 });
      });
      expect(scopeLabel()).not.toBeNull();
      // 单范围（笔记附件口径）→ 不渲染
      await act(async () => {
        useUiStore.getState().openQuickPreview(items(["a.png", "b.png"]), 0);
      });
      expect(scopeLabel()).toBeNull();
      expect(useUiStore.getState().quickPreview?.scope).toBe("message");
      expect(useUiStore.getState().quickPreview?.session).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("标题分行：文件名单独一行，所在目录降到第二行（点目录复制完整路径）；根目录文件没有目录行", async () => {
    const root = await mount();
    try {
      await open({ kind: "absolute", path: "/root/media-samples/images/fantasy-portrait.png" }, "/root/media-samples/images/fantasy-portrait.png", "image");
      expect(q("[data-testid='file-quick-preview-name']")?.textContent).toBe("fantasy-portrait.png");
      expect(q("[data-testid='file-quick-preview-dir']")?.textContent).toBe("\u200E/root/media-samples/images");
      expect(q("[data-testid='file-quick-preview-path']")?.getAttribute("data-display")).toBe("/root/media-samples/images/fantasy-portrait.png");
      await open({ kind: "absolute", path: "/README.md" }, "/README.md", "text");
      expect(q("[data-testid='file-quick-preview-name']")?.textContent).toBe("README.md");
      expect(q("[data-testid='file-quick-preview-dir']")).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test("会话范围翻页刷新：更早的条目提到前面、当前项位置变了，内容区不重挂（视频节点同一个）", async () => {
    const { useMessagesStore } = await import("@/stores/messages");
    const { collectSessionPreviewItems } = await import("@/lib/quick-preview-scope");
    const SID = "s-preview-refresh";
    const text = (names: string[]) => `看 ${names.join(" 和 ")}`;
    localStorage.setItem("ul_omo_quick_preview_scope", "session");
    useMessagesStore.getState().setEntries(
      SID,
      [{ id: "m1", type: "message", message: { role: "assistant", content: [{ type: "text", text: text(["/x/a.mp4", "/x/b.mp4"]) }] } }] as never,
      null,
      null,
    );
    const root = await mount();
    try {
      await act(async () => {
        useUiStore.getState().openQuickPreviewGroups(
          { items: [{ target: { kind: "absolute", path: "/x/b.mp4" }, display: "/x/b.mp4", preview: "video", entryId: "m1" }], index: 0 },
          { items: collectSessionPreviewItems(SID, null)!, index: 1 },
          { sessionId: SID, project: null },
        );
      });
      expect(q("[data-testid='file-quick-preview-counter']")?.textContent?.replace(/\s+/g, " ")).toBe("2 / 2");
      const videoBefore = q("[data-testid='file-quick-preview-video']");
      expect(videoBefore).not.toBeNull();
      await act(async () => {
        useMessagesStore.getState().prependEntries(
          SID,
          [{ id: "m0", type: "message", message: { role: "assistant", content: [{ type: "text", text: text(["/x/o.mp4"]) }] } }] as never,
          { hasMore: false, oldestId: "m0" },
        );
        useUiStore.getState().refreshQuickPreviewSession();
      });
      expect(q("[data-testid='file-quick-preview-counter']")?.textContent?.replace(/\s+/g, " ")).toBe("3 / 3");
      expect(q("[data-testid='file-quick-preview-path']")?.getAttribute("data-display")).toBe("/x/b.mp4");
      expect(q("[data-testid='file-quick-preview-video']")).toBe(videoBefore);
    } finally {
      await act(async () => {
        root.unmount();
      });
      useMessagesStore.getState().clearSession(SID);
    }
  });
});
