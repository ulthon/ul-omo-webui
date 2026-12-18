// 最近一段取数动作契约（计划 webui-no-full-fetch todo 1）：store 新增
// replaceWithRecentWindow（最近一段整替）/ loadAncestorsUntil（向更早找父）/
// landPageByUnion（并集落地助手）。只断言机器值：条目 id 数组序、叶、游标、翻页
// 锚、fetchWindow 调用次数与参数、返回值形态；取数故障注入断言状态不动。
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
function page(entries, leafId, opts = {}, sessionId = SID) {
  return { sessionId, entries, leafId, cursor: leafId, hasMore: false, oldestId: entries[0]?.id ?? null, ...opts };
}
function cursorInvalid() {
  const err = new Error("cursor invalid");
  (err as any).status = 409;
  (err as any).code = "cursor_invalid";
  return err;
}
function apiErr(code) {
  const err = new Error(code);
  (err as any).status = 500;
  (err as any).code = code;
  return err;
}

/** 尾窗形态：主干 t1/a1 + 本地叶 bk4；更早窗 = 旧条目 o1/o2 */
const TAIL = [msg("t1", null), msg("a1", "t1", "assistant"), { type: "custom", id: "bk4", parentId: "a1", customType: "bookkeeping" }];
const EARLIER = [msg("o1", null), msg("o2", "o1")];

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

describe("replaceWithRecentWindow", () => {
  test("最近一段整替（B2 路径模式）：写入 entries/cursor/leafId/hasMore/oldestId，fetchWindow 带 path（诊断已收口到 api 入口，store 零打点）", async () => {
    seed();
    const fetchWindow = vi.fn(async () => page([msg("n1", null)], "n1", { hasMore: true, oldestId: "n1" }));
    const info = vi.spyOn(diag, "info");
    const r = await useMessagesStore.getState().replaceWithRecentWindow(SID, { fetchWindow });
    expect(r.ok).toBe(true);
    expect(r.page.entries.map((e) => e.id)).toEqual(["n1"]);
    expect(fetchWindow).toHaveBeenCalledTimes(1);
    expect(fetchWindow).toHaveBeenCalledWith({ path: true });
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["n1"]);
    expect(st.cursor).toBe("n1");
    expect(st.leafId).toBe("n1");
    expect(st.hasMore).toBe(true);
    expect(st.oldestId).toBe("n1");
    expect(st.loaded).toBe(true);
    // 计划 webui-no-full-fetch todo 8：window 打点收口到 api.listMessages，
    // store 用假 fetchWindow 时入口不在路径上，这里必须零 window 打点
    const windowLogs = info.mock.calls.filter((c) => c[0] === "messages" && c[1] === "window");
    expect(windowLogs).toHaveLength(0);
  });

  test("uptoLeafId 整替（B2 路径模式）：解析为真实 id 作 leaf，fetchWindow 带 {path,leaf}", async () => {
    seed();
    const fetchWindow = vi.fn(async () => page([msg("b1", null)], "b1"));
    const r = await useMessagesStore
      .getState()
      .replaceWithRecentWindow(SID, { fetchWindow }, { uptoLeafId: "a1" });
    expect(r.ok).toBe(true);
    expect(fetchWindow).toHaveBeenCalledTimes(1);
    expect(fetchWindow).toHaveBeenCalledWith({ path: true, leaf: "a1" });
    expect(useMessagesStore.getState().bySession[SID].entries.map((e) => e.id)).toEqual(["b1"]);
  });

  test("before 撞 cursor_invalid → 回退尾窗，fetchWindow 恰两次", async () => {
    seed();
    const fetchWindow = vi
      .fn()
      .mockRejectedValueOnce(cursorInvalid())
      .mockResolvedValueOnce(page([msg("n1", null)], "n1"));
    const r = await useMessagesStore
      .getState()
      .replaceWithRecentWindow(SID, { fetchWindow }, { uptoLeafId: "a1" });
    expect(r.ok).toBe(true);
    expect(fetchWindow).toHaveBeenCalledTimes(2);
    expect(fetchWindow.mock.calls[0]).toEqual([{ path: true, leaf: "a1" }]);
    expect(fetchWindow.mock.calls[1]).toEqual([{ path: true }]);
    expect(useMessagesStore.getState().bySession[SID].entries.map((e) => e.id)).toEqual(["n1"]);
  });

  test("合成 uptoLeafId 视为无：一次调用且参数不带 leaf", async () => {
    seed();
    const fetchWindow = vi.fn(async () => page([msg("n1", null)], "n1"));
    const r = await useMessagesStore
      .getState()
      .replaceWithRecentWindow(SID, { fetchWindow }, { uptoLeafId: "h123-45" });
    expect(r.ok).toBe(true);
    expect(fetchWindow).toHaveBeenCalledTimes(1);
    expect(fetchWindow).toHaveBeenCalledWith({ path: true });
  });

  test("取数抛普通 Error → ok:false 且槽内 entries 引用不变", async () => {
    seed();
    const before = useMessagesStore.getState().bySession[SID];
    const entriesRef = before.entries;
    const fetchWindow = vi.fn(async () => {
      throw new Error("network down");
    });
    const r = await useMessagesStore.getState().replaceWithRecentWindow(SID, { fetchWindow });
    expect(r.ok).toBe(false);
    const after = useMessagesStore.getState().bySession[SID];
    expect(after.entries).toBe(entriesRef);
    expect(after.cursor).toBe(before.cursor);
    expect(after.leafId).toBe(before.leafId);
  });

  test("取数期间槽被拆 → ok:false", async () => {
    seed();
    const fetchWindow = vi.fn(async () => {
      useMessagesStore.getState().clearSession(SID);
      return page([msg("n1", null)], "n1");
    });
    const r = await useMessagesStore.getState().replaceWithRecentWindow(SID, { fetchWindow });
    expect(r.ok).toBe(false);
    expect(useMessagesStore.getState().bySession[SID]).toBeUndefined();
  });

  test("槽不在 → ok:false 零请求", async () => {
    const fetchWindow = vi.fn();
    const r = await useMessagesStore.getState().replaceWithRecentWindow(SID, { fetchWindow });
    expect(r.ok).toBe(false);
    expect(fetchWindow).not.toHaveBeenCalled();
  });
});

