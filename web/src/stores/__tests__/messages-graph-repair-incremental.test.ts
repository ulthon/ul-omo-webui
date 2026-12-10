// 图谱修复增量优先（2026-12-07）：store.repairEntriesGraph 的增量拼接契约。
// 背景：引擎每回合在用户消息前追加不通知的簿记条目（实测 4 条，含用户消息的父条目），
// 前端判悬空后此前一律 full=1 整份拉取（大会话单次 10~150MB）。现在先取 ?cursor= 增量页
// （游标之后的全部条目）并集落地，页内找不到悬空父或取数失败再全量。
// 只断言机器值：数组序、叶、游标、翻页锚、取数调用与返回的落地方式。
// @ts-nocheck
import { describe, expect, test, beforeEach, vi } from "vitest";

const { useMessagesStore } = await import("@/stores/messages");
const { diag } = await import("@/lib/diag");

const SID = "s1";

function msg(id, parentId, role = "user", text = id) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  };
}
function bk(id, parentId, customType = "bookkeeping") {
  return { type: "custom", id, parentId, customType };
}
function page(entries, leafId, sessionId = SID) {
  return { sessionId, entries, leafId, cursor: leafId, hasMore: false, oldestId: entries[0]?.id ?? null };
}

/** 尾窗形态：主干 + 嫁接尾 bk4（本地叶/游标） */
const TAIL = [msg("t1", null), msg("a1", "t1", "assistant"), bk("bk4", "a1")];
/** 游标 bk4 之后的增量页：不通知的簿记链 env + 用户消息 u4（父 env）+ 回复 a4 */
const INCR = [bk("env", "bk4", "environment-context"), msg("u4", "env"), msg("a4", "u4", "assistant")];

function seed(extra = {}) {
  useMessagesStore.getState().setEntries(SID, TAIL, "bk4", "bk4");
  useMessagesStore.setState((s) => ({
    bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], hasMore: true, oldestId: "t1", ...extra } },
  }));
}

beforeEach(() => {
  useMessagesStore.setState({ bySession: {} });
  vi.restoreAllMocks();
});

