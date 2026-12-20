// @ts-nocheck
// 右栏「文件」页签顶部的会话路径列表（2026-12-18）：已加载消息里的正文路径（含目录）+ read 等工具卡片路径
// 按出现顺序列出；去重开关默认开；点击先 stat——文件开预览（整表当切换组）、目录定位、不存在 toast。
// 环境：@happy-dom 全局注册 + createRoot/act；sessions store 用 vi.mock 给固定项目与会话；fetch 桩按 path 分发。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/stores/sessions", () => ({
  useActiveProject: () => "/p1",
  useSessionsStore: (sel: (s: { selectedId: string | null }) => unknown) => sel({ selectedId: selectedIdMock }),
}));
let selectedIdMock: string | null = "s-paths";

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionPathList } = await import("../session-path-list");
const { useUiStore } = await import("@/stores/ui");
const { useMessagesStore } = await import("@/stores/messages");
const { t } = await import("@/i18n/i18n");
const { usePreviewHistoryStore } = await import("@/stores/preview-history");

const SID = "s-paths";

function entry(id: string, parentId: string | null, text: string) {
  return { type: "message", id, parentId, timestamp: "2026-12-18T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text }] } };
}

function toolEntry(id: string, parentId: string | null, name: string, args: unknown) {
  return { type: "message", id, parentId, timestamp: "2026-12-18T00:00:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: `tc-${id}`, name, arguments: args }] } };
}

const ENTRIES = [
  entry("e1", null, "看 /p1/assets/a.png，目录 /p1/docs/ 下"),
  toolEntry("e2", "e1", "read", { path: "package.json" }),
  toolEntry("e3", "e2", "grep", { pattern: "x", path: "src" }),
  entry("e4", "e3", "再看 /p1/assets/a.png 和不存在的 /p1/gone.md"),
];

const fetchCalls: string[] = [];
const originalFetch = globalThis.fetch;

function itemPaths(): string[] {
  return Array.from(document.body.querySelectorAll('[data-testid="session-path-item"]')).map((el) => el.getAttribute("data-file-path"));
}

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function click(selector: string) {
  const el = document.body.querySelector(selector);
  expect(el).not.toBeNull();
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
}

let mounted: { root: ReturnType<typeof createRoot>; container: HTMLElement } | null = null;

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(SessionPathList));
  });
  await settle();
  mounted = { root, container };
}

beforeEach(() => {
  fetchCalls.length = 0;
  selectedIdMock = "s-paths";
  globalThis.fetch = (input: unknown) => {
    const url = typeof input === "string" ? input : input.url;
    fetchCalls.push(url);
    const path = decodeURIComponent(new URL(url, "http://x").searchParams.get("path") ?? "");
    const headers = { "content-type": "application/json" };
    if (path.endsWith("/gone.md")) {
      return Promise.resolve(new Response(JSON.stringify({ error: { code: "not_found", message: "no" } }), { status: 404, headers }));
    }
    const kind = /\/docs\/$/.test(path) ? "directory" : "file";
    return Promise.resolve(new Response(JSON.stringify({ path, real: path, kind, size: 3, mtimeNs: "1" }), { status: 200, headers }));
  };
  localStorage.clear();
  // 去重 / 只看正文两个偏好在 store 里跨用例存活，每个用例开头恢复默认（去重开、只看正文关）
  usePreviewHistoryStore.setState({ dedupe: true, textOnly: false });
  useUiStore.setState({ quickPreview: null, fileReveal: null, toasts: [] });
  useMessagesStore.getState().setEntries(SID, ENTRIES, null, "e4", { hasMore: false, oldestId: "e1" });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  useUiStore.setState({ quickPreview: null, fileReveal: null, toasts: [] });
  if (mounted) {
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
    mounted = null;
  }
});

