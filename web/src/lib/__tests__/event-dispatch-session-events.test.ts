// r10 todo 7：会话级事件进消息流——三类事件（排队交接/压缩完成/模型切换回执）触发后
// messages store sessionEvents 含对应事件行；重放窗口与同模型重申不追加；纯 UI 反馈
// （复制成功）不进消息流只走 toast；notify 错误语义分级纠偏（tone=error → error 常驻）。
// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

const { useMessagesStore } = await import("@/stores/messages");
const { useQueueStore } = await import("@/stores/queue");
const { useSessionsStore } = await import("@/stores/sessions");
const { useUiStore } = await import("@/stores/ui");
const { dispatchSseEvent, resetDispatchState } = await import("@/lib/event-dispatch");
const { mergeSessionEventLines } = await import("@/components/chat/message-items");
const { api } = await import("@/lib/api");
const { diag } = await import("@/lib/diag");

const ORIGINAL_LIST = api.listMessages;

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
    sessionEvents: [],
  };
}

function emit(sessionId, event, cursor = 100) {
  dispatchSseEvent("wire", JSON.stringify({ durableSessionId: sessionId, event }), cursor);
}

beforeEach(() => {
  useMessagesStore.setState({ bySession: {}, replayRecovering: false });
  useQueueStore.setState({ bySession: {} });
  useSessionsStore.setState({ appliedModels: {} });
  useUiStore.setState({ toasts: [] });
  resetDispatchState();
  // @ts-expect-error 测试桩：compaction_end 路径 refetchSession 补拉，静默空页即可
  api.listMessages = (sessionId) =>
    Promise.resolve({
      sessionId,
      entries: [],
      leafId: null,
      cursor: null,
      hasMore: false,
      oldestId: null,
    });
});

afterEach(() => {
  api.listMessages = ORIGINAL_LIST;
  resetDispatchState();
});

function linesOf(sessionId) {
  return useMessagesStore.getState().bySession[sessionId]?.sessionEvents ?? [];
}

