// 手动压缩慢路径（2026-12-14）：压缩接口 10 秒到期（504 compact_timeout）不算失败，runCompact
// 改等自己那次压缩的结束帧，压完才返回。覆盖结束帧后到、先到、不来、不是 completed 四种，
// 以及期间别的压缩（自动触发）的起止不计入。帧在这里经 noteCompactionFrame 直接登记；
// 分发层调用它一事由 event-dispatch-compacting 测试覆盖。无真定时器参与。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WireEntry } from "@/lib/api";

const { api, ApiError } = await import("@/lib/api");
const { diag } = await import("@/lib/diag");
const { useMessagesStore } = await import("@/stores/messages");
const {
  COMPACT_END_WAIT_MS,
  compactToastText,
  noteCompactionFrame,
  onUsageRefresh,
  runCompact,
} = await import("../compact-run");

const SID = "01a2161f-f6a6-7c06-bc43-f862458b7997";
const ORIGINAL = { compactSession: api.compactSession, listMessages: api.listMessages, getUsage: api.getUsage };
const TIMEOUT = () => new ApiError(504, "compact_timeout", "压缩仍在后台进行");
const RECORD: WireEntry = { type: "compaction", id: "cp-2", parentId: "e-1", summary: "摘要", tokensBefore: 293620 };
const USAGE = { sessionId: SID, usage: { contextUsage: { tokens: 44203, contextWindow: 200000, percent: 22 } } };
const EMPTY_PAGE = (sessionId: string) => ({
  sessionId,
  entries: [] as WireEntry[],
  leafId: null,
  cursor: null,
  hasMore: false,
  oldestId: null,
});

type DiagCall = [mod: string, ev: string, f?: Record<string, unknown>];

function callsOf(spy: { mock: { calls: unknown[][] } }, ev: string): DiagCall[] {
  return spy.mock.calls.filter((args): args is DiagCall => args[1] === ev);
}

/** 微任务链 flush：让接口拒绝与等待登记跑完 */
async function flush(times = 30) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  // 会话槽经状态仓正式入口建（loaded=true、游标在位，runCompact 走游标增量）
  useMessagesStore.setState({ bySession: {} });
  useMessagesStore.getState().setEntries(SID, [], "e-1", "e-1", { hasMore: false, oldestId: null });
  api.listMessages = vi.fn(async (sessionId) => EMPTY_PAGE(sessionId));
  api.getUsage = vi.fn(async () => USAGE);
});

