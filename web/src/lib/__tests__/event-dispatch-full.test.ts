// 任务 16（docs08-2026-10-22-batch）：SSE gap 重拉对账不被尾窗截断。
// 2026-12-07 增量优先：本地有游标先取 ?cursor= 之后的页并集落地（尾窗保留、翻页锚不变），
// 增量取不到（409 游标失效：压缩改写文件）或本地无游标才无参取最近一段整替（零整份）。
// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach } from "vitest";

const { useMessagesStore } = await import("@/stores/messages");
const { refetchLoadedSessions, resetDispatchState } = await import("@/lib/event-dispatch");
const { api } = await import("@/lib/api");

function entry(id: string, parentId: string | null = null) {
  return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z" };
}

const ORIGINAL_LIST = api.listMessages;
let calls: Array<{ sessionId: string; opts: unknown }> = [];

/** 模拟尾窗首载后的 store 形态 */
function seedTailWindow(cursor = "tail-216") {
  useMessagesStore.setState({
    bySession: {
      s1: {
        entries: [entry("tail-216")],
        cursor,
        leafId: cursor,
        loaded: true,
        hasMore: true,
        oldestId: "tail-216",
        streaming: false,
        streamingMessage: null,
        streamingEntryId: null,
        toolRuns: {},
        compacting: false,
      },
    },
  });
}

const FULL_PAGE = (sessionId) => ({
  sessionId,
  entries: [entry("full-1"), entry("full-2")],
  leafId: "full-2",
  cursor: "full-2",
  hasMore: false,
  oldestId: "full-1",
});

beforeEach(() => {
  calls = [];
  useMessagesStore.setState({ bySession: {} });
  resetDispatchState();
  // @ts-expect-error 测试桩：默认按服务端真语义——{cursor} 回游标之后的条目，{full} 回全量
  api.listMessages = (sessionId, opts) => {
    calls.push({ sessionId, opts });
    if (opts?.cursor) {
      return Promise.resolve({ sessionId, entries: [entry("full-1", opts.cursor), entry("full-2", "full-1")], leafId: "full-2", cursor: "full-2", hasMore: false, oldestId: "full-1" });
    }
    return Promise.resolve(FULL_PAGE(sessionId));
  };
});

afterEach(() => {
  api.listMessages = ORIGINAL_LIST;
  resetDispatchState();
});

describe("gap 重拉：增量优先，full=1 兜底", () => {
  test("本地有游标 → {cursor} 增量并集落地：尾窗保留、翻页锚不变、叶锚到页叶", async () => {
    seedTailWindow();
    refetchLoadedSessions();
    // 微任务排空（refetch 内部 promise 链）
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // 增量页非空且游标推进 → 续探一页到文件尾（stub 页游标不推进即停）
    expect(calls).toEqual([
      { sessionId: "s1", opts: { cursor: "tail-216" } },
      { sessionId: "s1", opts: { cursor: "full-2" } },
    ]);
    const st = useMessagesStore.getState().bySession.s1;
    expect(st.entries.map((e) => e.id)).toEqual(["tail-216", "full-1", "full-2"]);
    expect(st.loaded).toBe(true);
    expect(st.hasMore).toBe(true); // 向上翻页锚不受增量页影响
    expect(st.oldestId).toBe("tail-216");
    expect(st.leafId).toBe("full-2");
    expect(st.cursor).toBe("full-2");
  });

  test("增量取数失败（409 游标失效）→ 回退无参最近一段整替（窗页翻页锚写入）", async () => {
    seedTailWindow("compacted-away");
    // @ts-expect-error 测试桩
    api.listMessages = (sessionId, opts) => {
      calls.push({ sessionId, opts });
      if (opts?.cursor) return Promise.reject(new Error("cursor_invalid"));
      return Promise.resolve(FULL_PAGE(sessionId));
    };
    refetchLoadedSessions();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([
      { sessionId: "s1", opts: { cursor: "compacted-away" } },
      { sessionId: "s1", opts: { path: true } },
    ]);
    const st = useMessagesStore.getState().bySession.s1;
    expect(st.entries.map((e) => e.id)).toEqual(["full-1", "full-2"]);
    expect(st.loaded).toBe(true);
    expect(st.hasMore).toBe(false);
    expect(st.oldestId).toBe("full-1"); // 窗页翻页锚随页写入
  });

  test("增量补页到上限仍在窗外（capped）→ 无参最近一段整替兑底", async () => {
    seedTailWindow("tail-216");
    // @ts-expect-error 测试桩：游标页永远非空且游标推进（文件尾一直不到）
    api.listMessages = (sessionId, opts) => {
      calls.push({ sessionId, opts });
      if (opts?.cursor) {
        const n = Number(String(opts.cursor).slice(1)) || 0;
        const id = "x" + (n + 1);
        return Promise.resolve({ sessionId, entries: [entry(id, String(opts.cursor))], leafId: id, cursor: id, hasMore: true, oldestId: "x1" });
      }
      return Promise.resolve(FULL_PAGE(sessionId));
    };
    refetchLoadedSessions();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // 恰 5 次补页（CATCH_UP_MAX_PAGES）后 capped，零落地 → 无参最近一段兑底
    const cursorCalls = calls.filter((c) => typeof (c.opts as { cursor?: unknown }).cursor === "string");
    expect(cursorCalls).toHaveLength(5);
    expect(calls[calls.length - 1]).toEqual({ sessionId: "s1", opts: { path: true } });
    const st = useMessagesStore.getState().bySession.s1;
    expect(st.entries.map((e) => e.id)).toEqual(["full-1", "full-2"]); // capped 零落地，被最近一段整替覆盖
    expect(st.leafId).toBe("full-2");
  });

  test("本地无游标（首连空库/已加载无游标）→ 无参最近一段整替", async () => {
    seedTailWindow(null);
    refetchLoadedSessions();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([{ sessionId: "s1", opts: { path: true } }]);
    const st = useMessagesStore.getState().bySession.s1;
    expect(st.entries.map((e) => e.id)).toEqual(["full-1", "full-2"]);
  });
});
