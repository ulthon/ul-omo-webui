// @ts-nocheck
// 预览框来源（2026-12-19 定稿）：message = 聊天链接（本消息组 + 整表会话组，有“只看本消息”开关）；
// panel = 右栏列表 / 上次看到（范围 = 列表当时的筛选，勾选态本次等于右栏的开关，刷新随列表）；
// tool = 工具卡片路径（整表，不受右栏开关影响）。预览框“只看正文”是自己的独立记忆。
// 白屏事故回归：切换序列意外为空时预览框自动关闭而不是渲染崩掉。
// 环境：@happy-dom 全局注册 + createRoot/act，fetch 桩按 path 分发。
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
const { makeQuickPreviewRequest } = await import("@/lib/file-target");
const { usePreviewHistoryStore } = await import("@/stores/preview-history");

const SID = "s-origin";
const PROJECT = "/p1";
const TOOL_ITEM = { target: { kind: "project", project: PROJECT, path: "package.json" }, display: "package.json", preview: "text", entryId: "e2", source: "read" };
const TEXT_ITEM = { target: { kind: "project", project: PROJECT, path: "docs/a.md" }, display: "/p1/docs/a.md", preview: "text", entryId: "e3", source: "text" };
const CTX = { sessionId: SID, project: PROJECT };

function toolEntry(id: string, parentId: string | null, name: string, args: unknown) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "assistant", content: [{ type: "toolCall", id: `tc-${id}`, name, arguments: args }] } };
}
function textEntry(id: string, parentId: string | null, text: string) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "assistant", content: [{ type: "text", text }] } };
}

const originalFetch = globalThis.fetch;
let mounted: { root: ReturnType<typeof createRoot>; container: HTMLElement } | null = null;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountPreview() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(FileQuickPreview));
  });
  mounted = { root, container };
  await settle();
}

const modal = () => document.body.querySelector('[data-testid="file-quick-preview"]');
const scopeBox = () => document.body.querySelector('[data-testid="file-quick-preview-scope"] input');
const textOnlyBox = () => document.body.querySelector('[data-testid="file-quick-preview-text-only"] input');

