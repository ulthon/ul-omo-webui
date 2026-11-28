// 手动压缩链路留痕（2026-11-28）：runCompact 记 request 一行、result 一行——成功带
// 前后水位与耗时，失败带 HTTP 状态与业务码后原样上抛。只断言 diag 调用元组的机器
// 字段，console 镜像由 spy 静默。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CompactReceipt } from "@/lib/api";

const { api, ApiError } = await import("@/lib/api");
const { diag } = await import("@/lib/diag");
const { runCompact } = await import("@/components/chat/compact-run");

const SID = "01a2161f-f6a6-7c06-bc43-f862458b7997";
const SID_PREFIX = "01a2161f";
const ORIGINAL = { compactSession: api.compactSession, listMessages: api.listMessages };

type DiagCall = [mod: string, ev: string, f?: Record<string, unknown>];

function callsOf(spy: { mock: { calls: unknown[][] } }, ev: string): DiagCall[] {
  return spy.mock.calls.filter((args): args is DiagCall => args[1] === ev);
}

function receipt(overrides: Partial<CompactReceipt> = {}): CompactReceipt {
  return { sessionId: SID, summary: "摘要", firstKeptEntryId: "entry-9", tokensBefore: 0, usage: {}, ...overrides };
}

beforeEach(() => {
  api.listMessages = (sessionId) =>
    Promise.resolve({ sessionId, entries: [], leafId: null, cursor: null, hasMore: false, oldestId: null });
});

afterEach(() => {
  api.compactSession = ORIGINAL.compactSession;
  api.listMessages = ORIGINAL.listMessages;
  vi.restoreAllMocks();
});

describe("runCompact 链路留痕", () => {
  test("成功：request 一行 info，result 一行 info 带前后水位与耗时，无 warn", async () => {
    api.compactSession = async (sessionId) => receipt({ sessionId, tokensBefore: 293620, tokensAfter: 44203 });
    const infoSpy = vi.spyOn(diag, "info");
    const warnSpy = vi.spyOn(diag, "warn");

    await runCompact(SID);

    expect(callsOf(infoSpy, "request")).toEqual([["compact", "request", { session: SID_PREFIX }]]);
    const results = callsOf(infoSpy, "result");
    expect(results).toHaveLength(1);
    expect(results[0][0]).toBe("compact");
    expect(results[0][2]).toMatchObject({ session: SID_PREFIX, ok: true, before: 293620, after: 44203 });
    expect(typeof results[0][2]?.ms).toBe("number");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("失败：result 一行 warn 带 status/code，错误原样上抛", async () => {
    const err = new ApiError(409, "already_processing", "该会话回合进行中");
    api.compactSession = async () => {
      throw err;
    };
    const infoSpy = vi.spyOn(diag, "info");
    const warnSpy = vi.spyOn(diag, "warn");

    await expect(runCompact(SID)).rejects.toBe(err);

    expect(callsOf(infoSpy, "request")).toHaveLength(1);
    expect(callsOf(infoSpy, "result")).toHaveLength(0);
    const rejected = callsOf(warnSpy, "result");
    expect(rejected).toHaveLength(1);
    expect(rejected[0][0]).toBe("compact");
    expect(rejected[0][2]).toMatchObject({ session: SID_PREFIX, ok: false, status: 409, code: "already_processing" });
  });

  test("回执缺 tokensAfter 时 after 回落到压缩后 usage 快照", async () => {
    api.compactSession = async (sessionId) =>
      receipt({ sessionId, tokensBefore: 1000, usage: { contextUsage: { tokens: 400, contextWindow: 100000, percent: 0.4 } } });
    const infoSpy = vi.spyOn(diag, "info");

    await runCompact(SID);

    expect(callsOf(infoSpy, "result")[0][2]).toMatchObject({ ok: true, before: 1000, after: 400 });
  });
});
