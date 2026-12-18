// SSE 帧分发（计划 todo 14）：把 {projectPath, event, durableSessionId?} wire 帧按会话路由进 stores。
// 路由键优先取信封 durableSessionId（durable 会话 id，与 REST 的会话 id 一致），缺席回退
// wire sessionId（holder 别名 rpc-N，服务端映射不明时如实不注入）。主通道 messages.applyWireEvent
// （消息/流式/工具生命周期，未知类型静默忽略）；会话级运行状态（agent_start/end/settled/idle）
// 同步进 sessions store，供 todo 15 状态点消费。
// gap 帧 / 游标回退（服务端重启游标归零）→ 对账分级（docs08-2026-10-23-24 任务 9）：
// 小缺口（宽度 ≤ GAP_INCREMENTAL_WINDOW）按 ?before=<锚点> 增量补齐，大缺口 / 畸形 /
// 纪元回退走增量优先重拉（本地有游标先 ?cursor= 增量并集落地，拿不到再无参取最近
// 一段整替——零整份，计划 webui-no-full-fetch todo 3；先取后换，重取期间界面不清空），
// 覆盖手机杀后台数分钟的场景。
// docs08-r5 任务 5：服务端重放窗口标记（replay_begin/replay_done 桥级帧，包夹重放序列）
// 转译为 messages store 恢复窗口置位/复位，窗口内抑制已落库段的重播重建（语义见 store）。
// 运行态自愈（W1 缺陷 #3）：服务重启会孤儿化前端 runStates（状态点永卡「运行中」）。
// 两路修复——(1) 周期清扫：每 60s 把无活动超阈值的 running/waiting 回落 idle（阈值
// 常量在 stores/sessions.ts），该会话任何 SSE 帧都刷新活动时刻，活跃会话不被误回落；
// (2) 游标回退（=服务重启强信号）时在 refetchLoadedSessions 旁并行 fire-and-forget
// GET /api/sessions 重同步（active 三态校准，见 resyncRunStatesFromServer）。
// 收尾帧归属兜底与提示条双信号（engine-upgrade 2026-10-30 缺陷 B+C）：(B) 收尾帧
// （agent_end/settled/idle）路由键是 store 不认识的孤儿键（wire 键映射缺席的 holder
// 别名）时，清态兜底落到唯一活跃会话或触发服务端对账（见 orphanEndTarget），孤儿键
// 不写 runStates；(C) 每帧刷新 lastFrameAt，60s 清扫节拍对 waiting 会话帧静默超
// 120s 且无待答卡时置提示条抑制标志（纯 UI 派生，runStates/30min 陈旧档不动）。
import { api, ApiError, type MessagesPage } from "@/lib/api";
import { diag, sendTrace } from "@/lib/diag";
import { sseDebugEnabled } from "@/lib/events";
import { t } from "@/i18n/i18n";
import { broadcastUsageRefresh, compactingTextKey, noteCompactionFrame } from "@/components/chat/compact-run";
import { useMessagesStore, resolveRealEntryId, type WireEvent } from "@/stores/messages";
import { useEnginesStore } from "@/stores/engines";
import { usePermissionsStore, type PermissionMethod, type PermissionRequest } from "@/stores/permissions";
import { useQuestionsStore, type QuestionRequest, type QuestionSpec } from "@/stores/questions";
import { useQueueStore } from "@/stores/queue";
import { BACKGROUND_STALE_MS, RUNNING_STALE_MS, useSessionsStore, WAITING_STALE_MS } from "@/stores/sessions";
import { pickActive, turnInFlightOf } from "@/components/chat/hydration-lock";
import { useTasksStore } from "@/stores/tasks";
import { useUiStore } from "@/stores/ui";

/** 最后见到的全局游标（SSE id 行）；null = 尚未收到任何事件。用于服务端游标归零检测。 */
let lastCursor: number | null = null;

/** 进行中的重拉（按会话去重：gap + 游标回退连击时不重复拉取） */
const refetching = new Set<string>();

/** 进行中的小缺口增量补齐（docs08-2026-10-23-24 任务 9）：与重拉层分账——
 * 增量在途不阻断重拉层（纪元回退仍可立即升级重拉），仅对增量连击去重 */
const reconciling = new Set<string>();

/** 进行中的回前台运行态对账（r10 todo 9，单飞去重；resetDispatchState 复位） */
let visibleReconcileInFlight = false;

/** 回合内迟滞的整替页（task-10 缺陷 I 第二写者治理，fix7）：refetchSession 的最近一段窗页
 *  快照若在回合在途时盲落地，会把 SSE 已入列的回合条目整页打回（items N↔M 振荡类，
 *  QA attempt-6/7 实录）且共叶指针可能回拉到快照时刻——与 fix6 双门拦截的 switchLeaf
 *  ④ 迟到整替同属一类写者。回合在途（turnInFlightOf：SSE 权威 running / 探询 active
 *  兑底；waiting 挂接稳态不算，不卡死）时页入迟滞账本，回合收尾（真实收尾帧/
 *  synthetic settle/清扫回落任何一条链把 runState 离开 running）后经图谱修复动作
 *  并集落地（页补缺 + SSE 活条目不丢）。同会话新页覆盖旧页（最新快照胜）。 */
const deferredReplaces = new Map<string, MessagesPage>();
let deferredReplaceUnsub: (() => void) | null = null;

/** 迟滞页扫需：runState 离开在途即落地（sessions store 任一状态变更部触发；账本空
 *  时零开销）。槽已拆的页丢弃。 */
function sweepDeferredReplaces(): void {
  if (deferredReplaces.size === 0) return;
  const sessions = useSessionsStore.getState();
  for (const [sid, page] of [...deferredReplaces.entries()]) {
    if (!useMessagesStore.getState().bySession[sid]) {
      deferredReplaces.delete(sid);
      continue;
    }
    if (!turnInFlightOf(sessions.runStates[sid], pickActive(sessions, sid))) {
      deferredReplaces.delete(sid);
      // 任务 5：迟滞落地完全豁免冷却——不经触发点、不读写冷却账本（页面即时并集
      // 落地不延迟），只发落地原因计数
      diag.info("run", "graph_repair", { session: sid.slice(0, 8), reason: "deferred-landing" });
      // 迟滞页按并集合并落地（landPageByUnion：页补缺不丢 SSE 活条目；计划
      // webui-no-full-fetch todo 3 起页为最近一段窗页）
      useMessagesStore.getState().landPageByUnion(sid, page);
    }
  }
}

/** 页入迟滞账本并布防扫需订阅（首次布防，模块级常驻，账本空时 no-op） */
function deferReplaceUntilTurnEnd(sessionId: string, page: MessagesPage): void {
  deferredReplaces.set(sessionId, page);
  if (deferredReplaceUnsub === null) {
    deferredReplaceUnsub = useSessionsStore.subscribe(() => sweepDeferredReplaces());
  }
  sweepDeferredReplaces(); // 布防时刻即可能已不在回合（亮转算毫秒级）
}

/** 悬空修复触发冷却（webui-refetch-storm 任务 5，修订决策 D3'）：同会话悬空触发点
 *  冷却窗内只发起一次修复——多腿回合簿记链悬空帧高频连击时不再逐帧重拉（修复
 *  动作在途去重 + 并集合并幂等，重复取数纯浪费）。D3' 无条件实施 + 计数埋点，替代
 *  原「观测门控」：条件任务会留执行器判断，冷却廉价可逆且豁免路径已隔离，计数埋点
 *  本身即观测面（diag run/graph_repair 按 reason 计数）。
 *  边界：冷却只作用于分发层悬空触发点；回合末迟滞落地（sweepDeferredReplaces）与
 *  修复函数本体（repairEntriesGraph 在途去重/并集合并）完全豁免不涉。冷却不吞记账：
 *  冷却期内被抑制的悬空观察记入待修账本，期满复检（dangling-recheck）时悬空仍在
 *  （父 id 仍不在图且在途判据成立）则再触发一次——真丢帧场景无新帧到达也能恢复。 */
export const SESSION_REPAIR_COOLDOWN_MS = 1500;

/** 每会话最近一次悬空修复触发时刻（迟滞落地不记账，完全豁免） */
const lastRepairTriggerAt = new Map<string, number>();

/** 冷却期内被抑制的悬空观察（记账不吞）：最新悬空父 id + 入列前活叶（增量锚）+ 期满复检定时器 */
const pendingDanglingRepairs = new Map<
  string,
  { parentId: string; anchorLeaf: string | null; timer: ReturnType<typeof setTimeout> | null }
>();

/** 悬空触发门（原触发判据的状态条件抽出，期满复检复用同一判据——载荷形状校验
 *  留在触发点，状态条件两处同源不漂移）。首载门（计划 webui-no-full-fetch todo 3）：
 *  未 loaded（首屏尾窗还没落地）不发任何修复请求——修复页锚不住首屏形态，白拉。 */
function danglingRepairGateOf(sessionId: string, danglingParentId: string): boolean {
  const slot = useMessagesStore.getState().bySession[sessionId];
  if (slot === undefined || slot.viewLeafId !== null) return false;
  if (!slot.loaded) return false;
  const sessions = useSessionsStore.getState();
  const runState = sessions.runStates[sessionId];
  if (
    !(
      slot.streaming ||
      runState === "running" ||
      runState === "waiting" ||
      turnInFlightOf(runState, pickActive(sessions, sessionId))
    )
  ) {
    return false;
  }
  return !slot.entries.some((e) => e.id === danglingParentId);
}