describe("loadAncestorsUntil", () => {
  test("第一窗命中：一次请求、头插、found:true", async () => {
    seed();
    const fetchWindow = vi.fn(async () => page([...EARLIER], "o2", { hasMore: true, oldestId: "o1" }));
    const r = await useMessagesStore.getState().loadAncestorsUntil(SID, "o2", { fetchWindow });
    expect(r).toEqual({ found: true, windows: 1 });
    expect(fetchWindow).toHaveBeenCalledTimes(1);
    expect(fetchWindow).toHaveBeenCalledWith({ before: "t1" });
    expect(useMessagesStore.getState().bySession[SID].entries.map((e) => e.id)).toEqual([
      "o1",
      "o2",
      "t1",
      "a1",
      "bk4",
    ]);
  });

  test("第二窗命中：两次请求", async () => {
    seed();
    const w1 = page(EARLIER, "o2", { hasMore: true, oldestId: "o1" });
    const w2 = page([msg("x1", null)], "x1", { hasMore: false, oldestId: "x1" });
    const fetchWindow = vi
      .fn()
      .mockResolvedValueOnce(w1)
      .mockResolvedValueOnce(w2);
    const r = await useMessagesStore.getState().loadAncestorsUntil(SID, "x1", { fetchWindow });
    expect(r).toEqual({ found: true, windows: 2 });
    expect(fetchWindow).toHaveBeenCalledTimes(2);
    // 下一锚 = 页最旧真实 id（页 hasMore=true 才继续）
    expect(fetchWindow.mock.calls[1]).toEqual([{ before: "o1" }]);
    expect(useMessagesStore.getState().bySession[SID].entries.map((e) => e.id)).toEqual([
      "x1",
      "o1",
      "o2",
      "t1",
      "a1",
      "bk4",
    ]);
  });

  test("三窗仍缺 → found:false 且恰三次请求", async () => {
    seed();
    const fetchWindow = vi.fn(async (opts) => page([msg(`w${opts.before}`, null)], `w${opts.before}`, { hasMore: true, oldestId: `w${opts.before}` }));
    const r = await useMessagesStore.getState().loadAncestorsUntil(SID, "gone", { fetchWindow });
    expect(r).toEqual({ found: false, windows: 3 });
    expect(fetchWindow).toHaveBeenCalledTimes(3);
  });

  test("页 hasMore=false 提前停：恰一次请求", async () => {
    seed();
    const fetchWindow = vi.fn(async () => page(EARLIER, "o2", { hasMore: false, oldestId: "o1" }));
    const r = await useMessagesStore.getState().loadAncestorsUntil(SID, "gone", { fetchWindow });
    expect(r).toEqual({ found: false, windows: 1 });
    expect(fetchWindow).toHaveBeenCalledTimes(1);
  });

  test("空槽 / 槽不在：零请求", async () => {
    const fetchWindow = vi.fn();
    expect(
      await useMessagesStore.getState().loadAncestorsUntil(SID, "p", { fetchWindow }),
    ).toEqual({ found: false, windows: 0 });
    seed({ entries: [] });
    expect(
      await useMessagesStore.getState().loadAncestorsUntil(SID, "p", { fetchWindow }),
    ).toEqual({ found: false, windows: 0 });
    expect(fetchWindow).not.toHaveBeenCalled();
  });

  test("取数抛 ApiError 即停：found:false 状态不落地", async () => {
    seed();
    const fetchWindow = vi.fn(async () => {
      throw apiErr("server_down");
    });
    const r = await useMessagesStore.getState().loadAncestorsUntil(SID, "gone", { fetchWindow });
    expect(r).toEqual({ found: false, windows: 0 });
    expect(useMessagesStore.getState().bySession[SID].entries.map((e) => e.id)).toEqual([
      "t1",
      "a1",
      "bk4",
    ]);
  });

  test("本地已含 parentId → found:true 零请求", async () => {
    seed();
    const fetchWindow = vi.fn();
    const r = await useMessagesStore.getState().loadAncestorsUntil(SID, "a1", { fetchWindow });
    expect(r).toEqual({ found: true, windows: 0 });
    expect(fetchWindow).not.toHaveBeenCalled();
  });
});