describe("repairEntriesGraph 增量优先", () => {
  test("增量页含悬空父 → 追到文件尾后一份合并页落地：数组序 = 文件序、叶与游标锚到页叶、翻页锚不变", async () => {
    seed();
    const cursors = [];
    const fetchAfter = vi.fn(async (cursor) => {
      cursors.push(cursor);
      return cursor === "bk4" ? page(INCR, "a4") : page([], "a4"); // 空页 = 文件尾
    });
    const info = vi.spyOn(diag, "info");
    const mode = await useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter, missingParentId: "env" });
    expect(mode).toBe("incr");
    expect(cursors).toEqual(["bk4", "a4"]); // 页游标已到文件尾：续探一次空页收口
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk4", "env", "u4", "a4"]);
    expect(st.leafId).toBe("a4");
    expect(st.cursor).toBe("a4");
    expect(st.hasMore).toBe(true); // 向上翻页锚不受增量页影响
    expect(st.oldestId).toBe("t1");
    expect(info.mock.calls.find((c) => c[0] === "messages" && c[1] === "graph-repair")?.[2]).toMatchObject({
      mode: "incr",
      pageEntries: 3,
      liveArrivals: 0,
    });
  });

  test("悬空条目先经 SSE 入列（重链越过它）：入列前活叶为锚取增量，页把它按文件序补回父链之后", async () => {
    seed();
    // 悬空的 u4 已由消息通道入列（父 env 不在图，被重链延伸当前路径：叶/游标越过它）
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: { ...msg("u4", "env"), message: { role: "user", content: [{ type: "text", text: "u4" }] } },
    });
    expect(useMessagesStore.getState().bySession[SID].leafId).toBe("u4");
    const cursors = [];
    const fetchAfter = vi.fn(async (cursor) => {
      cursors.push(cursor); // 第一锚必须是入列前活叶 bk4（不是已越过的 u4）
      return cursor === "bk4" ? page(INCR, "a4") : page([], "a4");
    });
    const mode = await useMessagesStore.getState().repairEntriesGraph(SID, {
      fetchAfter,
      missingParentId: "env",
      anchorCursor: "bk4",
    });
    expect(mode).toBe("incr");
    expect(cursors[0]).toBe("bk4");
    const st = useMessagesStore.getState().bySession[SID];
    // u4 的 SSE 副本被页内文件版替换，排在父链之后
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk4", "env", "u4", "a4"]);
    expect(st.leafId).toBe("a4");
  });

  test("取数期间到达的增量落在页之后并推进叶（活条目不丢、数组序不乱）", async () => {
    seed();
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const fetchAfter = vi.fn(async (_cursor) => {
      await gate;
      return page(INCR, "a4");
    });
    const pending = useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter });
    // 取数在途：SSE 推进 a5（父 a4 尚不在图，被重链到当前叶之后）
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: { ...msg("a5", "a4", "assistant"), message: { role: "assistant", content: [{ type: "text", text: "a5" }] } },
    });
    release();
    expect(await pending).toBe("incr");
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk4", "env", "u4", "a4", "a5"]);
    expect(st.leafId).toBe("a5"); // 叶沿页叶 + 活增量推进
    expect(st.cursor).toBe("a4"); // 游标 = 页游标（与全量路径同口径）
  });

  test("取数期间向上翻页头插：头插条目排在页之前", async () => {
    seed();
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const fetchAfter = vi.fn(async () => {
      await gate;
      return page(INCR, "a4");
    });
    const pending = useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter });
    useMessagesStore.getState().prependEntries(SID, [msg("t0", null)], { hasMore: false, oldestId: "t0" });
    release();
    expect(await pending).toBe("incr");
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["t0", "t1", "a1", "bk4", "env", "u4", "a4"]);
    expect(st.hasMore).toBe(false); // 翻页更新过的锚不被增量落地改回
    expect(st.oldestId).toBe("t0");
  });

  test("增量页不含悬空父且无后续可补 → 向更早取窗找到父返回 backfilled；不给 fetchWindow 则不落地（返回 null）", async () => {
    seed();
    // 增量页不含父、页非空但游标不推进（页游标 = 当前游标）→ 停补，转找父
    const fetchWindow = vi.fn(async (opts) => {
      expect(opts).toEqual({ before: "t1" }); // 从本地最老真实条目起回溯
      return page([bk("env", "bk4", "environment-context"), msg("u4", "env"), msg("a4", "u4", "assistant")], "a4");
    });
    const fetchAfter = vi.fn(async () => page([msg("x9", "bk4")], "bk4"));
    const mode = await useMessagesStore.getState().repairEntriesGraph(SID, { fetchWindow, fetchAfter, missingParentId: "env" });
    expect(mode).toBe("backfilled");
    expect(fetchAfter).toHaveBeenCalledTimes(1);
    expect(fetchWindow).toHaveBeenCalledTimes(1);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.some((e) => e.id === "env")).toBe(true);

    useMessagesStore.setState({ bySession: {} });
    seed();
    const mode2 = await useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter: async () => page([], "bk4"), missingParentId: "env" });
    expect(mode2).toBe(null);
    expect(useMessagesStore.getState().bySession[SID].entries.map((e) => e.id)).toEqual(["t1", "a1", "bk4"]);
  });

  test("增量页被截断（页非空、游标推进、页不含父）→ 继续累积至文件尾后一份合并页落地：数组序 = 文件序（含 SSE 活尾）", async () => {
    seed();
    // SSE 活尾先入列（悬空 u4 挂 env，重链越过它）：本地 [t1,a1,bk4,env,u4,a4]
    useMessagesStore.getState().appendEntries(SID, [bk("env", "bk4", "environment-context")]);
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: { ...msg("u4", "env"), message: { role: "user", content: [{ type: "text", text: "u4" }] } },
    });
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: { ...msg("a4", "u4", "assistant"), message: { role: "assistant", content: [{ type: "text", text: "a4" }] } },
    });
    expect(useMessagesStore.getState().bySession[SID].leafId).toBe("a4"); // 活叶已在 SSE 尾
    // 增量窗在 bk4 与活尾之间的截断页：页间互不重叠，第三页才把父与文件版 u4/a4 带回
    const pagesByCursor = {
      bk4: page([msg("x9", "bk4"), msg("x10", "x9")], "x10"),
      x10: page([msg("x11", "x10"), msg("x12", "x11")], "x12"),
      x12: page([bk("env", "x12", "environment-context"), msg("u4", "env"), msg("a4", "u4", "assistant")], "a4"),
      a4: page([], "a4"),
    };
    const cursors = [];
    const fetchAfter = vi.fn(async (cursor) => {
      cursors.push(cursor);
      return pagesByCursor[cursor];
    });
    const info = vi.spyOn(diag, "info");
    const mode = await useMessagesStore.getState().repairEntriesGraph(SID, {
      fetchAfter,
      missingParentId: "env",
      anchorCursor: "bk4", // 分发层以悬空链之前的活叶为锚（活尾已把游标推进到 a4）
    });
    expect(mode).toBe("incr");
    // 追到文件尾（空页收口）：恰 4 次，游标逐页推进
    expect(cursors).toEqual(["bk4", "x10", "x12", "a4"]);
    const st = useMessagesStore.getState().bySession[SID];
    // 数组序 = 文件序：续页排在 SSE 活尾之前，活尾被页内文件版按位收敛（不排到活尾之后）
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk4", "x9", "x10", "x11", "x12", "env", "u4", "a4"]);
    expect(st.leafId).toBe("a4"); // 活叶锚定（合并页叶 = 最后非空页叶）
    expect(st.cursor).toBe("a4");
    expect(st.hasMore).toBe(true); // 翻页锚不受增量页影响
    expect(st.oldestId).toBe("t1");
    // 每个非空续页记 window kind=cursor 诊断
    const windowLogs = info.mock.calls.filter((c) => c[0] === "messages" && c[1] === "window");
    expect(windowLogs.map((c) => c[2])).toEqual([
      { sessionId: "s1", kind: "cursor", entries: 2, hasMore: false },
      { sessionId: "s1", kind: "cursor", entries: 3, hasMore: false },
    ]);
  });

  test("连续 5 页仍不到文件尾（末页非空且游标推进）→ 什么都不落地返回 capped（恰 5 次 fetchAfter，零 fetchWindow）", async () => {
    seed();
    // SSE 活尾（悬空 u4）：本地叶 u4、游标 bk4 不动
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: { ...msg("u4", "env"), message: { role: "user", content: [{ type: "text", text: "u4" }] } },
    });
    expect(useMessagesStore.getState().bySession[SID].leafId).toBe("u4");
    let n = 0;
    const fetchAfter = vi.fn(async (cursor) => {
      n++;
      return page([msg("x" + n, cursor === "bk4" ? "bk4" : "x" + (n - 1))], "x" + n);
    });
    const fetchWindow = vi.fn();
    const warn = vi.spyOn(diag, "warn");
    const stBefore = { ...useMessagesStore.getState().bySession[SID] };
    const mode = await useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter, fetchWindow, missingParentId: "env" });
    expect(mode).toBe("capped");
    expect(fetchAfter).toHaveBeenCalledTimes(5); // CATCH_UP_MAX_PAGES 封顶
    expect(fetchWindow).not.toHaveBeenCalled(); // 封顶即收口，不转找父
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries).toEqual(stBefore.entries); // 零落地：条目/叶/游标/翻页锚全不动
    expect(st.leafId).toBe("u4");
    expect(st.cursor).toBe(stBefore.cursor);
    expect(st.hasMore).toBe(stBefore.hasMore);
    expect(st.oldestId).toBe(stBefore.oldestId);
    expect(warn.mock.calls.find((c) => c[1] === "graph-repair-capped")?.[2]).toMatchObject({
      sessionId: "s1",
      pages: 5,
    });
  });

  test("增量取数失败（409 游标失效）→ 直接走向更早找父", async () => {
    seed();
    const fetchWindow = vi.fn(async () => page([bk("env", "bk4", "environment-context"), msg("u4", "env")], "u4"));
    const fetchAfter = vi.fn(async () => {
      throw new Error("cursor_invalid");
    });
    const mode = await useMessagesStore.getState().repairEntriesGraph(SID, { fetchWindow, fetchAfter, missingParentId: "env" });
    expect(mode).toBe("backfilled");
    expect(fetchAfter).toHaveBeenCalledTimes(1);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.some((e) => e.id === "env")).toBe(true);
  });

  test("三窗仍缺 → unresolved（diag.warn 记账）且零 full 口径请求", async () => {
    seed();
    let n = 0;
    const fetchWindow = vi.fn(async (opts) => {
      n++;
      const id = "w" + n;
      // hasMore=true + 锚推进：模拟窗外还有更早（三窗都补不到父）
      return { sessionId: SID, entries: [msg(id, opts?.before)], leafId: id, cursor: id, hasMore: true, oldestId: id };
    });
    const warn = vi.spyOn(diag, "warn");
    const fetchAfter = vi.fn(async () => page([], "bk4"));
    const mode = await useMessagesStore.getState().repairEntriesGraph(SID, { fetchWindow, fetchAfter, missingParentId: "nope" });
    expect(mode).toBe("unresolved");
    expect(fetchWindow).toHaveBeenCalledTimes(3); // ANCESTOR_SEARCH_MAX_WINDOWS
    expect(warn.mock.calls.find((c) => c[1] === "graph-repair-unresolved")?.[2]).toMatchObject({
      sessionId: "s1",
      windows: 3,
    });
  });

  test("未 loaded（首载未落地）→ 返回 null 且零请求；已 loaded 无游标 → 走找父；修复在途 → 返回 busy", async () => {
    // 未 loaded：零请求直接放弃（首载交给首载门）
    useMessagesStore.getState().setEntries(SID, TAIL, "bk4", "bk4");
    useMessagesStore.setState((s) => ({
      bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], loaded: false } },
    }));
    const fetchAfter = vi.fn();
    const fetchWindow = vi.fn();
    expect(
      await useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter, fetchWindow, missingParentId: "env" }),
    ).toBe(null);
    expect(fetchAfter).not.toHaveBeenCalled();
    expect(fetchWindow).not.toHaveBeenCalled();

    // 已 loaded 无游标：跳过增量直接找父（最老锚经 oldestId 解析）
    useMessagesStore.setState({ bySession: {} });
    useMessagesStore.getState().setEntries(SID, TAIL, null, "bk4");
    useMessagesStore.setState((s) => ({
      bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], hasMore: true, oldestId: "t1" } },
    }));
    const fetchWindow2 = vi.fn(async () => page([bk("env", "bk4", "environment-context")], "env"));
    const fetchAfter2 = vi.fn();
    expect(
      await useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter: fetchAfter2, fetchWindow: fetchWindow2, missingParentId: "env" }),
    ).toBe("backfilled");
    expect(fetchAfter2).not.toHaveBeenCalled();

    // 在途去重：并发第二次返回 busy
    useMessagesStore.setState({ bySession: {} });
    seed();
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const first = useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter: async () => { await gate; return page(INCR, "a4"); } });
    expect(await useMessagesStore.getState().repairEntriesGraph(SID, { fetchAfter: async () => page(INCR, "a4") })).toBe("busy");
    release();
    expect(await first).toBe("incr");
  });
});

