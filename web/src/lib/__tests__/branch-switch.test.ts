// 分支切换共享入口（分支体验第三批 T3b，2026-12-18）：switchSibling 调用序列 =
// resolveBranchLeaf → store.switchLeaf(resume)（经真实 request 层出网）→ ok 出落地 toast；
// 前置门拒绝只出 store 的那一条提示（不双推）。网络经 fetch 桩拦截，api 模块真实加载。
// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

const SID = "s1";
const realFetch = globalThis.fetch;

function msg(id, parentId, role = "user", text = id) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  };
}

/** 主干 u1→a1→u2→a2；u2b 是 u2 的兄弟（父 a1），其回复 a2b */
const ENTRIES = [
  msg("u1", null),
  msg("a1", "u1", "assistant"),
  msg("u2", "a1"),
  msg("a2", "u2", "assistant"),
  msg("u2b", "a1"),
  msg("a2b", "u2b", "assistant"),
];

let store, ui, switchSibling;
let nav, windows;

beforeEach(async () => {
  ({ useMessagesStore: store } = await import("@/stores/messages"));
  ({ useUiStore: ui } = await import("@/stores/ui"));
  ({ switchSibling } = await import("@/lib/branch-switch"));
  nav = [];
  windows = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init?.method ?? "GET";
    if (method === "POST" && url.endsWith("/navigate")) {
      nav.push(JSON.parse(String(init.body)));
      const leaf = nav.at(-1).entryId === "u2b" ? "a2b" : nav.at(-1).entryId;
      return new Response(JSON.stringify({ sessionId: SID, leafId: leaf }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/messages?")) {
      windows.push(url);
      const leaf = new URL(url, "http://x").searchParams.get("leaf") ?? "a2";
      return new Response(
        JSON.stringify({ sessionId: SID, entries: [msg("u1", null), msg("a1", "u1", "assistant"), msg("u2b", "a1"), msg(leaf, "u2b", "assistant")], leafId: leaf, cursor: leaf, hasMore: false, oldestId: "u1" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  store.setState({ bySession: {} });
  ui.setState({ toasts: [] });
  store.getState().setEntries(SID, ENTRIES, "a2", "a2");
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("switchSibling 共享入口", () => {
  test("序列：resolveBranchLeaf（兄弟 user → 子树最深 assistant）→ switchLeaf(resume) → 路径窗 → 落地 toast 恰一条", async () => {
    const r = await switchSibling(SID, "u2b", "pager");
    expect(r.ok).toBe(true);
    expect(nav).toHaveLength(1);
    expect(nav[0]).toEqual({ entryId: "a2b", intent: "resume", expectedLeafId: "a2" });
    expect(windows.some((u) => u.includes("path=1") && u.includes("leaf=a2b"))).toBe(true);
    expect(store.getState().bySession[SID].viewLeafId).toBe("a2b");
    expect(ui.getState().toasts).toHaveLength(1);
  });

  test("前置门拒绝（导航在途）：不双推 toast，只有 store 的忙碌提示", async () => {
    store.setState((s) => ({ bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], navigating: true } } }));
    const r = await switchSibling(SID, "u2b", "tree");
    expect(r).toEqual({ ok: false, reason: "busy" });
    expect(nav).toHaveLength(0);
    expect(ui.getState().toasts).toHaveLength(1);
  });

  test("不传 entries 时用 store 槽内条目解析叶", async () => {
    const r = await switchSibling(SID, "u2b", "panel");
    expect(r.ok).toBe(true);
    expect(nav[0].entryId).toBe("a2b");
  });
});
