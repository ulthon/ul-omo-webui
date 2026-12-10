// 历史读取诊断收口单测（计划 webui-no-full-fetch todo 8）：[fe.messages] window 打点
// 只在取数入口 api.listMessages 成功后记一条（首载/翻页/修复每次读取都留痕），
// kind 由请求形态分类（无参=tail、before=before、cursor=cursor），失败请求零打点。
// fetch 打桩走网络层（与 api 模块同径），diag 经 resetDiagForTest 后按 ring 缓冲断言。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "@/lib/api";
import { diag, resetDiagForTest } from "@/lib/diag";

function windowLogs() {
  return diag.entries().filter((e) => e.mod === "messages" && e.ev === "window");
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    headers: new Headers({ "content-type": "application/json" }),
  } as unknown as Response;
}

function pageOf(n: number, opts?: { hasMore?: boolean; leafId?: string | null; cursor?: string | null }) {
  return {
    sessionId: "/proj/very-long-session-id-x",
    entries: Array.from({ length: n }, (_, i) => ({ id: `e${i}` })),
    leafId: opts?.leafId ?? null,
    cursor: opts?.cursor ?? null,
    hasMore: opts?.hasMore,
  };
}

const SID = "/proj/very-long-session-id-x";

beforeEach(() => {
  resetDiagForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetDiagForTest();
});

describe("api.listMessages 的 messages/window 诊断", () => {
  test("无参 → kind=tail，entries/hasMore 取自返回页", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(pageOf(3, { hasMore: true })));
    vi.stubGlobal("fetch", fetchMock);
    const page = await api.listMessages(SID);
    expect(page.entries).toHaveLength(3);
    const logs = windowLogs();
    expect(logs).toHaveLength(1); // 一次读取恰一条，store 层不重复
    expect(logs[0]?.lvl).toBe("info");
    expect(logs[0]?.f).toEqual({ sessionId: "/proj/ve", kind: "tail", entries: 3, hasMore: true });
  });

  test("{ before } → kind=before；hasMore 缺省为 false", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(pageOf(2)));
    vi.stubGlobal("fetch", fetchMock);
    await api.listMessages(SID, { before: "e0" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/sessions/${encodeURIComponent(SID)}/messages?before=e0`);
    const logs = windowLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.f).toEqual({ sessionId: "/proj/ve", kind: "before", entries: 2, hasMore: false });
  });

  test("{ cursor } → kind=cursor（空页 entries:0 也照记）", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(pageOf(0, { cursor: "c1" })));
    vi.stubGlobal("fetch", fetchMock);
    await api.listMessages(SID, { cursor: "c1" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/sessions/${encodeURIComponent(SID)}/messages?cursor=c1`);
    const logs = windowLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.f).toEqual({ sessionId: "/proj/ve", kind: "cursor", entries: 0, hasMore: false });
  });

  test("cursor 与 before 同给时 cursor 优先", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(pageOf(1)));
    vi.stubGlobal("fetch", fetchMock);
    await api.listMessages(SID, { cursor: "c1", before: "e0" });
    expect(windowLogs()[0]?.f).toMatchObject({ kind: "cursor" });
  });

  test("请求失败（HTTP 500 / 网络错误）→ 零打点（不只是不抛错）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ error: { code: "boom", message: "x" } }),
        headers: new Headers({ "content-type": "application/json" }),
      } as unknown as Response),
    );
    await expect(api.listMessages(SID)).rejects.toThrow();
    expect(windowLogs()).toHaveLength(0);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    await expect(api.listMessages(SID, { before: "e0" })).rejects.toThrow();
    expect(windowLogs()).toHaveLength(0);
  });
});
