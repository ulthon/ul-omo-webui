// @ts-nocheck
// 压缩进行态的会话槽字段（2026-12 压缩界面，stores/messages）：置位写原因清进度、
// 消除一并清空；进度文字整替与追加，未在压缩中 no-op；兜底定时器到点自动回落。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

const { useMessagesStore, COMPACTING_FALLBACK_MS } = await import("@/stores/messages");

const SID = "s1";

function compaction() {
  const s = useMessagesStore.getState().bySession[SID];
  return { compacting: s.compacting, reason: s.compactionReason, progress: s.compactionProgress };
}

beforeEach(() => {
  useMessagesStore.setState({ bySession: {} });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("压缩进行态槽位字段", () => {
  test("置位写原因并清空进度；缺原因为空", () => {
    useMessagesStore.getState().setCompacting(SID, true, "overflow");
    expect(compaction()).toEqual({ compacting: true, reason: "overflow", progress: "" });
    useMessagesStore.getState().clearSession(SID);
    useMessagesStore.getState().setCompacting(SID, true);
    expect(compaction()).toEqual({ compacting: true, reason: null, progress: "" });
  });

  test("进度文字：追加与整替；未在压缩中 no-op", () => {
    const store = useMessagesStore.getState();
    store.appendCompactionProgress(SID, "不在压缩中", false);
    expect(useMessagesStore.getState().bySession[SID]).toBeUndefined();

    store.setCompacting(SID, true, "extension");
    store.appendCompactionProgress(SID, "a", false);
    store.appendCompactionProgress(SID, "b", false);
    expect(compaction().progress).toBe("ab");
    store.appendCompactionProgress(SID, "X", true);
    expect(compaction().progress).toBe("X");
    store.appendCompactionProgress(SID, "Y", false);
    expect(compaction().progress).toBe("XY");
  });

  test("已在压缩中再置位且带不同原因：只补原因；同原因不变", () => {
    const store = useMessagesStore.getState();
    store.setCompacting(SID, true, "overflow");
    store.appendCompactionProgress(SID, "进度", false);
    const before = useMessagesStore.getState();
    store.setCompacting(SID, true, "overflow");
    expect(useMessagesStore.getState()).toBe(before);
    store.setCompacting(SID, true, "threshold");
    expect(compaction()).toEqual({ compacting: true, reason: "threshold", progress: "进度" });
  });

  test("消除清空原因与进度", () => {
    const store = useMessagesStore.getState();
    store.setCompacting(SID, true, "overflow");
    store.appendCompactionProgress(SID, "进度", false);
    store.setCompacting(SID, false);
    expect(compaction()).toEqual({ compacting: false, reason: null, progress: "" });
  });

  test("兜底：置位后 5 分钟无结束帧自动回落；消除后不再回落", () => {
    expect(COMPACTING_FALLBACK_MS).toBe(300_000);
    const store = useMessagesStore.getState();
    store.setCompacting(SID, true, "overflow");
    vi.advanceTimersByTime(299_999);
    expect(compaction().compacting).toBe(true);
    vi.advanceTimersByTime(1);
    expect(compaction().compacting).toBe(false);

    store.setCompacting(SID, true, "overflow");
    store.setCompacting(SID, false);
    store.setCompacting(SID, true, "threshold");
    expect(compaction().compacting).toBe(true);
  });
});