/** 首载后悬空复检布防（计划 webui-no-full-fetch todo 3，无定时器）：门被拦且槽在、
 *  未 loaded、父不在本地时布防订阅 store，待 loaded 变 true 复检——重跑完整门判据
 *  （danglingRepairGateOf，含 viewLeafId/在途条件）；通过则发一次修复（reason=dangling-after-load）。按会话去重（新布防覆
 *  盖旧证据）；槽被拆（clearSession）即退订。 */
const danglingRecheckArmed = new Map<
  string,
  { parentId: string; anchorLeaf: string | null; unsub: () => void }
>();

function armDanglingRecheckOnLoad(sessionId: string, parentId: string, anchorLeaf: string | null): void {
  danglingRecheckArmed.get(sessionId)?.unsub();
  const recheck = () => {
    const slot = useMessagesStore.getState().bySession[sessionId];
    if (slot === undefined) {
      armed.unsub(); // 槽被拆：不再复检
      danglingRecheckArmed.delete(sessionId);
      return;
    }
    if (!slot.loaded) return; // 仍在首载前：继续等
    armed.unsub();
    danglingRecheckArmed.delete(sessionId);
    // loaded 落地后复检同一判据：父已被尾窗带回则零请求；仍悬空才补一次修复
    if (danglingRepairGateOf(sessionId, parentId)) {
      fireGraphRepair(sessionId, "dangling-after-load", parentId, anchorLeaf);
    }
  };
  const armed = { parentId, anchorLeaf, unsub: () => unsub() };
  const unsub = useMessagesStore.subscribe(recheck);
  danglingRecheckArmed.set(sessionId, armed);
}

/** 发起图谱修复（悬空触发点唯一出口；迟滞落地不经此——豁免冷却与记账）。
 *  零整份（计划 webui-no-full-fetch todo 3）：携悬空父 id 先走 ?cursor= 增量（引擎
 *  每回合追加不通知的簿记链就在增量页里），页被截断则续补页，补不到走向更早找父
 *  （fetchWindow ?before=）。anchorLeaf = 悬空条目入列前的活叶，作增量游标（入列后
 *  叶/游标已越过悬空条目，其父链在它之前）。 */
function fireGraphRepair(sessionId: string, reason: string, danglingParentId?: string, anchorLeaf?: string | null): void {
  lastRepairTriggerAt.set(sessionId, Date.now());
  diag.info("run", "graph_repair", { session: sessionId.slice(0, 8), reason });
  void useMessagesStore.getState().repairEntriesGraph(sessionId, {
    fetchAfter: (cursor) => api.listMessages(sessionId, { cursor }),
    fetchWindow: (opts) => api.listMessages(sessionId, opts),
    missingParentId: danglingParentId,
    anchorCursor: anchorLeaf ?? undefined,
  });
}

/** 悬空触发点入口（任务 5）：冷却窗内不重复发起，抑制观察入待修账本并布防期满复检 */
function triggerDanglingRepair(sessionId: string, danglingParentId: string, anchorLeaf: string | null): void {
  const last = lastRepairTriggerAt.get(sessionId);
  if (last !== undefined && Date.now() - last < SESSION_REPAIR_COOLDOWN_MS) {
    diag.debug("run", "graph_repair", {
      session: sessionId.slice(0, 8),
      reason: "cooldown-suppressed",
    });
    const pending = pendingDanglingRepairs.get(sessionId);
    if (pending === undefined) {
      const entry: { parentId: string; anchorLeaf: string | null; timer: ReturnType<typeof setTimeout> | null } = {
        parentId: danglingParentId,
        anchorLeaf,
        timer: null,
      };
      pendingDanglingRepairs.set(sessionId, entry);
      // 期满复检（记账不吞）：冷却期满时悬空仍在则兜底再触发（无新帧到达也恢复）
      entry.timer = setTimeout(() => {
        if (pendingDanglingRepairs.get(sessionId) !== entry) return;
        pendingDanglingRepairs.delete(sessionId);
        if (danglingRepairGateOf(sessionId, entry.parentId)) {
          fireGraphRepair(sessionId, "dangling-recheck", entry.parentId, entry.anchorLeaf);
        }
      }, SESSION_REPAIR_COOLDOWN_MS);
      // bun 单测环境不挂住进程退出（同 sweepTimer 惯例，可选调用自动跳过）
      (entry.timer as unknown as { unref?: () => void }).unref?.();
    } else {
      pending.parentId = danglingParentId; // 以最新悬空证据为准
      pending.anchorLeaf = anchorLeaf;
    }
    return;
  }
  // 冷却已过（或从未触发）：正常发起；遗留待修账本一并清（本次触发即覆盖记账）
  pendingDanglingRepairs.delete(sessionId);
  fireGraphRepair(sessionId, "dangling", danglingParentId, anchorLeaf);
}

/** wire handle → durable id 学习账本（r11 todo 12b 收尾帧归属）：任何同时携带 wire
 * sessionId 与信封 durableSessionId 的帧都是一次映射观察（服务端 handleToDurable
 * 回填后的帧形态）。回落路由：信封缺席时按已观察映射解析真实归属，收尾帧
 * （agent_end/settled/idle）才能落到真实会话键上清态，而非裸写 holder 别名键。
 * 游标回退（引擎/服务重启，handle 全换）时清空，防跨纪元旧映射误归属。 */
const wireToDurable = new Map<string, string>();

/** 当前帧序纪元内见过活跃态的会话（engine-upgrade 2026-10-30 缺陷 B 帧序窗口判据）：
 * 每帧分发落定后，runState 为 waiting/running 的会话入账；游标回退（纪元边界）清空。
 * rescue 候选必须被本纪元帧见证过——跨纪元残留的旧活跃态（服务重启前的孤儿）不得被
 * 新纪元的收尾帧误清（r11 todo 12b 契约：交给对账兜底）。时钟无关（冻结时钟测试同样成立）。 */
const epochActiveSessions = new Set<string>();

/** 任务 9：gap 对账分级小缺口阈值——与 r7 TAIL_WINDOW / t8 REPLAY_TAIL_WINDOW
 *（=200）对齐：gap 宽度不超过该值时帧只是被环形缓冲淘汰的近期事件，REST
 * ?before= 后向翻页一窗即可覆盖；超过则走重拉层（增量优先，拿不到再无参最近一段） */
export const GAP_INCREMENTAL_WINDOW = 200;

/** 运行态清扫周期（W1 缺陷 #3）：60s 一扫；回落阈值常量见 stores/sessions.ts。 */
export const SWEEP_INTERVAL_MS = 60_000;

/** 等待提示静默阈值（engine-upgrade 2026-10-30 缺陷 C）：waiting 会话的 SSE 帧静默
 * 超过该时长且无待答卡时，经既有 60s 清扫节拍置提示条抑制标志（纯 UI 派生隐去）。
 * 分层边界（写进测试）：本阈值只作用于提示条派生条件——runStates/runStateAt 清态
 * 语义与 WAITING_STALE_MS 30min 档完全不动（30min 有意从宽：权限等待合法滞留数小时）。 */
export const WAITING_HINT_SILENCE_MS = 120_000;

/** 运行态清扫定时器（首个 SSE 帧到达时布防——runStates 只能由 SSE 写入，先有帧后有态；
 * resetDispatchState 拆防，单测隔离用） */
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function armRunStateSweep(): void {
  if (sweepTimer !== null) return;
  sweepTimer = setInterval(() => {
    useSessionsStore.getState().sweepStaleRunStates();
    sweepWaitingHintSuppression();
  }, SWEEP_INTERVAL_MS);
  // bun 单测环境不挂住进程退出（浏览器 Timer 无 unref，可选调用自动跳过）
  (sweepTimer as unknown as { unref?: () => void }).unref?.();
}

function disarmRunStateSweep(): void {
  if (sweepTimer === null) return;
  clearInterval(sweepTimer);
  sweepTimer = null;
}

/** 清扫是否已布防（单测断言用） */
export function isRunStateSweepArmed(): boolean {
  return sweepTimer !== null;
}

/** 等待提示静默清扫（engine-upgrade 2026-10-30 缺陷 C，挂接在既有 60s 清扫节拍回调内——
 * 继承例外非新增轮询）：对 waiting 会话检查双信号——帧静默超 WAITING_HINT_SILENCE_MS
 * 且无待答提问卡/权限卡时置提示条抑制标志；否则清除（含自愈：新帧已清则无写入）。
 * lastFrameAt 缺席（服务端重同步写入的 waiting，未见任何帧）不隐——宁可不隐不误伤。
 * 分层边界：只写 UI 派生抑制标志，不写 runStates（30min 陈旧档语义不变）。 */
function sweepWaitingHintSuppression(): void {
  const store = useSessionsStore.getState();
  const now = Date.now();
  for (const [id, state] of Object.entries(store.runStates)) {
    if (state !== "waiting") continue;
    const at = store.lastFrameAt[id];
    const hasPendingCard =
      (useQuestionsStore.getState().bySession[id]?.length ?? 0) > 0 ||
      (usePermissionsStore.getState().bySession[id]?.length ?? 0) > 0;
    const silent = at !== undefined && now - at > WAITING_HINT_SILENCE_MS;
    store.setWaitingHintHidden(id, silent && !hasPendingCard);
  }
}

/** 四型对话框 UI method（verification/02）；extension_ui_request 其余非 notify、
 *  非纯状态推送的 method 现同样落 waiting 状态点（r10 todo 9，docs/08:61 候选①：
 *  未知 method 可能是前端未渲染的阻塞请求，状态点不得静默灰），但四型之外的载荷不入
 *  权限队列（不渲染对话框）。question（q1 提问卡片）单独分支处理——结构化载荷（questions
 *  数组）与四型的 title/options 平铺不同，且 waitForAnswer 语义不同（false 不阻塞回合）。
 *  notify 是已记录的 fire-and-forget（计划 249），做轻提示不应答不阻塞回合，不落 waiting。 */
