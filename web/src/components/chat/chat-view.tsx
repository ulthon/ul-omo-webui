// 对话流主视图（todo 16）：按会话加载消息（游标增量）、虚拟列表渲染。
// 输入区为 composer/ 模块（todo 21：多行/图片/草稿/历史）。
// 并发锁：会话回合中（本地 SSE 流式态，含另一窗口驾驶的会话）输入禁用；prompt 撞上
// 409 already_processing 时给出明确提示（verification/05 P2-11：引擎无跨进程锁，webui 自律单驱动）。
// 中断定格：abort 后 settleStreaming 把半截内容定格进 entries，气泡带"已中断"标注直至下一次发送。
// todo 24：/ 命令门注册（拦截不支持命令直通模型）+ 底部 token/费用状态条；
// docs08-r6 任务 13：命令按钮行（command-bar）整文件退役，命令门链（commands.ts →
// api.prompt）与 /compact 斜杠下拉静态段保留，按钮显隐不再参与功能面。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ListTree, MessagesSquare } from "lucide-react";
import { ApiError, api, setPromptGate } from "@/lib/api";
import { readSessionUrl } from "@/lib/session-url";
import { perfMark, perfMeasure, webPerfEnabled } from "@/lib/perf";
import { diag } from "@/lib/diag";
import { useIsMobile } from "@/lib/use-is-mobile";
import { useMessagesStore, type SwitchLeafSurface } from "@/stores/messages";
import { switchSibling, type BranchSwitchSurface } from "@/lib/branch-switch";
import { isBranchSwitchTrigger } from "@/lib/shortcuts";
import { runReachTopSync } from "./reach-top-sync";
import { judgeInitialLoad } from "./chat-load-policy";
import { usePermissionsStore } from "@/stores/permissions";
import { useSessionsStore } from "@/stores/sessions";
import { useUiStore } from "@/stores/ui";
import type { WireEntry, WireMessage } from "@/lib/api";
import { useT } from "@/i18n/i18n";
import { Composer } from "@/components/composer/composer";
import { useHydrationRunLock } from "./hydration-lock";
import { commandGate } from "./commands";
import { MessageList, type MessageListHandle } from "./message-list";
import { buildMessageItems, modelChangeBackfillOf, type ChatListItem } from "./message-items";
import { SessionTreeOverlay } from "./session-tree-overlay";
import { filterEntriesToPath, deriveSiblingPositions, nearestForkSibling } from "./branch-path-data";
import { PermissionQueue } from "./permission-queue";
import { QuestionHintBar } from "./question-hint-bar";
import { ActivityBar } from "./activity-bar";
import { QueueBar } from "./queue-bar";
import { StatusBar } from "./status-bar";
import { ContextUsageBar } from "@/components/layout/context-usage-bar";
import { reconcilePendingState, zombieReconcileAndReset } from "./zombie-reset";

/** 无选中会话时的空态提示 */
function EmptyHint() {
  const t = useT();
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="flex flex-col items-center gap-3 text-center">
        <MessagesSquare className="size-10 text-muted-foreground/40" />
        <p className="text-sm text-muted-foreground">{t("chat.chatView.emptyHint")}</p>
      </div>
    </div>
  );
}

/** 首载骨架（docs08-r7 任务 13，对标 OC：切会话/首载先渲染 logo 占位骨架替代纯文字，
 *  无白屏闪跳）：项目 logo 呼吸（busy-pulse）+ 三点追逐（busy-dots）+ 静态骨架条；
 *  reduced-motion 降为静态可辨（logo 常态、点=中灰省略号）；role=status + 既有
 *  loading 键保读屏可达，无新增 i18n 键 */
export function ChatLoadSkeleton() {
  const t = useT();
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-5"
      role="status"
      aria-label={t("chat.chatView.loading")}
    >
      <img src="/favicon.svg" alt="" aria-hidden className="size-12 animate-busy-pulse" />
      <div className="flex items-center gap-1.5" aria-hidden>
        <span className="busy-dot size-1.5 rounded-full bg-muted-foreground/60" />
        <span className="busy-dot size-1.5 rounded-full bg-muted-foreground/60" />
        <span className="busy-dot size-1.5 rounded-full bg-muted-foreground/60" />
      </div>
      <div className="flex w-44 flex-col gap-2" aria-hidden>
        <div className="h-2.5 w-full rounded-full bg-muted" />
        <div className="h-2.5 w-2/3 rounded-full bg-muted" />
        <div className="h-2.5 w-1/2 rounded-full bg-muted" />
      </div>
    </div>
  );
}