describe("r10 todo 7：三类事件进消息流", () => {
  test("(a) 压缩完成（status!=declined）→ 不再追加事件行（标记块承载，2026-10-31 撤双报）", () => {
    useMessagesStore.setState({ bySession: { s1: slot() } });
    emit("s1", { type: "compaction_end", status: "completed" });
    expect(linesOf("s1")).toHaveLength(0);
  });

  test("(a2) declined 压缩与重放窗口内的完成帧均不追加事件行", () => {
    useMessagesStore.setState({ bySession: { s1: slot() } });
    emit("s1", { type: "compaction_end", status: "declined" });
    expect(linesOf("s1")).toHaveLength(0);
    // 重放窗口：begin 包夹的实时重放帧不产生事件行
    dispatchSseEvent("replay_begin", "{}", 101);
    emit("s1", { type: "compaction_end", status: "completed" }, 102);
    dispatchSseEvent("replay_done", "{}", 103);
    expect(linesOf("s1")).toHaveLength(0);
  });

  test("(a4) 压缩生命周期帧进 fe.run 日志：reason/status/路由键原样；缺会话身份的帧也留痕（session=-）且不置位进行条", () => {
    const infoSpy = vi.spyOn(diag, "info");
    try {
      useMessagesStore.setState({ bySession: { s1: slot() }, replayRecovering: false });
      emit("s1", { type: "compaction_start", reason: "manual" });
      emit("s1", { type: "compaction_end", status: "completed" });
      // 信封与 wire 都不带会话身份：路由门丢弃，日志仍记一行
      dispatchSseEvent("wire", JSON.stringify({ event: { type: "compaction_start", reason: "manual" } }), 104);
      // 丢帧后果：进行条不置位（上一帧 end 已清，无身份的帧不改态）
      expect(useMessagesStore.getState().bySession.s1.compacting).toBe(false);
      // 重放窗口内的帧（刷新/重连后的回放）以 replay=true 区分
      useMessagesStore.setState({ bySession: { s1: slot() }, replayRecovering: false });
      dispatchSseEvent("replay_begin", "{}", 105);
      emit("s1", { type: "compaction_start", reason: "threshold" }, 106);
      dispatchSseEvent("replay_done", "{}", 107);

      const frames = infoSpy.mock.calls.filter(([mod, ev]) => mod === "run" && ev === "frame");
      expect(frames.map(([, , f]) => f.type)).toEqual([
        "compaction_start",
        "compaction_end",
        "compaction_start",
        "compaction_start",
      ]);
      expect(frames[0][2]).toMatchObject({
        session: "s1",
        type: "compaction_start",
        reason: "manual",
        status: "-",
        replay: false,
        durable: "s1",
      });
      expect(frames[1][2]).toMatchObject({ session: "s1", type: "compaction_end", reason: "-", status: "completed", replay: false });
      expect(frames[2][2]).toMatchObject({ session: "-", durable: "-", wire: "-" });
      expect(frames[3][2]).toMatchObject({ session: "s1", reason: "threshold", replay: true });
    } finally {
      infoSpy.mockRestore();
    }
  });

  test("(b) 排队→引擎队列交接（ordered 新增项）→ queued 事件行携首行片段；重复全量与投递不重复报", () => {
    useMessagesStore.setState({ bySession: { s1: slot() } });
    emit("s1", {
      type: "queue_update",
      ordered: [{ text: "帮我查天气\n附注第二行", mode: "followUp", enqueueOrder: 1 }],
    });
    let lines = linesOf("s1");
    expect(lines).toHaveLength(1);
    expect(lines[0].summary.key).toBe("chat.sessionEvents.queued");
    expect(lines[0].summary.vars).toEqual({ text: "帮我查天气" });
    // 引擎全量 ordered 重复宣布同项（后续 queue_update）→ 不重复追加
    emit("s1", {
      type: "queue_update",
      ordered: [{ text: "帮我查天气\n附注第二行", mode: "followUp", enqueueOrder: 1 }],
    });
    expect(linesOf("s1")).toHaveLength(1);
    // 投递（ordered 出队宣布）→ 事件行送达即撤（2026-10-31 对齐 CLI 瞬态），不再常驻
    emit("s1", { type: "queue_update", ordered: [] });
    expect(linesOf("s1")).toHaveLength(0);
  });

  test("(c) 模型切换回执 → modelSwitch 事件行；同模型重申不追加，异模型再切追加", () => {
    useMessagesStore.setState({ bySession: { s1: slot() } });
    emit("s1", { type: "model_changed", model: { provider: "zai-coding-cn", id: "glm-5.3" } });
    let lines = linesOf("s1");
    expect(lines).toHaveLength(1);
    expect(lines[0].summary.key).toBe("chat.sessionEvents.modelSwitch");
    expect(lines[0].summary.vars).toEqual({ model: "zai-coding-cn/glm-5.3" });
    // 同模型重申（prompt 注入同源重发）→ 不追加
    emit("s1", { type: "model_changed", model: { provider: "zai-coding-cn", id: "glm-5.3" } });
    expect(linesOf("s1")).toHaveLength(1);
    // 异模型再切 → 追加第二行
    emit("s1", { type: "model_changed", model: { provider: "zai-coding-cn", id: "glm-5.3-4k" } });
    lines = linesOf("s1");
    expect(lines).toHaveLength(2);
    expect(lines[1].summary.vars).toEqual({ model: "zai-coding-cn/glm-5.3-4k" });
  });

  test("(d) 纯 UI 反馈（复制成功）只走 toast，不进消息流", () => {
    useMessagesStore.setState({ bySession: { s1: slot() } });
    useUiStore.getState().showToast("已复制", "info");
    expect(useUiStore.getState().toasts).toHaveLength(1);
    expect(linesOf("s1")).toHaveLength(0);
  });

  test("(a3) 切页回来可见：全量重取 setEntries 整替 entries 不冲掉事件行（非 toast 瞬态）", () => {
    useMessagesStore.setState({ bySession: { s1: slot() } });
    emit("s1", { type: "model_changed", model: { provider: "p", id: "m1" } });
    expect(linesOf("s1")).toHaveLength(1);
    // 模拟切页回来触发的水合点：GET messages 全量整替 entries（重取替换服务端真相）
    useMessagesStore.getState().setEntries("s1", [], null, null);
    expect(useMessagesStore.getState().bySession.s1.entries).toHaveLength(0);
    expect(linesOf("s1")).toHaveLength(1);
  });

  test("(e) notify 分级纠偏：tone=error 走 error 常驻，无 tone 维持 info", () => {
    useMessagesStore.setState({ bySession: { s1: slot() } });
    emit("s1", { type: "extension_ui_request", method: "notify", message: "备份失败", tone: "error" });
    let toasts = useUiStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe("error");
    expect(toasts[0].text).toBe("备份失败");
    emit("s1", { type: "extension_ui_request", method: "notify", message: "普通通知" }, 101);
    toasts = useUiStore.getState().toasts;
    expect(toasts).toHaveLength(2);
    expect(toasts[1].kind).toBe("info");
  });
});