const DIALOG_UI_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);

/** 纯状态推送 method（notify 分支同源名单，learnings todo 18 决策）：setStatus/
 *  setWidget/setTitle 不应答不阻塞回合、不渲染任何 UI，也不得落 waiting——2026-11-21
 *  00:42 事故实录：新会话冷启动后插件初始化连发一串 setStatus（wait=false），
 *  兼落 waiting 挂了几十秒，composer 误判「回合进行中」把首条直发改排队并剥模型
 *  （queued_stripped），用户切换的新模型首句不生效。与 notify 的差别仅是连轻提示
 *  都不弹；r10 todo 9 兜底只针对未知 method，这三个是已知非阻塞 method。 */
const STATUS_PUSH_UI_METHODS: ReadonlySet<string> = new Set(["setStatus", "setWidget", "setTitle"]);

/** 排队事件行文本片段（r10 todo 7）：取首行非空文本，超长截断加省略号；
 *  行内摘要非全文，全文在投递后的 user 消息内可回看 */
function queueSnippetOf(text: string): string {
  const firstLine =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
}

/** question 帧的 questions 数组窄化（wire 从宽甄别：异形条目跳过，全空则不入队）；
 * 丢弃路径在 DEBUG_SSE 下留诊断（ul_omo_debug_sse=1 或 ?debugSse=1）——否则
 * question 帧静默消失无从排查（引擎侧 questions 载荷漂移的直接线索）。 */
function narrowQuestionSpecs(raw: unknown): QuestionSpec[] | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    if (sseDebugEnabled()) {
      console.debug(`[sse-dispatch] question questions payload dropped: not array or empty (${Array.isArray(raw) ? "empty" : typeof raw})`)
    }
    return null
  }
  const out: QuestionSpec[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const q = item as Record<string, unknown>;
    if (typeof q.id !== "string" || typeof q.question !== "string") continue;
    const options = Array.isArray(q.options)
      ? q.options.filter(
          (o): o is { label: string; description?: string } =>
            typeof o === "object" && o !== null && typeof (o as { label?: unknown }).label === "string",
        )
      : [];
    out.push({
      id: q.id,
      header: typeof q.header === "string" ? q.header : "",
      question: q.question,
      options,
      multiSelect: q.multiSelect === true,
    });
  }
  if (out.length === 0) {
    if (sseDebugEnabled()) {
      console.debug(`[sse-dispatch] question questions all malformed, dropped: count=${raw.length}`)
    }
    return null
  }
  return out
}

/** 页面可见性（bun 单测环境无 document，按可见兜底） */
function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

/** 当时消息流末条 entry id（r11 todo 6b 提问帧锚点；空流/末条无 id → null 挂流末兜底） */
function lastStreamEntryId(sessionId: string): string | null {
  const entries = useMessagesStore.getState().bySession[sessionId]?.entries ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const id = entries[i]!.id;
    if (typeof id === "string" && id !== "") return id;
  }
  return null;
}

/** 当前分发游标（单测断言用） */
export function getDispatchCursor(): number | null {
  return lastCursor;
}

// ---------- 事件游标会话级持久化（webui-refetch-storm 任务 4，GAP-6） ----------

/** 全局事件游标的 sessionStorage 键：单一键、无 sessionId 分量——/api/events 是
 * 页面级单条多路复用连接，事件 id 空间全局（events.ts 单连接），游标不按会话分键。
 * sessionStorage（不用 localStorage）：游标只在标签页会话生命周期内有意义，换标签页 /
 * 新窗口本就是新订阅者，不该携带别的页面的进度。 */
export const EVENT_CURSOR_STORAGE_KEY = "ul_omo_event_cursor";

/** 读取持久化游标：缺失 / 空串 / 非整数 / 负数一律 null（按无游标处理，重载回退
 * 首连行为）；存储不可用（隐私模式 / 无 DOM 环境）静默 null。 */
export function readPersistedEventCursor(): number | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = (sessionStorage.getItem(EVENT_CURSOR_STORAGE_KEY) ?? "").trim();
    if (raw === "") return null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** 内存游标落盘（events.ts 的 visibilitychange→hidden / pagehide 钩子调用——先例
 * diag.ts flush-on-hidden：转后台 / 离页瞬间是浏览器最可靠的送达时机；帧级推进只记
 * 内存态不逐帧同步写）。lastCursor 为 null（尚未见任何帧）时不动存储，不清洗旧值：
 * 旧游标仍是有效的全局续传基点。失败静默——存储不可用时内存游标照常工作，只是
 * 重载退化为无游标首连。 */