beforeEach(() => {
  globalThis.fetch = (input: unknown) => {
    const url = typeof input === "string" ? input : input.url;
    const path = decodeURIComponent(new URL(url, "http://x").searchParams.get("path") ?? "");
    return Promise.resolve(
      new Response(JSON.stringify({ project: PROJECT, path, size: 2, mtimeNs: "1", truncated: false, binary: false, content: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  usePreviewHistoryStore.setState({ textOnly: false, dedupe: true, previewTextOnly: false });
  useUiStore.setState({ quickPreview: null, toasts: [] });
  // 已加载窗口里只有工具调用，没有正文路径
  useMessagesStore.getState().setEntries(SID, [toolEntry("e2", null, "read", { path: "package.json" })], null, "e2", { hasMore: false, oldestId: "e2" });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  useUiStore.setState({ quickPreview: null, toasts: [] });
  if (mounted) {
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
    mounted = null;
  }
});

describe("来源 tool（工具卡片路径）：整表、不受右栏开关影响", () => {
  test("没有“只看本消息”开关，“只看正文”固定显示且按预览框自己的记忆；硬切会话范围是空操作；不崩", async () => {
    usePreviewHistoryStore.setState({ textOnly: true });
    act(() => useUiStore.getState().openQuickPreview([TOOL_ITEM], 0, CTX, "tool"));
    await mountPreview();
    const req = useUiStore.getState().quickPreview;
    expect(req.origin).toBe("tool");
    expect(req.session).toBeNull();
    expect(scopeBox()).toBeNull();
    expect(textOnlyBox()).not.toBeNull();
    expect(textOnlyBox().checked).toBe(false);
    expect(textOnlyBox().disabled).toBe(false);
    expect(modal()).not.toBeNull();
    await act(async () => {
      useUiStore.getState().setQuickPreviewScope("session");
    });
    await settle();
    expect(useUiStore.getState().quickPreview?.scope).toBe("message");
    expect(modal()).not.toBeNull();
  });

  test("窗口边界变了（消息列表追加）：整表重收、游标按当前条目对上", async () => {
    act(() => useUiStore.getState().openQuickPreview([TOOL_ITEM], 0, CTX, "tool"));
    await mountPreview();
    expect(useUiStore.getState().quickPreview?.items).toHaveLength(1);
    await act(async () => {
      useMessagesStore.getState().appendEntries(SID, [textEntry("e3", "e2", "正文 /p1/docs/a.md")]);
    });
    await settle();
    const req = useUiStore.getState().quickPreview;
    expect(req.items.map((it) => it.display)).toEqual(["package.json", "/p1/docs/a.md"]);
    expect(req.index).toBe(0);
    expect(req.items[req.index].display).toBe("package.json");
  });
});

describe("来源 panel（右栏列表 / 上次看到）：范围与勾选态都跟右栏", () => {
  beforeEach(() => {
    // 右栏范围里要有正文路径，否则右栏勾着只看正文时列表为空、预览框会被兜底关掉
    useMessagesStore.getState().setEntries(SID, [toolEntry("e2", null, "read", { path: "package.json" }), textEntry("e3", "e2", "正文 /p1/docs/a.md")], null, "e3", { hasMore: false, oldestId: "e2" });
  });

  test("右栏勾了只看正文：预览框打开就是勾上的；在预览框里取消只改预览框自己的记忆，右栏不变；override 清掉", async () => {
    usePreviewHistoryStore.setState({ textOnly: true, previewTextOnly: false });
    act(() => useUiStore.getState().openQuickPreview([TEXT_ITEM], 0, CTX, "panel", true));
    await mountPreview();
    expect(useUiStore.getState().quickPreview?.origin).toBe("panel");
    expect(textOnlyBox().checked).toBe(true);
    expect(modal()).not.toBeNull();
    await act(async () => {
      textOnlyBox().click();
    });
    await settle();
    expect(textOnlyBox().checked).toBe(false);
    expect(useUiStore.getState().quickPreview?.textOnlyOverride).toBeUndefined();
    expect(usePreviewHistoryStore.getState().previewTextOnly).toBe(false);
    expect(usePreviewHistoryStore.getState().textOnly).toBe(true);
    expect(scopeBox()).toBeNull();
  });

  test("右栏没勾、预览框自己勾过：从右栏打开按右栏的（不勾）", async () => {
    usePreviewHistoryStore.setState({ textOnly: false, previewTextOnly: true });
    act(() => useUiStore.getState().openQuickPreview([TEXT_ITEM], 0, CTX, "panel", false));
    await mountPreview();
    expect(textOnlyBox().checked).toBe(false);
  });

  test("右栏开关在预览框开着时再变：开着的预览框不跟随；刷新按右栏新偏好重收范围", async () => {
    usePreviewHistoryStore.setState({ textOnly: true });
    act(() => useUiStore.getState().openQuickPreview([TEXT_ITEM], 0, CTX, "panel", true));
    await mountPreview();
    await act(async () => {
      usePreviewHistoryStore.getState().setTextOnly(false);
      useMessagesStore.getState().appendEntries(SID, [toolEntry("e4", "e3", "read", { path: "package.json" })]);
    });
    await settle();
    expect(textOnlyBox().checked).toBe(true);
    expect(useUiStore.getState().quickPreview?.items.map((it) => it.display)).toEqual(["package.json", "/p1/docs/a.md"]);
  });
});

describe("来源 message（聊天链接）：本消息组 + 整表会话组", () => {
  test("已加载窗口里只有工具路径：会话组 = 整表（含工具路径），勾“整个会话”后切到工具条目不崩（事故回归）", async () => {
    act(() => useUiStore.getState().openQuickPreviewGroups({ items: [TEXT_ITEM], index: 0 }, null, CTX));
    await mountPreview();
    let req = useUiStore.getState().quickPreview;
    expect(req.origin).toBe("message");
    expect(req.session?.items.map((it) => [it.display, it.source])).toEqual([["package.json", "read"]]);
    expect(scopeBox()).not.toBeNull();
    expect(modal()).not.toBeNull();
    await act(async () => {
      useUiStore.getState().setQuickPreviewScope("session");
    });
    await settle();
    req = useUiStore.getState().quickPreview;
    expect(req.scope).toBe("session");
    expect(req.items.map((it) => it.display)).toEqual(["package.json"]);
    expect(modal()).not.toBeNull();
  });

  test("整表为空（窗口里一条路径都没有）：不挂会话组、不显示范围开关", async () => {
    useMessagesStore.getState().setEntries(SID, [textEntry("e9", null, "没有路径")], null, "e9", { hasMore: false, oldestId: "e9" });
    act(() => useUiStore.getState().openQuickPreviewGroups({ items: [TEXT_ITEM], index: 0 }, null, CTX));
    await mountPreview();
    expect(useUiStore.getState().quickPreview?.session).toBeNull();
    expect(scopeBox()).toBeNull();
    expect(modal()).not.toBeNull();
  });

  test("切换序列意外为空：预览框自动关闭，不渲染崩", async () => {
    useUiStore.setState({ quickPreview: makeQuickPreviewRequest({ items: [], index: 0 }, null, 9) });
    await mountPreview();
    expect(modal()).toBeNull();
    expect(useUiStore.getState().quickPreview).toBeNull();
  });
});
