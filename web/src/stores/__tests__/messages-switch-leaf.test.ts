// 叶切换编排单测（session-branching todo 6，F19 顺序契约定死）：
// 编排全序断言（navigate→清流式→到叶为止最近一段整替→viewLeafId→usage 序号）以调用序数组取证
// （非日志，误导性成功输出防线）；navigating 互斥拒二次切换与发送；409/前置门拒绝
// 状态保持；expectedLeafId CAS 透传；replay 窗口整替推迟；迟到帧幂等；中途拆会话
// 不复活槽。纯 store + 注入 fetcher（fetchEarlierPage 同款先例），无真定时器——
// 推迟落地用订阅先行（switchLeaf 内部挂订阅）+ 手动关窗触发，微任务 flush 推进；
// task-10 缺陷 F 批新增 fake timers 用例（校准/重试兜底超时、推迟上限强制收口）。
// 环境说明同 messages-paging.test.ts：@ts-nocheck + 动态 import。
// @ts-nocheck
import { describe, expect, test, beforeEach, vi, afterEach } from "vitest";

const { useMessagesStore, STALE_RETRY_FLOOR_MS, REPLAY_DEFER_MAX_MS, STALE_RETRY_WINDOW_MS } = await import("@/stores/messages");
const { useSessionsStore } = await import("@/stores/sessions");
const { useUiStore } = await import("@/stores/ui");
const { turnInFlightOf, knownRunningOf } = await import("@/components/chat/hydration-lock");
const { filterEntriesToPath, deriveSiblingPositions } = await import("@/components/chat/branch-path-data");
const { api, ApiError } = await import("@/lib/api");

const SID = "t6-switch-leaf";

function msgEntry(id, parentId, role = "user", text = id) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  };
}

function pageOf(entries, leafId) {
  return { sessionId: SID, entries, leafId, cursor: leafId, hasMore: false, oldestId: null };
}

const st = () => useMessagesStore.getState().bySession[SID];

/** 微任务推进（无真定时器）：async 编排在途态落定 */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** 种子槽：历史 u1→a1→u2→a2（叶 a2），预置视图叶 u1（验证整替后显式覆盖 keepView） */
function seedSlot(extra = {}) {
  useMessagesStore.getState().setEntries(
    SID,
    [msgEntry("u1", null), msgEntry("a1", "u1", "assistant"), msgEntry("u2", "a1"), msgEntry("a2", "u2", "assistant")],
    "a2",
    "a2",
  );
  useMessagesStore.setState((s) => ({
    bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], viewLeafId: "u1", ...extra } },
  }));
}

const NEW_PAGE = [
  msgEntry("u1", null),
  msgEntry("a1", "u1", "assistant"),
  msgEntry("u2b", "a1"),
  msgEntry("a2b", "u2b", "assistant"),
];

/** 情景注入：navigate 在途置流式态（gate 已过、出网后迟到 message_start 同构），回簿记叶 */
function happyDeps(calls) {
  return {
    navigate: async (body) => {
      calls.push(["navigate", body.entryId, body.intent, body.expectedLeafId]);
      // 模拟导航在途时流式态被置位（SSE 帧先于回执到达）——③ 清流式必须在整替前消化它
      useMessagesStore.setState((s) => ({
        bySession: {
          ...s.bySession,
          [SID]: {
            ...s.bySession[SID],
            streaming: true,
            streamingMessage: { role: "assistant", content: [{ type: "text", text: "半截" }] },
            streamingEntryId: "h-stale",
          },
        },
      }));
      return { sessionId: SID, leafId: "bk-leaf", editorText: "第二条" };
    },
    fetchWindow: async (o) => {
      const cur = st();
      calls.push(["fetchWindow", o, cur.streaming === false && cur.streamingMessage === null]);
      // ?before= 页的 leafId 即锚条目（服务端同口径）：目标叶=回传页叶
      return pageOf(NEW_PAGE, o.before ?? o.leaf);
    },
  };
}

