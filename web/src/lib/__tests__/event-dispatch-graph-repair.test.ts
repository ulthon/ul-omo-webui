// task-10 缺陷 I（fix7）：编辑位发送后实时视图冻死空/残视图（QA attempt-8 实证：
// 服务端回合完成、SSE 帧全达且派发、连接健康、零错误，但 0 气泡无 pager 直到 reload）。
// 机制（attempt-8 estep2 + 本轮代码核实）：引擎在导航嫁接位与 user 消息之间插入回合
// 簿记链（oauth/env/custom/custom_message），SSE entry_appended 白名单只放行
// message/compaction/task-completion/memory 条目——簿记链永不入列 → 增量悬空 →
// advanceLeaf「延伸当前路径」永不命中（排队变体叶冻死嫁接尾 0 气泡）/孪生吸收拖叶
// （直发变体路径截断只显新消息）→ 兄弟派生无组。修复：分发层在活回合消息增量携悬空
// parentId 时触发图谱重建（并集合并+活叶锚定，store.repairEntriesGraph）；
// refetchSession 回合内不盲落地（迟滞到回合收尾后并集落地，杀 items N↔M 振荡类）。
// 2026-12-07 增量优先：图谱重建先走 ?cursor= 增量页（引擎每回合追加不通知的簿记链
// 就在页里），页内找不到悬空父或取数失败（409 游标失效）才升级 full=1；refetchSession
// 同样增量优先，全量整替（含回合内迟滞）只做兜底。
// 本文件覆盖：①触发与图谱治愈（增量页治愈，零 full）①b 排队/waiting 形态同样触发
// ②三重守卫不误触 ③大缺口重拉增量并集落地 / 增量拿不到才全量迟滞整替
// 任务 5（webui-refetch-storm，决策 D3'）：④冷却窗内连续悬空只发起一次 ⑤真丢帧期满
// 复检兜底恢复 ⑥全量迟滞落地豁免冷却 ⑦resetDispatchState 清冷却账本。
// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

const { useMessagesStore } = await import("@/stores/messages");
const { useSessionsStore } = await import("@/stores/sessions");
const { diag } = await import("@/lib/diag");
const { dispatchSseEvent, resetDispatchState, GAP_INCREMENTAL_WINDOW, SESSION_REPAIR_COOLDOWN_MS } = await import("@/lib/event-dispatch");
const { api, ApiError } = await import("@/lib/api");
const { filterEntriesToPath, deriveSiblingPositions } = await import("@/components/chat/branch-path-data");

const SID = "s1";

function msgEntry(id, parentId, role = "user", text = id) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  };
}

/** estep2 同构种子：主干 + 分支三嫁接链 + 编辑位嫁接尾 bk4（文件叶/引擎叶均 bk4）。
 *  发送后态：followLiveTurn 已解钉（viewLeafId=null）、streaming=true（排队投递后
 *  agent_start 已到）——本轮被测的活跟活叶用户。 */
const SEED = [
  msgEntry("t1", null),
  msgEntry("a1", "t1", "assistant"),
  { type: "custom", id: "bk3", parentId: "a1", customType: "graft" },
  msgEntry("u3", "bk3", "user", "分支三完成"),
  msgEntry("a3", "u3", "assistant", "分支三回答"),
  { type: "custom", id: "bk4", parentId: "a1", customType: "graft" }, // 编辑位（文件尾）
];

/** 服务端完整真相（全量页）：嫁接尾与 u4 之间的回合簿记链 tbk 在场 */
const REPAIRED = [
  ...SEED,
  { type: "custom", id: "tbk", parentId: "bk4", customType: "turn-context" },
  msgEntry("u4", "tbk", "user", "分支四完成"),
  msgEntry("a4", "u4", "assistant", "分支四完成。"),
];

/** 游标 bk4 之后的增量页（服务端 ?cursor= 语义：游标之后的全部条目，leafId/cursor = 文件叶） */
const AFTER_BK4 = {
  sessionId: SID,
  entries: [REPAIRED[6], REPAIRED[7], REPAIRED[8]],
  leafId: "a4",
  cursor: "a4",
  hasMore: false,
  oldestId: "tbk",
};