function isMessageEntry(entry: WireEntry): entry is WireEntry & { id: string; message: WireMessage } {
  if (entry.type !== "message" || typeof entry.id !== "string") return false;
  const msg = entry.message as WireMessage | undefined;
  return Boolean(msg && typeof msg.role === "string");
}

/** custom_message 历史条目（docs08-r6 任务 10 ③）：携 id 即过本门入分类；可见性
 *  （display）由 buildMessageItems 判定——display=false 引擎明示不展示，不入列。 */
function isCustomMessageEntry(entry: WireEntry): entry is WireEntry & { id: string } {
  return entry.type === "custom_message" && typeof entry.id === "string";
}

/** custom 历史条目（docs08 2026-10-25 用户反馈）：记忆停驻通知（reflection-parked）
 *  的承载型。携 id 即过本门（结构窄化在 buildMessageItems 的 reflectionParkedOf，
 *  未知 customType 仍不入列——渲染层旧口径不变）。 */
function isCustomEntry(entry: WireEntry): entry is WireEntry & { id: string } {
  return entry.type === "custom" && typeof entry.id === "string";
}

/** model_change 时间线条目（docs08 2026-10-22 批次任务 18）：变体名单遍时间线的
 *  数据源——不入列渲染（buildMessageItems 无 message 载荷自然跳过），仅供解析。
 *  实测 jsonl 形态：{"type":"model_change",id,provider,modelId,...}。 */
function isModelChangeEntry(entry: WireEntry): entry is WireEntry & { id: string } {
  return entry.type === "model_change" && typeof entry.id === "string";
}

/** 可见条目总门（四守卫并集）：chat-view 渲染口径的 typeOk。显式谓词签名供
 *  filterEntriesToPath 调用后再 .filter 同函数收窄回 WireEntry & { id: string }
 *  （布尔函数形参跨模块传递会丢推断谓词，收窄必须在消费侧显式恢复）。 */
function isRenderableEntry(entry: WireEntry): entry is WireEntry & { id: string } {
  return (
    isMessageEntry(entry) || isCustomMessageEntry(entry) || isCustomEntry(entry) || isModelChangeEntry(entry)
  );
}

