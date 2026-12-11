// @ts-nocheck
// 快速预览的会话范围（2026-12-11）：只收已加载的消息。打开预览、切到会话范围都不再自动往回翻
// 历史（口径：界面只展示最近的数据，任何路径都不把整个会话拉进页面）；更早的没加载只给提示。
// 环境：@happy-dom 全局注册（范围记忆走 localStorage），断言走 store 状态与 fetch 桩的调用记录。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}

const { useUiStore } = await import("@/stores/ui");
const { useMessagesStore } = await import("@/stores/messages");
const { collectSessionPreviewItems, sessionStateHasOlder } = await import("@/lib/quick-preview-scope");
const { saveQuickPreviewScope } = await import("@/lib/file-target");

const SID = "s-preview-scope";
const PROJECT = "/p1";

const fetchCalls: string[] = [];
const originalFetch = globalThis.fetch;

/** 首载整替：entries 是尾窗，paging 是窗口头方向还有没有更早 */
function load(entries: unknown[], paging: { hasMore: boolean; oldestId: string | null }) {
  useMessagesStore.getState().setEntries(SID, entries, null, entries.length > 0 ? entries[entries.length - 1].id : null, paging);
}

/** e0 是没加载的更早条目（窗口头缺口），e1、e2 在已加载的尾窗里 */
function entry(id: string, parentId: string | null, text: string) {
  return { type: "message", id, parentId, timestamp: "2026-12-11T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text }] } };
}

const TAIL = [entry("e1", "e0", "先看 /p1/assets/a.png"), entry("e2", "e1", "再改 /p1/assets/b.png")];

/** 微任务与宏任务各冲刷几轮：原先的自动翻页是异步的，请求在 await 之后才发出 */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

function messageRequests(): string[] {
  return fetchCalls.filter((url) => url.includes("/messages"));
}

beforeEach(() => {
  fetchCalls.length = 0;
  globalThis.fetch = (input: unknown) => {
    fetchCalls.push(typeof input === "string" ? input : input.url);
    return Promise.resolve(new Response(JSON.stringify({ entries: [], hasMore: false, oldestId: null }), { status: 200 }));
  };
  localStorage.clear();
  load(TAIL, { hasMore: true, oldestId: "e1" });
  useUiStore.setState({ quickPreview: null });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  useUiStore.setState({ quickPreview: null });
});

describe("会话范围只收已加载的消息", () => {
  test("会话组就是尾窗里识别出的路径；更早的没加载（hasMore）也照常可判", () => {
    const items = collectSessionPreviewItems(SID, PROJECT);
    expect(items.map((it) => it.display)).toEqual(["/p1/assets/a.png", "/p1/assets/b.png"]);
    expect(sessionStateHasOlder(useMessagesStore.getState().bySession[SID])).toBe(true);
  });

  test("记成会话范围时打开预览：不自动往回翻历史，列表仍是已加载的那两条", async () => {
    saveQuickPreviewScope("session");
    const items = collectSessionPreviewItems(SID, PROJECT);
    useUiStore.getState().openQuickPreviewGroups({ items: [items[0]], index: 0 }, { items, index: 0 }, { sessionId: SID, project: PROJECT });
    await settle();
    expect(useUiStore.getState().quickPreview).toMatchObject({ scope: "session", index: 0 });
    expect(useUiStore.getState().quickPreview.items.map((it: { display: string }) => it.display)).toEqual([
      "/p1/assets/a.png",
      "/p1/assets/b.png",
    ]);
    expect(messageRequests()).toEqual([]);
    expect(useMessagesStore.getState().bySession[SID].entries).toHaveLength(2);
  });

  test("预览里切到会话范围：不自动往回翻历史", async () => {
    saveQuickPreviewScope("message");
    const items = collectSessionPreviewItems(SID, PROJECT);
    useUiStore.getState().openQuickPreviewGroups({ items: [items[0]], index: 0 }, { items, index: 0 }, { sessionId: SID, project: PROJECT });
    expect(useUiStore.getState().quickPreview.scope).toBe("message");
    useUiStore.getState().setQuickPreviewScope("session");
    await settle();
    expect(useUiStore.getState().quickPreview.scope).toBe("session");
    expect(useUiStore.getState().quickPreview.items).toHaveLength(2);
    expect(messageRequests()).toEqual([]);
  });

  test("消息列表自己往回翻了一页（窗口头缺口补上、hasMore 变 false）：会话组刷新后带上更早的那条", () => {
    saveQuickPreviewScope("session");
    const items = collectSessionPreviewItems(SID, PROJECT);
    useUiStore.getState().openQuickPreviewGroups({ items: [items[0]], index: 0 }, { items, index: 0 }, { sessionId: SID, project: PROJECT });
    useMessagesStore.getState().prependEntries(SID, [entry("e0", null, "最早 /p1/assets/z.png")], { hasMore: false, oldestId: "e0" });
    useUiStore.getState().refreshQuickPreviewSession();
    expect(useUiStore.getState().quickPreview.items.map((it: { display: string }) => it.display)).toEqual([
      "/p1/assets/z.png",
      "/p1/assets/a.png",
      "/p1/assets/b.png",
    ]);
    // 当前条目对齐不丢：仍在原先那一条上
    expect(useUiStore.getState().quickPreview.items[useUiStore.getState().quickPreview.index].display).toBe("/p1/assets/a.png");
    expect(sessionStateHasOlder(useMessagesStore.getState().bySession[SID])).toBe(false);
  });

  test("数据未就绪（store 里没有该会话）：会话组为 null、更早提示按没有处理", () => {
    expect(collectSessionPreviewItems("s-not-loaded", PROJECT)).toBeNull();
    expect(sessionStateHasOlder(useMessagesStore.getState().bySession["s-not-loaded"])).toBe(false);
  });
});