function seedSlot(extra = {}) {
  useMessagesStore.getState().setEntries(SID, SEED, "bk4", "bk4");
  useMessagesStore.setState((s) => ({
    bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], viewLeafId: null, ...extra } },
  }));
}

/** 活会话帧分发（envelope 同 events.ts 形态；游标单调递增不触回退分支） */
let cursorSeq = 100;
function emitWire(event) {
  dispatchSseEvent(event.type, JSON.stringify({ event }), ++cursorSeq);
}

function renderableIds() {
  const st = useMessagesStore.getState().bySession[SID];
  return filterEntriesToPath(st.entries, st.viewLeafId, st.leafId, (e) => e.type === "message").windowEntries.map(
    (e) => e.id,
  );
}

const ORIGINAL_LIST = api.listMessages;
let calls = [];

/**
 * 服务端真语义桩：{cursor} 回「游标之后的条目」（增量页），{full} 回全量页。
 * afterCursor 可按游标返回不同页，或抛错模拟 409 cursor_invalid。
 */
function mockServer(fullPage, afterCursor) {
  api.listMessages = (sessionId, opts) => {
    calls.push({ sessionId, opts });
    if (opts?.cursor) {
      try {
        return Promise.resolve(afterCursor(opts.cursor, sessionId));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return Promise.resolve(fullPage(sessionId));
  };
}

const repairedPage = (sessionId) => ({ sessionId, entries: REPAIRED, leafId: "a4", cursor: "a4", hasMore: false, oldestId: null });
const emptyAfter = (leafId) => (sessionId) => ({ sessionId, entries: [], leafId, cursor: leafId, hasMore: false, oldestId: null });

beforeEach(() => {
  calls = [];
  cursorSeq = 100;
  useMessagesStore.setState({ bySession: {}, replayRecovering: false });
  useSessionsStore.setState({ runStates: {}, byProject: {} });
  resetDispatchState();
});

afterEach(() => {
  api.listMessages = ORIGINAL_LIST;
  resetDispatchState();
});

describe("缺陷 I（fix7）：悬空父增量触发图谱修复（增量优先）", () => {
  test("① 活回合悬空父消息增量 → ?cursor= 增量页治愈（零 full），路径完整 + pager 派生", async () => {
    seedSlot({ streaming: true });
    mockServer(repairedPage, (cursor, sessionId) =>
      cursor === "bk4" ? AFTER_BK4 : emptyAfter(cursor)(sessionId),
    );
    // 引擎增量：u4.parentId=tbk（回合簿记链尾）不在本地图谱（SSE 白名单永不入列）
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u4", parentId: "tbk", message: u4Msg() },
    });
    // 同步态（webui-refetch-storm 任务 7 后）：悬空父不再冻叶——u4 经重链即时延伸当前
    // 路径，缺口以上主干经中段缺口平铺兑底保持可见（混显由下方修复页收敛）；
    // 图谱修复照常触发补齐祖先链（任务 7 前的冻死态断言已随根修更新）
    const st0 = useMessagesStore.getState().bySession[SID];
    expect(st0.entries.some((e) => e.id === "u4")).toBe(true);
    expect(st0.leafId).toBe("u4");
    expect(renderableIds()).toEqual(["t1", "a1", "u3", "a3", "u4"]); // 主干在写（缺口以上平铺）+ u4 可见

    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // 增量优先：恰 ?cursor=bk4 起补页 + 文件尾探页，零 full=1
    expect(calls).toEqual([
      { sessionId: SID, opts: { cursor: "bk4" } },
      { sessionId: SID, opts: { cursor: "a4" } },
    ]);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.some((e) => e.id === "tbk")).toBe(true); // 簿记祖先链补齐
    // 数组序 = 文件序：簿记链排在其后的消息之前（filterEntriesToPath 按数组序过滤）
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk3", "u3", "a3", "bk4", "tbk", "u4", "a4"]);
    expect(st.leafId).toBe("a4"); // 活叶锚定（增量页文件叶=回合尾）
    expect(st.cursor).toBe("a4"); // 游标随页推进
    expect(renderableIds()).toEqual(["t1", "a1", "u4", "a4"]); // 新分支完整可见
    // pager 派生：u3/u4 经生效父归一（tbk→bk4→a1 气泡级）同组 ‹2/2›
    const pos = deriveSiblingPositions(st.entries);
    expect(pos.get("u4")).toEqual({ index: 1, count: 2, prevId: "u3", nextId: null });
    expect(st.viewLeafId).toBe(null); // 回跟活叶态保持
    expect(st.streaming).toBe(true); // 活回合流式不清
  });

  test("①a 增量页不含悬空父（父在游标之前）→ 向更早取窗找到父返回 backfilled（零 full）", async () => {
    seedSlot({ streaming: true, oldestId: "t1", hasMore: true }); // 最老锚在，找父可回溯
    mockServer(repairedPage, (_cursor, sessionId) => emptyAfter("bk4")(sessionId));
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u4", parentId: "tbk", message: u4Msg() },
    });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // 增量页空 → 向更早取窗：先带真实锚游标 ?cursor=bk4 补页（空），再由
    // loadAncestorsUntil 从槽最老锚回溯 ?before=t1 找到父；精确序列含零 full=1
    expect(calls).toEqual([
      { sessionId: SID, opts: { cursor: "bk4" } },
      { sessionId: SID, opts: { before: "t1" } },
    ]);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.some((e) => e.id === "tbk")).toBe(true);
    expect(st.entries.some((e) => e.id === "u4")).toBe(true);
    expect(renderableIds()).toContain("u4");
  });

  test("①a-2 增量与向更早取窗都找不到父 → unresolved（不整替，零 full，诊断记账）", async () => {
    seedSlot({ streaming: true, oldestId: "t1", hasMore: true });
    // 增量页空；窗外回溯页永远不含 tbk 且 hasMore=false（一窗即停）
    api.listMessages = (sessionId, opts) => {
      calls.push({ sessionId, opts });
      if (opts?.cursor) {
        return Promise.resolve({ sessionId, entries: [], leafId: "bk4", cursor: "bk4", hasMore: false, oldestId: null });
      }
      return Promise.resolve({ sessionId, entries: [msgEntry("w9", null)], leafId: "w9", cursor: "w9", hasMore: false, oldestId: "w9" });
    };
    const warn = vi.spyOn(diag, "warn");
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u4", parentId: "tbk", message: u4Msg() },
    });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.every((c) => (c.opts as { full?: boolean }).full !== true)).toBe(true);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.some((e) => e.id === "tbk")).toBe(false); // 不整替：图谱缺口保留待下次兜底
    expect(st.entries.some((e) => e.id === "u4")).toBe(true); // SSE 活条目不丢
    expect(
      warn.mock.calls.some((args) => args[0] === "messages" && args[1] === "graph-repair-unresolved"),
    ).toBe(true);
  });

  test("⑧ 首载门：loaded=false 时悬空帧零请求；落地后父已在仍零请求；仍悬空则恰一次修复 reason=dangling-after-load", async () => {
    vi.useFakeTimers();
    try {
      const infoSpy = vi.spyOn(diag, "info");
      seedSlot({ streaming: true });
      useSessionsStore.setState({ runStates: { [SID]: "running" } });
      useMessagesStore.setState((s) => ({
        bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], loaded: false } },
      }));
      mockServer(repairedPage, (cursor, sessionId) => (cursor === "bk4" ? AFTER_BK4 : emptyAfter(cursor)(sessionId)));
      const danglingWire = (id, parentId) => ({
        type: "entry_appended",
        sessionId: SID,
        entry: { type: "message", id, parentId, message: u4Msg() },
      });
      // 未 loaded：门拦下 → 布防首载复检，零请求
      emitWire(danglingWire("u4", "tbk"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([]);
      // 首载落地把父带回（尾窗含 tbk）：复检判据不成立，仍零请求
      useMessagesStore.getState().setEntries(SID, REPAIRED, "a4", "a4");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([]);
      // 另一悬空帧（仍在未 loaded 态复检布防后）首载落地仍不含父：恰一次修复
      // （叶/游标回拨到 bk4：入列前活叶作增量锚）
      useMessagesStore.setState((s) => ({
        bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], loaded: false, leafId: "bk4", cursor: "bk4", viewLeafId: null } },
      }));
      mockServer(repairedPage, (cursor) =>
        cursor === "bk4"
          ? {
              sessionId: SID,
              entries: [
                { type: "custom", id: "tbk2", parentId: "bk4", customType: "turn-context" },
                { type: "message", id: "u6", parentId: "tbk2", timestamp: "2026-01-01T00:00:00.000Z", message: u4Msg() },
              ],
              leafId: "u6",
              cursor: "u6",
              hasMore: false,
              oldestId: "tbk2",
            }
          : emptyAfter(cursor)(SID),
      );
      emitWire(danglingWire("u6", "tbk2"));
      useMessagesStore.getState().setEntries(SID, SEED, "bk4", "bk4"); // 首载尾窗不含 tbk2/u6
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([
        { sessionId: SID, opts: { cursor: "bk4" } },
        { sessionId: SID, opts: { cursor: "u6" } }, // 页游标推进 → 文件尾探页
      ]);
      expect(
        infoSpy.mock.calls.filter((args) => args[1] === "graph_repair" && args[2]?.reason === "dangling-after-load"),
      ).toHaveLength(1);
      const st = useMessagesStore.getState().bySession[SID];
      expect(st.entries.some((e) => e.id === "tbk2")).toBe(true);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  test("①b 排队投递形态：无 agent_start（streaming=false）但 runState=running/waiting —— 同样触发（两轮探针实证形态）", async () => {
    // 任务 5 冷却：第二腿悬空在冷却窗内会被抑制——fake timers 推过期后再发，
    // waiting 触发面契约与冷却语义各自成立（两腿间隔 ≥ SESSION_REPAIR_COOLDOWN_MS）
    vi.useFakeTimers();
    try {
      seedSlot({ streaming: false }); // 排队投递：整回合无新 agent_start，streaming 恒 false
      useSessionsStore.setState({ runStates: { [SID]: "running" } }); // 权威/发送链已落 running
      mockServer(repairedPage, (cursor, sessionId) => (cursor === "bk4" ? AFTER_BK4 : emptyAfter(cursor)(sessionId)));
      emitWire({
        type: "entry_appended",
        sessionId: SID,
        entry: { type: "message", id: "u4", parentId: "tbk", message: u4Msg() },
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([
        { sessionId: SID, opts: { cursor: "bk4" } },
        { sessionId: SID, opts: { cursor: "a4" } },
      ]);
      const st = useMessagesStore.getState().bySession[SID];
      expect(st.leafId).toBe("a4");
      expect(renderableIds()).toEqual(["t1", "a1", "u4", "a4"]);
      expect(st.streaming).toBe(false); // 不虚构流式态
      // Ask 提问把 runState 打成 waiting（二轮探针末段腿形态）：回合仍在途，后续悬空腿照样修；
      // 先推过期冷却窗（窗内发会被任务 5 冷却抑制），再发悬空腿
      useSessionsStore.setState({ runStates: { [SID]: "waiting" } });
      await vi.advanceTimersByTimeAsync(SESSION_REPAIR_COOLDOWN_MS);
      emitWire({
        type: "entry_appended",
        sessionId: SID,
        entry: { type: "message", id: "a6", parentId: "tbk2", message: { role: "assistant", content: [{ type: "text", text: "末段腿" }] } },
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      // waiting 态同样触发（对旧门：waiting 不入触发面必漏）：第二腿从新游标起增量
      expect(calls[1]).toEqual({ sessionId: SID, opts: { cursor: "a4" } });
    } finally {
      vi.useRealTimers();
    }
  });

  test("①c 悬空条目入列前的活叶是它自己的消息通道孪生（message_end 先到）→ 沿孪生父链回溯到真实 id 作锚", async () => {
    seedSlot({ streaming: true });
    mockServer(repairedPage, (cursor, sessionId) => {
      expect(cursor === "bk4" || cursor === "a4").toBe(true); // 锚非孪生合成 id（服务端会 409）
      return cursor === "bk4" ? AFTER_BK4 : emptyAfter(cursor)(sessionId);
    });
    // message_end(user) 先到：合成孪生入列、叶越过它
    emitWire({
      type: "message_end",
      sessionId: SID,
      message: { role: "user", content: [{ type: "text", text: "分支四完成" }], timestamp: 1 },
    });
    const leaf = useMessagesStore.getState().bySession[SID].leafId;
    expect(typeof leaf === "string" && leaf.startsWith("h")).toBe(true); // 叶 = 孪生
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u4", parentId: "tbk", message: u4Msg() },
    });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([
      { sessionId: SID, opts: { cursor: "bk4" } },
      { sessionId: SID, opts: { cursor: "a4" } },
    ]);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk3", "u3", "a3", "bk4", "tbk", "u4", "a4"]);
    expect(st.leafId).toBe("a4");
  });

  test("② 三重守卫不误触：非在途回合 / 视图钉住 / 父在场——零重取", async () => {
    // (a) 非在途回合（streaming 与 runState 双 false，idle 他端追加）：不修
    seedSlot({ streaming: false });
    mockServer(repairedPage, () => AFTER_BK4);
    emitWire({ type: "entry_appended", sessionId: SID, entry: { type: "message", id: "u4", parentId: "tbk", message: u4Msg() } });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([]);

    // (b) 在途但视图钉住（用户显式切叶，todo 4 离径不拽）：不修
    useSessionsStore.setState({ runStates: { [SID]: "running" } });
    useMessagesStore.setState((s) => ({
      bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], viewLeafId: "a3", streaming: true } },
    }));
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u4b", parentId: "tbk", message: u4Msg() },
    });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([]);

    // (c) 在途且解钉但父在场（图谱完整，正常链式增量）：不修
    useMessagesStore.setState((s) => ({
      bySession: { ...s.bySession, [SID]: { ...s.bySession[SID], viewLeafId: null } },
    }));
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u5", parentId: "bk4", message: u4Msg() },
    });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([]);
  });
});