describe("启动期排队消息终态（2026-11-27：服务端合成 queued_prompt_failed / queued_prompt_timeout）", () => {
  function slotWithErrors() {
    return { ...slot(), errors: [] };
  }
  function errorsOf(sessionId) {
    return useMessagesStore.getState().bySession[sessionId]?.errors ?? [];
  }
  function itemsOf(sessionId) {
    return useQueueStore.getState().bySession[sessionId]?.items ?? [];
  }

  test("(f) queued_prompt_failed：按原文撤待发占位 + 原文退回输入框（空才回填）+ 常驻错误卡带服务端原因", () => {
    useMessagesStore.setState({ bySession: { s1: slotWithErrors() } });
    useUiStore.setState({ composerInjects: {}, composerInjectSeq: 0 });
    useQueueStore.getState().addPending("s1", "启动后帮我查天气", "followUp");
    expect(itemsOf("s1")).toHaveLength(1);
    emit("s1", {
      type: "queued_prompt_failed",
      synthetic: true,
      code: "engine_unavailable",
      reason: "[startup_stalled] 引擎启动卡死",
      text: "启动后帮我查天气",
    });
    expect(itemsOf("s1")).toHaveLength(0);
    expect(useUiStore.getState().composerInjects.s1).toMatchObject({ text: "启动后帮我查天气", ifEmpty: true });
    expect(errorsOf("s1")).toHaveLength(1);
    expect(errorsOf("s1")[0].text).toContain("消息未发出");
    expect(errorsOf("s1")[0].text).toContain("[startup_stalled] 引擎启动卡死");
    expect(errorsOf("s1")[0].text).toContain("可直接重发");
  });

  test("(g) queued_prompt_timeout：同样撤占位 + 退回原文 + 错误卡；缺 reason 回退通用原因", () => {
    useMessagesStore.setState({ bySession: { s1: slotWithErrors() } });
    useUiStore.setState({ composerInjects: {}, composerInjectSeq: 0 });
    useQueueStore.getState().addPending("s1", "超时消息", "followUp");
    emit("s1", { type: "queued_prompt_timeout", code: "queued_timeout", text: "超时消息" });
    expect(itemsOf("s1")).toHaveLength(0);
    expect(useUiStore.getState().composerInjects.s1).toMatchObject({ text: "超时消息", ifEmpty: true });
    expect(errorsOf("s1")).toHaveLength(1);
    expect(errorsOf("s1")[0].text).toContain("消息未发出");
    expect(errorsOf("s1")[0].text).toContain("引擎未能启动");
  });

  test("(i) 失败通知先于排队回执到达（引擎不可用时实测 200ms 级）：失败凭据核销命中一次并清除，异文不命中", () => {
    useQueueStore.setState({ bySession: {}, startupFailures: {} });
    useQueueStore.getState().noteStartupFailure("s1", "第七题");
    expect(useQueueStore.getState().takeStartupFailure("s1", "第七题")).toBe(true);
    // 命中即清除：回执只会到一次，二次核销不得再命中
    expect(useQueueStore.getState().takeStartupFailure("s1", "第七题")).toBe(false);
    useQueueStore.getState().noteStartupFailure("s1", "第八题");
    expect(useQueueStore.getState().takeStartupFailure("s1", "别的文本")).toBe(false);
    expect(useQueueStore.getState().takeStartupFailure("s2", "第八题")).toBe(false);
    // 过期不命中
    useQueueStore.setState({ startupFailures: { s1: { text: "第八题", at: Date.now() - 60_000 } } });
    expect(useQueueStore.getState().takeStartupFailure("s1", "第八题")).toBe(false);
    expect(useQueueStore.getState().takeStartupFailure("s1", "第八题")).toBe(false);
  });

  test("(j) 回填按会话存、取走即作废（2026-11-28）：只认目标会话，别的会话取不到；取走后输入框重建不再带入", () => {
    useUiStore.setState({ composerInjects: {}, composerInjectSeq: 0 });
    useUiStore.getState().injectComposerDraft("s1", "给 s1 的原文", { ifEmpty: true });
    const seq = useUiStore.getState().composerInjectSeq;
    expect(seq).toBeGreaterThan(0);
    // 别的会话取不到（此前全局一份：切换会话后原文被写进别的会话并存成草稿）
    expect(useUiStore.getState().takeComposerInject("s2")).toBeNull();
    expect(useUiStore.getState().composerInjects.s1).toMatchObject({ text: "给 s1 的原文", ifEmpty: true });
    // 目标会话取到，且取走即作废：同会话再次检查（输入框重建）拿不到
    expect(useUiStore.getState().takeComposerInject("s1")).toEqual({ text: "给 s1 的原文", ifEmpty: true });
    expect(useUiStore.getState().takeComposerInject("s1")).toBeNull();
    expect(useUiStore.getState().composerInjects).toEqual({});
    // 两个会话各自一条互不覆盖
    useUiStore.getState().injectComposerDraft("s1", "一");
    useUiStore.getState().injectComposerDraft("s2", "二");
    expect(useUiStore.getState().composerInjects).toEqual({ s1: { text: "一" }, s2: { text: "二" } });
    expect(useUiStore.getState().composerInjectSeq).toBe(seq + 2);
  });

  test("(h) 只撤同文占位（其它待发项保留）；无原文的畸形帧不碰占位与输入框", () => {
    useMessagesStore.setState({ bySession: { s1: slotWithErrors() } });
    useUiStore.setState({ composerInjects: {}, composerInjectSeq: 0 });
    useQueueStore.getState().addPending("s1", "保留的待发", "followUp");
    useQueueStore.getState().addPending("s1", "失败的那条", "followUp");
    emit("s1", { type: "queued_prompt_failed", reason: "x", text: "失败的那条" });
    expect(itemsOf("s1").map((i) => i.text)).toEqual(["保留的待发"]);
    useUiStore.setState({ composerInjects: {}, composerInjectSeq: 0 });
    emit("s1", { type: "queued_prompt_failed", reason: "y" });
    expect(useUiStore.getState().composerInjects).toEqual({});
    expect(itemsOf("s1")).toHaveLength(1);
    expect(errorsOf("s1")).toHaveLength(2);
  });

  test("(k) 刷新/重连对账快照带出启动期排队消息（服务端 2026-11-30 起随快照下发）→ 待发卡回来；投递后的 queue_update ordered:[] 与同文失败帧都能清掉", () => {
    useMessagesStore.setState({ bySession: { s1: slotWithErrors() } });
    // 刷新后 store 是空的，快照是唯一来源（此前快照不带它，卡片必丢）
    useQueueStore.getState().setSnapshot("s1", { steering: [], followUp: ["启动期的那条"], ordered: [] });
    expect(itemsOf("s1")).toEqual([expect.objectContaining({ text: "启动期的那条", mode: "followUp", enqueueOrder: null })]);
    emit("s1", { type: "queue_update", synthetic: true, ordered: [] });
    expect(itemsOf("s1")).toEqual([]);
    // 失败路径同理：快照恢复的项与乐观占位同形，按原文撤掉
    useQueueStore.getState().setSnapshot("s1", { steering: [], followUp: ["启动期的那条"], ordered: [] });
    emit("s1", { type: "queued_prompt_failed", synthetic: true, code: "engine_unavailable", reason: "引擎启动失败", text: "启动期的那条" });
    expect(itemsOf("s1")).toEqual([]);
    expect(errorsOf("s1")).toHaveLength(1);
  });
});

describe("mergeSessionEventLines 归并纯函数", () => {
  test("尾部追加事件行；空事件行原样返回（引用不变）", () => {
    const items = [{ key: "e1", kind: "entry", entryId: "e1", interrupted: false, model: null }];
    expect(mergeSessionEventLines(items, [])).toBe(items);
    const merged = mergeSessionEventLines(items, [
      { id: "ev-1", summary: { key: "chat.sessionEvents.modelSwitch", vars: { model: "p/m" } } },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[1].kind).toBe("sessionEvent");
    expect(merged[1].key).toBe("session-event-ev-1");
    expect(merged[1].line.summary.key).toBe("chat.sessionEvents.modelSwitch");
  });
});
