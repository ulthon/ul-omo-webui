// @ts-nocheck
// 键盘切兄弟分支（分支体验第三批 T7，2026-12-18）：Alt+←/→ 切到最近分叉点的上一个/下一个兄弟；
// 到头不动；焦点在可编辑控件 / 分隔条、会话树浮层开着、IME 组合中让路；无分叉会话不出网；
// nearestForkSibling 纯函数在嫁接簿记链下与 pager 序位一致。
// 环境说明同 session-tree-click-chain.test.tsx：@ts-nocheck + 动态 import + @happy-dom 全局注册
// + createRoot + act；网络统一 fetch 桩（api 模块真实加载，只拦 fetch）。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
window.matchMedia = ((query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatView } = await import("@/components/chat/chat-view");
const { useMessagesStore } = await import("@/stores/messages");
const { useSessionsStore } = await import("@/stores/sessions");
const { useUiStore } = await import("@/stores/ui");
const { nearestForkSibling } = await import("@/components/chat/branch-path-data");
const { shortcutGroups } = await import("@/lib/shortcuts");

const SID = "s-branch-keys";
function msgEntry(id, parentId, role, text) {
  return { id, parentId, type: "message", message: { role, content: [{ type: "text", text }] } };
}
/** u1 下三兄弟：a1（分支一）、u2→a2（分支二）、u3→a3（分支三，当前叶） */
const ENTRIES = [
  msgEntry("u1", null, "user", "请只回复一句话"),
  msgEntry("a1", "u1", "assistant", "分支一完成"),
  { id: "c1", parentId: "a1", type: "custom", customType: "usage" },
  msgEntry("u2", "u1", "user", "请只回复一句话：分支二完成"),
  msgEntry("a2", "u2", "assistant", "分支二完成"),
  msgEntry("u3", "u1", "user", "请只回复一句话：分支三完成"),
  msgEntry("a3", "u3", "assistant", "分支三完成"),
];
/** 线性链：无分叉 */
const LINEAR = [msgEntry("u1", null, "user", "一"), msgEntry("a1", "u1", "assistant", "二"), msgEntry("u2", "a1", "user", "三"), msgEntry("a2", "u2", "assistant", "四")];
const realFetch = globalThis.fetch;
let nav;
let entriesForLoad = ENTRIES;
function installFetch() {
  nav = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init?.method ?? "GET";
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    const p = new URL(url, "http://localhost").pathname;
    const scope = `/api/sessions/${SID}`;
    if (method === "POST" && p === `${scope}/navigate`) {
      const body = JSON.parse(init?.body ?? "{}");
      nav.push({ url: p, body });
      return json({ sessionId: SID, leafId: body.entryId });
    }
    if (method === "GET" && p === `${scope}/tree`) return json({ sessionId: SID, source: "disk", nodes: [], activeLeafId: null });
    if (method === "GET" && p === `${scope}/messages`) {
      const leaf = entriesForLoad.at(-1).id;
      return json({ sessionId: SID, entries: entriesForLoad, cursor: leaf, leafId: leaf, hasMore: false, oldestId: null });
    }
    if (method === "GET" && p === `${scope}/model-changes`) return json({ sessionId: SID, entries: [] });
    if (method === "GET" && p === `${scope}/questions`) return json({ sessionId: SID, questions: [] });
    if (method === "GET" && p === `${scope}/queue`) return json({ sessionId: SID, steering: [], followUp: [], ordered: [] });
    if (method === "GET" && p === `${scope}/draft`) return json({ sessionId: SID, draft: null });
    if (method === "POST" && p === `${scope}/read`) return json({ ok: true, sessionId: SID, meta: null });
    if (method === "GET" && p === "/api/sessions") return json({ project: null, archived: "false", sessions: [] });
    if (method === "GET" && p === "/api/settings") return json({ settings: {} });
    if (method === "GET" && p === "/api/usage") return json({ sessionId: SID, usage: {} });
    return json({ ok: true });
  };
  return nav;
}
let mounted = null;
function mountChat() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(ChatView));
  });
  mounted = { host, root };
}
async function flush(times = 4) {
  for (let i = 0; i < times; i++) await act(async () => {});
}
function key(target, k, init = {}) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
  });
}
describe("键盘切兄弟分支（T7）", () => {
  beforeEach(() => {
    entriesForLoad = ENTRIES;
    useMessagesStore.setState({ bySession: {}, treeBySession: {} });
    useSessionsStore.setState({ selectedId: SID, runStates: {}, byProject: {} });
    useUiStore.setState({ toasts: [], quickPreview: null, shortcutsHelpOpen: false });
    installFetch();
  });
  afterEach(() => {
    if (mounted) {
      act(() => mounted.root.unmount());
      mounted.host.remove();
      mounted = null;
    }
    globalThis.fetch = realFetch;
  });

  test("(1) 当前叶是最后一个兄弟：Alt+→ 不动；Alt+← 切到上一个兄弟分支（resolveBranchLeaf 落分支终点）", async () => {
    mountChat();
    await flush();
    key(window, "ArrowRight", { altKey: true });
    await flush();
    expect(nav.length).toBe(0);
    key(window, "ArrowLeft", { altKey: true });
    await flush(6);
    expect(nav.length).toBe(1);
    expect(nav[0].body).toEqual({ entryId: "a2", intent: "resume", expectedLeafId: "a3" });
    // 切到分支二后 Alt+→ 回到分支三（最近分叉点的下一个兄弟）
    key(window, "ArrowRight", { altKey: true });
    await flush(6);
    expect(nav.length).toBe(2);
    expect(nav[1].body.entryId).toBe("a3");
  });

  test("(2) 让路：焦点在输入框 / 分隔条、会话树浮层开着、IME 组合中、无 Alt 的方向键——均不出网", async () => {
    mountChat();
    await flush();
    const textarea = document.querySelector("textarea");
    expect(textarea).not.toBeNull();
    key(textarea, "ArrowLeft", { altKey: true });
    key(window, "ArrowLeft");
    key(window, "ArrowLeft", { altKey: true, isComposing: true });
    key(window, "ArrowLeft", { altKey: true, shiftKey: true });
    const sep = document.createElement("div");
    sep.setAttribute("role", "separator");
    document.body.appendChild(sep);
    key(sep, "ArrowLeft", { altKey: true });
    sep.remove();
    await flush();
    expect(nav.length).toBe(0);
    // 浮层开着让路
    act(() => {
      document.querySelector('[data-testid="session-tree-button"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(document.querySelector('[data-testid="session-tree-overlay"]')).not.toBeNull();
    key(window, "ArrowLeft", { altKey: true });
    await flush();
    expect(nav.length).toBe(0);
    // 快捷键帮助开着让路
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    act(() => {
      useUiStore.getState().setShortcutsHelpOpen(true);
    });
    key(window, "ArrowLeft", { altKey: true });
    await flush();
    expect(nav.length).toBe(0);
    act(() => {
      useUiStore.getState().setShortcutsHelpOpen(false);
    });
    key(window, "ArrowLeft", { altKey: true });
    await flush(6);
    expect(nav.length).toBe(1);
  });

  test("(3) 无分叉会话：Alt+←/→ 不出网", async () => {
    entriesForLoad = LINEAR;
    mountChat();
    await flush();
    key(window, "ArrowLeft", { altKey: true });
    key(window, "ArrowRight", { altKey: true });
    await flush();
    expect(nav.length).toBe(0);
  });

  test("(4) nearestForkSibling 纯函数：由近到远找分叉；嫁接簿记链下与 pager 序位同源", () => {
    // 叶在簿记 c1（a1 的子）：向上先到 a1（三兄弟之一，index 0）→ prev 无（到头）、next=u2
    expect(nearestForkSibling(ENTRIES, "c1", "prev")).toBeNull();
    expect(nearestForkSibling(ENTRIES, "c1", "next")).toBe("u2");
    // 叶 a3（u3 的子，index 2）→ prev=u2
    expect(nearestForkSibling(ENTRIES, "a3", "prev")).toBe("u2");
    expect(nearestForkSibling(ENTRIES, "a3", "next")).toBeNull();
    // 线性链无分叉
    expect(nearestForkSibling(LINEAR, "a2", "prev")).toBeNull();
    expect(nearestForkSibling(LINEAR, "a2", "next")).toBeNull();
    // 悬空叶（不在 entries）：不抛、null
    expect(nearestForkSibling(ENTRIES, "missing", "prev")).toBeNull();
    // 环守卫：a↔b 互为父不死循环
    const cyc = [msgEntry("a", "b", "user", "a"), msgEntry("b", "a", "user", "b")];
    expect(nearestForkSibling(cyc, "a", "next")).toBeNull();
  });

  test("(5) 注册表：global 分组含 Alt+←/→ 两条，描述键在 zh/en 词典齐备", async () => {
    const { shortcuts: zh } = await import("@/i18n/zh/shortcuts");
    const { shortcuts: en } = await import("@/i18n/en/shortcuts");
    const global = shortcutGroups("ctrl-enter").find((g) => g.id === "global");
    const prev = global.entries.find((e) => e.id === "branch-prev");
    const next = global.entries.find((e) => e.id === "branch-next");
    expect(prev.keys).toEqual(["Alt+←"]);
    expect(next.keys).toEqual(["Alt+→"]);
    expect(zh.desc.branchPrev).toContain("上一个");
    expect(zh.desc.branchNext).toContain("下一个");
    expect(en.desc.branchPrev).toContain("previous");
    expect(en.desc.branchNext).toContain("next");
  });
});