describe("refetchSession（大缺口/纪元回退重拉）增量优先", () => {
  test("③a 本地有游标 → ?cursor= 增量并集落地：尾窗保留、叶不回拉、零 full、零迟滞", async () => {
    // 活回合态：SSE 已推进 u4（父在场，链式）——叶 u4
    seedSlot({ streaming: true });
    useSessionsStore.setState({ runStates: { [SID]: "running" } });
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u4", parentId: "bk4", message: u4Msg() },
    });
    expect(useMessagesStore.getState().bySession[SID].leafId).toBe("u4");
    const infoSpy = vi.spyOn(diag, "info");
    // 服务端尚无 u4 之后的条目（滞后）：增量页为空、文件叶即本地叶
    mockServer(repairedPage, (cursor, sessionId) => {
      expect(cursor).toBe("u4");
      return emptyAfter("u4")(sessionId);
    });
    dispatchSseEvent("gap", JSON.stringify({ from: 1, to: 1 + GAP_INCREMENTAL_WINDOW + 5 }), ++cursorSeq);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([{ sessionId: SID, opts: { cursor: "u4" } }]);
    const mid = useMessagesStore.getState().bySession[SID];
    expect(mid.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk3", "u3", "a3", "bk4", "u4"]); // 尾窗保留
    expect(mid.leafId).toBe("u4"); // 叶不回拉
    // 迟滞窗内新到活条目（链式）
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "a4", parentId: "u4", message: { role: "assistant", content: [{ type: "text", text: "完成。" }] } },
    });
    useSessionsStore.setState({ runStates: { [SID]: "idle" } });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const fin = useMessagesStore.getState().bySession[SID];
    expect(fin.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk3", "u3", "a3", "bk4", "u4", "a4"]);
    expect(fin.leafId).toBe("a4");
    expect(infoSpy.mock.calls.filter((args) => args[1] === "graph_repair" && args[2]?.reason === "deferred-landing")).toHaveLength(0);
  });

  test("③b 增量取不到（409 游标失效）→ 无参最近一段整替：回合在途页快照不盲落地（SSE 活条目不打回、叶不回拉）；回合收尾并集落地不丢列", async () => {
    // 活回合态：SSE 已推进 u4（父在场，链式）——叶 u4
    seedSlot({ streaming: true });
    useSessionsStore.setState({ runStates: { [SID]: "running" } });
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "u4", parentId: "bk4", message: u4Msg() },
    });
    expect(useMessagesStore.getState().bySession[SID].leafId).toBe("u4");
    // 迟到的全量重取带回**滞后页**：不含 u4、叶还停嫁接尾
    mockServer(
      (sessionId) => ({ sessionId, entries: SEED, leafId: "bk4", cursor: "bk4", hasMore: false, oldestId: null }),
      () => {
        throw new ApiError(409, "cursor_invalid", "增量游标已失效");
      },
    );
    dispatchSseEvent("gap", JSON.stringify({ from: 1, to: 1 + GAP_INCREMENTAL_WINDOW + 5 }), ++cursorSeq);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([
      { sessionId: SID, opts: { cursor: "u4" } },
      { sessionId: SID, opts: { path: true } },
    ]);
    // 回合内：页迟滞未落地——SSE 活条目在列、叶不回拉（盲整替即 items N↔M 振荡类）
    const mid = useMessagesStore.getState().bySession[SID];
    expect(mid.entries.some((e) => e.id === "u4")).toBe(true);
    expect(mid.leafId).toBe("u4");
    // 迟滞窗内新到活条目（并集落地不丢列的证据位）
    emitWire({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id: "a4", parentId: "u4", message: { role: "assistant", content: [{ type: "text", text: "完成。" }] } },
    });
    // 回合收尾（runState 离开 running）→ 迟滞页并集落地
    useSessionsStore.setState({ runStates: { [SID]: "idle" } });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const fin = useMessagesStore.getState().bySession[SID];
    expect(fin.entries.map((e) => e.id)).toEqual(["t1", "a1", "bk3", "u3", "a3", "bk4", "u4", "a4"]); // 页 + 活条目并集，零丢列
    expect(fin.leafId).toBe("a4"); // 叶沿页叶+活增量推进，不回拉不冻结
  });
});