describe("会话路径列表", () => {
  test("默认展开、去重开：正文路径（含目录）+ 工具路径按顺序列出，重复的 a.png 只留第一条", async () => {
    await mount();
    expect(document.body.querySelector('[data-testid="session-path-list"]')?.getAttribute("data-open")).toBe("1");
    expect(itemPaths()).toEqual(["/p1/assets/a.png", "/p1/docs/", "package.json", "/p1/gone.md"]);
    expect(document.body.querySelector('[data-testid="session-path-list-count"]')?.textContent).toContain("3");
    expect(fetchCalls).toEqual([]);
  });

  test("关掉去重：重复出现的路径都列出来；关合后列表不渲染", async () => {
    await mount();
    await click('[data-testid="session-path-list-dedupe"]');
    expect(itemPaths()).toEqual(["/p1/assets/a.png", "/p1/docs/", "package.json", "/p1/assets/a.png", "/p1/gone.md"]);
    await click('[data-testid="session-path-list-toggle"]');
    expect(itemPaths()).toEqual([]);
  });

  test("只看正文：隐藏工具卡片路径（grep 的本来就不收），计数跟着变；关掉恢复；开关状态记在本地", async () => {
    await mount();
    expect(document.body.querySelector('[data-testid="session-path-list-text-only"]')?.getAttribute("aria-checked")).toBe("false");
    await click('[data-testid="session-path-list-text-only"]');
    expect(document.body.querySelector('[data-testid="session-path-list-text-only"]')?.getAttribute("aria-checked")).toBe("true");
    expect(itemPaths()).toEqual(["/p1/assets/a.png", "/p1/docs/", "/p1/gone.md"]);
    expect(document.body.querySelector('[data-testid="session-path-list-count"]')?.textContent).toContain("2");
    expect(localStorage.getItem("ul-omo-webui:session-paths-text-only")).toBe("1");
    // 过滤后点文件：切换组也只是过滤后的这些
    await click('[data-file-path="/p1/assets/a.png"]');
    expect(useUiStore.getState().quickPreview.items.map((it) => it.display)).toEqual(["/p1/assets/a.png", "/p1/gone.md"]);
    await click('[data-testid="session-path-list-text-only"]');
    expect(itemPaths()).toEqual(["/p1/assets/a.png", "/p1/docs/", "package.json", "/p1/gone.md"]);
  });

  test("点文件：先 stat，是文件才开预览，整表（去重后、不含目录）当切换组、游标对上", async () => {
    await mount();
    await click('[data-file-path="package.json"]');
    expect(fetchCalls.map((u) => decodeURIComponent(u))).toEqual(["/api/fs/abs/stat?path=/p1/package.json"]);
    const req = useUiStore.getState().quickPreview;
    expect(req).not.toBeNull();
    expect(req.items.map((it) => it.display)).toEqual(["/p1/assets/a.png", "package.json", "/p1/gone.md"]);
    expect(req.items[req.index].display).toBe("package.json");
    expect(useUiStore.getState().fileReveal).toBeNull();
    // 从右栏列表打开：来源 panel，序列照搬列表
    expect(req.origin).toBe("panel");
  });

  test("点目录：直接定位到文件面板，不开预览", async () => {
    await mount();
    await click('[data-file-path="/p1/docs/"]');
    expect(useUiStore.getState().quickPreview).toBeNull();
    expect(useUiStore.getState().fileReveal?.target).toEqual({ kind: "project", project: "/p1", path: "docs/" });
  });

  test("点不存在的路径：toast 提示，不开预览不定位", async () => {
    await mount();
    await click('[data-file-path="/p1/gone.md"]');
    expect(useUiStore.getState().quickPreview).toBeNull();
    expect(useUiStore.getState().fileReveal).toBeNull();
    expect(useUiStore.getState().toasts.map((it) => it.text)).toEqual([t("filePath.preview.notFound", { path: "/p1/gone.md" })]);
  });
});