export function persistEventCursor(): void {
  try {
    if (lastCursor === null || typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(EVENT_CURSOR_STORAGE_KEY, String(lastCursor));
  } catch {
    // 配额满 / 隐私模式：跳过落盘，不影响实时流
  }
}

/** 重置分发层状态（单测隔离用） */
export function resetDispatchState(): void {
  lastCursor = null;
  refetching.clear();
  reconciling.clear();
  visibleReconcileInFlight = false;
  wireToDurable.clear();
  epochActiveSessions.clear();
  deferredReplaces.clear();
  lastRepairTriggerAt.clear();
  for (const armed of danglingRecheckArmed.values()) armed.unsub();
  danglingRecheckArmed.clear();
  for (const pending of pendingDanglingRepairs.values()) {
    if (pending.timer !== null) clearTimeout(pending.timer);
  }
  pendingDanglingRepairs.clear();
  // 压缩进度合并缓冲（2026-12 压缩界面）：未落笔的进度与在途合并定时器一并作废
  compactionProgressPending.clear();
  if (compactionProgressTimer !== null) {
    clearTimeout(compactionProgressTimer);
    compactionProgressTimer = null;
  }
  if (deferredReplaceUnsub !== null) {
    deferredReplaceUnsub();
    deferredReplaceUnsub = null;
  }
  disarmRunStateSweep();
}

/** 单会话重拉（gap/游标回退校准与 synthetic settle、compaction_end 对账共用）：
 * 零整份（计划 webui-no-full-fetch todo 3）：槽不在或未 loaded 直接返回（首屏尾窗
 * 未落地的会话不拉——首载自会取数）；已 loaded 先增量（本地有游标先 ?cursor= 之后
 * 的页并集落地，KB 级，含引擎未逐条通知的簿记链）；拿不到（取数失败，典型 409 游
 * 标失效：压缩改写了文件）再无参取最近一段整替（refetchRecentWindow，先取后换，
 * 重取期间界面不清空）。store 外会话不拉（客户端未关心过）；进行中的重取按会话去重。
 * 失败静默——下一次 gap / 游标回退 / 重连重放再兜底，不打断实时流。 */
function refetchSession(sessionId: string): void {
  if (refetching.has(sessionId)) return;
  const slot = useMessagesStore.getState().bySession[sessionId];
  if (!slot || !slot.loaded) return; // 首载门：未 loaded 零请求（计划 webui-no-full-fetch todo 3）
  refetching.add(sessionId);
  // 增量优先（2026-12-07）：本地有游标先取 ?cursor= 之后的页并集落地（KB 级，含引擎未
  // 逐条通知的簿记链），重连缺口/纪元回退时增量页就是客户端缺的那一段；取数失败（典型
  // 409 游标失效：压缩改写了文件）或本地无游标再无参取最近一段整替（含回合内迟滞）。
  // 图谱修复在途（busy）时由它落地，不叠一次取数。游标可能是消息通道孪生的合成 id，
  // 沿父链回溯到真实条目 id 再当锚。
  const anchor = resolveRealEntryId(slot.entries, slot.cursor) ?? resolveRealEntryId(slot.entries, slot.leafId);
  const incremental =
    anchor !== null
      ? useMessagesStore
          .getState()
          .repairEntriesGraph(sessionId, {
            anchorCursor: anchor,
            fetchAfter: (cursor) => api.listMessages(sessionId, { cursor }),
          })
          .catch(() => null)
      : Promise.resolve(null);
  incremental
    .then((mode) => {
      // capped（增量补页到上限仍在窗外，零落地）与 null 同待遇：走无参最近一段兑底
      if (mode === "incr" || mode === "backfilled" || mode === "busy") return;
      return refetchRecentWindow(sessionId);
    })
    .finally(() => {
      refetching.delete(sessionId);
    });
}

/** 最近一段整替（增量的兜底，原全量重取改名去整份）：无参取最近一段窗页，
 *  先取后换，重取期间界面不清空；回合在途入迟滞账本（收尾后 landPageByUnion 并集
 *  落地）；页的 hasMore/oldestId 写为翻页锚——窗页仍有更早可翻。 */
function refetchRecentWindow(sessionId: string): Promise<void> {
  return api
    // B2（2026-12-17）：最近一段整替走路径模式——重连/游标失效兑底后仍在切换后的分支上
    .listMessages(sessionId, { path: true })
    .then((page) => {
      // 重取完成时会话可能已被 clearSession（删除/切换清理），仅在仍存在时替换
      if (useMessagesStore.getState().bySession[sessionId]) {
        // 缺陷 I 第二写者治理（fix7）：回合在途不盲落地——页入迟滞账本，回合收尾后
        // 并集落地（SSE 活条目不丢、叶不回拉）
        const sessions = useSessionsStore.getState();
        if (turnInFlightOf(sessions.runStates[sessionId], pickActive(sessions, sessionId))) {
          deferReplaceUntilTurnEnd(sessionId, page);
          return;
        }
        useMessagesStore.getState().setEntries(sessionId, page.entries, page.cursor, page.leafId, {
          hasMore: page.hasMore ?? false,
          siblings: page.siblings,
          oldestId: page.oldestId ?? null,
        });
      }
    })
    .catch(() => {
      // 网络瞬断等；401 已由 api 层跳登录。留待下次兜底。
    });
}

/** 小缺口增量补齐（任务 9，t3 伪码「?before=<本地最旧已知 id>」/ t8 接缝契约 2）：
 * ?before=<锚点（store.oldestId）> 拉一窗更早条目，prependEntries 按 id 去重头插
 * 合并（拼缝零重复零丢失），不触碰 streaming/toolRuns 等活跃流式态。
 * ?before= 遇 409 cursor_invalid（锚点条目已被压缩/截断出会话文件，t8 契约 5）
 * 升级 refetchSession 重拉（增量优先，拿不到再无参最近一段整替）；其余失败静默
 *（下次 gap / 游标回退 / 重连重放兜底）。 */
function reconcileSessionIncremental(sessionId: string, anchor: string): void {
  if (reconciling.has(sessionId) || refetching.has(sessionId)) return;
  reconciling.add(sessionId);
  api
    .listMessages(sessionId, { before: anchor })
    .then((page) => {
      // 补齐完成时会话可能已被 clearSession，仅在仍存在时合并
      if (useMessagesStore.getState().bySession[sessionId]) {
        useMessagesStore.getState().prependEntries(sessionId, page.entries, {
          hasMore: page.hasMore ?? false,
          siblings: page.siblings,
          oldestId: page.oldestId ?? null,
        });
      }
    })
    .catch((err) => {
      if (err instanceof ApiError && err.code === "cursor_invalid") {
        refetchSession(sessionId); // 边界失效 → 重拉层升级（增量优先，承重路径）
      }
      // 其余失败静默：同重拉层的兜底哲学
    })
    .finally(() => {
      reconciling.delete(sessionId);
    });
}

/** gap 帧对账分级入口（任务 9）：解析 {from,to}（事件游标序缺口区间）。
 * 畸形载荷（非 JSON / from/to 非数字 / 无下界 / from>to）与大缺口（宽度 >
 * GAP_INCREMENTAL_WINDOW，REST 尾窗不可一窗覆盖）→ 重拉层（refetchLoaded
 * Sessions，增量优先，拿不到再无参最近一段整替）；小缺口 → 有锚点（尾窗已加载，
 * oldestId 在）的会话逐个增量补齐，无锚点的已加载会话走重拉层。
 * 首连 store 为空（bySession 空）自然零请求；未 loaded 的活动槽被首载门拦（零请求）。 */
function reconcileGapFrame(data: string): void {
  let from: unknown;
  let to: unknown;
  try {
    const parsed = JSON.parse(data) as { from?: unknown; to?: unknown };
    from = parsed.from;
    to = parsed.to;
  } catch {
    refetchLoadedSessions();
    return;
  }
  const smallGap =
    typeof from === "number" && Number.isFinite(from) && from >= 1 &&
    typeof to === "number" && Number.isFinite(to) && to >= from &&
    to - from + 1 <= GAP_INCREMENTAL_WINDOW;
  diag.info("dispatch", "gap", {
    from: typeof from === "number" ? from : undefined,
    to: typeof to === "number" ? to : undefined,
    incremental: smallGap,
  });
  if (!smallGap) {
    refetchLoadedSessions();
    return;
  }
  const { bySession } = useMessagesStore.getState();
  for (const [sessionId, state] of Object.entries(bySession)) {
    const anchor = state.oldestId;
    if (state.entries.length > 0 && typeof anchor === "string" && anchor) {
      reconcileSessionIncremental(sessionId, anchor);
    } else {
      refetchSession(sessionId);
    }
  }
}

/** 已加载 / 有过活动的会话重拉（零整份）。
 * store 中存在的会话 = 客户端关心过的会话（打开过或流式过），gap/游标回退时全部
 * 校准；未 loaded 的槽被首载门拦（零请求），整替路径的 setEntries 会置 loaded=true
 *（语义诚实：确实做过一次最近一段加载）。 */
export function refetchLoadedSessions(): void {
  const { bySession } = useMessagesStore.getState();
  for (const [sessionId] of Object.entries(bySession)) {
    refetchSession(sessionId);
  }
}

/** 排队快照对账（docs08-r4 任务 11，spike 指引 2）：断线重连（游标回退）时对已加载
 * 会话拉一次 GET queue——queue_update 是增量事件不重放，重连窗口内的入队/出队只有
 * 快照能校准。失败静默（下次回退/渲染兜底）。 */
export function resyncQueues(): void {
  for (const sessionId of Object.keys(useMessagesStore.getState().bySession)) {
    api
      .getQueue(sessionId)
      .then((snapshot) => {
        useQueueStore.getState().setSnapshot(sessionId, snapshot);
      })
      .catch(() => {
        // 网络瞬断 / 引擎未就绪静默：下一次回退或打开会话兜底
      });
  }
}

/** 服务端缺席/null 时的陈旧判定兑底（r11 todo 12a）：对账「服务端缺席不动」是纠偏
 * 盲区——收尾帧（agent_end/settled/question_resolved）丢失后本地 running/waiting
 * 永无权威校准，状态点/输入框提示单点挂死。对本地 active 态叠加 runStateAt 账本
 * 陈旧判定（阈值与周期清扫同源：running 10min / waiting 30min / background 60min），
 * 超阈值回落 idle。账本缺时刻或阈值内不动——活跃会话的任何帧都在刷新账本
 * （touchRunStateAt），永不被对账节拍误杀。对账兜底复用既有对账节拍（游标回退
 * resync / 回前台 reconcile），零新增轮询。 */
function fallBackStaleRunState(id: string, caller: string): boolean {
  const store = useSessionsStore.getState();
  const state = store.runStates[id];
  if (state !== "running" && state !== "waiting" && state !== "background_running") return false;
  const at = store.runStateAt[id];
  if (at === undefined) return false; // 账本缺时刻（外部直写残留）不判超时，宁可不回落
  const staleMs =
    state === "running" ? RUNNING_STALE_MS : state === "waiting" ? WAITING_STALE_MS : BACKGROUND_STALE_MS;
  if (Date.now() - at <= staleMs) return false;
  store.setRunState(id, "idle", `stale-${caller}`);
  return true;
}

/** 服务重启（游标回退）后的运行态重同步（W1 缺陷 #3）：与 refetchLoadedSessions 并行
 * fire-and-forget——refetchSession 本身逐会话发射，没有「全部完成」时刻可耦合。
 * GET /api/sessions 聚合快照按服务端 runState 三态直接对齐（docs08-r6 任务 11：
 * 服务端为真相源，三源推导见 EngineGateway.peekRunStates）：
 *   runState === null / 列表缺席（引擎未就绪 / 跨端已删）→ 不动；
 *   running / waiting / idle → 直接对齐（含 error——服务端已无回合在途；同态不重写，
 *   不刷活动账本时刻，不推迟清扫兜底）；旧服务端未下发字段时全体不动，交清扫兜底。
 * 快照竞态（快照 running 但回合恰在拉取后落定）短暂误 running 可接受——10min 无
 * 活动清扫自愈。失败静默同 refetch。 */
function resyncRunStatesFromServer(): void {
  api
    .listSessions({ archived: "all" })
    .then(({ sessions }) => {
      const byId = new Map(sessions.map((item) => [item.id, item]));
      const store = useSessionsStore.getState();
      for (const [id, state] of Object.entries(store.runStates)) {
        const server = byId.get(id)?.runState;
        // 第四态（任务 12）：服务端 jsonl 派生的 background_running 同样参与重同步——
        // 终局后服务端行回落 idle 时本地后台态随之收敛（完成通知丢失的兑底路径之一）
        if (
          server !== "running" &&
          server !== "waiting" &&
          server !== "idle" &&
          server !== "background_running"
        ) {
          // 缺席 / null（引擎未就绪）：权威不动保留；叠加陈旧判定兑底（r11 todo 12a）——
          // 收尾帧丢失且账本超阈值时在此回落 idle，不再干等周期清扫
          fallBackStaleRunState(id, "resync");
          continue;
        }
        if (state !== server) store.setRunState(id, server, "resync");
      }
    })
    .catch(() => {
      // 网络瞬断静默：无活动清扫兜底
    });
}

/** 回前台运行态对账（r10 todo 9，events.ts visibilitychange→visible 钩子调用）：对当前
 *  选中会话拉一次服务端权威快照校正本地推断——移动端后台丢 agent_start / 断线 gap
 * （docs/08:62 候选②）后状态点停留灰/旧值的高发窗口；仅回前台触发，零轮询定时器。
 *  权威链与 resyncRunStatesFromServer 同源（GET /api/sessions 行 runState），差异：
 *  目标只取当前选中会话，且本地无推断（未见任何帧）时同样写入（未知灰 → 权威态）。
 *  顺序护栏：发起前快照该会话 runStateSeq，回包后序号未变才应用——对账在途/之后到达
 *  的 turn 级新帧（agent_start 等，经 setRunState 自增序号）不被旧对账结果覆盖（新帧
 *  胜出，docs/08:62 候选②乱序面）。已切走（selectedId 变化）对账作废。
 *  server runState null / 行缺席 / 旧服务端无字段（引擎未就绪）→ 不动：保持未知灰不误绿
 * （docs/08:62 候选③）。单飞去重：在途不重复发射。失败静默：下次回前台/断线重连
 *  resync 兜底。周期清扫（sweepStaleRunStates）不增序号：清扫是本地启发式兜底，对账
 *  回包是权威链上层（服务端行 > 本地推断），覆盖它正是权威链语义。 */
export function reconcileRunStateOnVisible(): void {
  const sessionId = useSessionsStore.getState().selectedId;
  if (sessionId === null || visibleReconcileInFlight) return;
  const seqBefore = useSessionsStore.getState().runStateSeq[sessionId] ?? 0;
  visibleReconcileInFlight = true;
  api
    .listSessions({ archived: "all" })
    .then(({ sessions }) => {
      const store = useSessionsStore.getState();
      if (store.selectedId !== sessionId) return; // 已切走：对账目标作废
      if ((store.runStateSeq[sessionId] ?? 0) !== seqBefore) return; // 新帧胜出，旧对账弃用
      const server = sessions.find((item) => item.id === sessionId)?.runState;
      if (
        server !== "running" &&
        server !== "waiting" &&
        server !== "idle" &&
        server !== "background_running"
      ) {
        // null / 缺席（引擎未就绪）：权威不动保持未知灰；叠加陈旧判定兑底（r11 todo 12a）
        fallBackStaleRunState(sessionId, "reconcile");
        return;
      }
      store.setRunState(sessionId, server, "reconcile");
    })
    .catch(() => {
      // 网络瞬断 / 引擎未就绪静默：下次回前台或断线重连 resync 兜底
    })
    .finally(() => {
      visibleReconcileInFlight = false;
    });
}

/** 收尾帧孤儿归属判定（engine-upgrade 2026-10-30 缺陷 B）：agent_end/settled/idle 的
 * 路由键（wire 键经 wireToDurable 解析，映射缺席回落裸 wire 键）在 sessions store
 * 无对应会话（不在 runStates/别名/整替保护/任何项目行）时返回兜底目标：
 *   - store 恰有一个 waiting/running 会话，且其活跃态被当前帧序纪元见证过（至少一帧，
 *     见 epochActiveSessions——跨纪元残留旧态不合格），且 runStateAt 落在帧序窗口内
 *     （进入活跃态的时刻早于收尾帧到达时刻，Date.now() 即该帧到达基准）→ 返回该会话
 *     id，清态落到真实归属；
 *   - 否则返回 resync 哨兵（调用方保留 r11 孤儿键留痕写入并触发既有
 *     resyncRunStatesFromServer 对账，宁可不误清）。
 * 正常归属（键已知）返回 null，收尾帧体原样执行。 */
function orphanEndTarget(routeKey: string): string | "resync" | null {
  const store = useSessionsStore.getState();
  const known =
    routeKey in store.runStates ||
    routeKey in store.aliasIds ||
    routeKey in store.pendingIds ||
    Object.values(store.byProject).some((rows) => rows.some((row) => row.id === routeKey));
  if (known) return null;
  const actives = Object.entries(store.runStates).filter(
    ([, state]) => state === "waiting" || state === "running",
  );
  if (actives.length === 1) {
    const [targetId] = actives[0]!;
    const at = store.runStateAt[targetId];
    if (epochActiveSessions.has(targetId) && at !== undefined && at <= Date.now()) return targetId;
  }
  return "resync";
}

/** 压缩进度文字合并缓冲（2026-12 压缩界面）：compaction_progress 帧在引擎流式生成压缩
 *  摘要期间成批到达（扩展压缩实测每秒约 85 条），逐帧写状态仓会让进行行每秒重渲染 85 次。
 *  按会话缓冲、定时统一写入；口径同命令行版——帧带 text 整替，否则把 delta 追加到已积累
 *  的文字后面，空片段忽略。 */
const compactionProgressPending = new Map<string, { text: string; replace: boolean }>();
let compactionProgressTimer: ReturnType<typeof setTimeout> | null = null;
const COMPACTION_PROGRESS_FLUSH_MS = 100;

function queueCompactionProgress(sessionId: string, text: unknown, delta: unknown): void {
  const hasText = typeof text === "string";
  const piece = hasText ? text : typeof delta === "string" ? delta : "";
  if (piece === "") return;
  const cur = compactionProgressPending.get(sessionId);
  compactionProgressPending.set(
    sessionId,
    hasText ? { text: piece, replace: true } : { text: (cur?.text ?? "") + piece, replace: cur?.replace ?? false },
  );
  if (compactionProgressTimer !== null) return;
  compactionProgressTimer = setTimeout(() => {
    compactionProgressTimer = null;
    const store = useMessagesStore.getState();
    for (const [id, pending] of compactionProgressPending) {
      store.appendCompactionProgress(id, pending.text, pending.replace);
    }
    compactionProgressPending.clear();
  }, COMPACTION_PROGRESS_FLUSH_MS);
  // 单测环境不挂住进程退出（同 sweepTimer 模式）
  (compactionProgressTimer as unknown as { unref?: () => void }).unref?.();
}

/**
 * SSE 帧统一入口（events.ts 调用）。
 * eventType = event: 行原文（wire type 或 "gap"）；data = data: 行 JSON 原文；
 * cursor = id: 行游标（缺失/非法为 null）。
 */
export function dispatchSseEvent(eventType: string, data: string, cursor: number | null): void {
  armRunStateSweep(); // 首帧布防运行态清扫（幂等）
  let frame: { event?: unknown; durableSessionId?: unknown; sessionPath?: unknown };
  try {
    frame = JSON.parse(data) as { event?: unknown; durableSessionId?: unknown; sessionPath?: unknown };
  } catch {
    return; // 非 JSON 帧容错忽略
  }

  // 游标记账 + 回退检测：新纪元 id 小于旧游标即服务端重启归零，有不可补的丢失
  if (typeof cursor === "number") {
    if (lastCursor !== null && cursor < lastCursor) {
      refetchLoadedSessions();
      resyncQueues();
      // 运行态重同步并行发射（W1 缺陷 #3）：消息重拉不覆盖 runStates，两路独立校准
      resyncRunStatesFromServer();
      // 跨纪元 handle 全换（r11 todo 12b）：学习账本一并清空，旧映射不得用于新纪元帧归属
      wireToDurable.clear();
      // 纪元边界：帧序窗口重置，跨纪元残留活跃态失去 rescue 资格（交给对账兜底）
      epochActiveSessions.clear();
    }
    lastCursor = cursor;
  }

  if (eventType === "gap") {
    reconcileGapFrame(data);
    resyncQueues();
    return;
  }

  // docs08-r5 任务 5：服务端重放窗口标记（桥级帧，无会话身份，data 为纯元数据非信封）→
  // store 恢复窗口置位/复位。begin/done 包夹重放的帧（2026-12 压缩界面起名单非空时
  // 回放为空也包夹），实时扇出路径零改动；游标记账已在上方完成（marker id 取重放帧
  // 流水，单调不触发回退）。
  if (eventType === "replay_begin") {
    useMessagesStore.getState().beginReplayRecovery();
    // 2026-12 压缩界面：建连时刻仍在压缩的会话名单（服务端按开始/结束帧自己登记）——
    // 刷新是带游标的续传连接，开始帧在游标之前不会回放，进行态只能从这里恢复；
    // 字段缺席（旧服务端 / 无压缩）不做任何事
    const compacting = (frame as { compacting?: unknown }).compacting;
    if (Array.isArray(compacting)) {
      const store = useMessagesStore.getState();
      for (const item of compacting) {
        if (item !== null && typeof item === "object" && typeof item.id === "string") {
          store.setCompacting(item.id, true, typeof item.reason === "string" ? item.reason : undefined);
        }
      }
    }
    return;
  }
  if (eventType === "replay_done") {
    useMessagesStore.getState().endReplayRecovery();
    return;
  }

  const event = frame.event;
  if (event === null || typeof event !== "object") return;
  const wire = event as WireEvent;
  // 信封 sessionPath（源引擎绑定键，仅引擎直发帧携带；墓碑/心跳/合成帧缺席）。
  // engine-ux-visibility 任务 4：引擎条件状态条三路信号共用（engine_state 帧 / 存活推导）。
  const envelopeSessionPath =
    typeof frame.sessionPath === "string" && frame.sessionPath !== "" ? frame.sessionPath : null;
  // 引擎状态帧（engine-ux-visibility 任务 4）：{type:"engine_state", from, to}，无 wire
  // sessionId，不能走下方会话路由门——在此分流后即返回。服务端 state_changed 进桥后
  // 即活（当前服务端尚未发布，帧契约见 stores/engines.ts 头注释）；to 非法值在 store 侧
  // 静默忽略。
  if (wire.type === "engine_state") {
    if (envelopeSessionPath !== null && typeof wire.to === "string") {
      useEnginesStore.getState().applyEngineStateEvent(envelopeSessionPath, wire.to);
    }
    return;
  }
  // 墓碑（引擎死亡/回收/显式停，项目级帧无会话身份）：事件驱动对账——force 重取一次
  // 引擎快照（崩溃退避中的引擎行如实带 backoff，快照比猜测准），不进消息主通道。
  // 原路径同样在下方无 sessionId 门静默返回，此处行为严格加法。
  if (wire.type === "engine_permissions_invalidated") {
    void useEnginesStore.getState().refresh(true);
    return;
  }
  // r10 todo 11：omo.task.updated extension_event 帧分流（后台活动条数据源）。
  // wire sessionId 是连接 handle（rpc-N）非会话身份，通用路由键不适用——直接取
  // data.parent_session_id（durable id）进 tasks store；帧语义为全量快照，整包替换。
  // 服务端 ?session= 过滤已按 parent_session_id 匹配（sse.ts 同批改动），单会话过滤
  // 流也能收到。其余 extension_event（未知扩展事件）不进消息主通道，原样忽略。
  if (wire.type === "extension_event") {
    if (wire.name === "omo.task.updated") {
      const data = wire.data as { parent_session_id?: unknown; tasks?: unknown } | undefined;
      if (typeof data?.parent_session_id === "string" && data.parent_session_id) {
        useTasksStore.getState().applySnapshot(data.parent_session_id, data.tasks);
      }
    }
    return;
  }
  // 斜杠命令集变更（批次三 2026-11-07）：引擎 commands_changed（扩展/提示词/技能
  // 增减）宣布命令面更新——项目级帧无会话身份，不能走下方会话路由门，在此分流即
  // 返回（与 engine_state 同型）。bump 版本号令 composer 下拉开着时重拉；服务端
  // 缓存已被同事件失效，立取新值。
  if (wire.type === "commands_changed") {
    useUiStore.getState().bumpSlashCommandsVersion();
    return;
  }
  // store 路由键：信封 durableSessionId 优先（与 REST 会话 id 一致），缺席回退 wire sessionId。
  // r11 todo 12b：双 id 同帧即学习一次映射（同值无意义不记）；wire 键在映射账本中命中时
  // 按真实 durable id 归属（信封缺席的收尾帧也能落到真实会话键上清态），miss 保持
  // wire sessionId 兜底（存量语义，session-runstate 兼容测试锚定）。
  const durableSessionId =
    typeof frame.durableSessionId === "string" && frame.durableSessionId.length > 0 ? frame.durableSessionId : null;
  const wireSessionId = typeof wire.sessionId === "string" ? wire.sessionId : null;
  if (durableSessionId !== null && wireSessionId !== null && wireSessionId !== durableSessionId) {
    wireToDurable.set(wireSessionId, durableSessionId);
  }
  const sessionId =
    durableSessionId ?? (wireSessionId !== null ? (wireToDurable.get(wireSessionId) ?? wireSessionId) : null);
  // 压缩生命周期帧留痕（2026-11-28）：先于路由门记录——信封与 wire 都不带会话身份的帧
  // 会在下一行被丢弃，「压缩中」进行条因此永不点亮；session=- 即此情形。replay 标重放
  // 窗口（刷新/重连后的回放）内的帧，与实时到达区分。
  if (wire.type === "compaction_start" || wire.type === "compaction_end") {
    diag.info("run", "frame", {
      session: sessionId?.slice(0, 8) ?? "-",
      type: wire.type,
      reason: typeof wire.reason === "string" ? wire.reason : "-",
      status: typeof wire.status === "string" ? wire.status : "-",
      replay: useMessagesStore.getState().replayRecovering,
      durable: durableSessionId?.slice(0, 8) ?? "-",
      wire: wireSessionId?.slice(0, 8) ?? "-",
    });
  }
  if (!sessionId) return; // 无会话路由信息的桥级事件不进 store

  // D18 诊断（ul_omo_debug_sse 开关）：帧到达 + 分发目标键 + 与选中键的错配信号。
  // route ≠ selected 且为消息类帧 = "消息写进不可见槽"（durableLookup miss 键错配嫌疑）的直接证据。
  if (sseDebugEnabled()) {
    const selected = useSessionsStore.getState().selectedId;
    const mismatch = selected !== null && sessionId !== selected;
    console.debug(
      `[sse-dispatch] type=${eventType} cursor=${cursor ?? "-"} durable=${durableSessionId ?? "-"} wire=${wireSessionId ?? "-"} route=${sessionId} selected=${selected ?? "-"}${mismatch ? " MISMATCH" : ""}`,
    );
  }

  // 活动记账（W1 缺陷 #3）：该会话任何 SSE 帧都刷新运行态活动时刻——流式 chunk / 工具
  // 事件持续到达即活跃，永不被 60s 清扫回落；无运行态时 no-op。
  useSessionsStore.getState().touchRunStateAt(sessionId);
  // 每帧记账（engine-upgrade 2026-10-30 缺陷 C 双信号）：刷新提示条「最近有帧」信号
  // 并清除抑制标志（新帧 = 提示恢复）。
  useSessionsStore.getState().noteSessionFrame(sessionId);
  // 采集增强批：发送链首帧/收尾钩子（message_start 首帧计时；收尾帧三型皆结算）
  if (wire.type === "message_start") sendTrace.firstFrame(sessionId);

  // 引擎存活推导（engine-ux-visibility 任务 4）：信封带 sessionPath 的帧 = 引擎子进程
  // 直发（墓碑/合成帧无此字段）→ 该引擎此刻在发帧即已就绪，状态条即刻隐去（就绪即
  // 消失的帧级保障，快照/状态帧之前先行）。同值 no-op 不触发渲染。
  if (envelopeSessionPath !== null) useEnginesStore.getState().markEngineReady(envelopeSessionPath);

  // 会话级运行状态（active 语义对齐 GET /api/sessions 的引擎活跃探询；runStates 供状态点）
  const sessions = useSessionsStore.getState();
  const isEndFrame = wire.type === "agent_end" || wire.type === "agent_settled" || wire.type === "agent_idle";
  // 状态写入帧留痕（观测面补点 2026-11-18）：凡会写运行态的帧记一行身份（type/method/
  // 等待应答/双路由键），info 级随批量上报落服务端日志——此前帧级调试仅 ul_omo_debug_sse
  // 的 console 输出，日志文件无从归因（waiting 毒化的未知 method 帧、收尾帧竞态的
  // 直接证据面）。量级：agent 生命周期帧每回合数条、ui_request 低频，无流式噪音。
  if (
    wire.type === "agent_start" ||
    isEndFrame ||
    wire.type === "extension_ui_request" ||
    wire.type === "error" ||
    wire.type.endsWith("_error")
  ) {
    diag.info("run", "frame", {
      session: sessionId.slice(0, 8),
      type: wire.type,
      ...(wire.type === "extension_ui_request"
        ? {
            method: typeof wire.method === "string" ? wire.method.slice(0, 40) : "-",
            wait: wire.waitForAnswer === true,
          }
        : {}),
      durable: durableSessionId?.slice(0, 8) ?? "-",
      wire: wireSessionId?.slice(0, 8) ?? "-",
    });
  }
  if (wire.type === "agent_start") {
    sessions.patchSession(sessionId, { active: true });
    sessions.setRunState(sessionId, "running", "frame:agent_start");
    // 发消息即上浮·多时点刷新（docs08 2026-10-23/24 批次任务 13 ③）：回合启动即拉
    // 服务端真相——排队投递 / 异端发送后列表元数据（modified、消息计数）即时对齐；
    // 失败静默（回合落定路径 refreshSessions 兜底）。
    void sessions.refreshSessions();
  } else if (isEndFrame) {
    sendTrace.settled(sessionId, wire.type);
    // B 收尾帧归属兜底（engine-upgrade 2026-10-30）：路由键是 store 不认识的孤儿键
    // （wire 键映射缺席的 holder 别名）时，清态兜底落到唯一活跃会话（rescue，不写
    // 孤儿键），或保留 r11 留痕写入并叠加服务端对账（resync）。正常归属帧体原样。
    const orphan = orphanEndTarget(sessionId);
    if (orphan === "resync") {
      if (sseDebugEnabled()) {
        console.debug(
          `[sse-dispatch] orphan end frame type=${wire.type} route=${sessionId} → resyncRunStatesFromServer`,
        );
      }
      // r11 todo 12b 契约保留：孤儿键留痕落 idle（诚实记录该 handle 回合已收束，
      // 垃圾键由周期清扫/对账自然兑底，跨纪元帧不误清旧会话）；叠加本批对账（缺陷 B）
      sessions.setRunState(sessionId, "idle", `frame:${wire.type}`);
      resyncRunStatesFromServer();
    } else if (orphan !== null) {
      // 唯一活跃候选：清态落到真实归属（patchSession 对不在列表的键自然 no-op）
      if (sseDebugEnabled()) {
        console.debug(`[sse-dispatch] orphan end frame type=${wire.type} route=${sessionId} → rescue ${orphan}`);
      }
      sessions.patchSession(orphan, { active: false });
      sessions.setRunState(orphan, "idle", `frame:${wire.type}`);
      usePermissionsStore.getState().clearSession(orphan);
    } else {
      sessions.patchSession(sessionId, { active: false });
      // 回合落定即落 idle（权威空闲：GET sessions 的 active 不回落，learnings todo 14；
      // 权限门阻塞回合，P0-2 实证：挂起权限回合不结束——agent_end 到达即权限已落定）
      sessions.setRunState(sessionId, "idle", `frame:${wire.type}`);
      // 回合自然结束补拉会话列表（task 19h，fire-and-forget）：对齐服务端真相——
      // durable=true 创建的占位行由 pendingIds 保护至列表带回，此后真实行落位，
      // 消息计数/标题等元数据同步；失败静默（下次回合结束/手动刷新兜底）。
      void sessions.refreshSessions();
      // 回合落定即权限队列全落定（含应答后 UI 未及时移除的残留），整队清空
      usePermissionsStore.getState().clearSession(sessionId);
      // synthetic settle（server settle_watchdog / engine_crash 合成）：真实回合事件
      // 未送达（引擎事件断流），applyWireEvent 定格不到 assistant 内容——按 server
      // 设计约定补拉 GET messages，兜底显示已落盘的回复（真实事件流零此开销）
      if (wire.type === "agent_settled" && wire.synthetic === true) {
        refetchSession(sessionId);
      }
    }
  } else if (wire.type === "extension_ui_request") {
    const method = typeof wire.method === "string" ? wire.method : null;
    if (method === "question") {
      // q1 提问卡片：结构化问题帧（waitForAnswer=true 阻塞回合 → waiting）。
      // r11 todo 6b 保锚：wire askedAtMs（对账重挂重定位用）+ 当时消息流末条 entry id
      // 写入请求——卡片改在流内锚点渲染；重放窗口内重投同 id 由 pushRequest 去重，
      // 首帧锚点为准不漂移。
      const questions = narrowQuestionSpecs(wire.questions);
      if (typeof wire.id === "string" && wire.id && questions) {
        if (wire.waitForAnswer === true) sessions.setRunState(sessionId, "waiting", "frame:extension_ui_request/question");
        const request: QuestionRequest = {
          id: wire.id,
          toolCallId: typeof wire.toolCallId === "string" ? wire.toolCallId : null,
          waitForAnswer: wire.waitForAnswer === true,
          questions,
          deadlineAtMs: typeof wire.deadlineAtMs === "number" ? wire.deadlineAtMs : Date.now() + 30 * 60_000,
          timeout: typeof wire.timeout === "number" ? wire.timeout : 30 * 60_000,
          askedAtMs: typeof wire.askedAtMs === "number" ? wire.askedAtMs : Date.now(),
          anchorEntryId: lastStreamEntryId(sessionId),
        };
        useQuestionsStore.getState().pushRequest(sessionId, request);
      }
    } else if (method !== null && DIALOG_UI_METHODS.has(method)) {
      sessions.setRunState(sessionId, "waiting", `frame:extension_ui_request/${method}`);
      // 四型载荷入权限队列（todo 18）：无 toolCallId，按会话内未决请求建模
      const request = wire as unknown as PermissionRequest & { id?: unknown; method?: unknown };
      if (typeof request.id === "string" && request.id) {
        usePermissionsStore.getState().pushRequest(sessionId, {
          id: request.id,
          method: method as PermissionMethod,
          title: typeof request.title === "string" ? request.title : "",
          options: Array.isArray(request.options) ? request.options.map(String) : undefined,
          message: typeof request.message === "string" ? request.message : undefined,
          placeholder: typeof request.placeholder === "string" ? request.placeholder : undefined,
          prefill: typeof request.prefill === "string" ? request.prefill : undefined,
        });
      }
    } else if (method === "notify") {
      // fire-and-forget 型决策（计划 249）：notify 做轻提示不应答；setStatus/setWidget/setTitle
      // 纯引擎/扩展内部状态，忽略不渲染（决策记录见 learnings todo 18）。
      // warning 级入列不弹（docs08 2026-10-25 用户反馈，CLI 同构）：warning 级通知的
      // 承载面是消息列表警示卡（如 senpi-memory.reflection-parked 条目），弹框会重复
      // 打扰且错过即丢；无 tone 或 info 维持底部轻提示。
      const message = typeof wire.message === "string" ? wire.message : "";
      const tone = (wire as { tone?: unknown }).tone;
      // 分级纠偏（r10 todo 7 方向①）：error 语义的 notify 走 error 常驻，
      // 不再误入 info 3.2s 自动消失（warning 仍入列不弹，不变）
      if (message && tone !== "warning") {
        useUiStore.getState().showToast(message, tone === "error" ? "error" : "info");
      }
    } else if (method !== null && STATUS_PUSH_UI_METHODS.has(method)) {
      // 纯状态推送：忽略不渲染不写状态（见 STATUS_PUSH_UI_METHODS 注释；帧级留痕
      // 由上方 run/frame info 级埋点覆盖，归因不缺失）
    } else if (method !== null) {
      // r10 todo 9（docs/08:61 候选①）：其余非四型 method 同落 waiting——未知 method 可能
      // 是前端未渲染的阻塞式请求（权限/对话框走新 method 名时状态点不得静默灰）；回合
      // 落定（agent_end/settled/idle→idle）与 30min 无活动清扫兜底回落。method 缺席的
      // 畸形帧不写（无 method 语义可依）。notify 与 setStatus/setWidget/setTitle 已在上方
      // 分支排除：它们不应答不阻塞回合，落 waiting 会把运行中蓝点误降琥珀、把空闲会话
      // 毒化成 waiting（新会话首条直发被误判排队剥模型）。
      sessions.setRunState(sessionId, "waiting", `frame:extension_ui_request/${method.slice(0, 40)}`);
    }
  } else if (wire.type === "error" || wire.type.endsWith("_error")) {
    // 引擎 wire 类型为开放集且无专用出错事件；容错识别 error 尾缀类型映射出错状态点。
    // 文本进常驻错误卡（#31：429 限流等引擎错误帧此前只亮状态点、文本被丢弃致 UI 展示为空）——
    // 对齐“错误类提示合成进会话消息流常驻错误卡”约定；无文本帧仅置状态点（重连快照对账
    // 不含错误卡，重放面不存在重复入卡路径）
    sessions.setRunState(sessionId, "error", "frame:error");
    const errorText = typeof wire.message === "string" ? wire.message.trim() : "";
    if (errorText) useMessagesStore.getState().pushError(sessionId, errorText);
  }

  // 帧序纪元记账（缺陷 B 帧序窗口判据）：本帧分发落定后，该会话 runState 为
  // waiting/running 即记入当前纪元（含本帧刚建立的 waiting——question 帧在分支内
  // 落态，此处读分发后的新值）。跨纪元残留旧态无帧见证，不得被新纪元收尾帧误清。
  const stateAfterDispatch = useSessionsStore.getState().runStates[sessionId];
  if (stateAfterDispatch === "waiting" || stateAfterDispatch === "running") {
    epochActiveSessions.add(sessionId);
  }

  // 未读计数：新 assistant 消息到达且非查看态（未选中或页面后台）→ +1。
  // 清零由列表组件在选中且页面可见时 POST /:id/read（"任一设备查看即清零"）。
  if (wire.type === "message_end") {
    const msg = wire.message;
    const isAssistant = typeof msg === "object" && msg !== null && (msg as { role?: unknown }).role === "assistant";
    const viewing = sessions.selectedId === sessionId && pageVisible();
    if (isAssistant && !viewing) sessions.bumpUnread(sessionId);
  }

  // 排队列表增量（docs08-r4 任务 11，spike (b)-2）：queue_update 载荷
  // {steering[], followUp[], ordered:[{text,mode,enqueueOrder}]}，ordered 为引擎侧
  // 全量真相（入队与出队都宣布）。主通道 applyWireEvent 对未知类型静默忽略，此处分流。
  if (wire.type === "queue_update") {
    const ordered = Array.isArray(wire.ordered) ? (wire.ordered as Array<Record<string, unknown>>) : [];
    // 发消息即上浮·多时点刷新（任务 13 ④）：排队项投递（followUp 出队宣布——引擎
    // 全量 ordered 不再含该文本）即刷新会话列表：投递落盘的消息计数/modified 对齐。
    // 判定取投递前快照对比（applyUpdate 后旧项已并入引擎真相无法区分）。
    const prevItems = useQueueStore.getState().bySession[sessionId]?.items ?? [];
    const deliveredTexts = new Set(ordered.map((o) => String(o.text ?? "")));
    const deliveredItems = prevItems.filter((i) => !deliveredTexts.has(i.text));
    const delivered = prevItems.length > 0 && deliveredItems.length > 0;
    useQueueStore.getState().applyUpdate(sessionId, ordered);
    if (delivered) void useSessionsStore.getState().refreshSessions();
    // 排队行送达即撤（2026-10-31 用户反馈，对齐 CLI 瞬态语义）：排队提示只在引擎队列
    // 还持有该条时可见，快照消化（条目消失）即移除对应事件行，不再常驻消息流底部。
    if (deliveredItems.length > 0) {
      useMessagesStore
        .getState()
        .dismissQueuedEvents(sessionId, new Set(deliveredItems.map((i) => queueSnippetOf(i.text))));
    }
    // 排队→引擎队列交接回执（r10 todo 7）：ordered 中新增（文本+档位不在前快照）即
    // 入队完成，会话消息流追加事件行（任意标签页可见，对标 CLI 队列提示在流内）；
    // 重放窗口不追加（与压缩开始轻提示同守卫），投递本身有 user 帧入列不重复报。
    if (!useMessagesStore.getState().replayRecovering) {
      const prevKeys = new Set(prevItems.map((i) => `${i.mode}\u0000${i.text}`));
      for (const o of ordered) {
        const text = typeof o?.text === "string" ? o.text : "";
        const mode = o?.mode === "steer" ? "steer" : "followUp";
        if (text === "" || prevKeys.has(`${mode}\u0000${text}`)) continue;
        useMessagesStore.getState().appendSessionEvent(sessionId, {
          key: "chat.sessionEvents.queued",
          vars: { text: queueSnippetOf(text) },
        });
      }
    }
  }

  // 启动期排队消息终态（2026-11-27）：服务端在引擎转不可用/停止（queued_prompt_failed）
  // 或等待超时（queued_prompt_timeout）时合成，载荷带原文 text 与原因 reason——此前两帧
  // 无人处理，待发占位一直挂到刷新。处理：按原文撤占位 → 原文退回输入框（空才回填，
  // 不覆盖用户新打的内容）→ 常驻错误卡说明原因，可直接重发。消息本身从未进引擎。
  if (wire.type === "queued_prompt_failed" || wire.type === "queued_prompt_timeout") {
    const text = typeof wire.text === "string" ? wire.text : "";
    const reason =
      typeof wire.reason === "string" && wire.reason ? wire.reason : t("chat.streamError.startupPromptFailedGeneric");
    if (text) {
      useQueueStore.getState().noteStartupFailure(sessionId, text);
      useQueueStore.getState().removePending(sessionId, text);
      useUiStore.getState().injectComposerDraft(sessionId, text, { ifEmpty: true });
    }
    useMessagesStore.getState().pushError(sessionId, t("chat.streamError.startupPromptFailed", { reason }));
  }

  // 模型切换可观测（docs08-r6 任务 8 ③④⑤⑥）：
  // - model_changed（引擎每次成功切换必发：本端 prompt 注入 setModel、异端/CLI 切换、
  //   引擎 fallback 同源）：归一 "provider/model" 写会话生效模型——胶囊待生效徽标、
  //   水位环 tooltip 与分母校准的数据源。不写 selectedModel（不回写偏好语义）。
  // - model_change_rejected（引擎守卫拒绝：reason=context-budget/auth，会话 jsonl 落
  //   model_change_rejected 条目）：error toast 明示切换未生效；不动 runState——拒绝
  //   不改变回合进行状态（toast 不得污染状态点）。载荷形态 engine agent-session
  //   _recordRejectedModelChange：{model:{provider,id}, reason, detail}。
  if (wire.type === "model_changed") {
    const m = wire.model as { provider?: unknown; id?: unknown } | undefined;
    if (
      typeof m === "object" && m !== null && typeof m.provider === "string" && m.provider &&
      typeof m.id === "string" && m.id
    ) {
      // 模型切换回执（r10 todo 7）：目标 ≠ 当前生效才追加事件行（同模型重申不入列），
      // 重放窗口不追加（与压缩开始轻提示同守卫）。回执纯数据，文案渲染在组件层。
      const target = `${m.provider}/${m.id}`;
      if (
        target !== (useSessionsStore.getState().appliedModels[sessionId] ?? null) &&
        !useMessagesStore.getState().replayRecovering
      ) {
        useMessagesStore.getState().appendSessionEvent(sessionId, {
          key: "chat.sessionEvents.modelSwitch",
          vars: { model: target },
        });
      }
      useSessionsStore.getState().setAppliedModel(sessionId, target);
      diag.info("run", "model", { session: sessionId.slice(0, 8), model: target });
    }
  } else if (wire.type === "model_change_rejected") {
    const m = wire.model as { id?: unknown } | undefined;
    const model = typeof m === "object" && m !== null && typeof m.id === "string" && m.id ? m.id : "";
    const detail = typeof wire.detail === "string" && wire.detail ? wire.detail : "";
    // #23 观测埋点：引擎拒绝帧可观测（与 run/model 成功帧对偶）
    diag.info("run", "model_rejected", {
      session: sessionId.slice(0, 8),
      model,
      reason: typeof wire.reason === "string" && wire.reason ? wire.reason : "-",
    });
    useUiStore.getState().showToast(t("common.lib.modelChangeRejected", { model, detail }), "error");
  }

  // 压缩生命周期（docs08-r6 任务 18 ①②⑥；引擎事件形态：start 携 reason
  //  overflow/threshold/pre_prompt/manual/extension，end 携 status completed/declined）：
  // - start/progress → 压缩进行态置位（消息流尾部进行行；end 消除，帧丢失由 store 兜底
  //   回落）；start 写入触发原因，progress 的进度文字经 100ms 合并后入列（成批到达，
  //   扩展压缩每秒约 85 帧，逐帧写状态会让进行行每秒重渲染 85 次）。主通道 applyWireEvent
  //   对这几类静默忽略，此处分流。
  // - start 且 reason!=manual（自动压缩，用户无感知触发）→ 轻提示 toast，文案与进行行
  //   同源按原因区分；重放窗口内（replay_begin/done 包夹）不提示，防重连重播重复弹。
  // - end → 进行态消除；status!=declined（实际压缩发生）时广播 usage 重拉（水位环/
  //   状态条重拉权威快照，504 超时路径的后台完成补偿）。
  if (wire.type === "compaction_start" || wire.type === "compaction_progress") {
    const reason =
      wire.type === "compaction_start" && typeof wire.reason === "string" ? wire.reason : undefined;
    useMessagesStore.getState().setCompacting(sessionId, true, reason);
    if (wire.type === "compaction_start") noteCompactionFrame(sessionId, "start", wire);
    if (wire.type === "compaction_progress") {
      queueCompactionProgress(sessionId, wire.text, wire.delta);
    }
    if (
      wire.type === "compaction_start" &&
      wire.reason !== "manual" &&
      !useMessagesStore.getState().replayRecovering
    ) {
      useUiStore.getState().showToast(t(compactingTextKey(reason ?? null)), "info");
    }
  } else if (wire.type === "compaction_end") {
    // 尾部未落笔的进度文字作废：不串进下一次压缩
    compactionProgressPending.delete(sessionId);
    noteCompactionFrame(sessionId, "end", wire);
    useMessagesStore.getState().setCompacting(sessionId, false);
    if (wire.status !== "declined") {
      broadcastUsageRefresh();
      // 压缩完成不再追加事件行（2026-10-31 用户反馈双报）：type:"compaction" 条目
      // 派生的标记块（上下文已压缩：摘要）已在流内承载同一事实，事件行属重复呈现。
      // 摘要条目对账（docs08-r6 任务 19g）：压缩完成后渲染层依赖 type:"compaction"
      // 条目入列派生标记块，实时通道靠 entry_appended（stores 白名单放行）。帧丢失场景
      // （压缩期间断线重连 / 传输粘滞切换，F3 走查实录）下补拉一次 GET messages
      // （游标增量、失败静默，与 synthetic settle 补拉同模式），标记块不等到刷新才出现。
      refetchSession(sessionId);
    }
  }

  // 提问卡片生命周期（q1）：updated 刷截止；resolved 终局出队（超时/取消/异端应答）。
  // r11 todo 6e 落定瞬态痕：resolved 时流内卡位替换为一行摘要（resolveRequest 幂等，
  // 重放窗口重播的重复 resolved 帧不二次报；未知 id 无卡可替 no-op），零持久化刷新即无。
  if (wire.type === "question_updated" && typeof wire.id === "string") {
    if (typeof wire.deadlineAtMs === "number") {
      useQuestionsStore.getState().updateDeadline(sessionId, wire.id, wire.deadlineAtMs);
    }
  } else if (wire.type === "question_resolved" && typeof wire.id === "string") {
    useQuestionsStore
      .getState()
      .resolveRequest(sessionId, wire.id, typeof wire.outcome === "string" ? wire.outcome : "");
  }

  // 消息主通道（未知类型在 store 内静默忽略）。入列前先记活叶：悬空条目会被重链即时
  // 延伸当前路径（叶/游标越过它），而它缺的父链在文件里位于它之前——增量修复要以
  // 入列前的活叶为锚，游标越过悬空条目后增量页就不再含它的父链（2026-12-07 实测）。
  let leafBeforeAppend: string | null = null;
  if (wire.type === "entry_appended") {
    const slot = useMessagesStore.getState().bySession[sessionId];
    // 入列前的活叶可能是它自己的消息通道孪生（message_start 先到）：沿父链回溯到真实条目 id
    leafBeforeAppend = slot ? (resolveRealEntryId(slot.entries, slot.leafId) ?? resolveRealEntryId(slot.entries, slot.cursor)) : null;
  }
  useMessagesStore.getState().applyWireEvent(sessionId, wire);

  // 缺陷 I 图谱修复触发（task-10 fix7）：活回合的消息增量携悬空 parentId（父链不在
  // 本地图谱——引擎在导航嫁接位与 user 消息间插入的回合簿记链 oauth/env/custom 不在
  // SSE 白名单内，永不入列；QA attempt-8 estep2 实证：leafId 冻死嫁接尾、91s 0 气泡
  // 无 pager，reload 即愈；fix7 首轮活体探针又实证：多腿回合中 assistant 腿父挂
  // toolResult/custom 同样悬空，视图截断只显末腿）时，触发图谱修复（找父取窗）重建图谱并锚定活叶。
  // 在途判据 = streaming **或** runState running/waiting **或** turnInFlightOf（探询
  // active 兑底）：排队投递形态引擎不发新 agent_start（首轮探针实测：整回合
  // streaming=false 而 runState 全程 running），仅认 streaming 会一击 miss；二轮探针
  // 又实证多腿回合中 Ask 提问把 runState 打成 waiting（缺陷 D 口径为锁面设计，
  // waiting 不锁切换面——但回合仍在途，末段腿悬空追加同样需修），故 waiting 也入
  // 触发面（idle/error/unknown 不入：开旧会话尾窗/真空闲他端追加不误触；unknown 的
  // active=true 兑底由 turnInFlightOf 覆盖）。修复是数据对账非 UI 锁，与缺陷 D 的
  // 判据分层互不影响。门条件另一腿：viewLeafId=null（回跟活叶的用户；钉住视图
  // 的用户不受他端回合批拽，todo 4 离径不拽契约保持）。修复动作在途去重、并集
  // 合并不丢 SSE 活条目，与 fix6 双门正交（门拦过期投影，修复只落新鲜页）。
  // 任务 5（决策 D3'）：触发点加会话级冷却（SESSION_REPAIR_COOLDOWN_MS，语义与豁免
  // 边界见冷却块注释）——门判据抽出为 danglingRepairGateOf，触发经 triggerDanglingRepair。
  if (wire.type === "entry_appended") {
    const appended = wire.entry as
      | { type?: unknown; id?: unknown; parentId?: unknown }
      | null
      | undefined;
    if (
      appended !== null &&
      typeof appended === "object" &&
      appended.type === "message" &&
      typeof appended.id === "string" &&
      appended.id !== "" &&
      typeof appended.parentId === "string" &&
      appended.parentId !== ""
    ) {
      if (danglingRepairGateOf(sessionId, appended.parentId)) {
        triggerDanglingRepair(sessionId, appended.parentId, leafBeforeAppend);
      } else {
        // 首载门复检布防（计划 webui-no-full-fetch todo 3）：门被拦且槽在、
        // 未 loaded、父不在本地时订阅 store，loaded 落地后复检同一判据
        const slot = useMessagesStore.getState().bySession[sessionId];
        if (
          slot !== undefined &&
          !slot.loaded &&
          !slot.entries.some((e) => e.id === appended.parentId)
        ) {
          armDanglingRecheckOnLoad(sessionId, appended.parentId, leafBeforeAppend);
        }
      }
    }
  }
}