describe("webui-refetch-storm 任务 5：悬空触发冷却（迟滞落地豁免）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** diag 埋点按 reason 计数（机器值断言：读 spy 捕获的 (mod, ev, f) 元组，非日志行 grep） */
  function diagReasonCount(spy, reason) {
    return spy.mock.calls.filter((args) => args[1] === "graph_repair" && args[2]?.reason === reason).length;
  }

  const tick = () => vi.advanceTimersByTimeAsync(0);

  test("④ happy：冷却窗内连续悬空只发起一次修复（恰一次增量取数）+ 抑制计数递增", async () => {
    seedSlot({ streaming: true });
    mockServer(repairedPage, (cursor, sessionId) => (cursor === "bk4" ? AFTER_BK4 : emptyAfter(cursor)(sessionId)));
    const infoSpy = vi.spyOn(diag, "info");
    const dbgSpy = vi.spyOn(diag, "debug");
    const danglingWire = (id, parentId) => ({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id, parentId, message: u4Msg() },
    });
    // 第一帧悬空（u4.parentId=tbk 不在图）→ 触发一次增量重取（补页到文件尾）
    emitWire(danglingWire("u4", "tbk"));
    await tick(); // 补页到文件尾：bk4 页 + a4 探页（stub 页游标推进 → 续探一页即停）
    expect(calls).toEqual([
      { sessionId: SID, opts: { cursor: "bk4" } },
      { sessionId: SID, opts: { cursor: "a4" } },
    ]);
    // 冷却窗内第二/三帧悬空（tbk2/tbk3 仍不在图）→ 抑制：不重复发起
    emitWire(danglingWire("u6", "tbk2"));
    emitWire(danglingWire("u7", "tbk3"));
    await tick();
    await tick();
    expect(calls).toHaveLength(2);
    // 修复原因计数（机器值）：dangling 恰一次，cooldown-suppressed 随抑制递增
    expect(diagReasonCount(infoSpy, "dangling")).toBe(1);
    expect(diagReasonCount(dbgSpy, "cooldown-suppressed")).toBe(2);
    // 被抑制观察入待修账本（期满复检由 ⑤ 断言）
  });

  test("⑤ failure-b：真丢帧冷却期满仍恢复（无新帧到达，期满复检兜底再触发，从新游标起增量）", async () => {
    seedSlot({ streaming: true });
    // 第一腿增量页治愈 tbk；期满复检以抑制帧入列前的活叶 a4 为锚，增量页携带 tbk2 与 u6
    const TBK2_PAGE = {
      sessionId: SID,
      entries: [
        { type: "custom", id: "tbk2", parentId: "a4", customType: "turn-context" },
        msgEntry("u6", "tbk2", "user", "分支四完成"),
      ],
      leafId: "u6",
      cursor: "u6",
      hasMore: false,
      oldestId: "tbk2",
    };
    // 第一腿的 a4 探页（文件尾）必须为空，否则 tbk2 被提前补齐，期满复检无悬空可检；
    // 复检时第二次 a4 调用才返回携带 tbk2 的页
    let a4Calls = 0;
    mockServer(repairedPage, (cursor, sessionId) => {
      if (cursor === "bk4") return AFTER_BK4;
      if (cursor === "a4") {
        a4Calls++;
        return a4Calls === 1 ? emptyAfter("a4")(sessionId) : TBK2_PAGE;
      }
      return emptyAfter(cursor)(sessionId);
    });
    const infoSpy = vi.spyOn(diag, "info");
    const danglingWire = (id, parentId) => ({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id, parentId, message: u4Msg() },
    });
    emitWire(danglingWire("u4", "tbk"));
    await tick();
    expect(calls).toHaveLength(2); // 第一腿：bk4 页 + a4 文件尾探页（空页收口）
    // 窗内第二帧被抑制，此后不再有任何帧到达（真丢帧形态）
    emitWire(danglingWire("u6", "tbk2"));
    await tick();
    expect(calls).toHaveLength(2); // 抑制：零出网
    // 推进期满：复检发现悬空仍在（tbk2 仍不在图且回合在途）→ 兜底再触发一次（从新游标起补页到文件尾）
    await vi.advanceTimersByTimeAsync(SESSION_REPAIR_COOLDOWN_MS);
    expect(calls).toHaveLength(4);
    expect(calls[2]).toEqual({ sessionId: SID, opts: { cursor: "a4" } });
    expect(calls[3]).toEqual({ sessionId: SID, opts: { cursor: "u6" } });
    expect(diagReasonCount(infoSpy, "dangling-recheck")).toBe(1);
    const st = useMessagesStore.getState().bySession[SID];
    expect(st.entries.some((e) => e.id === "tbk2")).toBe(true);
    // 数组序 = 文件序：抑制帧 u6 已被重链到 a4 之后，增量页把 tbk2 补到它之前
    expect(st.entries.map((e) => e.id).slice(-3)).toEqual(["a4", "tbk2", "u6"]);
    expect(st.leafId).toBe("u6");
  });

  test("⑥ failure-a：最近一段迟滞页落地不受冷却影响（触发后窗内回合收尾，页即时并集落地）", async () => {
    seedSlot({ streaming: true, oldestId: "t1", hasMore: true }); // 最老锚在，找父可回溯
    useSessionsStore.setState({ runStates: { [SID]: "running" } });
    const LAGGING = (sessionId) => ({ sessionId, entries: SEED, leafId: "bk4", cursor: "bk4", hasMore: false, oldestId: null });
    const FRESH = repairedPage;
    // ① 首次悬空：增量页为空（父不在页内）→ 向更早取窗取滞后页治愈；③ gap 重取：增量 409 → 无参取追平页
    let fullPages = [LAGGING, FRESH];
    let rejectIncr = false;
    api.listMessages = (sessionId, opts) => {
      calls.push({ sessionId, opts });
      if (opts?.cursor) {
        return rejectIncr ? Promise.reject(new ApiError(409, "cursor_invalid", "失效")) : Promise.resolve(emptyAfter("bk4")(sessionId));
      }
      const page = fullPages.shift() ?? FRESH;
      return Promise.resolve(page(sessionId));
    };
    const infoSpy = vi.spyOn(diag, "info");
    const dbgSpy = vi.spyOn(diag, "debug");
    // ① 悬空触发（找父治愈：LAGGING 页经 loadAncestorsUntil 前插落地，tbk 链补齐）
    emitWire({ type: "entry_appended", sessionId: SID, entry: { type: "message", id: "u4", parentId: "tbk", message: u4Msg() } });
    await tick();
    await tick();
    expect(calls).toEqual([
      { sessionId: SID, opts: { cursor: "bk4" } },
      { sessionId: SID, opts: { before: "t1" } }, // 找父：从最老锚向更早取窗（LAGGING 页含 tbk）
    ]);
    // ② 窗内第二悬空帧被抑制（冷却已布防——迟滞落地正是在此冷却窗内发生）
    emitWire({ type: "entry_appended", sessionId: SID, entry: { type: "message", id: "a5", parentId: "tbk", message: u4Msg() } });
    expect(calls).toHaveLength(2);
    expect(diagReasonCount(dbgSpy, "cooldown-suppressed")).toBe(1);
    // ③ 大 gap → 重拉：增量拿不到（409）→ 无参最近一段取追平页 → 回合在途 → 页入迟滞账本
    rejectIncr = true;
    dispatchSseEvent("gap", JSON.stringify({ from: 1, to: 1 + GAP_INCREMENTAL_WINDOW + 5 }), ++cursorSeq);
    await tick();
    await tick();
    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual({ sessionId: SID, opts: { path: true } });
    // ④ 回合收尾 → 迟滞页落地：不推进任何冷却时钟即落地（豁免证据——若被冷却拦截，
    // tbk 永不入列且落地计数为 0）；落地走账本闭包页，零额外取数
    useSessionsStore.setState({ runStates: { [SID]: "idle" } });
    await tick();
    await tick();
    const fin = useMessagesStore.getState().bySession[SID];
    expect(fin.entries.some((e) => e.id === "tbk")).toBe(true);
    expect(calls).toHaveLength(4);
    expect(diagReasonCount(infoSpy, "deferred-landing")).toBe(1);
  });

  test("⑦ resetDispatchState 清冷却账本：复位后悬空立即再触发、无遗留复检幽灵", async () => {
    seedSlot({ streaming: true });
    // 第一腿增量页治愈 tbk；复位后第三腿（tbk3）以新活叶 a4 为锚起增量页携带
    const TBK3_PAGE = {
      sessionId: SID,
      entries: [
        { type: "custom", id: "tbk3", parentId: "u6", customType: "turn-context" },
        msgEntry("a7", "tbk3", "user", "分支四完成"),
      ],
      leafId: "a7",
      cursor: "a7",
      hasMore: false,
      oldestId: "tbk3",
    };
    // 第一腿的 a4 探页必须为空（AFTER_BK4 游标即文件尾），tbk3 留给复位后的第三腿；
    // 第三腿锚 u6 时返回携带 tbk3 的页，其 a7 游标探页为空收口
    mockServer(repairedPage, (cursor, sessionId) => {
      if (cursor === "bk4") return AFTER_BK4;
      if (cursor === "u6") return TBK3_PAGE;
      return emptyAfter(cursor)(sessionId);
    });
    const danglingWire = (id, parentId) => ({
      type: "entry_appended",
      sessionId: SID,
      entry: { type: "message", id, parentId, message: u4Msg() },
    });
    emitWire(danglingWire("u4", "tbk"));
    await tick();
    emitWire(danglingWire("u6", "tbk2")); // 窗内抑制：入待修账本 + 布防复检定时器
    expect(calls).toHaveLength(2);
    resetDispatchState(); // 冷却账本/待修账本/定时器全清
    emitWire(danglingWire("a7", "tbk3")); // 复位后无冷却残留 → 立即再触发
    await tick();
    expect(calls).toHaveLength(4);
    expect(calls[2]).toEqual({ sessionId: SID, opts: { cursor: "u6" } }); // 锚 = 第三腿入列前的活叶（u6 已被重链到 a4 之后）
    expect(calls[3]).toEqual({ sessionId: SID, opts: { cursor: "a7" } }); // 页游标推进 → 文件尾探页
    await vi.advanceTimersByTimeAsync(SESSION_REPAIR_COOLDOWN_MS); // 遗留复检定时器已拆：无幽灵触发
    expect(calls).toHaveLength(4);
  });
});

function u4Msg() {
  return { role: "user", content: [{ type: "text", text: "分支四完成" }], timestamp: 1 };
}
