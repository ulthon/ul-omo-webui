// @ts-nocheck
// 工具卡片路径点击按整表打开（2026-12-19）：与右栏列表同一组（同样的去重 / 只看正文偏好），条目带来源，
// 游标落在被点的那条；只看正文开着时工具条目不在组里，单开它一个。环境：@happy-dom + createRoot/act，
// sessions store 用 vi.mock，fetch 桩按 path 答 stat。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/stores/sessions", () => ({
  useActiveProject: () => "/p1",
  useSessionsStore: (sel: (s: { selectedId: string | null }) => unknown) => sel({ selectedId: "s-tool" }),
}));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ToolPathLink } = await import("../tool-path-link");
const { useUiStore } = await import("@/stores/ui");
const { useMessagesStore } = await import("@/stores/messages");
const { usePreviewHistoryStore } = await import("@/stores/preview-history");

const SID = "s-tool";
const entries = [
  { type: "message", id: "e1", parentId: null, timestamp: "t", message: { role: "assistant", content: [{ type: "text", text: "看 /p1/assets/a.png" }] } },
  { type: "message", id: "e2", parentId: "e1", timestamp: "t", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "package.json" } }] } },
  { type: "message", id: "e3", parentId: "e2", timestamp: "t", message: { role: "assistant", content: [{ type: "text", text: "再看 /p1/gone.md" }] } },
];

let root = null;
let container = null;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount(withHeader = false) {
  container = document.createElement("div");
  container.setAttribute("data-entry-key", "e2");
  document.body.appendChild(container);
  root = createRoot(container);
  const link = createElement(ToolPathLink, { path: "package.json", name: "read" });
  await act(async () => {
    // withHeader：模伃卡片头整行是 <button>，验证路径上的按键不冒泡触发折叠
    root.render(withHeader ? createElement("button", { type: "button", id: "card-header", onClick: () => (headerClicks += 1) }, link) : link);
  });
}

let headerClicks = 0;

async function key(keyName: string) {
  const el = container.querySelector('[data-testid="tool-card-path"]');
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent("keyup", { key: keyName, bubbles: true, cancelable: true }));
  });
  await settle();
}

async function click() {
  const el = container.querySelector('[data-testid="tool-card-path"]');
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
}

beforeEach(async () => {
  globalThis.fetch = (input) => {
    const url = typeof input === "string" ? input : input.url;
    const path = decodeURIComponent(new URL(url, "http://x").searchParams.get("path") ?? "");
    return Promise.resolve(new Response(JSON.stringify({ path, real: path, kind: "file", size: 1, mtimeNs: "1" }), { status: 200, headers: { "content-type": "application/json" } }));
  };
  usePreviewHistoryStore.setState({ dedupe: true, textOnly: false });
  useUiStore.setState({ quickPreview: null, toasts: [] });
  useMessagesStore.getState().setEntries(SID, entries, null, "e3", { hasMore: false, oldestId: "e1" });
  await mount();
});

afterEach(async () => {
  if (root) {
    await act(async () => root.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe("工具卡片路径按整表打开", () => {
  test("点工具路径：预览框按整表打开、条目带来源、游标落在被点的工具条目上", async () => {
    await click();
    const req = useUiStore.getState().quickPreview;
    expect(req).not.toBeNull();
    expect(req.items.map((it) => [it.display, it.source])).toEqual([
      ["/p1/assets/a.png", "text"],
      ["package.json", "read"],
      ["/p1/gone.md", "text"],
    ]);
    expect(req.index).toBe(1);
    expect(req.context).toEqual({ sessionId: SID, project: "/p1" });
  });

  test("右栏只看正文开着也不影响：工具路径按整表打开（origin=tool），预览框的勾选按它自己的记忆", async () => {
    usePreviewHistoryStore.setState({ textOnly: true, previewTextOnly: false });
    await click();
    const req = useUiStore.getState().quickPreview;
    expect(req.origin).toBe("tool");
    expect(req.items.map((it) => [it.display, it.source])).toEqual([
      ["/p1/assets/a.png", "text"],
      ["package.json", "read"],
      ["/p1/gone.md", "text"],
    ]);
    expect(req.index).toBe(1);
    expect(req.textOnlyOverride).toBeUndefined();
  });

  test("键盘：Enter 打开整表；Space 被拦住不冒泡到卡片头；看过的路径加底色", async () => {
    await act(async () => root.unmount());
    container.remove();
    headerClicks = 0;
    await mount(true);
    await key("Enter");
    expect(useUiStore.getState().quickPreview?.origin).toBe("tool");
    expect(useUiStore.getState().quickPreview?.items.map((it) => it.display)).toEqual(["/p1/assets/a.png", "package.json", "/p1/gone.md"]);
    expect(headerClicks).toBe(0);
    await key(" ");
    expect(headerClicks).toBe(0);
    // 看过的路径：记录后重渲染出底色
    const span = container.querySelector('[data-testid="tool-card-path"]');
    expect(span.getAttribute("data-viewed")).toBeNull();
    await act(async () => {
      usePreviewHistoryStore.getState().record(SID, { target: { kind: "project", project: "/p1", path: "package.json" }, display: "package.json", preview: "text" });
    });
    await settle();
    const marked = container.querySelector('[data-testid="tool-card-path"]');
    expect(marked.getAttribute("data-viewed")).toBe("1");
    expect(marked.className).toContain("bg-primary/10");
  });
});