/** 单会话视图：sessionId 变化时整体重挂载（key 保证滚动/状态干净） */
function ChatSession({ sessionId }: { sessionId: string }) {
  const [loadState, setLoadState] = useState<"loading" | "done" | "error">("loading");
  const [retrySeq, setRetrySeq] = useState(0);
  const [autoRetried, setAutoRetried] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // 分支树全屏层（session-branching todo 7）：消息流工具栏入口，流式/导航中禁用
  const [treeOpen, setTreeOpen] = useState(false);
  const syncingUntilRef = useRef(0);
  const syncInFlightRef = useRef(false);
  // 消息列表命令句柄（r11 todo 6d）：待答提问提示条点击 → scrollToQuestion 定位流内卡
  const listRef = useRef<MessageListHandle | null>(null);

  const entries = useMessagesStore((s) => s.bySession[sessionId]?.entries);
  // 按叶路径渲染数据源（session-branching todo 4）：store leafId（get_entries
  // page.leafId 落库的文件叶）与 viewLeafId（todo 6 叶切换编排位，null=跟随文件叶）
  const leafId = useMessagesStore((s) => s.bySession[sessionId]?.leafId ?? null);
  const viewLeafId = useMessagesStore((s) => s.bySession[sessionId]?.viewLeafId ?? null);
  const streaming = useMessagesStore((s) => s.bySession[sessionId]?.streaming ?? false);
  // 叶导航在途（session-branching todo 6 ⑦）：store 互斥位，切页器随之一并禁用
  const navigating = useMessagesStore((s) => s.bySession[sessionId]?.navigating ?? false);
  const hasStreamingMessage = useMessagesStore((s) => s.bySession[sessionId]?.streamingMessage != null);
  const hasPendingPermission = usePermissionsStore((s) => (s.bySession[sessionId]?.length ?? 0) > 0);
  const runState = useSessionsStore((s) => s.runStates[sessionId]);
  // A6（docs08-r4 任务 6）：手机档 StatusBar 退役（信息上收顶栏水位环），条件渲染——
  // DOM 不存在（非 CSS 隐藏）；桌面（lg+）现状保留。
  const isMobile = useIsMobile();

  // 输入锁拆解（docs08-r4 任务 11）：权限锁（hasPendingPermission）与流式态分离——
  // 权限锁禁一切输入动作（P0-2 实证：挂起权限回合不结束）；流式态输入可用、发送变
  // 排队（Composer 双信号下传）。
  const t = useT();

  // 运行态水合锁（docs08-r5 任务 6）：刷新/会话打开起默认按「进行中」阻塞，首个权威
  // 运行态信号（runStates 写入 / 探询 active / 探询完成仍 unknown）解锁，不回锁。
  // 已知 running 解锁后照常排队（r4 语义不回退）：queueAvailable 并入 knownRunning。
  const { hydrationLocked, knownRunning, turnInFlight } = useHydrationRunLock(sessionId);

  // / 命令门（todo 24）：注册到 api.prompt 链路，输入以 / 开头且命中不支持命令时
  // 抛 ApiError（composer 行内明示），阻止引擎把命令当普通消息交给模型（模型会伪造已执行）。
  useEffect(() => {
    setPromptGate(commandGate);
    return () => setPromptGate(null);
  }, []);

  // 僵尸流式兜底：agent_start 已置流式，但 assistant 流式始终未开始（实测引擎个别回合
  // 收尾事件缺席——message_start/end、turn_end、agent_end 全缺，QA 第 2 轮实证），
  // 超过宽限仍无流式消息则复位，避免输入区被永久锁死。
  // docs08-r6 任务 6 ②：复位前先对账（GET questions/queue 同款代码）——仍有未决提问
  // 或排队项则维持锁定与中断口（对账入队的问题卡使中断逃逸口可见）；对账失败
  // 宁缺勿错解锁。误解锁的代价只是 prompt 撞 409 得到提示（安全侧）；真实慢启动回合
  // 在 assistant message_start 到达时本 effect 自动撤销定时。
  useEffect(() => {
    if (!(streaming && !hasStreamingMessage)) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const st = useMessagesStore.getState().bySession[sessionId];
      if (!(st?.streaming && !st.streamingMessage && !st.streamingEntryId)) return;
      void zombieReconcileAndReset(sessionId, () => cancelled);
    }, 10_000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [streaming, hasStreamingMessage, sessionId]);

  // 回合落定（agent_settled → runState=idle）且页面可见时补发一次已读上报：
  // 服务端对非查看态会话递增未读（entry_appended 接线），落定补读把"看过这轮"落库。
  const prevRunStateRef = useRef(runState);
  useEffect(() => {
    const prev = prevRunStateRef.current;
    prevRunStateRef.current = runState;
    if (runState !== "idle" || prev === "idle") return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    void api.markRead(sessionId).catch(() => {});
  }, [runState, sessionId]);

  // 打开会话：首载尾窗直读；已加载过（本页会话切换回来）则按游标增量校准。
  // loading 初值即 "loading"（会话切换经 key 重挂载），重试按钮在事件里显式置 loading。
  useEffect(() => {
    let cancelled = false;
    const tLoad = performance.now();
    const existing = useMessagesStore.getState().bySession[sessionId];
    const cursor = existing?.loaded ? (existing.cursor ?? undefined) : undefined;
    // Fix0 前端埋点（docs08 任务 1；localStorage ulomo_perf=1 门控，默认零输出）：
    // 首载耗时 mark/measure（DevTools Performance 面板可见）+ 控制台一行摘要
    const perfOn = webPerfEnabled();
    const loadMark = `ulomo:messages-start:${sessionId}`;
    if (perfOn) perfMark(loadMark);
    api
      .listMessages(sessionId, cursor ? { cursor } : { path: true })
      .then(async (page) => {
        if (cancelled) return;
        const store = useMessagesStore.getState();
        // 加载异常判定收敛为纯函数 judgeInitialLoad（webui-no-full-fetch todo 6）：
        // ?cursor= 只回游标之后的增量且不带 hasMore，增量条数与槽内既有总数本就无关；
        // 只保留「带回条目但游标未推进」与「尾窗比槽内既有还少且无 hasMore 佐证」两种
        // 真异常，退路均为最近一段整替（replaceWithRecentWindow），永不整份拉取。
        const verdict = judgeInitialLoad({
          page,
          cursor,
          existingLoaded: existing?.loaded === true,
          existingCount: existing?.entries.length ?? 0,
        });
        if (verdict === "leaf-not-advanced") {
          diag.info("messages", "refetch-window", {
            sessionId,
            reason: "leaf-not-advanced",
            incremental: page.entries.length,
            existing: existing?.entries.length ?? 0,
          });
          const r = await useMessagesStore
            .getState()
            .replaceWithRecentWindow(sessionId, { fetchWindow: (o) => api.listMessages(sessionId, o) });
          if (cancelled) return;
          if (!r.ok) {
            setLoadState("error");
            return;
          }
        } else {
          if (verdict === "tail-shrink") {
            // 尾窗比槽内既有还少且无 hasMore 佐证（引擎回退路径可能只回重放窗）：
            // 不再整份升级，按正常路径应用刚取到的窗，只留诊断
            diag.warn("messages", "tail-shrink", {
              sessionId: sessionId.slice(0, 8),
              page: page.entries.length,
              existing: existing?.entries.length ?? 0,
            });
          }
          if (cursor) {
            store.appendEntries(sessionId, page.entries);
            store.setCursor(sessionId, page.cursor);
          } else {
            // 任务 16：首载尾窗直读——携带 hasMore/oldestId 供触顶向上翻页；
            // cursor 仍为文件 leafId（切回会话的前向增量校准不变）
            store.setEntries(sessionId, page.entries, page.cursor, page.leafId, {
              hasMore: page.hasMore ?? false,
              siblings: page.siblings,
              oldestId: page.oldestId ?? null,
            });
            // 模型归因回读（2026-11-01 消息级模型归因补全；首屏流量直做批改轻量端点）：
            // 首载尾窗缺 model_change 时轻量回读窗口外变更点（只取 model_change 不参与
            // 渲染，长会话单开 95% 流量曾来自整份拉取彼处）
            void store.backfillModelTimeline(sessionId, () => api.listModelChanges(sessionId));
          }
        }
        setLoadState("done");
        diag.info("perf", "messages", {
          session: sessionId.slice(0, 8),
          ms: Math.round(performance.now() - tLoad),
          entries: page.entries.length,
          incr: cursor ? 1 : 0,
        });
        if (perfOn) {
          const ms = perfMeasure(`ulomo:messages:${sessionId}`, loadMark, `ulomo:messages-end:${sessionId}`);
          if (ms !== undefined) {
            console.log(
              `[perf] web op=messages session=${sessionId.slice(0, 8)} ms=${ms.toFixed(1)} entries=${page.entries.length}${cursor ? " incr=1" : ""}`,
            );
          }
        }
        // 打开即已读（服务端 unread 清零语义：任一设备查看即清零）
        void api.markRead(sessionId).catch(() => {});
        // 预取前端 auto-allow 列表（kv，命中时权限 select 自动放行不弹卡）
        usePermissionsStore.getState().refreshAutoAllow(sessionId);
        // 未决提问 + 排队快照对账（q1 / docs08-r4 任务 11 同款；docs08-r6 任务 6 ②提为
        // 共用：增量走 SSE question / queue_update 帧，此处覆盖服务端重启/环形缓冲淘汰）
        void reconcilePendingState(sessionId, () => cancelled);
      })
      .catch((err) => {
        if (cancelled) return;
        // 增量校准撞 cursor_invalid（compact-run 静默留旧游标 → 切回会话带旧游标被服务端
        // 409 拒绝，engine-open-read-batch t12）：最近一段整替（replaceWithRecentWindow，
        // 对齐 event-dispatch reconcileSessionIncremental→refetchSession 既有分层），
        // 消除错误屏死胡同（此前只能 F5）。尾窗整替 setEntries 重写 cursor，二次校准
        // 不再 409。非 cursor_invalid（网络瞬断/500 等）保持原错误态。
        if (err instanceof ApiError && err.code === "cursor_invalid") {
          useMessagesStore
            .getState()
            .replaceWithRecentWindow(sessionId, { fetchWindow: (o) => api.listMessages(sessionId, o) })
            .then((r) => {
              if (cancelled) return;
              setLoadState(r.ok ? "done" : "error");
            })
            .catch(() => {
              if (!cancelled) setLoadState("error");
            });
          return;
        }
        setLoadState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, retrySeq]);

  // todo 26 走查修复：首次加载失败自动重试一次（手机弱网/引擎冷启动窗口常见 503；
  // 引擎 restart 后打开会话实测撞 engine_not_ready 停错误态）。只自动试一次，避免死循环。
  useEffect(() => {
    if (loadState !== "error" || autoRetried) return;
    const timer = setTimeout(() => {
      setAutoRetried(true);
      setLoadState("loading");
      setRetrySeq((n) => n + 1);
    }, 2500);
    return () => clearTimeout(timer);
  }, [loadState, autoRetried]);

  // 顶部触顶：任务 16——hasMore 时向上翻页（?before= 后向拉更早窗，id 去重头插，
  // 拼缝零重复零丢失）；否则原游标增量同步（引擎 getEntries since 语义兜底补漏；
  // 10s 冷却只门 cursor 增量分支防贴顶滚动反复请求，不门 before 翻页——#27a R1）。
  // 行为主体在 reach-top-sync（可测）：含 409 cursor_invalid 升级最近一段整替（R2）
  const onReachTop = useCallback(() => {
    if (syncInFlightRef.current) return;
    void runReachTopSync(sessionId, {
      listMessages: (...args) => api.listMessages(...args),
      coolingDown: () => Date.now() < syncingUntilRef.current,
      begin: () => {
        syncInFlightRef.current = true;
        setSyncing(true);
      },
      finish: (kind) => {
        syncInFlightRef.current = false;
        // 冷却只针对 cursor 增量同步；before 翻页不进冷却（#27a R1）
        if (kind === "cursor") syncingUntilRef.current = Date.now() + 10_000;
        setSyncing(false);
      },
    });
  }, [sessionId]);

  // 消息级归因表（2026-11-01 消息级模型归因补全）：回执模型 + 窗口外变更点回读
  const receiptModel = useMessagesStore((s) => s.bySession[sessionId]?.receiptModel ?? null);
  const modelBackfill = useMessagesStore((s) => s.bySession[sessionId]?.modelBackfill);

  const derived = useMemo(() => {
    // 按叶路径渲染（session-branching todo 4）：先用全类型 entries 推导路径集
    // （parentId 链要穿过 tool/custom 等不可见条目，类型过滤必须在路径推导之后），
    // 只保留当前分支路径上的条目——兄弟分支不再串台（IS-1）；起点 viewLeafId
    //（todo 6 编排位）?? store leafId。路径集为空（空会话/悬空叶：吸收竞态残留）时
    // 不启用过滤——平铺兜底，绝不因缺叶空屏（缺叶由下次 setEntries 对齐）。
    // A3 留痕（2026-12-17）：路径不完整（祖先不在窗）时记下窗口里首个路径条目的位置：
    // firstIdx=0 是窗口头缺口（路径长于一窗，渲染正确）；firstIdx>0 是中段缺口，
    // 兜底会把该条之前的全部（可能是别的分支尾巴）放出来——这正是刷新回最新分支的根因
    const all = entries ?? [];
    const { windowEntries, path } = filterEntriesToPath(all, viewLeafId, leafId, isRenderableEntry);
    // 随 memo 结果带出（不走 ref：渲染期不写 ref），日志在下方 effect 里记
    const partial = path.hasPartialPath
      ? {
          leaf: String(viewLeafId ?? leafId ?? "").slice(0, 8),
          firstIdx: all.findIndex((e) => typeof e.id === "string" && path.ids.has(e.id)),
          windowCount: all.length,
        }
      : null;
    // 窄化恢复（纯类型层）：typeOk 以布尔函数形参跨模块传递后推断谓词丢失，消费侧
    // 以显式谓词再滤一遍补回 WireEntry & { id: string }——谓词幂等，运行时零变化。
    const visibleEntries = windowEntries.filter(isRenderableEntry);
    // 窗口外 model_change 前插（回读变更点全部早于尾窗，前插即时间序；id 去重幂等）
    // ——单遍时间线解析的归因覆盖全程（回填条目不在 store entries，不参与路径过滤）
    const backfilled = modelBackfill !== undefined ? modelChangeBackfillOf(modelBackfill, visibleEntries) : [];
    return {
      list: backfilled.length > 0 ? [...backfilled, ...visibleEntries] : visibleEntries,
      partial,
    };
  }, [entries, leafId, viewLeafId, modelBackfill]);
  const messageEntries = derived.list;
  // A3：渲染期不算日志，落定后按 memo 结果记一条 path-partial（id 取前 8 位）
  useEffect(() => {
    const partial = derived.partial;
    if (!partial) return;
    const list = entries ?? [];
    diag.info("messages", "path-partial", {
      session: sessionId.slice(0, 8),
      leaf: partial.leaf,
      firstIdx: partial.firstIdx,
      windowCount: partial.windowCount,
      windowFirst: String(list[0]?.id ?? "").slice(0, 8),
      windowLast: String(list.at(-1)?.id ?? "").slice(0, 8),
      hasMore: useMessagesStore.getState().bySession[sessionId]?.hasMore ?? false,
    });
  }, [derived, entries, sessionId]);

  // 变体名解析数据源（docs08 2026-10-22 批次任务 18）：注册表 = GET /api/models 行
  // （服务端已合并 upstreamId）；appliedModel = 会话内最新生效（内存态，刷新后空），
  // 缺席时回落消息域回执归因表（发送成功点写入）。
  const models = useUiStore((s) => s.models);
  const appliedModel = useSessionsStore((s) => s.appliedModels[sessionId] ?? null);

  // 兄弟序位（session-branching todo 5）：从已加载窗口内的 entries 一次派生 entryId → 兄弟序位，
  // 往 MessageList 下传——绝不在每个气泡内重算（计划反 slop 线）。B4（2026-12-17）：
  // 路径模式窗口随带的兄弟摘要一并传入——按路径取段后分叉点的兄弟不在窗内，没有摘要
  // 切换器就没了；摘要由服务端全量索引派生，按文件序覆盖本地序位。
  const siblingSummaries = useMessagesStore((s) => s.bySession[sessionId]?.siblings);
  // T4（2026-12-18）：树缓存（T3a）随序位一次派生出相邻兄弟预览；树未加载时序位无预览字段，
  // 切换器首次悬停经 onNeedPreview 触发 loadTree（缓存命中后序位重算、预览即出）
  const treePayload = useMessagesStore((s) => s.treeBySession[sessionId]);
  const siblingPositions = useMemo(
    () => deriveSiblingPositions(entries ?? [], siblingSummaries, treePayload ?? null),
    [entries, siblingSummaries, treePayload],
  );
  const loadTree = useCallback(
    () => void useMessagesStore.getState().loadTree(sessionId, { fetchTree: (id) => api.getSessionTree(id) }).catch(() => undefined),
    [sessionId],
  );
  // T5（2026-12-18）：分叉点旁「查看全部分支」——桌面切右栏分支页签（ui store seq，shell 展开、
  // RightRail 切页签、笔记脏态确认复用），手机打开全屏浮层（既有手机路径）
  const onViewAllBranches = useCallback(() => {
    if (isMobile) setTreeOpen(true);
    else useUiStore.getState().requestBranchReveal();
  }, [isMobile]);
  // T7（2026-12-18）：Alt+←/→ 切到最近分叉点的上一个/下一个兄弟分支。让路（行为保护）：
  // IME 组合中；焦点在可编辑控件（输入框照常移动光标）/分隔条（右栏拖宽用方向键）/
  // [role=dialog] 内；会话树浮层开着（本地 treeOpen 态）；快速预览开着（ui store
  // quickPreview）；快捷键帮助开着（ui store shortcutsHelpOpen）。移动档不开：软键盘无
  // Alt 组合。到头无兄弟时不动（不 preventDefault，让浏览器照常处理）。手机切换走切换器。
  useEffect(() => {
    if (isMobile) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (useMessagesStore.getState().bySession[sessionId]?.navigating) return;
      const dir = isBranchSwitchTrigger(e);
      if (!dir) return;
      const ui = useUiStore.getState();
      if (ui.quickPreview !== null || ui.shortcutsHelpOpen || treeOpen) return;
      const target = e.target;
      if (target instanceof Element && target.closest('[role="dialog"], [role="separator"]')) return;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
      ) {
        return;
      }
      const slot = useMessagesStore.getState().bySession[sessionId];
      const leaf = slot?.viewLeafId ?? slot?.leafId ?? null;
      const sibling = nearestForkSibling(slot?.entries ?? [], leaf, dir, slot?.siblings);
      if (sibling === null) return;
      e.preventDefault();
      void switchSibling(sessionId, sibling, "keys", slot?.entries);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sessionId, isMobile, treeOpen]);
  // 叶切换回调（session-branching todo 6）：接线 stores/messages 的 switchLeaf 编排——
  // F19 全序（前置门→navigate→清流式态→full 整替→viewLeafId→usage 触发→navigating
  // 互斥）收口在 store；fetcher 注入（fetchEarlierPage 同款先例）。拒绝反馈收口在
  // store（task-10 缺陷 C/D）：前置门拒绝（busy/blocked）出轻提示 toast，引擎拒绝
  // （409 二次 stale 等）出常驻错误卡，此处不再静默丢结果。
  // ‹n/m› pager 与分支树浮层共用本回调（task-10 缺陷 G ③：单一 resolveBranchLeaf+
  // switchLeaf(resume) 代码路径，浮层不再自带平行实现）。T3b（2026-12-18）：实现
  // 提到 lib/branch-switch 共享入口（右栏页签/键盘同用），这里只绑会话与已加载条目。
  const onSwitchSibling = useCallback(
    (entryId: string, surface: SwitchLeafSurface = "pager", intent?: "select" | "resume", raw?: boolean) =>
      switchSibling(sessionId, entryId, surface as BranchSwitchSurface, entries ?? [], { intent, raw }),
    [sessionId, entries],
  );
  // 切换锁（task-10 缺陷 D 收窄）：真忙碌才锁——streaming 或回合在途
  //（turnInFlight：SSE 权威 running 或探询 active 兑底；waiting 是引擎挂接待输入稳态
  // 不入锁，否则挂接后切换面被永久禁用）。‹n/m› pager 与树入口按钮同用
  // branchSwitchDisabled；叶导航在途（navigating 布防）一并禁切（store 互斥位）。
  // 排队可用（queueAvailable）维持旧并集（streaming + knownRunning：running/waiting
  // 可排队，r4 语义不回退），不再与切换锁共用同一表达式。
  const branchSwitchLocked = streaming || turnInFlight;
  const branchSwitchDisabled = branchSwitchLocked || navigating;

  const items = useMemo<ChatListItem[]>(
    () =>
      buildMessageItems(messageEntries, {
        hasStreamingMessage,
        interrupted,
        modelRegistry: models,
        appliedModel: appliedModel ?? receiptModel,
      }),
    [messageEntries, hasStreamingMessage, interrupted, models, appliedModel, receiptModel],
  );

  if (loadState === "loading") {
    return <ChatLoadSkeleton />;
  }
  if (loadState === "error") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <p className="text-sm text-muted-foreground">{t("chat.chatView.loadFailed")}</p>
        <button
          type="button"
          onClick={() => setRetrySeq((n) => n + 1)}
          className="rounded-lg border px-3 py-1.5 text-sm transition-colors hover:bg-muted"
        >
          {t("chat.chatView.retry")}
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <MessageList
        ref={listRef}
        items={items}
        sessionId={sessionId}
        syncing={syncing}
        onReachTop={onReachTop}
        siblings={siblingPositions}
        onSwitchSibling={onSwitchSibling}
        onNeedPreview={treePayload ? undefined : loadTree}
        onViewAll={onViewAllBranches}
        switchDisabled={branchSwitchDisabled}
      />
      <PermissionQueue sessionId={sessionId} />
      {/* 待答提问提示条（r11 todo 6d）：卡片改渲染在消息流内锚点位，输入区上方仅细
          提示条；点击定位队首 pending 卡（权限卡位置行为不动，仍在其上） */}
      <QuestionHintBar
        sessionId={sessionId}
        onView={(requestId) => listRef.current?.scrollToQuestion(requestId)}
      />
      {/* docs08-r4 任务 7：手机档容器贴边（左右 12px，底部安全区由 Composer 自带 pb 承担），
          桌面档 sm+ 保持 p-3 原样 */}
      <div className="shrink-0 border-t px-3 pb-0 pt-3 sm:p-3">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
          {/* 后台活动条（r10 todo 11）：会话页级新表面，双断点同构；无快照不渲染 */}
          <ActivityBar sessionId={sessionId} />
          {/* 排队条（docs08-r4 任务 11）：输入区上方细条，空列表不渲染 */}
          <QueueBar sessionId={sessionId} />
          {/* 中断逃逸口（docs08-r6 任务 6 ①）：queueAvailable 传 streaming +
              knownRunning（running/waiting 排队语义，r4 不回退；Composer 内部再并集
              running/waiting/提问待答，中断口宁多勿少）。task-10 缺陷 D 起与切换锁
              （branchSwitchLocked）分道：waiting 可排队但不再锁切换面 */}
          {/* 发消息即上浮（docs08 2026-10-23/24 批次任务 13 ①）：回执时刻本地乐观上浮
              （排队/直发两路回执都走 onSent）。取值从 store 现读 selectedId 兑底
              props sessionId——直发首条消息 adopt 换 key 后闭包里的旧 id 已不在
              byProject，浮到新 id 才不落空 */}
          <Composer
            sessionId={sessionId}
            queueAvailable={streaming || knownRunning}
            permissionLocked={hasPendingPermission}
            hydrationLocked={hydrationLocked}
            treeSlot={
              /* 分支树入口（session-branching todo 7；2026-11-18 迁 Composer 底栏
                 左组，原输入区上方独占行退役）：与叶切换同一忙碌锁口径
                 （branchSwitchDisabled = streaming+运行态并集+navigating），流式中
                 禁用；浮层点击可达叶走 switchLeaf 编排后关闭回消息流（onSwitchLeaf
                 注入 pager 同款 onSwitchSibling，缺陷 G 单一代码路径）。形态随断点
                 对齐同组钮：手机 size-9 圆形，桌面 sm: size-11 方角 */
              <button
                type="button"
                data-testid="session-tree-button"
                aria-label={t("chat.tree.open")}
                title={t("chat.tree.open")}
                disabled={branchSwitchDisabled}
                onClick={() => setTreeOpen(true)}
                className="flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-40 sm:size-11 sm:rounded-lg"
              >
                <ListTree className="size-5" aria-hidden />
              </button>
            }
            onSent={() => {
              setInterrupted(false);
              const cur = useSessionsStore.getState();
              cur.floatSessionUp(cur.selectedId ?? sessionId);
            }}
            onAborted={() => setInterrupted(true)}
          />
          {/* 手机档上下文水位细条（r10 todo 6）：顶栏水位环迁入，Composer 之下细条。
              仅手机档渲染（桌面 StatusBar 语义不动，lg+ 零变化）；无数据自隐藏不占位 */}
          {isMobile && <ContextUsageBar sessionId={sessionId} />}
        </div>
      </div>
      {!isMobile && <StatusBar sessionId={sessionId} />}
      {treeOpen && (
        <SessionTreeOverlay
          sessionId={sessionId}
          onClose={() => setTreeOpen(false)}
          onSwitchLeaf={(id, intent, raw) => onSwitchSibling(id, "tree", intent, raw)}
        />
      )}
    </div>
  );
}

/** ChatView 入口：选中会话（store）优先，?session= 参数兜底（深链 / QA 用）。
 * B1：读取统一走 lib/session-url 助手（shell.tsx 同源收敛）；AppShell 引导完成后已按
 * URL 参数显式 select，此兜底仅覆盖引导完成前的窗口，保持原安全链不删。 */
export function ChatView() {
  const selectedId = useSessionsStore((s) => s.selectedId);
  const urlSession = useMemo(() => readSessionUrl(), []);
  const sessionId = selectedId ?? urlSession;
  if (!sessionId) return <EmptyHint />;
  return <ChatSession key={sessionId} sessionId={sessionId} />;
}
