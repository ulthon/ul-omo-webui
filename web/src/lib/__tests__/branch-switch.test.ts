// 分支切换共享入口（分支体验第三批 T3b，2026-12-18）：switchSibling 调用序列 =
// resolveBranchLeaf → store.switchLeaf(resume)（经真实 request 层出网）→ ok 出落地 toast；
// 前置门拒绝只出 store 的那一条提示（不双推）。网络经 fetch 桩拦截，api 模块真实加载。
// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach } from "vitest";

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
let nav, windows, drafts, selectEditorText;

beforeEach(async () => {
  ({ useMessagesStore: store } = await import("@/stores/messages"));
  ({ useUiStore: ui } = await import("@/stores/ui"));
  ({ switchSibling } = await import("@/lib/branch-switch"));
  nav = [];
  windows = [];
  drafts = [];
  selectEditorText = undefined;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init?.method ?? "GET";
    if (method === "POST" && url.endsWith("/navigate")) {
      nav.push(JSON.parse(String(init.body)));
      // resume 解析到分支终点 a2b；select 叶=目标本身（引擎把叶退到它之前的嫁接位，此处简化为该条）
      const leaf = nav.at(-1).intent !== "select" && nav.at(-1).entryId === "u2b" ? "a2b" : nav.at(-1).entryId;
      // select 命中 user 消息时引擎回传 editorText（R1 回填源）；selectEditorText 缺省模拟不回传
      const body = { sessionId: SID, leafId: leaf };
      if (nav.at(-1).intent === "select" && selectEditorText !== undefined) body.editorText = selectEditorText;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "PUT" && url.endsWith("/draft")) {
      drafts.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, sessionId: SID, draft: null }), { status: 200, headers: { "content-type": "application/json" } });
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
  ui.setState({ toasts: [], composerHasText: {}, draftRefill: null });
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

  // ── R1（2026-12-18）：意图由调用点显式传；点自己发的消息 = select 撤回回填 ──

  test("R1 守卫：pager/keys 面传 user 目标且不传 intent → 仍 resume 解析到分支终点（看兄弟）", async () => {
    await switchSibling(SID, "u2b", "pager");
    await switchSibling(SID, "u2b", "keys");
    expect(nav.map((n) => [n.entryId, n.intent])).toEqual([
      ["a2b", "resume"],
      ["a2b", "resume"],
    ]);
    expect(drafts).toHaveLength(0);
  });

  test("R1：tree 面 user 目标 + select → 目标为该条本身、不解析；引擎原文 putDraft + 回填信号 + 撤回提示", async () => {
    selectEditorText = "原文";
    const r = await switchSibling(SID, "u2b", "tree", undefined, { intent: "select" });
    expect(r.ok).toBe(true);
    expect(nav[0]).toEqual({ entryId: "u2b", intent: "select", expectedLeafId: "a2" });
    expect(windows.some((u) => u.includes("path=1") && u.includes("leaf=u2b"))).toBe(true);
    expect(drafts).toEqual([{ content: "原文" }]);
    expect(ui.getState().draftRefill?.sessionId).toBe(SID);
    expect(ui.getState().toasts.map((x) => x.text)).toEqual(["已撤回到此消息之前，原文已放回输入框，发送即在这里长出新分支"]);
  });

  test("R1：输入框非空 → 不写服务端草稿、不发回填信号，提示原因", async () => {
    selectEditorText = "原文";
    ui.setState({ composerHasText: { [SID]: true } });
    const r = await switchSibling(SID, "u2b", "panel", undefined, { intent: "select" });
    expect(r.ok).toBe(true);
    expect(nav[0].intent).toBe("select");
    expect(drafts).toHaveLength(0);
    expect(ui.getState().draftRefill).toBeNull();
    expect(ui.getState().toasts.map((x) => x.text)).toEqual(["已撤回到此消息之前；输入框非空，原文未回填"]);
  });

  test("R1：引擎未回 editorText → 从已加载条目取该条原文回填", async () => {
    await switchSibling(SID, "u2b", "tree", ENTRIES, { intent: "select" });
    expect(drafts).toEqual([{ content: "u2b" }]);
    expect(ui.getState().toasts[0].text).toContain("原文已放回输入框");
  });

  test("R1：原文也取不到（条目不在窗口）→ 只提示撤回，不写草稿", async () => {
    const r = await switchSibling(SID, "u2b", "tree", ENTRIES.filter((e) => e.id !== "u2b"), { intent: "select" });
    expect(r.ok).toBe(true);
    expect(drafts).toHaveLength(0);
    expect(ui.getState().toasts.map((x) => x.text)).toEqual(["已撤回到此消息之前，发送即在这里长出新分支"]);
  });

  // ── R2 / V3（2026-12-18）：分支视图段行直达 ──

  test("V3 段行直达：raw resume 不经 resolveBranchLeaf，目标就是段末原始 id（user 也不解析、不回填）", async () => {
    const r = await switchSibling(SID, "u2b", "panel", undefined, { intent: "resume", raw: true });
    expect(r.ok).toBe(true);
    expect(nav[0]).toEqual({ entryId: "u2b", intent: "resume", expectedLeafId: "a2" });
    expect(drafts).toHaveLength(0);
    expect(ui.getState().toasts.map((x) => x.text)).toEqual(["已切换分支"]);
  });
});
