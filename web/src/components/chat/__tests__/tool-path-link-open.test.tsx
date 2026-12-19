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

async function mount() {
  container = document.createElement("div");
  container.setAttribute("data-entry-key", "e2");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(ToolPathLink, { path: "package.json", name: "read" }));
  });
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

  test("只看正文开着：工具条目不在组里，单开它一个（仍带来源，预览框里勾选项禁用）", async () => {
    usePreviewHistoryStore.setState({ textOnly: true });
    await click();
    const req = useUiStore.getState().quickPreview;
    expect(req.items.map((it) => [it.display, it.source])).toEqual([["package.json", "read"]]);
    expect(req.index).toBe(0);
  });
});