describe("landPageByUnion", () => {
  test("并集落地：取数期间新到条目保留在页之后，翻页锚沿用槽内值", async () => {
    seed();
    // 模拟取数期间 SSE 抢先追加的条目：槽先多一条，再落地页
    useMessagesStore.setState((s) => ({
      bySession: {
        ...s.bySession,
        [SID]: {
          ...s.bySession[SID],
          entries: [...s.bySession[SID].entries, msg("live1", "bk4")],
          leafId: "live1",
        },
      },
    }));
    const ok = useMessagesStore.getState().landPageByUnion(SID, page(TAIL, "bk4"));
    expect(ok).toBe(true);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk4", "live1"]);
    expect(st.cursor).toBe("bk4");
    expect(st.leafId).toBe("live1");
    expect(st.hasMore).toBe(true);
    expect(st.oldestId).toBe("t1");
  });

  test("已翻页旧窗 + live 到达：旧窗留 HEAD，live 落页后，翻页锚不变", () => {
    seed();
    useMessagesStore.setState((s) => {
      const cur = s.bySession[SID];
      return {
        bySession: {
          ...s.bySession,
          [SID]: {
            ...cur,
            entries: [
              ...EARLIER,
              ...cur.entries,
              msg("live1", "bk4"),
            ],
            leafId: "live1",
          },
        },
      };
    });
    const ok = useMessagesStore.getState().landPageByUnion(SID, page(TAIL, "bk4"));
    expect(ok).toBe(true);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["o1", "o2", "t1", "a1", "bk4", "live1"]);
    expect(st.hasMore).toBe(true);
    expect(st.oldestId).toBe("t1");
  });

  test("全新更页（catch-up 形态）：本地窗全留 HEAD，叶与游标取页值", () => {
    seed();
    const ok = useMessagesStore
      .getState()
      .landPageByUnion(SID, page([msg("n1", "bk4"), msg("n2", "n1", "assistant")], "n2"));
    expect(ok).toBe(true);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk4", "n1", "n2"]);
    expect(st.leafId).toBe("n2");
    expect(st.cursor).toBe("n2");
    expect(st.hasMore).toBe(true);
    expect(st.oldestId).toBe("t1");
  });

  test("槽不在 → false", () => {
    expect(useMessagesStore.getState().landPageByUnion(SID, page([], null))).toBe(false);
  });
});

describe("ANCESTOR_SEARCH_MAX_WINDOWS", () => {
  test("导出常量 = 3", async () => {
    const mod = await import("@/stores/messages");
    expect(mod.ANCESTOR_SEARCH_MAX_WINDOWS).toBe(3);
  });
});