afterEach(() => {
  api.compactSession = ORIGINAL.compactSession;
  api.listMessages = ORIGINAL.listMessages;
  api.getUsage = ORIGINAL.getUsage;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("runCompact 接口到期后等结束帧", () => {
  test("结束帧后到且 completed：数取增量页里的压缩记录与用量快照，照常刷新并广播 usage", async () => {
    api.compactSession = async () => {
      throw TIMEOUT();
    };
    api.listMessages = vi.fn(async (sessionId) => ({ ...EMPTY_PAGE(sessionId), entries: [RECORD], leafId: "cp-2", cursor: "cp-2" }));
    const infoSpy = vi.spyOn(diag, "info");
    const refreshed = vi.fn();
    const off = onUsageRefresh(refreshed);

    const pending = runCompact(SID);
    await flush();
    expect(callsOf(infoSpy, "wait")).toHaveLength(1);
    noteCompactionFrame(SID, "start", { reason: "manual" });
    await flush();
    noteCompactionFrame(SID, "end", { status: "completed", entryId: "cp-2" });
    const outcome = await pending;

    expect(outcome).toMatchObject({ tokensBefore: 293620, tokensAfter: 44203 });
    expect(compactToastText(outcome ?? {}).key).toBe("chat.compact.done");
    expect(api.listMessages).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(callsOf(infoSpy, "result")[0][2]).toMatchObject({ ok: true, before: 293620, after: 44203 });
    off();
  });

  test("结束帧先于接口到期到达：直接命中，不再等", async () => {
    const request = deferred<never>();
    api.compactSession = () => request.promise;
    useMessagesStore.getState().appendEntries(SID, [RECORD]);

    const pending = runCompact(SID);
    await flush();
    noteCompactionFrame(SID, "start", { reason: "manual" });
    noteCompactionFrame(SID, "end", { status: "completed", entryId: "cp-2" });
    request.reject(TIMEOUT());

    await expect(pending).resolves.toMatchObject({ tokensBefore: 293620, tokensAfter: 44203 });
  });

  test("期间别的压缩（自动触发）的起止不计入，只认自己那次手动压缩的结束帧", async () => {
    api.compactSession = async () => {
      throw TIMEOUT();
    };
    useMessagesStore.getState().appendEntries(SID, [RECORD]);
    let settled = false;
    const pending = runCompact(SID).then((value) => {
      settled = true;
      return value;
    });
    await flush();

    noteCompactionFrame(SID, "start", { reason: "overflow" });
    noteCompactionFrame(SID, "end", { status: "completed", entryId: "cp-auto" });
    await flush();
    expect(settled).toBe(false);

    noteCompactionFrame(SID, "start", { reason: "manual" });
    noteCompactionFrame(SID, "end", { status: "completed", entryId: "cp-2" });
    await expect(pending).resolves.toMatchObject({ tokensBefore: 293620 });
  });

  test("结束帧不是 completed：按失败上抛（带引擎给的错误），不广播 usage", async () => {
    api.compactSession = async () => {
      throw TIMEOUT();
    };
    const refreshed = vi.fn();
    const off = onUsageRefresh(refreshed);
    const pending = runCompact(SID);
    await flush();
    noteCompactionFrame(SID, "start", { reason: "manual" });
    noteCompactionFrame(SID, "end", { status: "failed", error: "summarizer down" });

    await expect(pending).rejects.toMatchObject({
      status: 502,
      code: "compact_not_completed",
      message: "压缩未完成：summarizer down",
    });
    expect(refreshed).not.toHaveBeenCalled();
    off();
  });

  test("结束帧被拒且没给错误：兜底文案", async () => {
    api.compactSession = async () => {
      throw TIMEOUT();
    };
    const pending = runCompact(SID);
    await flush();
    noteCompactionFrame(SID, "start", { reason: "manual" });
    noteCompactionFrame(SID, "end", { status: "declined" });

    await expect(pending).rejects.toMatchObject({ code: "compact_not_completed", message: "压缩未完成，请重试" });
  });

  test("结束帧不来：到上限返回 null，不提示", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    api.compactSession = async () => {
      throw TIMEOUT();
    };
    const pending = runCompact(SID);
    await flush();
    noteCompactionFrame(SID, "start", { reason: "manual" });

    await vi.advanceTimersByTimeAsync(COMPACT_END_WAIT_MS);
    await expect(pending).resolves.toBeNull();
  });

  test("引擎会话事件形态的结束帧（实测不带 status）：带 result 对象算压完，带 errorMessage 算失败并原样带出原因", async () => {
    api.compactSession = async () => {
      throw TIMEOUT();
    };
    const first = runCompact(SID);
    await flush();
    useMessagesStore.getState().appendEntries(SID, [RECORD]);
    noteCompactionFrame(SID, "start", { reason: "manual" });
    noteCompactionFrame(SID, "end", {
      reason: "manual",
      result: { summary: "摘要", firstKeptEntryId: "e-1", tokensBefore: 293620 },
      aborted: false,
      willRetry: false,
    });
    await expect(first).resolves.toMatchObject({ tokensBefore: 293620, tokensAfter: 44203 });

    // 两次请求的登记靠时间先后区分，隔开 1 毫秒以上
    await new Promise((resolve) => setTimeout(resolve, 3));
    const second = runCompact(SID);
    await flush();
    noteCompactionFrame(SID, "start", { reason: "manual" });
    noteCompactionFrame(SID, "end", {
      reason: "manual",
      aborted: true,
      willRetry: false,
      errorMessage: "Nothing to compact (session too small)",
    });
    await expect(second).rejects.toMatchObject({
      code: "compact_not_completed",
      // 引擎的英文原因对上已有词条，提示与接口 10 秒内返回 409 时一致
      message: "会话上下文还很小，暂无需压缩",
    });
  });

  test("压缩记录条目缺失：只报结果不带数", async () => {
    api.compactSession = async () => {
      throw TIMEOUT();
    };
    const pending = runCompact(SID);
    await flush();
    noteCompactionFrame(SID, "start", { reason: "manual" });
    noteCompactionFrame(SID, "end", { status: "completed", entryId: "cp-missing" });

    const outcome = await pending;
    expect(outcome).toMatchObject({ tokensBefore: undefined, tokensAfter: 44203 });
    expect(compactToastText(outcome ?? {}).key).toBe("chat.compact.donePlain");
  });
});