describe("合成 id 识别与真实锚回溯", () => {
  test("isSyntheticEntryId：孪生 h<hash>-<len> 与乐观 local- 为合成，十六进制真实 id 不是", async () => {
    const { isSyntheticEntryId } = await import("@/stores/messages");
    expect(isSyntheticEntryId("h1dx84a6-83")).toBe(true);
    expect(isSyntheticEntryId("local-1712345678")).toBe(true);
    expect(isSyntheticEntryId("01a24362")).toBe(false);
    expect(isSyntheticEntryId("01a24362-2b57-714a-8ae0-62c505994ef0")).toBe(false);
    expect(isSyntheticEntryId(null)).toBe(false);
    expect(isSyntheticEntryId("")).toBe(false);
  });

  test("resolveRealEntryId：起始 id 是孪生时沿父链回溯到真实条目；全是合成或链断返回 null", async () => {
    const { resolveRealEntryId } = await import("@/stores/messages");
    // custom_message 孪生挂在真实叶 a1 下，用户消息孪生又挂在它下（两级孪生）
    const entries = [
      msg("t1", null),
      msg("a1", "t1", "assistant"),
      { type: "custom_message", id: "habc-12", parentId: "a1", customType: "senpi-task.usage" },
      msg("hdef-34", "habc-12"),
    ];
    expect(resolveRealEntryId(entries, "hdef-34")).toBe("a1");
    expect(resolveRealEntryId(entries, "a1")).toBe("a1");
    expect(resolveRealEntryId(entries, "hzzz-99")).toBe(null); // 不在列：链断
    expect(resolveRealEntryId(entries, null)).toBe(null);
  });
});