beforeEach(() => {
  useMessagesStore.setState({ bySession: {}, replayRecovering: false });
  useSessionsStore.setState({ runStates: {}, byProject: {} });
  useUiStore.setState({ modelsLoaded: false, toasts: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("switchLeaf 编排（F19 全序）", () => {
  test("(1) happy 全序：navigate→清流式→到叶为止窗口整替→viewLeafId=回传叶→usage 序号自增→拆防", async () => {
    seedSlot();
    const calls = [];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", happyDeps(calls));
    // todo 8：SwitchLeafResult 透传回执 editorText（编辑重发/从此此处分支回填源）
    expect(r).toEqual({ ok: true, leafId: "bk-leaf", editorText: "第二条" });
    // 顺序断言（非日志）：navigate 先行；fetchWindow 调用时点流式态已清（③ 先于 ④）
    // 且参数恰为 {path, leaf: 导航回执叶}（B3 路径模式：按叶沿父链取段，恰一次、无 full）
    expect(calls).toEqual([
      ["navigate", "u2", "select", "a2"],
      ["fetchWindow", { path: true, leaf: "bk-leaf" }, true],
    ]);
    const s = st();
    expect(s.entries).toBe(NEW_PAGE); // 整替=引用整换（非 cursor 增量合并）
    expect(s.leafId).toBe("bk-leaf"); // 页的 leafId=所用叶=导航回执叶（B3 路径模式，服务端同口径）
    // 回传 leafId 为唯一真相（F15）：簿记条目 id（非消息形、不在新文件）也直写，不回退
    expect(s.viewLeafId).toBe("bk-leaf");
    expect(s.leafNavSeq).toBe(1); // ⑥ usage 触发沿
    expect(s.navigating).toBe(false); // 拆防
    expect(s.streaming).toBe(false);
    expect(s.streamingMessage).toBe(null);
  });

  test("(2) expectedLeafId CAS 透传：带槽内文件叶指针（F13），空叶缺省不带", async () => {
    seedSlot();
    const seen = [];
    await useMessagesStore.getState().switchLeaf(SID, "u1", {
      navigate: async (body) => {
        seen.push(body.expectedLeafId);
        return { sessionId: SID, leafId: "bk-leaf" };
      },
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    expect(seen).toEqual(["a2"]);
    // 空会话（叶 null）：缺省不带（服务端按无锁处理）
    useMessagesStore.setState({ bySession: {} });
    useMessagesStore.getState().setEntries(SID, [], null, null);
    await useMessagesStore.getState().switchLeaf(SID, "x", {
      navigate: async (body) => {
        seen.push(body.expectedLeafId);
        return { sessionId: SID, leafId: "x" };
      },
      fetchWindow: async () => pageOf([], null),
    });
    expect(seen).toEqual(["a2", undefined]);
  });

  test("(3) navigating 互斥：在途二次切换拒 busy 且不触网；落定后可再切", async () => {
    seedSlot();
    let release;
    const calls = [];
    const p1 = useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: (body) =>
        new Promise((res) => {
          calls.push("navigate-1");
          release = () => res({ sessionId: SID, leafId: "bk-leaf" });
        }),
      fetchWindow: async () => {
        calls.push("fetchWindow-1");
        return pageOf(NEW_PAGE, "a2b");
      },
    });
    await flush();
    expect(st().navigating).toBe(true);
    const navigate2 = vi.fn(async () => ({ sessionId: SID, leafId: "nope" }));
    const r2 = await useMessagesStore.getState().switchLeaf(SID, "u1", {
      navigate: navigate2,
      fetchWindow: async () => pageOf([], null),
    });
    expect(r2).toEqual({ ok: false, reason: "busy" });
    expect(navigate2).not.toHaveBeenCalled(); // 二次切换零网络
    release();
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    expect(st().navigating).toBe(false);
    // 落定后互斥释放：再切可成
    const r3 = await useMessagesStore.getState().switchLeaf(SID, "u1", happyDeps(calls));
    expect(r3.ok).toBe(true);
  });

  test("(4) navigating 互斥拒发送：api.prompt 布防期抛 409 navigating 且零网络", async () => {
    seedSlot();
    let touchedNetwork = false;
    vi.stubGlobal("fetch", () => {
      touchedNetwork = true;
      throw new Error("network-touched");
    });
    let release;
    const p1 = useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: (body) =>
        new Promise((res) => {
          release = () => res({ sessionId: SID, leafId: "bk-leaf" });
        }),
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    await flush();
    await expect(api.prompt(SID, { text: "hi" })).rejects.toMatchObject({
      status: 409,
      code: "navigating",
    });
    expect(touchedNetwork).toBe(false); // 守卫在出网前拦截
    release();
    await p1;
    expect(st().navigating).toBe(false);
  });

  test("(5) 409 拒绝状态保持：不整替、不清流式态、viewLeafId 不动、拆防", async () => {
    seedSlot();
    const before = st();
    let fetchCalled = false;
    const r = await useMessagesStore.getState().switchLeaf(SID, "u1", {
      navigate: async () => {
        // 在途流式态被置位（gate 已过、出网后帧到达同构），随后 409 拒绝——
        // 拒绝路径不得清它（状态保持）
        useMessagesStore.setState((s) => ({
          bySession: {
            ...s.bySession,
            [SID]: {
              ...s.bySession[SID],
              streaming: true,
              streamingMessage: { role: "assistant", content: [{ type: "text", text: "半截" }] },
            },
          },
        }));
        throw new ApiError(409, "already_processing", "回合进行中");
      },
      fetchWindow: async () => {
        fetchCalled = true;
        return pageOf(NEW_PAGE, "a2b");
      },
    });
    expect(r).toEqual({ ok: false, reason: "rejected" });
    expect(fetchCalled).toBe(false); // 拒绝路径不进整替通道
    const after = st();
    expect(after.entries).toBe(before.entries); // 引用不变=零整替
    expect(after.streaming).toBe(true); // 流式态保持（不清）
    expect(after.streamingMessage).toEqual({ role: "assistant", content: [{ type: "text", text: "半截" }] });
    expect(after.viewLeafId).toBe("u1"); // 视图叶不动
    expect(after.navigating).toBe(false); // 拆防
    expect(after.leafNavSeq).toBe(0); // usage 触发沿未发生
  });

  test("(6) replay 窗口整替推迟：关窗（订阅先行）后才落地，落定沿随后发生", async () => {
    seedSlot();
    const calls = [];
    useMessagesStore.getState().beginReplayRecovery();
    let release;
    const p = useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        calls.push("navigate");
        return { sessionId: SID, leafId: "bk-leaf" };
      },
      fetchWindow: async () => {
        calls.push("fetchWindow");
        return pageOf(NEW_PAGE, "a2b");
      },
    });
    await flush();
    const r = await p;
    expect(r.ok).toBe(true);
    // 整替未落地（窗口未关）：entries/viewLeafId/navigating 全保持
    expect(calls).toEqual(["navigate", "fetchWindow"]);
    expect(st().entries.some((e) => e.id === "a2")).toBe(true); // 旧页仍在
    expect(st().viewLeafId).toBe("u1");
    expect(st().navigating).toBe(true); // 布防保持至落地
    expect(st().leafNavSeq).toBe(0);
    // 关窗（replay_done 同构）：订阅先行已挂，关窗即落地
    useMessagesStore.getState().endReplayRecovery();
    const s = st();
    expect(s.entries).toBe(NEW_PAGE);
    expect(s.viewLeafId).toBe("bk-leaf");
    expect(s.leafNavSeq).toBe(1);
    expect(s.navigating).toBe(false);
  });

  test("(7) 整替落地沿清流式与 replay 缓冲：推迟窗内重放重建的流式态不落新视图", async () => {
    seedSlot();
    useMessagesStore.getState().beginReplayRecovery();
    const p = useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async () => ({ sessionId: SID, leafId: "bk-leaf" }),
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    await flush();
    await p;
    // 推迟窗内：旧分支流的重放帧不被前缀抑制（载荷与槽内定格条目无前缀关系）——
    // 重建流式态 + 缓冲 delta（applyWireEvent 正路，非 setState 伪装）
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "旧分支重放" }] },
    });
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "积压" },
    });
    expect(st().streaming).toBe(true);
    // 关窗：flush 把积压 delta 写入重放的流式态 → 订阅触发 apply → 清流式+清缓冲+整替
    useMessagesStore.getState().endReplayRecovery();
    const s = st();
    expect(s.streaming).toBe(false);
    expect(s.streamingMessage).toBe(null); // 半截重放不落新视图
    expect(s.entries).toBe(NEW_PAGE);
    expect(s.viewLeafId).toBe("bk-leaf");
    expect(s.navigating).toBe(false);
    // 缓冲已清：再开关一轮窗口，flush 无物可写（streamingMessage 不复活）
    useMessagesStore.getState().beginReplayRecovery();
    useMessagesStore.getState().endReplayRecovery();
    expect(st().streamingMessage).toBe(null);
    expect(st().entries).toBe(NEW_PAGE);
  });

  test("(8) 前置门真忙碌禁用（task-10 缺陷 D 收窄）：streaming/running/探询 active 三态拒且零网络零布防+轻提示；waiting 不再拒（挂接待输入稳态放行）", async () => {
    seedSlot();
    const navigate = vi.fn(async () => ({ sessionId: SID, leafId: "bk-leaf" }));
    const deps = { navigate, fetchWindow: async () => pageOf(NEW_PAGE, "a2b") };

    // streaming
    useMessagesStore.setState((s) => ({
      bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], streaming: true } },
    }));
    expect(await useMessagesStore.getState().switchLeaf(SID, "u1", deps)).toEqual({
      ok: false,
      reason: "blocked",
    });
    useMessagesStore.setState((s) => ({
      bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], streaming: false } },
    }));
    // runState running（真忙碌：回合在途）
    useSessionsStore.setState({ runStates: { [SID]: "running" } });
    expect(await useMessagesStore.getState().switchLeaf(SID, "u1", deps)).toEqual({
      ok: false,
      reason: "blocked",
    });
    // 未见 SSE 事件（runState 缺席）+ 探询 active=true 兜底（服务端 active=回合进行中口径）
    useSessionsStore.setState({ runStates: {}, byProject: { p: [{ id: SID, active: true }] } });
    expect(await useMessagesStore.getState().switchLeaf(SID, "u1", deps)).toEqual({
      ok: false,
      reason: "blocked",
    });
    expect(navigate).not.toHaveBeenCalled(); // 前置门在出网前拦截
    expect(st().navigating).toBe(false); // 未布防（互斥位不泄漏）
    // 前置门拒绝轻提示（缺陷 D：不再静默 no-op）——三次拒绝三枚 toast；原因分流
    //（2026-12-01）：流式一枚、回合在途（running / 探询 active）两枚，文案不同
    const toasts = useUiStore.getState().toasts;
    expect(toasts).toHaveLength(3);
    expect(toasts.map((x) => x.text)).toEqual([
      "正在生成回复，结束后再切换分支", // streaming=true（setup-locale 锁 zh）
      "回合进行中，结束后再切换分支", // runState running
      "回合进行中，结束后再切换分支", // 探询 active 兑底
    ]);
    // waiting（引擎挂接待输入稳态）不再入锁：放行（缺陷 D 修复实证位）
    useSessionsStore.setState({ runStates: { [SID]: "waiting" }, byProject: {} });
    const rw = await useMessagesStore.getState().switchLeaf(SID, "u1", deps);
    expect(rw.ok).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(1);
    // 对照：权威 idle（active=false）放行
    useSessionsStore.setState({ runStates: { [SID]: "idle" }, byProject: { p: [{ id: SID, active: false }] } });
    const r = await useMessagesStore.getState().switchLeaf(SID, "u1", deps);
    expect(r.ok).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  test("(8b) 判据纯函数锁口径（hydration-lock 单推导源）：turnInFlightOf 不认 waiting，knownRunningOf（排队语义）仍认", () => {
    // 切换锁口径（缺陷 D）：waiting 不锁
    expect(turnInFlightOf("waiting", null)).toBe(false);
    expect(turnInFlightOf("running", null)).toBe(true);
    expect(turnInFlightOf(undefined, true)).toBe(true); // 探询 active 兑底
    expect(turnInFlightOf(undefined, false)).toBe(false);
    expect(turnInFlightOf("idle", null)).toBe(false);
    expect(turnInFlightOf("background_running", null)).toBe(false); // 后台任务非回合在途（引擎面可切）
    // 排队语义口径（r4 不回退）：waiting 仍算已知运行（可发消息转排队）
    expect(knownRunningOf("waiting", null)).toBe(true);
    expect(knownRunningOf("running", null)).toBe(true);
  });

  test("(8c) navigating 互斥拒（busy）出轻提示（缺陷 D：不再静默）", async () => {
    seedSlot();
    let release;
    const p1 = useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: () => new Promise((res) => { release = () => res({ sessionId: SID, leafId: "bk-leaf" }); }),
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    await flush();
    await useMessagesStore.getState().switchLeaf(SID, "u1", {
      navigate: async () => ({ sessionId: SID, leafId: "nope" }),
      fetchWindow: async () => pageOf([], null),
    });
    const toasts = useUiStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].text).toBe("上一次切换还没完成，请稍候");
    release();
    await p1;
  });

  test("(9) 迟到帧幂等（stale 态）：整替后旧分支 message_end 伪影追加无害，不删真相不复活流式", async () => {
    seedSlot();
    await useMessagesStore.getState().switchLeaf(SID, "u2", happyDeps([]));
    // 迟到帧 A：已落库消息的 message_end 重放（settle 路径不用事件 id，落合成孪生伪影）
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_end",
      id: "a1",
      message: { role: "assistant", content: [{ type: "text", text: "a1" }] },
    });
    // 迟到帧 B：旧分支半截内容（无 id，同伪影路径）
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "半截" }] },
    });
    const s = st();
    expect(s.entries.length).toBe(NEW_PAGE.length + 2); // 伪影追加、真相零删除
    expect(s.entries.some((e) => e.id === "a2b")).toBe(true); // 新页真相在场
    expect(s.entries.some((e) => e.id === "u2b")).toBe(true);
    expect(s.streaming).toBe(false); // 不复活流式
    expect(s.streamingMessage).toBe(null);
    expect(s.leafId).toBe("bk-leaf"); // 叶不因伪影回退（路径页叶=导航回执叶）
    expect(s.viewLeafId).toBe("bk-leaf"); // 视图叶不动
  });

  test("(10) 中途拆会话不复活槽：直接路径整替放弃；推迟路径关窗放弃；互斥位随槽拆", async () => {
    seedSlot();
    // (a) 直接路径：navigate 在途 clearSession，回执后整替静默放弃
    let release;
    const p1 = useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: (body) =>
        new Promise((res) => {
          release = () => res({ sessionId: SID, leafId: "bk-leaf" });
        }),
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    await flush();
    useMessagesStore.getState().clearSession(SID);
    release();
    await p1;
    expect(useMessagesStore.getState().bySession[SID]).toBeUndefined(); // 槽不复活
    // (b) 推迟路径：窗口内已推迟，槽拆后关窗即放弃（订阅拆除，零动作）
    seedSlot();
    useMessagesStore.getState().beginReplayRecovery();
    const p2 = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async () => ({ sessionId: SID, leafId: "bk-leaf" }),
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    expect(p2.ok).toBe(true);
    useMessagesStore.getState().clearSession(SID);
    useMessagesStore.getState().endReplayRecovery();
    expect(useMessagesStore.getState().bySession[SID]).toBeUndefined();
    // (c) 槽拆后同 id 再切：无槽即 blocked（gate !cur 短路），不布防不触网
    const navigate = vi.fn(async () => ({ sessionId: SID, leafId: "x" }));
    const r = await useMessagesStore.getState().switchLeaf(SID, "u1", {
      navigate,
      fetchWindow: async () => pageOf([], null),
    });
    expect(r).toEqual({ ok: false, reason: "blocked" });
    expect(navigate).not.toHaveBeenCalled();
  });

  test("(11) fetchWindow 失败：navigating 拆防、不整替、viewLeafId 不动（流式已按③清）", async () => {
    seedSlot();
    const before = st();
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async () => ({ sessionId: SID, leafId: "bk-leaf" }),
      fetchWindow: async () => {
        throw new ApiError(500, "internal", "网络瞬断");
      },
    });
    expect(r).toEqual({ ok: false, reason: "rejected" });
    const after = st();
    expect(after.entries).toBe(before.entries); // 零整替
    expect(after.viewLeafId).toBe("u1"); // 视图叶不动（真相未落地）
    expect(after.navigating).toBe(false); // 拆防可再切
    expect(after.leafNavSeq).toBe(0);
    expect(after.streaming).toBe(false); // ③ 已清（navigate 成功即清，F19 顺序）
    expect(after.streamingMessage).toBe(null);
  });

  test("(11b) 叶撞 409 cursor_invalid：恰一次缺省叶路径窗回退后照常落地（B3）", async () => {
    seedSlot();
    const calls = [];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async () => ({ sessionId: SID, leafId: "bk-leaf" }),
      fetchWindow: async (o) => {
        calls.push(o);
        if (o && o.leaf) throw new ApiError(409, "cursor_invalid", "锚已被压缩改写");
        return pageOf(NEW_PAGE, "a2b");
      },
    });
    expect(r).toEqual({ ok: true, leafId: "bk-leaf" });
    expect(calls).toEqual([{ path: true, leaf: "bk-leaf" }, { path: true }]); // 回退恰一次、缺省叶
    const s = st();
    expect(s.entries).toBe(NEW_PAGE); // 回退页照常整替
    expect(s.viewLeafId).toBe("bk-leaf");
    expect(s.navigating).toBe(false);
    expect(s.leafNavSeq).toBe(1);
  });

  test("(11c) 窗口整替后 deriveSiblingPositions 照常给出窗口内兄弟序位（计划 todo 5，IS-8：m=窗口内兄弟数）", async () => {
    seedSlot();
    // 窗口页：a1 下两兄弟 u2b/u2c（都在已加载窗口内），目标叶 u2b
    const W_PAGE = [
      msgEntry("u1", null),
      msgEntry("a1", "u1", "assistant"),
      msgEntry("u2b", "a1"),
      msgEntry("a2b", "u2b", "assistant"),
      msgEntry("u2c", "a1"),
    ];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2b", {
      navigate: async () => ({ sessionId: SID, leafId: "bk-leaf" }),
      fetchWindow: async (o) => pageOf(W_PAGE, o.before ?? o.leaf),
    });
    expect(r.ok).toBe(true);
    const pos = deriveSiblingPositions(st().entries);
    expect(pos.get("u2b")).toEqual({ index: 0, count: 2, prevId: null, nextId: "u2c" });
    expect(pos.get("u2c")).toEqual({ index: 1, count: 2, prevId: "u2b", nextId: null });
  });

  // ── task-10 缺陷 C：409 stale_leaf 校准重试（冷引擎挂接簿记漂移叶）──

  /** 引擎拒答同形（web ApiError 鸭子形状；leafId 缺席时模拟 edit 变体帧） */
  function staleRejection(expected, now, withLeafId = true) {
    const err = new ApiError(409, "stale_leaf", `Session leaf moved (expected ${expected}, now ${now})`);
    if (withLeafId) err.data = { leafId: now };
    return err;
  }

  test("(12) 首拒 stale（带引擎新叶）：校准整替后带新叶自动重试恰一次，链路照常收口", async () => {
    seedSlot(); // leafId=a2、viewLeafId=u1（漂移前叶仍在树中，视图不动）
    const calls = [];
    let fetchCount = 0;
    const CALIB_PAGE = [
      msgEntry("u1", null),
      msgEntry("a1", "u1", "assistant"),
      msgEntry("u2", "a1"),
      msgEntry("a2", "u2", "assistant"),
      msgEntry("bk-graft", "a2", "assistant", "挂接簿记"), // 挂接追加的簿记尾条
    ];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        calls.push(["navigate", body.expectedLeafId]);
        if (calls.length === 1) throw staleRejection("a2", "bk-graft");
        return { sessionId: SID, leafId: "bk-leaf", editorText: "第二条" };
      },
      fetchWindow: async () => {
        fetchCount += 1;
        calls.push(["fetchWindow", fetchCount]);
        return fetchCount === 1 ? pageOf(CALIB_PAGE, "bk-graft") : pageOf(NEW_PAGE, "a2b");
      },
    });
    expect(r).toEqual({ ok: true, leafId: "bk-leaf", editorText: "第二条" });
    // 顺序：navigate(陈旧叶 a2)→校准 fetch→navigate(引擎新叶)→终页 fetch（F19 链照常）
    expect(calls).toEqual([
      ["navigate", "a2"],
      ["fetchWindow", 1],
      ["navigate", "bk-graft"],
      ["fetchWindow", 2],
    ]);
    const s = st();
    expect(s.entries).toBe(NEW_PAGE); // 终页整替
    expect(s.leafId).toBe("a2b");
    expect(s.viewLeafId).toBe("bk-leaf");
    expect(s.leafNavSeq).toBe(1);
    expect(s.navigating).toBe(false);
  });

  test("(13) 首拒 stale 不带引擎新叶（edit 变体帧形态）：重试用校准页叶；CAS 指针已重置", async () => {
    seedSlot();
    const seen = [];
    await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        seen.push(body.expectedLeafId);
        if (seen.length === 1) throw staleRejection("a2", "calib-9", false);
        return { sessionId: SID, leafId: "bk-leaf" };
      },
      fetchWindow: async () => pageOf(NEW_PAGE, "calib-9"),
    });
    expect(seen).toEqual(["a2", "calib-9"]); // 重试 CAS 用校准页叶（data.leafId 缺席回退）
  });

  test("(14) 重试再拒且 409 叶与已发锚相同（无新信息）：常驻错误卡 + rejected(errorCarded) + 拆防，CAS 指针保持校准值（D1）", async () => {
    seedSlot();
    const calls = [];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        calls.push(body.expectedLeafId);
        throw staleRejection(body.expectedLeafId ?? "a2", calls.length === 1 ? "calib-9" : "calib-10");
      },
      fetchWindow: async () => pageOf(NEW_PAGE, "calib-9"),
    });
    expect(r).toEqual({ ok: false, reason: "rejected", errorCarded: true });
    // D1：a2 → 409(叶 calib-9) → 以 calib-9 重试 → 409(叶仍是 calib-10) → 以 calib-10 重试 →
    // 409 叶仍报 calib-10 = 本轮已发锚（没有新信息，再发必再拒）→ 停止
    expect(calls).toEqual(["a2", "calib-9", "calib-10"]);
    const s = st();
    expect(s.navigating).toBe(false); // 拆防可再切
    expect(s.leafId).toBe("calib-9"); // 校准已落地：下次切换不再带陈旧叶
    expect(s.errors).toHaveLength(1); // 常驻错误卡（对齐 CLI 可回看）
    expect(s.errors[0].text).toBe("会话分支位置已变化，请重试切换"); // errors.staleLeaf（zh 锁定）
    expect(s.viewLeafId).toBe("u1"); // 视图叶保留（校准页仍在树中，漂移不动用户所在分支）
  });

  test("(15) 校准取数失败但 409 带叶：以 409 叶重试一次，再拒且叶不变 → 错误卡收口（D1：409 叶优先于校准叶）", async () => {
    seedSlot();
    const anchors: Array<string | undefined> = [];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        anchors.push(body.expectedLeafId);
        throw staleRejection(body.expectedLeafId ?? "a2", "calib-9");
      },
      fetchWindow: async () => {
        throw new ApiError(500, "internal", "网络瞬断");
      },
    });
    expect(r).toEqual({ ok: false, reason: "rejected", errorCarded: true });
    // 校准失败不影响重试（CAS 首选 409 自带叶）；第二次 409 叶仍 calib-9 = 已发锚 → 停止
    expect(anchors).toEqual(["a2", "calib-9"]);
    expect(st().errors).toHaveLength(1);
    expect(st().navigating).toBe(false);
  });

  // ── D1（2026-12-17 分支切换第二批）：叶漂移时跟着重试到成功，叶不变时及时报错 ──

  test("(18) D1 连续三次 stale（每次带不同叶）后成功：锚随每次 409 叶推进，恰 4 次出网、无错误卡", async () => {
    seedSlot();
    const anchors: Array<string | undefined> = [];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        anchors.push(body.expectedLeafId);
        const n = anchors.length;
        if (n <= 3) throw staleRejection(body.expectedLeafId ?? "a2", `drift-${n}`);
        return { sessionId: SID, leafId: "u2" };
      },
      fetchWindow: async (o) => pageOf(NEW_PAGE, o?.leaf ?? "calib"),
    });
    expect(r.ok).toBe(true);
    expect(anchors).toEqual(["a2", "drift-1", "drift-2", "drift-3"]);
    expect(st().errors).toHaveLength(0);
    expect(st().navigating).toBe(false);
    expect(st().viewLeafId).toBe("u2");
  });

  test("(19) D1 409 不带叶：校准叶与已发锚相同（叶没动）→ 两次后错误卡，不再重试", async () => {
    seedSlot();
    const anchors: Array<string | undefined> = [];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        anchors.push(body.expectedLeafId);
        throw staleRejection(body.expectedLeafId ?? "a2", "calib-9", false); // 无 data.leafId
      },
      fetchWindow: async () => pageOf(NEW_PAGE, "a2"), // 校准读到的仍是 a2（与首发锚相同）
    });
    expect(r).toEqual({ ok: false, reason: "rejected", errorCarded: true });
    expect(anchors).toEqual(["a2"]); // 首拒后校准叶 = 已发锚：没有新叶可试，直接停止
    expect(st().errors).toHaveLength(1);
  });

  test("(20) D1 达上限：每次 409 都带新叶也只跟 3 次（共 4 次出网），之后错误卡", async () => {
    seedSlot();
    const anchors: Array<string | undefined> = [];
    const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: async (body) => {
        anchors.push(body.expectedLeafId);
        throw staleRejection(body.expectedLeafId ?? "a2", `drift-${anchors.length}`);
      },
      fetchWindow: async () => pageOf(NEW_PAGE, "calib"),
    });
    expect(r).toEqual({ ok: false, reason: "rejected", errorCarded: true });
    expect(anchors).toEqual(["a2", "drift-1", "drift-2", "drift-3"]);
    expect(st().errors).toHaveLength(1);
    expect(st().navigating).toBe(false);
  });

  test("(21) D1 首拒后超过 10 秒窗口：即使 409 带新叶也不再跟，错误卡收口", async () => {
    seedSlot();
    const anchors: Array<string | undefined> = [];
    const realNow = Date.now;
    let offset = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    try {
      const r = await useMessagesStore.getState().switchLeaf(SID, "u2", {
        navigate: async (body) => {
          anchors.push(body.expectedLeafId);
          if (anchors.length === 2) offset = STALE_RETRY_WINDOW_MS + 1; // 第二次 409 回来已超窗
          throw staleRejection(body.expectedLeafId ?? "a2", `drift-${anchors.length}`);
        },
        fetchWindow: async () => pageOf(NEW_PAGE, "calib"),
      });
      expect(r).toEqual({ ok: false, reason: "rejected", errorCarded: true });
      expect(anchors).toEqual(["a2", "drift-1"]);
      expect(st().errors).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  // ── task-10 缺陷 E-1：切视图（resume）与进编辑（select 缺省）意图分流 ──

  test("(16) 切视图意图：switchLeaf(...,\"resume\") 以 resume 出网（pager/树点击链，叶=目标本身）；缺省仍 select（编辑语义链不回归）", async () => {
    seedSlot();
    const calls = [];
    await useMessagesStore.getState().switchLeaf(
      SID,
      "a2b-leaf",
      {
        navigate: async (body) => {
          calls.push(["navigate", body.entryId, body.intent]);
          return { sessionId: SID, leafId: "a2b-leaf" };
        },
        fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
      },
      "resume",
    );
    expect(calls).toEqual([["navigate", "a2b-leaf", "resume"]]);
    expect(st().viewLeafId).toBe("a2b-leaf"); // 视图落在目标分支叶（空编辑位不再出现）
    // 缺省意图 = select（从此处分支/编辑重发/重试三链不动）
    const intents = [];
    await useMessagesStore.getState().switchLeaf(SID, "u1", {
      navigate: async (body) => {
        intents.push(body.intent);
        return { sessionId: SID, leafId: "bk-leaf" };
      },
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    expect(intents).toEqual(["select"]);
  });

  test("(17) stale 校准重试保持切视图意图：resume 首拒后重试帧仍 resume（不带回 select 陷阱）", async () => {
    seedSlot();
    const seen = [];
    await useMessagesStore.getState().switchLeaf(
      SID,
      "a2b-leaf",
      {
        navigate: async (body) => {
          seen.push([body.intent, body.expectedLeafId]);
          if (seen.length === 1) throw staleRejection("a2", "calib-9");
          return { sessionId: SID, leafId: "a2b-leaf" };
        },
        fetchWindow: async () => pageOf(NEW_PAGE, "calib-9"),
      },
      "resume",
    );
    expect(seen).toEqual([
      ["resume", "a2"],
      ["resume", "calib-9"],
    ]);
  });

  // ── task-10 缺陷 F：温态快 stale 校准重试链（校准零推迟 + 悬挂兜底 + 推迟上限）──

  test("(18) 温态快 stale（F 回归探针形态）：校准取数即时执行不受 replay 窗口门控，重试带引擎新叶，终页整替落定", async () => {
    seedSlot();
    useMessagesStore.getState().beginReplayRecovery(); // 残窗在场：校准链不得被推迟（F 机制实证位）
    const calls = [];
    let fetchCount = 0;
    let releaseRetry;
    const CALIB_PAGE = [
      msgEntry("u1", null),
      msgEntry("a1", "u1", "assistant"),
      msgEntry("u2", "a1"),
      msgEntry("a2", "u2", "assistant"),
      msgEntry("bk-graft", "a2", "assistant", "挂接簿记"),
    ];
    const p = useMessagesStore.getState().switchLeaf(SID, "u2", {
      navigate: (body) => {
        calls.push(`navigate:${body.expectedLeafId}`);
        if (body.expectedLeafId === "a2") return Promise.reject(staleRejection("a2", "eng-leaf"));
        return new Promise((res) => {
          releaseRetry = () => res({ sessionId: SID, leafId: "bk-leaf" });
        });
      },
      fetchWindow: async () => {
        fetchCount += 1;
        calls.push(`fetchWindow:${fetchCount}`);
        return fetchCount === 1 ? pageOf(CALIB_PAGE, "eng-leaf") : pageOf(NEW_PAGE, "a2b");
      },
    });
    await flush();
    // 校准链已完整执行：fetchWindow 即时调用（无 replay 门控）→ 校准整替已落地 → 重试已带引擎新叶出网
    expect(calls).toEqual(["navigate:a2", "fetchWindow:1", "navigate:eng-leaf"]);
    expect(st().entries).toBe(CALIB_PAGE); // 校准整替即时落地（窗口未收口也不推迟）
    expect(st().leafId).toBe("eng-leaf"); // CAS 指针重置到引擎真叶
    expect(st().viewLeafId).toBe("u1"); // 视图叶保持（用户分支不动）
    expect(st().navigating).toBe(true); // 布防保持至终页落地
    releaseRetry();
    const r = await p;
    expect(r.ok).toBe(true);
    expect(r.leafId).toBe("bk-leaf");
    // ④ 终页整替在窗口内推迟（F19 语义保持）——关窗即落定
    expect(st().entries).toBe(CALIB_PAGE); // 终页未落地
    expect(st().navigating).toBe(true);
    useMessagesStore.getState().endReplayRecovery();
    const s = st();
    expect(s.entries).toBe(NEW_PAGE);
    expect(s.viewLeafId).toBe("bk-leaf");
    expect(s.navigating).toBe(false);
    expect(s.leafNavSeq).toBe(1);
  });

  test("(19) 整替推迟有界（缺陷 F）：残窗超 REPLAY_DEFER_MAX_MS 强制收口后照常落地，navigating 不永久布防", async () => {
    vi.useFakeTimers();
    try {
      seedSlot();
      useMessagesStore.getState().beginReplayRecovery();
      const p = useMessagesStore.getState().switchLeaf(SID, "u2", {
        navigate: async () => ({ sessionId: SID, leafId: "bk-leaf" }),
        fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
      });
      await flush();
      await p;
      // 推迟中：整替未落地、布防保持（F19 语义保持）
      expect(st().entries.some((e) => e.id === "a2")).toBe(true);
      expect(st().navigating).toBe(true);
      expect(useMessagesStore.getState().replayRecovering).toBe(true);
      // 超限：强制收口（与建连清残窗同口径）→ 订阅触发落地
      await vi.advanceTimersByTimeAsync(REPLAY_DEFER_MAX_MS);
      const s = st();
      expect(useMessagesStore.getState().replayRecovering).toBe(false); // 残窗已收口
      expect(s.entries).toBe(NEW_PAGE);
      expect(s.viewLeafId).toBe("bk-leaf");
      expect(s.navigating).toBe(false);
      expect(s.leafNavSeq).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("(20) 校准取数悬挂兑底（缺陷 F）：fetchWindow 永不落定 → STALE_RETRY_FLOOR_MS 超时 → errors.staleLeaf 卡 + 拆防收口", async () => {
    vi.useFakeTimers();
    try {
      seedSlot();
      const before = st();
      const p = useMessagesStore.getState().switchLeaf(SID, "u2", {
        navigate: (body) => {
          if (body.expectedLeafId === "a2") return Promise.reject(staleRejection("a2", "eng-leaf"));
          return Promise.reject(new Error("不应重试出网（校准悬挂时重试绝不该发出）"));
        },
        fetchWindow: () => new Promise(() => {}), // 悬挂：永不落定
      });
      let settled;
      p.then((res) => {
        settled = res;
      });
      await vi.advanceTimersByTimeAsync(STALE_RETRY_FLOOR_MS);
      await flush();
      expect(settled).toEqual({ ok: false, reason: "rejected", errorCarded: true });
      const s = st();
      expect(s.navigating).toBe(false); // 拆防：切换面不锁死
      expect(s.errors).toHaveLength(1); // 常驻错误卡（对齐 CLI 可回看，静默悬挂不可达）
      expect(s.errors[0].text).toBe("会话分支位置已变化，请重试切换"); // errors.staleLeaf（zh 锁定）
      expect(s.entries).toBe(before.entries); // 零整替（校准未落定）
      expect(s.viewLeafId).toBe("u1");
    } finally {
      vi.useRealTimers();
    }
  });

  test("(21) 重试 navigate 悬挂兑底（缺陷 F）：校准已落地但重试悬挂 → 超时 → errors.staleLeaf 卡 + 拆防；迟到回执不复活", async () => {
    vi.useFakeTimers();
    try {
      seedSlot();
      const CALIB_PAGE = [
        msgEntry("u1", null),
        msgEntry("a1", "u1", "assistant"),
        msgEntry("u2", "a1"),
        msgEntry("a2", "u2", "assistant"),
        msgEntry("bk-graft", "a2", "assistant", "挂接簿记"),
      ];
      let releaseRetry;
      const p = useMessagesStore.getState().switchLeaf(SID, "u2", {
        navigate: (body) => {
          if (body.expectedLeafId === "a2") return Promise.reject(staleRejection("a2", "eng-leaf"));
          return new Promise((res) => {
            releaseRetry = res;
          });
        },
        fetchWindow: async () => pageOf(CALIB_PAGE, "eng-leaf"),
      });
      let settled;
      p.then((res) => {
        settled = res;
      });
      await flush();
      expect(st().leafId).toBe("eng-leaf"); // 校准已落地（CAS 指针重置）
      await vi.advanceTimersByTimeAsync(STALE_RETRY_FLOOR_MS);
      await flush();
      expect(settled).toEqual({ ok: false, reason: "rejected", errorCarded: true });
      expect(st().navigating).toBe(false);
      expect(st().errors[0].text).toBe("会话分支位置已变化，请重试切换");
      // 迟到回执（页面死亡后才返回的形态）：Promise 已定语义丢弃，不复活视图/布防
      releaseRetry?.({ sessionId: SID, leafId: "bk-leaf" });
      await flush();
      expect(st().entries).toBe(CALIB_PAGE); // 仍为校准页（终页整替未发生）
      expect(st().viewLeafId).toBe("u1");
      expect(st().navigating).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("refreshAfterContinue 编排（session-branching todo 9，edit→continue 后的刷新链）", () => {
  test("(1) happy：到当前叶为止的窗口整替+回跟活叶（viewLeafId=null）+leafNavSeq 自增，流式态不清（活回合合法）", async () => {
    seedSlot();
    // 编辑副本后的新分支页（a2c 副本 + 簿记嫁接叶），引擎叶指到嫁接条目
    const calls = [];
    const EDITED_PAGE = [
      msgEntry("u1", null),
      msgEntry("a1", "u1", "assistant"),
      msgEntry("u2", "a1"),
      msgEntry("a2c", "u2", "assistant", "编辑后的副本"),
    ];
    // continue 已开启回合：message_start 建立合法流式态（不设 gate——链内无导航）
    useMessagesStore.setState((s) => ({
      bySession: {
        ...s.bySession,
        [SID]: {
          ...s.bySession[SID],
          streaming: true,
          streamingMessage: { role: "assistant", content: [{ type: "text", text: "续跑中" }] },
        },
      },
    }));
    const r = await useMessagesStore.getState().refreshAfterContinue(SID, {
      fetchWindow: async (o) => {
        calls.push(o);
        return pageOf(EDITED_PAGE, "copy-graft");
      },
    });
    expect(calls).toEqual([{ path: true, leaf: "a2" }]); // 参数恰为当前叶（B2 路径模式：恰一次、无 full）
    expect(r).toEqual({ ok: true });
    const s = st();
    expect(s.entries).toBe(EDITED_PAGE); // 整替=引用整换
    expect(s.leafId).toBe("copy-graft"); // 文件叶取自页（引擎叶真相）
    expect(s.viewLeafId).toBe(null); // 回跟活叶（旧显式叶是编辑前分支锚，保留会把新回合锁在视野外）
    expect(s.leafNavSeq).toBe(1); // usage 触发沿
    expect(s.streaming).toBe(true); // 活回合流式态不清（与 switchLeaf ③ 相反，链内无导航）
    expect(s.streamingMessage).not.toBe(null);
  });

  test("(2) 竞态防线：fetch 快照后 SSE 追到的 entry_appended 条目不随整替丢列，按 id 回填并推叶", async () => {
    seedSlot();
    // fetchWindow 模拟：返回快照页（叶 a2）同时，store 已被 SSE 抢先推进（cont-1 链在 a2 下）
    const SNAPSHOT = [msgEntry("u1", null), msgEntry("a1", "u1", "assistant"), msgEntry("u2", "a1"), msgEntry("a2", "u2", "assistant")];
    const r = await useMessagesStore.getState().refreshAfterContinue(SID, {
      fetchWindow: async () => {
        useMessagesStore.setState((s) => ({
          bySession: {
            ...s.bySession,
            [SID]: {
              ...s.bySession[SID],
              entries: [...SNAPSHOT, msgEntry("cont-1", "a2", "assistant", "续跑首条")],
              leafId: "cont-1",
            },
          },
        }));
        return pageOf(SNAPSHOT, "a2"); // 快照早于 cont-1 落盘
      },
    });
    expect(r).toEqual({ ok: true });
    const s = st();
    expect(s.entries.some((e) => e.id === "cont-1")).toBe(true); // 不丢列
    expect(s.leafId).toBe("cont-1"); // 叶随回填推进（SSE 同口径）
    expect(s.viewLeafId).toBe(null);
  });

  test("(3) fetch 失败：ok:false 状态保持（不整替不推叶不涨序号）；(4) 槽拆后放弃不复活", async () => {
    seedSlot();
    const before = st();
    const fail = await useMessagesStore.getState().refreshAfterContinue(SID, {
      fetchWindow: async () => {
        throw new ApiError(500, "internal", "网络瞬断");
      },
    });
    expect(fail).toEqual({ ok: false });
    const after = st();
    expect(after.entries).toBe(before.entries);
    expect(after.viewLeafId).toBe("u1");
    expect(after.leafNavSeq).toBe(0);

    const gone = await useMessagesStore.getState().refreshAfterContinue("no-such-session", {
      fetchWindow: async () => pageOf(NEW_PAGE, "a2b"),
    });
    expect(gone).toEqual({ ok: false }); // 无槽即放弃（fetch 结果丢弃，不建槽不复活）
    expect(useMessagesStore.getState().bySession["no-such-session"]).toBeUndefined();
  });

  test("(5) 叶撞 409 cursor_invalid：恰一次缺省叶路径窗回退后照常落地（B2）", async () => {
    seedSlot();
    const calls = [];
    const r = await useMessagesStore.getState().refreshAfterContinue(SID, {
      fetchWindow: async (o) => {
        calls.push(o);
        if (o && o.leaf) throw new ApiError(409, "cursor_invalid", "锚已被压缩改写");
        return pageOf(NEW_PAGE, "a2b");
      },
    });
    expect(r).toEqual({ ok: true });
    expect(calls).toEqual([{ path: true, leaf: "a2" }, { path: true }]); // 回退恰一次、缺省叶
    const s = st();
    expect(s.entries).toBe(NEW_PAGE); // 回退页照常整替
    expect(s.viewLeafId).toBe(null); // 回跟活叶
    expect(s.leafNavSeq).toBe(1);
  });
});

// ── task-10 attempt-7 缺陷 H 批：编辑位发送后回跟活回合 + 迟到整替不回旧叶 ──
// 机制（attempt-7 estep4 实证）：发送前 viewLeafId 钉在编辑位簿记叶；发送后
// SSE 增量（items=4 新分支）与被 replay 窗口推迟的 switchLeaf ④ 整替（items=3
// 发送前旧页 + ⑤ 复钉旧叶 + ③ 清流式）对拍振荡，稳态停旧叶空视图，刷新才恢复。
// 修复双面：①发送即 followLiveTurn 解钉回跟活叶；②迟到/在途整替双门（回合在途
// /视图锚已动）命中即放弃，仅拆防收口。
describe("缺陷 H：发送即回跟活回合 + 迟到整替不回旧叶（task-10 attempt-7）", () => {
  /** 引擎嫁接拓扑（QA 同构）：主干 t1→a1；分支三经簿记 bk3 嫁接；bk4 = 编辑位嫁接
   *  （navigate select u3 后文件尾），发送前视图钉在 bk4（编辑位空视图） */
  const PRE_SEND = [
    msgEntry("t1", null, "user", "主干提问"),
    msgEntry("a1", "t1", "assistant", "主干回答"),
    { type: "custom", id: "bk3", parentId: "a1", customType: "graft" },
    msgEntry("u3", "bk3", "user", "分支三完成"),
    msgEntry("a3", "u3", "assistant", "分支三回答"),
    { type: "custom", id: "bk4", parentId: "a1", customType: "graft" }, // 编辑位（文件尾）
  ];

  /** 种子：发送前编辑位态（refill 已落地：entries 尾=bk4、引擎叶=bk4、视图钉 bk4） */
  function seedEditPosition(extra = {}) {
    useMessagesStore.getState().setEntries(SID, PRE_SEND, "bk4", "bk4");
    useMessagesStore.setState((s) => ({
      bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], viewLeafId: "bk4", ...extra } },
    }));
  }

  const renderablePath = () =>
    filterEntriesToPath(st().entries, st().viewLeafId, st().leafId, (e) => e.type === "message")
      .windowEntries.map((e) => e.id);

  test("(22) followLiveTurn 动作：钉住→解钉回跟；无槽/已解钉幂等 no-op", () => {
    seedSlot(); // viewLeafId=u1
    useMessagesStore.getState().followLiveTurn(SID);
    expect(st().viewLeafId).toBe(null);
    // 幂等：已解钉两连调零变化（同引用不触发重渲染语义由 zustand set 合并保证）
    useMessagesStore.getState().followLiveTurn(SID);
    useMessagesStore.getState().followLiveTurn(SID);
    expect(st().viewLeafId).toBe(null);
    // 无槽 no-op：不建槽不抛
    useMessagesStore.getState().followLiveTurn("no-such-session");
    expect(useMessagesStore.getState().bySession["no-such-session"]).toBeUndefined();
  });

  test("(23) 编辑位发送全交错：解钉→乐观入列→SSE 增量建新分支→迟到整替被门(ii)放弃→落定新分支可见+pager 派生", async () => {
    seedEditPosition();
    // 更早一次 switchLeaf 链的 ④ 被 replay 窗口推迟（estep4 双链叠加形态）
    useMessagesStore.getState().beginReplayRecovery();
    const p = useMessagesStore.getState().switchLeaf(SID, "u3", {
      navigate: async () => ({ sessionId: SID, leafId: "bk4", editorText: "分支三完成" }),
      fetchWindow: async () => pageOf(PRE_SEND, "bk4"), // 发送前页快照（stale by construction）
    });
    await flush();
    expect((await p).ok).toBe(true);
    expect(st().navigating).toBe(true); // 推迟中布防保持（F19 语义）

    // ── 发送链（composer 同序：解钉→乐观入列→回执 streaming→SSE 增量）──
    useMessagesStore.getState().followLiveTurn(SID);
    expect(st().viewLeafId).toBe(null); // 发送即回跟活叶（缺陷 H 主修复位）
    useMessagesStore.getState().appendLocalUserEntry(SID, "分支四完成");
    useMessagesStore.getState().setStreaming(SID, true); // 回执 receipt.streaming
    // SSE：user echo（message 通道，吸收乐观占位）→ entry_appended 真值 u4 → agent_start
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "分支四完成" }], timestamp: 1 },
    });
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: {
        type: "message",
        id: "u4",
        parentId: "bk4",
        message: { role: "user", content: [{ type: "text", text: "分支四完成" }], timestamp: 1 },
      },
    });
    useMessagesStore.getState().applyWireEvent(SID, { type: "agent_start" });
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "分支四" }] },
    });

    // 活回合中间态：新分支已可见（钉住时永不可见——缺陷 H 症状位）
    const live = st();
    expect(live.entries.some((e) => e.id === "u4")).toBe(true);
    expect(live.entries.some((e) => typeof e.id === "string" && e.id.startsWith("local-"))).toBe(false); // 占位已收敛
    expect(live.leafId).toBe("u4"); // SSE 推进（合成孪生链收敛后真值继任）
    expect(live.streaming).toBe(true);
    expect(live.streamingMessage).not.toBe(null);
    expect(renderablePath()).toEqual(["t1", "a1", "u4"]); // 回跟活叶：新分支入视图

    // ── 迟到整替落地（关窗触发）：门(ii) 视图锚已动 → 放弃旧页+不复钉+不清流式 ──
    useMessagesStore.getState().endReplayRecovery();
    await flush();
    const gated = st();
    expect(gated.entries).not.toBe(PRE_SEND); // 未整替为发送前页（SSE 增量不被打回）
    expect(gated.entries.some((e) => e.id === "u4")).toBe(true);
    expect(gated.viewLeafId).toBe(null); // 不复钉发送前旧叶（稳态不停空编辑位）
    expect(gated.navigating).toBe(false); // 拆防收口（切换面不锁死）
    expect(gated.streaming).toBe(true); // 迟到整替不清活回合流式
    expect(gated.streamingMessage).not.toBe(null);
    expect(gated.leafNavSeq).toBe(0); // 未涨（无叶落定沿）

    // ── 回合收尾：定格 + 真值收敛 → 终态新分支完整可见 + pager 派生 ──
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "分支四完成。" }] },
    });
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: {
        type: "message",
        id: "a4",
        parentId: "u4",
        message: { role: "assistant", content: [{ type: "text", text: "分支四完成。" }] },
      },
    });
    useMessagesStore.getState().applyWireEvent(SID, { type: "agent_end" });

    const final = st();
    expect(final.leafId).toBe("a4"); // 回合真值继任
    expect(renderablePath()).toEqual(["t1", "a1", "u4", "a4"]); // 新分支完整可见（QA：刷新才见 → 修复后实时见）
    // pager 派生（QA：pager 全程缺席 → 修复后可派生）：u3/u4 经生效父归一同组
    const pos = deriveSiblingPositions(final.entries);
    expect(pos.get("u4")).toEqual({ index: 1, count: 2, prevId: "u3", nextId: null });
    expect(pos.get("u3")).toEqual({ index: 0, count: 2, prevId: null, nextId: "u4" });
  });

  test("(24) 门(i) 独立生效：回合在途（SSE running）即便视图锚未动，迟到整替同样放弃", async () => {
    seedEditPosition();
    const seeded = st().entries;
    useMessagesStore.getState().beginReplayRecovery();
    const p = useMessagesStore.getState().switchLeaf(SID, "u3", {
      navigate: async () => ({ sessionId: SID, leafId: "bk-elsewhere", editorText: "分支三完成" }),
      // 落地即可见的可区分页（若门失效：entries 被整替、viewLeafId 被重钉 bk-elsewhere）
      fetchWindow: async () => pageOf([msgEntry("x9", null)], "bk-elsewhere"),
    });
    await flush();
    expect((await p).ok).toBe(true);
    expect(st().viewLeafId).toBe("bk4"); // 锚未动（未发送）
    // 异端回合在途（agent_start 权威链已落 running；本端未发送、锚未动）
    useSessionsStore.setState({ runStates: { [SID]: "running" } });
    useMessagesStore.getState().endReplayRecovery();
    await flush();
    const s = st();
    expect(s.entries).toBe(seeded); // 未整替（旧页快照不覆盖在途回合）
    expect(s.entries.some((e) => e.id === "x9")).toBe(false);
    expect(s.viewLeafId).toBe("bk4"); // 未复钉到 bk-elsewhere（无 ⑤ 重钉）
    expect(s.navigating).toBe(false); // 拆防
    expect(s.leafNavSeq).toBe(0);
  });

  test("(25) 缺陷 I 回合簿记悬空：图谱修复并集合并+活叶锚定（QA attempt-8 estep2 同构）", async () => {
    seedEditPosition();
    // 发送链：解钉→乐观入列→回执 streaming→SSE user echo（吸收占位）
    useMessagesStore.getState().followLiveTurn(SID);
    useMessagesStore.getState().appendLocalUserEntry(SID, "分支四完成");
    useMessagesStore.getState().setStreaming(SID, true);
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "分支四完成" }], timestamp: 1 },
    });
    // 真实引擎形态（estep2 实证）：u4.parentId = 回合簿记链尾 tbk（oauth/env/custom，
    // SSE 白名单不入列）——而非测试 (23) 的直挂 bk4。嫁接尾 bk4 与 u4 之间的链断。
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "entry_appended",
      entry: {
        type: "message",
        id: "u4",
        parentId: "tbk",
        message: { role: "user", content: [{ type: "text", text: "分支四完成" }], timestamp: 1 },
      },
    });
    useMessagesStore.getState().applyWireEvent(SID, { type: "agent_start" });
    useMessagesStore.getState().applyWireEvent(SID, {
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "分支四" }] },
    });

    // 同步态（webui-refetch-storm 任务 7 后）：u4 已入列且不冻叶——重链即时延伸当前路径，
    // 缺口以上主干经中段缺口平铺兑底保持可见（任务 7 前的「仅 u4 截断态」已随根修更新）：
    // 混显由下方图谱修复收敛为完整路径
    const broken = st();
    expect(broken.entries.some((e) => e.id === "u4")).toBe(true);
    expect(broken.leafId).toBe("u4"); // 悬空链重链继任（不再冻死嫁接尾）
    expect(renderablePath()).toEqual(["t1", "a1", "u3", "a3", "u4"]); // 主干在写（缺口以上平铺）+ u4 可见
    expect(deriveSiblingPositions(broken.entries).get("u4")).toBeUndefined();

    // 图谱修复：?cursor= 增量页返回完整服务端真相（含 tbk 簿记链与 a4 回合尾）
    const REPAIRED = [
      ...PRE_SEND,
      { type: "custom", id: "tbk", parentId: "bk4", customType: "turn-context" },
      msgEntry("u4", "tbk", "user", "分支四完成"),
      msgEntry("a4", "u4", "assistant", "分支四完成。"),
    ];
    let fetchCalls = 0;
    await useMessagesStore.getState().repairEntriesGraph(SID, {
      fetchAfter: async () => {
        fetchCalls++;
        return pageOf(REPAIRED, "a4");
      },
    });

    const healed = st();
    expect(fetchCalls).toBe(2); // 页 + 文件尾探页（页游标不推进即停）
    expect(healed.entries.some((e) => e.id === "tbk")).toBe(true); // 祖先链补齐
    expect(healed.leafId).toBe("a4"); // 活叶锚定（新页文件叶）
    expect(renderablePath()).toEqual(["t1", "a1", "u4", "a4"]); // 新分支完整可见
    const pos = deriveSiblingPositions(healed.entries);
    expect(pos.get("u4")).toEqual({ index: 1, count: 2, prevId: "u3", nextId: null }); // u3/u4 经生效父归一同组 ‹2/2›
    expect(healed.viewLeafId).toBe(null); // 不动视图锚（keepView：null 保持）
    expect(healed.streaming).toBe(true); // 活回合流式不清
    expect(healed.streamingMessage).not.toBe(null);
    expect(healed.leafNavSeq).toBe(0); // 无导航发生不涨

    // 在途去重：并发第二连发不再出网
    let gate;
    const hold = new Promise((r) => (gate = r));
    const p1 = useMessagesStore.getState().repairEntriesGraph(SID, {
      fetchAfter: () => hold.then(() => pageOf(REPAIRED, "a4")),
    });
    await flush();
    const p2 = useMessagesStore.getState().repairEntriesGraph(SID, {
      fetchAfter: async () => {
        fetchCalls += 10; // 若误出网则计数爆增暴露
        return pageOf(REPAIRED, "a4");
      },
    });
    await flush();
    gate(); // 放行在途取数
    await Promise.all([p1, p2]);
    expect(fetchCalls).toBe(2);

    // 取数期间 SSE 抢先推进的活条目不丢（并集合并非「残留丢弃」）：a5 在页外入列
    await useMessagesStore.getState().repairEntriesGraph(SID, {
      fetchAfter: async () => {
        // 模拟取数在途时 a5 到达（页快照不含）
        useMessagesStore.getState().applyWireEvent(SID, {
          type: "entry_appended",
          entry: {
            type: "message",
            id: "a5",
            parentId: "a4",
            message: { role: "assistant", content: [{ type: "text", text: "回合尾新段" }] },
          },
        });
        return pageOf(REPAIRED, "a4");
      },
    });
    const merged = st();
    expect(merged.entries.some((e) => e.id === "a5")).toBe(true); // 活条目不丢列
    expect(merged.leafId).toBe("a5"); // 活叶沿页叶+活增量推进
    expect(renderablePath()).toEqual(["t1", "a1", "u4", "a4", "a5"]);
  });
});