// ---- 上次看到（2026-12-19）：预览框里最后看过的那条固定在头下一行，一点直接开预览框停在那一条 ----
describe("会话路径列表的「上次看到」", () => {
  beforeEach(() => {
    usePreviewHistoryStore.setState({ bySession: {} });
  });

  afterEach(() => {
    usePreviewHistoryStore.setState({ bySession: {} });
  });

  test("没有记录不渲染这一行；记过之后出现，点一下开预览框停在那一条（在列表里时整表当组，预览请求带会话）", async () => {
    await mount();
    expect(document.body.querySelector('[data-testid="session-path-last"]')).toBeNull();
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
    mounted = null;
    usePreviewHistoryStore.getState().record(SID, { target: { kind: "project", project: "/p1", path: "package.json" }, display: "package.json", preview: "text", entryId: "e2" });
    await mount();
    const row = document.body.querySelector('[data-testid="session-path-last"]');
    expect(row?.textContent).toContain(t("files.sessionPaths.lastViewed"));
    expect(row?.textContent).toContain("package.json");
    await click('[data-testid="session-path-last"]');
    const req = useUiStore.getState().quickPreview;
    expect(req).not.toBeNull();
    expect(req.items.map((it) => it.display)).toEqual(["/p1/assets/a.png", "package.json", "/p1/gone.md"]);
    expect(req.items[req.index].display).toBe("package.json");
    expect(req.context).toEqual({ sessionId: SID, project: "/p1" });
    expect(req.origin).toBe("panel");
  });

  test("上次看过的已掉出列表：单开它一个；列表折叠时这一行仍在", async () => {
    usePreviewHistoryStore.getState().record(SID, { target: { kind: "absolute", path: "/tmp/old/x.png" }, display: "/tmp/old/x.png", preview: "image" });
    await mount();
    await click('[data-testid="session-path-list-toggle"]');
    expect(itemPaths()).toEqual([]);
    expect(document.body.querySelector('[data-testid="session-path-last"]')).not.toBeNull();
    await click('[data-testid="session-path-last"]');
    const req = useUiStore.getState().quickPreview;
    expect(req.items.map((it) => it.display)).toEqual(["/tmp/old/x.png"]);
    expect(req.index).toBe(0);
  });

  test("没有选中会话：整块不渲染", async () => {
    selectedIdMock = null;
    await mount();
    expect(document.body.querySelector('[data-testid="session-path-list"]')).toBeNull();
  });

  test("定位到消息：每条（与上次看到）右侧有定位钮，点一下发 messageJump（去重时定位到第一次出现）；头部计数只算文件", async () => {
    await mount();
    const locate = document.body.querySelectorAll('[data-testid="session-path-locate"]');
    expect(locate.length).toBe(4);
    // 第三行是 package.json（所属消息 e2）
    const pkgLocate = Array.from(document.body.querySelectorAll('[data-testid="session-path-item"]')).find((b) => b.getAttribute("data-file-path") === "package.json")?.parentElement?.querySelector('[data-testid="session-path-locate"]');
    expect(pkgLocate).not.toBeNull();
    await act(async () => {
      pkgLocate.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(useUiStore.getState().messageJump).toEqual({ entryId: "e2", seq: 1, path: { target: { kind: "project", project: "/p1", path: "package.json" }, display: "package.json" } });
    expect(useUiStore.getState().quickPreview).toBeNull();
    // 计数只算文件：目录 /p1/docs/ 不计入
    expect(document.body.querySelector('[data-testid="session-path-list-count"]')?.textContent).toBe(t("files.sessionPaths.count", { n: 3 }));
  });

  test("更早的消息没加载：头部有提示小图标；已加载消息里没有路径：空态文案", async () => {
    useMessagesStore.getState().setEntries(SID, ENTRIES, null, "e4", { hasMore: true, oldestId: "e1" });
    await mount();
    const icon = document.body.querySelector('[data-testid="session-path-list-older-unloaded"]');
    expect(icon?.getAttribute("title")).toBe(t("files.sessionPaths.olderUnloaded"));
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
    mounted = null;
    useMessagesStore.getState().setEntries(SID, [entry("e9", null, "没有路径的一句话")], null, "e9", { hasMore: false, oldestId: "e9" });
    await mount();
    expect(document.body.querySelector('[data-testid="session-path-list-older-unloaded"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="session-path-list-items"]')?.textContent).toContain(t("files.sessionPaths.empty"));
  });
});
