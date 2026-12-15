// @ts-nocheck
// 压缩进行行的帧转译（2026-12 压缩界面，lib/event-dispatch 压缩生命周期块）：
// - start 写入触发原因；progress 先置位（没有开始帧的会话靠它也能亮）；
// - progress 的进度文字经 100ms 合并写入状态仓：text 整替、delta 追加、空片段忽略，
//   合并窗内多帧只落一次最终文字；
// - end 清空进行态并作废尚未落笔的进度，不串进下一次压缩；
// - 已在压缩中又收到带原因的开始帧（刷新恢复后回放窗口重播）只补原因。
// 假定时器仅 fake setTimeout/clearTimeout（rAF 走 happy-dom 通道不受影响）。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

const { useMessagesStore } = await import("@/stores/messages");
const { useUiStore } = await import("@/stores/ui");
const { dispatchSseEvent, resetDispatchState } = await import("@/lib/event-dispatch");
const { api } = await import("@/lib/api");

const ORIGINAL_LIST = api.listMessages;
const SID = "s1";

function slot() {
  return {
    entries: [],
    cursor: null,
    leafId: null,
    loaded: true,
    hasMore: false,
    oldestId: null,
    streaming: false,
    streamingMessage: null,
    streamingEntryId: null,
    toolRuns: {},
    compacting: false,
    compactionReason: null,
    compactionProgress: "",
    sessionEvents: [],
  };
}

function emit(event, cursor = 100) {
  dispatchSseEvent("wire", JSON.stringify({ durableSessionId: SID, event }), cursor);
}

function compaction() {
  const s = useMessagesStore.getState().bySession[SID];
  return { compacting: s.compacting, reason: s.compactionReason, progress: s.compactionProgress };
}

beforeEach(() => {
  useMessagesStore.setState({ bySession: { [SID]: slot() }, replayRecovering: false });
  useUiStore.setState({ toasts: [] });
  resetDispatchState();
  // compaction_end 路径 refetchSession 补拉，静默空页即可
  api.listMessages = (sessionId) =>
    Promise.resolve({ sessionId, entries: [], leafId: null, cursor: null, hasMore: false, oldestId: null });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  api.listMessages = ORIGINAL_LIST;
  resetDispatchState();
});

describe("压缩生命周期帧转译", () => {
  test("start 写入触发原因；缺原因的 start 置位且原因为空", () => {
    emit({ type: "compaction_start", reason: "overflow" });
    expect(compaction()).toEqual({ compacting: true, reason: "overflow", progress: "" });
  });

  test("没有开始帧、只到进度帧：同样置位，原因走通用文案", () => {
    emit({ type: "compaction_progress", reason: "extension", delta: "a" });
    expect(compaction()).toEqual({ compacting: true, reason: null, progress: "" });
  });

  test("进度文字 100ms 合并：窗内多帧只落一次，delta 追加、text 整替、空片段忽略", () => {
    emit({ type: "compaction_start", reason: "extension" });
    emit({ type: "compaction_progress", delta: "第一段" });
    emit({ type: "compaction_progress", delta: "第二段" });
    expect(compaction().progress).toBe(""); // 合并窗内尚未落笔

    vi.advanceTimersByTime(100);
    expect(compaction().progress).toBe("第一段第二段");

    emit({ type: "compaction_progress", text: "整替" });
    emit({ type: "compaction_progress", delta: "" });
    emit({ type: "compaction_progress" });
    vi.advanceTimersByTime(100);
    expect(compaction().progress).toBe("整替");

    emit({ type: "compaction_progress", delta: "尾" });
    vi.advanceTimersByTime(100);
    expect(compaction().progress).toBe("整替尾");
  });

  test("end 清空进行态，并作废尚未落笔的进度文字", () => {
    emit({ type: "compaction_start", reason: "overflow" });
    emit({ type: "compaction_progress", delta: "迟到的进度" });
    emit({ type: "compaction_end", status: "completed" });
    vi.advanceTimersByTime(500);
    expect(compaction()).toEqual({ compacting: false, reason: null, progress: "" });
  });

  test("已在压缩中又收到带原因的开始帧：只补原因，进度文字保留", () => {
    emit({ type: "compaction_progress", delta: "已有进度" });
    vi.advanceTimersByTime(100);
    emit({ type: "compaction_start", reason: "threshold" });
    expect(compaction()).toEqual({ compacting: true, reason: "threshold", progress: "已有进度" });
  });

  // 2026-12-14 手动压缩交互：起止帧各登记一笔，接口 10 秒到期的 runCompact 靠它等自己
  // 那次压缩的结束帧（等法本身由 compact-run-wait 测试覆盖）
  test("起止帧经分发登记进 compact-run：接口到期的 runCompact 靠这两帧收尾", async () => {
    const { runCompact } = await import("@/components/chat/compact-run");
    const { ApiError } = await import("@/lib/api");
    const original = api.compactSession;
    api.compactSession = async () => {
      throw new ApiError(504, "compact_timeout", "timeout");
    };
    try {
      let settled = false;
      const pending = runCompact(SID).then((value) => {
        settled = true;
        return value;
      });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      emit({ type: "compaction_start", reason: "manual" });
      emit({ type: "compaction_end", status: "completed", entryId: "cp-1" });
      const outcome = await pending;
      expect(settled).toBe(true);
      expect(outcome).not.toBeNull();
      expect(compaction().compacting).toBe(false); // 登记不影响进行态照常清除
    } finally {
      api.compactSession = original;
    }
  });
});

// 2026-12 压缩界面：刷新是带游标的续传连接，开始帧在游标之前不会回放；建连时刻仍在压缩的
// 会话名单由服务端随 replay_begin 下发（回放为空时也下发），前端据此恢复进行态。
describe("replay_begin 恢复压缩进行态", () => {
  function begin(data: unknown, cursor = 101): void {
    dispatchSseEvent("replay_begin", JSON.stringify(data), cursor);
  }

  test("名单里的会话置位并带原因，同时布防兜底定时器；坏条目忽略", () => {
    begin({ after: 100, buffered: 0, compacting: [{ id: SID, reason: "overflow" }, { id: "other", reason: 3 }, "junk", null] });
    expect(compaction()).toEqual({ compacting: true, reason: "overflow", progress: "" });
    const other = useMessagesStore.getState().bySession.other;
    expect(other.compacting).toBe(true);
    expect(other.compactionReason).toBeNull();
    expect(useMessagesStore.getState().replayRecovering).toBe(true);
    // 兜底：置位时已布防，到点自动回落
    vi.advanceTimersByTime(300_000);
    expect(compaction().compacting).toBe(false);
  });

  test("回放窗口里更晚的结束帧把恢复的进行态清掉", () => {
    begin({ after: 100, buffered: 1, compacting: [{ id: SID, reason: "overflow" }] });
    expect(compaction().compacting).toBe(true);
    dispatchSseEvent("wire", JSON.stringify({ durableSessionId: SID, event: { type: "compaction_end", status: "completed" } }), 102);
    dispatchSseEvent("replay_done", "{}", 102);
    expect(compaction()).toEqual({ compacting: false, reason: null, progress: "" });
    expect(useMessagesStore.getState().replayRecovering).toBe(false);
  });

  test("字段缺席（旧服务端 / 无压缩）：不做任何事", () => {
    begin({ after: 100, buffered: 0 });
    expect(compaction()).toEqual({ compacting: false, reason: null, progress: "" });
    dispatchSseEvent("replay_done", "{}", 101);
  });
});
